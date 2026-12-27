import fs from 'node:fs';
import path from 'node:path';
import {
  fail,
  exists,
  readText,
  writeTextAtomic,
  ensureDir,
  rel,
  clip,
  localIso,
  localDateTimeCompact,
} from './util.mjs';
import { git } from './git.mjs';
import { DEFAULT_KNOWLEDGE_PATHS } from './constants.mjs';

const SKIP_DIRS = new Set(['models', '.cache', '.runtime', 'node_modules', '.git']);
const TEXT_RE = /\.(md|txt)$/i;
const TASKS_INDEX_TITLE = 'Trellis 导入：任务索引';
const AGENTS_BLOCK_RE = /<!--\s*TRELLIS:START\s*-->[\s\S]*?<!--\s*TRELLIS:END\s*-->/i;

function norm(p) {
  return String(p).replace(/\\/g, '/');
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function walkFiles(dir, out = [], skip = SKIP_DIRS) {
  if (!exists(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (skip.has(ent.name)) continue;
      walkFiles(abs, out, skip);
    } else if (ent.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

function copyTreePortable(src, dest, { copyFileSync = fs.copyFileSync } = {}) {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) {
    throw new Error(`EXDEV 回退不支持符号链接：${src}；请改用同盘备份目录或手工迁移。`);
  }
  if (stat.isDirectory()) {
    ensureDir(dest);
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, ent.name);
      const d = path.join(dest, ent.name);
      if (ent.isSymbolicLink()) {
        throw new Error(`EXDEV 回退不支持符号链接：${s}；请改用同盘备份目录或手工迁移。`);
      }
      if (ent.isDirectory()) copyTreePortable(s, d, { copyFileSync });
      else if (ent.isFile()) copyFileSync(s, d, fs.constants.COPYFILE_EXCL);
      else throw new Error(`EXDEV 回退只支持普通文件与目录：${s}`);
    }
    return;
  }
  if (stat.isFile()) {
    ensureDir(path.dirname(dest));
    copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    return;
  }
  throw new Error(`EXDEV 回退只支持普通文件与目录：${src}`);
}

/** 移动路径：同盘 rename；EXDEV 时逐文件复制（不依赖 fs.cpSync），失败清理目标并保留源。 */
export function movePath(
  src,
  dest,
  {
    renameSync = fs.renameSync,
    copyFileSync = fs.copyFileSync,
    removeSync = (target) => fs.rmSync(target, { recursive: true, force: true }),
    onCopied = null,
  } = {},
) {
  ensureDir(path.dirname(dest));
  try {
    renameSync(src, dest);
    return;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
  }
  if (exists(dest)) throw new Error(`EXDEV 回退目标已存在：${dest}；未覆盖或删除已有目标。`);
  try {
    copyTreePortable(src, dest, { copyFileSync });
  } catch (copyErr) {
    try {
      fs.rmSync(dest, { recursive: true, force: true });
    } catch {
      /* 目标清理失败时保留错误现场，原始复制错误优先返回 */
    }
    throw copyErr;
  }
  if (typeof onCopied === 'function') onCopied();
  removeSync(src);
}

function stripTrellisBlock(content, block) {
  let out = String(content || '').replace(block, '');
  out = out.replace(/^[ \t]*\r?\n/, '').replace(/^[ \t]*\r?\n/, '');
  if (out && !out.endsWith('\n')) out += '\n';
  return out;
}

function addAgentsBlock(content, block) {
  const cur = String(content || '');
  if (cur.includes(block.trim())) return { content: cur, changed: false };
  const trimmedBlock = block.trimEnd();
  if (!cur.trim()) return { content: `${trimmedBlock}\n`, changed: true };
  return { content: `${trimmedBlock}\n\n${cur.replace(/^\s*\r?\n/, '')}`, changed: true };
}

function findHookScriptRefs(command) {
  const text = String(command || '');
  const refs = [];
  const re = /(?:\.zcode[\\/]hooks[\\/][^"'\s)]+|\.trellis[\\/][^"'\s)]+)/gi;
  for (const m of text.matchAll(re)) {
    const p = norm(m[0]).replace(/[.,;]+$/, '');
    if (p && !refs.includes(p)) refs.push(p);
  }
  return refs;
}

function readZcodeConfig(root) {
  const file = path.join(root, '.zcode', 'config.json');
  if (!exists(file)) return { exists: false, file, rel: '.zcode/config.json', data: null, raw: null, parseError: null };
  const raw = readText(file);
  try {
    return { exists: true, file, rel: '.zcode/config.json', data: JSON.parse(raw), raw, parseError: null };
  } catch (err) {
    return { exists: true, file, rel: '.zcode/config.json', data: null, raw, parseError: String(err.message || err) };
  }
}

/** Trellis 导入询问的单行答案：只有明确的 n/no/否/0 才不导入，其余（含直接回车）默认导入。 */
export function parseImportAnswer(answer) {
  return !['n', 'no', '否', '0'].includes(String(answer ?? '').trim().toLowerCase());
}

function inspectHookEntry(entry, root) {
  const scripts = [];
  for (const h of Array.isArray(entry?.hooks) ? entry.hooks : []) {
    for (const ref of findHookScriptRefs(h?.command)) {
      if (ref.startsWith('.zcode/hooks/')) {
        const abs = path.join(root, ...ref.split('/'));
        if (exists(abs) && isDir(abs) === false) scripts.push(ref);
      }
    }
  }
  if (/trellis/i.test(JSON.stringify(entry))) return { isTrellis: true, scripts };
  for (const h of Array.isArray(entry?.hooks) ? entry.hooks : []) {
    for (const ref of findHookScriptRefs(h?.command)) {
      if (ref.startsWith('.trellis/')) return { isTrellis: true, scripts };
      if (ref.startsWith('.zcode/hooks/')) {
        try {
          if (/trellis/i.test(readText(path.join(root, ...ref.split('/'))))) return { isTrellis: true, scripts };
        } catch {
          /* ignore unreadable hook */
        }
      }
    }
  }
  return { isTrellis: false, scripts };
}

/** 检测项目里的 Trellis 资产与触发点（只读）。 */
export function detectTrellis(root) {
  const assets = [];
  const seenAssets = new Set();
  const addAsset = (relPath) => {
    const p = norm(relPath);
    if (seenAssets.has(p)) return;
    const abs = path.join(root, ...p.split('/'));
    if (!exists(abs)) return;
    seenAssets.add(p);
    assets.push({ path: p, type: isDir(abs) ? 'dir' : 'file' });
  };

  addAsset('.trellis');
  for (const base of ['.zcode/skills', '.zcode/agents', '.agents/skills', '.codex/agents', '.codex/skills', '.dsh/skills']) {
    const dir = path.join(root, ...base.split('/'));
    if (!isDir(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (/^trellis(?:-|$)/i.test(ent.name)) addAsset(`${base}/${ent.name}`);
    }
  }
  const cmdDir = path.join(root, '.zcode', 'commands');
  if (isDir(cmdDir)) {
    for (const ent of fs.readdirSync(cmdDir, { withFileTypes: true })) {
      if (/^trellis(?:-|$)/i.test(ent.name)) addAsset(`.zcode/commands/${ent.name}`);
    }
  }

  const warnings = [];
  const hookEntries = [];
  const hookScripts = [];
  const config = readZcodeConfig(root);
  if (config.exists && config.parseError) warnings.push(`.zcode/config.json 解析失败：${config.parseError}`);
  if (config.parseError) {
    // 仍备份原配置，但不自动改写（避免破坏未知内容）
  }
  const events = config.data?.hooks?.events;
  if (events && typeof events === 'object') {
    for (const [event, arr] of Object.entries(events)) {
      if (!Array.isArray(arr)) continue;
      for (const entry of arr) {
        const info = inspectHookEntry(entry, root);
        if (!info.isTrellis) continue;
        hookEntries.push({ event, entry });
        for (const s of info.scripts) if (!hookScripts.includes(s)) hookScripts.push(s);
      }
    }
  }
  for (const s of hookScripts) addAsset(s);

  const agentsBlocks = [];
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const abs = path.join(root, file);
    if (!exists(abs)) continue;
    const content = readText(abs);
    const matches = [...content.matchAll(new RegExp(AGENTS_BLOCK_RE.source, 'gi'))];
    if (matches.length === 0) continue;
    let rest = content;
    for (const m of matches) {
      agentsBlocks.push({ file, block: m[0] });
      rest = rest.replace(m[0], '');
    }
    if (/\btrellis\b/i.test(rest)) warnings.push(`${file} 在 TRELLIS 块外仍出现 trellis 字样，未自动改写，请人工确认`);
  }

  const found = assets.length > 0 || agentsBlocks.length > 0 || hookEntries.length > 0;
  return { found, assets, hookEntries, hookScripts, agentsBlocks, config, warnings };
}

export function formatDetection(detection) {
  if (!detection.found) return ['未检测到 Trellis 资产。'];
  const lines = [];
  lines.push(`检测到 Trellis 资产：${detection.assets.length} 项、${detection.agentsBlocks.length} 个指令块、${detection.hookEntries.length} 个 hooks`);
  for (const a of detection.assets) lines.push(`  - ${a.path}${a.type === 'dir' ? '/' : ''}`);
  for (const b of detection.agentsBlocks) lines.push(`  - ${b.file} 的 TRELLIS 指令块`);
  for (const h of detection.hookEntries) lines.push(`  - hook ${h.event}: ${clip(JSON.stringify(h.entry), 120)}`);
  for (const w of detection.warnings || []) lines.push(`  ! ${w}`);
  return lines;
}

function uniqueDir(base) {
  if (!exists(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const d = `${base}-${i}`;
    if (!exists(d)) return d;
  }
  fail(`无法生成唯一备份目录：${base}`);
}

function ensureBackupIgnored(root, backupDir) {
  const relBak = norm(rel(root, backupDir));
  if (relBak.startsWith('..') || path.isAbsolute(relBak)) return { ignored: false, note: 'backup outside repo' };
  let check = git(root, ['check-ignore', '-q', `${relBak}/`], { allowFailure: true });
  let excludeAbs = null;
  if (check.status !== 0) {
    const info = git(root, ['rev-parse', '--git-path', 'info/exclude'], { allowFailure: true });
    if (info.status === 0) {
      const rawOut = String(info.stdout || '').trim();
      excludeAbs = path.isAbsolute(rawOut) ? rawOut : path.resolve(root, rawOut);
      let ex = exists(excludeAbs) ? readText(excludeAbs) : '';
      const pat = `${relBak}/`;
      const existing = ex.split(/\r?\n/).map((l) => l.trim());
      if (!existing.includes(pat) && !existing.includes(relBak)) {
        ex += `${ex && !ex.endsWith('\n') ? '\n' : ''}# Trail backup (auto)\n${pat}\n`;
        ensureDir(path.dirname(excludeAbs));
        writeTextAtomic(excludeAbs, ex);
      }
      check = git(root, ['check-ignore', '-q', `${relBak}/`], { allowFailure: true });
    }
  }
  if (check.status !== 0) fail(`无法让备份目录被 git 忽略：${relBak}/；请先检查 .git/info/exclude 或 --bak-dir。`);
  return { ignored: true, excludePath: excludeAbs };
}

function writeRestoreReadme(backupDir, manifest) {
  const lines = [
    '# Trellis 备份恢复说明',
    '',
    `- 备份时间：${manifest.createdAt}`,
    `- 源项目：\`${manifest.sourceRoot}\``,
    `- 备份目录：\`${manifest.backupDir}\``,
    '',
    '## 一键恢复',
    '',
    '```bash',
    `trail restore-trellis "${manifest.backupRel || manifest.backupDir}"`,
    '```',
    '',
    '恢复会按 `MANIFEST.json` 把移动的 Trellis 文件移回原路径，并把 TRELLIS 指令块与 hooks 并回 `AGENTS.md`/`CLAUDE.md` 与 `.zcode/config.json`；Trail 自身文件不会被删除。',
    '',
    '## 手工恢复',
    '',
    '1. 把本目录下的 `.trellis/` 与 `.zcode/...` 移回 `MANIFEST.json` 的 `moved[].from` 路径。',
    '2. 把 `AGENTS.md` / `CLAUDE.md` 的原始备份（如有）合并回去。',
    '3. 把 `MANIFEST.json` 的 `hooksRemoved` 条目并回 `.zcode/config.json`。',
    '',
    '不要直接删除本目录；它保留 Trellis 的完整原始内容。',
    '',
  ];
  writeTextAtomic(path.join(backupDir, 'RESTORE.md'), lines.join('\n'));
}

/** 备份并停用 Trellis：移动资产、移除 Trellis 指令块与 hooks，写 MANIFEST/RESTORE。 */
export function migrateTrellis(root, detection, { bakDir, moveOptions } = {}) {
  const stamp = localDateTimeCompact();
  const base = path.join(bakDir ? path.resolve(root, bakDir) : path.join(root, 'bak'), `trellis-${stamp}`);
  const backupDir = uniqueDir(base);
  ensureDir(backupDir);
  const ignoreInfo = ensureBackupIgnored(root, backupDir);
  const backupRel = norm(rel(root, backupDir));
  const manifest = {
    version: 1,
    tool: 'trail',
    status: 'in_progress',
    createdAt: localIso(),
    sourceRoot: root,
    backupDir,
    backupRel: backupRel.startsWith('..') ? null : backupRel,
    gitIgnored: ignoreInfo.ignored,
    gitExclude: ignoreInfo.excludePath || null,
    moved: [],
    agentsBlocks: [],
    hooksRemoved: [],
    configBackup: null,
    warnings: detection.warnings || [],
  };
  const manifestPath = path.join(backupDir, 'MANIFEST.json');
  const flush = () => {
    writeTextAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeRestoreReadme(backupDir, manifest);
  };
  flush();
  try {
    for (const asset of detection.assets) {
      const src = path.join(root, ...asset.path.split('/'));
      if (!exists(src)) continue;
      const dest = path.join(backupDir, ...asset.path.split('/'));
      if (exists(dest)) fail(`备份目标已存在：${rel(backupDir, dest)}`);
      const movedEntry = { from: asset.path, to: asset.path, type: asset.type };
      let recorded = false;
      const recordMoved = () => {
        if (recorded) return;
        recorded = true;
        manifest.moved.push(movedEntry);
        flush();
      };
      movePath(src, dest, {
        ...(moveOptions || {}),
        onCopied: () => {
          // EXDEV 复制已完成即先登记并落盘，再删源；删源失败时备份清单仍可追溯这份完整副本。
          recordMoved();
          if (moveOptions && typeof moveOptions.onCopied === 'function') moveOptions.onCopied();
        },
      });
      recordMoved();
    }

    const byFile = new Map();
    for (const b of detection.agentsBlocks) {
      if (!byFile.has(b.file)) byFile.set(b.file, []);
      byFile.get(b.file).push(b.block);
    }
    for (const [file, blocks] of byFile) {
      const abs = path.join(root, ...file.split('/'));
      const original = readText(abs);
      const backupFile = path.join(backupDir, ...file.split('/'));
      ensureDir(path.dirname(backupFile));
      writeTextAtomic(backupFile, original);
      let stripped = original;
      for (const block of blocks) stripped = stripTrellisBlock(stripped, block);
      writeTextAtomic(abs, stripped);
      for (const block of blocks) manifest.agentsBlocks.push({ file, block });
      flush();
    }

    if (detection.config?.exists) {
      const cfgAbs = path.join(root, '.zcode', 'config.json');
      const cfgBackupAbs = path.join(backupDir, '.zcode', 'config.json');
      ensureDir(path.dirname(cfgBackupAbs));
      writeTextAtomic(cfgBackupAbs, readText(cfgAbs));
      manifest.configBackup = '.zcode/config.json';
      const planned =
        detection.config.data && detection.hookEntries.length > 0
          ? detection.hookEntries.map((h) => ({ event: h.event, entry: h.entry }))
          : [];
      manifest.hooksRemoved = planned;
      flush();
      if (planned.length > 0) {
        const removeKeys = new Set(detection.hookEntries.map((h) => `${h.event}\u0000${JSON.stringify(h.entry)}`));
        const next = JSON.parse(JSON.stringify(detection.config.data));
        const events = next?.hooks?.events;
        if (events && typeof events === 'object') {
          for (const [event, arr] of Object.entries(events)) {
            if (!Array.isArray(arr)) continue;
            events[event] = arr.filter((e) => !removeKeys.has(`${event}\u0000${JSON.stringify(e)}`));
          }
        }
        writeTextAtomic(cfgAbs, `${JSON.stringify(next, null, 2)}\n`);
      }
    }
    manifest.status = 'complete';
    flush();
    return { backupDir, backupRel: manifest.backupRel, manifest, ignoreInfo };
  } catch (err) {
    manifest.status = 'failed';
    manifest.error = String(err && err.message ? err.message : err);
    try {
      flush();
    } catch {
      /* keep original error */
    }
    if (err && typeof err === 'object') err.backupDir = backupDir;
    throw err;
  }
}

function mdCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function parseTask(dirRel, abs, taskRel) {
  try {
    const obj = JSON.parse(readText(abs));
    return {
      ok: true,
      id: obj.id || obj.name || path.basename(dirRel),
      title: obj.title || obj.name || obj.id || path.basename(dirRel),
      status: obj.status || '',
      priority: obj.priority || '',
      branch: obj.branch || '',
      commit: obj.commit || '',
      createdAt: obj.createdAt || obj.created_at || '',
      dirRel,
      taskRel,
    };
  } catch {
    return { ok: false };
  }
}

function parseJsonl(abs) {
  const entries = [];
  let bad = 0;
  for (const line of readText(abs).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      if (!obj || typeof obj !== 'object') {
        bad += 1;
        continue;
      }
      entries.push({
        file: obj.file || obj.path || obj.target || '',
        reason: obj.reason || obj.why || obj.note || '',
      });
    } catch {
      bad += 1;
    }
  }
  return { entries, bad };
}

/** 把 Trellis 文档与任务元数据导入为 Trail 可 recall 的 Markdown（保留 _raw 原始 JSON/JSONL）。 */
export function importTrellisDocs(backupDir, root) {
  const srcTrellis = path.join(backupDir, '.trellis');
  if (!exists(srcTrellis)) {
    return {
      destRel: null,
      noTrellis: true,
      docs: 0,
      docBytes: 0,
      taskJson: 0,
      jsonl: 0,
      rawBytes: 0,
      tasksIndexed: 0,
      contexts: 0,
      skipped: 0,
      parseFailures: 0,
      badJsonlLines: 0,
      contextFiles: [],
      tasks: 0,
    };
  }
  const cfgFile = path.join(root, '.trail', 'config.json');
  let cfg = {};
  if (exists(cfgFile)) {
    try {
      cfg = JSON.parse(readText(cfgFile));
    } catch (err) {
      fail(`.trail/config.json 不是合法 JSON，已中止导入（未改动任何文件）：${err.message}`);
    }
  }
  const stamp = localDateTimeCompact();
  const importedRoot = path.join(root, '.trail', 'imported');
  let dest = path.join(importedRoot, 'trellis');
  if (exists(dest) && fs.readdirSync(dest).length > 0) {
    let candidate = path.join(importedRoot, `trellis-${stamp}`);
    for (let i = 2; exists(candidate); i += 1) candidate = path.join(importedRoot, `trellis-${stamp}-${i}`);
    dest = candidate;
  }
  ensureDir(dest);
  const counts = {
    docs: 0,
    docBytes: 0,
    taskJson: 0,
    jsonl: 0,
    rawBytes: 0,
    tasksIndexed: 0,
    contexts: 0,
    skipped: 0,
    parseFailures: 0,
    badJsonlLines: 0,
  };
  const copyDoc = (abs, relFromTrellis) => {
    const target = path.join(dest, ...relFromTrellis.split('/'));
    ensureDir(path.dirname(target));
    fs.copyFileSync(abs, target);
    counts.docs += 1;
    counts.docBytes += fs.statSync(abs).size;
  };

  for (const section of ['spec', 'workspace', 'research']) {
    const dir = path.join(srcTrellis, section);
    for (const abs of walkFiles(dir)) {
      const relTrellis = norm(path.relative(srcTrellis, abs));
      if (!TEXT_RE.test(abs) || fs.statSync(abs).size > 5 * 1024 * 1024) {
        counts.skipped += 1;
        continue;
      }
      copyDoc(abs, relTrellis);
    }
  }

  const tasksRoot = path.join(srcTrellis, 'tasks');
  const tasks = new Map(); // dirRel -> task
  const contexts = new Map(); // dirRel -> { impl: [], check: [] }
  let tasksWithBadJson = new Set();
  for (const abs of walkFiles(tasksRoot)) {
    const relTrellis = norm(path.relative(srcTrellis, abs));
    const relTasks = norm(path.relative(tasksRoot, abs));
    const base = path.basename(abs);
    const size = fs.statSync(abs).size;
    if (TEXT_RE.test(abs) && size <= 5 * 1024 * 1024) {
      copyDoc(abs, relTrellis);
      continue;
    }
    if (base === 'task.json' || base === 'check.jsonl' || base === 'implement.jsonl') {
      const rawRel = norm(path.join('_raw', relTrellis));
      const rawTarget = path.join(dest, ...rawRel.split('/'));
      ensureDir(path.dirname(rawTarget));
      fs.copyFileSync(abs, rawTarget);
      counts.rawBytes += size;
      const dirRel = norm(path.dirname(relTasks));
      if (base === 'task.json') {
        counts.taskJson += 1;
        const parsed = parseTask(dirRel, abs, relTrellis);
        if (parsed.ok) {
          tasks.set(dirRel, parsed);
          counts.tasksIndexed += 1;
        } else {
          counts.parseFailures += 1;
          tasksWithBadJson.add(dirRel);
        }
      } else {
        counts.jsonl += 1;
        const ctx = contexts.get(dirRel) || { impl: [], check: [] };
        const parsed = parseJsonl(abs);
        counts.badJsonlLines += parsed.bad;
        if (base === 'implement.jsonl') ctx.impl.push(...parsed.entries);
        else ctx.check.push(...parsed.entries);
        contexts.set(dirRel, ctx);
      }
      continue;
    }
    counts.skipped += 1;
  }

  const taskList = [...tasks.values()].sort((a, b) => a.dirRel.localeCompare(b.dirRel));
  const taskLines = [
    `# ${TASKS_INDEX_TITLE}`,
    '',
    `> 由 Trellis 备份 \`${norm(rel(root, backupDir))}\` 的 task.json 确定性转换；导入时间：${localIso()}。`,
    '> 这是只读知识索引，**不是 Trail 活跃/归档任务**；不会出现在 trail status / trail resume 的任务列表。',
    '',
    '| 任务 | 标题 | 状态 | 优先级 | 分支 | Commit | 原目录 |',
    '|---|---|---|---|---|---|---|',
    ...(taskList.length
      ? taskList.map((t) => `| ${mdCell(t.id)} | ${mdCell(t.title)} | ${mdCell(t.status)} | ${mdCell(t.priority)} | ${mdCell(t.branch)} | ${mdCell(t.commit)} | \`${mdCell(t.taskRel.replace(/\/task\.json$/, ''))}\` |`)
      : ['| （未找到可解析的 task.json） |  |  |  |  |  |  |']),
    '',
  ];
  writeTextAtomic(path.join(dest, 'TASKS.md'), taskLines.join('\n'));

  const contextFiles = [];
  for (const dirRel of [...contexts.keys()].sort()) {
    const ctx = contexts.get(dirRel);
    const task = tasks.get(dirRel);
    const title = task?.title || path.basename(dirRel);
    const taskDirRel = norm(path.join('tasks', dirRel));
    const lines = [
      `# 任务上下文：${title}`,
      '',
      `> 由 Trellis 的 check.jsonl / implement.jsonl 转换；原目录：\`${taskDirRel}\`。只读上下文清单，不是 Trail 任务状态。`,
      '',
      '## 实现时读过的文件',
      '',
      ...(ctx.impl.length ? ctx.impl.map((e) => `- \`${e.file || '（未写 file）'}\`${e.reason ? ` — ${e.reason.replace(/\r?\n/g, ' ')}` : ''}`) : ['- 无。']),
      '',
      '## 检查时读过的文件',
      '',
      ...(ctx.check.length ? ctx.check.map((e) => `- \`${e.file || '（未写 file）'}\`${e.reason ? ` — ${e.reason.replace(/\r?\n/g, ' ')}` : ''}`) : ['- 无。']),
      '',
    ];
    ensureDir(path.dirname(path.join(dest, ...taskDirRel.split('/'))));
    writeTextAtomic(path.join(dest, ...taskDirRel.split('/'), 'CONTEXT.md'), lines.join('\n'));
    counts.contexts += 1;
    contextFiles.push(`${taskDirRel}/CONTEXT.md`);
  }

  const destRel = norm(rel(root, dest));
  const importLines = [
    '# Trellis 导入说明',
    '',
    `- 导入时间：${localIso()}`,
    `- 来源备份：\`${norm(rel(root, backupDir))}\``,
    `- 导入目录：\`${destRel}\``,
    `- 原样复制的 md/txt：${counts.docs} 个（${counts.docBytes} 字节）`,
    `- 原始任务元数据：task.json ${counts.taskJson} 个、jsonl ${counts.jsonl} 个（${counts.rawBytes} 字节，放在 \`_raw/\`）`,
    `- 生成的 TASKS.md：${taskList.length} 个任务索引`,
    `- 生成的 CONTEXT.md：${counts.contexts} 个`,
    `- 遍历到的非文档/被跳过文件：${counts.skipped} 个；另有整目录跳过（models/.cache/.runtime/scripts/agents）与 .trellis 根下工具文件（workflow.md/config.yaml 等）不逐个计数`,
    `- 解析失败：task.json ${counts.parseFailures} 个、jsonl 坏行 ${counts.badJsonlLines} 行`,
    '',
    '## 识别说明',
    '',
    '- 本目录已加入 `.trail/config.json` 的 `knowledgePaths`；`trail recall` 在 knowledgePaths 分支只扫描 `.md/.txt`，因此能搜到原 md/txt、`TASKS.md` 与各任务 `CONTEXT.md`。',
    '- `_raw/` 里的原始 JSON/JSONL 仅用于 `read` 查阅细节；`trail recall` 不会扫描它们。',
    '- 旧 Trellis 任务只作为只读知识，不会成为 Trail 活跃/归档任务；不会出现在 `trail status` / `trail resume` 的任务列表。',
    '',
  ];
  writeTextAtomic(path.join(dest, 'IMPORT.md'), importLines.join('\n'));

  // 更新配置 knowledgePaths 与 INDEX
  const kp = Array.isArray(cfg.knowledgePaths) ? cfg.knowledgePaths : [...DEFAULT_KNOWLEDGE_PATHS];
  if (!kp.includes(destRel)) kp.push(destRel);
  cfg.knowledgePaths = kp;
  ensureDir(path.dirname(cfgFile));
  writeTextAtomic(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`);

  const indexFile = path.join(root, '.trail', 'INDEX.md');
  if (exists(indexFile)) {
    const cur = readText(indexFile);
    if (!cur.includes(destRel)) {
      const line = `- \`${destRel}/\` — 从 Trellis 备份导入的文档与任务索引（入口 \`${destRel}/IMPORT.md\`、\`TASKS.md\`）。\n`;
      writeTextAtomic(indexFile, `${cur}${cur.endsWith('\n') ? '' : '\n'}\n${line}`);
    }
  }
  return { destRel, ...counts, contextFiles, tasks: taskList.length };
}

/** 按备份 manifest 恢复 Trellis 资产、指令块与 hooks；保留 Trail 自己的安装。 */
export function restoreTrellis(root, backupArg) {
  let backupDir = null;
  if (backupArg) {
    backupDir = path.isAbsolute(backupArg) ? backupArg : path.resolve(root, backupArg);
  } else {
    const base = path.join(root, 'bak');
    if (isDir(base)) {
      const dirs = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && /^trellis-/i.test(e.name)).map((e) => e.name).sort();
      if (dirs.length) backupDir = path.join(base, dirs[dirs.length - 1]);
    }
  }
  if (!backupDir || !isDir(backupDir)) fail('找不到 Trellis 备份目录；用法：trail restore-trellis [bak/trellis-...]');
  const manifestFile = path.join(backupDir, 'MANIFEST.json');
  if (!exists(manifestFile)) fail(`备份缺少 MANIFEST.json：${manifestFile}`);
  let manifest;
  try {
    manifest = JSON.parse(readText(manifestFile));
  } catch (err) {
    fail(`MANIFEST.json 解析失败：${err.message}`);
  }

  // 1) 全量预检：冲突/缺文件任一成立 → 不改任何文件（允许恢复中断后的重试：源已移走且目标已在 = 已恢复）
  const conflicts = [];
  const missing = [];
  const toMove = [];
  let alreadyRestored = 0;
  for (const item of manifest.moved || []) {
    const dest = path.join(root, ...item.from.split('/'));
    const src = path.join(backupDir, ...(item.to || item.from).split('/'));
    const srcOk = exists(src);
    const destOk = exists(dest);
    if (srcOk && destOk) conflicts.push(item.from);
    else if (srcOk && !destOk) toMove.push({ item, src, dest });
    else if (!srcOk && destOk) alreadyRestored += 1;
    else missing.push(item.from);
  }
  if (conflicts.length) fail(`恢复被拒绝：以下原路径已存在，未覆盖任何文件：${conflicts.join('、')}`);
  if (missing.length) fail(`备份缺少文件且原路径不存在，无法恢复（未改动任何文件）：${missing.join('、')}`);

  // 2) 预先准备 AGENTS/CLAUDE 写入与 config 解析，避免资产移回后才失败
  const agentWrites = [];
  let agentFiles = 0;
  const agentGroups = new Map();
  for (const b of manifest.agentsBlocks || []) {
    if (!agentGroups.has(b.file)) agentGroups.set(b.file, []);
    agentGroups.get(b.file).push(b.block);
  }
  for (const [file, blocks] of agentGroups) {
    const abs = path.join(root, ...file.split('/'));
    let content = exists(abs) ? readText(abs) : '';
    let changed = false;
    for (const block of blocks) {
      const next = addAgentsBlock(content, block);
      if (next.changed) {
        content = next.content;
        changed = true;
      }
    }
    if (changed) {
      agentWrites.push({ abs, content });
      agentFiles += 1;
    }
  }

  let cfgFile = null;
  let cfgNext = null;
  let hooksAdded = 0;
  if (Array.isArray(manifest.hooksRemoved) && manifest.hooksRemoved.length > 0) {
    cfgFile = path.join(root, '.zcode', 'config.json');
    let cfg = {};
    if (exists(cfgFile)) {
      try {
        cfg = JSON.parse(readText(cfgFile));
      } catch (err) {
        fail(`.zcode/config.json 不是合法 JSON，无法恢复 hooks（未改动任何文件）：${err.message}`);
      }
    }
    cfg.hooks = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
    cfg.hooks.enabled = true;
    cfg.hooks.events = cfg.hooks.events && typeof cfg.hooks.events === 'object' ? cfg.hooks.events : {};
    for (const h of manifest.hooksRemoved) {
      if (!cfg.hooks.events[h.event] || !Array.isArray(cfg.hooks.events[h.event])) cfg.hooks.events[h.event] = [];
      const arr = cfg.hooks.events[h.event];
      const key = JSON.stringify(h.entry);
      if (!arr.some((e) => JSON.stringify(e) === key)) {
        arr.push(h.entry);
        hooksAdded += 1;
      }
    }
    cfgNext = `${JSON.stringify(cfg, null, 2)}\n`;
  }

  // 3) 先写 AGENTS/CLAUDE（失败时资产仍在备份、未移动），再移动资产（允许重试跳过已恢复），最后写 config
  for (const w of agentWrites) writeTextAtomic(w.abs, w.content);
  let moved = 0;
  for (const { src, dest } of toMove) {
    movePath(src, dest);
    moved += 1;
  }
  if (cfgNext) {
    ensureDir(path.dirname(cfgFile));
    writeTextAtomic(cfgFile, cfgNext);
  }
  return { backupDir, moved, alreadyRestored, agentFiles, hooksAdded };
}
