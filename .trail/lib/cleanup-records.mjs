import fs from 'node:fs';
import path from 'node:path';
import { exists, ensureDir, writeTextAtomic } from './util.mjs';
import { trailPaths } from './store.mjs';

const JOURNAL_FILE_RE = /^(\d{4}-\d{2})\.md$/;
// writeTextAtomic 的临时文件（旧命名 `YYYY-MM.md.tmp-<pid>-<ts>` 与新命名 `.YYYY-MM.md.tmp-<pid>-<ts>`）：
// 只有普通文件且带数字-数字后缀才忽略；`tmp-backup`、`tmp-dir/` 等用户数据不得被当作临时文件跳过。
const JOURNAL_TEMP_RE = /^\.?\d{4}-\d{2}\.md\.tmp-\d+-\d+$/;
const OS_JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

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

/** 把 journal 文本按标题行（`## `，兼容 LF / CRLF / CR）切分；条目保留原始换行与尾随空白。 */
export function splitJournalEntries(text) {
  const original = String(text ?? '');
  const starts = [];
  const sepsBefore = [];
  if (original.startsWith('## ')) {
    starts.push(0);
    sepsBefore.push(0);
  }
  const re = /(?:\r\n|\r|\n)(?=## )/g;
  let m;
  while ((m = re.exec(original))) {
    starts.push(m.index + m[0].length);
    sepsBefore.push(m[0].length);
  }
  if (starts.length === 0) return { preamble: toLf(original), entries: [] };
  const preamble = original.slice(0, starts[0]);
  const rawEntries = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i];
    let end = original.length;
    // 条目 i 的结束位置 = 下一个条目起点减去紧邻它之前的分隔符长度（不是当前条目的分隔符）。
    if (i + 1 < starts.length) end = starts[i + 1] - sepsBefore[i + 1];
    const raw = original.slice(start, end).replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
    if (raw.startsWith('## ')) rawEntries.push(raw);
  }
  return { preamble: toLf(preamble || ''), entries: rawEntries };
}

/** 为识别/比较规范化条目：统一 LF 并去首尾空白。 */
function normalizedEntry(entry) {
  return toLf(entry).trim();
}

/** 去掉 `## ` 标题行后的正文（用于判断同 ID 条目是否相同）。 */
function entryBody(entry) {
  const norm = normalizedEntry(entry);
  const nl = norm.indexOf('\n');
  return (nl === -1 ? '' : norm.slice(nl + 1)).trim();
}

function entryTaskId(entry) {
  const heading = normalizedEntry(entry).split('\n', 1)[0].replace(/^##\s+/, '');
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
  const collected = [];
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
      mainJournals.push({ month: dm[1], file: df.name, entries: splitJournalEntries(text).entries.map(normalizedEntry) });
    }
  }
  for (const f of files) {
    if (f.isFile() && OS_JUNK_FILES.has(f.name)) continue; // 系统垃圾文件（.DS_Store 等）：忽略，不阻塞
    if (f.isFile() && JOURNAL_TEMP_RE.test(f.name)) continue; // Trail 真实临时残留：忽略，不阻塞
    if (f.name.startsWith('.') || !f.isFile()) {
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
    }
    collected.push({ month, src, dest, parsed, entries: parsed.entries });
  }
  collected.sort((a, b) => a.month.localeCompare(b.month));

  // 源记录内部（同一文件或跨月份）同一任务 ID 的正文必须一致；不同则视为损坏/冲突。
  const srcById = new Map();
  const conflictByMonth = new Map();
  for (const item of collected) {
    for (const entry of item.entries) {
      const id = entryTaskId(entry);
      if (!id) continue;
      const body = entryBody(entry);
      const prev = srcById.get(id);
      if (prev) {
        if (prev.body !== body) {
          const detail =
            prev.month === item.month
              ? `worktree 的 .trail/journal/${item.month}.md 中任务 ${id} 存在正文不一致的多条记录（源记录内部冲突），不迁移也不删除 worktree`
              : `worktree 的 .trail/journal/${prev.month}.md 与 .trail/journal/${item.month}.md 中任务 ${id} 正文不一致（源记录内部冲突），不迁移也不删除 worktree`;
          conflictByMonth.set(item.month, detail);
          if (prev.month !== item.month) conflictByMonth.set(prev.month, detail);
        }
      } else {
        srcById.set(id, { month: item.month, body });
      }
    }
  }

  const mainEntriesWithMonth = mainJournals.flatMap((j) => j.entries.map((text) => ({ month: j.month, text })));
  const plannedEntries = [];
  const plannedById = new Map();
  const out = [];
  for (const item of collected) {
    const { month, src, dest, entries } = item;
    const destSnapshot = mainJournals.find((j) => j.month === month);
    const destText = destSnapshot ? fs.readFileSync(dest, 'utf8') : null;
    const destEntries = destSnapshot ? destSnapshot.entries : [];
    const newEntries = [];
    let conflict = conflictByMonth.has(month);
    let conflictDetail = conflictByMonth.get(month) || '';
    if (!conflict) {
      for (const entry of entries) {
        const id = entryTaskId(entry);
        const norm = normalizedEntry(entry);
        const sameEntry =
          destEntries.some((d) => normalizedEntry(d) === norm) ||
          plannedEntries.some((e) => normalizedEntry(e.text) === norm);
        if (sameEntry) continue;
        if (id) {
          const body = entryBody(entry);
          const mainWithId = mainEntriesWithMonth.filter((x) => entryTaskId(x.text) === id);
          if (mainWithId.some((x) => normalizedEntry(x.text) === norm)) continue; // 主工作树其它月份已有相同条目，不重复追加
          const sameId = mainWithId.filter((x) => entryBody(x.text) === body);
          if (sameId.length > 0) continue; // 正文一致（标题月份等元信息不同）视为同一条目，不重复追加
          const different = mainWithId.find((x) => entryBody(x.text) !== body);
          if (different) {
            conflict = true;
            conflictDetail = `主工作树 .trail/journal/${different.month}.md 已有任务 ${id} 的不同条目（正文不一致），不覆盖也不重复追加；请先核对或手动合并该任务 journal 条目`;
            break;
          }
          const planned = plannedById.get(id);
          if (planned) {
            if (planned.body === body) continue; // 源跨月份同任务同正文：只保留一份
            conflict = true;
            conflictDetail = `worktree 的任务 ${id} 在多个源月份中正文不一致（源记录内部冲突），不迁移也不删除 worktree`;
            break;
          }
          plannedById.set(id, { body });
        }
        const itemEntry = { text: entry, id };
        newEntries.push(itemEntry);
        plannedEntries.push(itemEntry);
      }
    }
    out.push({
      month,
      src,
      dest,
      entries,
      newEntries,
      destText,
      action: newEntries.length === 0 ? 'same' : 'append',
      conflict,
      detail: conflictDetail,
    });
  }
  return out;
}

