/**
 * Trail Panel：只读任务面板。
 *
 * 数据口径：
 * - 当前仓库默认读取主工作树 + 已注册 worktree（discoverWorkspaces）的活跃任务与归档任务；
 * - 任务门禁复用 approvalGate / checkGate / evidenceGate / reviewGate / evaluateTaskNext（与 trail next 同口径）；
 * - 只有「面板所在仓库的主工作树」会计算一次当前代码指纹并缓存复用；其他仓库、其他 worktree 与归档任务
 *   不计算当前工作树指纹，只展示已存证据/记录（freshness 标 unchecked/archived），避免主根代其他工作区判定；
 * - 归档任务按收尾时的记录展示最终门禁：缺文件/旧任务缺回执时显示「未记录」或按存档结论展示，不伪装成失败或通过。
 *
 * 只读保证：读取过程只调用 fs 读操作、git 只读查询与规则判定，不写 NOW.md / owner / 任务记录 / journal；
 * 写索引文件（默认 ~/.trail/panel-repos.json）只有三条路径：显式 --add-repo / --remove-repo，
 * 以及 trail init 安装成功后调用 registerPanelRepo；面板自身读取不写，不碰业务仓库。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  TrailError,
  fail,
  exists,
  readText,
  writeTextAtomic,
  parseArgs,
  parseFrontmatter,
  isPlaceholder,
  localIso,
  ok,
  info,
} from './util.mjs';
import { DEFAULT_CONFIG, DEFAULT_KNOWLEDGE_PATHS, DEFAULT_REVIEW_CONFIG } from './constants.mjs';
import { readConfig, discoverWorkspaces } from './store.mjs';
import { approvalGate, checkGate, evidenceGate, reviewGate, readTaskFile } from './gates.mjs';
import { computeFingerprints, mainWorktreeRoot } from './git.mjs';
import { evaluateTaskNext } from './next.mjs';
import { renderPanelHtml } from './panel-html.mjs';

const PANEL_VERSION = 1;
const INDEX_VERSION = 1;

const RUNNING_PHASE_STATES = ['running', 'check', 'review', 'finish'];

const ACTION_META = {
  'trail-think': { label: '补齐简报', state: 'think' },
  'wait-approval': { label: '等待批准', state: 'wait' },
  'trail-build': { label: '继续实现', state: 'running' },
  'trail-check': { label: '待检查', state: 'check' },
  'trail-review': { label: '待评审', state: 'review' },
  'trail-finish': { label: '可收尾', state: 'finish' },
  blocked: { label: '阻塞', state: 'blocked' },
  idle: { label: '空闲', state: 'think' },
  done: { label: '已完成', state: 'done' },
};

const STATE_META = {
  think: { label: '准备简报' },
  wait: { label: '等待批准' },
  running: { label: '运行中' },
  check: { label: '待检查' },
  review: { label: '待评审' },
  finish: { label: '可收尾' },
  blocked: { label: '阻塞' },
  done: { label: '已完成' },
};

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function canonicalKey(p) {
  const abs = path.resolve(p);
  let real = abs;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    real = abs;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function fallbackConfig() {
  return {
    ...DEFAULT_CONFIG,
    checks: [],
    knowledgePaths: [...DEFAULT_KNOWLEDGE_PATHS],
    review: {
      ...DEFAULT_REVIEW_CONFIG,
      riskPatterns: [...DEFAULT_REVIEW_CONFIG.riskPatterns],
    },
  };
}

// ---------------------------------------------------------------------------
// 索引文件（只记仓库绝对路径；默认 ~/.trail/panel-repos.json）
// ---------------------------------------------------------------------------

export function defaultIndexPath() {
  return path.join(os.homedir(), '.trail', 'panel-repos.json');
}

export function resolveIndexPath(cwd, configured) {
  const raw = configured !== undefined && configured !== null && String(configured).trim() ? String(configured) : defaultIndexPath();
  return path.resolve(cwd, raw);
}

/**
 * 读取索引（只读，不创建目录/文件）。
 * 返回 { state: 'missing'|'ok'|'corrupt', path, repos: 绝对路径去重数组, repoCount, error, warnings }。
 */
export function loadPanelIndex(indexFile, { cwd = process.cwd() } = {}) {
  const file = path.resolve(cwd, indexFile || defaultIndexPath());
  const empty = { path: file, repos: [], repoCount: 0, error: null, warnings: [] };
  if (!exists(file)) return { ...empty, state: 'missing' };
  let raw;
  try {
    raw = JSON.parse(readText(file));
  } catch (err) {
    return { ...empty, state: 'corrupt', error: `不是合法 JSON（${err.message}）` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.repos)) {
    return { ...empty, state: 'corrupt', error: '格式不符：需要 JSON 对象且 repos 为数组' };
  }
  const warnings = [];
  const repos = [];
  const seen = new Set();
  raw.repos.forEach((entry, i) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      warnings.push(`索引条目 #${i + 1} 不是非空路径字符串，已忽略`);
      return;
    }
    const abs = path.resolve(cwd, entry);
    const key = canonicalKey(abs);
    if (seen.has(key)) return;
    seen.add(key);
    repos.push(abs);
  });
  return { state: 'ok', path: file, repos, repoCount: repos.length, error: null, warnings };
}

function writePanelIndex(indexFile, repos) {
  writeTextAtomic(indexFile, `${JSON.stringify({ version: INDEX_VERSION, repos }, null, 2)}\n`);
}

function corruptIndexMessage(idx) {
  return `索引文件损坏：${idx.path}；${idx.error}。未改动索引文件；请修复或删除该文件后重试（也可用 --index 换一个索引文件）。`;
}

/**
 * 把已解析的目录追加进已加载的索引（唯一写入路径：loadPanelIndex 之后、writePanelIndex 之前）。
 * 绝对路径、按 realpath/大小写去重、已存在不写；写失败向上抛，由调用方决定报错或仅警告。
 */
function appendRepoToIndex(idx, abs) {
  const key = canonicalKey(abs);
  const repos = idx.repos.slice();
  const already = repos.some((p) => canonicalKey(p) === key);
  if (!already) {
    repos.push(abs);
    writePanelIndex(idx.path, repos);
  }
  return { already, repos };
}

/** 列出索引里的仓库。索引损坏时抛错（退出 1）；缺失时返回空列表（退出 0）。 */
export function listPanelRepos(indexFile, { cwd = process.cwd() } = {}) {
  const idx = loadPanelIndex(indexFile, { cwd });
  if (idx.state === 'corrupt') fail(corruptIndexMessage(idx));
  return {
    index: { state: idx.state, path: idx.path, repoCount: idx.repos.length, error: null },
    repos: idx.repos.map((p) => ({ path: p, name: path.basename(p), exists: isDir(p) })),
    warnings: idx.warnings,
  };
}

