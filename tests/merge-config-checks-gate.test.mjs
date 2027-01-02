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

test('merge 配置检查：合并后配置删掉基线检查/改弱命令/空 checks/坏 JSON 都拦截且主分支不变', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, {
      'check-base': 'node -e "console.log(\'base ok\')"',
      'check-extra': 'node -e "console.log(\'extra ok\')"',
    });
    setChecks(repo, [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"' }]);
    commitAll(repo, 'chore: baseline config');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const source = newSourceTask(repo, 'cfg', {
      content: 'cfg payload\n',
      extraCommits: [
        {
          path: '.trail/config.json',
          content: `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [] }, null, 2)}\n`,
          message: 'chore: empty merged checks',
        },
      ],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/cfg']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    // 合并结果配置 checks 为空：不能合并（也不会用空清单放行）。
    let r = runTrail(repo, ['merge', 'cfg'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后配置检查失败|checks 为空|配置检查失败/);
    assertUntouched(repo, before, { sourceBranch: 'trail/cfg' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand), '配置失败时隔离区保留');
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'cfg', '--status', '--json']).stdout).state.status, 'regression');

    // 恢复空 checks 为删掉基线检查（仅保留另一个）：仍拒绝。
    let cfg = { version: 1, checks: [{ name: 'extra', cmd: 'node -e "console.log(\'extra ok\')"' }] };
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    commitAll(cand, 'chore: drop base check');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /删除了基线检查「base」/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 改弱基线命令（原 base 变成空操作）+ 新增额外检查：拒绝。
    cfg = { version: 1, checks: [{ name: 'base', cmd: 'node -e "process.exit(0)"' }, { name: 'extra', cmd: 'node -e "console.log(\'extra ok\')"' }] };
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    commitAll(cand, 'chore: weaken base check');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /修改了基线检查「base」的命令/);

    // 基线配置不合法 JSON：拒绝且主分支不动。
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), '{ not json\n', 'utf8');
    commitAll(cand, 'chore: break config json');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /不是合法 JSON|不能继续合并/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 恢复原基线配置并允许新增 extra：合并后两项都重验通过，才快进。
    cfg = { version: 1, checks: [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"' }, { name: 'extra', cmd: 'node -e "console.log(\'extra ok\')"' }] };
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    commitAll(cand, 'fix: restore baseline and add extra check');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[recheck\]/);
    assert.doesNotMatch(r.stdout, /\[recheck-baseline\]|\[recheck-config\]/);
    // 候选阶段 2 项（base 覆盖基线与合并后配置；extra 只覆盖合并后配置），各执行一次。
    assert.equal((r.stdout.match(/→ \[recheck\] base/g) || []).length, 1);
    assert.equal((r.stdout.match(/→ \[recheck\] extra/g) || []).length, 1);
    assert.match(r.stdout, /候选检查覆盖：冻结基线 \[base\]；合并后配置 \[base、extra\]；合并后共执行 2 项（同名不重复）/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['rev-parse', 'trail/cfg']).stdout.trim(), sourceHead, '来源分支仍应是原提交');
    assert.equal(exists(repo, '.trail/worktrees/cfg'), true);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    const st = JSON.parse(runTrail(repo, ['merge', 'cfg', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'merged');
    assert.deepEqual(st.mergedChecks.map((c) => c.name), ['base', 'extra']);
    assert.deepEqual(st.candidateCovers.executed.map((c) => ({ name: c.name, covers: c.covers })), [
      { name: 'base', covers: ['baseline', 'merged'] },
      { name: 'extra', covers: ['merged'] },
    ]);
  } finally {
    cleanup(repo);
  }
});
