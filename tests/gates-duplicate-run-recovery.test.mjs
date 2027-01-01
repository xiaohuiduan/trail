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

test('返工回归：证据 Run 编号重复只阻断与最新记录相关的重复；新 verify 追加唯一 Run 后可以恢复', () => {
  // 纯解析：历史里的旧重复不阻断最新唯一记录；最新记录编号被重复使用时才标记冲突。
  const seg = (n) => `## Run ${n} · 2026-12-27T00:00:00+08:00\n\n- 结果：pass\n\n<!-- trail-evidence {"run":${n},"result":"pass"} -->\n`;
  let log = parseEvidenceLog(`${seg(1)}${seg(1)}${seg(2)}`);
  assert.equal(log.latest.run, 2);
  assert.deepEqual(log.duplicateRuns, [1]);
  assert.equal(log.latestRunDuplicated, false, '只有一条最新的 Run 2 时，旧 Run 1 的重复不应阻断');
  log = parseEvidenceLog(`${seg(1)}${seg(2)}${seg(2)}`);
  assert.equal(log.latest.run, 2);
  assert.equal(log.latestRunDuplicated, true, '最新 Run 2 与更早记录同号时无法确认哪条最新有效');

  const repo = makeRepo();
  try {
    const id = buildGreenStandard(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    expectNext(repo, 'trail-finish');

    // 复制完整 Run 1 段：最新记录编号重复 → 门无法确认，next 回 check，close 拒绝。
    const good = read(repo, taskFile('evidence.md'));
    const run1 = good.slice(good.indexOf('## Run 1'));
    write(repo, taskFile('evidence.md'), `${good.trimEnd()}\n\n${run1.trimEnd()}\n`);
    expectNext(repo, 'trail-check', [/Run 1/, /编号.*重复|重复.*编号/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /编号.*重复|重复.*编号/);

    // 重跑 verify 追加唯一 Run 2：旧 Run 1 的重复留在历史里，但不再阻断；把检查回执改到 Run 2 即可恢复。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(lastEvidenceJson(repo, id).run, 2);
    const recovered = read(repo, taskFile('evidence.md'));
    assert.equal((recovered.match(/^## Run 1\b/gm) || []).length, 2, '历史里的旧 Run 1 重复仍在');
    let next = expectNext(repo, 'trail-check', [/回执已过期/, /指向 Run 1/, /最新证据是 Run 2/]);
    assert.doesNotMatch(next.reason, /编号.*重复|重复.*编号/);
    writeCheck(repo, id);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);

    // 最新 Run 2 也被复制时再次阻断；追加唯一 Run 3 后同样可以恢复。
    const run2 = recovered.slice(recovered.lastIndexOf('## Run 2'));
    write(repo, taskFile('evidence.md'), `${recovered.trimEnd()}\n\n${run2.trimEnd()}\n`);
    expectNext(repo, 'trail-check', [/Run 2/, /编号.*重复|重复.*编号/]);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(lastEvidenceJson(repo, id).run, 3);
    writeCheck(repo, id);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);
  } finally {
    cleanup(repo);
  }
});
