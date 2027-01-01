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

test('verify --red：unexpected-pass 退出 1；记录 logSha256/tail；Deep fix 无 RED 拒绝、有 RED 通过', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'deep-fix', '--title', '深修演示', '--tier', 'deep']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    runTrail(repo, ['approve', id, '--note', '设计可以']);
    write(repo, 'src/app.js', 'const answer = 42;\n');

    let r = runTrail(repo, ['verify', '--red', '--cmd', 'node -e "process.exit(0)"'], { allowFail: true });
    assert.equal(r.status, 1);
    let ev = read(repo, `.trail/tasks/${id}/evidence.md`);
    assert.match(ev, /"mode":"red"/);
    assert.match(ev, /"result":"unexpected-pass"/);
    assert.match(ev, /"logSha256":"[0-9a-f]{64}"/);
    assert.match(ev, /"tail":/);

    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    writeReview(repo, id);

    r = runTrail(repo, ['close', id, '--type', 'fix'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /RED 证据/);

    r = runTrail(repo, ['verify', '--red', '--cmd', 'node -e "process.exit(1)"']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/evidence.md`), /"result":"red"/);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    // 新证据 Run 4：检查回执与评审目标都要更新；旧评审不能沿用。
    writeCheck(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeReview(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'fix']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
  } finally {
    cleanup(repo);
  }
});
