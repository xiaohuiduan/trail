import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  KIT,
  makeRepo,
  makeTrellisRepo,
  installRepo,
  cleanup,
  runTrail,
  runInstall,
  runNode,
  git,
  write,
  append,
  read,
  exists,
  findTaskDir,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  writeReview,
  writeDesignPlan,
  prepareApprovedStandard,
} from './helpers.mjs';
import { detectTrellis, migrateTrellis, restoreTrellis, movePath, parseImportAnswer } from '../.trail/lib/trellis-migrate.mjs';
import { computeFingerprints } from '../.trail/lib/git.mjs';
import { journalPath, latestEvidence, hook, BIN } from './trail.helpers.mjs';

test('脏工作区保护：默认拒绝、--worktree 独立工作树、--allow-dirty 留痕', () => {
  const repo = makeRepo();
  const dirtyRepo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    write(repo, 'dirty.txt', 'wip\n');
    let r = runTrail(repo, ['new', 'dirty-deny', '--title', '脏树守卫'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未提交改动/);
    assert.match(r.stderr, /--worktree/);
    assert.match(r.stderr, /--allow-dirty/);

    // 非法档位要在建 worktree 之前被拒，不留下孤儿 worktree/分支
    r = runTrail(repo, ['new', 'bad-tier', '--title', '坏档位', '--tier', 'foo', '--worktree'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'worktrees', 'bad-tier')), false);
    assert.equal(git(repo, ['branch', '--list', 'trail/bad-tier']).stdout.trim(), '');

    // HEAD 未提交 .trail 时也要在建 worktree 前拒绝
    const repoNoCommit = makeRepo();
    try {
      installRepo(repoNoCommit, { extra: ['--dsh', '--zcode'], commit: false });
      r = runTrail(repoNoCommit, ['new', 'wt-uncommitted', '--title', '未提交安装', '--worktree'], { allowFail: true });
      assert.equal(r.status, 1);
      assert.equal(fs.existsSync(path.join(repoNoCommit, '.trail', 'worktrees', 'wt-uncommitted')), false);
      assert.equal(git(repoNoCommit, ['branch', '--list', 'trail/wt-uncommitted']).stdout.trim(), '');
    } finally {
      cleanup(repoNoCommit);
    }

    r = runTrail(repo, ['new', 'wt-demo', '--title', '工作树演示', '--worktree']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /worktree：/);
    assert.match(r.stdout, /trail\/wt-demo/);
    const wt = path.join(repo, '.trail', 'worktrees', 'wt-demo');
    assert.ok(fs.existsSync(wt));
    const wtId = activeTaskId(wt);
    assert.ok(wtId.endsWith('-wt-demo'));
    const mainTaskDirs = fs
      .readdirSync(path.join(repo, '.trail', 'tasks'), { withFileTypes: true })
      .filter((e) => e.isDirectory());
    assert.equal(mainTaskDirs.length, 0, 'worktree 任务不应建在主工作区');
    const rr = runTrail(wt, ['resume']);
    assert.equal(rr.status, 0, rr.stderr);
    assert.match(rr.stdout, new RegExp(wtId));
    assert.match(git(repo, ['worktree', 'list']).stdout, /trail\/wt-demo/);
    assert.match(git(wt, ['branch', '--show-current']).stdout.trim(), /^trail\/wt-demo$/);
    const status = git(repo, ['status', '--short']).stdout;
    assert.match(status, /\?\? dirty\.txt/);
    assert.doesNotMatch(status, /worktrees/);

    // 多工作区并行：其他 worktree 有活跃任务不阻止主根新建（主根本地无活跃任务）；--allow-dirty 记录 dirty_at_start。
    r = runTrail(repo, ['new', 'dirty-ok', '--title', '允许脏树', '--allow-dirty']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const mainDid = activeTaskId(repo);
    assert.ok(mainDid.endsWith('-dirty-ok'));
    assert.match(read(repo, `.trail/tasks/${mainDid}/state.md`), /dirty_at_start: "dirty\.txt"/);
    installRepo(dirtyRepo, { extra: ['--dsh', '--zcode'] });
    write(dirtyRepo, 'dirty.txt', 'wip\n');
    r = runTrail(dirtyRepo, ['new', 'dirty-ok', '--title', '允许脏树', '--allow-dirty']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const did = activeTaskId(dirtyRepo);
    assert.ok(did.endsWith('-dirty-ok'));
    assert.match(read(dirtyRepo, `.trail/tasks/${did}/state.md`), /dirty_at_start: "dirty\.txt"/);
  } finally {
    cleanup(repo);
    cleanup(dirtyRepo);
  }
});
