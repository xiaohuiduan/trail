import fs from 'node:fs';
import path from 'node:path';
import { exists, ensureDir, writeTextAtomic } from './util.mjs';
import { trailPaths } from './store.mjs';

const JOURNAL_FILE_RE = /^(\d{4}-\d{2})\.md$/;

function toLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 文本类字节序列去掉 CRLF 中的 CR（只用于比较；二进制不做等价）。 */
function normalizeCrlfBytes(buf) {
  if (!buf.includes(0x0d) || buf.includes(0)) return buf;
  const out = [];
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b === 0x0d && buf[i + 1] === 0x0a) continue;
    out.push(b);
  }
  return Buffer.from(out);
}

function isPlainObjectOrDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** 递归列出普通文件（相对路径，统一用 /），不跟随符号链接。读取失败直接抛出。 */
function listRegularFiles(root) {
  const out = [];
  const visit = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) throw new Error(`归档中包含符号链接：${rel}`);
      if (ent.isDirectory()) visit(abs, rel);
      else if (ent.isFile()) out.push(rel);
      else throw new Error(`归档中包含非常规文件：${rel}`);
    }
  };
  visit(root, '');
  return out.sort();
}

/**
 * 比较两个归档目录：逐文件内容一致（文本允许 CRLF/LF 等价）才返回 same。
 * 返回 { state: 'same'|'different'|'missing', detail }。
 */
export function compareArchiveDirs(srcDir, destDir) {
  if (!exists(destDir)) return { state: 'missing' };
  if (!isPlainObjectOrDir(destDir)) return { state: 'different', detail: '目标路径不是目录' };
  let srcFiles;
  let destFiles;
  try {
    srcFiles = listRegularFiles(srcDir);
    destFiles = listRegularFiles(destDir);
  } catch (err) {
    return { state: 'different', detail: `无法读取归档：${err.message}` };
  }
  const srcSet = new Set(srcFiles);
  const destSet = new Set(destFiles);
  const onlySrc = srcFiles.filter((f) => !destSet.has(f));
  const onlyDest = destFiles.filter((f) => !srcSet.has(f));
  if (onlySrc.length || onlyDest.length) {
    return {
      state: 'different',
      detail: `文件列表不同（源独有：${onlySrc.slice(0, 3).join('、') || '无'}；目标独有：${onlyDest.slice(0, 3).join('、') || '无'}）`,
    };
  }
  for (const rel of srcFiles) {
    let a;
    let b;
    try {
      a = fs.readFileSync(path.join(srcDir, ...rel.split('/')));
      b = fs.readFileSync(path.join(destDir, ...rel.split('/')));
    } catch (err) {
      return { state: 'different', detail: `无法比较文件 ${rel}：${err.message}` };
    }
    if (!a.equals(b)) {
      // Windows core.autocrlf 等场景下同一文本在两边可能分别是 CRLF/LF；文本按 LF 规范比较，
      // 二进制或规范化后仍不同才算冲突。
      if (a.includes(0) || b.includes(0) || !normalizeCrlfBytes(a).equals(normalizeCrlfBytes(b))) {
        return { state: 'different', detail: `文件内容不同：${rel}` };
      }
    }
  }
  return { state: 'same' };
}

/** 在主工作树归档里查找指定任务 id 的所有月份路径（目录或同名文件）。 */
function findMainArchivePaths(destArchive, id) {
  if (!exists(destArchive)) return [];
  const out = [];
  for (const m of fs.readdirSync(destArchive, { withFileTypes: true })) {
    if (!m.isDirectory()) continue;
    const candidate = path.join(destArchive, m.name, id);
    if (exists(candidate)) out.push(candidate);
  }
  return out;
}

