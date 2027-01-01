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

test('AC 证据格为空被拒；Standard fix 无 RED 只给警告', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    write(repo, 'dirty.txt', 'wip\n');
    runTrail(repo, ['new', 'evidence-demo', '--title', '证据检查', '--allow-dirty']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id, {
      rows: [
        ['AC-1', 'pass', ''],
        ['AC-2', 'pass', 'type-check + test exit 0（evidence.md Run 1）'],
      ],
    });
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /AC-1 缺少有效证据/);

    writeCheck(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'fix']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /收尾提醒/);
    assert.match(r.stdout, /没有 RED 证据/);
    assert.match(r.stdout, /任务开始时工作区已有未提交改动/);
    assert.match(r.stdout, /dirty\.txt/);
  } finally {
    cleanup(repo);
  }
});
