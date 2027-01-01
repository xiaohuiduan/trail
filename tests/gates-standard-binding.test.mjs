import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  read,
  write,
  append,
  exists,
  activeTaskId,
  writeBrief,
  writeDesignPlan,
  writeCheck,
  writeReview,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  findTaskDir,
  currentReviewTarget,
} from './helpers.mjs';
import { parseFrontmatter } from '../.trail/lib/util.mjs';
import { computeFingerprints } from '../.trail/lib/git.mjs';
import { readConfig, parseEvidenceLog } from '../.trail/lib/store.mjs';
import { parseNext, getNext, expectNext, stateData, lastEvidenceJson, machineObjects, snapshotTree, assertReadOnly, buildGreenStandard } from './gates-binding.helpers.mjs';

test('AC-1/AC-2 Standard：批准绑定 brief 范围，检查绑定最新证据与指纹；重批后旧检查失效', () => {
  const repo = makeRepo();
  try {
    const id = buildGreenStandard(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    const approved = stateData(repo, id);
    assert.match(String(approved.approved_scope), /^[0-9a-f]{64}$/, 'approve 应写入 64 位十六进制 approved_scope');
    const scope1 = approved.approved_scope;

    // 原样重复批准被拒（不刷新时间与摘要）。
    let r = runTrail(repo, ['approve', id, '--note', '再确认一次'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /批准过当前范围|不要重复盖章/);
    assert.equal(stateData(repo, id).approved_scope, scope1);

    // verify 写入 Run 编号、范围摘要与代码指纹；checker 写 trail-check 回执指向 Run 1。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 1, 'evidence 机器行应带 run 编号');
    assert.equal(ev.scopeFingerprint, scope1, 'evidence 机器行应带当前范围摘要');
    assert.match(ev.codeFingerprint, /^[0-9a-f]{16}$/);
    assert.match(read(repo, taskFile('evidence.md')), /## Run 1/);
    writeCheck(repo, id);
    assert.deepEqual(machineObjects(read(repo, taskFile('check.md')), 'trail-check'), [{ evidenceRun: 1 }]);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/, /无需独立评审/]);

    // 只改任务记录、journal 内容、知识文档，或仅换行符差异，不使批准/检查/证据失效。
    writeDecisions(repo, id, '- D1（2026-12-27）：复用现有常量。为什么：改动面最小。放弃：抽配置。代价：后续再抽。');
    writePitfalls(repo, id, '- P1（2026-12-27）：先判空再处理。根因：漏判。修法：补判空。避免：补空输入用例。');
    append(repo, taskFile('progress.md'), '\n- [x] 实现常量 — evidence.md Run 1\nRuling: 不抽配置 — 最小改动 — 后续重抽\n');
    writeJournalEntry(repo, id, { what: '把 src/app.js 的 answer 改成 42。', evidence: 'Run 1 pass，check 回执 Run 1。' });
    write(repo, 'docs/note.md', '# 知识\n\n仅知识文档变化不应让检查失效。\n');
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);

    const briefText = read(repo, taskFile('brief.md'));
    write(repo, taskFile('brief.md'), briefText.replace(/\n/g, '\r\n'));
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);
    write(repo, taskFile('brief.md'), briefText);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);

    // 批准后修改 brief 的 AC：next 停在重新批准，close 拒绝并说明批准范围已变化。
    writeBrief(repo, id, { acs: ['answer 改为 900', 'type-check 与 test 通过'] });
    let next = expectNext(repo, 'wait-approval', [/批准范围已变化/, /approve --note/]);
    assert.equal(next.human, '是');
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /批准范围已变化/);
    assert.match(r.stderr, /重新批准/);
    assert.ok(exists(repo, taskFile('state.md')), '被拒后任务不应归档');

    // 用户看过新范围后带新 --note 重新批准。
    r = runTrail(repo, ['approve', id, '--note', '范围改成 900，可以继续'], { allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已记录用户批准/);
    assert.match(r.stdout, /重新批准当前范围/);
    const afterReapprove = stateData(repo, id);
    assert.match(String(afterReapprove.approved_scope), /^[0-9a-f]{64}$/);
    assert.notEqual(afterReapprove.approved_scope, scope1, '重批应写入新范围摘要');
    assert.equal(afterReapprove.approved_note, '范围改成 900，可以继续');
    next = expectNext(repo, 'trail-build', [/阶段为 build/]);
    assert.equal(next.consent, '否');

    // 重批后：变更前范围上的旧检查仍不能通过（代码未变，但范围摘要已不同）。
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '按新范围重新验证']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    expectNext(repo, 'trail-check', [/范围摘要与当前批准范围不一致|范围/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /范围摘要与当前批准范围不一致/);

    // 只重跑 verify 得到 Run 2 也不够：旧检查回执仍指向 Run 1。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 2);
    assert.equal(ev.scopeFingerprint, afterReapprove.approved_scope);
    expectNext(repo, 'trail-check', [/回执已过期/, /指向 Run 1/, /最新证据是 Run 2/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /回执已过期/);

    // 更新检查使其对应新范围与 Run 2 后才通过。
    writeCheck(repo, id);
    assert.deepEqual(machineObjects(read(repo, taskFile('check.md')), 'trail-check'), [{ evidenceRun: 2 }]);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(r.stdout, /检查：pass · AC 2\/2/);
  } finally {
    cleanup(repo);
  }
});
