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

test('AC-5 返工：Trae 缺失 version、OpenCode 空 type、ZCode 旧空 hooks/空事件数组卸载精确还原', () => {
  // Trae 原有配置无 version：补写 version:1 后卸载必须还原原始配置（包括 {}）。
  for (const original of [
    {},
    { custom: 'keep-me' },
    {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre', timeout: 5 }] }],
      },
    },
  ]) {
    const repo = makeRepo();
    try {
      write(repo, '.trae/hooks.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('trae'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const installed = readJson(repo, '.trae/hooks.json');
      assert.equal(installed.version, 1);
      assert.equal(trailHandlers(installed, 'trae').length, 2);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.hookAddedVersion['.trae/hooks.json'], true);
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.trae/hooks.json'), '原有的 Trae 配置不应被删除');
      assert.deepEqual(readJson(repo, '.trae/hooks.json'), original);
      assert.doesNotMatch(read(repo, '.trae/hooks.json'), /version|trail-hook\.mjs/);
    } finally {
      cleanup(repo);
    }
  }

  // OpenCode 原 type 为空串：卸载还原空串而不是删掉 type 键。
  for (const original of [
    { type: '' },
    { type: '', name: 'empty-type', dependencies: { foo: '1.0.0' } },
  ]) {
    const repo = makeRepo();
    try {
      write(repo, '.opencode/package.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('opencode'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const installed = readJson(repo, '.opencode/package.json');
      assert.equal(installed.type, 'module');
      assert.equal(installed.name, original.name);
      assert.deepEqual(installed.dependencies, original.dependencies);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.opencodeTypeAdded, true);
      assert.equal(m.opencodeTypeBaseline, 'empty');
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.opencode/package.json'), '原有的 OpenCode package.json 不应被删除');
      assert.deepEqual(readJson(repo, '.opencode/package.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // ZCode 旧配置形状：卸载不得多删 hooks/events/enabled，也不得丢用户原有空事件数组。
  const zcodeCases = [
    {
      label: '只有空 hooks 形状',
      original: { hooks: { enabled: true, events: {} } },
      args: hostFlags('zcode'),
    },
    { label: '无 hooks 键', original: { customKey: 'keep', mark: 1 }, args: hostFlags('zcode') },
    { label: 'hooks 无 events', original: { hooks: { enabled: true }, custom: 2 }, args: hostFlags('zcode') },
    { label: '空对象', original: {}, args: hostFlags('zcode') },
    {
      label: '用户空事件数组',
      original: { hooks: { enabled: true, events: { UserPromptSubmit: [] } } },
      args: hostFlags('zcode'),
    },
    {
      label: 'disabled 用户 hooks',
      original: {
        hooks: {
          enabled: false,
          events: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] },
        },
      },
      args: hostFlags('zcode', '--with-zcode-hooks'),
    },
  ];
  for (const c of zcodeCases) {
    const repo = makeRepo();
    try {
      const originalText = `${JSON.stringify(c.original, null, 2)}\n`;
      write(repo, '.zcode/config.json', originalText);
      const r = runInstall(repo, c.args);
      assert.equal(r.status, 0, `${c.label}: ${r.stdout}\n${r.stderr}`);
      assert.match(read(repo, '.zcode/config.json'), /zcode-hook\.mjs/);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.ok(
        m.zcodeHooksBaseline && typeof m.zcodeHooksBaseline === 'object',
        `${c.label} 缺 zcodeHooksBaseline`,
      );
      assert.equal(runInstall(repo, ['--check']).status, 0, `${c.label} --check`);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, `${c.label}: ${u.stdout}\n${u.stderr}`);
      assert.ok(exists(repo, '.zcode/config.json'), `${c.label} 原有的 .zcode/config.json 不应被删除`);
      assert.deepEqual(readJson(repo, '.zcode/config.json'), c.original, `${c.label} 未还原原始配置`);
      assert.equal(read(repo, '.zcode/config.json'), originalText, `${c.label} 文本未还原`);
    } finally {
      cleanup(repo);
    }
  }

  // Trail 新建的 ZCode 配置仍随卸载删除。
  {
    const repo = makeRepo();
    try {
      assert.equal(runInstall(repo, hostFlags('zcode')).status, 0);
      assert.ok(exists(repo, '.zcode/config.json'));
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.ok(m.zcodeHooksBaseline && typeof m.zcodeHooksBaseline === 'object');
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(repo, '.zcode/config.json'), false);
    } finally {
      cleanup(repo);
    }
  }
});
