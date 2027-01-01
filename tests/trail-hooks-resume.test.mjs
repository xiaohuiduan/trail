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

test('ZCode 钩子与 resume：有活跃时 SessionStart 带入决策/坑/证据状态；归档后只给短空闲卡；UserPromptSubmit 只在有活跃任务时输出面包屑', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    assert.equal(hook(repo, 'SessionStart'), '');
    assert.equal(hook(repo, 'UserPromptSubmit'), '');

    const id = prepareApprovedStandard(repo);
    writeDecisions(repo, id, '- D1（2026-12-24）：筛选在客户端做，接口保持不动。为什么：数据量小且无后端改动。放弃：服务端过滤。代价：数据大时需迁移。');
    writePitfalls(repo, id, '无。');
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 手动 resume
    r = runTrail(repo, ['resume']);
    assert.match(r.stdout, /## 当前任务/);
    assert.match(r.stdout, /档位：standard · 阶段：build/);
    assert.match(r.stdout, /为什么：验证 Trail 标准流程/);
    assert.match(r.stdout, /下一步：trail-build/);
    assert.match(r.stdout, /人读备注（state\.next）：实现并验证/);
    assert.match(r.stdout, /批准：/);
    assert.match(r.stdout, /最近验证：证据有效（与当前代码一致）/);
    assert.match(r.stdout, /D1（2026-12-24）：筛选在客户端做/);
    // resume --hook 独立调用也默认 ≤2000 字（与 ZCode 钩子同口径）
    r = runTrail(repo, ['resume', '--hook']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim().length <= 2000, `resume --hook too long: ${r.stdout.trim().length}`);
    assert.match(r.stdout, /## 项目知识/);

    // SessionStart 钩子：合法 JSON、包含续接信息、有长度上限
    const startRaw = hook(repo, 'SessionStart');
    assert.ok(startRaw.length > 0);
    let payload;
    assert.doesNotThrow(() => {
      payload = JSON.parse(startRaw);
    });
    assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
    const ctx = payload.hookSpecificOutput.additionalContext;
    assert.match(ctx, /Trail 续接卡/);
    assert.match(ctx, /## 项目知识/);
    assert.match(ctx, new RegExp(id));
    assert.match(ctx, /D1（2026-12-24）：筛选在客户端做/);
    assert.match(ctx, /证据有效（与当前代码一致）/);
    assert.ok(ctx.length <= 2000, `hook context too long: ${ctx.length}`);

    // UserPromptSubmit：短面包屑
    const promptRaw = hook(repo, 'UserPromptSubmit');
    const pp = JSON.parse(promptRaw);
    assert.equal(pp.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(pp.hookSpecificOutput.additionalContext, /^\[trail\] 活跃任务/);
    assert.match(pp.hookSpecificOutput.additionalContext, new RegExp(id));
    assert.match(pp.hookSpecificOutput.additionalContext, /建议：trail-build（无需人）：已批准且阶段为 build/);
    assert.match(pp.hookSpecificOutput.additionalContext, /人读备注（state\.next）：实现并验证/);
    assert.doesNotMatch(pp.hookSpecificOutput.additionalContext, /先运行|trail\.mjs next/);
    assert.ok(pp.hookSpecificOutput.additionalContext.length < 400);

    // 改代码 → 证据过期，续接卡里能看出来
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['resume']);
    assert.match(r.stdout, /证据已过期/);
    const staleCtx = JSON.parse(hook(repo, 'SessionStart')).hookSpecificOutput.additionalContext;
    assert.match(staleCtx, /证据已过期/);

    // 重验 → 写检查/交接 → 收尾
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 收尾后：B3 短空闲卡只给无活跃任务、上次归档任务与提交、完整 resume 入口；
    // 不带决策、坑、journal、仓库或项目知识。完整 resume 仍保留全部交接信息。
    const afterCtx = JSON.parse(hook(repo, 'SessionStart')).hookSpecificOutput.additionalContext;
    assert.match(afterCtx, /## 上次完成/);
    assert.match(afterCtx, new RegExp(id));
    assert.match(afterCtx, /下一步：idle · 无需人/);
    assert.match(afterCtx, /提交：\w{7} · feat: /);
    assert.match(afterCtx, /运行 `node \.trail\/trail\.mjs resume`/);
    assert.doesNotMatch(afterCtx, /D1（2026-12-24）|## 关键决策|## 已知坑|## 最近 journal|## 仓库|## 项目知识|归档时验证/);
    assert.ok(afterCtx.length < 2000);
    r = runTrail(repo, ['resume', '--hook']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## 上次完成/);
    assert.doesNotMatch(r.stdout, /D1（2026-12-24）|## 关键决策|## 项目知识/);
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## 上次完成/);
    assert.match(r.stdout, /D1（2026-12-24）：筛选在客户端做/);
    assert.match(r.stdout, /归档时验证：pass/);
    assert.match(r.stdout, /## 最近 journal/);
    assert.equal(hook(repo, 'UserPromptSubmit'), '');
  } finally {
    cleanup(repo);
  }
});
