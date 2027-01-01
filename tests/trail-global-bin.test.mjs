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

test('全局 trail 命令：版本/help、init --dsh、子目录转发、幂等、拒绝 --init 入口别名', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    const pkg = JSON.parse(read(KIT, 'package.json'));
    assert.equal(pkg.bin.trail, 'bin/trail.mjs');
    assert.notEqual(pkg.private, true);
    assert.equal(pkg.publishConfig.registry, 'https://registry.npmjs.org/');
    assert.equal(pkg.publishConfig.access, 'public');
    for (const p of ['.trail/templates/', '.agents/skills/', '.zcode/commands/', 'bin/', 'install.mjs']) {
      assert.ok(pkg.files.includes(p), `package.json files missing ${p}`);
    }
    let r = runNode([BIN, '--version'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/);
    r = runNode([BIN, '--help'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /trail init/);
    assert.match(r.stdout, /restore-trellis/);
    assert.match(r.stdout, /trail new/);
    assert.match(r.stdout, /trail next/);

    // 从子目录跑 init：缺省目标应是当前 git 仓库根
    r = runNode([BIN, 'init', '--dsh'], { cwd: path.join(repo, 'src') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(exists(repo, '.trail/trail.mjs'));
    assert.ok(exists(repo, '.trail/templates/progress.md'));
    for (const s of ['trail-think', 'trail-review', 'trail-debug']) assert.ok(exists(repo, `.agents/skills/${s}/SKILL.md`));
    assert.match(read(repo, 'AGENTS.md'), /<!-- TRAIL:START -->/);
    const zc = exists(repo, '.zcode/config.json') ? read(repo, '.zcode/config.json') : '';
    assert.doesNotMatch(zc, /zcode-hook\.mjs/, '--dsh 不应写 ZCode hooks');

    r = runNode([BIN, 'resume'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /续接卡/);
    r = runNode([BIN, 'next'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /下一步：idle/);
    r = runNode([BIN, 'status'], { cwd: path.join(repo, 'src') });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Trail \d+\.\d+\.\d+/);
    assert.match(r.stdout, /活跃任务/);

    // 幂等：再 init 一次不复制/覆盖
    r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /复制 0 · 升级 0 · 覆盖 0/);

    // 已删除的入口别名 `trail --init` 被拒绝，不写任何文件。
    r = runNode([BIN, '--init', 'dsh', '--target', repo2], { cwd: repo2, allowFail: true });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /不再支持 trail --init/);
    assert.equal(exists(repo2, '.trail'), false, 'trail --init 不应写任何文件');
    r = runNode([BIN, '--init', '--dsh', '--target', repo2], { cwd: repo2, allowFail: true });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(exists(repo2, '.trail'), false, 'trail --init --dsh 不应写任何文件');
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});
