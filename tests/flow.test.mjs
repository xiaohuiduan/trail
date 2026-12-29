import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  git,
  read,
  write,
  exists,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  prepareApprovedStandard,
  configureChecks,
} from './helpers.mjs';
import { DEFAULT_KNOWLEDGE_PATHS } from '../.trail/lib/constants.mjs';
import { hasExplicitNoneOrEntries, isExplicitNoneLine, parseJournalEntry, parseLogEntries } from '../.trail/lib/store.mjs';

test('A6 决策/坑接受有限、明确的「没有」写法，拒绝模糊否定；journal 字段名可加粗', () => {
  for (const line of ['无', '无。', '没有决策。', '无（本次没有需要记录的决策）', '无。本次按 brief 直接实现。', '- 没有决策。', '没有需要记录的决策。', '无；本次只有小改动。']) {
    assert.equal(isExplicitNoneLine(line, 'D'), true, `应接受为显式没有决策：${line}`);
    assert.equal(hasExplicitNoneOrEntries(`# 决策\n\n${line}\n`, 'D'), true, `应接受为已填写：${line}`);
  }
  for (const line of ['没有坑。', '无（本次没有需要记录的坑）', '无。', '无坑。', '没有需要记录的坑。']) {
    assert.equal(isExplicitNoneLine(line, 'P'), true, `应接受为显式没有坑：${line}`);
    assert.equal(hasExplicitNoneOrEntries(`# 踩坑\n\n${line}\n`, 'P'), true, `应接受为已填写：${line}`);
  }
  for (const line of ['无法验证这些决策', '无法确认有没有决策', '没有验证', '无关改动', '无明显问题']) {
    assert.equal(isExplicitNoneLine(line, 'D'), false, `不能把模糊否定当作没有决策：${line}`);
  }
  assert.equal(isExplicitNoneLine('没有验证', 'P'), false);
  assert.equal(isExplicitNoneLine('无法验证这些坑', 'P'), false);
  assert.equal(hasExplicitNoneOrEntries('# 决策\n\n无法验证这些决策\n', 'D'), false);
  assert.equal(hasExplicitNoneOrEntries('# 踩坑\n\n无法验证这些坑\n', 'P'), false);
  // 真正的条目仍按原文识别，且 parseLogEntries 返回原文（A9 只在渲染层去列表符）。
  const entries = '- D1（2026-12-27）：决定。为什么：x。放弃：y。代价：z。';
  assert.equal(hasExplicitNoneOrEntries(`# 决策\n\n${entries}\n`, 'D'), true);
  assert.deepEqual(parseLogEntries(`# 决策\n\n${entries}\n`, 'D'), [entries]);
  assert.equal(hasExplicitNoneOrEntries('# 决策\n\n<!-- trail:placeholder -->\n', 'D'), false);

  // 四种字段标签写法：普通、**标签**：、**标签：**（正文加粗仍保留）。
  const bold = parseJournalEntry(
    [
      '- **做了什么**：改了 store 的判定',
      '- **为什么：** **保留正文加粗**',
      '- 坑：无',
      '- **证据**: 见 evidence.md Run 1',
      '- 下一步：无',
    ].join('\n'),
  );
  assert.equal(bold.ok, true, bold.problems.join('；'));
  assert.equal(bold.fields['做了什么'], '改了 store 的判定');
  assert.equal(bold.fields['为什么'], '**保留正文加粗**');
  assert.equal(bold.fields['证据'], '见 evidence.md Run 1');
  const plain = parseJournalEntry('- 做了什么：**重点**\n- 为什么：按 brief\n- 坑：无\n- 证据：Run 1\n- 下一步：无');
  assert.equal(plain.ok, true);
  assert.equal(plain.fields['做了什么'], '**重点**', '未加粗标签时不应吃掉正文的 **');
});

