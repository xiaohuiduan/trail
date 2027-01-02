import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  KIT,
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runNode,
  write,
  read,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  writeReview,
  writeDesignPlan,
  findTaskDir,
} from './helpers.mjs';
import { hook } from './trail.helpers.mjs';

const skills = ['trail-think', 'trail-build', 'trail-check', 'trail-finish', 'trail-continue', 'trail-resume', 'trail-recall', 'trail-review', 'trail-debug', 'trail-gotchas'];
const bytesOf = (text) => Buffer.byteLength(text.replace(/\r\n/g, '\n'));
const readKit = (...parts) => fs.readFileSync(path.join(KIT, ...parts), 'utf8');

test('AC-1 接缝前置与计划口径：模板、技能与文档一致，旧 task 无接缝仍可批准收尾', () => {
  const briefTpl = readKit('.trail', 'templates', 'brief.md');
  assert.match(briefTpl, /## 验证接缝/);
  assert.match(briefTpl, /在哪一层观察结果/);
  assert.match(briefTpl, /接口响应、CLI 输出、页面、日志/);
  assert.match(briefTpl, /为什么选/);
  // 验证接缝段位于「做什么」与「不做什么」之间，属于批准前要填的固定段。
  const seamIdx = briefTpl.indexOf('## 验证接缝');
  assert.ok(seamIdx > briefTpl.indexOf('## 做什么') && seamIdx < briefTpl.indexOf('## 不做什么'));

  const designTpl = readKit('.trail', 'templates', 'design.md');
  const verifySection = designTpl.split('## 验证与回滚')[1] || '';
  assert.match(verifySection, /接缝/);
  assert.match(verifySection, /观察点/);

  const planTpl = readKit('.trail', 'templates', 'plan.md');
  assert.match(planTpl, /每个里程碑要能独立验证、可独立回滚，提交由收尾统一完成/);
  assert.doesNotMatch(planTpl, /独立提交/);

  const think = readKit('.agents', 'skills', 'trail-think', 'SKILL.md');
  assert.match(think, /「验证接缝」写明观察层与理由，随 brief 请批/);
  const build = readKit('.agents', 'skills', 'trail-build', 'SKILL.md');
  assert.match(build, /先读批准的验证接缝，偏离回主会话确认/);

  // 仓库内不再有与 trail-build 禁止提交冲突的「独立提交」模板句。
  for (const f of ['README.md', 'docs/guide/tiers.md', 'docs/guide/usage.md', '.agents/skills/trail-build/SKILL.md', '.trail/templates/plan.md']) {
    assert.doesNotMatch(readKit(...f.split('/')), /每个里程碑[^\n]*独立提交/, `${f} 仍有按里程碑独立提交的冲突句`);
  }
  const readme = readKit('README.md');
  assert.match(readme, /每个里程碑可独立验证、可独立回滚，提交由收尾统一完成/);
  assert.match(readme, /brief 要定下「验证接缝」/);

  // 旧任务缺验证接缝段：批准、检查、收尾仍可通过（不新增门禁）。
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'legacy-seam', '--title', '旧任务无接缝']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    assert.doesNotMatch(read(repo, `.trail/tasks/${id}/brief.md`), /验证接缝/);
    r = runTrail(repo, ['approve', id, '--note', '可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    runTrail(repo, ['checkpoint', id, '--stage', 'build', '--next', '实现']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

test('AC-2 评审双轴：模板、reviewer、评审包与技能要求 Spec 与 Standards 分别下结论，旧单列表评审仍过', () => {
  const reviewTpl = readKit('.trail', 'templates', 'review.md');
  for (const p of ['## Spec（需求符合度）', '## Standards（项目规范与质量）', 'Spec 结论', 'Standards 结论', '规范来源', '### Spec 发现', '### Standards 发现', '无成文规范，按现有代码约定检查', '每条发现只归一个轴', '见 Spec/Standards', '总体取两轴最严', '两轴各自独立，不互相改写', '有未关闭 Blocker/Major 时总体不得为 `pass`/`pass-with-notes`']) {
    assert.ok(reviewTpl.includes(p), `review 模板缺：${p}`);
  }
  assert.match(reviewTpl, /结论: pending/);
  assert.doesNotMatch(reviewTpl, /与总体 `结论` 一致/, 'review 模板不应要求两轴结论等于总体结论');
  assert.match(reviewTpl, /trail-review 机器回执/);
  assert.doesNotMatch(reviewTpl, /<!--\s*trail-review(?![-\w])/, '模板不能代写回执');

  const reviewer = readKit('.agents', 'skills', 'trail-check', 'references', 'reviewer.md');
  for (const p of ['**Spec（需求符合度）**', '**Standards（项目规范与质量）**', '规范来源', '无成文规范', '不得自造标准', '一条发现只归一个轴', '见 Spec/Standards', '不重复计罪', '两轴各自独立给结论', '不互相改写', '总体 `结论` 取两轴最严', '两轴均 `pass` 才 `pass`', '有 `changes-required` 则总体 `changes-required`', '有未关闭 Blocker/Major 时总体不得为 `pass`/`pass-with-notes`', '可注明由哪轴决定']) {
    assert.ok(reviewer.includes(p), `reviewer.md 缺：${p}`);
  }
  assert.doesNotMatch(reviewer, /两轴结论不得与总体结论矛盾/, 'reviewer.md 不应要求两轴与总体结论一致');
  assert.match(reviewer, /结论: pass \| pass-with-notes \| changes-required/);
  assert.match(reviewer, /\[未关闭\] Minor:/);
  assert.match(reviewer, /不读主会话推理/, 'reviewer.md 必须保留「不读主会话推理」纪律');

  const reviewSkill = readKit('.agents', 'skills', 'trail-review', 'SKILL.md');
  assert.match(reviewSkill, /按 reviewer.md 两轴写 `review\.md`/);
  assert.match(reviewSkill, /两轴独立下结论、发现、规范来源，不互改写/);
  assert.match(reviewSkill, /总体 `结论` 取两轴最严/);

  // ZCode 审查者定义与评审包指令同步。
  const zreviewer = readKit('.zcode', 'agents', 'trail-reviewer.md');
  for (const p of ['Spec（需求符合度）', 'Standards（项目规范与质量）', '规范来源', '无成文规范', '一条发现只归一个轴', '取两轴中最严重的一轴', '两轴各自独立给结论', '不互相改写']) {
    assert.ok(zreviewer.includes(p), `ZCode reviewer 缺：${p}`);
  }
  assert.match(readKit('README.md'), /两轴各自独立给结论（`pass` \/ `pass-with-notes` \/ `changes-required`）与发现，不互相改写/);
  assert.match(readKit('README.md'), /总体 `结论` 取两轴中最严重的一轴：`pass` 仅当两轴均 `pass`；存在 `changes-required` 则总体 `changes-required`；有未关闭 Blocker\/Major 时总体不得为 `pass`\/`pass-with-notes`/);
  assert.match(readKit('README.md'), /例如 Spec `pass` \+ Standards `changes-required` → 总体 `changes-required`/);
  assert.match(readKit('docs', 'guide', 'tiers.md'), /总体 `结论` 取两轴中最严重的一轴：`pass` 仅当两轴均 `pass`；存在 `changes-required` 则总体 `changes-required`/);
  for (const f of ['README.md', 'docs/guide/tiers.md']) {
    assert.doesNotMatch(readKit(...f.split('/')), /两轴结论不得与总体结论矛盾/, `${f} 不应保留两轴结论须与总体一致的旧口径`);
  }

  // --help 与单命令帮助同步新行为（AGENTS.md：用户可见行为以 README、--help 与测试为准）。
  const help = runNode([path.join(KIT, '.trail', 'trail.mjs'), '--help']).stdout;
  for (const p of ['评审双轴', 'Spec（需求符合度）与 Standards（项目规范与质量）各自独立给结论与发现', '互不改写', '规范来源（AGENTS.md、.trail/INDEX.md 指向规范、README/docs、既有测试约定；无成文规范写「无成文规范，按现有代码约定检查」）', '总体「结论」取两轴最严（两轴均 pass 才 pass；有 changes-required 则总体 changes-required；有未关闭 Blocker/Major 时不得为 pass/pass-with-notes，可注明由哪轴决定）', '归档任务完整续接卡在「上次完成」带出 journal-entry.md 的「下一步（归档时记录，可能已过期）」', '值为「无」、空或旧归档缺字段时不显示；--hook 不展开，不把 check.md 未修项灌进卡']) {
    assert.ok(help.includes(p), `根 --help 缺：${p}`);
  }
  const reviewHelp = runTrail(KIT, ['review', '--help']).stdout;
  for (const p of ['评审双轴', 'Spec（需求符合度）与 Standards（项目规范与质量）各自独立给结论与发现', '互不改写', '规范来源', 'AGENTS.md', '无成文规范，按现有代码约定检查', '总体「结论」取两轴最严', '两轴均 pass 才 pass', '有 changes-required 则总体 changes-required', '有未关闭 Blocker/Major 时不得为 pass/pass-with-notes', '旧单列表 review.md 仍兼容']) {
    assert.ok(reviewHelp.includes(p), `review --help 缺：${p}`);
  }
  const resumeHelp = runTrail(KIT, ['resume', '--help']).stdout;
  for (const p of ['归档任务完整续接卡在「上次完成」带出 journal-entry.md 的「下一步（归档时记录，可能已过期）」', '值为「无」、空或旧归档缺字段时不显示', '--hook 不展开']) {
    assert.ok(resumeHelp.includes(p), `resume --help 缺：${p}`);
  }

  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'deep-two-axes', '--title', '双轴评审批次', '--tier', 'deep']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '跑完整验证并写检查报告']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const pack = read(repo, `.trail/tasks/${id}/review-pack.md`);
    assert.match(pack, /Spec（需求符合度）/);
    assert.match(pack, /Standards（项目规范与质量）/);
    assert.match(pack, /规范来源/);
    assert.match(pack, /无成文规范，按现有代码约定检查/);
    assert.match(pack, /一条发现只归一个轴/);
    assert.match(pack, /AGENTS\.md/);
    assert.match(pack, /\.trail\/INDEX\.md/);
    assert.match(pack, /两轴各自独立给结论/);
    assert.match(pack, /总体 `结论` 只写一个，取两轴中最严重的一轴/);
    assert.match(pack, /如 Spec `pass` \+ Standards `changes-required` → 总体 `changes-required`/);
    // 评审包与回执目标格式保持原样：机器行仍只有一条且字段不变。
    const packLines = pack.split(/\r?\n/).filter((l) => /^<!-- trail-review-pack /.test(l));
    assert.equal(packLines.length, 1);
    const target = JSON.parse(packLines[0].slice('<!-- trail-review-pack '.length, -4));
    assert.deepEqual(Object.keys(target).sort(), ['codeFingerprint', 'evidenceRun', 'scopeFingerprint']);

    // 独立结论关系：Spec pass + Standards changes-required → 总体必须是 changes-required；
    // 门禁只读取单一总体 `结论`，因此会要求返工；不影响旧式单列表 review.md。
    write(
      repo,
      `.trail/tasks/${id}/review.md`,
      `# 评审：双轴评审批次\n\n- 任务：\`${id}\`\n- 审查者：评审子代理（新上下文、未改实现）\n- 规范来源：AGENTS.md、.trail/INDEX.md\n- 结论: changes-required\n\n## Spec（需求符合度）\n\n- Spec 结论：pass\n- AC 对照：\n  - AC-1：pass — src/app.js:1\n\n## Standards（项目规范与质量）\n\n- Standards 结论：changes-required\n- 发现：见 Standards 发现。\n\n### Spec 发现\n\n- 无。\n\n### Standards 发现\n\n- [未关闭] Major: src/app.js:1 — 未按项目规范命名。\n\n## 未验证 / 残余风险\n\n- 无。\n\n<!-- trail-review ${JSON.stringify(target)} -->\n`,
    );
    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /结论：changes-required/);
    r = runTrail(repo, ['next']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^下一步：trail-build$/m, '总体 changes-required 应回到 build 修复');

    // 旧式单列表 review.md（无两轴章节）仍能通过匹配的评审门与收尾。
    writeReview(repo, id, { verdict: 'pass', findings: '- 无。' });
    r = runTrail(repo, ['next']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^下一步：trail-finish$/m);
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

test('AC-3 归档遗留可续接：完整 resume 显示归档时「下一步」并标注可能过期；无值/旧归档不显示；hook 不变', () => {
  const journalTpl = readKit('.trail', 'templates', 'journal-entry.md');
  assert.match(journalTpl, /下一步：（收尾后仍要做的遗留与交接，不写「等用户同意后 close」这类收尾前步骤；没有写「无」）/);
  const finish = readKit('.agents', 'skills', 'trail-finish', 'SKILL.md');
  assert.match(finish, /下一步（收尾后仍要做的遗留与交接，不写收尾前步骤；无则「无」）/);
  const readme = readKit('README.md');
  assert.match(readme, /归档任务还带出 `journal-entry\.md` 的「下一步」（标注归档时记录，可能已过期）/);
  assert.match(readme, /值为「无」、空或旧归档缺字段时不显示；`resume --hook` 不展开该行/);

  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    // 三个任务依次收尾：有「下一步」→ 写「无」→ 旧归档缺字段。
    const mk = (slug, title, next) => {
      let r = runTrail(repo, ['new', slug, '--title', title]);
      assert.equal(r.status, 0, r.stderr);
      const id = activeTaskId(repo);
      writeBrief(repo, id);
      runTrail(repo, ['approve', id, '--note', '可以']);
      runTrail(repo, ['checkpoint', id, '--stage', 'build', '--next', '实现']);
      write(repo, 'src/app.js', 'const answer = 42;\n');
      r = runTrail(repo, ['verify']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      writeCheck(repo, id);
      writeDecisions(repo, id);
      writePitfalls(repo, id);
      writeJournalEntry(repo, id, { next });
      r = runTrail(repo, ['close', id, '--type', 'feat']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return id;
    };

    const idWithNext = mk('with-next', '有遗留任务', '后续可选：把筛选搬到服务端；旧归档不迁移');
    let r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## 上次完成/);
    assert.match(r.stdout, /- 下一步（归档时记录，可能已过期）：后续可选：把筛选搬到服务端；旧归档不迁移/);
    // hook 长度与短空闲卡不展开该行。
    r = runTrail(repo, ['resume', '--hook']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim().length <= 2000, `resume --hook too long: ${r.stdout.trim().length}`);
    assert.doesNotMatch(r.stdout, /归档时记录，可能已过期/);
    const startCtx = JSON.parse(hook(repo, 'SessionStart')).hookSpecificOutput.additionalContext;
    assert.match(startCtx, /## 上次完成/);
    assert.doesNotMatch(startCtx, /归档时记录，可能已过期|后续可选/);
    assert.ok(startCtx.length <= 2000, `hook too long: ${startCtx.length}`);

    const idNone = mk('with-none', '无遗留任务', '无');
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(idNone));
    assert.doesNotMatch(r.stdout, /- 下一步（归档时记录，可能已过期）/);

    // 旧归档缺 journal-entry.md 的「下一步」字段：不报错、不显示该行。
    const oldId = '2026-12-01-old-no-next';
    const oldDir = `.trail/archive/2026-12/${oldId}`;
    const lastArchived = findTaskDir(repo, idNone);
    assert.ok(lastArchived);
    // 从最近归档的 state.md 复制一份更晚完成的旧格式任务，只删 journal 的「下一步」字段。
    const sourceState = read(repo, `.trail/archive/${path.basename(path.dirname(lastArchived))}/${idNone}/state.md`);
    // 用足够远的未来时间，确保 latestArchivedTask（按 finished_at 降序）无论何时运行都选中它。
    const oldState = sourceState
      .replaceAll(idNone, oldId)
      .replace(/^title: .*$/m, 'title: "旧归档任务"')
      .replace(/^finished_at: .*$/m, 'finished_at: "9999-12-31T23:59:59+08:00"');
    write(repo, `${oldDir}/state.md`, oldState);
    write(repo, `${oldDir}/brief.md`, '# 简报：旧归档\n\n## 为什么做\n\n旧任务没有下一步字段。\n');
    write(repo, `${oldDir}/decisions.md`, '# 决策记录\n\n无。\n');
    write(repo, `${oldDir}/pitfalls.md`, '# 踩坑记录\n\n无。\n');
    write(repo, `${oldDir}/journal-entry.md`, '- 做了什么：旧任务。\n- 为什么：按 brief。\n- 坑：无\n- 证据：旧证据。\n');
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## 上次完成/);
    const lastDone = r.stdout.split('## 上次完成')[1].split('\n## ')[0];
    assert.match(lastDone, new RegExp(`- ${oldId} · 旧归档任务`));
    assert.doesNotMatch(lastDone, new RegExp(`- ${idWithNext} · 有遗留任务`));
    assert.doesNotMatch(lastDone, new RegExp(`- ${idNone} · 无遗留任务`));
    assert.doesNotMatch(lastDone, /- 下一步（归档时记录，可能已过期）/);
  } finally {
    cleanup(repo);
  }
});

test('AC-4 计划口径与文档同步：README/guide 与技能、模板一致且技能预算不放宽', () => {
  const tiers = readKit('docs', 'guide', 'tiers.md');
  assert.match(tiers, /验证接缝随 brief 一起批准/);
  assert.match(tiers, /每个里程碑可独立验证、可独立回滚，提交由收尾统一完成/);
  assert.match(tiers, /评审分 Spec 与 Standards 两轴/);
  assert.match(tiers, /没有成文规范时写「无成文规范，按现有代码约定检查」/);
  const usage = readKit('docs', 'guide', 'usage.md');
  assert.match(usage, /显示 `journal-entry\.md` 里收尾时写下的「下一步」/);
  assert.match(usage, /归档时记录，可能已过期/);
  const index = readKit('docs', 'guide', 'index.md');
  assert.match(index, /报告按 Spec（需求符合度）与 Standards（项目规范与质量）两轴分别给结论与发现/);

  // 技能预算仍按 docs.test.mjs 的 25399 上限，不改断言放宽；同时保留未改动技能与既有纪律。
  let total = 0;
  for (const name of skills) total += bytesOf(readKit('.agents', 'skills', name, 'SKILL.md'));
  total += bytesOf(readKit('.agents', 'skills', 'trail-check', 'references', 'reviewer.md'));
  assert.ok(total <= 25399, `技能与 reviewer 参考合计 ${total} 字节超过 25399`);
  assert.ok(25399 - total <= 150, `预算余量过大：${25399 - total}（说明上限被放宽或内容过短）`);
  const docsTest = readKit('tests', 'docs.test.mjs');
  assert.match(docsTest, /const SKILL_DOCS_BUDGET = 25399;/);
});
