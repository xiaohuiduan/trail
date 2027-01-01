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

test('init --zcode --no-import-trellis：写 ZCode hooks、不导入、清理 Trellis hooks', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--zcode', '--no-import-trellis', '--bak-dir', 'custom-bak', '--target', repo], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /导入：否/);
    assert.equal(exists(repo, '.trellis'), false);
    assert.equal(exists(repo, '.trail/imported/trellis'), false);
    const customBaks = fs.readdirSync(path.join(repo, 'custom-bak')).filter((n) => /^trellis-/.test(n));
    assert.equal(customBaks.length, 1);
    assert.equal(git(repo, ['check-ignore', '-q', `custom-bak/${customBaks[0]}/`], { allowFail: true }).status, 0);
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.equal(cfg.knowledgePaths.includes('.trail/imported/trellis'), false);
    const zc = JSON.parse(read(repo, '.zcode/config.json'));
    const zcText = JSON.stringify(zc);
    assert.match(zcText, /zcode-hook\.mjs/);
    assert.match(zcText, /echo keep-me/);
    assert.doesNotMatch(zcText, /session-start\.py/);
    const agents = read(repo, 'AGENTS.md');
    assert.doesNotMatch(agents, /TRELLIS:START/);
    assert.match(agents, /TRAIL:START/);
  } finally {
    cleanup(repo);
  }
});
