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

test('Trellis 检测与询问：非 TTY 零改动、dry-run 不写、--keep-trellis 共存', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: KIT, allowFail: true });
    assert.equal(r.status, 2);
    assert.match(r.stdout, /非交互环境/);
    assert.match(r.stdout, /--import-trellis/);
    assert.match(r.stdout, /--no-import-trellis/);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'));
    assert.equal(exists(repo, '.trail/templates/brief.md'), false);
    assert.equal(exists(repo, 'bak'), false);
    assert.match(read(repo, 'AGENTS.md'), /TRELLIS:START/);

    r = runNode([BIN, 'init', '--dsh', '--target', repo, '--dry-run'], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /dry-run/);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'));
    assert.equal(exists(repo, '.trail/templates/brief.md'), false);
    assert.equal(exists(repo, 'bak'), false);

    r = runNode([BIN, 'init', '--dsh', '--target', repo, '--keep-trellis'], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'));
    assert.ok(exists(repo, '.trail/templates/brief.md'));
    assert.equal(exists(repo, 'bak'), false);
    const agents = read(repo, 'AGENTS.md');
    assert.match(agents, /TRELLIS:START/);
    assert.match(agents, /TRAIL:START/);
    assert.match(read(repo, '.zcode/config.json'), /session-start\.py/);

    // 只有 Trellis 指令块、没有 .trellis 目录：--import-trellis 不应失败
    const onlyBlock = makeRepo();
    try {
      write(onlyBlock, 'AGENTS.md', '<!-- TRELLIS:START -->\n# Trellis only block\n<!-- TRELLIS:END -->\n\nKeep block-only.\n');
      git(onlyBlock, ['add', 'AGENTS.md']);
      git(onlyBlock, ['commit', '-m', 'chore: trellis block only']);
      r = runNode([BIN, 'init', '--dsh', '--import-trellis', '--target', onlyBlock], { cwd: KIT });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /没有 \.trellis 文档|跳过导入/);
      assert.equal(exists(onlyBlock, '.trail/imported/trellis'), false);
      assert.equal(exists(onlyBlock, '.trellis'), false);
    } finally {
      cleanup(onlyBlock);
    }
  } finally {
    cleanup(repo);
  }
});