/** 扫描 worktree 的归档目录。返回 [{ month, id, src, dest, action, detail }]；读取失败抛出。 */
export function scanWorktreeArchives(worktreeRoot, mainRoot) {
  const srcArchive = trailPaths(worktreeRoot).archive;
  const destArchive = trailPaths(mainRoot).archive;
  if (!exists(srcArchive)) return [];
  if (!isPlainObjectOrDir(srcArchive)) throw new Error('归档路径不是目录');
  let monthDirs;
  try {
    monthDirs = fs.readdirSync(srcArchive, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取归档目录：${err.message}`);
  }
  const out = [];
  for (const m of monthDirs) {
    if (!m.isDirectory()) {
      if (m.name.startsWith('.')) continue; // 隐藏文件（.DS_Store 等）不参与迁移也不阻塞
      throw new Error(`归档根目录含无法识别的文件：${m.name}（无法安全迁移）`);
    }
    const month = m.name;
    const monthSrc = path.join(srcArchive, month);
    let taskDirs;
    try {
      taskDirs = fs.readdirSync(monthSrc, { withFileTypes: true });
    } catch (err) {
      throw new Error(`无法读取归档月份目录 ${month}：${err.message}`);
    }
    for (const t of taskDirs) {
      if (!t.isDirectory()) {
        if (t.name.startsWith('.')) continue; // 隐藏文件不参与迁移
        throw new Error(`归档月份目录 ${month} 含无法识别的文件：${t.name}（无法安全迁移）`);
      }
      const id = t.name;
      const src = path.join(monthSrc, id);
      // 列表阶段就做一次完整读取，确保不可读文件的归档不会进入迁移/删除。
      listRegularFiles(src);
      const existing = findMainArchivePaths(destArchive, id);
      let dest;
      let action = 'copy';
      let detail = '';
      if (existing.length === 0) {
        dest = path.join(destArchive, month, id);
        // 同月同名路径被文件/其它东西占用，视为冲突，绝不覆盖。
        if (exists(dest)) {
          action = 'conflict';
          detail = `主工作树目标路径已存在且不是目录：.trail/archive/${month}/${id}`;
        }
      } else {
        dest = existing[0];
        let same = true;
        for (const d of existing) {
          const cmp = compareArchiveDirs(src, d);
          if (cmp.state !== 'same') {
            same = false;
            detail = cmp.detail || `主工作树已有同名归档 ${path.relative(mainRoot, d).split(path.sep).join('/')} 内容不同`;
            break;
          }
        }
        action = same ? 'same' : 'conflict';
        if (same && existing.some((d) => d !== dest)) {
          detail = '主工作树已有同名且内容一致的归档（月份不同）';
        }
      }
      out.push({ month, id, src, dest, action, detail });
    }
  }
  out.sort((a, b) => `${a.month}/${a.id}`.localeCompare(`${b.month}/${b.id}`));
  return out;
}

/** 把 journal 文本按 `\n## ` 切分；保留前导头与每个条目（不含分隔换行）。 */
export function splitJournalEntries(text) {
  const lf = toLf(text);
  const parts = lf.split(/\n(?=## )/);
  const preamble = parts.length && !parts[0].startsWith('## ') ? parts.shift() : '';
  return {
    preamble: preamble || '',
    entries: parts.map((p) => p.trim()).filter(Boolean),
  };
}

/** 去掉 `## ` 标题行后的正文（用于判断同 ID 条目是否相同）。 */
function entryBody(entry) {
  const nl = entry.indexOf('\n');
  return (nl === -1 ? '' : entry.slice(nl + 1)).trim();
}

function entryTaskId(entry) {
  const heading = entry.split('\n', 1)[0].replace(/^##\s+/, '');
  const parts = heading.split('·').map((s) => s.trim());
  // 任务条目标题：`YYYY-MM-DD · <taskId> · <title>`；quick / gotcha 等条目不按标题归并。
  if (parts.length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0]) && /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+$/.test(parts[1])) {
    return parts[1];
  }
  return null;
}

/** 扫描 worktree 的 journal 文件。返回 [{ month, src, dest, entries:[{text, id}], newEntries:[...], existingBodyMatches, conflict? }]；读取失败抛出。 */
export function scanWorktreeJournals(worktreeRoot, mainRoot) {
  const srcDir = trailPaths(worktreeRoot).journal;
  const destDir = trailPaths(mainRoot).journal;
  if (!exists(srcDir)) return [];
  if (!isPlainObjectOrDir(srcDir)) throw new Error('journal 路径不是目录');
  let files;
  try {
    files = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取 journal 目录：${err.message}`);
  }
  const out = [];
  // 先读取主工作树已有的各月 journal：识别同一任务条目是否已存在于其它月份，避免跨月重复。
  const mainJournals = [];
  if (exists(destDir)) {
    if (!isPlainObjectOrDir(destDir)) throw new Error('主工作树 journal 路径不是目录');
    let destFiles;
    try {
      destFiles = fs.readdirSync(destDir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`无法读取主工作树 journal 目录：${err.message}`);
    }
    for (const df of destFiles) {
      if (!df.isFile()) continue;
      const dm = JOURNAL_FILE_RE.exec(df.name);
      if (!dm) continue;
      let text;
      try {
        text = fs.readFileSync(path.join(destDir, df.name), 'utf8');
      } catch (err) {
        throw new Error(`无法读取主工作树 journal ${df.name}：${err.message}`);
      }
      mainJournals.push({ month: dm[1], entries: splitJournalEntries(text).entries });
    }
  }
  for (const f of files) {
    if (f.name.startsWith('.')) continue; // 隐藏/临时文件不参与迁移
    if (!f.isFile()) {
      throw new Error(`journal 目录含无法识别的条目：${f.name}（无法安全迁移）`);
    }
    const m = JOURNAL_FILE_RE.exec(f.name);
    if (!m) {
      throw new Error(`journal 文件 ${f.name} 不是 YYYY-MM.md 月份文件（无法安全迁移）`);
    }
    const month = m[1];
    const src = path.join(srcDir, f.name);
    const dest = path.join(destDir, f.name);
    let srcText;
    try {
      srcText = fs.readFileSync(src, 'utf8');
    } catch (err) {
      throw new Error(`无法读取 journal ${f.name}：${err.message}`);
    }
    const parsed = splitJournalEntries(srcText);
    if (parsed.entries.length === 0) {
      // 只有标准头（或空文件）才允许没有条目；其它内容无法安全迁移，拒绝清理。
      const headerOnly = journalHeader(month);
      if (toLf(srcText).trim() !== '' && toLf(srcText).trim() !== headerOnly.trim()) {
        throw new Error(`journal ${f.name} 中找不到可识别的条目（## 标题），无法安全迁移`);
      }
      out.push({ month, src, dest, entries: [], newEntries: [], action: 'same', detail: '' });
      continue;
    }
    const destSnapshot = mainJournals.find((j) => j.month === month);
    const destText = destSnapshot ? fs.readFileSync(dest, 'utf8') : null;
    const destEntries = destSnapshot ? destSnapshot.entries : [];
    const mainEntriesWithMonth = mainJournals.flatMap((j) => j.entries.map((text) => ({ month: j.month, text })));
    const newEntries = [];
    let conflict = false;
    let conflictDetail = '';
    for (const entry of parsed.entries) {
      const id = entryTaskId(entry);
      const sameEntry = destEntries.some((d) => d.trim() === entry) || newEntries.some((e) => e.text === entry);
      if (sameEntry) continue;
      if (id) {
        const body = entryBody(entry);
        const mainWithId = mainEntriesWithMonth.filter((x) => entryTaskId(x.text) === id);
        if (mainWithId.some((x) => x.text === entry)) continue; // 主工作树其它月份已有完全相同条目，不重复追加
        const sameId = mainWithId.filter((x) => entryBody(x.text) === body);
        if (sameId.length > 0) continue; // 正文一致（标题月份等元信息不同）视为同一条目，不重复追加
        const different = mainWithId.find((x) => entryBody(x.text) !== body);
        if (different) {
          conflict = true;
          conflictDetail = `主工作树 .trail/journal/${different.month}.md 已有任务 ${id} 的不同条目（正文不一致），不覆盖也不重复追加`;
          break;
        }
      }
      newEntries.push({ text: entry, id });
    }
    out.push({
      month,
      src,
      dest,
      entries: parsed.entries,
      newEntries,
      destText,
      action: newEntries.length === 0 ? 'same' : 'append',
      conflict,
      detail: conflictDetail,
    });
  }
  out.sort((a, b) => a.month.localeCompare(b.month));
  return out;
}

function journalHeader(month) {
  return `# Trail Journal · ${month}\n\n> 按时间追加的短记录。查提交用任务 ID：\`git log --grep <id>\`；全文检索用 \`trail recall <词>\`。\n\n`;
}

/** 生成追加新条目后的 journal 文本；已有内容按原始换行保留，只在末尾追加。 */
export function composeJournalText(destText, month, newEntries) {
  let content = destText == null ? journalHeader(month) : String(destText);
  if (content && !content.endsWith('\n')) content += '\n';
  for (const e of newEntries) {
    const text = e.text.trim();
    content += `${text}\n\n`;
  }
  return content;
}

/** 生成写入目标归档目录的今日计划；读取/校验失败抛出。 */
export function planCleanupRecords(mainRoot, worktreeRoot) {
  const archives = scanWorktreeArchives(worktreeRoot, mainRoot);
  const journals = scanWorktreeJournals(worktreeRoot, mainRoot);
  const conflicts = [
    ...archives.filter((a) => a.action === 'conflict').map((a) => `归档 ${a.month}/${a.id} 与主工作树已有内容不同（${a.detail || '内容不一致'}）`),
    ...journals.filter((j) => j.conflict).map((j) => j.detail || `journal ${j.month}.md 冲突`),
  ];
  return { archives, journals, conflicts, ok: conflicts.length === 0 };
}

function copyArchiveToTemp(src, dest) {
  const parent = path.dirname(dest);
  ensureDir(parent);
  const tmp = path.join(parent, `.${path.basename(dest)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.cpSync(src, tmp, { recursive: true, errorOnExist: true, force: false });
    return tmp;
  } catch (err) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * 按计划把 worktree 的归档与 journal 写入主工作树。
 * 返回 { ok, archivesCopied, journalEntriesAppended, errors, rollbackErrors }。
 * 写入失败会回滚本次已做的修改（已存在的目标从不覆盖）。
 */
export function applyCleanupRecords(mainRoot, plan) {
  const archiveRoot = trailPaths(mainRoot).archive;
  const journalRoot = trailPaths(mainRoot).journal;
  const archiveRootExisted = exists(archiveRoot);
  const journalRootExisted = exists(journalRoot);
  const createdArchiveDirs = [];
  const createdMonthDirs = [];
  const journalBackups = []; // { file, existed, oldText }
  const errors = [];
  let archivesCopied = 0;
  let journalEntriesAppended = 0;

  try {
    for (const a of plan.archives) {
      if (a.action === 'same') continue;
      if (a.action === 'conflict') throw new Error(`归档 ${a.month}/${a.id} 冲突：${a.detail}`);
      if (exists(a.dest)) {
        // 并发出现：再比较一次，内容一致就不重复写；不同则冲突。
        const cmp = compareArchiveDirs(a.src, a.dest);
        if (cmp.state === 'same') continue;
        throw new Error(`归档 ${a.month}/${a.id} 写入前发现主工作树已存在不同内容（${cmp.detail || '内容不一致'}）`);
      }
      if (!exists(path.dirname(a.dest))) createdMonthDirs.push(path.dirname(a.dest));
      const tmp = copyArchiveToTemp(a.src, a.dest);
      try {
        fs.renameSync(tmp, a.dest);
      } catch (err) {
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        throw new Error(`写入归档 ${a.month}/${a.id} 失败：${err.message}`);
      }
      createdArchiveDirs.push(a.dest);
      archivesCopied += 1;
    }

    for (const j of plan.journals) {
      if (j.conflict) throw new Error(j.detail || `journal ${j.month}.md 冲突`);
      if (j.newEntries.length === 0) continue;
      const file = j.dest;
      const existedBefore = exists(file);
      const oldText = existedBefore ? fs.readFileSync(file, 'utf8') : null;
      const currentText = existedBefore ? oldText : null;
      let toAppend = j.newEntries;
      if (existedBefore) {
        // 并发/重复运行：基于当前文件重新识别已存在条目。
        const dp = splitJournalEntries(currentText);
        toAppend = j.newEntries.filter((e) => {
          if (dp.entries.some((d) => d.trim() === e.text.trim())) return false;
          if (e.id) {
            const sameId = dp.entries.filter((d) => entryTaskId(d) === e.id);
            if (sameId.length > 0) {
              if (sameId.some((d) => entryBody(d) === entryBody(e.text))) return false;
              throw new Error(`journal ${j.month}.md 写入前发现任务 ${e.id} 已有不同条目`);
            }
          }
          return true;
        });
      }
      if (toAppend.length === 0) continue;
      const next = composeJournalText(currentText, j.month, toAppend);
      writeTextAtomic(file, next);
      journalBackups.push({ file, existed: existedBefore, oldText });
      journalEntriesAppended += toAppend.length;
    }
  } catch (err) {
    errors.push(String(err && err.message ? err.message : err));
    // 回滚 journal 与本次新建的归档目录。
    const rollbackErrors = [];
    for (const b of journalBackups.reverse()) {
      try {
        if (b.existed) writeTextAtomic(b.file, b.oldText);
        else if (exists(b.file)) fs.rmSync(b.file, { force: true });
      } catch (re) {
        rollbackErrors.push(`${b.file}：${re.message}`);
      }
    }
    for (const dir of createdArchiveDirs.reverse()) {
      try {
        if (exists(dir)) fs.rmSync(dir, { recursive: true, force: true });
      } catch (re) {
        rollbackErrors.push(`${dir}：${re.message}`);
      }
    }
    for (const dir of createdMonthDirs.reverse()) {
      try {
        if (exists(dir)) fs.rmdirSync(dir);
      } catch {
        /* 非空或已不存在：留着无妨 */
      }
    }
    for (const [rootDir, existedBefore] of [
      [archiveRoot, archiveRootExisted],
      [journalRoot, journalRootExisted],
    ]) {
      if (existedBefore) continue;
      try {
        if (exists(rootDir)) fs.rmdirSync(rootDir);
      } catch {
        /* 非空：说明有其它内容，保留 */
      }
    }
    return { ok: false, archivesCopied: 0, journalEntriesAppended: 0, errors, rollbackErrors };
  }
  return { ok: true, archivesCopied, journalEntriesAppended, errors: [], rollbackErrors: [] };
}
