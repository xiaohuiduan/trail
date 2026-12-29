import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  makeRepo,
  runNode,
  runTrail,
  runInstall,
  installRepo,
  cleanup,
  exists,
  read,
  write,
  git,
  activeTaskId,
  writeBrief,
  writeDecisions,
  writePitfalls,
  KIT,
  hostFlags,
} from './helpers.mjs';
import {
  runHook,
  formatContext,
  normalizeHookEvent,
  eventFromPayload,
  hookCommand,
  ensureJsonHostConfig,
  stripJsonHostConfig,
  ensurePiSettings,
  stripPiSettings,
  ensureOpenCodePackage,
  stripOpenCodePackage,
  hookEventsLabel,
  inspectHostHook,
} from '../.trail/lib/hooks.mjs';

const JSON_HOSTS = ['claude-code', 'codex', 'trae', 'codebuddy', 'qoder', 'minimax'];

function runHookCli(repo, args, { input, env = {}, cwd = repo } = {}) {
  return runNode([path.join(repo, '.trail', 'hooks', 'trail-hook.mjs'), ...args], {
    cwd,
    input,
    env,
    allowFail: true,
  });
}

function parseHookJson(stdout) {
  const parsed = JSON.parse(stdout);
  return parsed.hookSpecificOutput;
}

function snapshotTree(root, { skip = ['.git'] } = {}) {
  const out = {};
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const relPath = path.relative(root, abs).split(path.sep).join('/');
      if (skip.some((s) => relPath === s || relPath.startsWith(`${s}/`))) continue;
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) out[relPath] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    }
  };
  walk(root);
  return out;
}

function makeUnicodeRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-中文 空格-'));
  git(base, ['init', '-b', 'main']);
  git(base, ['config', 'user.name', 'Trail Tester']);
  git(base, ['config', 'user.email', 'trail-tester@example.com']);
  git(base, ['config', 'commit.gpgsign', 'false']);
  write(base, 'README.md', '# 中文 空格路径\n');
  write(base, 'src/app.js', 'const value = 1;\n');
  git(base, ['add', '-A']);
  git(base, ['commit', '-m', 'chore: init']);
  installRepo(base, { extra: ['--dsh', '--zcode'] });
  return base;
}

function setupActiveTask({ hosts = ['claude-code'], sessionEnv = null, title = '钩子演示任务', tier = 'standard' } = {}) {
  const repo = makeRepo();
  installRepo(repo, { extra: hostFlags(hosts.join(',')) });
  const envOpt = sessionEnv ? { env: sessionEnv } : {};
  runTrail(repo, ['new', 'hook-task', '--title', title, '--tier', tier], envOpt);
  const id = activeTaskId(repo);
  writeBrief(repo, id, { acs: ['hook 只读输出续接卡', 'hook 不写文件'], why: '验证自动续接 hook 与面包屑' });
  writeDecisions(repo, id, '- D1（2026-12-27）：只读 hook 不落盘。为什么：避免副作用。放弃：写缓存。代价：每次重读。');
  writePitfalls(repo, id, '- P1（2026-12-27）：中文/空格路径拼接出错。根因：字符串拼路径。修法：path.join。避免：不要拼 shell 字符串。');
  runTrail(repo, ['approve', id, '--note', '可以，按这个做'], envOpt);
  return { repo, id };
}

