import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  TrailError,
  fail,
  exists,
  readText,
  writeText,
  writeTextAtomic,
  ensureDir,
  localDate,
  localMonth,
  localIso,
  rel,
  isPlaceholder,
  stripHtmlComments,
  parseFrontmatter,
  replaceFrontmatter,
  renderFrontmatter,
  clip,
  listFiles,
} from './util.mjs';
import { DEFAULT_CONFIG, DEFAULT_KNOWLEDGE_PATHS, DEFAULT_REVIEW_CONFIG } from './constants.mjs';
import { mainWorktreeRoot, listWorktrees, isGitRepo } from './git.mjs';
import { readOwner, ownerStoredLabel } from './session.mjs';

export function trailPaths(root) {
  const base = path.join(root, '.trail');
  return {
    base,
    templates: path.join(base, 'templates'),
    tasks: path.join(base, 'tasks'),
    archive: path.join(base, 'archive'),
    journal: path.join(base, 'journal'),
    now: path.join(base, 'NOW.md'),
    config: path.join(base, 'config.json'),
    voice: path.join(base, 'voice.md'),
    index: path.join(base, 'INDEX.md'),
    manifest: path.join(base, '.install-manifest.json'),
  };
}

export function readConfig(root) {
  const p = trailPaths(root);
  let raw = {};
  if (exists(p.config)) {
    try {
      raw = JSON.parse(readText(p.config));
    } catch (err) {
      fail(`.trail/config.json 不是合法 JSON：${err.message}`);
    }
  }
  const rawReview = raw.review && typeof raw.review === 'object' ? raw.review : {};
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    knowledgePaths: Array.isArray(raw.knowledgePaths) ? raw.knowledgePaths : [...DEFAULT_KNOWLEDGE_PATHS],
    checks: Array.isArray(raw.checks) ? raw.checks : [],
    review: {
      ...DEFAULT_REVIEW_CONFIG,
      ...rawReview,
      riskPatterns: Array.isArray(rawReview.riskPatterns) ? rawReview.riskPatterns : [...DEFAULT_REVIEW_CONFIG.riskPatterns],
    },
  };
}

export function renderTemplate(root, name, vars = {}) {
  const file = path.join(trailPaths(root).templates, name);
  if (!exists(file)) fail(`缺少模板 .trail/templates/${name}；安装可能不完整，运行 node .trail/trail.mjs doctor 检查。`);
  let text = readText(file);
  for (const [k, v] of Object.entries(vars)) {
    text = text.replaceAll(`{{${k}}}`, String(v ?? ''));
  }
  return text;
}

function readStateAt(statePath) {
  const content = readText(statePath);
  const { data, body } = parseFrontmatter(content);
  return { data, body, content };
}

function taskFromState(statePath, dir, active) {
  const { data, body, content } = readStateAt(statePath);
  return {
    id: data.id || path.basename(dir),
    dir,
    relDir: rel(path.dirname(path.dirname(path.dirname(statePath))), dir).replace(/^\.\.?\/?/, ''),
    statePath,
    state: data,
    body,
    content,
    active,
    title: data.title || data.id || path.basename(dir),
    tier: data.tier || 'standard',
    stage: data.stage || 'think',
    status: data.status || (active ? 'active' : 'archived'),
    next: data.next || '',
    blockers: data.blockers || '',
    approvedAt: data.approved_at || null,
    approvedScope: typeof data.approved_scope === 'string' && data.approved_scope.trim() ? data.approved_scope.trim() : null,
    finishedAt: data.finished_at || null,
  };
}

