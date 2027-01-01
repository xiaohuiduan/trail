import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runNode,
  git,
  write,
  read,
  exists,
  activeTaskId,
  findTaskDir,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  cleanEnv,
  KIT,
} from './helpers.mjs';

export const BIN = path.join(KIT, 'bin', 'trail.mjs');
export const envFor = (slug) => ({ TRAIL_SESSION_ID: `merge-session-${slug}` });
export const lf = (s) => String(s).replace(/\r\n/g, '\n');

export function commitAll(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', message]);
}

/** 一个真实的最小 Trail 已安装仓库：主分支 main 有干净基线。 */
export function makeBase() {
  const repo = makeRepo();
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  return repo;
}

/** 写入稳定的 package.json scripts（test-check 通过时打印 marker），供基线/回归检查调用。 */
export function writeScripts(repo, scripts) {
  const pkgPath = path.join(repo, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.scripts = { ...(pkg.scripts || {}), ...scripts };
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

export function setChecks(repo, checks) {
  const file = path.join(repo, '.trail', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.checks = checks;
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

/** 在隔离 worktree 里把当前分支的 merge 状态完成并提交（测试模拟 Agent 修复冲突）。 */
export function resolveConflictInCandidate(wt, relPath, content, message = 'fix: resolve conflict in isolated worktree') {
  const abs = path.join(wt, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  git(wt, ['add', relPath]);
  const r = git(wt, ['commit', '--no-edit', '-m', message], { allowFail: true });
  if (r.status !== 0) git(wt, ['commit', '-m', message]);
  return git(wt, ['rev-parse', 'HEAD']).stdout.trim();
}

/** 在隔离 worktree 里新增一个提交（模拟 Agent 修复回归）。 */
export function fixAndCommit(wt, relPath, content, message = 'fix: repair regression in isolated worktree') {
  write(wt, relPath, content);
  git(wt, ['add', relPath]);
  git(wt, ['commit', '-m', message]);
  return git(wt, ['rev-parse', 'HEAD']).stdout.trim();
}

/**
 * 在主工作树新建一个 Trail worktree 任务并（可选）收尾提交。
 * 选项：
 *   file/content  来源分支新增的文件（默认捕获在内容里）
 *   close=true    在来源 worktree 走 trail close --force 归档并提交（默认）
 *   setupSource   在 close 前对来源 worktree 做额外修改（如改 package.json scripts / 模板）
 *   extraCommits  在 close 后追加来源提交（数组 [{path, content}], 默认空）
 *   merge=true    收尾后直接 git merge 进 main 并在主树清理，用于成功/失败路径的主分支推进
 *   baseFile      在来源分支修改已有文件（用于制造与主分支同一位置的冲突）
 */
export function newSourceTask(repo, slug, opts = {}) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} merge test`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  if (opts.baseFile) {
    write(wt, opts.baseFile.path, opts.baseFile.content);
  } else if (opts.file !== null) {
    const file = opts.file || `src/${slug}.txt`;
    write(wt, file, opts.content !== undefined ? opts.content : `${slug} change\n`);
  }
  if (opts.close === false) return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
  r = runTrail(wt, ['close', id, '--force', '--reason', 'merge engine fixture', '--type', 'feat'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const c of opts.extraCommits || []) {
    write(wt, c.path, c.content);
    commitAll(wt, c.message || `chore: source commit ${c.path}`);
  }
  if (opts.merge) {
    const m = git(repo, ['merge', '--no-edit', `trail/${slug}`], { allowFail: true });
    assert.equal(m.status, 0, `合并 trail/${slug} 失败：\n${m.stdout}\n${m.stderr}`);
  }
  return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
}

/** 断言主分支 HEAD、来源分支 HEAD、来源 worktree 及其它任务 worktree 都没被改动（失败路径用）。 */
export function assertUntouched(repo, before, { mainBranch = 'main', sourceBranch = null, otherWt = null } = {}) {
  assert.equal(read(repo, '.git/HEAD').trim(), `ref: refs/heads/${mainBranch}`, '主工作树不应被切分支');
  assert.equal(git(repo, ['rev-parse', mainBranch]).stdout.trim(), before.main, `主分支 ${mainBranch} 不应被修改`);
  assert.equal(git(repo, ['branch', '--show-current']).stdout.trim(), mainBranch, '主工作树应仍在主分支');
  if (sourceBranch) {
    assert.equal(git(repo, ['rev-parse', sourceBranch]).stdout.trim(), before.source, `来源分支 ${sourceBranch} 不应被修改`);
  }
  if (before.sourceWt && exists(repo, before.sourceWt)) {
    assert.equal(git(path.join(repo, before.sourceWt), ['rev-parse', 'HEAD']).stdout.trim(), before.source, '来源 worktree HEAD 不应变化');
    assert.equal(git(path.join(repo, before.sourceWt), ['status', '--porcelain']).stdout.trim(), '', '来源 worktree 应保持干净');
  }
  if (otherWt) {
    const root = otherWt.root || path.join(repo, otherWt.rel);
    if (before.other) assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), before.other, '其它任务 worktree 的 HEAD 不应变化');
    if (before.otherStatus !== undefined) {
      assert.equal(git(root, ['status', '--porcelain']).stdout.trim(), before.otherStatus, '其它任务 worktree 的状态不应变化');
    }
    assert.ok(exists(root, `.trail/tasks/${otherWt.id}/state.md`), '其它任务 worktree 的任务文件应保留');
  }
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).stdout.includes('.trail/.runtime/merge'), false, '运行时隔离 worktree 不应出现在 .trail/.runtime/merge');
}

export function snapshot(repo) {
  return {
    main: git(repo, ['rev-parse', 'main']).stdout.trim(),
    status: git(repo, ['status', '--porcelain']).stdout.trim(),
    branches: git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']).stdout.trim(),
    worktrees: git(repo, ['worktree', 'list', '--porcelain']).stdout.trim(),
  };
}

/**
 * 建立“editable 既有测试”夹具：主分支已有 tests/pinned.test.mjs（真实测试，断言 PINNED=1），
 * package.json 的 npm test 运行仓库内所有 tests/*.test.mjs，且检查配置只用 npm test。
 * 返回 commit 后基线信息；之后在来源/候选里删除、改名、改弱断言并让 npm test 仍通过，
 * 用于验证既有测试文件门禁不依赖测试是否真正覆盖断言。
 */
export function makePinnedTestRepo() {
  const repo = makeBase();
  write(
    repo,
    'tests/pinned.test.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); });\n",
  );
  write(
    repo,
    'test/pinned-spec.spec.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned spec', () => { assert.equal(PINNED, 1); });\n",
  );
  write(
    repo,
    'src/app.js',
    "export const PINNED = 1;\nexport const answer = 41;\n",
  );
  write(
    repo,
    'package.json',
    `${JSON.stringify(
      {
        name: 'trail-fixture',
        private: true,
        type: 'module',
        scripts: {
          test: 'node --test tests/*.test.mjs test/*.spec.mjs',
          'type-check': 'node --check src/app.js tests/pinned.test.mjs test/pinned-spec.spec.mjs',
        },
      },
      null,
      2,
    )}\n`,
  );
  // node --check 先校验源码语法，再跑 npm test：这样在 node --test 子进程里（NODE_TEST_CONTEXT
  // 继承会让嵌套 node --test 跳过文件）也能稳定制造“候选回归”，不依赖测试是否真的执行。
  setChecks(repo, [{ name: 'pinned', cmd: 'node --check src/app.js && npm test' }]);
  commitAll(repo, 'chore: pin existing tests');
  return repo;
}