/** 向索引追加一个目录（写绝对路径；重复登记不变；损坏索引拒绝覆盖）。不改任何业务仓库文件。 */
export function addPanelRepo(indexFile, repoArg, { cwd = process.cwd() } = {}) {
  if (typeof repoArg !== 'string' || !repoArg.trim()) fail('--add-repo 需要一个仓库目录路径');
  const idx = loadPanelIndex(indexFile, { cwd });
  if (idx.state === 'corrupt') fail(corruptIndexMessage(idx));
  const abs = path.resolve(cwd, repoArg);
  if (!isDir(abs)) fail(`--add-repo 需要存在的仓库目录：${abs}；索引未修改。`);
  let appended;
  try {
    appended = appendRepoToIndex(idx, abs);
  } catch (err) {
    fail(`写入索引失败：${idx.path}；${err && err.message ? err.message : err}；索引未修改。`);
  }
  const { already, repos } = appended;
  return { added: !already, already, path: abs, index: { state: 'ok', path: idx.path, repoCount: repos.length }, repos, warnings: idx.warnings };
}

/**
 * 与 addPanelRepo 共用读取、去重与原子写逻辑，但不抛错、不改退出码：供 trail init 安装成功后自动登记。
 * 返回 { ok, state: 'added'|'already'|'corrupt'|'missing-dir'|'invalid'|'write-error', added, already, path,
 *        error, index: { state, path, repoCount, error }, repos, warnings }。
 * 索引损坏时不覆盖原文件，交由调用方提示路径、原因与修复命令。
 */
export function registerPanelRepo(indexFile, repoArg, { cwd = process.cwd() } = {}) {
  const fallbackPath = path.resolve(cwd, indexFile || defaultIndexPath());
  const failed = (state, error, extra = {}) => ({
    ok: false,
    state,
    added: false,
    already: false,
    path: extra.path ?? null,
    error,
    index: extra.index ?? { state: 'invalid', path: fallbackPath, repoCount: 0, error: null },
    repos: extra.repos ?? [],
    warnings: extra.warnings ?? [],
  });
  if (typeof repoArg !== 'string' || !repoArg.trim()) return failed('invalid', '需要一个仓库目录路径');
  const idx = loadPanelIndex(indexFile, { cwd });
  if (idx.state === 'corrupt') {
    return failed('corrupt', idx.error, {
      path: path.resolve(cwd, repoArg),
      index: { state: 'corrupt', path: idx.path, repoCount: 0, error: idx.error },
      warnings: idx.warnings,
    });
  }
  const abs = path.resolve(cwd, repoArg);
  if (!isDir(abs)) {
    return failed('missing-dir', `目录不存在：${abs}`, {
      path: abs,
      index: { state: idx.state, path: idx.path, repoCount: idx.repos.length, error: null },
      repos: idx.repos,
      warnings: idx.warnings,
    });
  }
  let appended;
  try {
    appended = appendRepoToIndex(idx, abs);
  } catch (err) {
    return failed('write-error', err && err.message ? err.message : String(err), {
      path: abs,
      index: { state: idx.state, path: idx.path, repoCount: idx.repos.length, error: null },
      repos: idx.repos,
      warnings: idx.warnings,
    });
  }
  const { already, repos } = appended;
  return {
    ok: true,
    state: already ? 'already' : 'added',
    added: !already,
    already,
    path: abs,
    error: null,
    index: { state: 'ok', path: idx.path, repoCount: repos.length, error: null },
    repos,
    warnings: idx.warnings,
  };
}

/** 从索引移除一个目录（幂等；损坏索引拒绝覆盖；只写索引文件）。 */
export function removePanelRepo(indexFile, repoArg, { cwd = process.cwd() } = {}) {
  if (typeof repoArg !== 'string' || !repoArg.trim()) fail('--remove-repo 需要一个仓库目录路径');
  const idx = loadPanelIndex(indexFile, { cwd });
  if (idx.state === 'corrupt') fail(corruptIndexMessage(idx));
  const abs = path.resolve(cwd, repoArg);
  const key = canonicalKey(abs);
  const before = idx.repos.slice();
  const repos = before.filter((p) => canonicalKey(p) !== key);
  const removed = repos.length !== before.length;
  if (removed) writePanelIndex(idx.path, repos);
  return { removed, path: abs, index: { state: idx.state === 'missing' ? 'missing' : 'ok', path: idx.path, repoCount: repos.length }, repos, warnings: idx.warnings };
}

// ---------------------------------------------------------------------------
// 安全扫描 .trail/tasks 与 .trail/archive（逐条跳过损坏项，不复制状态机）
// ---------------------------------------------------------------------------

function readStateRecord(statePath, dir, skipped) {
  let st;
  try {
    st = fs.statSync(statePath);
  } catch (err) {
    skipped.push({
      kind: 'task',
      path: dir,
      reason: err && err.code === 'ENOENT' ? '缺少 state.md' : `state.md 无法读取：${err.message}`,
    });
    return null;
  }
  if (!st.isFile()) {
    skipped.push({ kind: 'task', path: statePath, reason: 'state.md 不是普通文件' });
    return null;
  }
  let content;
  try {
    content = fs.readFileSync(statePath, 'utf8');
  } catch (err) {
    skipped.push({ kind: 'task', path: statePath, reason: `state.md 无法读取：${err.message}` });
    return null;
  }
  let parsed;
  try {
    parsed = parseFrontmatter(content);
  } catch (err) {
    skipped.push({ kind: 'task', path: statePath, reason: `state.md 无法解析：${err.message}` });
    return null;
  }
  const data = parsed && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : {};
  if (Object.keys(data).length === 0) {
    skipped.push({ kind: 'task', path: statePath, reason: 'state.md 缺少 frontmatter 或 frontmatter 为空' });
    return null;
  }
  return { data, body: parsed.body || '', content };
}

function scanActiveDir(tasksDir, skipped) {
  if (!exists(tasksDir)) return [];
  if (!isDir(tasksDir)) {
    skipped.push({ kind: 'task', path: tasksDir, reason: '.trail/tasks 不是目录' });
    return [];
  }
  let ents;
  try {
    ents = fs.readdirSync(tasksDir, { withFileTypes: true });
  } catch (err) {
    skipped.push({ kind: 'task', path: tasksDir, reason: `任务目录无法读取：${err.message}` });
    return [];
  }
  const out = [];
  ents.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(tasksDir, ent.name);
    const statePath = path.join(dir, 'state.md');
    const rec = readStateRecord(statePath, dir, skipped);
    if (!rec) continue;
    out.push({ dir, statePath, ...rec });
  }
  return out;
}

