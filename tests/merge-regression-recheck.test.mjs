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

test('merge 合并后回归：首次停在隔离区并拦截快进，修复并提交后 --continue 完整重验通过；基线被改弱时拒绝', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node --check src/app.js', 'check-extra': 'node -e "console.log(\'extra ok\')"' });
    setChecks(repo, [
      { name: 'base', cmd: 'node --check src/app.js' },
      { name: 'extra', cmd: 'node -e "console.log(\'extra ok\')"' },
    ]);
    commitAll(repo, 'chore: configure baseline + extra checks');
    // 来源分支只加文件：不冲突，但把主分支「回归检查」脚本改成失败（只在合并后失败）。
    // 要让合并前主分支通过、合并后失败：来源修改检查命令指向的 src/app.js。
    const source = newSourceTask(repo, 'regress', {
      content: 'regression payload\n',
      extraCommits: [
        {
          path: 'src/app.js',
          content: 'const answer = ;\n',
          message: 'feat: introduce syntax regression',
        },
      ],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/regress']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    let r = runTrail(repo, ['merge', 'regress'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    assert.match(r.stderr, /post-merge \/ base|\[post-merge\] base/);
    assert.match(r.stderr, /--continue/);
    assert.match(r.stderr, /--abort/);
    assertUntouched(repo, before, { sourceBranch: 'trail/regress' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand), '回归失败时隔离 worktree 保留');
    const st = JSON.parse(runTrail(repo, ['merge', 'regress', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'regression');
    assert.equal(st.phase, 'post');
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false);

    // 修复前 --continue：检查仍失败，main 不动；不会拿旧结果/跳过失败。
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /重验检查未通过/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 隔离区里有未提交改动时 --continue 也拒绝（不会把未提交修改带入主分支）。
    write(cand, 'src/scratch.txt', 'uncommitted\n');
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未提交改动/);
    fs.unlinkSync(path.join(cand, 'src', 'scratch.txt'));

    // 弱化基线命令：删除/改 cmd/缩短超时 均拒绝继续（不能删除或放宽检查）。
    const candCfgPath = path.join(cand, '.trail', 'config.json');
    const origCfg = read(repo, '.trail/config.json');
    const weakened = JSON.parse(origCfg);
    weakened.checks = weakened.checks.map((c) => (c.name === 'base' ? { ...c, cmd: 'node -e "process.exit(0)"' } : c));
    fs.writeFileSync(candCfgPath, `${JSON.stringify(weakened, null, 2)}\n`, 'utf8');
    write(cand, 'src/app.js', 'const answer = 42;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: repair regression but weaken base check']);
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /不能继续合并.*基线检查|修改了基线检查|放宽/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    // 恢复基线配置 + 真实修复，重新提交。
    fs.writeFileSync(candCfgPath, origCfg, 'utf8');
    write(cand, 'src/app.js', 'const answer = 42;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: repair regression and restore base check']);
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /重验检查|已安全合并 trail\/regress → main/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0, '主分支包含来源提交');
    assert.match(git(repo, ['log', '--oneline', '-3', 'main']).stdout, /repair regression and restore base check/);
    assert.equal(runNode(['--check', 'src/app.js'], { cwd: repo }).status, 0);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(exists(repo, '.trail/worktrees/regress'), true);
  } finally {
    cleanup(repo);
  }
});
