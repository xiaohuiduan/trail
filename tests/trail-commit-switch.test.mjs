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

test('提交开关：--no-commit 归档不提交；config.commit=false 默认不提交；--commit 覆盖且与 --no-commit 互斥', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    const headBefore = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    // 互斥参数在归档前拒绝任务，保持活跃且不产生提交。
    r = runTrail(repo, ['close', id, '--commit', '--no-commit'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--commit 与 --no-commit 不能同时使用/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '参数错误不应归档');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);

    // --no-commit：照常校验、归档、写 journal，但不产生新 commit；工作区保留改动可手动提交。
    r = runTrail(repo, ['close', id, '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(r.stdout, /未提交/);
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, '--no-commit 不应改变 HEAD');
    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`), '任务应已归档');
    assert.equal(exists(repo, `.trail/tasks/${id}`), false);
    assert.match(fs.readFileSync(journalPath(repo), 'utf8'), new RegExp(id));
    let status = git(repo, ['status', '--porcelain']).stdout;
    assert.match(status, /src\/app\.js/);
    assert.match(status, /\.trail\/archive\//);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', `chore: manual commit ${id}`]);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }

  // config.commit=false 关闭默认提交；--commit 显式覆盖配置；Quick 同样走该开关。
  const repo2 = makeRepo();
  try {
    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    const head0 = git(repo2, ['rev-parse', 'HEAD']).stdout.trim();
    const cfg = JSON.parse(read(repo2, '.trail/config.json'));
    cfg.commit = false;
    write(repo2, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    write(repo2, 'src/app.js', 'const answer = 43;\n');
    let r = runTrail(repo2, [
      'close', '--quick', '--title', '关闭默认提交', '--why', '验证配置提交开关', '--what', '改 src/app.js 的 answer', '--verify', 'node --check src/app.js',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /未提交/);
    assert.equal(git(repo2, ['rev-parse', 'HEAD']).stdout.trim(), head0, 'config.commit=false 不应自动提交');
    assert.match(git(repo2, ['status', '--porcelain']).stdout, /src\/app\.js/);

    write(repo2, 'src/app.js', 'const answer = 44;\n');
    r = runTrail(repo2, [
      'close', '--quick', '--commit', '--title', '覆盖配置提交', '--why', '验证 --commit 覆盖', '--what', '改 src/app.js 的 answer 到 44', '--verify', 'node --check src/app.js',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /提交：/);
    assert.notEqual(git(repo2, ['rev-parse', 'HEAD']).stdout.trim(), head0, '--commit 应覆盖 config.commit=false');
    assert.equal(git(repo2, ['status', '--porcelain']).stdout.trim(), '');
    const subject = git(repo2, ['log', '-1', '--format=%s']).stdout.trim();
    assert.match(subject, /^chore: 覆盖配置提交 \[q-\d{8}-\d{6}(?:-\d+)?\]$/);
  } finally {
    cleanup(repo2);
  }
});
