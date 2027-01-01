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

test('AC-1/AC-3 Deep：design/plan 纳入批准范围，审阅目标绑定范围+代码+最新证据 Run，变化后必须 scoped 复审', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-binding', '--title', '深审阅目标绑定演示', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '设计和计划可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope1 = stateData(repo, id).approved_scope;
    assert.match(String(scope1), /^[0-9a-f]{64}$/);
    expectNext(repo, 'trail-build', [/阶段为 build/]);

    // 仅换行符变化不要求重批。
    const designText = read(repo, taskFile('design.md'));
    const planText = read(repo, taskFile('plan.md'));
    write(repo, taskFile('design.md'), designText.replace(/\n/g, '\r\n'));
    write(repo, taskFile('plan.md'), planText.replace(/\n/g, '\r\n'));
    expectNext(repo, 'trail-build', [/阶段为 build/]);
    write(repo, taskFile('design.md'), designText);
    write(repo, taskFile('plan.md'), planText);

    // 改 design.md：批准范围变化。
    write(repo, taskFile('design.md'), `${designText}\n补充：所有新增边界都必须先有失败测试。\n`);
    expectNext(repo, 'wait-approval', [/批准范围已变化/, /design\.md/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /批准范围已变化/);
    r = runTrail(repo, ['approve', id, '--note', '新设计可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    expectNext(repo, 'trail-build');
    const scope2 = stateData(repo, id).approved_scope;
    assert.notEqual(scope2, scope1);

    // 改 plan.md：同样需要重批。
    const plan2 = read(repo, taskFile('plan.md'));
    write(repo, taskFile('plan.md'), `${plan2}\n补充：M2 增加回滚演练。\n`);
    expectNext(repo, 'wait-approval', [/批准范围已变化/, /plan\.md/]);
    r = runTrail(repo, ['approve', id, '--note', '新计划也可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope3 = stateData(repo, id).approved_scope;
    assert.notEqual(scope3, scope2);
    expectNext(repo, 'trail-build');

    // 实现 + 验证 + 检查。
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '实现完成，等待验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 1);
    assert.equal(ev.scopeFingerprint, scope3);
    writeCheck(repo, id);
    expectNext(repo, 'trail-review', [/需要独立评审|评审/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /Deep 档必做独立评审|需要独立评审/);

    // 正式出包：目标写入 review-pack.md，review.md 只生成骨架、不代写回执。
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已生成评审包/);
    const packText1 = read(repo, taskFile('review-pack.md'));
    const packTargets1 = machineObjects(packText1, 'trail-review-pack');
    assert.equal(packTargets1.length, 1);
    const code1 = computeFingerprints(repo, readConfig(repo)).codeFingerprint;
    assert.deepEqual(packTargets1[0], { scopeFingerprint: scope3, codeFingerprint: code1, evidenceRun: 1 });
    const skeleton = read(repo, taskFile('review.md'));
    assert.match(skeleton, /结论: pending/);
    assert.doesNotMatch(skeleton, /<!--\s*trail-review(?![-\w])/, 'review.md 骨架不能代写 reviewer 回执');
    expectNext(repo, 'trail-review', [/pending/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /结论不是 pass\/pass-with-notes/);

    // reviewer 写入同目标回执与 pass。
    writeReview(repo, id, { verdict: 'pass' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), packTargets1);
    expectNext(repo, 'trail-finish', [/评审通过|独立评审/]);
    // 已有报告时只读查询不改任何文件。
    assertReadOnly(repo, () => {
      r = runTrail(repo, ['review', id]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /绑定：评审包目标、review\.md 回执与当前/);
      expectNext(repo, 'trail-finish');
      r = runTrail(repo, ['resume']);
      assert.equal(r.status, 0, r.stderr);
    }, '已有 review.md 时 review / next / resume');

    // 改代码后：只重验 Run 2 + 更新 check 不够，旧评审包与旧回执都失效。
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 2);
    const packBefore = read(repo, taskFile('review-pack.md'));
    // 检查回执尚未更新时 --prepare 必须拒绝，且不写新目标。
    r = runTrail(repo, ['review', '--prepare', '--task', id], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /无法生成评审包/);
    assert.match(r.stderr, /回执已过期|回执/);
    assert.equal(read(repo, taskFile('review-pack.md')), packBefore, '前置条件不满足时不得改写 review-pack.md');
    expectNext(repo, 'trail-check', [/回执已过期/]);

    writeCheck(repo, id);
    assert.deepEqual(machineObjects(read(repo, taskFile('check.md')), 'trail-check'), [{ evidenceRun: 2 }]);
    expectNext(repo, 'trail-review', [/评审已过期/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审已过期|评审回执/);

    // 重出包得到新目标（新代码指纹 + Run 2），旧回执仍不能通过。
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const packTargets2 = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.equal(packTargets2.length, 1);
    assert.deepEqual(packTargets2[0], { scopeFingerprint: scope3, codeFingerprint: ev.codeFingerprint, evidenceRun: 2 });
    assert.notEqual(packTargets2[0].codeFingerprint, packTargets1[0].codeFingerprint);
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), packTargets1, '重出包不覆盖 review.md 的旧回执');
    expectNext(repo, 'trail-review', [/评审回执已过期/, /--prepare/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审回执已过期/);

    // scoped 复审：替换回执为新目标后通过。
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- [未关闭] Minor: src/app.js:1 — 可补空态用例；已记入 progress.md Deferred minor' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), packTargets2);
    expectNext(repo, 'trail-finish', [/评审通过/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
  } finally {
    cleanup(repo);
  }
});
