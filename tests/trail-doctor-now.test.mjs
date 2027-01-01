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

test('doctor 不把未生成的本地 NOW.md 当记录缺失；首次写入会重新生成', () => {
  const repo = makeRepo({ install: true });
  try {
    fs.rmSync(path.join(repo, '.trail', 'NOW.md'));
    let r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /记录骨架[^\n]*NOW\.md 是本地生成记录，尚未生成/);
    assert.equal(exists(repo, '.trail/NOW.md'), false, 'doctor 只读，不生成 NOW.md');
    r = runTrail(repo, ['close', '--quick', '--title', '体检', '--why', '验证 NOW 首次写入', '--what', '本地生成记录', '--verify', 'doctor pass', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(exists(repo, '.trail/NOW.md'), true, '首次写入应重新生成本地 NOW.md');
  } finally {
    cleanup(repo);
  }
});