export function listActiveTasks(root) {
  const { tasks } = trailPaths(root);
  if (!exists(tasks)) return [];
  const out = [];
  for (const ent of fs.readdirSync(tasks, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(tasks, ent.name);
    const statePath = path.join(dir, 'state.md');
    if (!exists(statePath)) continue;
    let t;
    try {
      t = taskFromState(statePath, dir, true);
    } catch {
      continue; // 读取失败/半截状态跳过，不让整条命令崩溃
    }
    if (t.status === 'active') out.push(t);
  }
  return out.sort((a, b) => String(a.state.created || '').localeCompare(String(b.state.created || '')));
}

function workspaceKey(p) {
  try {
    const real = fs.realpathSync(p);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    const abs = path.resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }
}

function displayWorkspacePath(mainRoot, abs) {
  if (workspaceKey(abs) === workspaceKey(mainRoot)) return '.';
  const relPath = path.relative(mainRoot, abs);
  if (relPath && relPath !== '..' && !relPath.startsWith(`..${path.sep}`) && !path.isAbsolute(relPath)) {
    return relPath.split(path.sep).join('/');
  }
  // 主工作树之外的 worktree 显示绝对路径（正斜杠，便于跨平台阅读）
  return abs.split(path.sep).join('/');
}

/**
 * 发现所有已注册工作区（主工作树 + linked worktree），只纳入存在可读 `.trail/tasks/` 的；
 * 当前工作区始终包含。Git 查询不可用时回退扫描主根 `.trail/worktrees/*`。
 * 返回 [{ root, key, mainRoot, path, isMain, isCurrent, branch, head, locked, prunable, detached, registered }]；
 * path 为主工作树相对路径（正斜杠），主工作树为 `.`，主工作树之外为绝对路径。稳定排序、去重、上限 limit。
 */
export function discoverWorkspaces(root, { limit = 100 } = {}) {
  const current = path.resolve(root);
  const currentKey = workspaceKey(current);
  const entries = [];
  const seen = new Set();
  const add = (abs, meta = {}) => {
    if (!abs || entries.length >= limit) return;
    const resolved = path.resolve(abs);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return;
    }
    if (!stat.isDirectory()) return;
    const key = workspaceKey(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ root: resolved, key, ...meta });
  };

  let gitList = null;
  try {
    if (isGitRepo(current)) gitList = listWorktrees(current);
  } catch {
    gitList = null;
  }

  let mainRoot = current;
  let usedGitList = false;
  if (Array.isArray(gitList) && gitList.length > 0) {
    const mainEntry = gitList.find((e) => !e.bare) || gitList[0];
    if (mainEntry && mainEntry.path) mainRoot = path.resolve(mainEntry.path);
    const mainKey = workspaceKey(mainRoot);
    const ordered = [mainEntry, ...gitList.filter((e) => e !== mainEntry)];
    for (const e of ordered) {
      if (!e || !e.path || e.bare) continue;
      if (entries.length >= limit) break;
      const abs = path.resolve(e.path);
      const isCurrent = workspaceKey(abs) === currentKey;
      if (!isCurrent) {
        const tasksDir = path.join(abs, '.trail', 'tasks');
        try {
          if (!fs.statSync(tasksDir).isDirectory()) continue;
          fs.readdirSync(tasksDir);
        } catch {
          continue;
        }
      }
      add(abs, {
        isMain: workspaceKey(abs) === mainKey,
        isCurrent,
        branch: e.branch || null,
        head: e.head || null,
        locked: Boolean(e.locked),
        prunable: Boolean(e.prunable),
        detached: Boolean(e.detached),
        registered: true,
      });
    }
    usedGitList = true;
  }

  if (!usedGitList) {
    let fallbackMain = current;
    try {
      const m = mainWorktreeRoot(current);
      if (m) fallbackMain = m;
    } catch {
      /* 使用 current */
    }
    mainRoot = fallbackMain;
    add(current, { isMain: workspaceKey(current) === workspaceKey(fallbackMain), isCurrent: true, registered: false });
    const base = path.join(fallbackMain, '.trail', 'worktrees');
    let ents = [];
    try {
      ents = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      ents = [];
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (entries.length >= limit) break;
      if (!ent.isDirectory()) continue;
      const wt = path.join(base, ent.name);
      try {
        const tasksDir = path.join(wt, '.trail', 'tasks');
        if (!fs.statSync(tasksDir).isDirectory()) continue;
        fs.readdirSync(tasksDir);
      } catch {
        continue;
      }
      add(wt, {
        isMain: false,
        isCurrent: workspaceKey(wt) === currentKey,
        branch: null,
        head: null,
        locked: false,
        prunable: false,
        detached: false,
        registered: false,
      });
    }
  }

  if (!seen.has(currentKey) && entries.length < limit) {
    entries.push({ root: current, key: currentKey, isMain: workspaceKey(current) === workspaceKey(mainRoot), isCurrent: true, registered: false });
    seen.add(currentKey);
  }

  const mainKey = workspaceKey(mainRoot);
  const out = entries.map((w) => ({
    ...w,
    mainRoot,
    isMain: w.key === mainKey,
    isCurrent: w.key === currentKey,
    path: displayWorkspacePath(mainRoot, w.root),
  }));
  out.sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  return out;
}

/**
 * 所有已发现工作区的活跃任务位置（只读，不递归发现）。
 * 返回 { workspaces, current, others, all }；每项含 { task, root, workspace, path, isCurrent, ownerInfo }。
 * 其他工作区只认明确 status: active 且有 id 的完整状态，半截/损坏目录跳过。
 */
export function listActiveTaskLocations(root) {
  const workspaces = discoverWorkspaces(root);
  const all = [];
  for (const ws of workspaces) {
    let tasks = [];
    try {
      tasks = listActiveTasks(ws.root);
    } catch {
      continue;
    }
    for (const task of tasks) {
      if (!ws.isCurrent) {
        if (!task || !task.state || !String(task.state.id || '').trim() || task.state.status !== 'active') continue;
      }
      all.push({
        task,
        root: ws.root,
        workspace: ws,
        path: ws.path,
        isCurrent: ws.isCurrent,
        ownerInfo: readOwner(ws.root, task.id),
      });
    }
  }
  return {
    workspaces,
    current: all.filter((l) => l.isCurrent),
    others: all.filter((l) => !l.isCurrent),
    all,
  };
}