function journalHeader(month) {
  return `# Trail Journal · ${month}\n\n> 按时间追加的短记录。查提交用任务 ID：\`git log --grep <id>\`；全文检索用 \`trail recall <词>\`。\n\n`;
}

/** 生成追加新条目后的 journal 文本；已有内容按原始换行保留，只在末尾追加。 */
export function composeJournalText(destText, month, newEntries) {
  let content = destText == null || String(destText).trim() === '' ? journalHeader(month) : String(destText);
  if (content && !content.endsWith('\n')) content += '\n';
  for (const e of newEntries) {
    // 保留条目原始文本；只去掉条目开头/结尾用于分段的空行，避免重复空行但保留尾随空格与 CRLF。
    const text = String(e.text).replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
    if (!text) continue;
    content += `${text}\n\n`;
  }
  return content;
}

/** 读取主工作树全部月份 journal 的规范化条目（apply 前复查跨月冲突用）。 */
function readMainJournalEntries(mainRoot) {
  const dir = trailPaths(mainRoot).journal;
  const out = [];
  if (!exists(dir)) return out;
  if (!isPlainObjectOrDir(dir)) throw new Error('主工作树 journal 路径不是目录');
  let files;
  try {
    files = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取主工作树 journal 目录：${err.message}`);
  }
  for (const f of files) {
    if (!f.isFile()) continue;
    const m = JOURNAL_FILE_RE.exec(f.name);
    if (!m) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(dir, f.name), 'utf8');
    } catch (err) {
      throw new Error(`无法读取主工作树 journal ${f.name}：${err.message}`);
    }
    for (const entry of splitJournalEntries(text).entries) {
      out.push({ month: m[1], text: normalizedEntry(entry) });
    }
  }
  return out;
}

/**
 * 在真正写入前，按主根当前全部月份 journal 重新决定要追加哪些条目。
 * - 完全相同或同任务 ID 且正文一致（跨月/同月）→ 跳过不追加；
 * - 同任务 ID 但正文不同 → 抛错（由 applyCleanupRecords 捕获并回滚）。
 */
function pickEntriesToAppend(newEntries, month, mainEntries) {
  const toAppend = [];
  for (const e of newEntries) {
    const norm = normalizedEntry(e.text);
    if (!norm) continue;
    if (mainEntries.some((x) => x.text === norm) || toAppend.some((x) => normalizedEntry(x.text) === norm)) continue;
    if (e.id) {
      const sameId = mainEntries.filter((x) => entryTaskId(x.text) === e.id);
      if (sameId.some((x) => entryBody(x.text) === entryBody(e.text))) continue;
      const different = sameId.find((x) => entryBody(x.text) !== entryBody(e.text));
      if (different) {
        throw new Error(
          `写入 journal ${month}.md 前复查发现任务 ${e.id} 已在主工作树 .trail/journal/${different.month}.md 有不同条目（正文不一致），未追加也未删除 worktree`,
        );
      }
    }
    toAppend.push(e);
  }
  return toAppend;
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

/**
 * 逐文件递归复制归档目录。不使用 fs.cpSync：Node 24.12 在 Windows 上对含 logs/
 * 子目录的归档调用 fs.cpSync 会直接快速失败（0xC0000409），逐文件复制可正常完成。
 * 源归档已在 scanWorktreeArchives 中按普通文件/目录校验；这里仍拒绝符号链接与非常规文件。
 */
function copyArchiveTree(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) throw new Error(`归档中包含符号链接：${src}`);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, ent.name);
      const d = path.join(dest, ent.name);
      if (ent.isSymbolicLink()) throw new Error(`归档中包含符号链接：${s}`);
      if (ent.isDirectory()) copyArchiveTree(s, d);
      else if (ent.isFile()) fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL);
      else throw new Error(`归档中包含非常规文件：${s}`);
    }
    return;
  }
  if (st.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    return;
  }
  throw new Error(`归档中包含非常规文件：${src}`);
}

function copyArchiveToTemp(src, dest) {
  const parent = path.dirname(dest);
  ensureDir(parent);
  const tmp = path.join(parent, `.${path.basename(dest)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    copyArchiveTree(src, tmp);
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
      // 写前复查主根全部月份：其它月份在计划生成后被外部改写时，同任务不同正文应冲突失败；
      // 同任务正文一致或完全相同条目则跳过不追加（跨月去重）。
      const toAppend = pickEntriesToAppend(j.newEntries, j.month, readMainJournalEntries(mainRoot));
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
