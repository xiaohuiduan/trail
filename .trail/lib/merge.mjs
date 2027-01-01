import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fail, exists, writeTextAtomic, localIso, parseArgs, ok, bad, warn, info } from './util.mjs';
import { git, ensureGitRepo, listWorktrees } from './git.mjs';
import { listActiveTasks, listArchivedTasks } from './store.mjs';
import { normalizeCheck } from './gates.mjs';
import { killProcessTree, checkSpawnOptions } from './process-tree.mjs';

// ---------------------------------------------------------------------------
// 合并引擎：trail merge <slug> [--continue | --abort | --status [--json]]
//                      [--allow-test-changes --user-confirmed "<用户明确确认的原话>"]
//
// 运行态全部放在 Git 公共目录的 trail-merge/ 下（不进入工作树、不提交）：
//   lock.json     独占锁（O_EXCL；活动锁与过期锁都不会被自动抢占）
//   state.json    当前/最近一次尝试（阶段、冻结基线、检查结果）
//   worktree/     隔离的 detached HEAD worktree（候选提交只在这里产生）
//   logs/         检查日志
// 主分支只在全部门禁通过的最后一步以 git merge --ff-only 快进。
// ---------------------------------------------------------------------------

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function short(sha) {
  return sha ? String(sha).slice(0, 7) : '—';
}

function samePath(a, b) {
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}

/** 目录可能已不存在（如候选已被删）时用路径比较，Windows 忽略大小写。 */
function sameLoosePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0] || '';
}

function revParse(root, rev) {
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFailure: true });
  return r.status === 0 ? String(r.stdout || '').trim() || null : null;
}

function refCommit(root, ref) {
  const r = git(root, ['rev-parse', '--verify', '--quiet', ref], { allowFailure: true });
  return r.status === 0 ? String(r.stdout || '').trim() || null : null;
}

function currentBranch(root) {
  const r = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
  return r.status === 0 ? String(r.stdout || '').trim() || null : null;
}

function gitDirOf(root) {
  const r = git(root, ['rev-parse', '--absolute-git-dir'], { allowFailure: true });
  if (r.status !== 0) return null;
  const value = String(r.stdout || '').trim();
  return value ? path.resolve(value) : null;
}

function mergeHeadPath(root) {
  const gitDir = gitDirOf(root);
  return gitDir ? path.join(gitDir, 'MERGE_HEAD') : null;
}

function hasMergeHead(root) {
  const p = mergeHeadPath(root);
  return Boolean(p && exists(p));
}

function safeName(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'check';
}

function readJsonFile(file) {
  if (!exists(file)) return { ok: true, exists: false, value: null };
  try {
    return { ok: true, exists: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    return { ok: false, exists: true, value: null, error: String(err && err.message ? err.message : err) };
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/** 合并运行态路径：Git 公共目录下的 trail-merge/（不提交、不依赖 .gitignore）。 */
export function mergeRuntimePaths(mainRoot) {
  const r = git(mainRoot, ['rev-parse', '--git-common-dir'], { allowFailure: true });
  if (r.status !== 0) return null;
  const raw = String(r.stdout || '').trim();
  if (!raw) return null;
  let common;
  try {
    common = fs.realpathSync(path.resolve(mainRoot, raw));
  } catch {
    common = path.resolve(mainRoot, raw);
  }
  const base = path.join(common, 'trail-merge');
  return {
    base,
    stateFile: path.join(base, 'state.json'),
    lockFile: path.join(base, 'lock.json'),
    candidateDir: path.join(base, 'worktree'),
    logsDir: path.join(base, 'logs'),
  };
}

function stateCorrupt(rt, error) {
  return `合并状态文件损坏（${rt.stateFile}）：${error}。未自动改动主分支或来源分支；请确认没有 trail merge 在运行后检查 ${rt.base} 并手动处理。`;
}

function readState(rt) {
  const r = readJsonFile(rt.stateFile);
  if (!r.ok) fail(stateCorrupt(rt, r.error));
  if (!r.exists) return null;
  return r.value;
}

function saveState(rt, state) {
  state.updatedAt = localIso();
  writeTextAtomic(rt.stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

function readLockInfo(rt) {
  const r = readJsonFile(rt.lockFile);
  if (!r.ok) return { exists: true, valid: false, error: r.error };
  if (!r.exists) return { exists: false, valid: false };
  const v = r.value;
  const valid = Boolean(v && typeof v === 'object' && Number.isInteger(v.pid) && v.pid > 0 && typeof v.attemptId === 'string' && v.attemptId);
  return { exists: true, valid, lock: v, alive: valid ? pidAlive(v.pid) : false };
}

function describeLock(lock) {
  return `PID ${lock.pid}，slug ${lock.slug || '未知'}，开始于 ${lock.startedAt || '未知'}`;
}

/** 原子独占创建合并锁；活动锁与过期锁都拒绝自动抢占。 */
function acquireMergeLock(rt, slug) {
  fs.mkdirSync(rt.base, { recursive: true });
  const attemptId = crypto.randomUUID();
  const lock = { version: 1, slug, pid: process.pid, attemptId, startedAt: localIso() };
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(rt.lockFile, 'wx');
    created = true;
    fs.writeFileSync(fd, `${JSON.stringify(lock, null, 2)}\n`);
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    if (created) {
      try {
        fs.unlinkSync(rt.lockFile);
      } catch {
        /* ignore */
      }
    }
    if (err && err.code === 'EEXIST') {
      const cur = readLockInfo(rt);
      if (cur.valid) {
        if (cur.alive) {
          fail(`合并锁被占用：已有合并进行中（${describeLock(cur.lock)}）；等待它结束，不要同时合并。锁文件：${rt.lockFile}`);
        }
        fail(`合并锁存在但持有进程（PID ${cur.lock.pid}）已退出，上次合并可能异常中断；不会自动抢占。先运行 trail merge --abort 清理过期锁与隔离区，再重新发起。`);
      }
      fail(`合并锁文件存在但内容无法识别（${rt.lockFile}）；未自动覆盖或清理。请确认没有 trail merge 在运行，检查该文件后手动处理。`);
    }
    throw err;
  }
  return { attemptId, lock };
}

function releaseLock(rt, attemptId) {
  const cur = readJsonFile(rt.lockFile);
  if (cur.ok && cur.exists && cur.value && cur.value.attemptId === attemptId) {
    try {
      fs.unlinkSync(rt.lockFile);
    } catch {
      /* ignore */
    }
  }
}

/** 主工作树是否可安全参与合并：干净、无进行中的 Git 操作、位于具名分支。 */
function inspectMainWorktree(mainRoot) {
  const branch = currentBranch(mainRoot);
  if (!branch) {
    return { ok: false, reason: '主工作树处于 detached HEAD；trail merge 需要在主分支上运行，先切回主分支。' };
  }
  const branchRef = refCommit(mainRoot, `refs/heads/${branch}`);
  if (!branchRef) {
    return { ok: false, reason: `当前 HEAD 分支 ${branch} 没有对应的本地分支 refs/heads/${branch}；请切到有本地分支的主分支后再合并。` };
  }
  const gd = gitDirOf(mainRoot);
  if (!gd) return { ok: false, reason: '无法读取主工作树的 .git 目录；不能安全合并。' };
  const ops = [];
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_LOG', 'index.lock']) {
    if (exists(path.join(gd, name))) ops.push(name);
  }
  if (exists(path.join(gd, 'rebase-merge')) || exists(path.join(gd, 'rebase-apply'))) ops.push('rebase');
  const unmerged = git(mainRoot, ['ls-files', '-u'], { allowFailure: true });
  if (unmerged.status === 0 && String(unmerged.stdout || '').trim()) ops.push('未解决的索引冲突');
  const st = git(mainRoot, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '--untracked-files=normal'], { allowFailure: true });
  if (st.status !== 0) return { ok: false, reason: '无法读取主工作树的 Git 状态（可能已损坏）；不创建候选。' };
  const dirty = String(st.stdout || '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  if (dirty.length > 0) {
    return {
      ok: false,
      reason: `主工作树有未提交改动（${dirty.length} 项：${dirty.slice(0, 3).map((l) => l.trim()).join('；')}）；先 commit/stash 或清理未跟踪文件后再试。`,
    };
  }
  if (ops.length > 0) {
    return {
      ok: false,
      reason: `主工作树有进行中的 Git 操作（${ops.join('、')}）；先完成或中止，trail merge 不会替你清理主工作树。`,
    };
  }
  const head = revParse(mainRoot, 'HEAD');
  if (!head) return { ok: false, reason: '无法读取主分支 HEAD；不创建候选。' };
  return { ok: true, branch, head };
}

/** 隔离 worktree 必须干净（含未跟踪文件；忽略项不算）。返回 null 或原因。 */
function candidateDirtyProblem(dir) {
  const st = git(dir, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '--untracked-files=normal'], { allowFailure: true });
  if (st.status !== 0) return '无法读取隔离 worktree 的 Git 状态';
  const dirty = String(st.stdout || '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  if (dirty.length === 0) return null;
  return `${dirty.length} 项（${dirty.slice(0, 3).map((l) => l.trim()).join('；')}${dirty.length > 3 ? '…' : ''}）`;
}

/** 从 Git 提交（或隔离 worktree 的 HEAD）读取 .trail/config.json 的 checks 并校验结构。 */
function readChecksFromRef(root, ref, label) {
  const r = git(root, ['show', `${ref}:.trail/config.json`], { allowFailure: true });
  if (r.status !== 0) {
    return { ok: false, error: `${label} 缺少 .trail/config.json，无法运行配置检查（不能没有检查就合并）。` };
  }
  let raw;
  try {
    raw = JSON.parse(String(r.stdout || ''));
  } catch (err) {
    return { ok: false, error: `${label} 的 .trail/config.json 不是合法 JSON：${err.message}。` };
  }
  if (!raw || !Array.isArray(raw.checks) || raw.checks.length === 0) {
    return { ok: false, error: `${label} 的 .trail/config.json 的 checks 为空；不能在没有检查的情况下合并（先配置检查并提交）。` };
  }
  const checks = [];
  const names = new Set();
  for (let i = 0; i < raw.checks.length; i += 1) {
    let c;
    try {
      c = normalizeCheck(raw.checks[i], i);
    } catch (err) {
      return { ok: false, error: `${label} 的 .trail/config.json checks[${i}] 无效：${err.message}` };
    }
    const cmd = String(c.cmd ?? '').trim();
    if (!cmd) return { ok: false, error: `${label} 的 .trail/config.json checks[${i}]（${c.name}）的 cmd 为空。` };
    if (!Number.isFinite(Number(c.timeoutMs)) || Number(c.timeoutMs) <= 0) {
      return { ok: false, error: `${label} 的 .trail/config.json checks[${i}]（${c.name}）的 timeoutMs 无效。` };
    }
    if (names.has(c.name)) {
      return { ok: false, error: `${label} 的 .trail/config.json 里检查名重复（${c.name}）；请给每项检查唯一名字后再合并。` };
    }
    names.add(c.name);
    checks.push({ name: String(c.name), cmd: String(c.cmd), timeoutMs: Number(c.timeoutMs) });
  }
  return { ok: true, checks, raw };
}

/**
 * 合并后的配置不得删除或放宽已冻结的基线检查：
 * 同名检查必须保留、cmd 相同、timeoutMs 不短于基线。允许新增检查（新增的也会运行）。
 */
function mergedConfigProblem(frozenChecks, mergedChecks) {
  const frozen = Array.isArray(frozenChecks) ? frozenChecks : [];
  const merged = Array.isArray(mergedChecks) ? mergedChecks : [];
  for (const base of frozen) {
    const cur = merged.find((c) => c.name === base.name);
    if (!cur) {
      return `合并后的检查配置删除了基线检查「${base.name}」；不能删除或跳过既有检查。请恢复原配置；确需修改测试或检查配置时先停下取得用户确认并重新批准。`;
    }
    if (String(cur.cmd).trim() !== String(base.cmd).trim()) {
      return `合并后的检查配置修改了基线检查「${base.name}」的命令（基线：${base.cmd}；合并后：${cur.cmd}）；不能放宽既有检查。请恢复原配置；确需修改时先停下取得用户确认并重新批准。`;
    }
    if (Number(cur.timeoutMs) < Number(base.timeoutMs)) {
      return `合并后的检查配置缩短了基线检查「${base.name}」的超时（基线：${base.timeoutMs}ms；合并后：${cur.timeoutMs}ms）；不能放宽既有检查。`;
    }
  }
  return null;
}

/** 把 base 与 extra 合并成一份按名字去重的检查清单（base 优先；extra 只补新增项）。 */
function mergeCheckList(base, extra) {
  const out = Array.isArray(base) ? base.map((c) => ({ ...c })) : [];
  for (const c of Array.isArray(extra) ? extra : []) {
    if (!out.some((x) => x.name === c.name)) out.push({ ...c });
  }
  return out;
}

/**
 * 候选阶段执行清单：冻结基线（或已锁定的基线）与合并后配置按名字合并，同一检查只执行一次。
 * 调用前已由 mergedConfigProblem 保证同名项的 cmd 一致且超时不短于基线；这里对同名项取
 * 更严格的超时（min），新增检查只覆盖合并后配置，记录每项覆盖哪些集合便于核对。
 */
function candidateCheckPlan(lockedChecks, mergedChecks) {
  const locked = Array.isArray(lockedChecks) ? lockedChecks : [];
  const merged = Array.isArray(mergedChecks) ? mergedChecks : [];
  const mergedByName = new Map(merged.map((c) => [c.name, c]));
  const lockedByName = new Map(locked.map((c) => [c.name, c]));
  const plan = [];
  for (const base of locked) {
    const cur = mergedByName.get(base.name);
    if (!cur) {
      plan.push({
        name: base.name,
        cmd: base.cmd,
        timeoutMs: Number(base.timeoutMs),
        covers: ['baseline'],
        baselineTimeoutMs: Number(base.timeoutMs),
        mergedTimeoutMs: null,
      });
      continue;
    }
    const baselineTimeoutMs = Number(base.timeoutMs);
    const mergedTimeoutMs = Number(cur.timeoutMs);
    plan.push({
      name: base.name,
      cmd: base.cmd,
      timeoutMs: Math.min(baselineTimeoutMs, mergedTimeoutMs),
      covers: ['baseline', 'merged'],
      baselineTimeoutMs,
      mergedTimeoutMs,
    });
  }
  for (const cur of merged) {
    if (lockedByName.has(cur.name)) continue;
    plan.push({
      name: cur.name,
      cmd: cur.cmd,
      timeoutMs: Number(cur.timeoutMs),
      covers: ['merged'],
      baselineTimeoutMs: null,
      mergedTimeoutMs: Number(cur.timeoutMs),
    });
  }
  return plan;
}

const TEST_DIR_NAMES = new Set(['tests', 'test', '__tests__', '__snapshots__', 'e2e']);
const TEST_RUNNER_CONFIG_RE = /^(?:jest|vitest|playwright|cypress|ava|mocha|jasmine|karma|web-test-runner|testcafe|nightwatch|codecept|wdio|protractor|tap|uvu|tape)\.config\.[^/]+$/;
const TEST_ENTRY_SCRIPT_RE = /(?:^|[._-])(?:test|tests|spec|specs|lint|typecheck|type-check|check|checks|validate|verify|coverage|ci)(?:[._-]|$)/i;

/**
 * 是否属于需要冻结的“既有测试文件 / 测试入口”：tests/、test/、__tests__/、__snapshots__/、e2e/ 下的文件，
 * *.test.*、*.spec.*、常见语言测试文件、快照、测试运行器配置、测试入口脚本、
 * CI workflow、lockfile、Makefile（测试目标/入口）以及 package.json（scripts 测试/检查入口）。
 * .trail/ 内的 Trail 记录与模板不算项目测试；新增测试文件不受此门禁限制。
 */
export function isProtectedTestPath(rawPath) {
  const p = String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || p.startsWith('.trail/')) return false;
  const parts = p.toLowerCase().split('/').filter(Boolean);
  const base = parts[parts.length - 1] || '';
  const dirs = parts.slice(0, -1);
  // package.json：scripts 里的测试/检查入口以及包管理器字段直接决定 npm test 实际执行什么，整体冻结。
  if (base === 'package.json') return true;
  // lockfile 决定实际安装的测试运行器/依赖版本；不允许通过更换 lockfile 绕过。
  if (
    /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|yarn\.lock\.yml|pnpm-lock\.yaml|pnpm-lock\.yml|bun\.lockb?|bun\.lock\.bun|deno\.lock|poetry\.lock|pipfile\.lock|uv\.lock|pdm\.lock|cargo\.lock|composer\.lock|gemfile\.lock|go\.sum|pubspec\.lock|packages\.lock\.json|paket\.lock)$/.test(base)
  ) {
    return true;
  }
  // CI workflow / 测试入口：任何层级的 .github/workflows、.gitlab-ci、azure-pipelines 等。
  if (parts.includes('.github') && parts.includes('workflows')) return true;
  if (/^(?:\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|jenkinsfile|\.buildkite\.ya?ml|bitbucket-pipelines\.ya?ml|circleci|\.drone\.ya?ml|cloudbuild\.ya?ml)$/.test(base)) {
    return true;
  }
  // 根或子项目 Makefile / 构建入口：测试目标通常在这里定义。只冻结 Makefile 这类测试/构建入口，不冻结普通 .js/.ts 业务源码。
  if (/^(?:gnumakefile|makefile|justfile)$/.test(base)) return true;
  if (/^makefile\.[^/]+$/.test(base)) return true;
  // 测试运行器/静态检查配置放在根或任意子项目层级。
  if (TEST_RUNNER_CONFIG_RE.test(base)) return true;
  if (/^(?:karma\.conf\.[^/]+|wdio\.conf\.[^/]+|\.mocharc\.[^/]+|jasmine\.json|\.jshintrc|\.eslintrc(?:\.[^/]+)?|eslint\.config\.[^/]+|\.stylelintrc(?:\.[^/]+)?|stylelint\.config\.[^/]+|tsconfig\.[^/]+)$/.test(base)) {
    return true;
  }
  // 测试入口脚本：scripts/、tools/、ci/、bin/ 下名字带 test/lint/check/verify/ci 的脚本或算法入口；
  // 以及任意位置 basename 带 test 的脚本（例如 scripts/run-tests.sh、scripts/test-all.mjs）。
  if (dirs.some((d) => ['scripts', 'tools', 'ci', 'hack', 'bin'].includes(d)) && TEST_ENTRY_SCRIPT_RE.test(base)) return true;
  if (/^[^/]*test[^/]*\.(?:sh|bash|zsh|ps1|bat|cmd|mjs|cjs|js|ts)$/.test(base)) return true;
  if (/^(?:conftest\.py|pytest\.ini|tox\.ini|noxfile\.py|setup\.cfg)$/.test(base)) return true;
  if (dirs.some((d) => TEST_DIR_NAMES.has(d))) return true;
  if (/(?:^|[._-])(?:test|spec)\.[^/]+$/.test(base)) return true;
  if (/^test_.+\.py$/.test(base)) return true;
  if (/^.+_(?:test|spec)\.(?:go|rs|py|rb|php|js|mjs|cjs|ts|tsx|jsx|java|kt|cs)$/.test(base)) return true;
  if (/^.+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift|m|mm|cpp|cc|c|h|ts|tsx|js|jsx|mjs|cjs)$/.test(base)) return true;
  if (/\.snap$/.test(base)) return true;
  return false;
}