function scanArchiveDir(archiveDir, skipped) {
  if (!exists(archiveDir)) return [];
  if (!isDir(archiveDir)) {
    skipped.push({ kind: 'task', path: archiveDir, reason: '.trail/archive 不是目录' });
    return [];
  }
  let months;
  try {
    months = fs.readdirSync(archiveDir, { withFileTypes: true });
  } catch (err) {
    skipped.push({ kind: 'task', path: archiveDir, reason: `归档目录无法读取：${err.message}` });
    return [];
  }
  const out = [];
  months.sort((a, b) => a.name.localeCompare(b.name));
  for (const monthEnt of months) {
    if (!monthEnt.isDirectory()) continue;
    const monthDir = path.join(archiveDir, monthEnt.name);
    let ents;
    try {
      ents = fs.readdirSync(monthDir, { withFileTypes: true });
    } catch (err) {
      skipped.push({ kind: 'task', path: monthDir, reason: `归档月份目录无法读取：${err.message}` });
      continue;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(monthDir, ent.name);
      const statePath = path.join(dir, 'state.md');
      const rec = readStateRecord(statePath, dir, skipped);
      if (!rec) continue;
      out.push({ dir, statePath, month: monthEnt.name, ...rec });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 门禁摘要（复用 gates 判定，整理为面板字段；不复制判定逻辑）
// ---------------------------------------------------------------------------

function gateOptionsFor(ctx) {
  if (!ctx.isCurrentWorkspace) return { skipFingerprints: true };
  return { fingerprintState: ctx.getFingerprintState() };
}

function coverageText(parsed, run) {
  const rows = parsed && parsed.acs instanceof Map ? [...parsed.acs.values()] : [];
  const covered = rows.filter((r) => r && (r.result === 'pass' || r.result === 'waived')).length;
  const total = rows.length;
  const parts = [`AC ${covered}/${total}`];
  if (run !== null && run !== undefined) parts.push(`Run ${run}`);
  return parts.join(' · ');
}

function hasFreshnessError(errors) {
  return (Array.isArray(errors) ? errors : []).some((e) => /过期|不一致|没有覆盖全部配置的检查|缺范围摘要|无法确认当前审阅目标/.test(String(e)));
}

function summaryApprovedActive(task, data) {
  const ag = approvalGate(task);
  return {
    ok: ag.ok,
    state: ag.state,
    at: task.approvedAt || null,
    note: data.approved_note ? String(data.approved_note) : '',
    scope: ag.approvedScope || null,
    errors: ag.errors || [],
  };
}

function summaryApprovedArchived(data) {
  const at = data.approved_at || null;
  return {
    ok: at ? true : null,
    state: at ? 'recorded' : 'unrecorded',
    at,
    note: data.approved_note ? String(data.approved_note) : '',
    scope: typeof data.approved_scope === 'string' && data.approved_scope.trim() ? data.approved_scope.trim() : null,
    errors: [],
  };
}

function activeCheckSummary(cg, reportText, isCurrentWorkspace) {
  const checkMissing = !reportText || isPlaceholder(reportText) || reportText.includes('待填写');
  const receiptRun =
    cg.binding && cg.binding.evidenceRun
      ? cg.binding.evidenceRun
      : cg.binding && cg.binding.analysis && cg.binding.analysis.ev
        ? cg.binding.analysis.ev.run
        : null;
  const stale = cg.state !== 'passed' && cg.verdict === 'pass' && (hasFreshnessError(cg.errors) || !checkMissing);
  let text;
  if (checkMissing) text = '未写检查报告';
  else if (cg.verdict === 'pass') {
    const base = coverageText(cg.parsed, receiptRun);
    text = cg.state === 'passed' ? base : `${base} · 需复核`;
  } else {
    text = `Verdict ${cg.verdict || '未填写'}`;
  }
  return {
    ok: cg.state === 'passed',
    state: checkMissing ? 'missing' : cg.state,
    verdict: cg.verdict,
    stale,
    freshness: isCurrentWorkspace ? (cg.state === 'passed' ? 'verified' : 'not-verified') : 'unchecked',
    text,
    run: receiptRun,
    errors: cg.errors || [],
    notes: [],
  };
}

function archivedCheckSummary(cg, reportText, receiptState) {
  const stale = cg.verdict === 'pass' && cg.state !== 'passed';
  let text;
  if (cg.state === 'passed') {
    const run =
      cg.binding && cg.binding.analysis && cg.binding.analysis.ev ? cg.binding.analysis.ev.run : null;
    text = coverageText(cg.parsed, run);
  } else if (cg.verdict === 'pass') {
    text = `${coverageText(cg.parsed, null)} · 需复核`;
  } else {
    text = `Verdict ${cg.verdict || '未填写'}`;
  }
  const notes = [];
  if (receiptState === 'missing') notes.push('存档缺 trail-check 回执，按检查报告结论展示');
  return {
    ok: cg.state === 'passed',
    state: cg.state,
    verdict: cg.verdict,
    stale,
    freshness: 'archived',
    text,
    run: cg.binding && cg.binding.analysis && cg.binding.analysis.ev ? cg.binding.analysis.ev.run : null,
    errors: cg.errors || [],
    notes,
  };
}

function activeEvidenceSummary(eg, isCurrentWorkspace) {
  const ev = eg.ev;
  const stale = Boolean(ev) && !eg.ok && hasFreshnessError(eg.errors);
  let text = ev ? `Run ${ev.run} · ${ev.result || '未知'}` : '未验证';
  if (stale) text += ' · 已过期';
  else if (ev && !eg.ok) text += ' · 不完整';
  return {
    ok: eg.ok,
    state: eg.state,
    stale,
    freshness: isCurrentWorkspace ? (eg.ok ? 'verified' : 'not-verified') : 'unchecked',
    run: ev ? ev.run : null,
    result: ev ? ev.result || null : null,
    text,
    errors: eg.errors || [],
    notes: [],
  };
}

function archivedEvidenceSummary(eg) {
  const ev = eg.ev;
  const text = ev ? `Run ${ev.run} · ${ev.result || '未知'}` : '未记录';
  return {
    ok: ev ? eg.ok : null,
    state: ev ? eg.state : 'unrecorded',
    stale: false,
    freshness: 'archived',
    run: ev ? ev.run : null,
    result: ev ? ev.result || null : null,
    text,
    errors: eg.errors || [],
    notes: [],
  };
}

function activeReviewSummary(rg, isCurrentWorkspace) {
  const stale = rg.required && rg.state === 'stale';
  let text;
  if (!rg.required) text = '无需评审';
  else if (rg.verdict) text = `${rg.verdict}${stale ? ' · 需复核' : ''}`;
  else text = '待评审';
  return {
    required: rg.required,
    ok: rg.ok,
    state: rg.state,
    verdict: rg.verdict || null,
    stale,
    freshness: rg.required ? (isCurrentWorkspace ? (rg.state === 'passed' ? 'verified' : 'not-verified') : 'unchecked') : 'not-applicable',
    text,
    notes: (rg.binding && rg.binding.notes) || [],
    errors: rg.errors || [],
  };
}

function archivedReviewSummary(rg) {
  const stale = rg.state === 'stale';
  const text = rg.verdict ? `${rg.verdict}${stale ? ' · 需复核' : ''}` : '待评审';
  return {
    required: rg.required,
    ok: rg.ok,
    state: rg.state,
    verdict: rg.verdict || null,
    stale,
    freshness: 'archived',
    text,
    notes: (rg.binding && rg.binding.notes) || [],
    errors: rg.errors || [],
  };
}

// ---------------------------------------------------------------------------
// 单任务组装
// ---------------------------------------------------------------------------

function rawTaskShape(raw, active) {
  const data = raw.data;
  const base = path.basename(raw.dir);
  const id = String(data.id || base).trim() || base;
  return {
    id,
    dir: raw.dir,
    statePath: raw.statePath,
    state: data,
    body: raw.body || '',
    content: raw.content || '',
    active,
    title: data.title ? String(data.title) : id,
    tier: data.tier ? String(data.tier) : 'standard',
    stage: data.stage ? String(data.stage) : active ? 'think' : 'done',
    status: active ? 'active' : 'archived',
    next: data.next || '',
    blockers: data.blockers || '',
    approvedAt: data.approved_at || null,
    approvedScope: typeof data.approved_scope === 'string' && data.approved_scope.trim() ? data.approved_scope.trim() : null,
    finishedAt: data.finished_at || null,
  };
}

function buildActiveTask(raw, ctx) {
  const { repoAbs, repoBase, ws, config, repoIndex, getFingerprintState } = ctx;
  const task = rawTaskShape(raw, true);
  const data = task.state;
  const workspaceRel = path.relative(repoAbs, ws.root).split(path.sep).join('/') || '.';
  const dirRel = path.relative(repoAbs, raw.dir).split(path.sep).join('/');
  const options = gateOptionsFor(ctx);

  const nextRaw = evaluateTaskNext(ws.root, task, config, options);
  const meta = ACTION_META[nextRaw.action] || { label: nextRaw.action || '未知', state: 'think' };
  const next = {
    ...nextRaw,
    label: meta.label,
  };
  const state = meta.state;
  const stateLabel = (STATE_META[state] || { label: state }).label;

  const cg = checkGate(ws.root, task, config, options);
  const eg = evidenceGate(ws.root, task, config, options);
  const rg = reviewGate(ws.root, task, config, options);
  const reportText = readTaskFile(task, 'check.md');

  const approved = summaryApprovedActive(task, data);
  const check = activeCheckSummary(cg, reportText, ctx.isCurrentWorkspace);
  const evidence = activeEvidenceSummary(eg, ctx.isCurrentWorkspace);
  const review = activeReviewSummary(rg, ctx.isCurrentWorkspace);

  const staleReasons = [];
  if (evidence.stale) {
    staleReasons.push(`验证证据已过期：${(eg.errors && eg.errors[0]) || '最新证据与当前代码不一致，需要重新运行 trail verify'}`);
  }
  if (check.stale) {
    const why = (cg.errors || []).find((e) => /过期|不一致|还没有|覆盖全部配置/.test(String(e))) || (cg.errors || [])[0];
    staleReasons.push(`检查报告需要复核：${why || '检查与最新证据/当前范围不一致'}`);
  }
  if (review.stale) {
    const why = (rg.errors || [])[0] || (rg.binding && rg.binding.errors && rg.binding.errors[0]);
    staleReasons.push(`评审需要复核：${why || '评审回执与当前目标不一致'}`);
  }

  return {
    id: task.id,
    title: task.title,
    repo: repoBase,
    repoPath: path.resolve(repoAbs),
    repoIndex,
    workspace: workspaceRel,
    workspacePath: path.resolve(ws.root),
    dir: dirRel,
    tier: task.tier,
    stage: task.stage,
    status: 'active',
    state,
    stateLabel,
    created: data.created || null,
    updated: data.updated || null,
    finishedAt: null,
    approved,
    next,
    nextText: next.label,
    check,
    review,
    evidence,
    stale: staleReasons.length > 0,
    staleReasons,
    blockers: task.blockers,
    isCurrentWorkspace: ctx.isCurrentWorkspace,
  };
}

function buildArchivedTask(raw, ctx) {
  const { repoAbs, repoBase, ws, config, repoIndex } = ctx;
  const task = rawTaskShape(raw, false);
  const data = task.state;
  const workspaceRel = path.relative(repoAbs, ws.root).split(path.sep).join('/') || '.';
  const dirRel = path.relative(repoAbs, raw.dir).split(path.sep).join('/');

  const archiveOptions = {
    skipFingerprints: true,
    skipScopeCheck: true,
    skipConfigCoverage: true,
    optionalReceipt: true,
    archiveSnapshot: true,
  };

  const approved = summaryApprovedArchived(data);

  // 检查：完全缺文件（或只有占位模板）按「未记录」；有报告时按存档快照复算（不核对当前指纹/范围/配置覆盖）。
  const checkText = readTaskFile(task, 'check.md');
  let check;
  if (!checkText.trim() || isPlaceholder(checkText) || checkText.includes('待填写')) {
    check = {
      ok: null,
      state: 'unrecorded',
      verdict: null,
      stale: false,
      freshness: 'archived',
      text: '未记录',
      run: null,
      errors: [],
      notes: [],
    };
  } else {
    const cg = checkGate(ws.root, task, config, archiveOptions);
    check = archivedCheckSummary(cg, checkText, cg.binding && cg.binding.receipt ? cg.binding.receipt.state : 'missing');
  }

  // 验证证据：完全缺文件按「未记录」；有日志时取最新 Run 的存档结果（不重算指纹/范围/配置检查覆盖）。
  const evText = readTaskFile(task, 'evidence.md');
  let evidence;
  if (!evText.trim() || isPlaceholder(evText)) {
    evidence = {
      ok: null,
      state: 'unrecorded',
      stale: false,
      freshness: 'archived',
      run: null,
      result: null,
      text: '未记录',
      errors: [],
      notes: [],
    };
  } else {
    const eg = evidenceGate(ws.root, task, config, archiveOptions);
    evidence = archivedEvidenceSummary(eg);
  }

  // 评审：归档里没有 review.md 按「未记录」；有记录时按存档结论与回执一致性展示。
  const reviewText = readTaskFile(task, 'review.md');
  let review;
  if (!reviewText.trim() || isPlaceholder(reviewText) || reviewText.includes('待填写')) {
    review = {
      required: false,
      ok: null,
      state: 'unrecorded',
      verdict: null,
      stale: false,
      freshness: 'archived',
      text: '未记录',
      notes: [],
      errors: [],
    };
  } else {
    const rg = reviewGate(ws.root, task, config, archiveOptions);
    review = archivedReviewSummary(rg);
  }

  const staleReasons = [];
  if (check.stale) staleReasons.push(`存档检查记录需要复核：${(check.errors && check.errors[0]) || '检查报告与存档证据不一致'}`);
  if (review.stale) staleReasons.push(`存档评审记录需要复核：${(review.errors && review.errors[0]) || '评审回执与存档目标不一致'}`);

  const stage = task.stage || 'done';
  const next = {
    action: 'done',
    label: '已完成',
    reason: '任务已归档；最终结果保留在存档记录中，不重新计算当前工作树。',
    needsHuman: false,
    commitConsentRequired: false,
    taskId: task.id,
    taskTitle: task.title,
    stage,
  };

  return {
    id: task.id,
    title: task.title,
    repo: repoBase,
    repoPath: path.resolve(repoAbs),
    repoIndex,
    workspace: workspaceRel,
    workspacePath: path.resolve(ws.root),
    dir: dirRel,
    tier: task.tier,
    stage,
    status: 'archived',
    state: 'done',
    stateLabel: '已完成',
    created: data.created || null,
    updated: data.updated || null,
    finishedAt: task.finishedAt || null,
    approved,
    next,
    nextText: '已完成',
    check,
    review,
    evidence,
    stale: staleReasons.length > 0,
    staleReasons,
    blockers: task.blockers,
    isCurrentWorkspace: ctx.isCurrentWorkspace,
  };
}

// ---------------------------------------------------------------------------
// 收集全部数据
// ---------------------------------------------------------------------------

function emptySummary() {
  return {
    total: 0,
    active: 0,
    archived: 0,
    completed: 0,
    runningGroup: 0,
    building: 0,
    running: 0,
    wait: 0,
    waitingApproval: 0,
    check: 0,
    review: 0,
    finish: 0,
    think: 0,
    blocked: 0,
    done: 0,
    stale: 0,
  };
}

function computeSummary(tasks) {
  const s = emptySummary();
  for (const t of tasks) {
    s.total += 1;
    if (t.status === 'archived') {
      s.archived += 1;
      s.done += 1;
      s.completed = s.archived;
      continue;
    }
    s.active += 1;
    if (t.state === 'wait') {
      s.wait += 1;
      s.waitingApproval = s.wait;
    } else if (t.state === 'think') s.think += 1;
    else if (t.state === 'blocked') s.blocked += 1;
    else if (t.state === 'running') s.building += 1;
    else if (t.state === 'check') s.check += 1;
    else if (t.state === 'review') s.review += 1;
    else if (t.state === 'finish') s.finish += 1;
    // 「运行中」卡片与标签按 next 的运行阶段分组统计：running/check/review/finish。
    if (RUNNING_PHASE_STATES.includes(t.state)) {
      s.running += 1;
      s.runningGroup = s.running;
    }
    if (t.stale) s.stale += 1;
  }
  return s;
}

function normalizeExplicitRepos(rawValues, cwd) {
  const out = [];
  for (const raw of rawValues || []) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    const candidates = s.split(',').map((x) => x.trim()).filter(Boolean);
    if (candidates.length > 1 && isDir(path.resolve(cwd, s))) {
      // 本身是一个存在的目录（路径里含逗号）：不拆。
      out.push(s);
    } else if (candidates.length > 1) {
      out.push(...candidates);
    } else {
      out.push(s);
    }
  }
  return out;
}

/**
 * 收集面板数据（只读）。
 * options: { cwd, index, repos: string[], allRepos: boolean }
 * 返回 { version, readOnly, generatedAt, tasks, repos, summary, skipped, skippedCount, warnings, index }。
 */
export function collectPanelData(root, options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const indexFile = resolveIndexPath(cwd, options.index);
  const warnings = [];
  const skipped = [];
  const repoMap = new Map();

  const selfRoot = path.resolve(root);
  const selfRootKey = canonicalKey(selfRoot);

  // 把仓库路径归一为真实主工作树根：传入当前仓库自己的 linked worktree 时按主仓处理，
  // 避免把 worktree 当成独立仓库再扫一遍（任务重复、当前工作区误判）。
  const resolveRepoRoot = (abs) => {
    if (!isDir(abs)) return abs;
    try {
      const main = mainWorktreeRoot(abs);
      if (main && isDir(main)) return path.resolve(main);
    } catch {
      /* 非 Git 或查询失败：保持原路径 */
    }
    return abs;
  };

  const addRepoEntry = (rawPath, source, baseCwd) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const abs = resolveRepoRoot(path.resolve(baseCwd, rawPath));
    const key = canonicalKey(abs);
    let entry = repoMap.get(key);
    if (!entry) {
      entry = { path: abs, key, sources: [] };
      repoMap.set(key, entry);
    }
    if (!entry.sources.includes(source)) entry.sources.push(source);
  };

  const explicit = Array.isArray(options.repos) ? options.repos.filter((x) => typeof x === 'string' && x.trim()) : [];
  let indexInfo = { state: 'unused', path: indexFile, repoCount: 0, error: null };
  let loadedIndex = null;

  if (options.allRepos) {
    loadedIndex = loadPanelIndex(indexFile, { cwd });
    indexInfo = {
      state: loadedIndex.state,
      path: loadedIndex.path,
      repoCount: loadedIndex.repos.length,
      error: loadedIndex.error,
    };
    for (const w of loadedIndex.warnings) warnings.push(w);
    if (loadedIndex.state === 'missing') {
      warnings.push(`索引文件不存在：${indexFile}；先运行 trail panel --add-repo <目录> 登记仓库（只读不会自动创建索引）`);
    } else if (loadedIndex.state === 'corrupt') {
      warnings.push(`索引损坏：${indexFile}；${loadedIndex.error}。未读取任何索引仓库，也未修改索引文件。`);
    } else {
      for (const p of loadedIndex.repos) addRepoEntry(p, 'index', cwd);
    }
  }

  if (explicit.length > 0) {
    for (const p of explicit) addRepoEntry(p, 'repos', cwd);
  } else if (!options.allRepos) {
    addRepoEntry(path.resolve(root), 'default', cwd);
  }

  const builtAll = [];
  const reposInfo = [];
  let repoIndex = 0;

  for (const entry of repoMap.values()) {
    const repoAbs = entry.path;
    const repoBase = path.basename(repoAbs) || repoAbs;
    const infoEntry = {
      path: repoAbs,
      name: repoBase,
      available: false,
      error: null,
      sources: entry.sources.slice(),
      workspaceCount: 0,
      taskCount: 0,
      activeCount: 0,
      archivedCount: 0,
    };
    reposInfo.push(infoEntry);

    if (!isDir(repoAbs)) {
      infoEntry.error = '仓库目录不存在或不是目录';
      warnings.push(`仓库不可用：${repoAbs}（${infoEntry.error}）`);
      continue;
    }
    if (!isDir(path.join(repoAbs, '.trail'))) {
      infoEntry.error = '不是已安装 Trail 的仓库（缺少 .trail 目录）';
      warnings.push(`仓库不可用：${repoAbs}（${infoEntry.error}）`);
      continue;
    }
    infoEntry.available = true;

    let config;
    try {
      config = readConfig(repoAbs);
    } catch (err) {
      warnings.push(`仓库 ${repoBase} 的 .trail/config.json 无法读取（${err && err.message ? err.message : err}）；门禁按默认配置展示`);
      config = fallbackConfig();
    }

    let workspaces;
    try {
      workspaces = discoverWorkspaces(repoAbs);
    } catch (err) {
      warnings.push(`仓库 ${repoBase} 的工作区发现失败（${err && err.message ? err.message : err}）；只读取主工作树`);
      workspaces = [{ root: repoAbs, path: '.' }];
    }
    if (!Array.isArray(workspaces)) workspaces = [];
    if (!workspaces.some((w) => w && w.root && canonicalKey(w.root) === canonicalKey(repoAbs))) {
      workspaces = [{ root: repoAbs, path: '.' }, ...workspaces];
    }
    infoEntry.workspaceCount = workspaces.length;

    // 只有面板所在主仓的主工作树当前代码指纹才用于判定过期；其他仓库（包括当前仓库的 linked worktree）
    // 只核对已存记录，不代算指纹。
    const isSelfRepoMain = canonicalKey(repoAbs) === selfRootKey;
    let fpState = null;
    const getFingerprintState = () => {
      if (fpState) return fpState;
      try {
        fpState = { current: computeFingerprints(repoAbs, config), error: null };
      } catch (err) {
        fpState = { current: null, error: err && err.message ? err.message : String(err) };
      }
      return fpState;
    };

    const repoActive = [];
    const repoArchived = [];

    for (const ws of workspaces) {
      if (!ws || !ws.root || !isDir(ws.root)) continue;
      const wsRoot = path.resolve(ws.root);
      const isCurrentWorkspace = isSelfRepoMain && canonicalKey(wsRoot) === selfRootKey;
      const tasksDir = path.join(wsRoot, '.trail', 'tasks');
      const archiveDir = path.join(wsRoot, '.trail', 'archive');

      const activeRaws = scanActiveDir(tasksDir, skipped);
      const archivedRaws = scanArchiveDir(archiveDir, skipped);

      const ctx = {
        repoAbs,
        repoBase,
        ws: { root: wsRoot },
        config,
        repoIndex,
        isCurrentWorkspace,
        getFingerprintState,
      };

      for (const raw of activeRaws) {
        try {
          const built = buildActiveTask(raw, ctx);
          repoActive.push({ ...built, _repoIndex: repoIndex, _budget: 0 });
        } catch (err) {
          warnings.push(`任务 ${raw && raw.dir ? raw.dir : '(未知)'} 的活跃任务评估失败：${err && err.message ? err.message : err}`);
          skipped.push({ kind: 'task', path: raw && raw.statePath ? raw.statePath : '', reason: `活跃任务评估失败：${err && err.message ? err.message : err}` });
        }
      }

      const archiveCtx = { ...ctx, isCurrentWorkspace: false };
      for (const raw of archivedRaws) {
        try {
          const built = buildArchivedTask(raw, archiveCtx);
          repoArchived.push({ ...built, _repoIndex: repoIndex, _budget: 0 });
        } catch (err) {
          warnings.push(`归档任务 ${raw && raw.dir ? raw.dir : '(未知)'} 的评估失败：${err && err.message ? err.message : err}`);
          skipped.push({ kind: 'task', path: raw && raw.statePath ? raw.statePath : '', reason: `归档任务评估失败：${err && err.message ? err.message : err}` });
        }
      }
    }

    repoActive.sort((a, b) => {
      const ac = String(a.created || '');
      const bc = String(b.created || '');
      if (ac !== bc) return ac.localeCompare(bc);
      return String(a.id).localeCompare(String(b.id));
    });
    repoArchived.sort((a, b) => {
      const af = String(a.finishedAt || '');
      const bf = String(b.finishedAt || '');
      if (af !== bf) return bf.localeCompare(af);
      return String(b.id).localeCompare(String(a.id));
    });

    infoEntry.activeCount = repoActive.length;
    infoEntry.archivedCount = repoArchived.length;
    infoEntry.taskCount = repoActive.length + repoArchived.length;

    // repoActive / repoArchived 已在扫描时按 created/finishedAt 排序；这里只按仓库顺序归并。
    builtAll.push(...repoActive, ...repoArchived);
    repoIndex += 1;
  }

  // 活跃任务在前、归档在后；同组内按仓库登记顺序保持各组内部排序（JS sort 稳定）。
  builtAll.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return a._repoIndex - b._repoIndex;
  });
  for (let i = 0; i < builtAll.length; i += 1) {
    const t = builtAll[i];
    delete t._repoIndex;
    delete t._budget;
    t.dirKey = `${t.repoPath}|${t.workspace}|${t.status}|${t.id}|${i}`;
  }

  const tasks = builtAll;
  const summary = computeSummary(tasks);
  const index = {
    state: indexInfo.state,
    path: indexInfo.path,
    repoCount: indexInfo.repoCount,
    error: indexInfo.error,
  };

  return {
    version: PANEL_VERSION,
    readOnly: true,
    generatedAt: localIso(),
    tasks,
    repos: reposInfo,
    summary,
    skipped,
    skippedCount: skipped.length,
    warnings,
    index,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function panelHelpText() {
  return `用法：trail panel [选项]

只读任务面板：一屏查看当前仓库（或已登记仓库）的活跃任务与归档任务。
字段与门禁口径同 trail next：批准、阶段、检查、验证证据、评审；归档任务展示收尾时的最终结果。
只读：不修改任务记录、证据、journal 或 NOW.md，不创建 owner 文件；不自动刷新页面，需要时点「刷新」。

选项：
  --json                只输出一份 JSON 数据到 stdout（不启动网页服务）；告警/跳过写入 warnings/skipped 字段
  --repos <目录>...     读取指定仓库（可重复或用逗号分隔）；默认只读当前仓库（主工作树 + 已注册 worktree）
  --all-repos           读取索引里登记的全部仓库（索引缺失/损坏时输出空列表与 warnings，退出 0）
  --add-repo <目录>...  把仓库目录登记进索引（存绝对路径，重复登记不重复写入）；只改索引文件
  --remove-repo <目录>  从索引移除仓库（幂等）；只改索引文件，不删除任何仓库内容
  --list-repos          列出索引中的仓库与是否存在；--json 输出机器可读列表；索引损坏时退出 1
  --port <端口>         启动只读网页服务，仅绑定 127.0.0.1；默认 0 = 自动分配空闲端口；与 --json 同用时只输出 JSON
  --index <文件>        索引文件路径（默认 ~/.trail/panel-repos.json）；索引损坏时写操作拒绝覆盖并退出 1
  --help, -h            显示本帮助

说明：
  - 只监听本机回环地址 127.0.0.1；页面为自包含 HTML（无外部 CDN/字体/脚本），所有任务文本转义后输出。
  - 默认只读当前仓库；--repos 可同时给出多个仓库目录；--all-repos 使用索引。
  - 每个仓库读取主工作树、已注册 worktree（discoverWorkspaces 口径）与 .trail/archive 下的归档任务。
  - 损坏或无法读取的任务条目跳过并计入 skipped（含路径与原因），不会中断整个面板。
  - 仅当前仓库的主工作树计算一次当前代码指纹并复用；其他仓库/worktree 只核对已存记录，不代算代码指纹；
    归档任务按存档快照展示，缺文件或旧任务缺回执显示「未记录/存档无回执」，不误报为活跃或失败。
  - 状态汇总、筛选、搜索与详情抽屉在浏览器本地完成；唯一网络请求是刷新页面自身（fetch GET）。
  - --json 的 stdout 只有 JSON；索引操作（--add-repo/--remove-repo/--list-repos）不会启动网页服务，也不读取任务。
`;
}

function parsePortValue(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) fail(`--port 需要 0–65535 的整数（0 表示自动分配端口）；当前：${JSON.stringify(raw)}`);
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    fail(`--port 需要 0–65535 的整数（0 表示自动分配端口）；当前：${JSON.stringify(raw)}`);
  }
  return n;
}