/**
 * 兼容旧接口：其他工作区的活跃任务位置（[{ task, root, path, ... }]）。
 * 新代码用 listActiveTaskLocations。
 */
export function listWorktreeActiveTasks(root) {
  return listActiveTaskLocations(root).others;
}

export function listArchivedTasks(root) {
  const { archive } = trailPaths(root);
  const out = [];
  if (!exists(archive)) return out;
  for (const monthEnt of fs.readdirSync(archive, { withFileTypes: true })) {
    if (!monthEnt.isDirectory()) continue;
    const monthDir = path.join(archive, monthEnt.name);
    for (const ent of fs.readdirSync(monthDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(monthDir, ent.name);
      const statePath = path.join(dir, 'state.md');
      if (!exists(statePath)) continue;
      out.push(taskFromState(statePath, dir, false));
    }
  }
  return out.sort((a, b) => {
    const fa = String(a.finishedAt || '');
    const fb = String(b.finishedAt || '');
    if (fa !== fb) return fb.localeCompare(fa);
    return String(b.id).localeCompare(String(a.id));
  });
}

export function latestArchivedTask(root) {
  return listArchivedTasks(root)[0] || null;
}

export function findTaskById(root, id, { includeArchive = true } = {}) {
  const all = [...listActiveTasks(root), ...(includeArchive ? listArchivedTasks(root) : [])];
  const exact = all.find((t) => t.id === id);
  if (exact) return exact;
  const pref = all.filter((t) => t.id.startsWith(id));
  if (pref.length === 1) return pref[0];
  if (pref.length > 1) fail(`任务 ID 前缀「${id}」匹配到多个任务：${pref.map((t) => t.id).join('、')}`);
  return null;
}

/** 取活跃任务：给了 id 就按 id；没给则要求恰好一个活跃任务。 */
export function resolveActiveTask(root, id) {
  const active = listActiveTasks(root);
  if (id) {
    const t = findTaskById(root, id, { includeArchive: false });
    if (!t) {
      const archived = findTaskById(root, id, { includeArchive: true });
      if (archived && !archived.active) fail(`任务 ${archived.id} 已归档，不能再操作。`);
      fail(`找不到活跃任务「${id}」。当前活跃：${active.map((x) => x.id).join('、') || '无'}`);
    }
    return t;
  }
  if (active.length === 0) fail('没有活跃任务。用 `trail new <slug> --title "..."` 新建，或 Quick 小修直接 `trail close --quick ...`。');
  if (active.length > 1) {
    fail(`当前工作区有多个活跃任务：${active.map((x) => x.id).join('、')}（记录矛盾，一个工作区只允许一个活跃任务）。请先请人确认保留哪个，再用 --task <id> 或位置参数指定。`);
  }
  return active[0];
}

/** 任务相对项目根的路径（用于展示）。 */
export function taskRel(root, task) {
  return rel(root, task.dir);
}

function nextTaskId(root, slug) {
  const { tasks, archive } = trailPaths(root);
  const base = `${localDate()}-${slug}`;
  const used = new Set();
  for (const dir of [tasks, archive]) {
    if (!exists(dir)) continue;
    if (dir === tasks) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) used.add(ent.name);
    } else {
      for (const m of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!m.isDirectory()) continue;
        for (const ent of fs.readdirSync(path.join(dir, m.name), { withFileTypes: true })) if (ent.isDirectory()) used.add(ent.name);
      }
    }
  }
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
  }
  fail('无法生成唯一任务 ID；请清理解压的旧任务或换一个 slug。');
}

