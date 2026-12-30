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

function parseNext(stdout) {
  const pick = (re, label) => {
    const m = stdout.match(re);
    assert.ok(m, `trail next 输出缺少${label}：\n${stdout}`);
    return m[1].trim();
  };
  return {
    action: pick(/^下一步：([a-z-]+)\s*$/m, '“下一步”'),
    reason: pick(/^原因：(.+)$/m, '“原因”'),
    human: pick(/^需要人：(是|否)\s*$/m, '“需要人”'),
    consent: pick(/^收尾提交需用户同意：(是|否)\s*$/m, '“收尾提交需用户同意”'),
    stdout,
  };
}

function getNext(repo) {
  const r = runTrail(repo, ['next']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return parseNext(r.stdout);
}

function expectNext(repo, action, patterns = []) {
  const next = getNext(repo);
  assert.equal(next.action, action, `下一步应为 ${action}；输出：\n${next.stdout}`);
  for (const p of patterns) assert.match(next.reason, p, `原因不符（期望 ${p}）：${next.reason}`);
  return next;
}

function stateData(repo, id) {
  return parseFrontmatter(read(repo, `.trail/tasks/${id}/state.md`)).data;
}

function lastEvidenceJson(repo, id) {
  const text = read(repo, `.trail/tasks/${id}/evidence.md`);
  const all = [...text.matchAll(/<!--\s*trail-evidence\s+(\{[\s\S]*?\})\s*-->/g)];
  assert.ok(all.length > 0, 'evidence.md 应有机器行');
  return JSON.parse(all[all.length - 1][1]);
}

function machineObjects(text, tag) {
  return [...text.matchAll(new RegExp(`<!--\\s*${tag}\\s+(\\{[\\s\\S]*?\\})\\s*-->`, 'g'))].map((m) => JSON.parse(m[1]));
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

function assertReadOnly(repo, fn, label) {
  const before = snapshotTree(repo);
  fn();
  assert.deepEqual(snapshotTree(repo), before, `${label} 不应改动工作区任何文件`);
}

/** Standard：已批准、已实现、Run 1 已通过、check 已写好回执、进入可判定阶段。 */
function buildGreenStandard(repo) {
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  let r = runTrail(repo, ['new', 'scope-demo', '--title', '范围与检查绑定演示']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = activeTaskId(repo);
  writeBrief(repo, id);
  writeDecisions(repo, id, '无。');
  writePitfalls(repo, id, '无。');
  writeJournalEntry(repo, id);
  r = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  write(repo, 'src/app.js', 'const answer = 42;\n');
  r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '实现完成，等待验证与检查']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return id;
}

test('AC-1/AC-2 Standard：批准绑定 brief 范围，检查绑定最新证据与指纹；重批后旧检查失效', () => {
  const repo = makeRepo();
  try {
    const id = buildGreenStandard(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    const approved = stateData(repo, id);
    assert.match(String(approved.approved_scope), /^[0-9a-f]{64}$/, 'approve 应写入 64 位十六进制 approved_scope');
    const scope1 = approved.approved_scope;

    // 原样重复批准被拒（不刷新时间与摘要）。
    let r = runTrail(repo, ['approve', id, '--note', '再确认一次'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /批准过当前范围|不要重复盖章/);
    assert.equal(stateData(repo, id).approved_scope, scope1);

    // verify 写入 Run 编号、范围摘要与代码指纹；checker 写 trail-check 回执指向 Run 1。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 1, 'evidence 机器行应带 run 编号');
    assert.equal(ev.scopeFingerprint, scope1, 'evidence 机器行应带当前范围摘要');
    assert.match(ev.codeFingerprint, /^[0-9a-f]{16}$/);
    assert.match(read(repo, taskFile('evidence.md')), /## Run 1/);
    writeCheck(repo, id);
    assert.deepEqual(machineObjects(read(repo, taskFile('check.md')), 'trail-check'), [{ evidenceRun: 1 }]);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/, /无需独立评审/]);

    // 只改任务记录、journal 内容、知识文档，或仅换行符差异，不使批准/检查/证据失效。
    writeDecisions(repo, id, '- D1（2026-12-27）：复用现有常量。为什么：改动面最小。放弃：抽配置。代价：后续再抽。');
    writePitfalls(repo, id, '- P1（2026-12-27）：先判空再处理。根因：漏判。修法：补判空。避免：补空输入用例。');
    append(repo, taskFile('progress.md'), '\n- [x] 实现常量 — evidence.md Run 1\nRuling: 不抽配置 — 最小改动 — 后续重抽\n');
    writeJournalEntry(repo, id, { what: '把 src/app.js 的 answer 改成 42。', evidence: 'Run 1 pass，check 回执 Run 1。' });
    write(repo, 'docs/note.md', '# 知识\n\n仅知识文档变化不应让检查失效。\n');
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);

    const briefText = read(repo, taskFile('brief.md'));
    write(repo, taskFile('brief.md'), briefText.replace(/\n/g, '\r\n'));
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);
    write(repo, taskFile('brief.md'), briefText);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);

    // 批准后修改 brief 的 AC：next 停在重新批准，close 拒绝并说明批准范围已变化。
    writeBrief(repo, id, { acs: ['answer 改为 900', 'type-check 与 test 通过'] });
    let next = expectNext(repo, 'wait-approval', [/批准范围已变化/, /approve --note/]);
    assert.equal(next.human, '是');
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /批准范围已变化/);
    assert.match(r.stderr, /重新批准/);
    assert.ok(exists(repo, taskFile('state.md')), '被拒后任务不应归档');

    // 用户看过新范围后带新 --note 重新批准。
    r = runTrail(repo, ['approve', id, '--note', '范围改成 900，可以继续'], { allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已记录用户批准/);
    assert.match(r.stdout, /重新批准当前范围/);
    const afterReapprove = stateData(repo, id);
    assert.match(String(afterReapprove.approved_scope), /^[0-9a-f]{64}$/);
    assert.notEqual(afterReapprove.approved_scope, scope1, '重批应写入新范围摘要');
    assert.equal(afterReapprove.approved_note, '范围改成 900，可以继续');
    next = expectNext(repo, 'trail-build', [/阶段为 build/]);
    assert.equal(next.consent, '否');

    // 重批后：变更前范围上的旧检查仍不能通过（代码未变，但范围摘要已不同）。
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '按新范围重新验证']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    expectNext(repo, 'trail-check', [/范围摘要与当前批准范围不一致|范围/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /范围摘要与当前批准范围不一致/);

    // 只重跑 verify 得到 Run 2 也不够：旧检查回执仍指向 Run 1。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 2);
    assert.equal(ev.scopeFingerprint, afterReapprove.approved_scope);
    expectNext(repo, 'trail-check', [/回执已过期/, /指向 Run 1/, /最新证据是 Run 2/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /回执已过期/);

    // 更新检查使其对应新范围与 Run 2 后才通过。
    writeCheck(repo, id);
    assert.deepEqual(machineObjects(read(repo, taskFile('check.md')), 'trail-check'), [{ evidenceRun: 2 }]);
    expectNext(repo, 'trail-finish', [/绑定当前范围与代码/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(r.stdout, /检查：pass · AC 2\/2/);
  } finally {
    cleanup(repo);
  }
});

test('AC-1/AC-3 Deep：design/plan 纳入批准范围，审阅目标绑定范围+代码+最新证据 Run，变化后必须 scoped 复审', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-binding', '--title', '深审阅目标绑定演示', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '设计和计划可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope1 = stateData(repo, id).approved_scope;
    assert.match(String(scope1), /^[0-9a-f]{64}$/);
    expectNext(repo, 'trail-build', [/阶段为 build/]);

    // 仅换行符变化不要求重批。
    const designText = read(repo, taskFile('design.md'));
    const planText = read(repo, taskFile('plan.md'));
    write(repo, taskFile('design.md'), designText.replace(/\n/g, '\r\n'));
    write(repo, taskFile('plan.md'), planText.replace(/\n/g, '\r\n'));
    expectNext(repo, 'trail-build', [/阶段为 build/]);
    write(repo, taskFile('design.md'), designText);
    write(repo, taskFile('plan.md'), planText);

    // 改 design.md：批准范围变化。
    write(repo, taskFile('design.md'), `${designText}\n补充：所有新增边界都必须先有失败测试。\n`);
    expectNext(repo, 'wait-approval', [/批准范围已变化/, /design\.md/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /批准范围已变化/);
    r = runTrail(repo, ['approve', id, '--note', '新设计可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    expectNext(repo, 'trail-build');
    const scope2 = stateData(repo, id).approved_scope;
    assert.notEqual(scope2, scope1);

    // 改 plan.md：同样需要重批。
    const plan2 = read(repo, taskFile('plan.md'));
    write(repo, taskFile('plan.md'), `${plan2}\n补充：M2 增加回滚演练。\n`);
    expectNext(repo, 'wait-approval', [/批准范围已变化/, /plan\.md/]);
    r = runTrail(repo, ['approve', id, '--note', '新计划也可以']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope3 = stateData(repo, id).approved_scope;
    assert.notEqual(scope3, scope2);
    expectNext(repo, 'trail-build');

    // 实现 + 验证 + 检查。
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '实现完成，等待验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 1);
    assert.equal(ev.scopeFingerprint, scope3);
    writeCheck(repo, id);
    expectNext(repo, 'trail-review', [/需要独立评审|评审/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /Deep 档必做独立评审|需要独立评审/);

    // 正式出包：目标写入 review-pack.md，review.md 只生成骨架、不代写回执。
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已生成评审包/);
    const packText1 = read(repo, taskFile('review-pack.md'));
    const packTargets1 = machineObjects(packText1, 'trail-review-pack');
    assert.equal(packTargets1.length, 1);
    const code1 = computeFingerprints(repo, readConfig(repo)).codeFingerprint;
    assert.deepEqual(packTargets1[0], { scopeFingerprint: scope3, codeFingerprint: code1, evidenceRun: 1 });
    const skeleton = read(repo, taskFile('review.md'));
    assert.match(skeleton, /结论: pending/);
    assert.doesNotMatch(skeleton, /<!--\s*trail-review(?![-\w])/, 'review.md 骨架不能代写 reviewer 回执');
    expectNext(repo, 'trail-review', [/pending/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /结论不是 pass\/pass-with-notes/);

    // reviewer 写入同目标回执与 pass。
    writeReview(repo, id, { verdict: 'pass' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), packTargets1);
    expectNext(repo, 'trail-finish', [/评审通过|独立评审/]);
    // 已有报告时只读查询不改任何文件。
    assertReadOnly(repo, () => {
      r = runTrail(repo, ['review', id]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /绑定：评审包目标、review\.md 回执与当前/);
      expectNext(repo, 'trail-finish');
      r = runTrail(repo, ['resume']);
      assert.equal(r.status, 0, r.stderr);
    }, '已有 review.md 时 review / next / resume');

    // 改代码后：只重验 Run 2 + 更新 check 不够，旧评审包与旧回执都失效。
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 2);
    const packBefore = read(repo, taskFile('review-pack.md'));
    // 检查回执尚未更新时 --prepare 必须拒绝，且不写新目标。
    r = runTrail(repo, ['review', '--prepare', '--task', id], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /无法生成评审包/);
    assert.match(r.stderr, /回执已过期|回执/);
    assert.equal(read(repo, taskFile('review-pack.md')), packBefore, '前置条件不满足时不得改写 review-pack.md');
    expectNext(repo, 'trail-check', [/回执已过期/]);

    writeCheck(repo, id);
    assert.deepEqual(machineObjects(read(repo, taskFile('check.md')), 'trail-check'), [{ evidenceRun: 2 }]);
    expectNext(repo, 'trail-review', [/评审已过期/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审已过期|评审回执/);

    // 重出包得到新目标（新代码指纹 + Run 2），旧回执仍不能通过。
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const packTargets2 = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.equal(packTargets2.length, 1);
    assert.deepEqual(packTargets2[0], { scopeFingerprint: scope3, codeFingerprint: ev.codeFingerprint, evidenceRun: 2 });
    assert.notEqual(packTargets2[0].codeFingerprint, packTargets1[0].codeFingerprint);
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), packTargets1, '重出包不覆盖 review.md 的旧回执');
    expectNext(repo, 'trail-review', [/评审回执已过期/, /--prepare/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审回执已过期/);

    // scoped 复审：替换回执为新目标后通过。
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- [未关闭] Minor: src/app.js:1 — 可补空态用例；已记入 progress.md Deferred minor' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), packTargets2);
    expectNext(repo, 'trail-finish', [/评审通过/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
  } finally {
    cleanup(repo);
  }
});

test('AC-3 重批范围后即使重验并更新检查，旧评审目标仍失效，需重新出包与 scoped 复审', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-scope-review', '--title', '范围变化后的复审', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '开始实现']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope1 = stateData(repo, id).approved_scope;
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeReview(repo, id, { verdict: 'pass' });
    expectNext(repo, 'trail-finish', [/评审通过/]);

    // 批准后改 brief 的 AC → 重批 → 重验 + 更新检查；仅范围变化也必须重新出包与复审。
    writeBrief(repo, id, { acs: ['answer 改为 900', 'type-check 与 test 通过'] });
    expectNext(repo, 'wait-approval', [/批准范围已变化/]);
    r = runTrail(repo, ['approve', id, '--note', '按 900 的新范围继续']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const scope2 = stateData(repo, id).approved_scope;
    assert.notEqual(scope2, scope1);
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '按新范围重新验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 尚未重验：证据与检查都要更新。
    expectNext(repo, 'trail-check', [/范围摘要与当前批准范围不一致|范围/]);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const ev = lastEvidenceJson(repo, id);
    assert.equal(ev.run, 2);
    assert.equal(ev.scopeFingerprint, scope2);
    expectNext(repo, 'trail-check', [/回执已过期/]);
    writeCheck(repo, id);

    expectNext(repo, 'trail-review', [/评审已过期/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审已过期/);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const targets = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.deepEqual(targets, [{ scopeFingerprint: scope2, codeFingerprint: ev.codeFingerprint, evidenceRun: 2 }]);
    expectNext(repo, 'trail-review', [/评审回执已过期/]);
    writeReview(repo, id, { verdict: 'pass' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), targets);
    expectNext(repo, 'trail-finish', [/评审通过/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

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

test('AC-4 首次需要评审：条件不满足只报原因不写文件；自动出包只写骨架与目标、不代写回执；纯查询只读', () => {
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

    // 尚无通过证据/检查：next 指 trail-check；review 查询只报原因，不写任何文件。
    expectNext(repo, 'trail-check', [/没有验证证据|trail:placeholder|未绑定/]);
    assertReadOnly(repo, () => {
      r = runTrail(repo, ['review', id]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /评审要求：必须/);
      assert.match(r.stdout, /暂不能出包/);
      assert.match(r.stdout, /未生成/);
      r = runTrail(repo, ['review', '--prepare', '--task', id], { allowFail: true });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /无法生成评审包/);
    }, '条件不满足时 review 自动/--prepare');
    assert.equal(exists(repo, taskFile('review-pack.md')), false);
    assert.equal(exists(repo, taskFile('review.md')), false);

    // 验证 + 写检查后，首次需要评审且没有 review.md：普通 review 自动出包，但只写骨架。
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已生成评审包/);
    assert.ok(exists(repo, taskFile('review-pack.md')));
    assert.ok(exists(repo, taskFile('review.md')));
    const packTargets = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.equal(packTargets.length, 1);
    assert.equal(packTargets[0].evidenceRun, 1);
    const skeleton = read(repo, taskFile('review.md'));
    assert.match(skeleton, /结论: pending/);
    assert.doesNotMatch(skeleton, /<!--\s*trail-review(?![-\w])/, '自动出包不能代写 reviewer 回执');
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

test('返工回归：Deep 评审 changes-required 后修复并更新证据/检查，旧目标失效的评审回 trail-review，重新出包并 scoped 复审后通过', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-rereview', '--title', '驳回后的复审路径', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '按设计开始']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '实现完成，待验证与评审']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 对当前目标的评审结论仍驱动 build：changes-required 与未关闭 Major 都要先修。
    writeReview(repo, id, {
      verdict: 'changes-required',
      findings: '- [未关闭] Major: src/app.js:1 — answer 仍是 42，需按 AC 改为 43',
    });
    expectNext(repo, 'trail-build', [/changes-required|未关闭 Blocker\/Major/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /changes-required/);

    // build 修复 → 重验 Run 2 → 检查回执改到 Run 2。旧评审目标失效后不能继续驱动 build。
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(lastEvidenceJson(repo, id).run, 2);
    expectNext(repo, 'trail-check', [/回执已过期/]);
    writeCheck(repo, id);
    expectNext(repo, 'trail-review', [/评审已过期/, /重出包/, /scoped 复审/]);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /评审已过期/);
    assert.ok(exists(repo, taskFile('state.md')), '被拒后任务不应归档');

    // 重出包得到新目标（Run 2）；旧报告里的回执与 changes-required 仍不能放行。
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const newTargets = machineObjects(read(repo, taskFile('review-pack.md')), 'trail-review-pack');
    assert.deepEqual(newTargets, [currentReviewTarget(repo, id)]);
    assert.equal(newTargets[0].evidenceRun, 2);
    expectNext(repo, 'trail-review', [/评审回执已过期/]);

    // scoped 复审更新结论与回执后通过。
    writeReview(repo, id, { verdict: 'pass' });
    assert.deepEqual(machineObjects(read(repo, taskFile('review.md')), 'trail-review'), newTargets);
    expectNext(repo, 'trail-finish', [/评审通过/]);
    r = runTrail(repo, ['close', id, '--type', 'feat', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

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
