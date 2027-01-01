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

test('AC-3 重批范围后即使重验并更新检查，旧评审目标仍失效，需重新出包与 scoped 复审', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-scope-review', '--title', '范围变化后的复审', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '开始实现']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope1 = stateData(repo, id).approved_scope;
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeReview(repo, id, { verdict: 'pass' });
    expectNext(repo, 'trail-finish', [/评审通过/]);

    // 批准后改 brief 的 AC → 重批 → 重验 + 更新检查；仅范围变化也必须重新出包与复审。
    writeBrief(repo, id, { acs: ['answer 改为 900', 'type-check 与 test 通过'] });
    expectNext(repo, 'wait-approval', [/批准范围已变化/]);
    r = runTrail(repo, ['approve', id, '--note', '按 900 的新范围继续']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope2 = stateData(repo, id).approved_scope;
    assert.notEqual(scope2, scope1);
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '按新范围重新验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 尚未重验：证据与检查都要更新。
    expectNext(repo, 'trail-check', [/范围摘要与当前批准范围不一致|范围/]);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 2);
    assert.equal(ev.scopeFingerprint, scope2);
    expectNext(repo, 'trail-check', [/回执已过期/]);
    writeCheck(repo, id);

    expectNext(repo, 'trail-review', [/评审已过期/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审已过期/);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const targets = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.deepEqual(targets, [{ scopeFingerprint: scope2, codeFingerprint: ev.codeFingerprint, evidenceRun: 2 }]);
    expectNext(repo, 'trail-review', [/评审回执已过期/]);
    writeReview(repo, id, { verdict: 'pass' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), targets);
    expectNext(repo, 'trail-finish', [/评审通过/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});