export function createTask(root, { slug, title, tier = 'standard', why = '' }) {
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    fail('slug 只能是小写字母、数字和连字符（例：add-tag-filter），长度建议 ≤ 40。');
  }
  if (slug.length > 48) fail('slug 太长（≤ 48 字符）。');
  if (!title || !String(title).trim()) fail('需要 --title "一句话标题"。');
  if (!['standard', 'deep'].includes(tier)) fail('任务档位只能是 standard 或 deep；Quick 小修直接改完用 `trail close --quick ...`，不建任务。');
  const active = listActiveTasks(root);
  if (active.length > 0) {
    fail(
      `当前工作区已有活跃任务 ${active[0].id}。一个工作区一次只允许一个活跃任务；先收尾它（trail close），或用 \`trail new <slug> --title "<标题>" --worktree\` 在独立 worktree 开新任务。`,
    );
  }
  const id = nextTaskId(root, slug);
  const dir = path.join(trailPaths(root).tasks, id);
  if (exists(dir)) fail(`任务目录已存在：${rel(root, dir)}`);
  ensureDir(dir);
  const created = localIso();
  const cleanTitle = String(title).trim();
  const vars = { id, title: cleanTitle, tier, created, why: why || '' };
  const state = renderFrontmatter(
    {
      id,
      title: cleanTitle,
      tier,
      stage: 'think',
      status: 'active',
      created,
      updated: created,
      approved_at: null,
      approved_note: '',
      approved_scope: null,
      next: '完成 brief 并请用户批准',
      blockers: '',
      finished_at: null,
    },
    `# 状态：${cleanTitle}\n\n> 机器字段在 frontmatter，用 \`trail checkpoint\`、\`trail approve\` 更新；正文可写需要人看的状态备注。\n`,
  );
  writeText(path.join(dir, 'state.md'), state);
  writeText(path.join(dir, 'brief.md'), renderTemplate(root, 'brief.md', vars));
  writeText(path.join(dir, 'decisions.md'), renderTemplate(root, 'decisions.md', vars));
  writeText(path.join(dir, 'pitfalls.md'), renderTemplate(root, 'pitfalls.md', vars));
  writeText(path.join(dir, 'check.md'), renderTemplate(root, 'check.md', vars));
  writeText(path.join(dir, 'progress.md'), renderTemplate(root, 'progress.md', vars));
  writeText(path.join(dir, 'journal-entry.md'), renderTemplate(root, 'journal-entry.md', vars));
  if (tier === 'deep') {
    writeText(path.join(dir, 'design.md'), renderTemplate(root, 'design.md', vars));
    writeText(path.join(dir, 'plan.md'), renderTemplate(root, 'plan.md', vars));
  }
  writeNow(root);
  return findTaskById(root, id, { includeArchive: false });
}

export function updateState(root, dir, patch) {
  const statePath = path.join(dir, 'state.md');
  if (!exists(statePath)) fail(`找不到 ${rel(root, statePath)}`);
  const content = readText(statePath);
  const next = replaceFrontmatter(content, { ...patch, updated: localIso() });
  writeTextAtomic(statePath, next);
  const { data, body } = parseFrontmatter(next);
  return { data, body, content: next };
}

function writeNowAt(root) {
  const p = trailPaths(root);
  const locs = listActiveTaskLocations(root);
  const last = latestArchivedTask(root);
  const lines = [];
  lines.push('# Trail NOW');
  lines.push('');
  lines.push('> 由 `node .trail/trail.mjs` 自动生成；不要手改。这是本机派生缓存，不提交。');
  lines.push('');
  lines.push('## 活跃任务');
  if (locs.all.length === 0) {
    lines.push('- 无。');
  } else {
    for (const w of locs.all) {
      const t = w.task;
      lines.push(`- ${t.id} · ${t.title}（${t.tier} · ${t.stage}）· 目录 \`${w.path}\` · 归属：${ownerStoredLabel(w.ownerInfo)}`);
      lines.push(`  - 下一步：${t.next || '—'}`);
      lines.push(`  - 阻塞：${t.blockers || '无'}`);
      lines.push(`  - 入口：\`${w.path === '.' ? '' : `${w.path}/`}.trail/tasks/${t.id}/state.md\``);
      if (w.path !== '.') {
        lines.push(`  - 请切换到该目录（\`cd "${w.root}"\`）再运行 \`node .trail/trail.mjs next\` / \`resume\`；主根不代它推进。`);
      }
    }
  }
  lines.push('');
  lines.push('## 最近完成');
  if (last) {
    lines.push(`- ${last.id} · ${last.title} · ${last.finishedAt || '—'} · 归档 \`${rel(root, last.dir)}\``);
  } else {
    lines.push('- 无。');
  }
  lines.push('');
  lines.push('## 下一步');
  lines.push('- 运行 `node .trail/trail.mjs resume` 查看续接卡；新任务用 `trail-think`（或 `trail new`）。');
  lines.push('- 同一工作区已有活跃任务或要并行：`trail new <slug> --title "<标题>" --worktree`（由 Trail 调用 Git 创建独立 worktree 和分支，不依赖宿主工具）；新会话继续旧任务用 `trail claim <id>`。');
  lines.push('');
  writeTextAtomic(p.now, lines.join('\n'));
}

export function writeNow(root) {
  writeNowAt(root);
  const main = mainWorktreeRoot(root);
  if (main && workspaceKey(main) !== workspaceKey(root)) writeNowAt(main);
}

// ---------------------------------------------------------------------------
// brief / check / decisions / pitfalls / evidence 解析与校验
// ---------------------------------------------------------------------------

