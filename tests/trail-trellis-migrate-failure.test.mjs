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

test('迁移中途失败仍增量写 MANIFEST/RESTORE，并可用 restore 恢复已移动资产', () => {
  const repo = makeTrellisRepo();
  try {
    const detection = detectTrellis(repo);
    // 构造必然失败：blocker 是文件，无法作为 blocker/AGENTS.md 的父目录（发生在资产移动之后）
    write(repo, 'blocker', 'not a directory\n');
    detection.agentsBlocks.push({ file: 'blocker/AGENTS.md', block: '<!-- TRELLIS:START -->\nX\n<!-- TRELLIS:END -->' });
    let err = null;
    try {
      migrateTrellis(repo, detection, {});
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'migrate should fail on invalid agents block path');
    assert.ok(err.backupDir, 'error carries backupDir');
    const baks = fs.readdirSync(path.join(repo, 'bak')).filter((n) => /^trellis-/.test(n));
    assert.equal(baks.length, 1);
    const backupDir = path.join(repo, 'bak', baks[0]);
    const mf = JSON.parse(fs.readFileSync(path.join(backupDir, 'MANIFEST.json'), 'utf8'));
    assert.equal(mf.status, 'failed');
    assert.ok(mf.error);
    assert.ok(mf.moved.some((m) => m.from === '.trellis'));
    assert.ok(fs.existsSync(path.join(backupDir, 'RESTORE.md')));
    assert.equal(exists(repo, '.trellis'), false, 'asset moved before failure');

    const res = restoreTrellis(repo, 'bak/' + baks[0]);
    assert.ok(res.moved >= 1);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'), 'restore recovers moved assets');
    assert.ok(exists(repo, '.zcode/skills/trellis-check/SKILL.md'));
  } finally {
    cleanup(repo);
  }
});
