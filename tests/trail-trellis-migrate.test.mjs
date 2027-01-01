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

test('Trellis 迁移备份与导入转换：--dsh --import-trellis', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--dsh', '--import-trellis', '--target', repo], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /检测到 Trellis 资产/);
    assert.match(r.stdout, /Trellis 迁移摘要/);

    for (const p of [
      '.trellis',
      '.zcode/skills/trellis-check',
      '.zcode/agents/trellis-check.md',
      '.zcode/commands/trellis',
      '.zcode/hooks/session-start.py',
    ]) {
      assert.equal(exists(repo, p), false, `should be moved: ${p}`);
    }
    assert.ok(exists(repo, '.zcode/hooks/keep.py'), 'non-trellis hook file kept');
    const zc = JSON.parse(read(repo, '.zcode/config.json'));
    assert.match(JSON.stringify(zc), /echo keep-me/);
    assert.doesNotMatch(JSON.stringify(zc), /trellis|session-start\.py|zcode-hook\.mjs/i);
    const agents = read(repo, 'AGENTS.md');
    assert.doesNotMatch(agents, /TRELLIS:START/);
    assert.match(agents, /Keep outside text\./);
    assert.match(agents, /TRAIL:START/);
    const claude = read(repo, 'CLAUDE.md');
    assert.doesNotMatch(claude, /TRELLIS:START/);
    assert.match(claude, /Claude outside\./);

    const baks = fs.readdirSync(path.join(repo, 'bak')).filter((n) => /^trellis-/.test(n));
    assert.equal(baks.length, 1);
    const backupRel = `bak/${baks[0]}`;
    for (const p of [
      `${backupRel}/.trellis/spec/backend/java-conventions.md`,
      `${backupRel}/.zcode/hooks/session-start.py`,
      `${backupRel}/AGENTS.md`,
      `${backupRel}/CLAUDE.md`,
      `${backupRel}/.zcode/config.json`,
      `${backupRel}/MANIFEST.json`,
      `${backupRel}/RESTORE.md`,
    ]) {
      assert.ok(exists(repo, p), `backup missing ${p}`);
    }
    assert.match(read(repo, `${backupRel}/AGENTS.md`), /TRELLIS:START/);
    assert.match(read(repo, `${backupRel}/CLAUDE.md`), /TRELLIS:START/);
    assert.match(read(repo, `${backupRel}/.zcode/config.json`), /session-start\.py/);
    const manifest = JSON.parse(read(repo, `${backupRel}/MANIFEST.json`));
    assert.equal(manifest.status, 'complete');
    assert.match(read(repo, '.zcode/hooks/keep.py'), /keep/);
    const ignoreRes = git(repo, ['check-ignore', '-q', `${backupRel}/`], { allowFail: true });
    assert.equal(ignoreRes.status, 0, 'backup dir must be git-ignored');
    assert.doesNotMatch(git(repo, ['status', '--short']).stdout, new RegExp(`^\\?\\? ${backupRel}`, 'm'));

    const imported = '.trail/imported/trellis';
    for (const p of [
      `${imported}/IMPORT.md`,
      `${imported}/TASKS.md`,
      `${imported}/spec/backend/java-conventions.md`,
      `${imported}/workspace/maintainer/journal-1.md`,
      `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/prd.md`,
      `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/CONTEXT.md`,
      `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/task.json`,
      `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/check.jsonl`,
      `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/implement.jsonl`,
    ]) {
      assert.ok(exists(repo, p), `imported missing ${p}`);
    }
    assert.equal(exists(repo, `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/models`), false);
    assert.equal(exists(repo, `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/models`), false);
    const tasksMd = read(repo, `${imported}/TASKS.md`);
    assert.match(tasksMd, /问答日志落库/);
    assert.match(tasksMd, /completed/);
    assert.match(tasksMd, /abc1234/);
    const contextMd = read(repo, `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/CONTEXT.md`);
    assert.match(contextMd, /检查工程规范/);
    assert.match(contextMd, /核对 AC/);
    assert.match(read(repo, `${imported}/IMPORT.md`), /识别说明/);

    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.ok(cfg.knowledgePaths.includes(imported));
    assert.match(read(repo, '.trail/INDEX.md'), /\.trail\/imported\/trellis/);

    r = runNode([BIN, 'recall', '问答日志'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\.trail\\imported\\trellis\\TASKS\.md|\.trail\/imported\/trellis\/TASKS\.md/);
    assert.match(r.stdout, /prd\.md/);
    r = runNode([BIN, 'recall', '检查工程规范'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTEXT\.md/);
    r = runNode([BIN, 'recall', 'skip-too-big'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /未找到/);
    r = runNode([BIN, 'status'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /活跃任务/);
    assert.doesNotMatch(r.stdout, /qa-ask-log/);
    r = runNode([BIN, 'resume'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /暂无 Trail 记录/);
  } finally {
    cleanup(repo);
  }
});
