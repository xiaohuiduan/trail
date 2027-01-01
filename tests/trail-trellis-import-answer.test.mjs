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

test('Trellis 导入询问解析：空串/肯定答案导入，n/no/否/0 不导入', () => {
  for (const answer of ['', '   ', 'y', 'Y', 'yes', 'YES', '是', 'maybe']) {
    assert.equal(parseImportAnswer(answer), true, `${JSON.stringify(answer)} 应默认导入`);
  }
  for (const answer of ['n', 'N', 'no', 'NO', '否', '0', ' no ']) {
    assert.equal(parseImportAnswer(answer), false, `${JSON.stringify(answer)} 不应导入`);
  }
});