/** 供门禁报告与 README/help 使用的原因分类（不改变路径判定）。 */
export function protectedTestPathKind(rawPath) {
  const p = String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = p.toLowerCase().split('/').filter(Boolean);
  const base = parts[parts.length - 1] || '';
  const dirs = parts.slice(0, -1);
  if (base === 'package.json') return 'package.json（测试/检查脚本与依赖入口）';
  if (/(?:package-lock|yarn\.lock|pnpm-lock|bun\.lock|poetry\.lock|pipfile\.lock|uv\.lock|cargo\.lock|composer\.lock|gemfile\.lock|go\.sum)/.test(base)) return 'lockfile（测试运行器与依赖版本）';
  if ((parts.includes('.github') && parts.includes('workflows')) || /ci|pipeline|jenkins|circleci|drone|cloudbuild/.test(base)) return 'CI 入口';
  if (/makefile|justfile/.test(base)) return 'Makefile / 任务入口';
  if (TEST_RUNNER_CONFIG_RE.test(base) || /(?:eslint|stylelint|tsconfig|mocharc|jasmine|karma|wdio|pytest|tox|nox|conftest|setup\.cfg)/.test(base)) return '测试/检查运行器配置';
  if (dirs.some((d) => ['scripts', 'tools', 'ci', 'hack', 'bin'].includes(d)) && TEST_ENTRY_SCRIPT_RE.test(base)) return '测试/检查入口脚本';
  return '既有测试文件';
}

/** 从某个提交读取既有测试文件集合与 Git blob 哈希（内容哈希）；不读工作区。 */
function readProtectedTestTree(root, ref, label) {
  const res = git(root, ['ls-tree', '-r', '-z', '--full-tree', ref], { allowFailure: true, maxBuffer: 128 * 1024 * 1024 });
  if (res.status !== 0) {
    return { ok: false, error: `无法读取${label}（${ref}）的文件树：${firstLine(res.stderr || res.stdout) || `exit ${res.status}`}` };
  }
  const files = [];
  for (const rec of String(res.stdout || '').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(' ');
    const type = meta[1];
    const hash = meta[2];
    const filePath = rec.slice(tab + 1);
    if (type !== 'blob' || !hash || !isProtectedTestPath(filePath)) continue;
    files.push({ path: filePath, hash });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, files };
}

function validateTestSnapshot(state) {
  const tf = state && state.testFiles;
  if (!tf || tf.baselineCommit !== state.onto || tf.sourceCommit !== state.sourceHead) {
    return {
      ok: false,
      error: '合并状态缺少或无法核对既有测试文件基线（baseline/source 提交不匹配）；可能由旧版 trail merge 创建或 state.json 被改动，不能验证既有测试文件门禁。',
    };
  }
  for (const [label, list] of [
    ['基线', tf.baseline],
    ['来源分支', tf.source],
  ]) {
    if (!Array.isArray(list)) return { ok: false, error: `合并状态中的${label}测试文件清单不是数组` };
    for (const item of list) {
      if (!item || typeof item.path !== 'string' || !item.path || typeof item.hash !== 'string' || !item.hash) {
        return { ok: false, error: `合并状态中的${label}测试文件清单条目无效` };
      }
    }
  }
  return { ok: true, baseline: tf.baseline, source: tf.source };
}

function testChangeViolations(baselineFiles, sourceFiles, candidateFiles) {
  const base = new Map(baselineFiles.map((f) => [f.path, f.hash]));
  const src = new Map(sourceFiles.map((f) => [f.path, f.hash]));
  const cand = new Map(candidateFiles.map((f) => [f.path, f.hash]));
  const paths = [...new Set([...base.keys(), ...src.keys()])].sort();
  const out = [];
  for (const p of paths) {
    const baselineHash = base.has(p) ? base.get(p) : null;
    const sourceHash = src.has(p) ? src.get(p) : null;
    const candidateHash = cand.has(p) ? cand.get(p) : null;
    const reasons = [];
    if (baselineHash !== null) {
      if (candidateHash === null) reasons.push('基线中的既有测试文件在候选中缺失（删除或改名）');
      else if (candidateHash !== baselineHash) reasons.push('候选内容哈希与基线不同');
    }
    if (sourceHash !== null) {
      if (candidateHash === null) reasons.push('来源分支中的既有测试文件在候选中缺失（删除或改名）');
      else if (candidateHash !== sourceHash) reasons.push('候选内容哈希与来源分支不同');
    }
    if (reasons.length === 0) continue;
    out.push({
      path: p,
      kind: candidateHash === null ? 'deleted' : 'modified',
      category: protectedTestPathKind(p),
      baselineHash,
      sourceHash,
      candidateHash,
      reasons,
    });
  }
  return out;
}

function formatTestViolation(v) {
  return `${v.path}（${v.category ? `${v.category}；` : ''}${v.kind === 'deleted' ? '缺失/删除/改名' : '内容已修改'}：${v.reasons.join('；')}）`;
}

function sameTestViolation(a, b) {
  return Boolean(
    a &&
      b &&
      a.path === b.path &&
      a.kind === b.kind &&
      a.category === b.category &&
      a.baselineHash === b.baselineHash &&
      a.sourceHash === b.sourceHash &&
      a.candidateHash === b.candidateHash &&
      JSON.stringify(a.reasons || []) === JSON.stringify(b.reasons || []),
  );
}

function findTestApproval(state, violations) {
  const approvals = Array.isArray(state.testChangeApprovals) ? state.testChangeApprovals : [];
  for (let i = approvals.length - 1; i >= 0; i -= 1) {
    const a = approvals[i];
    if (!a || !Array.isArray(a.files)) continue;
    if (a.baselineCommit !== state.onto || a.sourceCommit !== state.sourceHead) continue;
    if (typeof a.userNote !== 'string' || !a.userNote.trim()) continue;
    if (violations.every((v) => a.files.some((f) => sameTestViolation(f, v)))) return a;
  }
  return null;
}

