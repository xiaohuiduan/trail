import test from 'node:test';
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
import { BIN, envFor, lf, commitAll, makeBase, writeScripts, setChecks, resolveConflictInCandidate, fixAndCommit, newSourceTask, assertUntouched, snapshot, makePinnedTestRepo } from './merge-engine.helpers.mjs';

test('merge 既有测试确认只绑定已确认哈希：确认后新增未确认的测试改动仍被拒绝；快照删除同样拦截', () => {
  const repo = makePinnedTestRepo();
  try {
    // 既有快照：删快照并新增替代快照应被改名/删除门禁抓住。
    write(repo, 'tests/__snapshots__/pinned.snap', 'old snapshot payload\n');
    commitAll(repo, 'test: add baseline snapshot');
    const snapSource = newSourceTask(repo, 'snap-drop', { file: 'src/snap-feature.txt', content: 'snap feature\n' });
    fs.unlinkSync(path.join(snapSource.wt, 'tests', '__snapshots__', 'pinned.snap'));
    write(snapSource.wt, 'tests/__snapshots__/new.snap', 'new snapshot payload\n');
    commitAll(snapSource.wt, 'test: replace snapshot file');
    const snapSrcHead = git(repo, ['rev-parse', 'trail/snap-drop']).stdout.trim();
    const snapOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    let r = runTrail(repo, ['merge', 'snap-drop'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/__snapshots__/pinned.snap'), '应列出被删除的既有快照');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), snapOnto);
    assert.equal(git(repo, ['rev-parse', 'trail/snap-drop']).stdout.trim(), snapSrcHead);
    r = runTrail(repo, ['merge', 'snap-drop', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 确认覆盖当前测试改动；若之后又改了另一个既有测试，必须重新确认而不是沿用旧确认。
    // 为了让候选留在隔离区，来源同时在 src/app.js 引入 npm test 回归；首次 merge 带用户确认，
    // 候选阶段记录确认后因回归停下；随后在候选里追加第二个测试改动，必须重新确认。
    const source = newSourceTask(repo, 'scoped-approval', { file: 'src/scoped-feature.txt', content: 'scoped\n' });
    write(
      source.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* scoped confirmation change one */ });\n",
    );
    write(source.wt, 'src/app.js', 'const answer = ;\n');
    commitAll(source.wt, 'test: confirmed change to first test with regression');
    const srcHead = git(repo, ['rev-parse', 'trail/scoped-approval']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    // 先不带确认：预检在基线前停止，没有候选。
    r = runTrail(repo, ['merge', 'scoped-approval'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /既有测试文件改动需要用户确认/);
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.equal(fs.existsSync(cand), false, '预检停止不创建候选');
    const note = '用户确认：仅允许这次 tests/pinned.test.mjs 的改动';
    r = runTrail(repo, ['merge', 'scoped-approval', '--allow-test-changes', '--user-confirmed', note], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    assert.ok(fs.existsSync(cand), '回归失败后隔离区保留（候选含已确认的测试改动）');
    assert.match(r.stdout, /已记录用户对既有测试文件修改的确认/);
    // 候选里再追加第二个既有测试改动并修复回归，--continue 不带确认必须被拒绝（旧确认只覆盖第一项）。
    write(
      cand,
      'test/pinned-spec.spec.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned spec', () => { assert.equal(PINNED, 1); /* accompanies pinned change two */ });\n",
    );
    write(cand, 'src/app.js', 'export const PINNED = 1;\nexport const answer = 41;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: add second test change and fix regression']);
    r = runTrail(repo, ['merge', 'scoped-approval', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('test/pinned-spec.spec.mjs'), '新增未确认的测试改动应被列出');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto, '未确认前 main 不动');
    // 用户确认当前两项改动后再 --continue：成功合并并留痕。
    const noteBoth = '用户确认：tests/pinned.test.mjs 和 test/pinned-spec.spec.mjs 两处改动都允许';
    r = runTrail(repo, ['merge', 'scoped-approval', '--continue', '--allow-test-changes', '--user-confirmed', noteBoth], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /已记录用户对既有测试文件修改的确认/);
    // 已确认当前哈希的修改被状态记录。
    let status = JSON.parse(runTrail(repo, ['merge', 'scoped-approval', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.ok(status.state.testChangeApprovals.length >= 1);
    const lastApproval = status.state.testChangeApprovals[status.state.testChangeApprovals.length - 1];
    assert.equal(lastApproval.userNote, noteBoth);
    assert.equal(lastApproval.files.length, 2);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', srcHead, mainNow], { allowFail: true }).status, 0);

    // 另起一次基于新主分支的尝试：来源改 tests/pinned.test.mjs 并引入回归；确认后候选记录第一项确认，
    // 随后在候选里又改另一个既有测试；旧确认只覆盖第一项，新增未确认差异必须再次拒绝并让 main 不动。
    const onto2 = mainNow;
    const source2 = newSourceTask(repo, 'scoped-approval-2', { file: 'src/scoped-feature-2.txt', content: 'scoped2\n' });
    write(
      source2.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* scoped confirmation change two */ });\n",
    );
    write(source2.wt, 'src/app.js', 'const answer = ;\n');
    commitAll(source2.wt, 'test: confirmed change for second attempt with regression');
    const srcHead2 = git(repo, ['rev-parse', 'trail/scoped-approval-2']).stdout.trim();
    r = runTrail(repo, ['merge', 'scoped-approval-2'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /既有测试文件改动需要用户确认/);
    assert.equal(fs.existsSync(cand), false, '预检停止不创建候选');
    r = runTrail(repo, ['merge', 'scoped-approval-2', '--allow-test-changes', '--user-confirmed', '用户确认：本次只改 tests/pinned.test.mjs'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    assert.ok(fs.existsSync(cand), '回归失败后候选保留');
    // 在未确认的候选上先加另一个既有测试改动 → 拒绝。
    write(
      cand,
      'test/pinned-spec.spec.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned spec', () => { assert.equal(PINNED, 1); /* accompanies pinned change */ });\n",
    );
    write(cand, 'src/app.js', 'export const PINNED = 1;\nexport const answer = 41;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: change two tests together']);
    r = runTrail(repo, ['merge', 'scoped-approval-2', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('test/pinned-spec.spec.mjs'));
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto2);
    // 用户确认当前两项改动（原话只针对 tests/pinned.test.mjs 不应出现，真实确认必须列明范围）。
    const note2 = '用户确认：本次 tests/pinned.test.mjs 与 test/pinned-spec.spec.mjs 两处测试改动都允许';
    r = runTrail(repo, ['merge', 'scoped-approval-2', '--continue', '--allow-test-changes', '--user-confirmed', note2], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const mainNow2 = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto2, mainNow2], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', srcHead2, mainNow2], { allowFail: true }).status, 0);
    status = JSON.parse(runTrail(repo, ['merge', 'scoped-approval-2', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.ok(status.state.testChangeApprovals.length >= 1);
    const lastApproval2 = status.state.testChangeApprovals[status.state.testChangeApprovals.length - 1];
    assert.equal(lastApproval2.userNote, note2);
    assert.equal(lastApproval2.files.length, 2);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});
