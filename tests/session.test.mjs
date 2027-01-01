import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  resolveSession,
  sessionKey,
  makeOwner,
  readOwner,
  writeOwner,
  createOwnerExclusive,
  removeOwner,
  ensureTaskWritable,
  claimOwner,
  ownerLabel,
  ownerStoredLabel,
  ownerAllowsWrite,
  ownerBelongsTo,
  ownerFilePath,
  ownerFileRel,
  sessionLabel,
} from '../.trail/lib/session.mjs';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trail-session-'));
}

function rmTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch {
    /* Windows 偶发占用时留给系统清理 */
  }
}

test('会话身份：优先级、匿名键、空值与原始 ID 不落盘', () => {
  assert.equal(resolveSession({}), null);
  assert.equal(resolveSession(undefined ?? {}), null);
  assert.equal(resolveSession({ TRAIL_SESSION_ID: '   ', DSH_SESSION_ID: '\t\n', ZCODE_SESSION_ID: '' }), null);
  assert.equal(resolveSession({ TRAIL_SESSION_ID: 42, DSH_SESSION_ID: null }), null, '非字符串变量视为未设置');

  const raw = 'raw-session-秘密-123';
  const hashed = sessionKey(raw);
  assert.match(hashed, /^[0-9a-f]{16}$/);
  assert.notEqual(hashed, raw);

  const explicit = resolveSession({
    TRAIL_SESSION_ID: `  ${raw}  `,
    DSH_SESSION_ID: 'dsh-raw',
    ZCODE_SESSION_ID: 'zcode-raw',
    CLAUDE_CODE_SESSION_ID: 'claude-code-raw',
    CLAUDE_SESSION_ID: 'claude-raw',
  });
  assert.equal(explicit.host, 'explicit');
  assert.equal(explicit.key, hashed);
  assert.equal(sessionLabel(explicit), `explicit:${hashed.slice(0, 8)}`);

  const dsh = resolveSession({ DSH_SESSION_ID: 'dsh-raw', ZCODE_SESSION_ID: 'zcode-raw' });
  assert.equal(dsh.host, 'dsh');
  assert.equal(dsh.key, sessionKey('dsh-raw'));

  const zcode = resolveSession({ ZCODE_SESSION_ID: 'zcode-raw', CLAUDE_CODE_SESSION_ID: 'claude-code-raw' });
  assert.equal(zcode.host, 'zcode');
  assert.equal(zcode.key, sessionKey('zcode-raw'));

  const claudeCode = resolveSession({ CLAUDE_CODE_SESSION_ID: 'claude-code-raw', CLAUDE_SESSION_ID: 'claude-raw' });
  assert.equal(claudeCode.host, 'claude');
  assert.equal(claudeCode.key, sessionKey('claude-code-raw'));

  const claude = resolveSession({ CLAUDE_SESSION_ID: 'claude-raw' });
  assert.equal(claude.host, 'claude');
  assert.equal(claude.key, sessionKey('claude-raw'));

  // 新增 CODEX_THREAD_ID：优先于所有 Claude 兼容变量；ZCode 变量存在时仍识别为 zcode。
  const codex = resolveSession({
    CODEX_THREAD_ID: 'codex-raw',
    CLAUDE_CODE_SESSION_ID: 'claude-code-raw',
    CLAUDE_SESSION_ID: 'claude-raw',
  });
  assert.equal(codex.host, 'codex');
  assert.equal(codex.key, sessionKey('codex-raw'));
  const codexOverClaude = resolveSession({ CODEX_THREAD_ID: 'codex-raw', CLAUDE_SESSION_ID: 'claude-raw' });
  assert.equal(codexOverClaude.host, 'codex');
  const zcodeOverCodex = resolveSession({ ZCODE_SESSION_ID: 'zcode-raw', CODEX_THREAD_ID: 'codex-raw' });
  assert.equal(zcodeOverCodex.host, 'zcode');
  assert.equal(zcodeOverCodex.key, sessionKey('zcode-raw'));

  // 完整优先级链：TRAIL > DSH > ZCODE > CODEX > CLAUDE_CODE > CLAUDE。
  const all = {
    TRAIL_SESSION_ID: 'explicit-raw',
    DSH_SESSION_ID: 'dsh-raw',
    ZCODE_SESSION_ID: 'zcode-raw',
    CODEX_THREAD_ID: 'codex-raw',
    CLAUDE_CODE_SESSION_ID: 'claude-code-raw',
    CLAUDE_SESSION_ID: 'claude-raw',
  };
  const order = [
    ['TRAIL_SESSION_ID', 'explicit'],
    ['DSH_SESSION_ID', 'dsh'],
    ['ZCODE_SESSION_ID', 'zcode'],
    ['CODEX_THREAD_ID', 'codex'],
    ['CLAUDE_CODE_SESSION_ID', 'claude'],
    ['CLAUDE_SESSION_ID', 'claude'],
  ];
  for (let i = 0; i < order.length; i += 1) {
    const [key, host] = order[i];
    const env = Object.fromEntries(order.slice(i).map(([k, h]) => [k, all[k]]));
    const s = resolveSession(env);
    assert.equal(s.host, host, `第 ${i + 1} 优先级应为 ${key}`);
    assert.equal(s.key, sessionKey(all[key]));
  }
  assert.equal(resolveSession({ CODEX_THREAD_ID: '   ' }), null);

  // 相同原始 ID 在不同宿主变量/CLI 与 Hook 环境下得到同一个键；不同原始 ID 得到不同键。
  assert.equal(
    resolveSession({ DSH_SESSION_ID: 'same-raw' }).key,
    resolveSession({ ZCODE_SESSION_ID: 'same-raw' }).key,
  );
  assert.notEqual(resolveSession({ DSH_SESSION_ID: 'raw-a' }).key, resolveSession({ DSH_SESSION_ID: 'raw-b' }).key);

  // 空白覆盖不抢优先级：TRAIL_SESSION_ID 只有空白时继续看 DSH。
  assert.equal(resolveSession({ TRAIL_SESSION_ID: '   ', DSH_SESSION_ID: 'dsh-raw' }).host, 'dsh');
});

