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

test('返工回归：Deep 评审 changes-required 后修复并更新证据/检查，旧目标失效的评审回 trail-review，重新出包并 scoped 复审后通过', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-rereview', '--title', '驳回后的复审路径', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '按设计开始']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '实现完成，待验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 对当前目标的评审结论仍驱动 build：changes-required 与未关闭 Major 都要先修。
    writeReview(repo, id, {
      verdict: 'changes-required',
      findings: '- [未关闭] Major: src/app.js:1 — answer 仍是 42，需按 AC 改为 43',
    });
    expectNext(repo, 'trail-build', [/changes-required|未关闭 Blocker\/Major/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /changes-required/);

    // build 修复 → 重验 Run 2 → 检查回执改到 Run 2。旧评审目标失效后不能继续驱动 build。
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(lastEvidenceJson(repo, id).run, 2);
    expectNext(repo, 'trail-check', [/回执已过期/]);
    writeCheck(repo, id);
    expectNext(repo, 'trail-review', [/评审已过期/, /重出包/, /scoped 复审/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审已过期/);
    assert.ok(exists(repo, taskFile('state.md')), '被拒后任务不应归档');

    // 重出包得到新目标（Run 2）；旧报告里的回执与 changes-required 仍不能放行。
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const newTargets = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.deepEqual(newTargets, [currentReviewTarget(repo, id)]);
    assert.equal(newTargets[0].evidenceRun, 2);
    expectNext(repo, 'trail-review', [/评审回执已过期/]);

    // scoped 复审更新结论与回执后通过。
    writeReview(repo, id, { verdict: 'pass' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), newTargets);
    expectNext(repo, 'trail-finish', [/评审通过/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});
