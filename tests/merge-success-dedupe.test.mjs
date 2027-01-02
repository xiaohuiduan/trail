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

test('merge 无冲突成功：基线→试合并→候选检查去重执行一次→ff-only 主分支；来源提交保留；状态/幂等/cleanup', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "console.log(\'base ok\')"', 'check-extra': 'node -e "console.log(\'extra ok\')"' });
    setChecks(repo, [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"' }]);
    commitAll(repo, 'chore: configure baseline checks');
    const onto = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const source = newSourceTask(repo, 'good', {
      content: 'good payload\n',
      extraCommits: [{ path: '.trail/templates/AGENTS.snippet.md', content: 'merged-change-marker\n' }],
    });
    const sourceHead = git(repo, ['rev-parse', `trail/${source.slug}`]).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    // 开始合并、保存状态与隔离区。
    let r = runTrail(repo, ['merge', 'good'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /基线检查|合并检查/);
    assert.match(r.stdout, /\[baseline\]/);
    // M1：候选阶段把基线与合并后配置按名字合并去重，同一候选只执行一次，不再有两次 post-merge-* 运行。
    assert.match(r.stdout, /\[post-merge\]/);
    assert.doesNotMatch(r.stdout, /\[post-merge-baseline\]|\[post-merge-config\]/);
    assert.match(r.stdout, /候选检查覆盖：冻结基线 \[base\]；合并后配置 \[base\]；合并后共执行 1 项（同名不重复）/);
    assert.equal((r.stdout.match(/→ \[baseline\] base/g) || []).length, 1, '基线阶段每项检查执行一次');
    assert.equal((r.stdout.match(/→ \[post-merge\] base/g) || []).length, 1, '候选阶段同名检查只执行一次');
    assert.match(r.stdout, /已安全合并 trail\/good → main/);
    assert.match(r.stdout, /cleanup good/);
    // 主分支快进：是来源合并提交，包含开始的主分支提交与来源提交。
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.notEqual(mainNow, onto);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0, '主分支必须包含来源提交');
    assert.equal(git(repo, ['merge-base', '--is-ancestor', mainNow, sourceHead], { allowFail: true }).status === 0, false, '来源分支不应包含合并后的主分支提交');
    assert.equal(git(repo, ['rev-parse', `${mainNow}^1`]).stdout.trim(), onto, '合并提交第一父应是原主分支');
    assert.equal(git(repo, ['rev-parse', `${mainNow}^2`]).stdout.trim(), sourceHead, '合并提交第二父应是来源分支');
    assert.equal(git(repo, ['branch', '--show-current']).stdout.trim(), 'main');
    // 主工作树干净；来源 worktree 保留且可 cleanup。
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '成功后主工作树应干净');
    assert.equal(exists(repo, '.trail/worktrees/good'), true, '来源 worktree 仍保留到 cleanup');
    assert.equal(git(repo, ['rev-parse', 'trail/good']).stdout.trim(), sourceHead, '来源分支未被移动');
    assert.ok(exists(repo, '.trail/tasks/placeholder') === false);
    // 状态：只读 --status [--json] 显示 merged，锁已释放、隔离区已清理。
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    assert.ok(fs.existsSync(path.join(rtDir, 'state.json')), '成功后应保留完成记录');
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false, '成功后应释放合并锁');
    assert.equal(fs.existsSync(path.join(rtDir, 'worktree')), false, '成功后应删除隔离 worktree');
    r = runTrail(repo, ['merge', 'good', '--status', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const status = JSON.parse(r.stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.state.slug, 'good');
    assert.equal(status.state.mergedSha, mainNow);
    assert.equal(status.state.sourceHead, sourceHead);
    assert.equal(status.state.onto, onto);
    // M1：基线一轮 + 候选去重后一轮（不再有 post-merge-baseline / post-merge-config 两轮）。
    assert.equal(status.state.runs.length, 2, `应只有基线 + 候选两轮检查：${status.state.runs.map((x) => x.stage).join(',')}`);
    assert.deepEqual(status.state.runs.map((x) => x.stage), ['baseline', 'post-merge']);
    assert.equal(status.state.runs.some((run) => run.passed === false), false);
    // 状态记录覆盖集合与每项实际命令/超时。
    assert.deepEqual(status.state.candidateCovers.baseline, ['base']);
    assert.deepEqual(status.state.candidateCovers.merged, ['base']);
    assert.equal(status.state.candidateCovers.stage, 'post-merge');
    assert.equal(status.state.candidateCovers.runPassed, true);
    assert.deepEqual(status.state.candidateCovers.executed, [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"', timeoutMs: 600000, covers: ['baseline', 'merged'] }]);
    const postRun = status.state.runs.find((run) => run.stage === 'post-merge');
    assert.ok(postRun, '应有 post-merge 运行');
    assert.deepEqual(postRun.covers, ['baseline', 'merged']);
    assert.equal(postRun.checks.length, 1);
    assert.deepEqual(postRun.checks[0], { name: 'base', cmd: 'node -e "console.log(\'base ok\')"', timeoutMs: 600000, covers: ['baseline', 'merged'] });
    assert.deepEqual(postRun.results[0].covers, ['baseline', 'merged']);
    // 文本 --status 明确覆盖信息。
    const statusText = runTrail(repo, ['merge', 'good', '--status']).stdout;
    assert.match(statusText, /候选检查覆盖：冻结基线 \[base\] · 合并后配置 \[base\] · 阶段 post-merge · 通过/);
    assert.equal(runTrail(repo, ['merge', '--status']).status, 0);

    // 幂等：对同一 slug 重复发起被拒绝且不改 main。
    r = runTrail(repo, ['merge', 'good'], { allowFail: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /已合并/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), mainNow);
    // 已合并的尝试不能 --continue / --abort。
    r = runTrail(repo, ['merge', 'good', '--continue'], { allowFail: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /已经合并成功|已合并/);
    r = runTrail(repo, ['merge', 'good', '--abort'], { allowFail: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /已合并成功|不能撤销/);
    assert.equal(exists(repo, '.trail/worktrees/good'), true, 'abort 不得删已合并的来源 worktree');

    // cleanup 仍按原规则清理已合入的来源 worktree 与分支，保留归档。
    r = runTrail(repo, ['cleanup', 'good']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已清理/);
    assert.equal(exists(repo, '.trail/worktrees/good'), false);
    assert.equal(git(repo, ['branch', '--list', 'trail/good']).stdout.trim(), '');
    assert.ok(findTaskDir(repo, source.id), 'cleanup 后主根归档保留');
  } finally {
    cleanup(repo);
  }
});