test('会话身份：ZCode 同时带 Claude 兼容变量仍为 zcode；旧 owner 文件仅按 session 键生效', () => {
  const z = resolveSession({ ZCODE_SESSION_ID: 'same-raw-zcode', CLAUDE_SESSION_ID: 'same-raw-zcode' });
  assert.equal(z.host, 'zcode');
  const claudeOnly = resolveSession({ CLAUDE_SESSION_ID: 'same-raw-zcode' });
  assert.equal(claudeOnly.host, 'claude');
  assert.equal(claudeOnly.key, z.key, '同一原始值只比较哈希键，宿主标签不改变键');

  const root = tempRoot();
  try {
    // 旧版把 Claude 兼容变量记成 host: zcode 的 owner 文件仍按 session 哈希识别为本会话。
    writeOwner(root, 'legacy-claude-owner', {
      version: 1,
      session: claudeOnly.key,
      host: 'zcode',
      claimedAt: '2026-12-27T00:00:00+08:00',
    });
    const info = readOwner(root, 'legacy-claude-owner');
    assert.equal(info.state, 'owned');
    assert.equal(ownerLabel(info, claudeOnly), '本会话');
    assert.equal(ownerAllowsWrite(info, claudeOnly), true);
    const otherZcode = resolveSession({ ZCODE_SESSION_ID: 'other-zcode-raw' });
    assert.equal(ownerLabel(info, otherZcode), '其他会话 zcode:' + claudeOnly.key.slice(0, 8));
    assert.equal(ownerAllowsWrite(info, otherZcode), false);
  } finally {
    rmTree(root);
  }
});

