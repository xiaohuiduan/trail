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

test('voice-examples 作为用户文件安装：首次创建，改过仍保留', () => {
  const repo = makeRepo();
  try {
    let r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(exists(repo, '.trail/voice-examples.md'), true);
    assert.equal(
      read(repo, '.trail/voice-examples.md'),
      read(repo, '.trail/templates/voice-examples.md'),
      '首次安装的 voice-examples.md 应与模板一致',
    );
    assert.match(r.stdout, /\.trail\/voice-examples\.md：创建/);
    write(repo, '.trail/voice-examples.md', '# 我的例子\n\n只留我自己的写法。\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\.trail\/voice-examples\.md：保留/);
    assert.equal(read(repo, '.trail/voice-examples.md'), '# 我的例子\n\n只留我自己的写法。\n');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '重装不应覆盖改过的 voice-examples');
  } finally {
    cleanup(repo);
  }
});
