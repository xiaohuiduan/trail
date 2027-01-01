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

test('AC-4 旧活动任务缺 approved_scope/回执：按未确认处理，读命令和 doctor 不修补，重批→重验→更新检查→重审后通过', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'legacy-active', '--title', '旧活动任务迁移', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '旧版本批准']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '旧流程验证']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);

    // 模拟旧版本记录：state 无 approved_scope；evidence 无 run/scopeFingerprint；check/review 无回执；pack 无目标。
    const oldState = read(repo, taskFile('state.md')).replace(/^approved_scope:.*\r?\n/m, '');
    assert.doesNotMatch(oldState, /^approved_scope:/m);
    write(repo, taskFile('state.md'), oldState);
    const oldEvidence = read(repo, taskFile('evidence.md')).replace(/<!--\s*trail-evidence\s+(\{[\s\S]*?\})\s*-->/g, (whole, json) => {
      const data = JSON.parse(json);
      delete data.run;
      delete data.scopeFingerprint;
      return `<!-- trail-evidence ${JSON.stringify(data)} -->`;
    });
    write(repo, taskFile('evidence.md'), oldEvidence.replace(/^- scopeFingerprint：.*\r?\n/gm, ''));
    writeCheck(repo, id, { receipt: false });
    write(repo, taskFile('review-pack.md'), `# 评审包：${id}\n\n- 旧版没有机器目标\n`);
    write(
      repo,
      taskFile('review.md'),
      '# 独立评审：旧报告\n\n- 任务：`' + id + '`\n- 审查者：旧 reviewer\n- 审查时间：2026-12-01\n- 结论: pass\n\n## 发现\n\n- 无。\n\n## 未验证 / 残余风险\n\n- 无。\n',
    );
    assert.equal(lastEvidenceJson(repo, id).run, undefined, '旧 evidence 机器行不含 run');

    // next 停在重新批准；close 拒绝；resume/status/review/doctor 只读并给可操作提示。
    let next = expectNext(repo, 'wait-approval', [/旧活动任务|旧记录/, /approved_scope/, /approve --note/]);
    assert.equal(next.human, '是');
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /批准尚未绑定当前范围/);
    assert.match(r.stderr, /approved_scope/);
    assert.match(r.stderr, /trail approve --note/);
    assertReadOnly(repo, () => {
      r = runTrail(repo, ['resume']);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /下一步：wait-approval/);
      assert.match(r.stdout, /approved_scope/);
      r = runTrail(repo, ['status']);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /缺 approved_scope/);
      r = runTrail(repo, ['review', id]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      r = runTrail(repo, ['doctor']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /approved_scope|重新批准/);
      assert.match(r.stdout, /doctor 通过/);
    }, '旧活动任务的 next/resume/status/review/doctor');

    // 重新批准当前范围：旧证据与旧检查仍不算确认。
    r = runTrail(repo, ['approve', id, '--note', '确认按当前范围继续']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(stateData(repo, id).approved_scope, /^[0-9a-f]{64}$/);
    expectNext(repo, 'trail-build');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '旧记录需重新验证与检查']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    expectNext(repo, 'trail-check', [/回执未确认/, /trail-check 机器行/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /回执未确认/);
    assert.match(r.stderr, /缺范围摘要/);

    // 重新 verify 取得带 Run/范围摘要的新证据；旧检查仍缺回执。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const ev2 = lastEvidenceJson(repo, id);
    assert.equal(ev2.run, 2, '旧 Run 1 之后新验证应编号 Run 2');
    assert.equal(ev2.scopeFingerprint, stateData(repo, id).approved_scope);
    expectNext(repo, 'trail-check', [/回执未确认/, /trail-check 机器行/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /回执未确认/);

    // 更新检查回执到 Run 2 后，旧评审（缺回执、缺正式目标）仍按未确认。
    writeCheck(repo, id);
    assert.deepEqual(machineObjects(read(repo, taskFile('check.md')), 'trail-check'), [{ evidenceRun: 2 }]);
    expectNext(repo, 'trail-review', [/正式评审包.*未确认|评审回执未确认|评审包/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审/);

    // 重出包写新目标，但旧 review.md 缺回执，仍需 scoped 复审替换。
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const targets = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.deepEqual(targets, [{ scopeFingerprint: ev2.scopeFingerprint, codeFingerprint: ev2.codeFingerprint, evidenceRun: 2 }]);
    expectNext(repo, 'trail-review', [/评审回执未确认/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审回执未确认/);
    writeReview(repo, id, { verdict: 'pass' });
    expectNext(repo, 'trail-finish', [/评审通过/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});