export function extractSection(text, headingRe) {
  const lines = String(text ?? '').split(/\r?\n/);
  let on = false;
  const out = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (on) break;
      if (headingRe.test(line)) {
        on = true;
        continue;
      }
    }
    if (on) out.push(line);
  }
  return out.join('\n');
}

/** 从 brief 的「验收」段提取 AC 编号（按出现顺序）；没有该段时退回全文。 */
export function parseBriefAcs(text) {
  let scope = extractSection(text, /^##\s+.*(验收|Acceptance|AC\b)/i);
  if (!scope.trim()) scope = String(text ?? '');
  const nums = [];
  for (const m of scope.matchAll(/\bAC-(\d+)\b/g)) {
    const n = Number(m[1]);
    if (!nums.includes(n)) nums.push(n);
  }
  return nums.sort((a, b) => a - b);
}

export function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/**
 * 批准范围摘要：按固定顺序读 brief.md，Deep 再读 design.md、plan.md。
 * 换行统一为 LF 后，以文件名、UTF-8 字节长度与内容计算 SHA-256；不改其他字符。
 * 缺失、占位或没有可核对 AC 时不能生成有效摘要。
 */
export function scopeFingerprint(task) {
  const files = task && task.tier === 'deep' ? ['brief.md', 'design.md', 'plan.md'] : ['brief.md'];
  const dir = task && task.dir ? task.dir : '';
  const readDoc = (name) => {
    const file = path.join(dir, name);
    return exists(file) ? readText(file) : '';
  };
  const errors = [];
  const brief = readDoc('brief.md');
  if (!brief || isPlaceholder(brief)) errors.push('brief.md 缺失或仍有 trail:placeholder 占位符');
  else if (brief.includes('待填写')) errors.push('brief.md 里还有「待填写」提示未替换');
  else if (parseBriefAcs(brief).length === 0) errors.push('brief.md 的「验收（AC）」里没有 AC-n 验收项');
  if (files.includes('design.md')) {
    for (const name of ['design.md', 'plan.md']) {
      if (!isFilledDoc(readDoc(name), 40)) errors.push(`${name} 缺失、仍是占位内容或内容过短`);
    }
  }
  if (errors.length > 0) return { ok: false, value: null, files, errors };
  const h = crypto.createHash('sha256');
  h.update('trail-scope-v1\n', 'utf8');
  for (const name of files) {
    const body = normalizeNewlines(readDoc(name));
    h.update(name, 'utf8');
    h.update('\0', 'utf8');
    h.update(String(Buffer.byteLength(body, 'utf8')), 'utf8');
    h.update('\0', 'utf8');
    h.update(body, 'utf8');
    h.update('\0', 'utf8');
  }
  return { ok: true, value: h.digest('hex'), files, errors: [] };
}

function normalizeResult(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[*`]/g, '');
  if (/^pass\b/.test(s) || s === '通过' || s === 'ok') return 'pass';
  if (/^waived\b/.test(s) || /^豁免/.test(s)) return 'waived';
  if (/^fail\b/.test(s) || s === '失败') return 'fail';
  if (/^(not run|not-run|未运行|未验证|skip)/.test(s)) return 'not-run';
  return s.split(/[\s—–\-:：|（(]/)[0] || 'unknown';
}

/** 解析 check.md：Verdict + AC 表（表格行或行内列表均可）。 */
export function parseCheck(text) {
  let verdict = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*]\s*)?\**Verdict\**\s*[:：]\s*\**([A-Za-z-]+)\**/i);
    if (m) verdict = m[1].trim().toLowerCase();
  }
  const acs = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let m = line.match(/^\s*\|\s*\**AC-(\d+)\**\s*\|\s*([^|]+)\|\s*([^|]*)\|?/i);
    if (m) {
      acs.set(Number(m[1]), {
        raw: m[2].trim(),
        result: normalizeResult(m[2]),
        evidence: String(m[3] ?? '').replace(/[*`]/g, '').trim(),
      });
      continue;
    }
    m = line.match(/^\s*[-*]\s*\**AC-(\d+)\**\s*[:：]\s*(.+)$/i);
    if (m) {
      acs.set(Number(m[1]), { raw: m[2].trim(), result: normalizeResult(m[2]), evidence: m[2].trim() });
    }
  }
  return { verdict, acs };
}

