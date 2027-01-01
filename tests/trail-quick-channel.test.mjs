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

test('Quick 通道：journal + 单 commit、无任务卷宗；缺 --verify 被拒', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, [
      'close', '--quick',
      '--title', '按钮文案改为保存',
      '--why', '与设计稿一致，减少歧义',
      '--what', '改 src/app.js 的文案常量',
      '--verify', 'npm test — exit 0',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Quick 已收尾：按钮文案改为保存/);
    assert.match(r.stdout, /提交：\w{7} · chore: 按钮文案改为保存 \[q-\d{8}-\d{6}\]/);
    const subject = git(repo, ['log', '-1', '--format=%s']).stdout.trim();
    assert.match(subject, /^chore: 按钮文案改为保存 \[q-\d{8}-\d{6}\]$/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    const jtext = fs.readFileSync(journalPath(repo), 'utf8');
    assert.match(jtext, /· quick · 按钮文案改为保存/);
    assert.match(jtext, /做了什么：改 src\/app\.js 的文案常量/);
    assert.match(jtext, /为什么：与设计稿一致，减少歧义/);
    assert.match(jtext, /验证：npm test — exit 0/);
    assert.match(jtext, /坑：无/);
    assert.match(jtext, /编号：`q-\d{8}-\d{6}`/);
    assert.match(jtext, /提交：本次提交（消息含 \[q-/);
    // 没有任务卷宗
    assert.deepEqual(fs.readdirSync(path.join(repo, '.trail', 'tasks')), []);
    assert.equal(exists(repo, '.trail/archive') ? fs.readdirSync(path.join(repo, '.trail', 'archive')).length : 0, 0);
    // resume 能带回最近 Quick
    r = runTrail(repo, ['resume']);
    assert.match(r.stdout, /最近记录/);
    assert.match(r.stdout, /quick · 按钮文案改为保存/);
    assert.match(r.stdout, /做了什么：改 src\/app\.js 的文案常量/);
    // 缺 --verify 被拒，且不写 journal、不提交
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['close', '--quick', '--title', 'x', '--why', 'y', '--what', 'z'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Quick 需要 --verify/);
    assert.equal((fs.readFileSync(journalPath(repo), 'utf8').match(/· quick ·/g) || []).length, 1);
  } finally {
    cleanup(repo);
  }
});
