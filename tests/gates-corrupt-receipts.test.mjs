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

test('AC-4 缺/坏/多条回执与损坏证据按未确认处理，不沿用旧通过记录；已归档旧任务不重新拦截', () => {
  const repo = makeRepo();
  try {
    const id = buildGreenStandard(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    expectNext(repo, 'trail-finish');
    const goodCheck = read(repo, taskFile('check.md'));
    const goodEvidence = read(repo, taskFile('evidence.md'));

    // 缺失回执。
    writeCheck(repo, id, { receipt: false });
    expectNext(repo, 'trail-check', [/回执未确认/, /缺少 trail-check/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /回执未确认/);

    // 坏 JSON。
    write(repo, taskFile('check.md'), goodCheck.replace(/<!-- trail-check [^>]*-->/, '<!-- trail-check {"evidenceRun": -->'));
    expectNext(repo, 'trail-check', [/回执未确认/, /JSON/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /回执未确认/);

    // 多条回执（复制一条）。
    write(repo, taskFile('check.md'), `${goodCheck}\n<!-- trail-check {"evidenceRun": 1} -->\n`);
    expectNext(repo, 'trail-check', [/回执未确认/, /2 条/, /只允许一条/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /2 条/);

    // 指向不存在的 / 非最新 Run，以及非整数。
    write(repo, taskFile('check.md'), goodCheck.replace('"evidenceRun":1', '"evidenceRun":99'));
    expectNext(repo, 'trail-check', [/回执已过期/, /指向 Run 99/, /最新证据是 Run 1/]);
    write(repo, taskFile('check.md'), goodCheck.replace('"evidenceRun":1', '"evidenceRun":"1"'));
    expectNext(repo, 'trail-check', [/必须是正整数/]);
    write(repo, taskFile('check.md'), goodCheck);
    expectNext(repo, 'trail-finish');

    // 最新证据最后一段坏掉：不能回退到更早的 Run 1；resume 也显示无法确认。
    append(repo, taskFile('evidence.md'), '\n## Run 2 · 2026-12-27T00:00:00+08:00\n\n- 结果：pass\n\n<!-- trail-evidence {"run":2,"result":"pass" -->\n');
    expectNext(repo, 'trail-check', [/最近一条验证记录无法确认/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /最近一条验证记录无法确认/);
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /最近验证：最近验证记录无法确认/);

    // 复制旧机器行到新标题下（run 字段与标题不一致）也不猜。
    const originalMachine = goodEvidence.match(/<!-- trail-evidence (\{[\s\S]*?\}) -->/)[1];
    write(repo, taskFile('evidence.md'), `${goodEvidence.trimEnd()}\n\n## Run 2 · 2026-12-27T00:00:00+08:00\n\n- 复制旧记录\n\n<!-- trail-evidence ${originalMachine} -->\n`);
    expectNext(repo, 'trail-check', [/最近一条验证记录无法确认/, /不一致/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /不一致/);

    // 恢复完好记录后重新通过。
    write(repo, taskFile('evidence.md'), goodEvidence);
    expectNext(repo, 'trail-finish');
  } finally {
    cleanup(repo);
  }

  // 已归档旧任务（缺 approved_scope、旧 evidence、旧 check/review 无回执）不被重新拦截。
  const archivedRepo = makeRepo();
  try {
    installRepo(archivedRepo, { extra: ['--dsh', '--zcode'] });
    const oldId = '2026-12-01-legacy-archived';
    const base = `.trail/archive/2026-12/${oldId}`;
    write(
      archivedRepo,
      `${base}/state.md`,
      `---\nid: "${oldId}"\ntitle: "旧归档任务"\ntier: "deep"\nstage: "done"\nstatus: "archived"\ncreated: "2026-12-01T09:00:00+08:00"\nupdated: "2026-12-01T10:00:00+08:00"\napproved_at: "2026-12-01T09:05:00+08:00"\napproved_note: "旧版批准"\nnext: ""\nblockers: ""\nfinished_at: "2026-12-01T10:00:00+08:00"\n---\n\n# 状态：旧归档任务\n`,
    );
    write(archivedRepo, `${base}/brief.md`, '# 简报：旧归档任务\n\n## 验收（AC）\n\n- **AC-1**：旧行为保持。\n');
    write(archivedRepo, `${base}/design.md`, '# 设计：旧归档任务\n\n## 目标与约束\n\n旧版设计正文足够长，不含占位符。\n');
    write(archivedRepo, `${base}/plan.md`, '# 计划：旧归档任务\n\n## 里程碑\n\nM1：旧版计划正文足够长，不含占位符。\n');
    write(archivedRepo, `${base}/check.md`, '# 检查报告\n\n- Verdict: pass\n\n| AC | 结果 | 证据 |\n|---|---|---|\n| AC-1 | pass | 旧日志 exit 0 |\n');
    write(archivedRepo, `${base}/review.md`, '# 独立评审\n\n- 结论: pass\n\n## 发现\n\n- 无。\n');
    write(archivedRepo, `${base}/evidence.md`, '# 验证证据\n\n## Run 1 · 2026-12-01T09:30:00+08:00\n\n<!-- trail-evidence {"at":"2026-12-01T09:30:00+08:00","mode":"green","result":"pass","task":"' + oldId + '","codeFingerprint":"aaaaaaaaaaaaaaaa" } -->\n');
    let r = runTrail(archivedRepo, ['next']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^下一步：idle$/m);
    r = runTrail(archivedRepo, ['resume']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /## 上次完成/);
    assert.ok(r.stdout.includes(oldId));
    assert.match(r.stdout, /归档时验证：pass/);
    r = runTrail(archivedRepo, ['status']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(oldId));
    r = runTrail(archivedRepo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /doctor 通过/);
  } finally {
    cleanup(archivedRepo);
  }
});
