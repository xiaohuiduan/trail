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

test('AC-4 Deep 评审缺/坏/多条回执与手改目标不通过；--force --reason 仍可留痕越过缺口', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-malformed', '--title', '评审回执异常与强制留痕', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '开始']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '验证并评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeReview(repo, id, { verdict: 'pass' });
    expectNext(repo, 'trail-finish', [/评审通过/]);
    const goodReview = read(repo, taskFile('review.md'));
    const goodPack = read(repo, taskFile('review-pack.md'));
    const target = currentReviewTarget(repo, id);
    assert.deepEqual(machineObjects(goodPack, 'trail-review-pack'), [target]);

    // review.md 缺回执 / 坏 JSON / 多条回执。
    writeReview(repo, id, { verdict: 'pass', receipt: false });
    expectNext(repo, 'trail-review', [/评审回执未确认/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审回执未确认/);

    write(repo, taskFile('review.md'), goodReview.replace(/<!-- trail-review [^>]*-->/, '<!-- trail-review {"scopeFingerprint":"oops"} -->'));
    expectNext(repo, 'trail-review', [/评审回执无效|需要与评审包相同/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /回执无效/);

    write(repo, taskFile('review.md'), `${goodReview}\n<!-- trail-review ${JSON.stringify(target)} -->\n`);
    expectNext(repo, 'trail-review', [/评审回执未确认/, /2 条/, /只允许一条/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /2 条/);

    // 手改 review-pack.md：目标字段被改写（旧目标/伪造目标）不能被当作正式目标。
    write(repo, taskFile('review.md'), goodReview);
    const forgedPack = goodPack.replace(/"evidenceRun":\d+/, '"evidenceRun":99');
    assert.notEqual(forgedPack, goodPack, 'fixture pack 应包含 evidenceRun');
    write(repo, taskFile('review-pack.md'), forgedPack);
    expectNext(repo, 'trail-review', [/评审已过期/]);
    write(repo, taskFile('review-pack.md'), goodPack.replace('<!-- trail-review-pack {', '<!-- trail-review-pack {"oops":1,"broken":'));
    expectNext(repo, 'trail-review', [/正式评审包.*未确认|评审回执已过期/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审/);

    // 恢复有效目标后，故意改范围造成批准缺口；--force --reason 仍能越过并留痕。
    write(repo, taskFile('review-pack.md'), goodPack);
    writeBrief(repo, id, { acs: ['answer 改为 900', 'type-check 与 test 通过'] });
    expectNext(repo, 'wait-approval', [/批准范围已变化/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--force', '--reason', '用户同意紧急收尾，范围变更随后补批', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /--force：将越过 \d+ 项硬门/);
    assert.match(r.stdout, /本次收尾带 --force/);
    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`), '应归档');
    const state = fs.readFileSync(path.join(archived, 'state.md'), 'utf8');
    assert.match(state, /forced: true/);
    assert.match(state, /forced_reason: "用户同意紧急收尾，范围变更随后补批"/);
    assert.match(state, /forced_gaps: \[[^\]]*批准范围已变化/);
    const journalDir = path.join(repo, '.trail', 'journal');
    const journal = fs.readdirSync(journalDir).map((f) => fs.readFileSync(path.join(journalDir, f), 'utf8')).join('\n');
    assert.match(journal, /forced：是 — 用户同意紧急收尾/);
    assert.match(journal, /批准范围已变化/);
  } finally {
    cleanup(repo);
  }
});
