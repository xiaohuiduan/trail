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

test('merge 基线失败与空 checks：不创建可继续的候选，主分支/来源不变；可 --abort 清理', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "process.exit(1)"' });
    // 占位检查直接调用 node，避免每次 merge 多付一次 npm 启动开销。
    setChecks(repo, [{ name: 'base', cmd: 'node -e "process.exit(1)"' }]);
    commitAll(repo, 'chore: failing baseline check');
    const source = newSourceTask(repo, 'baseline', { content: 'baseline payload\n' });
    const sourceHead = git(repo, ['rev-parse', 'trail/baseline']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    let r = runTrail(repo, ['merge', 'baseline'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /基线检查未通过|主分支当前提交.*就不通过/);
    assert.match(r.stderr, /\[baseline\] base/);
    assert.match(r.stderr, /--abort/);
    assertUntouched(repo, before, { sourceBranch: 'trail/baseline' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand), '基线失败后隔离 worktree 保留');
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'baseline', '--status', '--json']).stdout).state.status, 'baseline-failed');
    assert.equal(git(cand, ['rev-parse', 'HEAD']).stdout.trim(), onto, '基线失败时隔离区停在主分支起点，未混入来源分支');
    assert.equal(exists(cand, 'src/baseline.txt'), false, '基线失败时不应合入来源文件');
    // 基线失败不能 --continue 掩盖。
    r = runTrail(repo, ['merge', 'baseline', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /基线检查失败|不能 --continue/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // --abort 丢弃隔离区/状态，主分支与来源不动。
    r = runTrail(repo, ['merge', 'baseline', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已中止合并 baseline/);
    assertUntouched(repo, before, { sourceBranch: 'trail/baseline' });
    assert.equal(fs.existsSync(cand), false, 'abort 后隔离 worktree 应删除');
    assert.equal(fs.existsSync(path.join(rtDir, 'state.json')), false, 'abort 后状态应清理');
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false);
    assert.equal(exists(repo, '.trail/worktrees/baseline'), true, 'abort 不删来源 worktree');
    assert.equal(git(repo, ['branch', '--list', 'trail/baseline']).stdout.includes('trail/baseline'), true);
    r = runTrail(repo, ['merge', 'baseline', '--status', '--json']);
    assert.equal(JSON.parse(r.stdout).active, false);

    // 空 checks 的新任务：主分支启动前拒绝，不创建候选。
    setChecks(repo, []);
    commitAll(repo, 'chore: empty checks');
    const emptySource = newSourceTask(repo, 'nochecks', { content: 'no checks payload\n' });
    const emptyHead = git(repo, ['rev-parse', 'trail/nochecks']).stdout.trim();
    const emptyOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    r = runTrail(repo, ['merge', 'nochecks'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /checks 为空/);
    assertUntouched(repo, { main: emptyOnto, source: emptyHead, sourceWt: emptySource.rel }, { sourceBranch: 'trail/nochecks' });
    assert.equal(fs.existsSync(cand), false, '启动前拒绝不得创建隔离 worktree');
    assert.equal(fs.existsSync(path.join(rtDir, 'state.json')), false);
  } finally {
    cleanup(repo);
  }
});