function recordTestApproval(state, violations, candidateSha, confirmation) {
  const files = violations.map((v) => ({
    ...v,
    reasons: [...v.reasons],
  }));
  const approvals = Array.isArray(state.testChangeApprovals) ? state.testChangeApprovals : [];
  const last = approvals[approvals.length - 1];
  if (
    last &&
    last.candidateSha === candidateSha &&
    last.userNote === confirmation.note &&
    Array.isArray(last.files) &&
    last.files.length === files.length &&
    files.every((v) => last.files.some((f) => sameTestViolation(f, v)))
  ) {
    return last;
  }
  const entry = {
    at: localIso(),
    candidateSha,
    baselineCommit: state.onto,
    sourceCommit: state.sourceHead,
    userNote: confirmation.note,
    via: '--allow-test-changes --user-confirmed',
    files,
  };
  approvals.push(entry);
  state.testChangeApprovals = approvals;
  return entry;
}

/**
 * 既有测试文件门禁：候选必须保留基线与来源分支里的每个测试文件（按内容哈希，路径本身也受保护）。
 * 新增测试文件不受限制。未确认的变化拒绝；用户确认只对当前路径与哈希生效，后续新增变化需重新确认。
 */
function evaluateTestChangesGate({ root, state, candidateSha, confirmation = null }) {
  const snapshot = validateTestSnapshot(state);
  if (!snapshot.ok) return { ok: false, fatal: true, violations: [], error: snapshot.error };
  const candTree = readProtectedTestTree(root, candidateSha, '候选提交');
  if (!candTree.ok) return { ok: false, fatal: true, violations: [], error: candTree.error };
  const violations = testChangeViolations(snapshot.baseline, snapshot.source, candTree.files);
  if (violations.length === 0) {
    state.testViolations = [];
    return { ok: true, violations: [], approval: null, reused: false };
  }
  if (confirmation) {
    const approval = recordTestApproval(state, violations, candidateSha, confirmation);
    state.testViolations = [];
    return { ok: true, violations, approval, reused: false };
  }
  const existing = findTestApproval(state, violations);
  if (existing) {
    state.testViolations = [];
    return { ok: true, violations, approval: existing, reused: true };
  }
  state.testViolations = violations;
  return { ok: false, fatal: false, violations, error: '' };
}

/**
 * 既有测试改动预检（只读）：不创建隔离 worktree、不运行基线检查，也不写状态文件。
 * 在隔离区用 `git merge-tree` 计算来源合入主分支后的树，按同一内容哈希规则比较既有测试文件；
 * 未确认的改动立即以与后置门禁相同的提示停止，避免白跑一整轮基线。
 * 预检通过不等于放行：真正合并后（或 --continue）的 post-test-gate 仍按候选提交复核。
 */
function preflightTestChanges(mainRoot, state, sourceHead, confirmation = null) {
  const snapshot = validateTestSnapshot(state);
  if (!snapshot.ok) return { ok: false, fatal: true, violations: [], error: snapshot.error };
  const mt = git(mainRoot, ['merge-tree', '--write-tree', '--no-messages', state.onto, sourceHead], { allowFailure: true });
  let treeish = null;
  if (mt.status === 0 || mt.status === 1) {
    // --write-tree 成功（有/无冲突都写出一棵树）时 stdout 第一行是 tree OID。
    const first = String(mt.stdout || '').trim().split(/\r?\n/)[0].trim();
    if (/^[0-9a-f]{40,64}$/.test(first)) treeish = `${first}^{tree}`;
  }
  let candidateFiles = null;
  let note = '';
  if (treeish) {
    const tree = readProtectedTestTree(mainRoot, treeish, '预检合并结果');
    if (tree.ok) candidateFiles = tree.files;
  }
  if (candidateFiles === null) {
    // 旧版 Git 没有 merge-tree --write-tree（或无法读树）：退化为比较来源分支自身树。
    // 若来源没有新增/修改既有测试文件，合并也不会引入此类改动；预检只会更保守，不会误放行。
    const srcTree = readProtectedTestTree(mainRoot, sourceHead, '来源分支');
    if (!srcTree.ok) return { ok: false, fatal: true, violations: [], error: srcTree.error };
    const sourceHasChanges = testChangeViolations(snapshot.baseline, snapshot.baseline, srcTree.files);
    if (sourceHasChanges.length === 0) {
      return { ok: true, violations: [], approval: null, reused: false, preflightOnly: true, note: '来源分支未改动既有测试文件；合并结果仍由候选阶段门禁复核' };
    }
    return { ok: false, fatal: false, violations: sourceHasChanges, error: '', preflightOnly: true, note: '无法计算合并结果树，按来源分支自身改动预检（更保守）' };
  }
  const violations = testChangeViolations(snapshot.baseline, snapshot.source, candidateFiles);
  if (violations.length === 0) return { ok: true, violations: [], approval: null, reused: false, preflightOnly: true, note };
  // 已带 --allow-test-changes --user-confirmed：预检放行，真正的确认留痕与哈希绑定仍在
  // 候选阶段的 post-test-gate 按候选提交记录（确认只对当时列出的路径与哈希生效）。
  if (confirmation) return { ok: true, violations, approval: { userNote: confirmation.note, pending: true }, reused: false, preflightOnly: true, note };
  const existing = findTestApproval(state, violations);
  if (existing) return { ok: true, violations, approval: existing, reused: true, preflightOnly: true, note };
  return { ok: false, fatal: false, violations, error: '', preflightOnly: true, note };
}

/** 只接受在 mainRoot/.trail/worktrees/<slug> 下、分支严格为 trail/<slug> 的已注册 Trail 来源 worktree。 */
function checkSourceWorktree(mainRoot, mainBranch, slug) {
  const branch = `trail/${slug}`;
  const dir = path.join(mainRoot, '.trail', 'worktrees', slug);
  const entries = listWorktrees(mainRoot);
  if (!entries || entries.length === 0) return { ok: false, reason: '无法读取 git worktree 列表；不能安全合并。' };
  const entry = entries.find((e) => e.path && samePath(e.path, dir));
  if (!entry) {
    return {
      ok: false,
      reason: `没有已注册的 Trail worktree .trail/worktrees/${slug}（来源必须是 trail new ... --worktree 建的来源工作树，分支 trail/${slug}）。`,
    };
  }
  if (entry.bare) return { ok: false, reason: '来源是 bare 仓库，不是任务 worktree。' };
  if (entry.locked) return { ok: false, reason: '来源 worktree 已被 Git locked；先确认并在来源处理锁（trail merge 不强制解锁）。' };
  if (entry.prunable) return { ok: false, reason: '来源 worktree 已被 Git 标记 prunable（目录缺失或损坏）；不强制清理。' };
  let stat = null;
  try {
    stat = fs.statSync(dir);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) return { ok: false, reason: `来源 worktree 目录不存在：.trail/worktrees/${slug}` };
  if (branch === mainBranch) return { ok: false, reason: `来源分支 ${branch} 与主分支相同；不能合并。` };
  const cur = currentBranch(dir);
  if (cur !== branch) {
    return { ok: false, reason: `来源 worktree 当前分支是 ${cur || 'detached HEAD'}，不是预期的 ${branch}；先切回 ${branch} 再合并。` };
  }
  const head = refCommit(mainRoot, `refs/heads/${branch}`);
  if (!head) return { ok: false, reason: `分支 ${branch} 不存在；无法合并。` };
  const wtHead = revParse(dir, 'HEAD');
  if (wtHead !== head) return { ok: false, reason: `来源 worktree HEAD（${short(wtHead)}）与分支 ${branch}（${short(head)}）不一致；不合并。` };
  let active = [];
  try {
    active = listActiveTasks(dir);
  } catch {
    return { ok: false, reason: '无法读取来源 worktree 的任务状态（可能已损坏）；不合并。' };
  }
  if (active.length > 0) {
    return { ok: false, reason: `来源 worktree 仍有活跃任务：${active.map((t) => t.id).join('、')}；先在来源 worktree 完成 trail close（收尾归档）后再合并。` };
  }
  let archived = [];
  try {
    archived = listArchivedTasks(dir);
  } catch {
    archived = [];
  }
  if (archived.length === 0) {
    return { ok: false, reason: '来源 worktree 没有已归档任务（任务尚未收尾）；先在来源 worktree 运行 trail close 收尾归档后再合并。' };
  }
  const st = git(dir, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '--untracked-files=normal'], { allowFailure: true });
  if (st.status !== 0) return { ok: false, reason: '无法读取来源 worktree 的 Git 状态（可能已损坏）；不合并。' };
  const dirty = String(st.stdout || '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  if (dirty.length > 0) {
    return {
      ok: false,
      reason: `来源 worktree 有未提交改动（${dirty.length} 项：${dirty.slice(0, 3).map((l) => l.trim()).join('；')}）；先在来源 worktree 提交或清理后再合并。`,
    };
  }
  return { ok: true, branch, dir, head };
}

