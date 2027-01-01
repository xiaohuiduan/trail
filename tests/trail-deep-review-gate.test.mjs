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

test('Deep 评审门：必须有 review.md；未关闭 Major 阻断；pass-with-notes 可收尾', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'deep-review', '--title', '深评审演示', '--tier', 'deep']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);

    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /需要独立评审/);
    assert.match(r.stderr, /Deep 档必做独立评审/);

    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：必须/);
    assert.match(r.stdout, /未生成/);
    assert.match(r.stdout, /只读/);
    assert.ok(!exists(repo, `.trail/tasks/${id}/review-pack.md`), '普通 review 只读，不应出包');
    assert.ok(!exists(repo, `.trail/tasks/${id}/review.md`), '普通 review 只读，不应生成骨架');
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已生成评审包/);
    assert.ok(exists(repo, `.trail/tasks/${id}/review-pack.md`));
    assert.ok(exists(repo, `.trail/tasks/${id}/review.md`));
    const pack = read(repo, `.trail/tasks/${id}/review-pack.md`);
    assert.match(pack, /Reviewer 指令/);
    assert.match(pack, /src\/app\.js/);
    assert.match(pack, /AC-1/);
    assert.match(pack, new RegExp(`\\.trail/tasks/${id}/brief\\.md`));
    const briefText = read(repo, `.trail/tasks/${id}/brief.md`);
    const why = briefText.match(/## 为什么做\s*\n+([^\n]+)/)?.[1]?.trim();
    assert.ok(why, 'fixture brief 应有「为什么做」正文');
    assert.ok(!pack.includes(why), 'review-pack 不应再内嵌 brief 正文');
    assert.doesNotMatch(pack, /^## 为什么做/m);
    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /未关闭 Blocker\/Major：无/);

    // 初始 review.md 的结论是 pending，不能收尾
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /结论不是 pass\/pass-with-notes/);

    // 未关闭 Major 阻断
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- [未关闭] Major: src/app.js:1 — 缺边界测试' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未关闭 Blocker\/Major/);

    // changes-required 阻断
    writeReview(repo, id, { verdict: 'changes-required', findings: '- 无。' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /结论不是 pass\/pass-with-notes/);

    // 全角括号的未关闭 Major 也要阻断；无法解析的未关闭项按阻塞处理
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- 【未关闭】Major: src/app.js:1 — 全角标记也要阻断' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未关闭 Blocker\/Major/);
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- [未关闭] 等级没写' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /无法解析的未关闭发现/);

    // review.md 含占位标记也不能收尾
    write(repo, `.trail/tasks/${id}/review.md`, '# 独立评审\n<!-- trail:placeholder -->\n- 结论: pass\n');
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /需要独立评审/);

    // 只有未关闭 Minor 的 pass-with-notes 可以通过
    writeReview(repo, id, {
      verdict: 'pass-with-notes',
      findings: '- [未关闭] Minor: src/app.js:1 — 不是 Major 级，只是空态文案；Deferred minors 已记录',
    });
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.ok(fs.existsSync(path.join(findTaskDir(repo, id), 'review.md')));
  } finally {
    cleanup(repo);
  }
});
