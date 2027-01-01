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

test('AC-4/M2 首次需要评审：普通 review 只读不出包、--prepare 才写骨架与目标且不代写回执；纯查询只读', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-auto-prepare', '--title', '首次自动出包演示', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '开始']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '未验证未检查']);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 尚无通过证据/检查：next 指 trail-check；review 查询只读，不写任何文件。
    expectNext(repo, 'trail-check', [/没有验证证据|trail:placeholder|未绑定/]);
    assertReadOnly(repo, () => {
      r = runTrail(repo, ['review', id]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /评审要求：必须/);
      assert.match(r.stdout, /暂不能出包/);
      assert.match(r.stdout, /未生成/);
      assert.match(r.stdout, /只读/);
      assert.doesNotMatch(r.stdout, /已生成评审包/, '普通 review 不再出包');
      r = runTrail(repo, ['review', '--prepare', '--task', id], { allowFail: true });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /无法生成评审包/);
    }, '条件不满足时 review 只读 / --prepare');
    assert.equal(exists(repo, taskFile('review-pack.md')), false);
    assert.equal(exists(repo, taskFile('review.md')), false);

    // 验证 + 写检查后，首次需要评审且没有 review.md：普通 review 仍然只读、不写文件；只有 --prepare 出包。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /已生成评审包/);
    assert.match(r.stdout, /未生成/);
    assert.ok(!exists(repo, taskFile('review-pack.md')), '普通 review 不能创建 review-pack.md');
    assert.ok(!exists(repo, taskFile('review.md')), '普通 review 不能创建 review.md');
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已生成评审包/);
    assert.ok(exists(repo, taskFile('review-pack.md')));
    assert.ok(exists(repo, taskFile('review.md')));
    const packTargets = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.equal(packTargets.length, 1);
    assert.equal(packTargets[0].evidenceRun, 1);
    const skeleton = read(repo, taskFile('review.md'));
    assert.match(skeleton, /结论: pending/);
    assert.doesNotMatch(skeleton, /<!--\s*trail-review(?![-\w])/, '出包不能代写 reviewer 回执');
    expectNext(repo, 'trail-review', [/pending/]);

    // 已有 review.md：再次纯查询不改包、不改报告、不写绑定。
    const packBefore = read(repo, taskFile('review-pack.md'));
    const reviewBefore = read(repo, taskFile('review.md'));
    assertReadOnly(repo, () => {
      r = runTrail(repo, ['review', id]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /结论：pending/);
      assert.match(r.stdout, /绑定：未确认或已过期/);
      expectNext(repo, 'trail-review');
      r = runTrail(repo, ['resume']);
      assert.equal(r.status, 0, r.stderr);
    }, '已有报告时纯查询');
    assert.equal(read(repo, taskFile('review-pack.md')), packBefore);
    assert.equal(read(repo, taskFile('review.md')), reviewBefore);
  } finally {
    cleanup(repo);
  }
});
