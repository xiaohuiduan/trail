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

test('ZCode 三个子代理定义：安装齐全、doctor 核对、缺失时警告', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    for (const name of ['trail-builder', 'trail-checker', 'trail-reviewer']) {
      const text = read(repo, `.zcode/agents/${name}.md`);
      assert.match(text, new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`));
      assert.match(text, /description:/);
    }
    const manifest = JSON.parse(read(repo, '.trail/.install-manifest.json'));
    for (const name of ['trail-builder', 'trail-checker', 'trail-reviewer']) {
      assert.ok(manifest.files[`.zcode/agents/${name}.md`], `manifest missing ${name}`);
    }
    let r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ZCode 子代理 — 3 个定义存在/);
    fs.unlinkSync(path.join(repo, '.zcode', 'agents', 'trail-checker.md'));
    r = runTrail(repo, ['doctor'], { allowFail: true });
    assert.match(r.stdout, /ZCode 子代理 — 缺少 trail-checker/);
  } finally {
    cleanup(repo);
  }
});
