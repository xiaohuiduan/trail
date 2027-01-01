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

test('verify 失败快停：默认不跑后续检查并记 skipped；--all 跑全；--red 语义保持', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    cfg.checks = [
      { name: 'alpha-fail', cmd: 'node check-fail.js' },
      { name: 'beta-marker', cmd: 'node check-marker.js' },
    ];
    write(repo, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    write(repo, 'check-fail.js', 'process.exit(1);\n');
    write(repo, 'check-marker.js', "import fs from 'node:fs'; fs.writeFileSync('beta-ran.txt', 'yes');\n");

    let r = runTrail(repo, ['verify'], { allowFail: true });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /失败 alpha-fail/);
    assert.match(r.stdout, /失败快停：未运行 beta-marker/);
    assert.equal(exists(repo, 'beta-ran.txt'), false, '默认失败快停不应执行后续检查');
    let ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'fail');
    assert.deepEqual(ev.skippedChecks, ['beta-marker']);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail']);

    r = runTrail(repo, ['verify', '--all'], { allowFail: true });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /通过 beta-marker/);
    assert.equal(exists(repo, 'beta-ran.txt'), true, '--all 应执行后续检查');
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'fail');
    assert.equal(ev.skippedChecks, undefined);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail', 'beta-marker']);

    write(repo, 'check-fail.js', 'process.exit(0);\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'pass');
    assert.equal(ev.skippedChecks, undefined);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail', 'beta-marker']);

    // --red 默认同样快停；全过时仍跑全并给 unexpected-pass。
    write(repo, 'check-fail.js', 'process.exit(1);\n');
    r = runTrail(repo, ['verify', '--red']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'red');
    assert.deepEqual(ev.skippedChecks, ['beta-marker']);

    write(repo, 'check-fail.js', 'process.exit(0);\n');
    r = runTrail(repo, ['verify', '--red'], { allowFail: true });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /unexpected-pass/);
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'unexpected-pass');
    assert.equal(ev.skippedChecks, undefined);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail', 'beta-marker']);
  } finally {
    cleanup(repo);
  }
});