test('归属文件：读写、损坏、独占创建、自动认领与接管', () => {
  const root = tempRoot();
  try {
    const sA = resolveSession({ TRAIL_SESSION_ID: 'session-A-raw' });
    const sB = resolveSession({ DSH_SESSION_ID: 'session-B-raw' });

    assert.equal(readOwner(root, 'task-1').state, 'none');
    writeOwner(root, 'task-1', makeOwner(sA, '2026-12-27T00:00:00+08:00'));
    const file = path.join(root, ...ownerFileRel('task-1').split('/'));
    assert.ok(fs.existsSync(file));
    const rawText = fs.readFileSync(file, 'utf8');
    assert.ok(!rawText.includes('session-A-raw'), '原始会话 ID 不写进归属文件');
    const stored = JSON.parse(rawText);
    assert.deepEqual(Object.keys(stored), ['version', 'session', 'host', 'claimedAt']);
    assert.equal(stored.version, 1);
    assert.equal(stored.session, sA.key);
    assert.equal(stored.host, 'explicit');
    assert.equal(stored.claimedAt, '2026-12-27T00:00:00+08:00');

    const info = readOwner(root, 'task-1');
    assert.equal(info.state, 'owned');
    assert.equal(info.owner.session, sA.key);
    assert.equal(ownerLabel(info, sA), '本会话');
    assert.equal(ownerLabel(info, sB), `其他会话 explicit:${sA.key.slice(0, 8)}`);
    assert.equal(ownerLabel(info, null), `其他会话 explicit:${sA.key.slice(0, 8)}`);
    assert.equal(ownerStoredLabel(info), `会话 explicit:${sA.key.slice(0, 8)}`);
    assert.equal(ownerAllowsWrite(info, sA), true);
    assert.equal(ownerAllowsWrite(info, sB), false);
    assert.equal(ownerAllowsWrite(info, null), false);
    assert.equal(ownerBelongsTo(info, sA), true);
    assert.equal(ownerBelongsTo(info, sB), false);

    // 当前会话写：幂等放行且不重复创建。
    assert.equal(ensureTaskWritable(root, { id: 'task-1' }, sA).claimed, false);
    // 其他会话写：拒绝，文件不变。
    assert.throws(() => ensureTaskWritable(root, { id: 'task-1' }, sB), /其他会话 explicit:/);
    assert.throws(() => ensureTaskWritable(root, { id: 'task-1' }, sB), /claim task-1 --takeover/);
    // 未识别会话面对已登记归属：不能写。
    assert.throws(() => ensureTaskWritable(root, { id: 'task-1' }, null), /未识别会话/);
    assert.equal(readOwner(root, 'task-1').owner.session, sA.key);

    // claim：别人持有且无 --takeover 拒绝；带 --takeover 覆盖，原会话随即被拒。
    assert.throws(() => claimOwner(root, 'task-1', sB, { takeover: false }), /--takeover/);
    assert.equal(readOwner(root, 'task-1').owner.session, sA.key);
    const taken = claimOwner(root, 'task-1', sB, { takeover: true });
    assert.equal(taken.action, 'taken');
    assert.equal(taken.previous.session, sA.key);
    assert.equal(readOwner(root, 'task-1').owner.session, sB.key);
    assert.throws(() => ensureTaskWritable(root, { id: 'task-1' }, sA), /其他会话 dsh:/);
    assert.equal(ensureTaskWritable(root, { id: 'task-1' }, sB).claimed, false);

    // 已是当前会话：幂等。
    assert.equal(claimOwner(root, 'task-1', sB).action, 'already');

    // 未识别会话：claim 失败并提示设置 TRAIL_SESSION_ID。
    assert.throws(() => claimOwner(root, 'task-1', null), /TRAIL_SESSION_ID/);

    // 新任务无 owner：已识别会话首次写自动认领；未识别会话不写归属（旧流程）。
    assert.equal(existsAt(root, 'task-legacy'), false);
    const legacy = ensureTaskWritable(root, { id: 'task-legacy' }, null);
    assert.equal(legacy.claimed, false);
    assert.equal(existsAt(root, 'task-legacy'), false, '未识别会话不写 owner');
    const auto = ensureTaskWritable(root, { id: 'task-legacy' }, sA);
    assert.equal(auto.claimed, true);
    assert.equal(readOwner(root, 'task-legacy').state, 'owned');
    assert.equal(readOwner(root, 'task-legacy').owner.session, sA.key);
    assert.equal(ensureTaskWritable(root, { id: 'task-legacy' }, sA).claimed, false);

    // 未认领任务被 sB 首次写自动认领后，sA 不能写。
    assert.equal(ensureTaskWritable(root, { id: 'task-unowned' }, sB).claimed, true);
    assert.throws(() => ensureTaskWritable(root, { id: 'task-unowned' }, sA), /其他会话 dsh:/);

    // 损坏的归属文件：视为归属未知，拒绝写；--takeover 修复。
    writeOwner(root, 'task-bad', makeOwner(sA));
    const badFile = ownerFilePath(root, 'task-bad');
    fs.writeFileSync(badFile, '{broken json', 'utf8');
    const badInfo = readOwner(root, 'task-bad');
    assert.equal(badInfo.state, 'invalid');
    assert.equal(ownerLabel(badInfo, sA), '归属未知');
    assert.equal(ownerAllowsWrite(badInfo, sA), false);
    assert.throws(() => ensureTaskWritable(root, { id: 'task-bad' }, sA), /归属.*损坏|损坏|字段非法/);
    assert.throws(() => claimOwner(root, 'task-bad', sA, { takeover: false }), /--takeover/);
    assert.equal(claimOwner(root, 'task-bad', sA, { takeover: true }).action, 'repaired');
    assert.equal(readOwner(root, 'task-bad').owner.session, sA.key);

    // 字段非法（session 不是 16 位十六进制等）同样拒绝。
    fs.writeFileSync(badFile, JSON.stringify({ version: 1, session: 'not-hex', host: 'dsh', claimedAt: '2026-12-27T00:00:00+08:00' }), 'utf8');
    assert.equal(readOwner(root, 'task-bad').state, 'invalid');
    fs.writeFileSync(badFile, JSON.stringify({ version: 2, session: sA.key, host: 'dsh', claimedAt: 'x' }), 'utf8');
    assert.equal(readOwner(root, 'task-bad').state, 'invalid');

    // 删除归属后回到未认领（不锁死任务）。
    assert.equal(removeOwner(root, 'task-legacy'), true);
    assert.equal(readOwner(root, 'task-legacy').state, 'none');
    assert.equal(claimOwner(root, 'task-legacy', sB).action, 'claimed');
  } finally {
    rmTree(root);
  }
});

