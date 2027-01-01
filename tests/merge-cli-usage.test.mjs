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

test('merge 只能在主工作树运行；参数错误、未知状态、已合并/空 checks 等帮助与可见行为同步', () => {
  const repo = makeBase();
  try {
    const source = newSourceTask(repo, 'mainonly', { content: 'mainonly payload\n' });
    const wt = path.join(repo, source.rel);
    // 在 linked worktree 内运行 merge：拒绝并给出主工作树路径，不改任何分支/候选。
    const beforeMain = git(repo, ['rev-parse', 'main']).stdout.trim();
    const beforeSource = git(repo, ['rev-parse', 'trail/mainonly']).stdout.trim();
    let r = runTrail(wt, ['merge', 'mainonly'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /只能在主工作树运行/);
    assert.ok(r.stderr.includes(repo), '错误应指出主工作树');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), beforeMain);
    assert.equal(git(repo, ['rev-parse', 'trail/mainonly']).stdout.trim(), beforeSource);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'trail-merge', 'worktree')), false);

    // 参数错误：缺失 slug、多个动作、多个 slug、非法 slug、--json 非 status。
    for (const args of [
      ['merge'],
      ['merge', 'mainonly', '--continue', '--abort'],
      ['merge', 'mainonly', 'extra'],
      ['merge', 'Bad/Slug'],
      ['merge', 'mainonly', '--json'],
    ]) {
      r = runTrail(repo, args, { allowFail: true });
      assert.equal(r.status, 2, `参数错误应以退出码 2 结束：${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
    }
    // 没有进行中尝试时：--continue/--abort 行为与提示。
    r = runTrail(repo, ['merge', 'mainonly', '--continue'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /没有进行中的合并尝试/);
    r = runTrail(repo, ['merge', 'mainonly', '--abort']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /没有进行中的合并尝试/);
    // --status 无状态时只读不写。
    r = runTrail(repo, ['merge', 'mainonly', '--status', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).active, false);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'trail-merge', 'state.json')), false);

    // 帮助：完整覆盖文档化行为，CLI 帮助与 merge --help、README 同步；bin 帮助也可用。
    const help = runTrail(repo, ['merge', '--help']).stdout;
    for (const phrase of [
      'trail merge <slug> [--continue | --abort | --status [--json]]',
      '只在主工作树运行',
      '隔离 worktree',
      '基线检查',
      '试合并',
      '合并后配置检查',
      'git merge --ff-only',
      '--continue',
      '--abort',
      '--status',
      'trail-merge/worktree',
      '不自动选择 ours/theirs',
      '删除/跳过/放宽',
      'O_EXCL',
      '过期锁',
      'trail cleanup',
    ]) {
      assert.ok(help.includes(phrase), `merge --help 缺少：${phrase}`);
    }
    const mainHelp = runTrail(repo, ['--help']).stdout;
    assert.match(mainHelp, /merge <slug> \[--continue \| --abort \| --status \[--json\]\]/);
    assert.match(mainHelp, /git merge --ff-only/);
    assert.match(mainHelp, /trail merge --help/);
    const binHelp = runNode([BIN, '--help'], { cwd: repo }).stdout;
    assert.match(binHelp, /trail merge <slug> \[--continue \| --abort \| --status \[--json\]\]/);
    assert.match(binHelp, /隔离 worktree/);
    const readme = read(KIT, 'README.md');
    assert.match(readme, /trail merge <slug>/);
    assert.match(readme, /--continue/);
    assert.match(readme, /--abort/);
    assert.match(readme, /git merge --ff-only/);
    assert.match(readme, /trail-merge\/worktree|隔离 worktree/);
    assert.match(readme, /不自动选择 ours\/theirs/);
    assert.match(readme, /安全合并与清理/);
    assert.match(readme, /成功或 `--abort` 后删隔离区|成功或 --abort/);
  } finally {
    cleanup(repo);
  }
});
