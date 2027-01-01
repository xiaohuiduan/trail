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

export function journalPath(repo) {
  const dir = path.join(repo, '.trail', 'journal');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  assert.equal(files.length, 1, `expected one journal file, got ${files.join(',')}`);
  return path.join(dir, files[0]);
}

export function latestEvidence(repo, id) {
  const text = read(repo, `.trail/tasks/${id}/evidence.md`);
  const line = text.split(/\r?\n/).filter((l) => l.startsWith('<!-- trail-evidence ')).pop();
  assert.ok(line, 'evidence.md 缺少机器行');
  return JSON.parse(line.slice('<!-- trail-evidence '.length, -' -->'.length));
}

export function hook(repo, event) {
  const r = runNode([path.join(repo, '.trail', 'zcode-hook.mjs')], {
    cwd: repo,
    input: JSON.stringify({ hook_event_name: event, cwd: repo, session_id: 'test-session' }),
  });
  assert.equal(r.status, 0);
  return r.stdout;
}

export const BIN = path.join(KIT, 'bin', 'trail.mjs');
