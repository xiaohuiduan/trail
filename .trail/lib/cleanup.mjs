import fs from 'node:fs';
import path from 'node:path';
import { exists } from './util.mjs';
import { git, getBranch, listWorktrees, mainWorktreeRoot } from './git.mjs';
import { listActiveTasks, listArchivedTasks } from './store.mjs';
import { planCleanupRecords, applyCleanupRecords } from './cleanup-records.mjs';

function sameDir(a, b) {
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}

/** 仅 `.trail/worktrees/<slug>` 的直接子目录视为 Trail 自建 worktree；返回 slug 或 null。 */
function trailSlug(mainRoot, wtPath) {
  const base = path.resolve(mainRoot, '.trail', 'worktrees');
  const abs = path.resolve(wtPath);
  const relPath = path.relative(base, abs);
  if (!relPath || relPath === '..' || relPath.startsWith(`..${path.sep}`) || path.isAbsolute(relPath)) return null;
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  if (parts.length !== 1 || parts[0] === '.' || parts[0] === '..') return null;
  return parts[0];
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0] || '';
}

function evaluateCandidate(mainRoot, mainBranch, entry, slug) {
  const abs = path.resolve(entry.path);
  const item = {
    slug,
    abs,
    path: path.relative(mainRoot, abs).split(path.sep).join('/'),
    branch: entry.branch || null,
    cleanable: false,
    reason: '',
  };
  const skip = (reason) => {
    item.reason = reason;
    return item;
  };

  if (entry.bare) return skip('bare 仓库不是任务工作树');
  if (entry.locked) return skip('worktree 已被 Git locked，跳过（不强制解锁）');
  let stat = null;
  try {
    stat = fs.statSync(abs);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) {
    return skip('目录不存在（可能已手动删除或损坏；不会强制删除，可手动 git worktree prune）');
  }
  if (entry.prunable) return skip('worktree 已损坏（Git 标记 prunable），跳过');

  // 分支必须是 trail/<slug> 且未 detached：避免删错由宿主自建或用户切换过分支的 worktree。
  let branch = entry.branch;
  if (!branch) {
    const cur = git(abs, ['branch', '--show-current'], { allowFailure: true });
    branch = cur.status === 0 ? String(cur.stdout || '').trim() || null : null;
  }
  if (!branch) return skip(`当前处于 detached HEAD（需要分支 trail/${slug}）`);
  if (branch !== `trail/${slug}`) return skip(`当前分支是 ${branch}，不是预期的 trail/${slug}`);
  const branchRef = `refs/heads/trail/${slug}`;
  const rev = git(mainRoot, ['rev-parse', '--verify', '--quiet', branchRef], { allowFailure: true });
  if (rev.status !== 0) return skip(`分支 trail/${slug} 不存在`);
  const branchHead = String(rev.stdout || '').trim();
  item.branch = `trail/${slug}`;
  item.head = branchHead || null;

  // 任务已归档且该 worktree 里没有活跃任务。
  let active = [];
  try {
    active = listActiveTasks(abs);
  } catch {
    return skip('无法读取 worktree 的任务状态（可能已损坏）');
  }
  if (active.length > 0) {
    return skip(`仍有活跃任务：${active.map((t) => t.id).join('、')}`);
  }
  let archived = [];
  try {
    archived = listArchivedTasks(abs);
  } catch {
    archived = [];
  }
  if (archived.length === 0) return skip('对应任务尚未归档（worktree 内没有归档任务记录）');

  // 工作区必须干净（含未跟踪文件；忽略文件不算）。
  const st = git(abs, ['status', '--porcelain', '--untracked-files=normal'], { allowFailure: true });
  if (st.status !== 0) return skip('无法读取 worktree 的 git 状态（可能已损坏）');
  const dirtyLines = String(st.stdout || '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  if (dirtyLines.length > 0) {
    return skip(`worktree 有未提交改动（${dirtyLines.length} 项：${dirtyLines.slice(0, 3).map((l) => l.trim()).join('；')}）`);
  }

  if (!mainBranch) return skip('无法确认主工作树当前分支');
  const merged = git(mainRoot, ['merge-base', '--is-ancestor', branchRef, `refs/heads/${mainBranch}`], { allowFailure: true });
  if (merged.status !== 0) {
    return skip(`分支 trail/${slug} 尚未合入主工作树当前分支 ${mainBranch}（可能合到了别的分支或还没合并）`);
  }
  item.cleanable = true;
  return item;
}

/**
 * 只读扫描可清理的 Trail 自建 worktree。
 * 仅在主工作树可用；非主工作树返回 { ok: false, error }。
 * 返回 { ok, mainRoot, mainBranch, items: [{ slug, path, abs, branch, cleanable, reason }] }
 */
