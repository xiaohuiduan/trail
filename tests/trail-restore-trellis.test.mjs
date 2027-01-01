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

test('restore-trellis：冲突拒绝不覆盖，恢复资产/指令块/hooks 且保留 Trail', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--dsh', '--import-trellis', '--target', repo], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const baks = fs.readdirSync(path.join(repo, 'bak')).filter((n) => /^trellis-/.test(n));
    const bakRel = `bak/${baks[0]}`;

    // 原路径被占用 → 拒绝、不改任何文件
    fs.mkdirSync(path.join(repo, '.trellis'), { recursive: true });
    write(repo, '.trellis/conflict.txt', 'keep me\n');
    r = runNode([BIN, 'restore-trellis'], { cwd: repo, allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /恢复被拒绝/);
    assert.ok(exists(repo, '.trellis/conflict.txt'));
    assert.equal(exists(repo, '.zcode/skills/trellis-check'), false, '冲突时不应部分恢复');
    assert.ok(exists(repo, `${bakRel}/.zcode/hooks/session-start.py`));

    fs.rmSync(path.join(repo, '.trellis'), { recursive: true, force: true });
    r = runNode([BIN, 'restore-trellis'], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const p of [
      '.trellis/spec/backend/java-conventions.md',
      '.zcode/skills/trellis-check/SKILL.md',
      '.zcode/agents/trellis-check.md',
      '.zcode/commands/trellis/continue.md',
      '.zcode/hooks/session-start.py',
    ]) {
      assert.ok(exists(repo, p), `restore missing ${p}`);
    }
    const agents = read(repo, 'AGENTS.md');
    assert.match(agents, /TRELLIS:START/);
    assert.match(agents, /TRAIL:START/);
    assert.equal((agents.match(/TRELLIS:START/g) || []).length, 2, 'two AGENTS trellis blocks restored');
    const claude = read(repo, 'CLAUDE.md');
    assert.match(claude, /TRELLIS:START/);
    assert.match(claude, /Claude outside\./);
    const zc = JSON.parse(read(repo, '.zcode/config.json'));
    const zcText = JSON.stringify(zc);
    assert.match(zcText, /session-start\.py/);
    assert.match(zcText, /echo keep-me/);
    assert.doesNotMatch(zcText, /zcode-hook\.mjs/);
    assert.ok(exists(repo, '.trail/trail.mjs'));
    assert.ok(exists(repo, `${bakRel}/MANIFEST.json`));
    // 幂等重试：已恢复时再调用不应报错（备份源已空、目标已在 → alreadyRestored）
    r = runNode([BIN, 'restore-trellis'], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已恢复 Trellis：0 项资产/);
  } finally {
    cleanup(repo);
  }
});