export function residualRisks(text) {
  const sec = extractSection(text, /^##\s+.*(残余风险|剩余风险|Residual)/i);
  if (!sec.trim()) return null;
  const cleaned = stripHtmlComments(sec)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (cleaned.length === 0) return null;
  if (cleaned.every((l) => /^(?:[-*]\s*)?无[。.]?$/.test(l))) return null;
  return clip(cleaned.join(' '), 300);
}

/** 解析 decisions.md 的 D<n> 条目、pitfalls.md 的 P<n> 条目（用于续接卡）。 */
export function parseLogEntries(text, prefix) {
  const cleaned = stripHtmlComments(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('>') && !l.startsWith('#'));
  const re = new RegExp(`^(?:[-*]\\s*)?\\**${prefix}(\\d+)\\**\\s*(?:[：:·.、\\s（(]|$)`, 'i');
  return cleaned.filter((l) => re.test(l));
}

/**
 * 一行是否明确写「没有」：无 / 没有 / 没有决策 / 没有坑，可直接结束，
 * 或后面跟句读、冒号、括号（例：「无（本次没有需要记录的决策）」「无。本次按 brief 直接实现。」）。
 * 不接受「无法验证这些决策」这类仅以「无」开头的模糊否定。
 */
export function isExplicitNoneLine(line, prefix = '') {
  const s = String(line ?? '').trim().replace(/^[-*]\s*/, '');
  const noun = prefix === 'D' ? '决策' : prefix === 'P' ? '坑' : '';
  const bases = ['无', '没有'];
  if (noun) bases.push(`没有${noun}`, `无${noun}`, `没有需要记录的${noun}`, `无需要记录的${noun}`);
  const alt = bases.map((b) => b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`^(?:${alt})(?:$|[。.；;：:（(])`).test(s);
}

export function hasExplicitNoneOrEntries(text, prefix) {
  if (isPlaceholder(text)) return false;
  const lines = stripHtmlComments(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.some((l) => l.includes('待填写'))) return false;
  const noneLine = lines.some((l) => isExplicitNoneLine(l, prefix));
  const entries = parseLogEntries(text, prefix);
  return noneLine || entries.length > 0;
}

/** 解析 journal-entry.md 的固定字段；返回是否合格与缺失项。 */
export function parseJournalEntry(text) {
  const src = String(text ?? '');
  const fields = {};
  for (const line of src.split(/\r?\n/)) {
    const item = line.match(/^\s*[-*]\s*(.*)$/);
    if (!item) continue;
    let m = item[1].match(/^\*\*\s*(做了什么|为什么|坑|证据|下一步)\s*[:：]\s*\*\*(.*)$/);
    if (!m) m = item[1].match(/^\*\*\s*(做了什么|为什么|坑|证据|下一步)\s*\*\*\s*[:：](.*)$/);
    if (!m) m = item[1].match(/^\s*(做了什么|为什么|坑|证据|下一步)\s*[:：](.*)$/);
    // 只识别字段标签处的 **；正文（例如值自身的 **加粗**）原样保留。
    if (m) fields[m[1]] = m[2].trim();
  }
  const problems = [];
  if (isPlaceholder(src)) problems.push('journal-entry.md 仍有占位符');
  for (const key of ['做了什么', '为什么', '坑', '证据', '下一步']) {
    if (!fields[key] || fields[key].includes('待填写') || fields[key].trim().length < 1) problems.push(`journal-entry.md 缺少或未填写「${key}」`);
  }
  return { ok: problems.length === 0, problems, fields };
}

export function journalEntryBody(text) {
  // 去掉注释与首尾空行，保留模型写的正文。
  return stripHtmlComments(text || '').trim();
}

export function isFilledDoc(text, minLen = 20) {
  if (isPlaceholder(text)) return false;
  const stripped = stripHtmlComments(text || '').trim();
  if (stripped.length < minLen) return false;
  if (stripped.includes('待填写')) return false;
  return true;
}

/**
 * 扫描固定标记的机器行（HTML 注释）。注释内容必须是单个严格 JSON 对象；
 * 不猜测、不修补坏行。返回每个标记的出现记录（含错误）。
 */
function scanTaggedLines(src, tag) {
  const re = new RegExp(`^<!--\\s*${tag}(?![\\w-])`);
  const out = [];
  for (const rawLine of String(src ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!re.test(line)) continue;
    if (!line.endsWith('-->')) {
      out.push({ ok: false, value: null, error: `<!-- ${tag} 注释没有闭合（缺 -->）` });
      continue;
    }
    const inner = line.slice(4, -3).trim();
    const body = inner.slice(tag.length).trim();
    let value = null;
    let error = null;
    if (!body || body[0] !== '{' || body[body.length - 1] !== '}') {
      error = '机器行必须是单个 JSON 对象';
    } else {
      try {
        value = JSON.parse(body);
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          error = '机器行必须是单个 JSON 对象';
          value = null;
        }
      } catch (err) {
        error = `JSON 无法解析：${err.message}`;
        value = null;
      }
    }
    out.push({ ok: !error, value, error });
  }
  return out;
}

/**
 * 解析报告类文件（check.md / review.md / review-pack.md）的唯一机器回执。
 * 固定标记、单个对象、严格 JSON；缺失、多条或坏 JSON 都不猜测。
 */