export function scanCleanup(root) {
  const current = path.resolve(root);
  let linkedMain = null;
  try {
    linkedMain = mainWorktreeRoot(current);
  } catch {
    linkedMain = null;
  }
  if (linkedMain && !sameDir(linkedMain, current)) {
    return { ok: false, error: `trail cleanup 只能在主工作树运行；当前位于 linked worktree ${current}，主工作树是 ${linkedMain}。请 cd "${linkedMain}" 后重试。`, items: [] };
  }
  const entries = listWorktrees(current);
  if (!entries || entries.length === 0) {
    return { ok: false, error: '无法读取 git worktree 列表（git worktree list 不可用）；不能安全清理，未改动任何 worktree。', items: [] };
  }
  const mainEntry = entries.find((e) => !e.bare) || entries[0];
  const mainRoot = path.resolve(mainEntry.path);
  if (!sameDir(mainRoot, current)) {
    return { ok: false, error: `trail cleanup 只能在主工作树运行；当前 ${current}，主工作树是 ${mainRoot}。`, items: [] };
  }
  let mainBranch = null;
  try {
    mainBranch = getBranch(mainRoot);
    if (!mainBranch || mainBranch === '(unknown)') mainBranch = null;
  } catch {
    mainBranch = null;
  }
  const items = [];
  for (const entry of entries) {
    if (entry === mainEntry) continue;
    if (!entry.path) continue;
    const slug = trailSlug(mainRoot, entry.path);
    if (!slug) continue; // 宿主自建、位于其他路径的 worktree 永不处理
    items.push(evaluateCandidate(mainRoot, mainBranch, entry, slug));
  }
  items.sort((a, b) => a.slug.localeCompare(b.slug));
  return { ok: true, mainRoot, mainBranch, items };
}

/**
 * 执行或预演清理。
 * - 仅处理主工作树 `.trail/worktrees/<slug>` 下已注册的 Trail worktree；
 * - 满足全部条件才删：先把 worktree 本地保存的归档与 journal 安全合并到主工作树（不覆盖、不重复），
 *   再 `git worktree remove <path>`（不带 --force），成功后再 `git branch -d trail/<slug>`；
 * - 任一步失败就停止该项并报告，不吞错；记录冲突/写入失败时保留 worktree 与分支，不删主工作树已有记录。
 */
export function cleanupTrailWorktrees(root, { dryRun = false, slugs = [] } = {}) {
  const scan = scanCleanup(root);
  if (!scan.ok) return { ok: false, error: scan.error, dryRun, items: [] };
  const requested = [...new Set(slugs.map((s) => String(s)))];
  const selected = requested.length > 0 ? scan.items.filter((i) => requested.includes(i.slug)) : scan.items;
  const notFound = requested
    .filter((slug) => !scan.items.some((i) => i.slug === slug))
    .map((slug) => ({
      slug,
      path: `.trail/worktrees/${slug}`,
      cleanable: false,
      status: 'skipped',
      reason: `未找到已注册的 Trail worktree \`.trail/worktrees/${slug}\``,
    }));
  const results = [];
  for (const item of selected) {
    if (!item.cleanable) {
      results.push({ ...item, status: 'skipped' });
      continue;
    }
    let records;
    try {
      records = planCleanupRecords(scan.mainRoot, item.abs);
    } catch (err) {
      results.push({
        ...item,
        status: 'failed',
        stage: 'records',
        reason: `无法检查或读取归档/journal 记录：${err && err.message ? err.message : err}；未删除 worktree 与分支 trail/${item.slug}`,
      });
      continue;
    }
    if (!records.ok) {
      results.push({
        ...item,
        status: 'failed',
        stage: 'records',
        records,
        reason: `记录冲突，未迁移也未删除 worktree 与分支 trail/${item.slug}：${records.conflicts.join('；')}`,
      });
      continue;
    }
    if (dryRun) {
      results.push({ ...item, status: 'planned', records });
      continue;
    }
    const applied = applyCleanupRecords(scan.mainRoot, records);
    if (!applied.ok) {
      results.push({
        ...item,
        status: 'failed',
        stage: 'records',
        records,
        reason: `迁移归档/journal 记录失败，未删除 worktree 与分支 trail/${item.slug}：${applied.errors.join('；')}${
          applied.rollbackErrors.length ? `；回滚异常：${applied.rollbackErrors.join('；')}` : ''
        }；worktree 与分支保留，主工作树已有记录未覆盖`,
      });
      continue;
    }
    const rm = git(scan.mainRoot, ['worktree', 'remove', item.abs], { allowFailure: true });
    if (rm.status !== 0) {
      results.push({
        ...item,
        status: 'failed',
        stage: 'worktree',
        reason: `git worktree remove 失败：${firstLine(rm.stderr || rm.stdout) || `exit ${rm.status}`}；未删除分支 trail/${item.slug}`,
      });
      continue;
    }
    if (exists(item.abs)) {
      results.push({
        ...item,
        status: 'failed',
        stage: 'worktree',
        reason: `git worktree remove 返回成功但目录仍存在；未删除分支 trail/${item.slug}，请手动检查`,
      });
      continue;
    }
    const bd = git(scan.mainRoot, ['branch', '-d', `trail/${item.slug}`], { allowFailure: true });
    if (bd.status !== 0) {
      results.push({
        ...item,
        status: 'failed',
        stage: 'branch',
        reason: `worktree 已删除，但 git branch -d trail/${item.slug} 失败：${firstLine(bd.stderr || bd.stdout) || `exit ${bd.status}`}；分支保留，请手动检查`,
      });
      continue;
    }
    results.push({
      ...item,
      status: 'removed',
      records,
      migrated: { archivesCopied: applied.archivesCopied, journalEntriesAppended: applied.journalEntriesAppended },
      reason: `${applied.archivesCopied || applied.journalEntriesAppended ? `已保留归档 ${applied.archivesCopied} 个、journal 条目 ${applied.journalEntriesAppended} 条；` : ''}已删除 worktree 目录 ${item.path}、分支 trail/${item.slug} 与 Git worktree 元数据`,
    });
  }
  return { ok: true, mainRoot: scan.mainRoot, mainBranch: scan.mainBranch, dryRun, items: [...results, ...notFound] };
}