test('A6 收尾门：显式「没有」写法与加粗字段能通过，模糊否定仍被拒', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'none-forms', '--title', '显式没有写法']);
    assert.equal(r.status, 0, r.stderr);
    let id = activeTaskId(repo);
    writeBrief(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    assert.equal(r.status, 0, r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id, '无（本次没有需要记录的决策）');
    writePitfalls(repo, id, '没有坑。');
    write(
      repo,
      `.trail/tasks/${id}/journal-entry.md`,
      '- **做了什么**：把 answer 改为 42\n- **为什么：** **按 brief 直接实现**\n- 坑：无\n- **证据**: evidence.md Run 1\n- 下一步：无\n',
    );
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);

    // 同样的流程，decisions 写成模糊否定 → 仍被硬门拒绝。
    r = runTrail(repo, ['new', 'vague-none', '--title', '模糊否定']);
    assert.equal(r.status, 0, r.stderr);
    id = activeTaskId(repo);
    writeBrief(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    assert.equal(r.status, 0, r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id, '无法验证这些决策');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /decisions\.md 仍未填写/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '被拒时任务不应归档');
  } finally {
    cleanup(repo);
  }
});

test('A7 approve 的 --note 必填且去空白后非空；非空通过，重批同样校验', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'approve-note', '--title', '批准原话']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    writeBrief(repo, id);

    for (const args of [['approve', id], ['approve', id, '--note', ''], ['approve', id, '--note', '   \t ']]) {
      r = runTrail(repo, args, { allowFail: true });
      assert.equal(r.status, 1, `应拒绝：${args.join(' ')}\n${r.stdout}`);
      assert.match(r.stderr, /--note/);
      assert.match(r.stderr, /不能为空|缺少/);
      assert.match(read(repo, `.trail/tasks/${id}/state.md`), /approved_at: null/);
    }

    r = runTrail(repo, ['approve', id, '--note', '  可以，按这个做  ']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/state.md`), /approved_note: "可以，按这个做"/);

    // 改 brief 触发重批：缺 note / 空白 note 仍退出 1，非空才通过。
    write(repo, `.trail/tasks/${id}/brief.md`, `${read(repo, `.trail/tasks/${id}/brief.md`)}\n补充说明。\n`);
    for (const args of [['approve', id], ['approve', id, '--note', '  ']]) {
      r = runTrail(repo, args, { allowFail: true });
      assert.equal(r.status, 1, `重批应拒绝：${args.join(' ')}`);
      assert.match(r.stderr, /--note/);
    }
    r = runTrail(repo, ['approve', id, '--note', '新范围也可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/state.md`), /approved_note: "新范围也可以"/);
  } finally {
    cleanup(repo);
  }
});

test('A8 config.checks 为空时 new 警告但仍成功；非空不警告', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    configureChecks(repo, []);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: empty checks']);
    let r = runTrail(repo, ['new', 'empty-checks', '--title', '空检查配置']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已创建任务/);
    assert.match(r.stdout, /checks 为空[^\n]*trail verify --cmd|checks 为空[^\n]*配置检查命令/);
    assert.ok(exists(repo, `.trail/tasks/${activeTaskId(repo)}/state.md`), '空 checks 不应阻止建任务');

    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    r = runTrail(repo2, ['new', 'has-checks', '--title', '已配检查']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /checks 为空/);
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});

test('A9 续接卡决策/坑行只出现单层列表符；parseLogEntries 仍返回原文', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    writeDecisions(repo, id, '- D1（2026-12-24）：筛选在客户端做，接口保持不动。为什么：数据量小。放弃：服务端过滤。代价：数据大时需迁移。');
    writePitfalls(repo, id, '- P1（2026-12-24）：空查询时 includes 会匹配全部。根因：未先判空。修法：先 trim。避免：加测试。');
    let r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /^\s+- - /m, '续接卡不应出现双层列表符');
    assert.match(r.stdout, /^  - D1（2026-12-24）：筛选在客户端做/m);
    assert.match(r.stdout, /^  - P1（2026-12-24）：空查询时 includes 会匹配全部/m);
    r = runTrail(repo, ['resume', '--hook']);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /- - /);

    // 解析器保持原文（带原始列表符），A9 只在渲染层处理。
    const parsed = parseLogEntries(read(repo, `.trail/tasks/${id}/decisions.md`), 'D');
    assert.equal(parsed.length, 1);
    assert.match(parsed[0], /^- D1（/);
  } finally {
    cleanup(repo);
  }
});

test('A2 默认知识路径不含 AGENTS.md', () => {
  assert.equal(DEFAULT_KNOWLEDGE_PATHS.includes('AGENTS.md'), false);
  assert.equal(DEFAULT_KNOWLEDGE_PATHS.includes('.agents'), false);
});