export function parseMachineLine(text, tag) {
  const occ = scanTaggedLines(text, tag);
  if (occ.length === 0) {
    return { ok: false, state: 'missing', count: 0, value: null, error: `缺少 ${tag} 机器行（HTML 注释内的单个 JSON 对象）` };
  }
  if (occ.length > 1) {
    return { ok: false, state: 'multiple', count: occ.length, value: null, error: `出现 ${occ.length} 条 ${tag} 机器行（只允许一条）` };
  }
  if (!occ[0].ok) {
    return { ok: false, state: 'invalid', count: 1, value: null, error: `${tag} ${occ[0].error}` };
  }
  return { ok: true, state: 'ok', count: 1, value: occ[0].value, error: null };
}

/**
 * 解析 evidence.md：按 `## Run N` 分段，每段恰好一条 trail-evidence 机器行。
 * 最新一条按文件里最后一个 Run 段判断；最后一段损坏时 latest 为 null 并带 latestError，
 * 不回退到更早的 Run。旧记录缺少 run 字段时以标题编号补齐；run 字段与标题冲突算坏记录。
 * duplicateRuns 记录全部历史重复；latestRunDuplicated 只在最新一段也重号时为 true。
 */
export function parseEvidenceLog(text) {
  const src = String(text ?? '');
  const headingRe = /^##\s+Run\s+(\d+)\b[^\n]*$/gm;
  const heads = [];
  let hm;
  while ((hm = headingRe.exec(src)) !== null) {
    heads.push({ run: Number(hm[1]), start: hm.index, bodyStart: hm.index + hm[0].length });
  }
  const records = [];
  if (heads.length > 0) {
    for (let i = 0; i < heads.length; i += 1) {
      const run = heads[i].run;
      const end = i + 1 < heads.length ? heads[i + 1].start : src.length;
      const body = src.slice(heads[i].bodyStart, end);
      const occ = scanTaggedLines(body, 'trail-evidence');
      if (occ.length === 0) {
        records.push({ run, ok: false, error: '缺 trail-evidence 机器行', value: null });
        continue;
      }
      if (occ.length > 1) {
        records.push({ run, ok: false, error: `出现 ${occ.length} 条 trail-evidence 机器行`, value: null });
        continue;
      }
      const o = occ[0];
      if (!o.ok) {
        records.push({ run, ok: false, error: o.error, value: null });
        continue;
      }
      const v = o.value;
      if (v.run !== undefined && v.run !== run) {
        records.push({ run, ok: false, error: `机器行 run=${JSON.stringify(v.run)} 与标题 Run ${run} 不一致`, value: null });
        continue;
      }
      records.push({ run, ok: true, error: null, value: { ...v, run } });
    }
  } else {
    const occ = scanTaggedLines(src, 'trail-evidence');
    let ordinal = 0;
    for (const o of occ) {
      ordinal += 1;
      if (!o.ok) {
        records.push({ run: ordinal, ok: false, error: o.error, value: null });
        continue;
      }
      const v = o.value;
      const run = Number.isInteger(v.run) && v.run >= 1 ? v.run : ordinal;
      records.push({ run, ok: true, error: null, value: { ...v, run } });
    }
  }
  const counts = new Map();
  for (const r of records) counts.set(r.run, (counts.get(r.run) || 0) + 1);
  const duplicateRuns = [...counts.entries()].filter(([, c]) => c > 1).map(([run]) => run);
  const last = records.length > 0 ? records[records.length - 1] : null;
  // 历史里的旧重复不等于最新记录无法确认：只有最新一段的 Run 编号也被重复使用时才阻断，
  // 之后 trail verify 追加一个唯一的新 Run 即可恢复。
  const latestRunDuplicated = Boolean(last && (counts.get(last.run) || 0) > 1);
  return {
    exists: src.length > 0,
    runs: records.filter((r) => r.ok).map((r) => r.value),
    latest: last && last.ok ? last.value : null,
    latestError: last && !last.ok ? `Run ${last.run}：${last.error}` : null,
    duplicateRuns,
    latestRunDuplicated,
    lastRun: last ? last.run : 0,
  };
}

/** 读取 evidence.md 的结构化日志（只读）。 */
export function readEvidenceLog(root, taskDir) {
  const file = path.join(taskDir, 'evidence.md');
  if (!exists(file)) {
    return { exists: false, runs: [], latest: null, latestError: null, duplicateRuns: [], latestRunDuplicated: false, lastRun: 0 };
  }
  return { exists: true, ...parseEvidenceLog(readText(file)) };
}

/** 读取最近一次 evidence 的机器行（HTML 注释里的 JSON）；最后一段损坏时不回退旧记录。 */
export function readLatestEvidence(root, taskDir) {
  return readEvidenceLog(root, taskDir).latest;
}

