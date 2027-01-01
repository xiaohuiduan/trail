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

test('init 不再识别 package.json：五种脚本仍生成空 checks；已有 config 原样保留', () => {
  const repo = makeRepo();
  try {
    write(
      repo,
      'package.json',
      `${JSON.stringify(
        {
          name: 'trail-fixture',
          private: true,
          scripts: {
            'type-check': 'node --check src/app.js',
            typecheck: 'node --check src/app.js',
            lint: 'node --check src/app.js',
            test: 'node -e "console.log(\'tests ok\')"',
            build: 'node --check src/app.js',
          },
        },
        null,
        2,
      )}\n`,
    );
    git(repo, ['add', 'package.json']);
    git(repo, ['commit', '-m', 'chore: add all scripts']);
    let r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stderr);
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.deepEqual(cfg.checks, [], '含五种脚本的 package.json 也不应被识别');
    assert.match(r.stdout, /checks 为空数组/);
    assert.doesNotMatch(r.stdout, /自动识别/);

    // 已有 config 不被覆盖（包括用户手动配置的 checks）
    const custom = { ...cfg, checks: [{ name: 'custom', cmd: 'node --check src/app.js' }], defaultTier: 'deep' };
    write(repo, '.trail/config.json', `${JSON.stringify(custom, null, 2)}\n`);
    r = runInstall(repo, ['--force']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(read(repo, '.trail/config.json')), custom);
  } finally {
    cleanup(repo);
  }
});
