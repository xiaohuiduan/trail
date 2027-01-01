import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRepo,
  runInstall,
  runTrail,
  cleanup,
  exists,
  read,
  write,
  append,
  git,
  KIT,
  hostFlags,
} from './helpers.mjs';
import {
  HOSTS,
  getHost,
  listHostIds,
  normalizeHostList,
  resolveInstalledHosts,
  validateHostRegistry,
  isSafeRelativePosixPath,
} from '../.trail/lib/hosts.mjs';
import { isTrailHookHandler, hookCommand, PI_EXTENSION_ENTRY } from '../.trail/lib/hooks.mjs';
import { SKILL_NAMES, JSON_HOST_CASES, readJson, esc, trailHandlers, trailsCount } from './hosts.helpers.mjs';

test('AC-5 JSON 事件型宿主：保留用户配置、去重、卸载精确还原、非法 JSON/结构跳过并提示', () => {
  for (const c of JSON_HOST_CASES) {
    const host = getHost(c.id);
    const repo = makeRepo();
    try {
      const userGroup = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo user-start', timeout: 5 }] };
      const original = {
        ...(c.version ? { version: c.version } : {}),
        customKey: 'keep-me',
        env: { USER_FLAG: '1' },
        hooks: {
          SessionStart: [userGroup],
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre', timeout: 5 }] }],
          ...(c.events.UserPromptSubmit ? { UserPromptSubmit: [] } : {}),
          ...(c.id === 'minimax' ? { Stop: [] } : {}),
        },
      };
      write(repo, c.rel, `${JSON.stringify(original, null, 2)}\n`);
      const beforeText = read(repo, c.rel);
      const r = runInstall(repo, hostFlags(c.id));
      assert.equal(r.status, 0, `${c.id} 安装失败：${r.stdout}\n${r.stderr}`);
      const cfg = readJson(repo, c.rel);
      assert.equal(cfg.customKey, 'keep-me', `${c.id} 用户键丢失`);
      assert.deepEqual(cfg.env, { USER_FLAG: '1' }, `${c.id} env 丢失`);
      assert.deepEqual(cfg.hooks.PreToolUse, original.hooks.PreToolUse, `${c.id} 其它事件/用户 hooks 被改动`);
      assert.deepEqual(cfg.hooks.SessionStart[0], userGroup, `${c.id} 用户 SessionStart 组被改动`);
      if (c.events.UserPromptSubmit) {
        assert.deepEqual(cfg.hooks.UserPromptSubmit.filter((g) => !g.hooks?.some((h) => isTrailHookHandler(host, h))), [], `${c.id} 原空 UserPromptSubmit 混入非 Trail 内容`);
      } else {
        assert.equal(cfg.hooks.UserPromptSubmit, undefined, `${c.id} 不应新增未支持事件`);
      }
      if (c.version) assert.equal(cfg.version, c.version, `${c.id} version 应为 ${c.version}`);

      const trail = trailHandlers(cfg, c.id);
      assert.equal(trail.length, Object.keys(c.events).length, `${c.id} Trail handler 数不符`);
      for (const [eventName, spec] of Object.entries(c.events)) {
        const hits = trail.filter((t) => t.event === eventName);
        assert.equal(hits.length, 1, `${c.id}.${eventName} 应恰好 1 个 Trail handler`);
        assert.equal(hits[0].handler.type, 'command');
        assert.equal(hits[0].handler.command, `node .trail/hooks/trail-hook.mjs --host ${c.id}`);
        assert.equal(hits[0].handler.timeout, spec.timeout, `${c.id}.${eventName} timeout`);
        if (spec.matcher) {
          assert.equal(hits[0].group.matcher, spec.matcher, `${c.id}.${eventName} matcher`);
        } else {
          assert.equal(Object.prototype.hasOwnProperty.call(hits[0].group, 'matcher'), false, `${c.id}.${eventName} 不应有 matcher`);
        }
        if (spec.name) assert.equal(hits[0].handler.name, spec.name, `${c.id} handler 名称`);
        else assert.equal(hits[0].handler.name, undefined);
      }
      assert.ok(Object.values(c.events).every((s) => !(s.timeout <= 0 || s.timeout > 15)), `${c.id} timeout 越界`);

      // 重装：不重复注册、文件字节不变。
      const afterFirst = read(repo, c.rel);
      const r2 = runInstall(repo, hostFlags(c.id));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      assert.equal(read(repo, c.rel), afterFirst, `${c.id} 重装不应再改配置`);
      assert.equal(trailHandlers(readJson(repo, c.rel), c.id).length, Object.keys(c.events).length);

      const chk = runInstall(repo, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);

      // 卸载：仍保留用户文件与所有用户键；无 Trail 条目，配置内容与原配置一致。
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, c.rel), `${c.id} 用户配置被误删`);
      assert.equal(trailHandlers(readJson(repo, c.rel), c.id).length, 0, `${c.id} 卸载后仍有 Trail 条目`);
      assert.doesNotMatch(read(repo, c.rel), /trail-hook\.mjs/);
      assert.deepEqual(readJson(repo, c.rel), original, `${c.id} 卸载后未还原用户配置`);
      assert.notEqual(beforeText.length, 0);
      assert.ok(!exists(repo, '.trail/hooks/trail-hook.mjs'));
    } finally {
      cleanup(repo);
    }
  }

  // 非法 JSON / 结构不符 / version 冲突：跳过该宿主 hook 并提示，不破坏原文件，基础安装继续成功。
  const invalidCases = [
    {
      id: 'claude-code',
      rel: '.claude/settings.json',
      content: '{ "hooks": [',
      pattern: /不是合法 JSON/,
      rule: '.claude/rules/trail.md',
    },
    {
      id: 'codex',
      rel: '.codex/hooks.json',
      content: `${JSON.stringify({ hooks: { SessionStart: 'not-array' } }, null, 2)}\n`,
      pattern: /结构不符/,
    },
    {
      id: 'trae',
      rel: '.trae/hooks.json',
      content: `${JSON.stringify({ version: 2, hooks: {} }, null, 2)}\n`,
      pattern: /结构不符/,
    },
    {
      id: 'pi',
      rel: '.pi/settings.json',
      content: `${JSON.stringify({ extensions: 'not-array', prompts: ['./prompts'] }, null, 2)}\n`,
      pattern: /结构不符/,
      expectNoPlugin: '.pi/extensions/trail/index.ts',
    },
    {
      id: 'opencode',
      rel: '.opencode/package.json',
      content: `${JSON.stringify({ name: 'keep-oc', type: 'commonjs' }, null, 2)}\n`,
      pattern: /type/,
      expectNoPlugin: '.opencode/plugins/trail/index.js',
    },
    {
      id: 'opencode',
      rel: '.opencode/package.json',
      content: '{ not json',
      pattern: /不是合法 JSON/,
      expectNoPlugin: '.opencode/plugins/trail/index.js',
    },
  ];
  for (const c of invalidCases) {
    const repo = makeRepo();
    try {
      write(repo, c.rel, c.content);
      const r = runInstall(repo, hostFlags(c.id));
      assert.equal(r.status, 0, `${c.id} 配置损坏时基础安装应成功：${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, c.pattern, `${c.id} 应提示非法/结构不符`);
      assert.match(r.stdout, /跳过/);
      assert.equal(read(repo, c.rel), c.content, `${c.id} 原配置被改动`);
      assert.ok(exists(repo, '.agents/skills/trail-think/SKILL.md'));
      assert.ok(exists(repo, '.claude/skills/trail-think/SKILL.md') || c.id !== 'claude-code');
      if (c.rule) assert.ok(exists(repo, c.rule));
      if (c.expectNoPlugin) assert.equal(exists(repo, c.expectNoPlugin), false, `${c.id} 应跳过插件/扩展文件`);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.ok(!m.hookHosts.includes(c.id), `${c.id} 跳过 hook 后不应登记 hookHosts`);
      assert.ok(!m.hookFiles.includes(c.expectNoPlugin || ''));
      const chk = runInstall(repo, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, `${c.id} --check 应仍通过：${chk.stdout}\n${chk.stderr}`);
      const doc = runTrail(repo, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, `${c.id} doctor 不应 fail：${doc.stdout}\n${doc.stderr}`);
    } finally {
      cleanup(repo);
    }
  }
});
