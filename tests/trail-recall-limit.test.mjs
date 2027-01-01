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

test('recall 默认上限 30：.trail 命中超过 10 条时仍返回 knowledgePaths 文档', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const needle = 'RECALL-DEFAULT-NEEDLE';
    for (let i = 0; i < 4; i += 1) {
      const lines = Array.from({ length: 3 }, (_, j) => `row ${j + 5} ${needle}`).join('\n');
      write(repo, `.trail/archive/2026-12/old-${i}/check.md`, `${lines}\n`);
    }
    write(repo, 'docs/note.md', `# Doc\n\nknowledge ${needle}\n`);
    let r = runTrail(repo, ['recall', needle]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /找到 13 条/);
    assert.match(r.stdout, /docs\/note\.md:\d+:/, '默认上限 30 应覆盖到 knowledgePaths 文档');
    r = runTrail(repo, ['recall', needle, '--limit', '5']);
    assert.match(r.stdout, /找到 5 条/);
    assert.doesNotMatch(r.stdout, /docs\/note\.md/);
  } finally {
    cleanup(repo);
  }
});
