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
  runNode,
  git,
  exists,
  read,
  write,
  activeTaskId,
  writeBrief,
  writeDesignPlan,
  writeCheck,
  writeReview,
} from './helpers.mjs';

function parseNext(stdout) {
  const pick = (re, label) => {
    const match = stdout.match(re);
    assert.ok(match, `trail next 输出缺少${label}：\n${stdout}`);
    return match[1].trim();
  };
  return {
    action: pick(/^下一步：([a-z-]+)\s*$/m, '“下一步”'),
    reason: pick(/^原因：(.+)$/m, '“原因”'),
    human: pick(/^需要人：(是|否)\s*$/m, '“需要人”'),
    consent: pick(/^收尾提交需用户同意：(是|否)\s*$/m, '“收尾提交需用户同意”'),
  };
}

function getNext(repo) {
  const r = runTrail(repo, ['next']);
  assert.equal(r.status, 0, r.stderr);
  return { ...parseNext(r.stdout), stdout: r.stdout };
}

function hook(repo, event) {
  const r = runNode([path.join(repo, '.trail', 'zcode-hook.mjs')], {
    cwd: repo,
    input: JSON.stringify({ hook_event_name: event, cwd: repo, session_id: 'test-session' }),
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function expectAction(next, action, { human, consent } = {}) {
  assert.equal(next.action, action, `下一步应为 ${action}；输出：\n${next.stdout || next.reason}`);
  if (human) assert.equal(next.human, human, `需要人应为 ${human}；理由：${next.reason}`);
  if (consent) assert.equal(next.consent, consent, `收尾提交需用户同意应为 ${consent}；理由：${next.reason}`);
}

function snapshotTree(root) {
  const out = {};
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(root, ...relDir.split('/')) : root;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (!relDir && ent.name === '.git') continue;
      const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(root, ...relPath.split('/'));
      const stat = fs.statSync(abs);
      if (ent.isDirectory()) {
        out[relPath] = { type: 'dir', mtimeMs: stat.mtimeMs };
        stack.push(relPath);
      } else if (ent.isFile()) {
        out[relPath] = {
          type: 'file',
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'),
        };
      }
    }
  }
  return out;
}

test('trail next 判定表：批准、阻塞、阶段、检查、证据与评审门', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let next = getNext(repo);
    expectAction(next, 'idle', { human: '否', consent: '否' });
    assert.match(next.reason, /没有活跃任务/);
    let resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /^- 下一步：idle$/m);

    let r = runTrail(repo, ['new', 'next-table', '--title', '下一步判定表', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    const task = (name) => `.trail/tasks/${id}/${name}`;

    // 未批准：Deep 的 brief、design、plan 都是批准材料；未就绪先回 think，就绪才等批准。
    next = getNext(repo);
    expectAction(next, 'trail-think', { human: '否', consent: '否' });
    assert.match(next.reason, /尚未批准/);
    assert.match(next.reason, /brief\.md/);
    assert.match(next.reason, /design\.md/);
    assert.match(next.reason, /plan\.md/);

    writeBrief(repo, id);
    next = getNext(repo);
    expectAction(next, 'trail-think');
    assert.match(next.reason, /design\.md/);
    assert.match(next.reason, /plan\.md/);

    writeDesignPlan(repo, id);
    next = getNext(repo);
    expectAction(next, 'wait-approval', { human: '是', consent: '否' });
    assert.match(next.reason, /等待用户明确批准/);

    r = runTrail(repo, ['approve', id, '--note', '开始实现吧']);
    assert.equal(r.status, 0, r.stderr);
    next = getNext(repo);
    expectAction(next, 'trail-build', { human: '否', consent: '否' });
    assert.match(next.reason, /阶段为 build/);

    // 阻塞优先于任何阶段和后续门。
    r = runTrail(repo, ['checkpoint', id, '--blockers', '等外部接口确认']);
    assert.equal(r.status, 0, r.stderr);
    next = getNext(repo);
    expectAction(next, 'blocked', { human: '是', consent: '否' });
    assert.match(next.reason, /外部接口确认/);
    runTrail(repo, ['checkpoint', id, '--blockers', '']);
    expectAction(getNext(repo), 'trail-build');

    // 已批准但批准材料被删成占位：这是记录矛盾，不能继续推进。
    const goodBrief = read(repo, task('brief.md'));
    write(repo, task('brief.md'), '# 简报\n\n<!-- trail:placeholder -->\n');
    next = getNext(repo);
    expectAction(next, 'blocked', { human: '是', consent: '否' });
    assert.match(next.reason, /记录不一致/);
    assert.match(next.reason, /brief\.md/);
    write(repo, task('brief.md'), goodBrief);
    expectAction(getNext(repo), 'trail-build');

    // stage=check 仍是模板：检查报告未完成，不能跳到 finish/review。
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '等待检查']);
    assert.equal(r.status, 0, r.stderr);
    next = getNext(repo);
    expectAction(next, 'trail-check', { human: '否', consent: '否' });
    assert.match(next.reason, /检查报告尚未完成/);
    resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /^- 下一步：trail-check$/m);
    assert.ok(resume.stdout.includes(`原因：${next.reason}`), '完整续接卡应包含与 trail next 相同的判定原因');
    assert.ok(resume.stdout.includes('人读备注（state.next）：等待检查'), 'state.next 应作为人读备注保留');

    // check 结论 fail：即使在 stage=check 或错误提前标成 stage=finish，都回 build。
    writeCheck(repo, id, {
      verdict: 'fail',
      rows: [
        ['AC-1', 'fail', 'src/app.js 仍是 41'],
        ['AC-2', 'fail', '修复后重跑 verify'],
      ],
    });
    next = getNext(repo);
    expectAction(next, 'trail-build', { human: '否', consent: '否' });
    assert.match(next.reason, /检查报告结论为 fail/);
    r = runTrail(repo, ['checkpoint', id, '--stage', 'finish', '--next', '误标为待收尾']);
    assert.equal(r.status, 0, r.stderr);
    next = getNext(repo);
    expectAction(next, 'trail-build');
    assert.match(next.reason, /检查报告结论为 fail/);

    // check 自报 pass 但漏了 AC：报告不一致，先回 check；补齐后仍缺证据也回 check。
    writeCheck(repo, id, { rows: [['AC-1', 'pass', 'src/app.js 的 answer 已改为 42']] });
    next = getNext(repo);
    expectAction(next, 'trail-check', { human: '否', consent: '否' });
    assert.match(next.reason, /缺少 AC-2/);

    // check pass 但没有证据：回 check 取新鲜证据，不能直接评审或收尾。
    writeCheck(repo, id);
    next = getNext(repo);
    expectAction(next, 'trail-check', { human: '否', consent: '否' });
    assert.match(next.reason, /没有验证证据/);

    // 真实 trail verify 生成证据。Deep 必做评审，stage=finish 但 review 未生成 → review。
    const app = 'const answer = 42;\n';
    write(repo, 'src/app.js', app);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    next = getNext(repo);
    expectAction(next, 'trail-review', { human: '否', consent: '否' });
    assert.match(next.reason, /评审/);
    assert.match(next.reason, /review\.md/);

    // 证据 pass 但只覆盖单项检查：回 check 跑全量 verify。
    r = runTrail(repo, ['verify', '--name', 'test']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    next = getNext(repo);
    expectAction(next, 'trail-check');
    assert.match(next.reason, /缺少 type-check/);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 新证据是 Run 3：检查回执必须更新到最新通过 Run，旧回执不能沿用。
    writeCheck(repo, id);
    expectAction(getNext(repo), 'trail-review');

    // 验证后改代码 → 证据过期回 check；恢复同一内容后同一份证据重新有效。
    write(repo, 'src/app.js', `${app}\n// 验证后仍改代码\n`);
    next = getNext(repo);
    expectAction(next, 'trail-check');
    assert.match(next.reason, /过期/);
    write(repo, 'src/app.js', app);
    expectAction(getNext(repo), 'trail-review');

    // 测试文件也纳入证据指纹：验证后新增测试同样过期；删掉后指纹回到原位。
    write(repo, 'tests/smoke.test.js', 'export const smoke = true;\n');
    next = getNext(repo);
    expectAction(next, 'trail-check');
    assert.match(next.reason, /过期/);
    fs.rmSync(path.join(repo, 'tests'), { recursive: true, force: true });
    expectAction(getNext(repo), 'trail-review');

    // 最新 evidence 非 pass 回 check；恢复代码并不会把最近一次 fail 变回 pass，必须重验。
    write(repo, 'src/app.js', 'const answer = ;\n');
    r = runTrail(repo, ['verify'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    next = getNext(repo);
    expectAction(next, 'trail-check');
    assert.match(next.reason, /最新一次 verify 的结果不是 pass/);
    write(repo, 'src/app.js', app);
    expectAction(getNext(repo), 'trail-check');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    expectAction(getNext(repo), 'trail-review');

    // 普通 review 只读、不出包；显式 --prepare 才写 review.md 骨架（仍 pending）→ review。
    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /已生成评审包/);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已生成评审包/);
    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /结论：pending/);
    next = getNext(repo);
    expectAction(next, 'trail-review');
    assert.match(next.reason, /pending|尚未完成|未出有效结论/);

    writeReview(repo, id, { verdict: 'changes-required' });
    next = getNext(repo);
    expectAction(next, 'trail-build', { human: '否', consent: '否' });
    assert.match(next.reason, /changes-required/);

    writeReview(repo, id, {
      verdict: 'pass',
      findings: '- [未关闭] Major: src/app.js:1 — 缺少边界校验',
    });
    next = getNext(repo);
    expectAction(next, 'trail-build');
    assert.match(next.reason, /未关闭 Blocker\/Major/);
    assert.match(next.reason, /缺少边界校验/);

    // 需要评审且仅剩不阻塞 Minor 的 pass-with-notes：所有门通过，进入 finish 并标记人工提交门。
    writeReview(repo, id, {
      verdict: 'pass-with-notes',
      findings: '- [未关闭] Minor: src/app.js:1 — 可补一个空态用例；已记入 Deferred minors',
    });
    next = getNext(repo);
    expectAction(next, 'trail-finish', { human: '是', consent: '是' });
    assert.match(next.reason, /评审通过/);
    assert.match(next.reason, /明确同意/);
    resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /^- 下一步：trail-finish$/m);
    assert.ok(resume.stdout.includes(`原因：${next.reason}`), 'finish 的续接卡原因应与 trail next 相同');
    assert.ok(resume.stdout.includes('需要人：是 · 收尾提交需用户同意：是'));
    assert.ok(resume.stdout.includes('人读备注（state.next）：误标为待收尾'));

    // 即使所有门通过，出现阻塞仍先停；解除阻塞后才回到 finish。
    runTrail(repo, ['checkpoint', id, '--blockers', '等法务确认']);
    next = getNext(repo);
    expectAction(next, 'blocked', { human: '是', consent: '否' });
    runTrail(repo, ['checkpoint', id, '--blockers', '']);
    expectAction(getNext(repo), 'trail-finish');

    // 多个活跃任务是记录矛盾：判断 blocked，不任选一个推进。
    fs.cpSync(path.join(repo, '.trail', 'tasks', id), path.join(repo, '.trail', 'tasks', `${id}-copy`), { recursive: true });
    next = getNext(repo);
    expectAction(next, 'blocked', { human: '是', consent: '否' });
    assert.match(next.reason, /2 个活跃任务/);
  } finally {
    cleanup(repo);
  }
});

