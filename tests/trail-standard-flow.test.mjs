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

test('Standard 全流程：brief → approve → verify → check → close → resume / recall', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'add-tag-filter', '--title', '给随手记加按标签筛选']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    assert.match(id, /^\d{4}-\d{2}-\d{2}-add-tag-filter$/);
    assert.ok(exists(repo, `.trail/tasks/${id}/brief.md`));
    assert.ok(exists(repo, `.trail/tasks/${id}/progress.md`));
    assert.ok(exists(repo, `.trail/tasks/${id}/evidence.md`) === false);
    // think 阶段也允许 checkpoint（trail-think 的用法）
    r = runTrail(repo, ['checkpoint', id, '--stage', 'think', '--next', '写 brief 并请用户批准']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /阶段：think/);
    // brief 未填时不能批准
    r = runTrail(repo, ['approve', id, '--note', '可以，按这个做'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /trail:placeholder/);

    writeBrief(repo, id, { why: '用户想要按标签筛随手记，避免在列表里翻找' });
    writeDecisions(repo, id, '- D1（2026-12-24）：复用现有过滤逻辑，不新建模块。为什么：改动面最小。放弃：抽独立筛选模块。代价：后续复用需再抽离。');
    writePitfalls(repo, id, '- P1（2026-12-24）：空查询时若直接 includes 会匹配全部。根因：未先 trim 判空。修法：先 trim 再判空。避免：给空输入加一条测试。');
    r = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已记录用户批准/);
    const state1 = read(repo, `.trail/tasks/${id}/state.md`);
    assert.match(state1, /approved_at: "/);
    assert.match(state1, /approved_note: "可以，按这个做"/);
    assert.match(state1, /stage: "build"/);

    r = runTrail(repo, ['checkpoint', id, '--stage', 'build', '--next', '实现筛选并补测试']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /阶段：build · 下一步：实现筛选并补测试/);

    // 实现：改代码 + 新文件，并写一条会进 docs 的知识
    write(repo, 'src/app.js', 'const answer = 42;\n');
    write(repo, 'src/filter.js', 'export function filterByTag(notes, tag) { return notes.filter((n) => n.tags.includes(tag)); }\n');

    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /全部通过/);
    assert.match(r.stdout, /type-check/);
    assert.match(r.stdout, /test/);
    const evidenceRaw = read(repo, `.trail/tasks/${id}/evidence.md`);
    assert.match(evidenceRaw, /## Run 1/);
    assert.match(evidenceRaw, /<!-- trail-evidence \{/);
    assert.ok(exists(repo, `.trail/tasks/${id}/logs`));
    assert.equal(fs.readdirSync(path.join(repo, '.trail', 'tasks', id, 'logs')).length, 2);

    // 验证之后再写知识文档（docs 属于 knowledgePaths，不应让证据过期）
    write(repo, 'docs/note.md', '# 记录\n\n按标签筛选的动机-ALPHA：先做能验证的小闭环。\n');
    writeCheck(repo, id);
    writeJournalEntry(repo, id, { why: '复用现有过滤逻辑，减少改动面。', pitfall: '空查询要先 trim，已补测试。' });
    append(repo, `.trail/tasks/${id}/progress.md`, '\n- [x] 实现筛选 — evidence.md Run 1\nRuling: 复用现有 filter — 改动最小 — 抽模块可回滚\n');
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /执行台账/);
    assert.match(r.stdout, /实现筛选/);
    assert.match(r.stdout, /Ruling: 复用现有 filter/);
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(r.stdout, /检查：pass · AC 2\/2/);
    assert.match(r.stdout, /提交：\w{7} · feat: 给随手记加按标签筛选 \[/);

    assert.equal(exists(repo, `.trail/tasks/${id}`), false);
    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`), 'task should be archived');
    for (const f of ['brief.md', 'state.md', 'decisions.md', 'pitfalls.md', 'check.md', 'evidence.md', 'journal-entry.md', 'logs']) {
      assert.ok(fs.existsSync(path.join(archived, f)), `archived missing ${f}`);
    }
    const archivedState = fs.readFileSync(path.join(archived, 'state.md'), 'utf8');
    assert.match(archivedState, /status: "archived"/);
    assert.match(archivedState, /stage: "done"/);
    assert.match(archivedState, /finished_at: "/);
    assert.doesNotMatch(archivedState, /forced: true/);

    // 一个原子提交：代码 + 归档 + journal + docs 全在里面
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', 'close 后工作区应当干净');
    const subject = git(repo, ['log', '-1', '--format=%s']).stdout.trim();
    assert.match(subject, new RegExp(`^feat: 给随手记加按标签筛选 \\[${id}\\]$`));
    const filesInCommit = git(repo, ['show', '--name-only', '--format=', 'HEAD']).stdout;
    assert.match(filesInCommit, /src\/app\.js/);
    assert.match(filesInCommit, /src\/filter\.js/);
    assert.match(filesInCommit, /docs\/note\.md/);
    assert.match(filesInCommit, new RegExp(`\\.trail/archive/.+/${id}/check\\.md`));
    assert.match(filesInCommit, /\.trail\/journal\/\d{4}-\d{2}\.md/);

    // journal：只有一条任务条目；链接归档、包含 why/pitfall
    const jtext = fs.readFileSync(journalPath(repo), 'utf8');
    assert.match(jtext, new RegExp(`## .* · ${id} · 给随手记加按标签筛选`));
    assert.match(jtext, /档位：standard/);
    assert.match(jtext, /检查：pass（AC 2\/2）/);
    assert.match(jtext, /做了什么：把 src\/app\.js 的 answer 从 41 改成 42/);
    assert.match(jtext, /为什么：复用现有过滤逻辑/);
    assert.match(jtext, /坑：空查询要先 trim/);

    // resume：带回上次完成、决策、坑、真实提交
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /## 上次完成/);
    assert.match(r.stdout, new RegExp(id));
    assert.match(r.stdout, /D1（2026-12-24）：复用现有过滤逻辑/);
    assert.match(r.stdout, /P1（2026-12-24）：空查询时若直接 includes 会匹配全部/);
    assert.match(r.stdout, /提交：\w{7} · feat: 给随手记加按标签筛选/);
    assert.match(r.stdout, /归档时验证：pass/);

    // recall：命中归档里的坑，也会命中知识文档；支持 scope
    r = runTrail(repo, ['recall', '空查询']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /pitfalls\.md:\d+:/);
    assert.match(r.stdout, /找到 \d+ 条/);
    r = runTrail(repo, ['recall', 'ALPHA']);
    assert.match(r.stdout, /docs\/note\.md:\d+:/);
    r = runTrail(repo, ['recall', 'ALPHA', '--scope', 'trail']);
    assert.doesNotMatch(r.stdout, /docs\/note\.md/);
    r = runTrail(repo, ['recall', '不存在的词牌名XYZ']);
    assert.match(r.stdout, /未找到/);
  } finally {
    cleanup(repo);
  }
});
