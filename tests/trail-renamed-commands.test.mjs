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

test('改名：finish 未注册、checkpoint 只接受 finish 阶段；help/resume/hook 用新名', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    let r = runTrail(repo, ['finish', id], { allowFail: true });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /未知命令：finish/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '旧 finish 不应归档');

    r = runTrail(repo, ['checkpoint', id, '--stage', 'wrap'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--stage 只能是 think \/ build \/ check \/ finish/);
    r = runTrail(repo, ['checkpoint', id, '--stage', 'finish', '--next', '等 review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/state.md`), /stage: "finish"/);

    r = runTrail(repo, ['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /close \[id\]/);
    assert.match(r.stdout, /--stage think\|build\|check\|finish/);
    assert.match(r.stdout, /trail next 只读/);
    assert.match(r.stdout, /共享技能 10 个/);
    assert.doesNotMatch(r.stdout, /trail finish|trail-wrap|--stage[^\n]*wrap/);
    assert.doesNotMatch(r.stdout, /\n\s+finish \[id\]/);

    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /阶段：finish/);
    assert.doesNotMatch(r.stdout, /trail-wrap|trail finish/);
    const ctx = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.match(ctx, /建议：trail-check/);
    assert.doesNotMatch(ctx, /trail-wrap|trail finish/);
  } finally {
    cleanup(repo);
  }
});
