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

test('B2/B3 面包屑带动作、截断原因与人读备注；无活跃时钩子静默或短空闲卡，完整 resume 不缩短', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    assert.equal(hook(repo, 'SessionStart'), '', '无历史时 SessionStart 应静默');
    assert.equal(hook(repo, 'UserPromptSubmit'), '');
    const id = prepareApprovedStandard(repo);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 正常面包屑：带刚算出的 action、原因、是否需要人与人读备注，不再要求先运行 next。
    let crumb = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.match(crumb, /^\[trail\] 活跃任务 /);
    assert.match(crumb, new RegExp(id));
    assert.match(crumb, /建议：trail-build（无需人）：已批准且阶段为 build（standard）/);
    assert.ok(crumb.includes('人读备注（state.next）：实现并验证'));
    assert.doesNotMatch(crumb, /先运行|node \.trail\/trail\.mjs next/);
    assert.ok(crumb.length < 420, `面包屑过长：${crumb.length}`);

    // 长阻塞原因会被截断并带省略号，面包屑仍有长度上限。
    const longBlocker = `等待外部确认-${'很长的阻塞说明'.repeat(30)}`;
    let c = runTrail(repo, ['checkpoint', id, '--blockers', longBlocker]);
    assert.equal(c.status, 0, c.stderr);
    crumb = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.match(crumb, /建议：blocked（需要人）：/);
    assert.ok(crumb.includes('…'), '被截断的原因应带省略号');
    assert.ok(crumb.length < 420, `截断后面包屑仍应短：${crumb.length}`);
    assert.ok(crumb.includes('人读备注（state.next）：实现并验证'));
    c = runTrail(repo, ['checkpoint', id, '--blockers', '', '--next', '']);
    assert.equal(c.status, 0, c.stderr);
    crumb = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(crumb, /人读备注/, 'state.next 为空时不带人读备注');
    assert.match(crumb, /建议：trail-build（无需人）/);

    // 只有 Quick journal、没有归档任务的历史：SessionStart 短空闲卡指向完整 resume，不带 journal 正文。
    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    r = runTrail(repo2, ['close', '--quick', '--title', '快手修复LONG-TITLE', '--why', '小修', '--what', '改了一行', '--verify', '命令通过', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const quickHook = JSON.parse(hook(repo2, 'SessionStart')).hookSpecificOutput.additionalContext;
    assert.match(quickHook, /下一步：idle · 无需人/);
    assert.match(quickHook, /无归档任务（最近可能只有 Quick 记录）/);
    assert.match(quickHook, /运行 `node \.trail\/trail\.mjs resume`/);
    assert.doesNotMatch(quickHook, /快手修复LONG-TITLE|做了什么：|## 最近记录|## 最近 journal|## 仓库|## 项目知识/);
    const fullQuick = runTrail(repo2, ['resume']);
    assert.equal(fullQuick.status, 0, fullQuick.stderr);
    assert.match(fullQuick.stdout, /## 最近记录/);
    assert.match(fullQuick.stdout, /快手修复LONG-TITLE/);
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});