/** 读取全部有效 evidence 机器行（按出现顺序）。 */
export function readEvidenceRuns(root, taskDir) {
  return readEvidenceLog(root, taskDir).runs;
}

/** 解析 review.md：结论、未关闭阻塞/次要发现。 */
export function parseReview(text) {
  const src = String(text ?? '');
  let verdict = null;
  const openBlocking = [];
  const openMinor = [];
  const openUnparsed = [];
  for (const line of src.split(/\r?\n/)) {
    const trimmed = line.trim();
    // 模板里的说明是引用行（> ...），不能把示例里的 [未关闭] Major 当发现
    if (!trimmed || trimmed.startsWith('>')) continue;
    const m = line.match(/^\s*(?:[-*]\s*)?\**?(?:结论|Verdict)\**?\s*[:：]\s*\**([A-Za-z][A-Za-z_-]*)\**/i);
    if (m) verdict = m[1].trim().toLowerCase().replace(/_/g, '-');
    const marker = trimmed.match(/(?:\[\s*未关闭\s*\]|【\s*未关闭\s*】)\s*(?:\[\s*)?(Blocker|Major|Minor|Critical|Important)\b/i);
    if (marker) {
      const level = marker[1].toLowerCase();
      if (level === 'minor') openMinor.push(trimmed);
      else openBlocking.push(trimmed);
    } else if (/(?:\[\s*未关闭\s*\]|【\s*未关闭\s*】)/i.test(trimmed)) {
      openUnparsed.push(trimmed);
    }
  }
  return { verdict, openBlocking, openMinor, openUnparsed };
}

/** 从 progress.md 取进度/Ruling/Deferred 行（最多 limit 行，取最近的）。 */
export function progressSummary(taskDir, limit = 6) {
  const file = path.join(taskDir, 'progress.md');
  if (!exists(file)) return [];
  const open = [];
  const done = [];
  const rulings = [];
  const deferred = [];
  for (const raw of readText(file).split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith('>')) continue;
    if (/^[-*]\s*\[\s*\]\s+/.test(t)) open.push(t);
    else if (/^[-*]\s*\[[xX]\]\s+/.test(t)) done.push(t);
    else if (/^(?:[-*]\s*)?Ruling\s*[:：]/i.test(t)) rulings.push(t);
    else if (/^(?:[-*]\s*)?Deferred minor\s*[:：]/i.test(t)) deferred.push(t);
  }
  // 未完成的放最前，其次最近的 Ruling、最近完成的 1 条、最近 Deferred 1 条
  const picked = [...open.slice(0, 2), ...rulings.slice(-2), ...done.slice(-1), ...deferred.slice(-1)];
  return picked.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------

export function journalFileForMonth(root, month = localMonth()) {
  return path.join(trailPaths(root).journal, `${month}.md`);
}

export function appendJournal(root, entryText) {
  const file = journalFileForMonth(root);
  ensureDir(path.dirname(file));
  if (!exists(file)) {
    writeText(file, `# Trail Journal · ${localMonth()}\n\n> 按时间追加的短记录。查提交用任务 ID：\`git log --grep <id>\`；全文检索用 \`trail recall <词>\`。\n\n`);
  }
  let content = readText(file);
  if (!content.endsWith('\n')) content += '\n';
  content += `${String(entryText).trim()}\n\n`;
  writeTextAtomic(file, content);
  return file;
}

/** 最近的 journal 条目，新的在前。[{file, heading, text, month}] */
export function readJournalEntries(root, limit = 2) {
  const dir = trailPaths(root).journal;
  if (!exists(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}\.md$/.test(f))
    .sort()
    .reverse();
  const entries = [];
  for (const f of files) {
    const text = readText(path.join(dir, f));
    const parts = text.split(/\n(?=## )/);
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const part = parts[i].trim();
      if (!part.startsWith('## ')) continue;
      const heading = part.split(/\r?\n/, 1)[0].replace(/^##\s+/, '');
      entries.push({ file: rel(root, path.join(dir, f)), heading, text: part, month: f.slice(0, 7) });
      if (entries.length >= limit) return entries;
    }
  }
  return entries;
}

/** 列出所有 journal 文件（供 recall 搜索）。 */
export function journalFiles(root) {
  const dir = trailPaths(root).journal;
  if (!exists(dir)) return [];
  return listFiles(dir, { filter: (p) => p.endsWith('.md') });
}

export function knowledgeSearchRoots(root, config) {
  const out = [];
  if (exists(trailPaths(root).base)) out.push(trailPaths(root).base);
  for (const k of config.knowledgePaths || []) {
    const p = path.join(root, k);
    if (exists(p)) out.push(p);
  }
  const agents = path.join(root, 'AGENTS.md');
  if (exists(agents)) out.push(agents);
  return [...new Set(out)];
}
