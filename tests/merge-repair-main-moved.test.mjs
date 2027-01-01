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

test('merge 修复期间主分支移动/来源分支移动/主工作树变脏：回归失败的隔离候选不能快进；abort 只清隔离区', () => {
  const repo = makeBase();
  try {
    const vt = `node -e "const fs=require('fs');const s=fs.readFileSync('src/app.js','utf8');if(/REGRESSION/.test(s))process.exit(3)"`;
    writeScripts(repo, { 'check-base': vt });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: regression-sensitive baseline');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const source = newSourceTask(repo, 'regbase', {
      content: 'payload\n',
      extraCommits: [{ path: 'src/app.js', content: '// REGRESSION introduced by source\nconst answer = 42;\n', message: 'feat: introduce regression' }],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/regbase']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    // 第一次：合并后回归失败（隔离区保留）。
    let r = runTrail(repo, ['merge', 'regbase'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    assertUntouched(repo, before, { sourceBranch: 'trail/regbase' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand));

    // 隔离区修复并提交，但主分支被他人移动 → --continue 必须拒绝且不重置主分支。
    write(cand, 'src/app.js', 'const answer = 42;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: repair regression']);
    write(repo, 'src/other-main.txt', 'another commit\n');
    commitAll(repo, 'feat: advance main during repair');
    const advanced = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.notEqual(advanced, onto);
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /主分支已移动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), advanced, 'main 不被回退');
    assert.equal(git(repo, ['branch', '--show-current']).stdout.trim(), 'main');
    assert.equal(fs.existsSync(cand), true, '主分支移动时隔离区保留供检查');
    // abort 丢弃隔离区，保留 main 的新提交与来源。
    r = runTrail(repo, ['merge', 'regbase', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), advanced);
    assert.equal(git(repo, ['rev-parse', 'trail/regbase']).stdout.trim(), sourceHead);
    assert.equal(fs.existsSync(cand), false);
    assert.equal(exists(repo, '.trail/worktrees/regbase'), true);

    // 再发起一次并制造回归失败（此时主分支已推进，来源仍未被合入）；
    // 测试来源分支移动：在来源 worktree 追加提交后 --continue 拒绝且不碰 main。
    r = runTrail(repo, ['merge', 'regbase'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'regbase', '--status', '--json']).stdout).state.status, 'regression');
    const newOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.notEqual(newOnto, onto);
    const secondCand = path.join(rtDir, 'worktree');
    write(secondCand, 'src/app.js', 'const answer = 42;\n');
    git(secondCand, ['add', '-A']);
    git(secondCand, ['commit', '-m', 'fix: repair regression second']);
    // 在来源 worktree 加一个并发提交（来源分支移动）。
    write(path.join(repo, source.rel), 'src/source-late.txt', 'late source commit\n');
    git(path.join(repo, source.rel), ['add', '-A']);
    git(path.join(repo, source.rel), ['commit', '-m', 'chore: source moved during repair']);
    const movedSource = git(repo, ['rev-parse', 'trail/regbase']).stdout.trim();
    assert.notEqual(movedSource, sourceHead);
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /来源分支已移动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), newOnto);
    assert.equal(git(repo, ['rev-parse', 'trail/regbase']).stdout.trim(), movedSource);
    assert.equal(fs.existsSync(secondCand), true);
    assert.equal(git(path.join(repo, source.rel), ['status', '--porcelain']).stdout.trim(), '');
    r = runTrail(repo, ['merge', 'regbase', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), newOnto);
    assert.equal(git(repo, ['rev-parse', 'trail/regbase']).stdout.trim(), movedSource);
    assert.equal(fs.existsSync(secondCand), false);

    // 主工作树在尝试期间变脏（已有修复候选、回归状态下）：--continue 拒绝且主分支不动。
    r = runTrail(repo, ['merge', 'regbase'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    const thirdCand = path.join(rtDir, 'worktree');
    write(thirdCand, 'src/app.js', 'const answer = 42;\n');
    git(thirdCand, ['add', '-A']);
    git(thirdCand, ['commit', '-m', 'fix: repair regression third']);
    const thirdOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    write(repo, 'src/main-dirty.txt', 'dirty during repair\n');
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /主工作树有未提交改动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), thirdOnto);
    assert.equal(fs.existsSync(thirdCand), true, '主工作树脏时隔离区应保留，不能继续也不能偷偷修改');
    fs.unlinkSync(path.join(repo, 'src/main-dirty.txt'));
    // 清掉主工作树脏文件后，同一个候选可以继续成功。
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const finalMain = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', thirdOnto, finalMain], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', movedSource, finalMain], { allowFail: true }).status, 0, '主分支应包含移动后的来源提交');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(fs.existsSync(thirdCand), false);
  } finally {
    cleanup(repo);
  }
});