function listenErrorMessage(port, err) {
  const code = err && err.code;
  if (code === 'EADDRINUSE') return `无法监听 127.0.0.1:${port}：端口已被占用；换一个 --port（0 表示自动分配）后重试。`;
  if (code === 'EACCES') return `无法监听 127.0.0.1:${port}：没有权限；换一个大于 1024 的 --port 后重试。`;
  return `无法监听 127.0.0.1:${port}：${err && err.message ? err.message : err}；可用 --port 0 自动分配端口。`;
}

function handlePanelRequest(root, options, req, res) {
  try {
    const method = String(req.method || 'GET').toUpperCase();
    let pathname = '/';
    try {
      pathname = new URL(String(req.url || '/'), 'http://127.0.0.1').pathname;
    } catch {
      pathname = '';
    }
    const plainHeaders = {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { ...plainHeaders, allow: 'GET, HEAD' });
      res.end('405 只读面板不提供写入接口\n');
      return;
    }
    if (pathname !== '/' && pathname !== '/index.html') {
      res.writeHead(404, plainHeaders);
      res.end('404 页面不存在；面板只提供 / 一个页面。\n');
      return;
    }
    const data = collectPanelData(root, options);
    const html = renderPanelHtml(data);
    const body = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    if (method === 'HEAD') res.end();
    else res.end(body);
  } catch (err) {
    try {
      res.writeHead(500, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(`500 面板读取失败：${err && err.message ? err.message : err}\n`);
    } catch {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 启动只读 HTTP 服务（仅 127.0.0.1）。返回的 Promise 在服务器关闭时 resolve(0)。
 * 监听失败时 reject TrailError（退出码 1）。
 */
export function startPanelServer(root, { port = 0, options = {} } = {}) {
  return new Promise((resolve, reject) => {
    let listening = false;
    const server = http.createServer((req, res) => handlePanelRequest(root, options, req, res));
    const shutdown = () => {
      try {
        server.close();
      } catch {
        /* ignore */
      }
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch {
          /* ignore */
        }
      }
    };
    const cleanupSignals = () => {
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
    };

    server.on('error', (err) => {
      if (!listening) {
        cleanupSignals();
        reject(new TrailError(listenErrorMessage(port, err), 1));
      } else {
        console.error(`! 面板服务错误：${err && err.message ? err.message : err}`);
      }
    });

    server.listen(port, '127.0.0.1', () => {
      listening = true;
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : port;
      let summaryText = '';
      try {
        const data = collectPanelData(root, options);
        summaryText = `任务 ${data.summary.total} 个（活跃 ${data.summary.active} · 归档 ${data.summary.archived}）`;
      } catch (err) {
        summaryText = `数据读取失败：${err && err.message ? err.message : err}`;
      }
      console.log(`Trail Panel 只读任务面板：http://127.0.0.1:${actualPort}/`);
      console.log(`  监听 127.0.0.1:${actualPort} · ${summaryText}`);
      console.log('  只读：不修改任务记录、证据、journal 或 NOW.md；页面不自动刷新，需要时点「刷新」；按 Ctrl+C 停止。');
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });

    server.on('close', () => {
      cleanupSignals();
      resolve(0);
    });
  });
}

export async function cmdPanel(root, argv) {
  const { flags, positionals } = parseArgs(normalizeMultiArgv(argv), {
    json: { type: 'boolean' },
    repos: { type: 'multi' },
    'all-repos': { type: 'boolean' },
    'add-repo': { type: 'multi' },
    'remove-repo': { type: 'multi' },
    'list-repos': { type: 'boolean' },
    port: { type: 'string' },
    index: { type: 'string' },
    help: { type: 'boolean' },
  });

  if (flags.help) {
    console.log(panelHelpText());
    return 0;
  }
  if (positionals.length > 0) fail(`panel 不接受位置参数：${positionals.join(' ')}（用 --help 看用法）`);

  // 全局 bin/trail.mjs 会把项目脚本的 cwd 设成项目根；pattern 的 --repos/--add-repo/--remove-repo/--index
  // 相对路径按用户实际所在目录解析（由入口通过 TRAIL_PANEL_CWD 传原始 cwd）。
  const cwd = process.env.TRAIL_PANEL_CWD && String(process.env.TRAIL_PANEL_CWD).trim() ? path.resolve(process.env.TRAIL_PANEL_CWD) : process.cwd();
  if (flags.index !== undefined && !String(flags.index).trim()) fail('--index 需要一个索引文件路径');
  const indexFile = resolveIndexPath(cwd, flags.index);

  const rawRepos = Array.isArray(flags.repos) ? flags.repos : [];
  const rawAdd = Array.isArray(flags['add-repo']) ? flags['add-repo'] : [];
  const rawRemove = Array.isArray(flags['remove-repo']) ? flags['remove-repo'] : [];
  const hasAdd = rawAdd.length > 0;
  const hasRemove = rawRemove.length > 0;
  const hasList = Boolean(flags['list-repos']);
  let port = 0;
  if (flags.port !== undefined) port = parsePortValue(flags.port);

  // --- 索引管理：只写索引文件，不启动服务、不读取任务 ---
  if (hasList) {
    if (hasAdd || hasRemove) fail('--list-repos 不能与 --add-repo/--remove-repo 同时使用');
    if (flags['all-repos'] || rawRepos.length > 0 || flags.port !== undefined) {
      fail('--list-repos 只列出索引中的仓库，不能与 --repos / --all-repos / --port 同时使用');
    }
    const listing = listPanelRepos(indexFile, { cwd });
    if (flags.json) {
      console.log(JSON.stringify(listing, null, 2));
      return 0;
    }
    if (listing.index.state === 'missing') {
      console.log(`索引不存在：${listing.index.path}`);
      console.log('  尚未登记任何仓库；用 `trail panel --add-repo <目录>` 登记，或直接用 `trail panel` 读取当前仓库。');
    } else {
      console.log(`索引：${listing.index.path}（${listing.repos.length} 个仓库）`);
      for (const r of listing.repos) {
        console.log(`  ${r.exists ? '✓' : '✗'} ${r.path}${r.exists ? '' : '（目录不存在）'}`);
      }
      if (listing.repos.length === 0) console.log('  （索引里还没有登记仓库）');
    }
    return 0;
  }

  if (hasAdd || hasRemove) {
    if (hasAdd && hasRemove) fail('--add-repo 与 --remove-repo 不能同时使用；一次只做一种索引修改');
    if (flags['all-repos'] || rawRepos.length > 0 || flags.port !== undefined) {
      fail('--add-repo / --remove-repo 只修改索引文件，不能与 --repos / --all-repos / --port 同时使用');
    }
    if (hasAdd) {
      let last = null;
      const results = [];
      for (const raw of rawAdd) {
        const res = addPanelRepo(indexFile, raw, { cwd });
        results.push({ path: res.path, added: res.added, already: res.already });
        last = res;
      }
      const summary = {
        action: 'add',
        index: last.index,
        repos: last.repos,
        added: results.filter((r) => r.added).map((r) => r.path),
        already: results.filter((r) => r.already).map((r) => r.path),
        warnings: last.warnings,
      };
      if (flags.json) {
        console.log(JSON.stringify(summary, null, 2));
        return 0;
      }
      for (const r of results) {
        console.log(r.added ? ok(`已登记仓库：${r.path}`) : info(`仓库已在索引中：${r.path}`));
      }
      console.log(`  索引：${last.index.path}（共 ${last.repos.length} 个仓库）`);
      return 0;
    }
    let last = null;
    const results = [];
    for (const raw of rawRemove) {
      const res = removePanelRepo(indexFile, raw, { cwd });
      results.push({ path: res.path, removed: res.removed });
      last = res;
    }
    const summary = {
      action: 'remove',
      index: last.index,
      repos: last.repos,
      removed: results.filter((r) => r.removed).map((r) => r.path),
      notFound: results.filter((r) => !r.removed).map((r) => r.path),
      warnings: last.warnings,
    };
    if (flags.json) {
      console.log(JSON.stringify(summary, null, 2));
      return 0;
    }
    for (const r of results) {
      console.log(r.removed ? ok(`已从索引移除仓库：${r.path}`) : info(`索引中没有该仓库：${r.path}`));
    }
    console.log(`  索引：${last.index.path}（剩余 ${last.repos.length} 个仓库）`);
    return 0;
  }

  // --- 只读汇总 / 网页服务 ---
  let explicit = [];
  if (rawRepos.length > 0) {
    explicit = normalizeExplicitRepos(rawRepos, cwd);
    if (explicit.length === 0) fail('--repos 需要至少一个仓库目录');
  }
  const collectOptions = {
    cwd,
    index: flags.index,
    repos: explicit,
    allRepos: Boolean(flags['all-repos']),
  };

  if (flags.json) {
    const data = collectPanelData(root, collectOptions);
    console.log(JSON.stringify(data, null, 2));
    return 0;
  }

  return startPanelServer(root, { port, options: collectOptions });
}

/**
 * --repos / --add-repo / --remove-repo 支持一次跟多个值（`--repos a b c`），
 * 也支持重复与 `--flag=value`；parseArgs 的其他行为不变。
 * 逗号分隔的拆分在 normalizeExplicitRepos 里处理（--add-repo/--remove-repo 不拆逗号，
 * 路径本身可能含逗号；与 --repos 的逗号语义分开）。
 */
function normalizeMultiArgv(argv) {
  const multi = new Set(['repos', 'add-repo', 'remove-repo']);
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (typeof a === 'string' && a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      if (multi.has(name) && eq < 0) {
        let j = i + 1;
        let count = 0;
        while (j < argv.length && !String(argv[j]).startsWith('--') && !/^-[a-zA-Z]/.test(String(argv[j]))) {
          out.push(`--${name}`, argv[j]);
          j += 1;
          count += 1;
        }
        if (count === 0) out.push(a); // 交给 parseArgs 报「需要一个值」
        else i = j - 1;
        continue;
      }
    }
    out.push(a);
  }
  return out;
}