function existsAt(root, id) {
  const f = ownerFilePath(root, id);
  return Boolean(f && fs.existsSync(f));
}

test('归属文件：多个进程并发独占创建只有一方成功', async () => {
  const root = tempRoot();
  try {
    const modUrl = pathToFileURL(path.resolve('.trail/lib/session.mjs')).href;
    const script = [
      `import { createOwnerExclusive, makeOwner, resolveSession } from ${JSON.stringify(modUrl)};`,
      `const envName = 'TRAIL_SESSION_ID';`,
      `const s = resolveSession({ [envName]: process.argv[1] });`,
      `const ok = createOwnerExclusive(process.argv[2], 'race-task', makeOwner(s));`,
      `process.stdout.write(ok ? 'WON' : 'LOST');`,
    ].join('\n');
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => {
        const raw = `raw-session-${i}`;
        return new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', script, raw, root], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          let out = '';
          let err = '';
          child.stdout.on('data', (d) => {
            out += d;
          });
          child.stderr.on('data', (d) => {
            err += d;
          });
          child.on('error', reject);
          child.on('close', (code) => {
            if (code !== 0) reject(new Error(`child exit ${code}: ${err}`));
            else resolve({ raw, out: out.trim() });
          });
        });
      }),
    );
    const winners = results.filter((r) => r.out === 'WON');
    const losers = results.filter((r) => r.out === 'LOST');
    assert.equal(winners.length, 1, `只能一方成功：${results.map((r) => `${r.raw}=${r.out}`).join(',')}`);
    assert.equal(losers.length, 5, `其余必须全失败：${results.map((r) => `${r.raw}=${r.out}`).join(',')}`);
    assert.ok(results.every((r) => r.out === 'WON' || r.out === 'LOST'), '子进程必须输出 WON 或 LOST');
    const final = readOwner(root, 'race-task');
    assert.equal(final.state, 'owned');
    // 不写死赢家：按实际输出 WON 的子进程会话核对最终 owner，避免调度顺序变化导致 flaky。
    const winnerKey = resolveSession({ TRAIL_SESSION_ID: winners[0].raw }).key;
    assert.equal(final.owner.session, winnerKey, '最终 owner 必须是实际 WON 的会话');
    // 赢家一定能写，输家都不是持有者（确认归属文件没有被覆盖多次）。
    assert.equal(ensureTaskWritable(root, { id: 'race-task' }, resolveSession({ TRAIL_SESSION_ID: winners[0].raw })).claimed, false);
    for (const loser of losers) {
      assert.throws(
        () => ensureTaskWritable(root, { id: 'race-task' }, resolveSession({ TRAIL_SESSION_ID: loser.raw })),
        /其他会话/,
        `${loser.raw} 不应能写`,
      );
    }
    const rawFile = fs.readFileSync(ownerFilePath(root, 'race-task'), 'utf8');
    assert.ok(!rawFile.includes('raw-session-'), '原始 ID 不进入归属文件');
  } finally {
    rmTree(root);
  }
});