test('AC-4 共享 hook 逻辑：事件归一、格式化、未知/不支持宿主、异常静默与配置剥离纯函数', () => {
  assert.equal(normalizeHookEvent('SessionStart'), 'SessionStart');
  assert.equal(normalizeHookEvent('session_start'), 'SessionStart');
  assert.equal(normalizeHookEvent('UserPromptSubmit'), 'UserPromptSubmit');
  assert.equal(normalizeHookEvent('user_prompt_submit'), 'UserPromptSubmit');
  assert.equal(normalizeHookEvent('Stop'), null);
  assert.equal(eventFromPayload({ hook_event_name: 'SessionStart' }), 'SessionStart');
  assert.equal(eventFromPayload({ hookEventName: 'UserPromptSubmit' }), 'UserPromptSubmit');
  assert.equal(eventFromPayload({ event: 'SessionStart' }), 'SessionStart');
  assert.equal(eventFromPayload({}), null);
  assert.equal(eventFromPayload([]), null);

  // JSON 宿主输出约定；扩展/插件输出纯文本；不支持事件/宿主/空文本不出声。
  const jsonOut = JSON.parse(formatContext('claude-code', 'SessionStart', '上下文'));
  assert.deepEqual(jsonOut, { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '上下文' } });
  assert.equal(JSON.parse(formatContext('codex', 'UserPromptSubmit', '面包屑')).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.equal(JSON.parse(formatContext('zcode', 'SessionStart', 'z')).hookSpecificOutput.additionalContext, 'z');
  assert.equal(formatContext('pi', 'SessionStart', '纯文本'), '纯文本');
  assert.equal(formatContext('omp', 'UserPromptSubmit', '纯文本'), '纯文本');
  assert.equal(formatContext('opencode', 'SessionStart', '纯文本'), '纯文本');
  assert.equal(formatContext('minimax', 'SessionStart', 'x').includes('SessionStart'), true);
  assert.equal(formatContext('minimax', 'UserPromptSubmit', 'x'), '');
  assert.equal(formatContext('dsh', 'SessionStart', 'x'), '');
  assert.equal(formatContext('kimi', 'SessionStart', 'x'), '');
  assert.equal(formatContext('claude-code', 'Stop', 'x'), '');
  assert.equal(formatContext('claude-code', 'SessionStart', '   '), '');
  assert.equal(hookCommand('claude'), 'node .trail/hooks/trail-hook.mjs --host claude-code');
  assert.match(hookEventsLabel('trae'), /SessionStart.*UserPromptSubmit/);
  assert.match(hookEventsLabel('minimax'), /SessionStart\(10s\)/);
  assert.match(hookEventsLabel('pi'), /before_agent_start/);
  assert.match(hookEventsLabel('opencode'), /V2 context/);

  // 纯函数 runHook：异常路径也必须退出码 0、stdout 为空；不写文件。
  for (const bad of [
    { root: path.join(os.tmpdir(), 'trail-hook-missing-root-不存在的目录'), host: 'claude-code', event: 'SessionStart' },
    { root: KIT, host: 'no-such-host', event: 'SessionStart' },
    { root: KIT, host: 'claude-code', event: 'Stop' },
    { root: KIT, host: 'dsh', event: 'SessionStart' },
  ]) {
    const res = runHook(bad);
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '');
  }

  // JSON 配置合并/剥离：只增删 Trail 条目，用户键/空数组/其他 matcher 保留。
  const host = 'claude-code';
  const original = {
    custom: true,
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo pre', timeout: 3 }] }],
      UserPromptSubmit: [],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre-tool' }] }],
    },
  };
  const merged = ensureJsonHostConfig(original, host);
  assert.equal(merged.ok, true);
  assert.equal(merged.changed, true);
  assert.deepEqual(merged.addedEvents, [], '两个事件键原本就存在（含空数组），不算 Trail 新增');
  assert.equal(merged.cfg.custom, true);
  assert.deepEqual(merged.cfg.hooks.PreToolUse, original.hooks.PreToolUse);
  assert.equal(merged.cfg.hooks.UserPromptSubmit.length, 1);
  assert.equal(ensureJsonHostConfig(merged.cfg, host).changed, false);
  // 不同 matcher 下已有 Trail 条目不重复注册，且不改动其 matcher；缺失事件才追加。
  const customMatcher = {
    hooks: {
      SessionStart: [{ matcher: 'manual', hooks: [{ type: 'command', command: hookCommand('claude-code'), timeout: 15 }] }],
    },
  };
  const withCustomMatcher = ensureJsonHostConfig(customMatcher, host);
  assert.equal(withCustomMatcher.ok, true);
  assert.equal(withCustomMatcher.cfg.hooks.SessionStart.length, 1);
  assert.equal(withCustomMatcher.cfg.hooks.SessionStart[0].matcher, 'manual');
  assert.deepEqual(withCustomMatcher.addedEvents, ['UserPromptSubmit']);
  // 带上安装时记录的 addedEvents：还原用户原有空数组与用户 hook 组。
  const withMeta = stripJsonHostConfig(merged.cfg, host, { addedEvents: merged.addedEvents });
  assert.deepEqual(withMeta.cfg, original);
  assert.equal(withMeta.changed, true);
  assert.equal(withMeta.empty, false);
  // 无 addedEvents 信息时按旧行为删除被清空的事件键，但保留用户已有组。
  const withoutMeta = stripJsonHostConfig(merged.cfg, host);
  assert.deepEqual(withoutMeta.cfg, {
    custom: true,
    hooks: { SessionStart: original.hooks.SessionStart, PreToolUse: original.hooks.PreToolUse },
  });
  // 只有用户 PreToolUse 的配置：新增的两个事件按 addedEvents 在卸载时整键移除。
  const freshMerged = ensureJsonHostConfig({ custom: 1, hooks: { PreToolUse: original.hooks.PreToolUse } }, host);
  assert.deepEqual(freshMerged.addedEvents.sort(), ['SessionStart', 'UserPromptSubmit']);
  const strippedFresh = stripJsonHostConfig(freshMerged.cfg, host, { addedEvents: freshMerged.addedEvents });
  assert.deepEqual(strippedFresh.cfg, { custom: 1, hooks: { PreToolUse: original.hooks.PreToolUse } });
  assert.equal(stripJsonHostConfig({}, host).changed, false);
  // 原有空 hooks:{} 基线：卸载保留空对象；原本没有 hooks 键才删除。
  const emptyHooksMerged = ensureJsonHostConfig({ hooks: {} }, host);
  assert.equal(emptyHooksMerged.hadHooksKey, true);
  const emptyHooksStripped = stripJsonHostConfig(emptyHooksMerged.cfg, host, {
    addedEvents: emptyHooksMerged.addedEvents,
    addedVersion: emptyHooksMerged.addedVersion,
    hadHooksKey: emptyHooksMerged.hadHooksKey,
  });
  assert.deepEqual(emptyHooksStripped.cfg, { hooks: {} });
  const noHooksMerged = ensureJsonHostConfig({ custom: 1 }, host);
  assert.equal(noHooksMerged.hadHooksKey, false);
  const noHooksStripped = stripJsonHostConfig(noHooksMerged.cfg, host, {
    addedEvents: noHooksMerged.addedEvents,
    addedVersion: noHooksMerged.addedVersion,
    hadHooksKey: noHooksMerged.hadHooksKey,
  });
  assert.deepEqual(noHooksStripped.cfg, { custom: 1 });
  // 结构不符时不改/不生成。
  for (const bad of [null, [], 'x', { hooks: [] }, { hooks: { SessionStart: 'x' } }, { hooks: { SessionStart: [{}] } }]) {
    assert.equal(ensureJsonHostConfig(bad, host).ok, false);
    assert.equal(validateJsonHostConfigSafe(bad, host), false);
  }
  assert.equal(ensureJsonHostConfig({ version: 2, hooks: {} }, 'trae').ok, false);

  // Pi settings 与 OpenCode package 纯逻辑。
  const pi0 = { prompts: ['./prompts'], extensions: ['./other.ts'] };
  const pi1 = ensurePiSettings(pi0);
  assert.equal(pi1.ok, true);
  assert.equal(pi1.changed, true);
  assert.deepEqual(pi1.cfg.extensions, ['./other.ts', './extensions/trail/index.ts']);
  assert.equal(ensurePiSettings(pi1.cfg).changed, false);
  assert.deepEqual(stripPiSettings(pi1.cfg).cfg, pi0);
  assert.equal(stripPiSettings({ extensions: ['./extensions/trail/index.ts'], keep: 1 }).cfg.extensions, undefined);
  assert.deepEqual(stripPiSettings({ extensions: ['./extensions/trail/index.ts'] }, { keepEmptyExtensions: true }).cfg, { extensions: [] });
  assert.equal(ensurePiSettings({ extensions: 'bad' }).ok, false);
  const oc0 = { name: 'x', dependencies: {} };
  const oc1 = ensureOpenCodePackage(oc0);
  assert.equal(oc1.ok, true);
  assert.equal(oc1.addedType, true);
  assert.deepEqual(oc1.cfg, { ...oc0, type: 'module' });
  assert.equal(ensureOpenCodePackage(oc1.cfg).changed, false);
  assert.equal(ensureOpenCodePackage({ type: 'commonjs' }).ok, false);
  assert.equal(ensureOpenCodePackage([]).ok, false);
  assert.deepEqual(stripOpenCodePackage(oc1.cfg, { addedType: true }).cfg, oc0);
  assert.deepEqual(stripOpenCodePackage(oc1.cfg, { addedType: false }).cfg, oc1.cfg);
  // OpenCode 原本 type:"" 时补 module 并在卸载时还原空串；原本没有 type 才删除键。
  const emptyTypeOc = ensureOpenCodePackage({ type: '', name: 'empty-type' });
  assert.equal(emptyTypeOc.ok, true);
  assert.equal(emptyTypeOc.typeBaseline, 'empty');
  assert.deepEqual(emptyTypeOc.cfg, { type: 'module', name: 'empty-type' });
  assert.deepEqual(
    stripOpenCodePackage(emptyTypeOc.cfg, { addedType: true, typeBaseline: emptyTypeOc.typeBaseline }).cfg,
    { type: '', name: 'empty-type' },
  );
  assert.equal(ensureOpenCodePackage({ type: 'module' }).typeBaseline, null);
  // Trae：补写 version:1 记为 addedVersion，卸载只移除 Trail 添加的 version；原有 version 保留。
  const traeFresh = ensureJsonHostConfig({}, 'trae');
  assert.equal(traeFresh.ok, true);
  assert.equal(traeFresh.addedVersion, true);
  assert.equal(traeFresh.cfg.version, 1);
  const traeStripped = stripJsonHostConfig(traeFresh.cfg, 'trae', {
    addedEvents: traeFresh.addedEvents,
    addedVersion: traeFresh.addedVersion,
  });
  assert.deepEqual(traeStripped.cfg, {});
  assert.equal(traeStripped.changed, true);
  assert.equal(traeStripped.empty, true);
  const traeHadVersion = ensureJsonHostConfig({ version: 1 }, 'trae');
  assert.equal(traeHadVersion.addedVersion, false);
  const traeKeptVersion = stripJsonHostConfig(traeHadVersion.cfg, 'trae', {
    addedEvents: traeHadVersion.addedEvents,
    addedVersion: traeHadVersion.addedVersion,
  });
  assert.deepEqual(traeKeptVersion.cfg, { version: 1 });
  assert.equal(traeKeptVersion.empty, false);
  // 原本同时有 version 与用户键时，只删 Trail 的 hooks 与新增事件，保留 version 与用户键。
  const traeWithUser = ensureJsonHostConfig({ version: 1, custom: 'keep' }, 'trae');
  assert.equal(traeWithUser.addedVersion, false);
  assert.deepEqual(
    stripJsonHostConfig(traeWithUser.cfg, 'trae', {
      addedEvents: traeWithUser.addedEvents,
      addedVersion: traeWithUser.addedVersion,
    }).cfg,
    { version: 1, custom: 'keep' },
  );
});