test('trail next 与完整 resume 只读且同判定；无需评审的 Standard 过门后进入 finish', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });

    // 空库：idle；next 与 resume 都不创建目录、记录或 hook 输出文件。
    const idleBefore = snapshotTree(repo);
    let next = getNext(repo);
    expectAction(next, 'idle', { human: '否', consent: '否' });
    assert.deepEqual(snapshotTree(repo), idleBefore, 'idle 时 trail next 不应改动工作区');
    let resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /^- 下一步：idle$/m);
    assert.ok(resume.stdout.includes(`原因：${next.reason}`));
    assert.deepEqual(snapshotTree(repo), idleBefore, 'idle 时完整 trail resume 不应改动工作区');

    let r = runTrail(repo, ['new', 'readonly-demo', '--title', '只读续接演示']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    const task = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '开始实现吧']);
    assert.equal(r.status, 0, r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '检查完成，待收尾']);
    assert.equal(r.status, 0, r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);

    next = getNext(repo);
    expectAction(next, 'trail-finish', { human: '是', consent: '是' });
    assert.match(next.reason, /无需独立评审/);
    assert.match(next.reason, /明确同意/);
    assert.equal(next.action, 'trail-finish');

    // 快照覆盖任务记录、NOW、evidence、日志、源码、配置与安装元数据（只排除 .git 内部）。
    const before = snapshotTree(repo);
    next = getNext(repo);
    expectAction(next, 'trail-finish', { human: '是', consent: '是' });
    assert.deepEqual(snapshotTree(repo), before, 'trail next 不应改动任务记录、NOW、evidence、日志或任何工作区文件');

    resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.deepEqual(snapshotTree(repo), before, '完整 trail resume 不应改动任何工作区文件');
    assert.match(resume.stdout, /^- 下一步：trail-finish$/m);
    assert.ok(resume.stdout.includes(`原因：${next.reason}`), 'resume 应显示与 trail next 相同的机器原因');
    assert.ok(resume.stdout.includes('需要人：是 · 收尾提交需用户同意：是'));
    assert.ok(resume.stdout.includes('人读备注（state.next）：检查完成，待收尾'));
    assert.ok(resume.stdout.includes(`原因：${next.reason}`));
    assert.equal(resume.stdout.includes('下一步：trail-finish'), true);

    // Standard 的 config.review.mode=always 也必须由同一个 reviewRequirement 生效。
    // 先改配置：配置纳入证据指纹，旧 evidence 立刻过期 → trail-check；重验后缺评审 → trail-review。
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    cfg.review = { ...(cfg.review || {}), mode: 'always' };
    write(repo, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    next = getNext(repo);
    expectAction(next, 'trail-check', { human: '否', consent: '否' });
    assert.match(next.reason, /过期/);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 配置变化后重验得到新 Run，检查回执同步更新才能进入评审。
    writeCheck(repo, id);
    next = getNext(repo);
    expectAction(next, 'trail-review');
    assert.match(next.reason, /config\.review\.mode=always|评审/);

    writeReview(repo, id, { verdict: 'pass' });
    next = getNext(repo);
    expectAction(next, 'trail-finish', { human: '是', consent: '是' });
  } finally {
    cleanup(repo);
  }
});
