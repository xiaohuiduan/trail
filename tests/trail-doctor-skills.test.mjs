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

test('doctor 按 10 个技能核对，缺少 trail-continue 或 trail-gotchas 技能/薄命令即失败/警告', () => {
  const repo = makeRepo({ install: true });
  try {
    fs.rmSync(path.join(repo, '.agents', 'skills', 'trail-gotchas'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, '.zcode', 'commands', 'trail-gotchas.md'));
    fs.rmSync(path.join(repo, '.agents', 'skills', 'trail-continue'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, '.zcode', 'commands', 'trail-continue.md'));
    const r = runTrail(repo, ['doctor'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /共享技能[^\n]*缺少：(?:trail-continue、trail-gotchas|trail-gotchas、trail-continue)/);
    assert.match(r.stdout, /ZCode 命令[^\n]*缺少 (?:trail-continue、trail-gotchas|trail-gotchas、trail-continue)/);
  } finally {
    cleanup(repo);
  }
});
