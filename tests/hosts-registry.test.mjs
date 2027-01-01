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

test('AC-1 宿主注册表：12 个宿主、别名归一、集合解析与非法路径/重复 id 自检', () => {
  assert.equal(HOSTS.length, 12);
  assert.deepEqual(listHostIds(), [
    'dsh',
    'zcode',
    'claude-code',
    'codex',
    'opencode',
    'trae',
    'codebuddy',
    'qoder',
    'minimax',
    'pi',
    'omp',
    'kimi',
  ]);
  const valid = validateHostRegistry(HOSTS);
  assert.equal(valid.ok, true, valid.errors.join('；'));
  assert.deepEqual(valid.errors, []);

  // 发布清单包含新增 hook 入口与模板目录，且不引入运行时依赖。
  const pkg = JSON.parse(read(KIT, 'package.json'));
  for (const f of ['.trail/hooks/', '.trail/hook-templates/', '.trail/lib/', '.trail/templates/', '.agents/skills/']) {
    assert.ok(pkg.files.includes(f), `package.json files 缺 ${f}`);
  }
  assert.equal(pkg.dependencies, undefined, '不得引入运行时依赖');
  assert.equal(pkg.devDependencies, undefined, '不得引入开发依赖');

  // 别名归一（大小写不敏感）与未知 id 报错列出全部 id。
  assert.equal(getHost('claude').id, 'claude-code');
  assert.equal(getHost('Claude-Code').id, 'claude-code');
  assert.equal(getHost('mcode').id, 'minimax');
  assert.equal(getHost('minimax-code').id, 'minimax');
  assert.equal(getHost('kimi-code').id, 'kimi');
  assert.equal(getHost('oh-my-pi').id, 'omp');
  assert.equal(getHost('omp').id, 'omp');
  assert.equal(getHost('no-such-host'), null);
  assert.deepEqual(normalizeHostList(['claude,codex', 'zcode', 'claude']), ['claude-code', 'codex', 'zcode']);
  assert.deepEqual(normalizeHostList([' trae ', 'trae-ide']), ['trae']);
  assert.throws(() => normalizeHostList(['bogus']), (err) => /未知宿主：bogus/.test(err.message) && /可用宿主 id：dsh、zcode/.test(err.message) && /minimax/.test(err.message));

  // 重复 id 与非法路径必须在自检里失败。
  const dup = validateHostRegistry([...HOSTS, { ...HOSTS[0] }]);
  assert.equal(dup.ok, false);
  assert.ok(dup.errors.some((e) => e.includes('重复宿主 id：dsh')), dup.errors.join('；'));
  const claude = getHost('claude-code');
  const badSkill = validateHostRegistry([{ ...claude, skillDirs: ['../escape'] }]);
  assert.equal(badSkill.ok, false);
  assert.ok(badSkill.errors.some((e) => e.includes('skillDirs') && e.includes('路径')));
  const badHook = validateHostRegistry([{ ...claude, hook: { ...claude.hook, config: '/abs/settings.json' } }]);
  assert.equal(badHook.ok, false);
  assert.ok(badHook.errors.some((e) => e.includes('hook.config') && e.includes('路径')));
  const badAlias = validateHostRegistry([{ ...claude, aliases: ['claude', 'claude'] }]);
  assert.equal(badAlias.ok, false);
  assert.ok(badAlias.errors.some((e) => e.includes('别名重复')));
  assert.equal(isSafeRelativePosixPath('.claude/skills'), true);
  assert.equal(isSafeRelativePosixPath('./claude'), false);
  assert.equal(isSafeRelativePosixPath('C:/claude'), false);
  assert.equal(isSafeRelativePosixPath('a/../b'), false);
  assert.equal(isSafeRelativePosixPath('a//b'), false);
  assert.equal(isSafeRelativePosixPath(''), false);

  // 已安装宿主集合：追加式；首次无清单且未指定 → 空（没有默认宿主）；旧清单无 hosts 按 dsh+zcode 兼容。
  assert.deepEqual(resolveInstalledHosts(null, []), []);
  assert.deepEqual(resolveInstalledHosts(null, ['claude', 'codex']), ['claude-code', 'codex']);
  assert.deepEqual(resolveInstalledHosts(undefined, []), ['dsh', 'zcode']);
  assert.deepEqual(resolveInstalledHosts(undefined, ['claude']), ['dsh', 'zcode', 'claude-code']);
  assert.deepEqual(resolveInstalledHosts(['claude-code'], []), ['claude-code']);
  assert.deepEqual(resolveInstalledHosts(['claude-code'], ['codex', 'claude']), ['claude-code', 'codex']);

  // 注册表路径契约：宿主技能目录、hook 配置/插件/扩展路径都合法。
  for (const host of HOSTS) {
    for (const d of host.skillDirs) assert.equal(isSafeRelativePosixPath(d), true, `${host.id} skillDir 非法：${d}`);
    for (const key of ['config', 'file', 'settings', 'package']) {
      if (host.hook[key] !== undefined) assert.equal(isSafeRelativePosixPath(host.hook[key]), true, `${host.id}.${key} 非法`);
    }
    if (host.hook.kind === 'json' || host.hook.kind === 'zcode') {
      assert.equal(isTrailHookHandler(host, { type: 'command', command: hookCommand(host) }), true);
      assert.equal(isTrailHookHandler(host, { type: 'command', command: 'node .trail/hooks/trail-hook.mjs --host other' }), false);
    }
  }
});
