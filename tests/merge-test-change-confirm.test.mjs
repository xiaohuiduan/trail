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

test('merge 既有测试修改的用户确认路径：参数必须成对/非空；未确认在基线前预检停止；确认原话留痕且只绑定当前哈希；配置 weaken 仍拒绝', () => {
  const repo = makePinnedTestRepo();
  try {
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    const source = newSourceTask(repo, 'approved-test', { file: 'src/approved-feature.txt', content: 'approved feature\n' });
    const sourceHead = git(repo, ['rev-parse', 'trail/approved-test']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };
    // 在来源分支合理修改既有测试之一（断言跟随新行为：PINNED 改为 2），模拟需要用户确认的改动。
    write(
      source.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* changed: also assert exported flag */ assert.equal(typeof PINNED, 'number'); });\n",
    );
    commitAll(source.wt, 'test: explicitly update pinned test for confirmed behavior');
    const movedSourceHead = git(repo, ['rev-parse', 'trail/approved-test']).stdout.trim();
    const beforeRun = { main: onto, source: movedSourceHead, sourceWt: source.rel };
    assertUntouched(repo, beforeRun, { sourceBranch: 'trail/approved-test' });
    assert.notEqual(before.source, movedSourceHead);

    // 参数错误：单给 --allow-test-changes、单给 --user-confirmed、空原话、与 --status/--abort 同用。
    for (const args of [
      ['merge', 'approved-test', '--allow-test-changes'],
      ['merge', 'approved-test', '--user-confirmed', '可以改'],
      ['merge', 'approved-test', '--allow-test-changes', '--user-confirmed', '   '],
      ['merge', 'approved-test', '--status', '--allow-test-changes', '--user-confirmed', '可以改'],
      ['merge', 'approved-test', '--abort', '--allow-test-changes', '--user-confirmed', '可以改'],
      ['merge', 'approved-test', '--continue', '--user-confirmed', '可以改'],
    ]) {
      const x = runTrail(repo, args, { allowFail: true });
      assert.equal(x.status, 2, `参数错误应退出 2：${args.join(' ')}\n${x.stdout}\n${x.stderr}`);
    }
    assert.equal(fs.existsSync(cand), false, '参数错误不得创建候选');
    assertUntouched(repo, beforeRun, { sourceBranch: 'trail/approved-test' });

    // 无确认初次 merge：M4 预检在主分支基线之前立即停止，不创建隔离区、不跑基线、不自动合入。
    let r = runTrail(repo, ['merge', 'approved-test'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'));
    assert.match(r.stderr, /既有测试文件改动需要用户确认/);
    assert.match(r.stderr, /未运行基线检查|未创建隔离 worktree/);
    assert.ok(r.stderr.includes('--allow-test-changes'));
    assert.ok(r.stderr.includes('--user-confirmed'));
    assertUntouched(repo, beforeRun, { sourceBranch: 'trail/approved-test' });
    assert.equal(fs.existsSync(cand), false, '预检停止不得创建隔离 worktree');
    assert.equal(fs.existsSync(path.join(rtDir, 'state.json')), false, '预检停止不写状态');
    assert.equal(fs.existsSync(path.join(rtDir, 'logs')), false, '预检停止不跑基线、不产生日志');
    let status = JSON.parse(runTrail(repo, ['merge', 'approved-test', '--status', '--json']).stdout);
    assert.equal(status.active, false);
    assert.equal(status.state, null);

    // 用户明确确认原话后初次 merge（同一套参数）：成功合并；状态与原话留痕。
    const userNote = '用户原话：可以修改 tests/pinned.test.mjs 的断言，我确认过这次行为变化';
    r = runTrail(repo, ['merge', 'approved-test', '--allow-test-changes', '--user-confirmed', userNote], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /测试改动预检：已带用户确认/);
    assert.match(r.stdout, /已记录用户对既有测试文件修改的确认/);
    assert.ok(r.stdout.includes(userNote), '输出应包含用户确认原话');
    assert.match(r.stdout, /tests\/pinned\.test\.mjs/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', movedSourceHead, mainNow], { allowFail: true }).status, 0, '主分支包含来源提交');
    status = JSON.parse(runTrail(repo, ['merge', 'approved-test', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.testState.candidate, null, '成功后隔离区已清理，历史差异为空');
    assert.equal(status.testState.changed.length, 0);
    assert.ok(Array.isArray(status.state.testChangeApprovals) && status.state.testChangeApprovals.length >= 1, '状态应保留用户确认记录');
    const approval = status.state.testChangeApprovals[status.state.testChangeApprovals.length - 1];
    assert.equal(approval.userNote, userNote);
    assert.equal(approval.candidateSha, mainNow);
    assert.equal(approval.baselineCommit, onto);
    assert.equal(approval.sourceCommit, movedSourceHead);
    assert.ok(approval.files.some((f) => f.path === 'tests/pinned.test.mjs' && f.kind === 'modified' && f.baselineHash && f.candidateHash && f.baselineHash !== f.candidateHash));
    // 文本 --status 也显示用户确认原话与改动文件。
    const textStatus = runTrail(repo, ['merge', 'approved-test', '--status'], { allowFail: true });
    assert.equal(textStatus.status, 0, textStatus.stdout + textStatus.stderr);
    assert.ok(textStatus.stdout.includes('tests/pinned.test.mjs'));
    assert.ok(textStatus.stdout.includes('用户确认修改既有测试') || textStatus.stdout.includes('既有测试文件基线'));

    // 确认后测试配置仍受原有防削弱门禁：另起任务，来源同时改既有测试并删弱 checks 命令；
    // 即使用户确认了测试改动，也不能通过删弱 checks 绕过基线配置门禁。
    const source2 = newSourceTask(repo, 'approved-plus-config', { file: 'src/approved-config.txt', content: 'x\n' });
    const src2Head = git(repo, ['rev-parse', 'trail/approved-plus-config']).stdout.trim();
    const onto2 = git(repo, ['rev-parse', 'main']).stdout.trim();
    write(
      source2.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* changed: extra harmless comment for confirmation */ });\n",
    );
    write(source2.wt, '.trail/config.json', `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [{ name: 'pinned', cmd: 'node -e "process.exit(0)"' }] }, null, 2)}\n`);
    commitAll(source2.wt, 'test: change test and weaken baseline check');
    const movedSrc2 = git(repo, ['rev-parse', 'trail/approved-plus-config']).stdout.trim();
    assert.notEqual(src2Head, movedSrc2);
    const note2 = '用户确认测试这次要调整，但没有允许改弱检查命令';
    r = runTrail(repo, ['merge', 'approved-plus-config', '--allow-test-changes', '--user-confirmed', note2], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /配置检查失败|修改了基线检查|放宽/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto2, '配置门禁仍拦截，main 不动');
    assert.equal(git(repo, ['rev-parse', 'trail/approved-plus-config']).stdout.trim(), movedSrc2);
    // 清掉该尝试，确认状态里不会错误记录已合入。
    status = JSON.parse(runTrail(repo, ['merge', 'approved-plus-config', '--status', '--json']).stdout);
    assert.notEqual(status.state.status, 'merged');
    r = runTrail(repo, ['merge', 'approved-plus-config', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto2);
  } finally {
    cleanup(repo);
  }
});