function listConflicts(candidateDir) {
  const r = git(candidateDir, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U', '-z'], { allowFailure: true });
  if (r.status !== 0) return [];
  return String(r.stdout || '')
    .split('\0')
    .filter(Boolean);
}

/** 只允许删除运行时目录里、已注册为 Git worktree 的候选隔离区；绝不碰主工作树或来源 worktree。 */
function removeCandidateWorktree(mainRoot, rt, state) {
  const candidateDir = path.resolve(rt.candidateDir);
  if (state && state.candidateDir && path.resolve(String(state.candidateDir)) !== candidateDir) {
    return `状态记录的隔离路径（${state.candidateDir}）与运行时隔离路径（${candidateDir}）不一致；拒绝删除`;
  }
  const entries = listWorktrees(mainRoot);
  if (!entries) return '无法读取 git worktree 列表';
  const entry = entries.find((e) => e.path && sameLoosePath(e.path, candidateDir));
  if (!entry) {
    if (exists(candidateDir)) return `隔离目录存在（${candidateDir}）但已不在 Git worktree 列表；请手动检查`;
    return null;
  }
  if (entry.locked) return `隔离 worktree 已被 Git locked（${candidateDir}）；先 git worktree unlock 后重试`;
  const rm = git(mainRoot, ['worktree', 'remove', '--force', candidateDir], { allowFailure: true });
  if (rm.status !== 0) return `git worktree remove 失败：${firstLine(rm.stderr || rm.stdout) || `exit ${rm.status}`}`;
  if (exists(candidateDir)) return `git worktree remove 返回成功但目录仍存在：${candidateDir}`;
  return null;
}

function runCommandCheck(cwd, check, logAbs, stage) {
  return new Promise((resolve) => {
    const started = Date.now();
    let tail = '';
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let fd;
    try {
      fs.mkdirSync(path.dirname(logAbs), { recursive: true });
      fd = fs.openSync(logAbs, 'w');
    } catch (err) {
      resolve({
        name: check.name,
        cmd: check.cmd,
        exitCode: -1,
        signal: null,
        timedOut: false,
        durationMs: 0,
        passed: false,
        tail: `无法写检查日志：${err && err.message ? err.message : err}`,
      });
      return;
    }
    let child;
    try {
      child = spawn(check.cmd, {
        cwd,
        shell: true,
        env: { ...process.env, TRAIL_ROOT: cwd, TRAIL_MERGE_STAGE: stage },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...checkSpawnOptions(),
      });
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      resolve({
        name: check.name,
        cmd: check.cmd,
        exitCode: -1,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - started,
        passed: false,
        tail: String(err && err.message ? err.message : err),
      });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      // 超时必须终止整棵子进程树（Windows taskkill /T，Unix 进程组），只停外层 shell 会留下
      // 继续运行的测试进程，导致“日志已跑完却记超时”的假失败。
      killProcessTree(child);
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 1500);
      if (killTimer.unref) killTimer.unref();
    }, check.timeoutMs);
    const onData = (chunk) => {
      try {
        fs.writeSync(fd, chunk);
      } catch {
        /* ignore */
      }
      tail += chunk.toString('utf8');
      if (tail.length > 6000) tail = tail.slice(-6000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const finish = (code, signal, errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      const exitCode = typeof code === 'number' ? code : -1;
      resolve({
        name: check.name,
        cmd: check.cmd,
        exitCode,
        signal: signal || null,
        timedOut,
        durationMs: Date.now() - started,
        passed: exitCode === 0 && !timedOut && !errMsg,
        tail: errMsg ? `${tail}\n${errMsg}` : tail,
      });
    };
    child.on('error', (err) => finish(-1, null, String(err && err.message ? err.message : err)));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

async function runCheckSet(rt, state, cwd, stage, checks, { covers = null, note = '' } = {}) {
  const startedAt = localIso();
  const t0 = Date.now();
  const results = [];
  console.log(info(`合并检查 [${stage}]：${checks.length} 项${note ? `（${note}）` : ''}`));
  for (let i = 0; i < checks.length; i += 1) {
    const check = checks[i];
    const logAbs = path.join(rt.logsDir, `${Date.now()}-${stage}-${i + 1}-${safeName(check.name)}.log`);
    const coverText = Array.isArray(check.covers) && check.covers.length ? ` · 覆盖 ${check.covers.join('+')}` : '';
    console.log(`→ [${stage}] ${check.name}：${check.cmd} · 超时 ${check.timeoutMs}ms${coverText}（cwd ${cwd}）`);
    const r = await runCommandCheck(cwd, check, logAbs, stage);
    r.log = path.relative(rt.base, logAbs).split(path.sep).join('/');
    if (Array.isArray(check.covers)) r.covers = [...check.covers];
    if (r.tail.length > 2000) r.tail = r.tail.slice(-2000);
    results.push(r);
    console.log(`${r.passed ? ok('通过') : bad('失败')} ${r.name} · exit ${r.exitCode}${r.signal ? ` · signal ${r.signal}` : ''}${r.timedOut ? ' · 超时' : ''} · ${(r.durationMs / 1000).toFixed(1)}s · log ${r.log}`);
    if (!r.passed && r.tail.trim()) {
      console.log(r.tail.trim().split(/\r?\n/).slice(-12).map((l) => `  | ${l}`).join('\n'));
    }
  }
  const passed = results.length === checks.length && results.every((r) => r.passed);
  const run = {
    stage,
    startedAt,
    durationMs: Date.now() - t0,
    passed,
    ...(Array.isArray(covers) ? { covers: [...covers] } : {}),
    ...(note ? { note } : {}),
    checks: checks.map((c) => ({
      name: c.name,
      cmd: c.cmd,
      timeoutMs: c.timeoutMs,
      ...(Array.isArray(c.covers) ? { covers: [...c.covers] } : {}),
    })),
    results,
  };
  if (!Array.isArray(state.runs)) state.runs = [];
  state.runs.push(run);
  return run;
}

function failedChecksText(runs) {
  const out = [];
  for (const run of runs) {
    for (const r of run.results || []) {
      if (!r.passed) out.push(`${run.stage} / ${r.name}（exit ${r.exitCode}${r.timedOut ? '，超时' : ''}）`);
    }
  }
  return out.join('；');
}

/** 从主树解析主工作树（必须在主工作树运行；linked worktree 直接拒绝）。 */
function resolveMain(root) {
  ensureGitRepo(root);
  const entries = listWorktrees(root);
  if (!entries || entries.length === 0) fail('无法读取 git worktree 列表；不能安全合并或中止。');
  const mainEntry = entries.find((e) => !e.bare) || entries[0];
  const mainRoot = path.resolve(mainEntry.path);
  if (!samePath(root, mainRoot)) {
    fail(`trail merge 只能在主工作树运行；当前位于 linked worktree ${path.resolve(root)}，主工作树是 ${mainRoot}。请 cd "${mainRoot}" 后重试。`);
  }
  return mainRoot;
}

function testChangeGuide(slug, violations) {
  const lines = [];
  lines.push(`既有测试文件被修改或删除（${violations.length} 个）：`);
  for (const v of violations) lines.push(`  - ${formatTestViolation(v)}`);
  lines.push('默认拒绝：不能通过删除、改名、跳过或改弱既有测试让门禁通过；新增测试文件允许。');
  lines.push('  处理：恢复这些文件为基线/来源分支的原内容（git checkout <基线提交> -- <文件>），或在隔离区 git restore --source=<基线提交> -- <文件> 后再提交。');
  lines.push(`  如果用户确实确认要修改既有测试，必须由用户明确给出原话，再运行 trail merge ${slug} --continue --allow-test-changes --user-confirmed "<用户确认原话>"；确认会记录到状态与输出，只对当前列出的路径与哈希生效，新增变化需重新确认。`);
  return lines.join('\n');
}

function finalGateProblem(mainRoot, rt, state, candidateHead) {
  const mainNow = inspectMainWorktree(mainRoot);
  if (!mainNow.ok) return { kind: 'state', message: mainNow.reason };
  if (mainNow.branch !== state.mainBranch) return { kind: 'state', message: `主工作树分支已从 ${state.mainBranch} 变为 ${mainNow.branch}` };
  if (mainNow.head !== state.onto) return { kind: 'state', message: `主分支已移动：开始时是 ${short(state.onto)}，现在是 ${short(mainNow.head)}` };
  const srcRef = refCommit(mainRoot, `refs/heads/${state.sourceBranch}`);
  if (!srcRef) return { kind: 'state', message: `来源分支 ${state.sourceBranch} 已不存在` };
  if (srcRef !== state.sourceHead) return { kind: 'state', message: `来源分支已移动：开始时是 ${short(state.sourceHead)}，现在是 ${short(srcRef)}` };
  const entries = listWorktrees(mainRoot);
  if (!entries) return { kind: 'state', message: '无法读取 git worktree 列表' };
  const entry = entries.find((e) => e.path && samePath(e.path, rt.candidateDir));
  if (!entry) return { kind: 'state', message: `隔离 worktree 不存在或未注册：${rt.candidateDir}` };
  if (entry.locked) return { kind: 'state', message: `隔离 worktree 已被 Git locked：${rt.candidateDir}` };
  if (currentBranch(rt.candidateDir)) return { kind: 'state', message: `隔离 worktree 不再处于 detached HEAD（当前分支 ${currentBranch(rt.candidateDir)}）` };
  const head = revParse(rt.candidateDir, 'HEAD');
  if (head !== candidateHead) return { kind: 'state', message: `隔离 worktree HEAD 已变化（检查时 ${short(candidateHead)}，现在 ${short(head)}）` };
  if (hasMergeHead(rt.candidateDir)) return { kind: 'state', message: '隔离 worktree 出现未完成的合并（MERGE_HEAD）' };
  const dirty = candidateDirtyProblem(rt.candidateDir);
  if (dirty) return { kind: 'state', message: `隔离 worktree 有未提交改动：${dirty}` };
  for (const [label, anc] of [
    ['主分支起点', state.onto],
    ['来源分支', state.sourceHead],
  ]) {
    const isAnc = git(rt.candidateDir, ['merge-base', '--is-ancestor', anc, head], { allowFailure: true });
    if (isAnc.status !== 0) return { kind: 'state', message: `候选提交不包含${label}（${short(anc)}）的提交` };
  }
  const cfg = readChecksFromRef(rt.candidateDir, 'HEAD', '候选提交');
  if (!cfg.ok) return { kind: 'config', message: cfg.error };
  const cfgProblem = mergedConfigProblem(state.lockedChecks || state.frozenChecks, cfg.checks);
  if (cfgProblem) return { kind: 'config', message: cfgProblem };
  const testGate = evaluateTestChangesGate({ root: rt.candidateDir, state, candidateSha: candidateHead });
  if (!testGate.ok) {
    if (testGate.fatal) return { kind: 'test-state', message: testGate.error };
    return { kind: 'tests', message: testGate.violations.map(formatTestViolation).join('；'), violations: testGate.violations };
  }
  return null;
}

/** 最后一步：再次校验全部条件，通过才 git merge --ff-only；之后删除隔离 worktree 并保留状态供查看。 */
function finalizeSuccess({ mainRoot, rt, state, candidateHead, slug }) {
  const problem = finalGateProblem(mainRoot, rt, state, candidateHead);
  if (problem) {
    if (problem.kind === 'tests') {
      state.status = 'regression';
      state.phase = 'post-test-gate';
      state.error = `既有测试文件门禁未通过：${problem.message}`;
      saveState(rt, state);
      console.error(bad(`不能快进主分支：${state.error}。主分支 ${state.mainBranch} 未改动，来源分支 ${state.sourceBranch} 未改动。`));
      console.error(`  隔离 worktree 保留在 ${rt.candidateDir}。`);
      for (const line of testChangeGuide(slug, problem.violations).split('\n')) console.error(`  ${line}`);
      return 1;
    }
    fail(`不能快进主分支：${problem.message}。主分支未改动，隔离 worktree 保留在 ${rt.candidateDir}；先用 trail merge ${slug} --status 查看，必要时 --abort 后重新发起。`);
  }
  const ff = git(mainRoot, ['merge', '--ff-only', candidateHead], { allowFailure: true });
  if (ff.status !== 0) {
    state.status = 'regression';
    state.phase = 'final';
    state.error = `git merge --ff-only 失败：${firstLine(ff.stderr || ff.stdout) || `exit ${ff.status}`}`;
    saveState(rt, state);
    fail(`主分支快进失败（未强行覆盖）：${firstLine(ff.stderr || ff.stdout) || `exit ${ff.status}`}。隔离 worktree 保留在 ${rt.candidateDir}；主分支与来源分支未被 Trail 改写。`);
  }
  const newHead = revParse(mainRoot, 'HEAD');
  if (newHead !== candidateHead) {
    state.status = 'regression';
    state.phase = 'final';
    state.error = `git merge --ff-only 返回成功，但主分支 HEAD 是 ${short(newHead)} 而不是 ${short(candidateHead)}`;
    saveState(rt, state);
    fail(`主分支快进后与已验证候选不一致（HEAD ${short(newHead)}，候选 ${short(candidateHead)}）；没有做任何回滚或覆盖，请人工检查主分支。`);
  }
  for (const [label, anc] of [
    ['开始时的主分支提交', state.onto],
    ['来源分支提交', state.sourceHead],
  ]) {
    const okAnc = git(mainRoot, ['merge-base', '--is-ancestor', anc, newHead], { allowFailure: true });
    if (okAnc.status !== 0) {
      state.status = 'merged';
      state.phase = 'done';
      state.mergedSha = newHead;
      state.mergedAt = localIso();
      state.error = `快进后校验失败：主分支 ${short(newHead)} 不包含${label} ${short(anc)}`;
      saveState(rt, state);
      fail(`${state.error}；没有回滚主分支，请人工检查。`);
    }
  }
  state.status = 'merged';
  state.phase = 'done';
  state.candidateSha = candidateHead;
  state.mergedSha = newHead;
  state.mergedAt = localIso();
  state.error = '';
  state.conflictFiles = [];
  const cleanupProblem = removeCandidateWorktree(mainRoot, rt, state);
  if (cleanupProblem) {
    state.leftover = cleanupProblem;
    saveState(rt, state);
    console.log(warn(`主分支 ${state.mainBranch} 已快进到 ${short(newHead)} 并包含来源提交 ${short(state.sourceHead)}，但隔离 worktree 清理失败：${cleanupProblem}。`));
    console.log(`  这不代表全部完成：隔离区残留 ${rt.candidateDir}，请手动检查；来源 worktree 仍需运行 trail cleanup ${slug}。`);
    return 1;
  }
  delete state.leftover;
  saveState(rt, state);
  console.log(ok(`已安全合并 ${state.sourceBranch} → ${state.mainBranch}（快进到 ${short(newHead)}）；来源提交 ${short(state.sourceHead)} 与主分支起点 ${short(state.onto)} 都在主分支历史中。`));
  console.log(`  候选检查（已覆盖冻结基线与合并后配置，同名只执行一次）全部通过；隔离 worktree 已删除，来源 worktree 与分支保留。`);
  console.log(`  下一步：在主工作树运行 node .trail/trail.mjs cleanup ${slug}（先加 --dry-run 查看）清理来源 worktree 与已合入分支。`);
  return 0;
}

/**
 * 合并后在隔离候选上按集合合并执行检查：冻结基线清单与合并后配置按名字去重，同一候选只跑一次；
 * 合并后配置新增的检查也执行，同名项取更严格超时并同时记为覆盖基线。覆盖清单记录到状态，
 * 必须基线集合与合并后配置集合全部有通过结果才快进。
 * 初次合并（post-merge-*）与 --continue 重验（recheck-*）共用；任何失败都停在隔离区，主分支不变。
 */
async function verifyAndFinalize({ mainRoot, rt, state, candidateHead, slug, mode, confirmation = null }) {
  const initial = mode === 'initial';
  const label = initial ? '合并后' : '重验';
  const candidateStage = initial ? 'post-merge' : 'recheck';
  // 每次进入候选检查都先同步当前候选并清掉上一阶段的冲突/错误残留：
  // 之后 --status 显示的候选与原因必须对应当前这次候选，不能是上一轮试合并的旧信息。
  state.candidateSha = candidateHead;
  state.conflictFiles = [];
  state.error = '';
  state.status = 'checking';
  state.phase = 'post';
  saveState(rt, state);
  const cfg = readChecksFromRef(rt.candidateDir, 'HEAD', initial ? '合并结果' : '候选提交');
  if (!cfg.ok) {
    state.status = 'regression';
    state.phase = 'post-config';
    state.error = `${label}配置检查失败：${cfg.error}`;
    saveState(rt, state);
    console.error(bad(state.error));
    console.error(`  主分支 ${state.mainBranch} 未改动；隔离 worktree 保留在 ${rt.candidateDir}。`);
    console.error(`  不能在没有检查的情况下合入。恢复并提交 .trail/config.json 后运行 trail merge ${slug} --continue；放弃运行 trail merge ${slug} --abort。`);
    return 1;
  }
  const lockedBefore = state.lockedChecks || state.frozenChecks;
  const cfgProblem = mergedConfigProblem(lockedBefore, cfg.checks);
  if (cfgProblem) {
    state.status = 'regression';
    state.phase = 'post-config';
    state.error = `${label}配置检查失败：${cfgProblem}`;
    saveState(rt, state);
    console.error(bad(state.error));
    console.error(`  主分支 ${state.mainBranch} 未改动；隔离 worktree 保留在 ${rt.candidateDir}。`);
    console.error(`  不要删除或放宽既有检查；恢复基线检查后运行 trail merge ${slug} --continue；确需修改测试/检查配置时先停下取得用户确认并重新批准。放弃运行 trail merge ${slug} --abort。`);
    return 1;
  }
  state.mergedChecks = cfg.checks;
  state.lockedChecks = mergeCheckList(lockedBefore, cfg.checks);
  state.candidateCovers = {
    baseline: (lockedBefore || []).map((c) => c.name),
    merged: cfg.checks.map((c) => c.name),
  };
  saveState(rt, state);
  const testGate = evaluateTestChangesGate({ root: rt.candidateDir, state, candidateSha: candidateHead, confirmation });
  if (!testGate.ok) {
    if (testGate.fatal) {
      state.status = 'regression';
      state.phase = 'post-test-gate';
      state.error = `${label}测试文件门禁无法验证：${testGate.error}`;
      saveState(rt, state);
      console.error(bad(`不能继续合并：${state.error}。主分支 ${state.mainBranch} 未改动，来源分支 ${state.sourceBranch} 未改动。`));
      console.error(`  隔离 worktree 保留在 ${rt.candidateDir}。确认状态文件未被改动；必要时 --abort 后重新发起。`);
      return 1;
    }
    state.status = 'regression';
    state.phase = 'post-test-gate';
    state.error = `${label}既有测试文件门禁未通过：${testGate.violations.map(formatTestViolation).join('；')}`;
    saveState(rt, state);
    console.error(bad(`不能继续合并：${state.error}。主分支 ${state.mainBranch} 未改动，来源分支 ${state.sourceBranch} 未改动。`));
    console.error(`  隔离 worktree 保留在 ${rt.candidateDir}。`);
    for (const line of testChangeGuide(slug, testGate.violations).split('\n')) console.error(`  ${line}`);
    return 1;
  }
  if (testGate.violations.length > 0 && testGate.approval) {
    state.testApproved = testGate.violations.map((v) => v.path);
    state.testApprovedUserNote = testGate.approval.userNote;
    state.testApprovedAt = testGate.approval.at;
    state.testApprovedCandidate = testGate.approval.candidateSha;
    saveState(rt, state);
    console.log(ok(`已记录用户对既有测试文件修改的确认：${testGate.violations.map((v) => formatTestViolation(v)).join('；')}`));
    console.log(`  用户确认原话：${testGate.approval.userNote}`);
    console.log(`  确认范围：仅上述路径与哈希（候选 ${short(testGate.approval.candidateSha)}）；新增变化必须重新确认。`);
  } else {
    delete state.testApproved;
    delete state.testApprovedUserNote;
    delete state.testApprovedAt;
    delete state.testApprovedCandidate;
    saveState(rt, state);
    if (testGate.reused) {
      console.log(`  既有测试文件修改沿用已有用户确认（${testGate.approval.userNote}）；哈希与路径未变化。`);
    }
  }
  const plan = candidateCheckPlan(lockedBefore, cfg.checks);
  const candidateNote = `同一候选只执行一次：覆盖冻结基线 ${lockedBefore.length} 项与合并后配置 ${cfg.checks.length} 项中的 ${plan.length} 项`;
  console.log(info(`候选检查覆盖：冻结基线 [${(state.candidateCovers.baseline || []).join('、') || '—'}]；合并后配置 [${(state.candidateCovers.merged || []).join('、') || '—'}]；合并后共执行 ${plan.length} 项（同名不重复）`));
  const candidateRun = await runCheckSet(rt, state, rt.candidateDir, candidateStage, plan, {
    covers: ['baseline', 'merged'],
    note: candidateNote,
  });
  state.candidateCovers = {
    baseline: (lockedBefore || []).map((c) => c.name),
    merged: cfg.checks.map((c) => c.name),
    executed: plan.map((c) => ({ name: c.name, cmd: c.cmd, timeoutMs: c.timeoutMs, covers: [...c.covers] })),
    stage: candidateStage,
    runPassed: candidateRun.passed,
  };
  saveState(rt, state);
  const headNow = revParse(rt.candidateDir, 'HEAD');
  if (headNow !== candidateHead) {
    state.status = 'regression';
    state.phase = 'post';
    state.error = `检查期间隔离 worktree HEAD 发生变化（${short(candidateHead)} → ${short(headNow)}）；不能用旧检查结果快进。`;
    saveState(rt, state);
    console.error(bad(state.error));
    console.error(`  主分支 ${state.mainBranch} 未改动；隔离 worktree 保留在 ${rt.candidateDir}。请把修复提交到稳定候选后重跑 trail merge ${slug} --continue。`);
    return 1;
  }
  const dirtyAfter = candidateDirtyProblem(rt.candidateDir);
  if (dirtyAfter) {
    state.status = 'regression';
    state.phase = 'post';
    state.error = `${label}检查命令改动了隔离 worktree（未提交改动：${dirtyAfter}）；检查必须只读，不能用脏候选快进。`;
    saveState(rt, state);
    console.error(bad(state.error));
    console.error(`  主分支 ${state.mainBranch} 未改动；隔离 worktree 保留在 ${rt.candidateDir}。请让检查命令不要在仓库里留下改动（trail merge 不自动提交检查产生的文件）。`);
    return 1;
  }
  // 覆盖完整性：冻结基线的每项与合并后配置的每项都必须在这份去重清单里有结果；
  // 理论上前面的 mergedConfigProblem 已拦住删除/改弱，这里再显式核对，避免漏跑任一集合。
  const executedNames = new Set((candidateRun.results || []).map((r) => r.name));
  const missingBaseline = (lockedBefore || []).map((c) => c.name).filter((n) => !executedNames.has(n));
  const missingMerged = cfg.checks.map((c) => c.name).filter((n) => !executedNames.has(n));
  const coverageProblem =
    missingBaseline.length > 0
      ? `候选检查漏跑冻结基线检查：${missingBaseline.join('、')}`
      : missingMerged.length > 0
        ? `候选检查漏跑合并后配置检查：${missingMerged.join('、')}`
        : '';
  if (coverageProblem || !candidateRun.passed) {
    state.status = 'regression';
    state.phase = 'post';
    state.error = coverageProblem
      ? `${label}检查覆盖不完整：${coverageProblem}`
      : `${label}检查失败：${failedChecksText([candidateRun])}`;
    saveState(rt, state);
    console.error(bad(`${label}检查未通过：${state.error}。主分支 ${state.mainBranch} 未改动，来源分支 ${state.sourceBranch} 未改动。`));
    for (const r of candidateRun.results) {
      if (!r.passed) {
        const logAbs = path.join(rt.base, ...String(r.log || '').split('/'));
        console.error(`  ✗ [${candidateRun.stage}] ${r.name} · exit ${r.exitCode}${r.timedOut ? ' · 超时' : ''} · log ${logAbs}`);
      }
    }
    console.error(`  隔离 worktree：${rt.candidateDir}（候选 ${short(candidateHead)}）`);
    console.error(`  下一步：在隔离 worktree 修复冲突或回归并 git add / git commit（不要删除或放宽既有测试/检查，不要改动已冻结的基线配置），再运行 trail merge ${slug} --continue；放弃运行 trail merge ${slug} --abort。`);
    return 1;
  }
  const postTestGate = evaluateTestChangesGate({ root: rt.candidateDir, state, candidateSha: candidateHead });
  if (!postTestGate.ok) {
    if (postTestGate.fatal) {
      state.status = 'regression';
      state.phase = 'post-test-gate';
      state.error = `${label}测试文件门禁无法验证：${postTestGate.error}`;
      saveState(rt, state);
      console.error(bad(`不能快进主分支：${state.error}。主分支 ${state.mainBranch} 未改动，来源分支 ${state.sourceBranch} 未改动。`));
      return 1;
    }
    state.status = 'regression';
    state.phase = 'post-test-gate';
    state.error = `${label}既有测试文件门禁未通过：${postTestGate.violations.map(formatTestViolation).join('；')}`;
    saveState(rt, state);
    console.error(bad(`不能快进主分支：${state.error}。主分支 ${state.mainBranch} 未改动，来源分支 ${state.sourceBranch} 未改动。`));
    for (const line of testChangeGuide(slug, postTestGate.violations).split('\n')) console.error(`  ${line}`);
    return 1;
  }
  return finalizeSuccess({ mainRoot, rt, state, candidateHead, slug });
}

// ---------------------------------------------------------------------------
// 命令实现
// ---------------------------------------------------------------------------

async function startMerge(root, slug, confirmation = null) {
  const mainRoot = resolveMain(root);
  const rt = mergeRuntimePaths(mainRoot);
  if (!rt) fail('无法确定 Git 公共目录；不能安全合并。');
  const acquired = acquireMergeLock(rt, slug);
  try {
    const existing = readJsonFile(rt.stateFile);
    if (!existing.ok) fail(stateCorrupt(rt, existing.error));
    if (existing.exists) {
      const st = existing.value;
      if (st && st.status === 'merged') {
        if (st.slug === slug) {
          fail(`任务 ${st.slug} 已合并（${short(st.mergedSha || st.candidateSha)}）；不需要重复合并。接下来运行 trail cleanup ${st.slug} 清理来源 worktree 与已合入分支。`);
        }
        // 上一次已成功完成：把完成记录归档到 history/，允许开始新的合并尝试。
        try {
          const historyDir = path.join(rt.base, 'history');
          fs.mkdirSync(historyDir, { recursive: true });
          const label = `${String(st.mergedAt || st.updatedAt || localIso()).replace(/[^0-9A-Za-z]+/g, '-')}-${st.slug}-${String(st.attemptId || 'done').slice(0, 8)}.json`;
          fs.renameSync(rt.stateFile, path.join(historyDir, label));
        } catch (err) {
          fail(`无法归档上一次已完成的合并记录（${rt.stateFile}）：${err && err.message ? err.message : err}；未改动主分支。`);
        }
      } else {
        fail(`已有未完成的合并尝试 ${st && st.slug ? st.slug : ''}（状态 ${st && st.status ? st.status : '未知'}）；不创建第二个候选。继续用 trail merge ${st && st.slug ? st.slug : '<slug>'} --continue，或放弃用 trail merge ${st && st.slug ? st.slug : '<slug>'} --abort。`);
      }
    }
    if (exists(rt.candidateDir)) {
      fail(`运行时目录已有残留隔离区 ${rt.candidateDir} 但状态为空；先运行 trail merge ${slug} --abort 清理残留，再重新发起。`);
    }
    const mainNow = inspectMainWorktree(mainRoot);
    if (!mainNow.ok) fail(`不能开始合并：${mainNow.reason}`);
    if (mainNow.branch === `trail/${slug}`) fail(`主工作树当前在来源分支 ${mainNow.branch} 上；请先切回主分支再运行 trail merge。`);
    const source = checkSourceWorktree(mainRoot, mainNow.branch, slug);
    if (!source.ok) fail(`不能开始合并：${source.reason}`);
    const ident = git(mainRoot, ['var', 'GIT_COMMITTER_IDENT'], { allowFailure: true });
    if (ident.status !== 0) fail('不能开始合并：Git 还不能创建合并提交（未配置 user.name / user.email 或身份不可用）；先在主工作树配置 Git 用户身份。');
    const already = git(mainRoot, ['merge-base', '--is-ancestor', source.head, mainNow.head], { allowFailure: true });
    if (already.status === 0) {
      fail(`来源分支 ${source.branch} 已经是主分支 ${mainNow.branch} 的祖先（已经合入）；无需重复合并，运行 trail cleanup ${slug} 清理已合入的 worktree 与分支。`);
    }
    if (already.status !== 1) fail('无法判断来源分支是否已合入主分支（git merge-base 失败）；不创建候选，主分支未改动。');
    const baseCfg = readChecksFromRef(mainRoot, mainNow.head, '主分支当前提交');
    if (!baseCfg.ok) fail(`不能开始合并：${baseCfg.error}`);
    const baselineTests = readProtectedTestTree(mainRoot, mainNow.head, '主分支当前提交');
    if (!baselineTests.ok) fail(`不能开始合并：${baselineTests.error}`);
    const sourceTests = readProtectedTestTree(mainRoot, source.head, '来源分支');
    if (!sourceTests.ok) fail(`不能开始合并：${sourceTests.error}`);
    // 测试改动预检必须发生在基线检查与创建隔离区之前：未确认时立刻用同一套提示停下，
    // 不先白跑一整轮主分支基线；已确认（或本次没有改动既有测试）再照常进入基线。
    // 已有记录里的用户确认（若存在且且绑定同一基线/来源提交）必须可复用：
    // findTestApproval 会核对 baselineCommit/sourceCommit 与文件哈希，不满足时不会误放行。
    const existingApprovals =
      existing.exists && existing.value && Array.isArray(existing.value.testChangeApprovals)
        ? existing.value.testChangeApprovals
        : [];
    const preflightState = {
      onto: mainNow.head,
      sourceHead: source.head,
      testFiles: {
        baselineCommit: mainNow.head,
        sourceCommit: source.head,
        baseline: baselineTests.files,
        source: sourceTests.files,
      },
      testChangeApprovals: existingApprovals,
    };
    const preflight = preflightTestChanges(mainRoot, preflightState, source.head, confirmation);
    if (!preflight.ok) {
      if (preflight.fatal) fail(`不能开始合并：既有测试文件门禁预检无法验证：${preflight.error}`);
      console.error(bad(`不能开始合并：既有测试文件改动需要用户确认（${preflight.violations.length} 个）；尚未运行基线检查，未创建隔离 worktree，主分支 ${mainNow.branch} 与来源分支 ${source.branch} 均未改动。`));
      for (const line of testChangeGuide(slug, preflight.violations).split('\n')) console.error(`  ${line}`);
      console.error('  确认后带着同一套参数重新运行 trail merge <slug> --allow-test-changes --user-confirmed "<用户确认原话>"；确认会按当前文件哈希绑定，并在合并后门禁再次复核。');
      return 1;
    }
    if (preflight.violations.length > 0 && preflight.approval && preflight.approval.pending) {
      console.log(`  测试改动预检：已带用户确认（${preflight.approval.userNote}），继续进入基线检查；确认留痕与哈希绑定在候选测试门禁按候选提交记录。`);
    } else if (preflight.violations.length > 0 && preflight.approval) {
      console.log(`  测试改动预检：沿用已有用户确认（${preflight.approval.userNote}）；哈希与路径未变化，继续进入基线检查。`);
    } else if (preflight.note) {
      console.log(`  测试改动预检：${preflight.note}。`);
    }
    fs.mkdirSync(rt.base, { recursive: true });
    const add = git(mainRoot, ['worktree', 'add', '--detach', rt.candidateDir, mainNow.head], { allowFailure: true });
    if (add.status !== 0) fail(`无法创建隔离 worktree（git worktree add 失败）：${firstLine(add.stderr || add.stdout)}；主分支与来源分支未改动。`);
    const candHead = revParse(rt.candidateDir, 'HEAD');
    if (candHead !== mainNow.head) {
      const cleanupProblem = removeCandidateWorktree(mainRoot, rt, { candidateDir: rt.candidateDir });
      fail(`隔离 worktree 创建后 HEAD 与主分支起点不一致${cleanupProblem ? `（且清理失败：${cleanupProblem}）` : '，已清理隔离 worktree'}；未改动主分支。`);
    }
    const state = {
      version: 1,
      attemptId: acquired.attemptId,
      slug,
      mainRoot,
      mainBranch: mainNow.branch,
      onto: mainNow.head,
      sourceBranch: source.branch,
      sourceWorktree: source.dir,
      sourceHead: source.head,
      candidateDir: rt.candidateDir,
      candidateSha: null,
      frozenChecks: baseCfg.checks,
      mergedChecks: null,
      testFiles: {
        baselineCommit: mainNow.head,
        sourceCommit: source.head,
        baseline: baselineTests.files,
        source: sourceTests.files,
      },
      testViolations: [],
      testChangeApprovals: [],
      conflictFiles: [],
      status: 'running',
      phase: 'baseline',
      error: '',
      startedAt: localIso(),
      updatedAt: localIso(),
      runs: [],
    };
    try {
      saveState(rt, state);
    } catch (err) {
      try {
        removeCandidateWorktree(mainRoot, rt, { candidateDir: rt.candidateDir });
      } catch {
        /* ignore */
      }
      throw err;
    }
    console.log(info(`开始安全合并 ${source.branch} → ${mainNow.branch}（主分支起点 ${short(mainNow.head)}，来源 ${short(source.head)}；隔离区 ${rt.candidateDir}）`));
    const baseline = await runCheckSet(rt, state, rt.candidateDir, 'baseline', state.frozenChecks);
    const dirtyAfterBaseline = candidateDirtyProblem(rt.candidateDir);
    if (!baseline.passed || dirtyAfterBaseline) {
      state.status = 'baseline-failed';
      state.phase = 'baseline';
      state.error = dirtyAfterBaseline
        ? `基线检查改动了隔离 worktree（未提交改动：${dirtyAfterBaseline}）；基线检查必须只读。`
        : `基线检查失败：${failedChecksText([baseline])}`;
      saveState(rt, state);
      console.error(bad(`基线检查未通过：主分支当前提交 ${short(state.onto)} 在未混入来源分支时就不通过。主分支 ${state.mainBranch} 未改动，来源分支 ${state.sourceBranch} 未改动。`));
      if (dirtyAfterBaseline) console.error(`  ✗ ${state.error}`);
      for (const r of baseline.results) {
        if (!r.passed) {
          const logAbs = path.join(rt.base, ...String(r.log || '').split('/'));
          console.error(`  ✗ [baseline] ${r.name} · exit ${r.exitCode}${r.timedOut ? ' · 超时' : ''} · log ${logAbs}`);
        }
      }
      console.error(`  隔离 worktree 保留：${rt.candidateDir}`);
      console.error(`  基线失败不能靠 --continue 合入；运行 trail merge ${slug} --abort 放弃本次尝试，在主分支修复基线问题并提交后重新发起。`);
      return 1;
    }
    state.phase = 'merge';
    saveState(rt, state);
    const mergeRes = git(rt.candidateDir, ['merge', '--no-ff', '--no-edit', state.sourceBranch], { allowFailure: true });
    if (mergeRes.status !== 0) {
      if (hasMergeHead(rt.candidateDir)) {
        const conflicts = listConflicts(rt.candidateDir);
        state.status = 'conflict';
        state.phase = 'merge';
        state.conflictFiles = conflicts;
        state.error = `试合并出现文本冲突：${conflicts.join('、') || '（Git 未列出冲突路径）'}`;
        saveState(rt, state);
        console.error(bad(`合并停在隔离 worktree 的冲突：${state.error}。主分支 ${state.mainBranch} 与来源分支 ${state.sourceBranch} 均未改动。`));
        console.error(`  隔离 worktree：${rt.candidateDir}`);
        for (const f of conflicts) console.error(`  - ${f}`);
        console.error(`  下一步：进入隔离 worktree 解决冲突，git add <文件> && git commit --no-edit，然后运行 trail merge ${slug} --continue；放弃运行 trail merge ${slug} --abort。不会自动选择 ours/theirs 或自动提交。`);
      } else {
        state.status = 'merge-failed';
        state.phase = 'merge';
        state.error = `git merge 失败：${firstLine(mergeRes.stderr || mergeRes.stdout) || `exit ${mergeRes.status}`}`;
        saveState(rt, state);
        console.error(bad(`试合并失败（不是文本冲突）：${state.error}。主分支与来源分支均未改动；隔离 worktree 保留在 ${rt.candidateDir}。`));
        console.error(`  运行 trail merge ${slug} --abort 放弃本次尝试，排查后重新发起。`);
      }
      return 1;
    }
    const candidateSha = revParse(rt.candidateDir, 'HEAD');
    if (!candidateSha || candidateSha === state.onto || hasMergeHead(rt.candidateDir)) {
      state.status = 'merge-failed';
      state.phase = 'merge';
      state.error = 'git merge 返回成功但没有生成可用的合并提交（或仍残留 MERGE_HEAD）；不继续。';
      saveState(rt, state);
      console.error(bad(`${state.error} 主分支与来源分支均未改动；隔离 worktree 保留在 ${rt.candidateDir}。运行 trail merge ${slug} --abort 放弃后重试。`));
      return 1;
    }
    state.candidateSha = candidateSha;
    return await verifyAndFinalize({ mainRoot, rt, state, candidateHead: candidateSha, slug, mode: 'initial', confirmation });
  } finally {
    releaseLock(rt, acquired.attemptId);
  }
}

async function continueMerge(root, slugArg, confirmation = null) {
  const mainRoot = resolveMain(root);
  const rt = mergeRuntimePaths(mainRoot);
  if (!rt) fail('无法确定 Git 公共目录；不能继续合并。');
  const acquired = acquireMergeLock(rt, slugArg || 'continue');
  try {
    const state = readState(rt);
    if (!state) fail(`没有进行中的合并尝试（${rt.stateFile} 不存在）；先运行 trail merge <slug>。`);
    if (!state || typeof state !== 'object' || typeof state.slug !== 'string' || !state.slug || !state.candidateDir) {
      fail(stateCorrupt(rt, '缺少 slug / candidateDir 等必要字段'));
    }
    if (slugArg && state.slug !== slugArg) fail(`进行中的合并是 ${state.slug}，不是 ${slugArg}；请对正确的 slug 运行 --continue。`);
    const slug = state.slug;
    if (state.status === 'merged') {
      fail(`任务 ${slug} 已经合并成功（${short(state.mergedSha || state.candidateSha)}）；不需要 --continue。接下来运行 trail cleanup ${slug}。`);
    }
    if (!['conflict', 'regression'].includes(state.status)) {
      const hint =
        state.status === 'baseline-failed'
          ? '基线检查失败说明合并前主分支就不通过，不能靠 --continue 掩盖。运行 --abort 后在主分支修复基线并重新发起 trail merge。'
          : state.status === 'merge-failed'
            ? '试合并本身失败；此状态不能 --continue。运行 --abort 后重新发起 trail merge。'
            : '上次合并进程可能异常中断或仍在检查；确认该进程已结束后运行 --abort 放弃，再重新发起 trail merge。';
      fail(`当前合并状态是 ${state.status || '未知'}，不能 --continue：${hint}`);
    }
    const mainNow = inspectMainWorktree(mainRoot);
    if (!mainNow.ok) fail(`不能继续合并：${mainNow.reason}`);
    if (mainNow.branch !== state.mainBranch) {
      fail(`主工作树分支已从 ${state.mainBranch} 变为 ${mainNow.branch}；候选基于旧主分支，不能快进。先运行 trail merge ${slug} --abort，再切回主分支重新发起。`);
    }
    if (mainNow.head !== state.onto) {
      fail(`主分支已移动：开始时是 ${short(state.onto)}，现在是 ${short(mainNow.head)}；候选基于旧主分支，不能继续快进（不会重置或覆盖主分支）。先运行 trail merge ${slug} --abort，再重新发起 trail merge。`);
    }
    const srcRef = refCommit(mainRoot, `refs/heads/${state.sourceBranch}`);
    if (!srcRef) fail(`来源分支 ${state.sourceBranch} 已不存在；不能继续。运行 trail merge ${slug} --abort 放弃本次尝试。`);
    if (srcRef !== state.sourceHead) {
      fail(`来源分支已移动：开始时是 ${short(state.sourceHead)}，现在是 ${short(srcRef)}；候选只包含旧来源提交，不能继续快进。先运行 trail merge ${slug} --abort，再重新发起 trail merge。`);
    }
    if (!sameLoosePath(state.candidateDir, rt.candidateDir)) {
      fail(`合并状态中的隔离区路径（${state.candidateDir}）与当前运行时目录（${rt.candidateDir}）不一致；未改动或快进主分支。请人工检查 ${rt.base}。`);
    }
    const entries = listWorktrees(mainRoot);
    if (!entries) fail('无法读取 git worktree 列表；不能继续合并。');
    const entry = entries.find((e) => e.path && sameLoosePath(e.path, rt.candidateDir));
    if (!entry) fail(`隔离 worktree 不存在或未注册：${rt.candidateDir}；无法继续。运行 trail merge ${slug} --abort 清理状态后重新发起。`);
    if (entry.locked) fail(`隔离 worktree 已被 Git locked：${rt.candidateDir}；先 git worktree unlock 后重试。`);
    if (!exists(rt.candidateDir)) fail(`隔离 worktree 目录不存在：${rt.candidateDir}；无法继续；运行 --abort 清理后重新发起。`);
    const candBranch = currentBranch(rt.candidateDir);
    if (candBranch) fail(`隔离 worktree 当前检出分支 ${candBranch}；修复提交必须留在隔离 worktree 的 detached HEAD 上。请切回原候选提交（git switch --detach <原提交>）后重试，或 --abort 后重新发起。`);
    const head = revParse(rt.candidateDir, 'HEAD');
    if (!head) fail('无法读取隔离 worktree 的 HEAD；不能继续合并。');
    if (hasMergeHead(rt.candidateDir)) {
      fail(`隔离 worktree 还有未完成的合并（MERGE_HEAD）：冲突尚未解决并提交。请在隔离区解决冲突、git add、git commit --no-edit 后重试 trail merge ${slug} --continue。`);
    }
    const dirty = candidateDirtyProblem(rt.candidateDir);
    if (dirty) fail(`隔离 worktree 还有未提交改动：${dirty}；先在隔离 worktree git add 并 git commit，再运行 trail merge ${slug} --continue。`);
    if (head === state.onto) {
      fail(`隔离 worktree 的候选仍是主分支起点（没有修复/合并提交）；先在隔离 worktree 完成合并或修复并提交，再运行 --continue。`);
    }
    for (const [label, anc] of [
      ['主分支起点', state.onto],
      ['来源分支', state.sourceHead],
    ]) {
      const isAnc = git(rt.candidateDir, ['merge-base', '--is-ancestor', anc, head], { allowFailure: true });
      if (isAnc.status !== 0) {
        fail(`候选提交 ${short(head)} 不包含${label}（${short(anc)}）的提交；候选不完整，不能快进。运行 trail merge ${slug} --abort 后重新发起。`);
      }
    }
    const cfgCheck = readChecksFromRef(rt.candidateDir, 'HEAD', '候选提交');
    if (!cfgCheck.ok) fail(`不能继续合并：${cfgCheck.error} 恢复并提交 .trail/config.json 后再试；或 --abort 放弃。`);
    const cfgProblem = mergedConfigProblem(state.lockedChecks || state.frozenChecks, cfgCheck.checks);
    if (cfgProblem) fail(`不能继续合并：${cfgProblem} 恢复基线检查后再试；确需修改检查配置时请先停下取得用户确认并重新批准。`);
    return await verifyAndFinalize({ mainRoot, rt, state, candidateHead: head, slug, mode: 'continue', confirmation });
  } finally {
    releaseLock(rt, acquired.attemptId);
  }
}

/**
 * 过期锁只由 --abort 显式回收：用原子 rename 拿走锁文件并核对内容与之前读到的
 * attemptId 一致；若内容已被并发者替换，则还原并拒绝，避免删掉别人刚拿到的活锁。
 */
function reclaimStaleLock(rt, expected) {
  const batch = `${rt.lockFile}.stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.renameSync(rt.lockFile, batch);
  } catch (err) {
    if (err && err.code === 'ENOENT') fail('合并锁状态已变化（锁已被清理或替换）；未中止任何合并，请重试。');
    throw err;
  }
  let moved = null;
  try {
    moved = JSON.parse(fs.readFileSync(batch, 'utf8'));
  } catch {
    moved = null;
  }
  if (!moved || moved.attemptId !== expected.attemptId || moved.pid !== expected.pid) {
    // 拿到的不是我们看到的过期锁（并发者已换上新的锁）：原样放回，不删除。
    try {
      fs.renameSync(batch, rt.lockFile);
    } catch {
      /* 放回失败时保留 batch 文件，交人工检查 */
    }
    fail(`合并锁在检查后被并发更新（${rt.lockFile} 或 ${batch}）；未中止任何合并，请确认后在合适时机重试。`);
  }
  try {
    fs.unlinkSync(batch);
  } catch {
    /* 回收失败不影响后续独占拿锁；残留 .stale-* 文件不是锁 */
  }
}

function abortMerge(root, slugArg) {
  const mainRoot = resolveMain(root);
  const rt = mergeRuntimePaths(mainRoot);
  if (!rt) fail('无法确定 Git 公共目录；不能中止合并。');
  const lockInfo = readLockInfo(rt);
  if (lockInfo.exists) {
    if (!lockInfo.valid) {
      fail(`合并锁文件损坏（${rt.lockFile}）：无法确认持有者；未自动删除或清理。请确认没有 trail merge 进程在运行后手动检查该文件。`);
    }
    if (lockInfo.alive) {
      fail(`合并锁仍被占用：${describeLock(lockInfo.lock)} 可能仍在运行，不能中止。等待它结束或确认该进程已退出后再试。`);
    }
    reclaimStaleLock(rt, lockInfo.lock);
  }
  const acquired = acquireMergeLock(rt, slugArg || 'abort');
  try {
    const state = readState(rt);
    if (state) {
      if (typeof state !== 'object' || typeof state.slug !== 'string' || !state.candidateDir) {
        fail(stateCorrupt(rt, '缺少 slug / candidateDir 等必要字段'));
      }
      if (slugArg && state.slug !== slugArg) fail(`进行中的合并是 ${state.slug}，不是 ${slugArg}；不中止其他任务。`);
      if (state.status === 'merged') {
        fail(`任务 ${state.slug} 已合并成功（${short(state.mergedSha || state.candidateSha)}）；--abort 不能撤销已合入主分支的提交。需要清理来源 worktree 请运行 trail cleanup ${state.slug}。`);
      }
      const problem = removeCandidateWorktree(mainRoot, rt, state);
      if (problem) {
        fail(`无法清理隔离 worktree ${rt.candidateDir}：${problem}；状态保留，主分支 ${state.mainBranch} 与来源分支 ${state.sourceBranch} 未改动。`);
      }
      try {
        fs.unlinkSync(rt.stateFile);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      console.log(ok(`已中止合并 ${state.slug}：隔离 worktree 与状态已清理；主分支 ${state.mainBranch}、来源分支 ${state.sourceBranch} 和来源 worktree 未改动。`));
      return 0;
    }
    const problem = removeCandidateWorktree(mainRoot, rt, { candidateDir: rt.candidateDir });
    if (problem) fail(`发现残留隔离区但无法清理：${problem}；未自动改动主分支或来源分支。`);
    console.log(ok('没有进行中的合并尝试；已清理过期锁或残留隔离区（主分支与来源分支未改动）。'));
    return 0;
  } finally {
    releaseLock(rt, acquired.attemptId);
  }
}

function showMergeStatus(root, slugArg, asJson) {
  const mainRoot = resolveMain(root);
  const rt = mergeRuntimePaths(mainRoot);
  if (!rt) fail('无法确定 Git 公共目录；不能读取合并状态。');
  const r = readJsonFile(rt.stateFile);
  if (!r.ok) fail(stateCorrupt(rt, r.error));
  if (!r.exists) {
    if (asJson) console.log(`${JSON.stringify({ ok: true, active: false, status: null, state: null }, null, 2)}\n`);
    else console.log('没有进行中的合并尝试（没有 state.json）。');
    return 0;
  }
  const state = r.value;
  if (!state || typeof state !== 'object') fail(stateCorrupt(rt, '状态内容不是对象'));
  if (slugArg && state.slug !== slugArg) {
    // 最近记录已完成（merged）且属于别的 slug：这是一次对别的任务的只读查询，不是阻塞。
    // 不报错、不改 state、不 abort，明确告知该 slug 没有进行中尝试；最近记录仍如实展示。
    if (state.status === 'merged') {
      if (asJson) {
        console.log(
          `${JSON.stringify(
            {
              ok: true,
              active: false,
              status: null,
              state: null,
              query: { slug: slugArg, active: false, reason: `slug ${slugArg} 没有进行中的合并尝试；最近一条已完成记录属于 ${state.slug}` },
              latest: { slug: state.slug || null, status: state.status, mergedSha: state.mergedSha || null, mergedAt: state.mergedAt || null, sourceHead: state.sourceHead || null },
            },
            null,
            2,
          )}\n`,
        );
      } else {
        console.log(`slug ${slugArg} 没有进行中的合并尝试（没有属于它的活动状态）。`);
        console.log(`  最近一条合并记录属于 ${state.slug || '未知'}，已完成（merged${state.mergedSha ? ` · ${short(state.mergedSha)}` : ''}）；它不影响本查询。`);
        console.log('  下一步：如要合并该任务，直接运行 trail merge <slug>；如要清理，运行 trail cleanup <slug>。');
      }
      return 0;
    }
    fail(`最近的合并记录是 ${state.slug || '未知'}（状态 ${state.status || '未知'}），不是 ${slugArg}；该记录尚未完成，正在占用合并尝试。继续或放弃请对它运行 trail merge ${state.slug || '<slug>'} --continue / --abort。`);
  }
  if (asJson) {
    const active = ['running', 'checking', 'conflict', 'regression'].includes(state.status);
    let testState = null;
    if (!Array.isArray(state.testFiles?.baseline) || !Array.isArray(state.testFiles?.source)) {
      testState = { ok: false, error: '状态缺少既有测试文件基线快照；无法验证测试文件门禁。' };
    } else if (state.testFiles.baselineCommit !== state.onto || state.testFiles.sourceCommit !== state.sourceHead) {
      testState = { ok: false, error: '状态中的测试文件基线提交与主分支/来源分支起点不一致。' };
    } else {
      const rtCheck = mergeRuntimePaths(mainRoot);
      const headNow = rtCheck && exists(rtCheck.candidateDir) ? revParse(rtCheck.candidateDir, 'HEAD') : null;
      const baselineList = state.testFiles.baseline.map((f) => ({ path: f.path, hash: f.hash }));
      const sourceList = state.testFiles.source.map((f) => ({ path: f.path, hash: f.hash }));
      let candidateList = null;
      let violations = null;
      let error = null;
      if (!headNow) {
        error = '隔离 worktree 不存在或无法读取 HEAD；无法计算当前测试文件差异。';
      } else {
        const candidate = readProtectedTestTree(mainRoot, headNow, '候选提交');
        if (!candidate.ok) error = candidate.error;
        else {
          candidateList = candidate.files;
          violations = testChangeViolations(baselineList, sourceList, candidateList);
          if (violations.length > 0 && !findTestApproval(state, violations)) {
            error = `候选修改了既有测试文件：${violations.map(formatTestViolation).join('；')}`;
          }
        }
      }
      testState = {
        ok: !error,
        error,
        baselineCommit: state.testFiles.baselineCommit,
        sourceCommit: state.testFiles.sourceCommit,
        baselineCount: baselineList.length,
        sourceCount: sourceList.length,
        candidateCount: candidateList ? candidateList.length : null,
        baseline: baselineList,
        source: sourceList,
        candidate: candidateList,
        changed: violations || [],
        approvals: Array.isArray(state.testChangeApprovals) ? state.testChangeApprovals : [],
      };
    }
    console.log(`${JSON.stringify({ ok: true, active, baseDir: rt.base, lockExists: exists(rt.lockFile), state, testState }, null, 2)}\n`);
    return 0;
  }
  console.log(info(`合并记录：${state.slug} · 状态 ${state.status} · 阶段 ${state.phase}`));
  console.log(`  主分支：${state.mainBranch}（开始时 ${short(state.onto)}）`);
  console.log(`  来源分支：${state.sourceBranch}（${short(state.sourceHead)}）`);
  console.log(`  候选：${state.candidateSha ? short(state.candidateSha) : '（尚未生成）'}${state.mergedSha ? ` · 已合入 ${short(state.mergedSha)}` : ''}`);
  console.log(`  隔离 worktree：${state.candidateDir}${exists(state.candidateDir) ? '' : '（已清理）'}`);
  console.log(`  冻结基线检查：${(state.frozenChecks || []).map((c) => `${c.name} → ${c.cmd}`).join('；')}`);
  if (state.candidateCovers && Array.isArray(state.candidateCovers.executed)) {
    const cov = state.candidateCovers;
    console.log(`  候选检查覆盖：冻结基线 [${(cov.baseline || []).join('、') || '—'}] · 合并后配置 [${(cov.merged || []).join('、') || '—'}] · 阶段 ${cov.stage || '—'} · ${cov.runPassed ? '通过' : '未通过'}`);
    for (const c of cov.executed) {
      console.log(`    - ${c.name} → ${c.cmd} · 超时 ${c.timeoutMs}ms · 覆盖 ${(c.covers || []).join('+')}`);
    }
  }
  if (Array.isArray(state.testFiles?.baseline) && Array.isArray(state.testFiles?.source)) {
    console.log(`  既有测试文件基线：主分支 ${state.testFiles.baseline.length} 个 · 来源分支 ${state.testFiles.source.length} 个（按内容哈希冻结）`);
  } else {
    console.log(warn('  既有测试文件基线缺失：无法验证测试文件门禁（状态可能由旧版创建或被改动）。'));
  }
  if (Array.isArray(state.testViolations) && state.testViolations.length > 0) {
    console.log(`  既有测试文件改动（未确认）：${state.testViolations.map(formatTestViolation).join('；')}`);
  }
  if (Array.isArray(state.testChangeApprovals) && state.testChangeApprovals.length > 0) {
    for (const a of state.testChangeApprovals) {
      console.log(`  用户确认修改既有测试（${a.at}）：${(a.files || []).map(formatTestViolation).join('；')}；原话：${a.userNote}`);
    }
  }
  if (state.conflictFiles && state.conflictFiles.length) console.log(`  冲突文件：${state.conflictFiles.join('、')}`);
  if (state.error) console.log(`  原因：${state.error}`);
  if (state.leftover) console.log(`  残留：${state.leftover}`);
  if (state.status === 'merged') console.log(`  下一步：node .trail/trail.mjs cleanup ${state.slug}`);
  else if (['conflict', 'regression'].includes(state.status)) console.log(`  下一步：trail merge ${state.slug} --continue（修复并在隔离区提交后）；或 trail merge ${state.slug} --abort`);
  else if (state.status !== 'running' && state.status !== 'checking') console.log(`  下一步：trail merge ${state.slug} --abort，排查后重新发起`);
  return 0;
}

export function mergeHelpText() {
  return `用法：trail merge <slug> [--continue | --abort | --status [--json]]
                       [--allow-test-changes --user-confirmed "<用户确认原话>"]

安全合并一个已收尾的 Trail worktree 任务（来源分支 trail/<slug>）到主工作树当前分支；只在主工作树运行。
核心保证：任何检查或条件未通过之前，主分支与来源分支都不动；冲突与回归只在隔离 worktree 处理，最后才快进主分支。

开始合并（trail merge <slug>）的前置条件（任一不满足就拒绝，不创建候选）：
  - 任务已在来源 worktree 收尾归档（没有活跃任务，来源有归档任务）、来源 worktree 干净且当前分支严格为 trail/<slug>；
  - 主工作树在具名的主分支上（不能 detached HEAD；主工作树不能是 linked worktree）、干净（含未跟踪文件）、没有进行中的 Git 操作（MERGE_HEAD / rebase / cherry-pick / revert / index.lock 等）；
  - 主分支当前提交的 .trail/config.json 有非空 checks（每项名字唯一、cmd 非空、超时有效）；
  - 来源分支尚未合入主分支；同一仓库没有其他进行中或未完成的合并尝试。

隔离验证流程：
  0. 先做既有测试改动的只读预检（用 git merge-tree 计算合并结果并与冻结快照比较）：来源会改动既有测试文件而尚未取得用户确认时，立即以与后置门禁相同的提示停止；不运行基线检查、不创建隔离 worktree、不改主分支。预检通过不等于放行，后续门禁仍按候选提交复核。
  1. 用 git worktree add --detach 在 Git 公共目录的 trail-merge/worktree 建隔离 worktree（不切主工作树、不切来源 worktree），冻结主分支原配置的基线检查清单。
     同时按 Git blob 内容哈希冻结“既有测试文件与检查入口”快照：主分支起点与来源分支中 tests/、test/、__tests__/、__snapshots__/、e2e/ 下的文件，*.test.*、*.spec.*、*_test.go / test_*.py / *Test.java 等常见测试文件、*.snap 快照；测试运行器/静态检查配置（jest/vitest/playwright/cypress/ava/mocha、eslint.config.*、.eslintrc*、tsconfig.*、.mocharc.*、pytest.ini、conftest.py 等）；package.json（scripts.test 等测试/检查入口与依赖入口，整文件）；lockfile（package-lock.json、yarn.lock、pnpm-lock.yaml 等）；根/子项目 Makefile / Makefile.* / Justfile；.github/workflows/ 与 .gitlab-ci.yml、azure-pipelines.yml、Jenkinsfile 等 CI；scripts/、tools/、ci/、hack/、bin/ 下带 test/lint/check/verify/ci 的入口脚本，以及任意位置 basename 带 test 的脚本（如 scripts/run-tests.sh）。.trail/ 记录不算项目测试；普通业务源码（src/app.js 等）不冻结。允许新增测试文件。
  2. 在该隔离 worktree 对主分支当前提交（未混入来源）完整运行基线检查；基线失败或检查改动了工作区就停（baseline-failed），不能 --continue。
  3. 在隔离 worktree 做试合并（git merge --no-ff --no-edit trail/<slug>）。出现文本冲突就停（conflict）并列出冲突文件；不自动选择 ours/theirs，不自动提交。
  4. 无冲突（或冲突已在隔离区解决并提交）后，把冻结的基线检查清单与合并后配置的 checks 按名字合并成一份候选清单：同名项只执行一次，同时记为覆盖基线与合并后配置检查（超时取两者中更短者）；合并后配置新增的检查也执行一次并记为覆盖合并后配置检查。合并后的配置不得删除基线检查、改弱其命令或缩短超时（允许新增检查，新增的也会运行）；覆盖清单与每项检查的实际命令/超时写入状态。任一项失败、漏跑任一集合或检查产生未提交改动就停（regression）。
     同时检查候选对既有测试文件与检查入口的修改/删除/改名：默认拒绝（停在隔离区，列出文件与原因），主分支不变；改弱断言、删除/改名测试后再加新测试替代、删快照、改 package.json 的 scripts.test、改 Makefile/运行器配置或 CI 入口等都会被内容哈希门禁拦下。新增测试文件允许运行；普通业务文件变更不受此门禁阻止。
  5. 全部通过，且隔离 worktree 干净、候选包含主分支起点与来源分支提交、主分支与来源分支 HEAD 都与开始时一致、主工作树仍干净且在原分支，才用 git merge --ff-only 快进主分支。成功后删除隔离 worktree，保留状态供查看；来源 worktree 由 trail cleanup <slug> 清理。

既有测试文件/检查入口的合理修改（默认不允许，不能由 Agent 自行绕过）：
  只有用户明确确认要改既有测试或测试入口（如 package.json、Makefile、lockfile、运行器配置），并给出确认原话后，才能用 --allow-test-changes --user-confirmed "<用户确认原话>" 放行。
    - 两个参数必须同时给出；单独 --allow-test-changes 拒绝，--user-confirmed 必须是非空原话并由用户给出。
    - 可用于初次 trail merge <slug>、或冲突/回归后 trail merge <slug> --continue；确认原话写入状态 testChangeApprovals 与输出（含文件、类别、基线/来源/候选哈希）。
    - 确认只绑定当前列出的路径与内容哈希（以及主分支/来源提交）；新增测试改动需重新确认。未确认的修改不能快进，--status 会指出未确认项。
    - 即使已确认，冻结的基线检查配置（.trail/config.json 的 checks）仍不能删除、改弱或缩短超时；既有测试可改不代表可删弱检查命令。
    - 需要修改测试、检查配置或批准范围时停下取得用户确认并重新批准；不要把 --allow-test-changes 当作默认修复选项。

修复与重试：
  冲突或回归时停在隔离 worktree（状态与日志在 Git 公共目录的 trail-merge/）：
    - 进入隔离 worktree 解决冲突或修复回归，提交前可查看 git status / git diff；修复后 git add <文件> && git commit；
    - 运行 trail merge <slug> --continue：要求隔离 worktree 干净、没有未提交改动与 MERGE_HEAD、候选包含主分支起点与来源分支提交、基线检查配置未被删除或放宽；只重验候选这一轮（不重复已通过的合并前基线），进入检查前把 candidateSha 同步为当前候选并清掉上一阶段的错误与冲突残留；全部通过且主分支/来源分支未移动才快进。
    - 主分支或来源分支在尝试期间移动、主工作树变脏或被切分支、隔离区有未提交改动时，--continue 拒绝继续；不会用 reset/覆盖。先 --abort 再重新发起。
    - 需要修改测试、检查配置或批准范围时停下来取得用户确认并重新批准；trail merge 不提供删除/跳过/放宽既有检查的选项，也不会自动提交修复。修改既有测试文件或测试入口同样默认拒绝；只有用户明确确认原话后通过 --allow-test-changes --user-confirmed "<原话>" 显式留痕放行。

放弃：
  trail merge <slug> --abort
  只丢弃本次隔离 worktree 与状态、清理过期锁（PID 已退出的锁）；主分支、来源分支、来源 worktree 与其它任务 worktree 都不动。已合并成功（merged）的尝试不能 abort。

查看：
  trail merge <slug> --status [--json]
  只读显示最近/当前尝试的状态、阶段、候选、冻结基线检查、候选检查覆盖（覆盖了哪些集合与每项命令/超时）、既有测试文件基线数量、测试改动/用户确认留痕、失败原因与下一步；--json 包含 testState（基线/来源/候选测试文件清单与哈希、当前改动差异）；不取锁、不改任何文件。
  最近记录已完成（merged）且属于别的 slug 时，查询未完成 slug 不报错：文本说明该 slug 没有进行中尝试并给出最近已完成记录，--json 返回 active:false、state:null、query、latest；不得借此清理或 abort 当前记录。

锁与并发：
  运行时用 <git common dir>/trail-merge/lock.json 原子独占锁（O_EXCL）。另一个合并正在进行（活 PID）时拒绝；上次进程异常退出留下的过期锁也不会自动抢占，需先 --abort 显式清理。重复运行 merge、对已完成合并重复发起或继续会被拒绝；成功合入后先 trail cleanup。

退出码：
  0 = 合并成功、--abort 成功清理、或 --status 正常；1 = 前置条件、锁、冲突、基线/回归/配置检查或既有测试文件门禁未通过（含未确认的测试改动）或快进失败；2 = 参数错误。
本命令只使用本地 Git 与配置的 checks；不 push、不 reset --hard、不改写历史、不自动运行 trail cleanup。`;
}

export async function cmdMerge(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    continue: { type: 'boolean' },
    abort: { type: 'boolean' },
    status: { type: 'boolean' },
    json: { type: 'boolean' },
    'allow-test-changes': { type: 'boolean' },
    'user-confirmed': { type: 'string' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log(mergeHelpText());
    return 0;
  }
  const actions = ['continue', 'abort', 'status'].filter((k) => flags[k]);
  if (actions.length > 1) fail('--continue、--abort、--status 不能同时使用；每次只选一个动作。', 2);
  if (positionals.length > 1) fail(`trail merge 最多接受一个 <slug>（收到 ${positionals.join(' ')}）；用 --help 看用法。`, 2);
  const slug = positionals[0] ? String(positionals[0]) : '';
  if (flags.json && !flags.status) fail('--json 只用于 trail merge --status [--json]。', 2);
  const allowTestChanges = Boolean(flags['allow-test-changes']);
  const rawNote = flags['user-confirmed'];
  const hasNote = rawNote !== undefined;
  const note = hasNote && typeof rawNote === 'string' ? rawNote.trim() : '';
  if (flags.status || flags.abort) {
    if (allowTestChanges || hasNote) fail('--allow-test-changes / --user-confirmed 只用于 trail merge <slug> 或 --continue，不能与 --status/--abort 同用。', 2);
  } else if (allowTestChanges !== hasNote) {
    fail('修改既有测试必须同时给出 --allow-test-changes 与 --user-confirmed "<用户明确确认的原话>"（两参数缺一不可）；只给其中一个属于参数错误。', 2);
  } else if (hasNote && !note) {
    fail('--user-confirmed 需要非空的用户明确确认原话。"', 2);
  }
  const confirmation = allowTestChanges && hasNote ? { note } : null;
  if (flags.status) return showMergeStatus(root, slug || null, Boolean(flags.json));
  if (flags.continue) return await continueMerge(root, slug || null, confirmation);
  if (flags.abort) return abortMerge(root, slug || null);
  if (!slug) fail('缺少 slug：用法 trail merge <slug> [--continue | --abort | --status [--json]]', 2);
  if (!SLUG_RE.test(slug) || slug.length > 48) fail('slug 只能是小写字母、数字和连字符（例：add-tag-filter），长度 ≤ 48。', 2);
  return await startMerge(root, slug, confirmation);
}