function validateJsonHostConfigSafe(cfg, host) {
  const res = ensureJsonHostConfig(cfg, host);
  return res.ok;
}

test('AC-4 hook 入口对 JSON 宿主输出续接卡/面包屑：≤2000 字、无历史静默、截断、只读、子目录与中文/空格路径', () => {
  // 无任何历史：SessionStart / UserPromptSubmit 都静默，扩展 plain 调用也静默。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: hostFlags('claude,pi') });
      for (const [args, input] of [
        [['--host', 'claude-code'], JSON.stringify({ hook_event_name: 'SessionStart' })],
        [['--host', 'claude-code'], JSON.stringify({ hook_event_name: 'UserPromptSubmit' })],
        [['--host', 'pi', '--event', 'SessionStart', '--plain'], undefined],
        [['--host', 'pi', '--event', 'UserPromptSubmit', '--plain'], undefined],
      ]) {
        const r = runHookCli(repo, args, { input });
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, '', `${args.join(' ')} 无历史应静默`);
        assert.equal(r.stderr, '');
      }
    } finally {
      cleanup(repo);
    }
  }

  // 只有历史（Quick journal）没有活跃任务：给短空闲卡；再验证清空后静默。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: hostFlags('codex') });
      const q = runTrail(repo, [
        'close', '--quick', '--title', '小修记录', '--why', '验证 hook 历史', '--what', '写 journal', '--verify', 'none', '--no-commit',
      ]);
      assert.equal(q.status, 0, q.stdout + q.stderr);
      const r = runHookCli(repo, ['--host', 'codex'], { input: JSON.stringify({ hook_event_name: 'SessionStart' }) });
      assert.equal(r.status, 0, r.stderr);
      const out = parseHookJson(r.stdout);
      assert.equal(out.hookEventName, 'SessionStart');
      assert.ok(out.additionalContext.length <= 2000);
      assert.match(out.additionalContext, /# Trail 续接卡/);
      assert.match(out.additionalContext, /trail\.mjs resume/);
      // 无活跃任务的面包屑为空。
      const b = runHookCli(repo, ['--host', 'codex'], { input: JSON.stringify({ hook_event_name: 'UserPromptSubmit' }) });
      assert.equal(b.stdout, '');
    } finally {
      cleanup(repo);
    }
  }

  // 有活跃任务：6 个 JSON hook 宿主格式、各别名入口、plain、面包屑。
  const { repo, id } = setupActiveTask();
  try {
    for (const hostId of JSON_HOSTS) {
      const r = runHookCli(repo, ['--host', hostId], { input: JSON.stringify({ hook_event_name: 'SessionStart' }) });
      assert.equal(r.status, 0, `${hostId}: ${r.stderr}`);
      const out = parseHookJson(r.stdout);
      assert.equal(out.hookEventName, 'SessionStart');
      assert.ok(out.additionalContext.length <= 2000, `${hostId} SessionStart 超 2000 字`);
      assert.match(out.additionalContext, /# Trail 续接卡/);
      assert.ok(out.additionalContext.includes(id), `${hostId} 缺任务 id`);
      assert.match(out.additionalContext, /## 当前任务/);
    }

    // SessionStart 输出结构严格为 hookSpecificOutput，不泄漏内部字段。
    const ss = runHookCli(repo, ['--host', 'claude-code'], { input: JSON.stringify({ hook_event_name: 'SessionStart' }) });
    const ssJson = JSON.parse(ss.stdout);
    assert.deepEqual(Object.keys(ssJson), ['hookSpecificOutput']);
    assert.deepEqual(Object.keys(ssJson.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);

    // UserPromptSubmit：面包屑，带建议/动作/原因。
    for (const hostId of JSON_HOSTS) {
      const r = runHookCli(repo, ['--host', hostId], { input: JSON.stringify({ hook_event_name: 'UserPromptSubmit' }) });
      if (hostId === 'minimax') {
        assert.equal(r.status, 0);
        assert.equal(r.stdout, '', 'MiniMax Code 只支持 SessionStart');
        continue;
      }
      assert.equal(r.status, 0, `${hostId}: ${r.stderr}`);
      const out = parseHookJson(r.stdout);
      assert.equal(out.hookEventName, 'UserPromptSubmit');
      assert.match(out.additionalContext, /^\[trail\]/);
      assert.ok(out.additionalContext.includes(id));
      assert.match(out.additionalContext, /建议：/);
    }

    // --event 显式传事件（扩展/插件用）；--plain 输出纯文本。
    let r = runHookCli(repo, ['--host', 'claude-code', '--event', 'UserPromptSubmit', '--plain']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\[trail\]/);
    assert.throws(() => JSON.parse(r.stdout));
    r = runHookCli(repo, ['--host', 'pi', '--event', 'SessionStart', '--plain']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /# Trail 续接卡/);
    assert.ok(r.stdout.includes(id));
    r = runHookCli(repo, ['--host', 'omp', '--event', 'UserPromptSubmit', '--plain']);
    assert.match(r.stdout, /^\[trail\]/);
    r = runHookCli(repo, ['--host', 'opencode', '--event', 'SessionStart', '--plain']);
    assert.match(r.stdout, /# Trail 续接卡/);
    // 不支持的事件/宿主保持静默。
    for (const [args, input] of [
      [['--host', 'minimax', '--event', 'UserPromptSubmit', '--plain'], undefined],
      [['--host', 'dsh', '--event', 'SessionStart', '--plain'], undefined],
      [['--host', 'kimi', '--event', 'SessionStart', '--plain'], undefined],
      [['--host', 'claude-code', '--event', 'Stop'], undefined],
      [['--host', 'unknown-host', '--event', 'SessionStart'], undefined],
    ]) {
      const res = runHookCli(repo, args, { input });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, '');
    }

    // 依赖脚本位置解析仓库根：从子目录、从无关 cwd 调用都输出同一任务。
    const fromSub = runHookCli(repo, ['--host', 'claude-code'], {
      cwd: path.join(repo, 'src'),
      input: JSON.stringify({ hookEventName: 'SessionStart' }),
    });
    assert.equal(fromSub.status, 0, fromSub.stderr);
    assert.ok(parseHookJson(fromSub.stdout).additionalContext.includes(id));
    const fromOutside = runHookCli(repo, ['--host', 'claude-code'], {
      cwd: os.tmpdir(),
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
    });
    assert.equal(fromOutside.status, 0, fromOutside.stderr);
    assert.ok(parseHookJson(fromOutside.stdout).additionalContext.includes(id));

    // 异常输入不污染 stdout、退出 0。
    for (const [input, args] of [
      ['{broken json', ['--host', 'claude-code']],
      ['[]', ['--host', 'claude-code']],
      ['{"hook_event_name":123}', ['--host', 'claude-code']],
      ['{broken json', ['--host', 'pi', '--plain']],
    ]) {
      const res = runHookCli(repo, args, { input });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, '');
      assert.equal(res.stderr, '');
    }

    // 只读：不写任何项目文件（.git 除外），不新建/改动 owner、NOW、evidence 或任务文件。
    const before = snapshotTree(repo);
    const ownerBefore = snapshotTree(repo, { skip: ['.git'] });
    for (const args of [
      ['--host', 'claude-code'],
      ['--host', 'codex'],
      ['--host', 'pi', '--event', 'SessionStart', '--plain'],
      ['--host', 'opencode', '--event', 'UserPromptSubmit', '--plain'],
    ]) {
      const res = runHookCli(repo, args, { input: JSON.stringify({ hook_event_name: 'SessionStart' }) });
      assert.equal(res.status, 0);
    }
    assert.deepEqual(snapshotTree(repo), before);
    assert.deepEqual(snapshotTree(repo, { skip: ['.git'] }), ownerBefore);
  } finally {
    cleanup(repo);
  }

  // 长输出截断到 ≤2000 字；中文/空格路径可从子目录启动。
  {
    const repo = makeUnicodeRepo();
    try {
      const longTitle = `长标题-${'截断测试'.repeat(700)}`;
      runTrail(repo, ['new', 'long-task', '--title', longTitle]);
      const longId = activeTaskId(repo);
      const r = runHookCli(repo, ['--host', 'claude-code'], {
        cwd: path.join(repo, 'src'),
        input: JSON.stringify({ hook_event_name: 'SessionStart' }),
      });
      assert.equal(r.status, 0, r.stderr);
      const out = parseHookJson(r.stdout);
      assert.ok(out.additionalContext.length <= 2000, `长输出未截断：${out.additionalContext.length}`);
      assert.match(out.additionalContext, /…/);
      assert.match(out.additionalContext, /完整：trail resume/);
      assert.ok(out.additionalContext.includes(longId));
      // 中文/空格路径下，面包屑也正常。
      const b = runHookCli(repo, ['--host', 'claude-code'], {
        cwd: path.join(repo, 'src'),
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit' }),
      });
      assert.equal(b.status, 0, b.stderr);
      assert.ok(parseHookJson(b.stdout).additionalContext.includes(longId));
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-4 hook 按会话归属选任务：不把其他会话任务当本会话当前任务、不泄漏原始会话 ID', () => {
  const rawA = 'raw-session-owner-secret-A';
  const rawB = 'raw-session-other-secret-B';
  const envA = { DSH_SESSION_ID: rawA };
  const envB = { DSH_SESSION_ID: rawB };
  const { repo, id } = setupActiveTask({ sessionEnv: envA });
  try {
    // 同一会话：任务作为当前任务；输出不含原始会话 ID。
    const own = runHookCli(repo, ['--host', 'claude-code'], {
      env: envA,
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
    });
    assert.equal(own.status, 0, own.stderr);
    const ownText = parseHookJson(own.stdout).additionalContext;
    assert.match(ownText, /## 当前任务/);
    assert.ok(ownText.includes(id));
    assert.ok(!own.stdout.includes(rawA), '不得输出原始会话 ID');
    assert.match(ownText, /会话：dsh:/);

    // 其他会话：任务只列在“其他活跃任务”，不能出现在当前任务区。
    const other = runHookCli(repo, ['--host', 'claude-code'], {
      env: envB,
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
    });
    assert.equal(other.status, 0, other.stderr);
    const otherText = parseHookJson(other.stdout).additionalContext;
    assert.doesNotMatch(otherText, /## 当前任务/);
    assert.match(otherText, /其他活跃任务/);
    assert.ok(otherText.includes(id));
    assert.match(otherText, /归属：其他会话 dsh:/);
    assert.ok(!other.stdout.includes(rawA) && !other.stdout.includes(rawB));

    // 未识别会话同样不把已登记归属的任务当当前任务。
    const anon = runHookCli(repo, ['--host', 'claude-code'], {
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
    });
    assert.equal(anon.status, 0);
    assert.doesNotMatch(parseHookJson(anon.stdout).additionalContext, /## 当前任务/);

    // 面包屑按归属措辞：本会话 vs 其他会话。
    const ownBread = parseHookJson(
      runHookCli(repo, ['--host', 'claude-code'], {
        env: envA,
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit' }),
      }).stdout,
    ).additionalContext;
    assert.match(ownBread, /^\[trail\] 活跃任务 /);
    assert.ok(!ownBread.includes('归属：其他会话'));
    const otherBread = parseHookJson(
      runHookCli(repo, ['--host', 'claude-code'], {
        env: envB,
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit' }),
      }).stdout,
    ).additionalContext;
    assert.match(otherBread, /归属：其他会话 dsh:/);
    assert.ok(!otherBread.includes(rawA) && !otherBread.includes(rawB));

    // 只读：owner 文件不变，无新文件。
    const before = snapshotTree(repo);
    runHookCli(repo, ['--host', 'pi', '--event', 'SessionStart', '--plain'], { env: envB });
    assert.deepEqual(snapshotTree(repo), before);
  } finally {
    cleanup(repo);
  }
});

test('AC-4 Pi/OMP 扩展与 OpenCode V2 插件：生成代码结构、mock 宿主调用、会话重置与异常静默', async () => {
  const { repo, id } = setupActiveTask({ hosts: ['pi', 'omp', 'opencode'] });
  const tmpFiles = [];
  try {
    // ---------- Pi / OMP 扩展 ----------
    for (const [hostId, relFile] of [
      ['pi', '.pi/extensions/trail/index.ts'],
      ['omp', '.omp/extensions/trail/index.ts'],
    ]) {
      const source = read(repo, relFile);
      assert.ok(source.includes('before_agent_start'), `${hostId} 缺 before_agent_start`);
      assert.ok(source.includes("const HOST = '" + hostId + "'"), `${hostId} 缺 HOST 常量`);
      assert.ok(source.includes('--plain'));
      assert.ok(source.includes("'SessionStart'") && source.includes("'UserPromptSubmit'"));
      assert.ok(source.includes('<trail-context>'));
      for (const ev of ['session_start', 'session_compact', 'session_tree', 'session_switch', 'session_branch', 'session_clear']) {
        assert.ok(source.includes(`'${ev}'`), `${hostId} 扩展缺重置事件 ${ev}`);
      }
      assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream/, `${hostId} 扩展不得写文件`);

      // 在 Node 中加载同一份生成代码（无 TS 语法，复制为 .mjs）并注入 mock Pi API。
      const tmp = path.join(os.tmpdir(), `trail-${hostId}-ext-${process.pid}-${Date.now()}.mjs`);
      fs.writeFileSync(tmp, source, 'utf8');
      tmpFiles.push(tmp);
      const mod = await import(pathToFileURL(tmp).href);
      assert.equal(typeof mod.default, 'function');
      const handlers = new Map();
      const pi = {
        on(name, fn) {
          if (!handlers.has(name)) handlers.set(name, []);
          handlers.get(name).push(fn);
        },
      };
      mod.default(pi);
      for (const ev of ['session_start', 'session_compact', 'session_tree', 'session_switch', 'session_branch', 'session_clear']) {
        assert.equal(handlers.get(ev)?.length, 1, `${hostId} 未注册 ${ev}`);
      }
      const beforeAgent = handlers.get('before_agent_start')[0];
      const ctx = { cwd: repo };

      // 首次：续接卡；后续：面包屑；旧 Trail 块被替换，不累积。
      let ret = beforeAgent({ systemPrompt: 'BASE-SYSTEM' }, ctx);
      assert.equal(typeof ret, 'object');
      const firstPrompt = Array.isArray(ret.systemPrompt) ? ret.systemPrompt.join('\n\n') : ret.systemPrompt;
      assert.equal(Array.isArray(ret.systemPrompt), false, `${hostId} 字符串 systemPrompt 应原样返回字符串`);
      assert.match(firstPrompt, /BASE-SYSTEM/);
      assert.match(firstPrompt, /# Trail 续接卡/);
      assert.ok(firstPrompt.includes(id));
      assert.equal((firstPrompt.match(/<trail-context>/g) || []).length, 1);

      let p2 = ret.systemPrompt;
      ret = beforeAgent({ systemPrompt: p2 }, ctx);
      const secondPrompt = Array.isArray(ret.systemPrompt) ? ret.systemPrompt.join('\n\n') : ret.systemPrompt;
      assert.match(secondPrompt, /^\[trail\]|BASE-SYSTEM[\s\S]*\[trail\]/);
      assert.match(secondPrompt, /建议：/);
      assert.equal((secondPrompt.match(/<trail-context>/g) || []).length, 1, `${hostId} 后续调用出现多个 Trail 块`);
      assert.ok(!secondPrompt.includes('# Trail 续接卡'));

      // 会话切换/压缩/清空后重置首次状态。
      handlers.get('session_compact')[0]();
      ret = beforeAgent({ systemPrompt: secondPrompt }, ctx);
      const resetPrompt = Array.isArray(ret.systemPrompt) ? ret.systemPrompt.join('\n\n') : ret.systemPrompt;
      assert.match(resetPrompt, /# Trail 续接卡/);
      assert.equal((resetPrompt.match(/<trail-context>/g) || []).length, 1);

      // 数组型 systemPrompt（OMP 分块）替换旧块。
      handlers.get('session_clear')[0]();
      ret = beforeAgent({ systemPrompt: ['BASE-A', '<trail-context>\nold\n</trail-context>'] }, ctx);
      assert.ok(Array.isArray(ret.systemPrompt));
      assert.equal(ret.systemPrompt[0], 'BASE-A');
      assert.equal(ret.systemPrompt.filter((b) => String(b).includes('<trail-context>')).length, 1);
      assert.ok(String(ret.systemPrompt.at(-1)).includes('# Trail 续接卡'));

      // systemPromptOptions.sections 路径：写入/更新独立段。
      handlers.get('session_switch')[0]();
      const sections = { existing: 'keep' };
      const retS = beforeAgent({ systemPromptOptions: { sections } }, ctx);
      assert.equal(retS, undefined);
      assert.match(sections.trail, /# Trail 续接卡/);
      assert.equal(sections.existing, 'keep');
      const retS2 = beforeAgent({ systemPromptOptions: { sections } }, ctx);
      assert.equal(retS2, undefined);
      assert.match(sections.trail, /^\[trail\]|建议：/);
      assert.equal((sections.trail.match(/<trail-context>/g) || []).length, 1);
    }

    // 无历史仓库：扩展首次调用不注入（返回 undefined），也不污染 systemPrompt。
    {
      const fresh = makeRepo();
      try {
        installRepo(fresh, { extra: hostFlags('pi') });
        const src = read(fresh, '.pi/extensions/trail/index.ts');
        const tmp = path.join(os.tmpdir(), `trail-pi-empty-${process.pid}-${Date.now()}.mjs`);
        fs.writeFileSync(tmp, src, 'utf8');
        tmpFiles.push(tmp);
        const mod = await import(pathToFileURL(tmp).href);
        const handlers = new Map();
        mod.default({ on: (n, f) => handlers.set(n, [...(handlers.get(n) || []), f]) });
        const res = handlers.get('before_agent_start')[0]({ systemPrompt: 'BASE' }, { cwd: fresh });
        assert.equal(res, undefined);
      } finally {
        cleanup(fresh);
      }
    }

    // ---------- OpenCode V2 插件 ----------
    const pluginAbs = path.join(repo, '.opencode', 'plugins', 'trail', 'index.js');
    const pluginSrc = read(repo, '.opencode/plugins/trail/index.js');
    assert.ok(pluginSrc.includes("id: 'trail'"));
    assert.ok(pluginSrc.includes("ctx.session.hook('context'"));
    assert.ok(pluginSrc.includes('ctx.session.get'));
    assert.ok(pluginSrc.includes('event.system'));
    assert.ok(pluginSrc.includes("const HOST = 'opencode'"));
    assert.ok(pluginSrc.includes("'SessionStart'") && pluginSrc.includes("'UserPromptSubmit'"));
    assert.doesNotMatch(pluginSrc, /from\s+['"]@opencode-ai\/plugin|require\s*\(/, 'V2 插件不应依赖 SDK/第三方包');
    assert.deepEqual(readJsonSafe(repo, '.opencode/package.json'), { type: 'module' });

    const pluginMod = await import(pathToFileURL(pluginAbs).href);
    assert.equal(pluginMod.default.id, 'trail');
    assert.equal(typeof pluginMod.default.setup, 'function');
    let handler = null;
    let hookName = '';
    const ctx = {
      session: {
        hook: async (name, fn) => {
          hookName = name;
          handler = fn;
        },
        get: async ({ sessionID }) => ({ id: sessionID, location: { directory: repo } }),
      },
    };
    await pluginMod.default.setup(ctx);
    assert.equal(hookName, 'context');
    assert.equal(typeof handler, 'function');

    const ev1 = { sessionID: 'oc-session-1', system: [{ type: 'text', text: 'BASE-OC' }] };
    await handler(ev1);
    assert.equal(ev1.system[0].text, 'BASE-OC');
    const trailParts1 = ev1.system.filter((p) => p.type === 'text' && p.text.includes('<trail-context>'));
    assert.equal(trailParts1.length, 1);
    assert.match(trailParts1[0].text, /# Trail 续接卡/);
    assert.ok(trailParts1[0].text.includes(id));

    // 同一会话后续请求：面包屑且替换旧 Trail 块（不追加第二个块）。
    const ev2 = { sessionID: 'oc-session-1', system: [...ev1.system, { type: 'text', text: 'OTHER' }] };
    await handler(ev2);
    const trailParts2 = ev2.system.filter((p) => p.type === 'text' && p.text.includes('<trail-context>'));
    assert.equal(trailParts2.length, 1, 'OpenCode 插件不应累积 Trail 块');
    assert.match(trailParts2[0].text, /\[trail\]/);
    assert.match(trailParts2[0].text, /建议：/);
    assert.ok(!trailParts2[0].text.includes('# Trail 续接卡'));
    assert.ok(ev2.system.some((p) => p.text === 'OTHER'));

    // 不同会话：各自首次仍是续接卡。
    const ev3 = { sessionID: 'oc-session-2', system: [] };
    await handler(ev3);
    const trailParts3 = ev3.system.filter((p) => p.type === 'text' && p.text.includes('<trail-context>'));
    assert.equal(trailParts3.length, 1);
    assert.match(trailParts3[0].text, /# Trail 续接卡/);

    // 异常静默：session 查找失败不抛出、不改 system。
    const ctxBroken = {
      session: {
        hook: async (_name, fn) => {
          handler = fn;
        },
        get: async () => {
          throw new Error('session store unavailable');
        },
      },
    };
    await pluginMod.default.setup(ctxBroken);
    const evErr = { sessionID: 'broken', system: [{ type: 'text', text: 'KEEP' }] };
    await assert.doesNotReject(() => handler(evErr));
    assert.deepEqual(evErr.system, [{ type: 'text', text: 'KEEP' }]);
  } finally {
    for (const f of tmpFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
    cleanup(repo);
  }
});

function readJsonSafe(repo, relPath) {
  try {
    return JSON.parse(read(repo, relPath));
  } catch {
    return null;
  }
}
