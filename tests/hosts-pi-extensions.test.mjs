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

test('评审返工 Major 2：Pi 空 extensions 基线在追加/no-hooks-first/非法配置修复后重装仍保留', () => {
  const original = { extensions: [], prompts: ['./p'] };

  // 先 claude，再追加 pi：原空 extensions 卸载还原。
  {
    const repo = makeRepo();
    try {
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r1 = runInstall(repo, hostFlags('claude'));
      assert.equal(r1.status, 0, r1.stdout + r1.stderr);
      let m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, null, '未选 Pi 时不应锁定 piExtensionsExisted');
      const r2 = runInstall(repo, hostFlags('pi'));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      m = readJson(repo, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, ['claude-code', 'pi']);
      assert.equal(m.piExtensionsExisted, true, '追加 Pi 时应记录实际 extensions 基线');
      assert.deepEqual(readJson(repo, '.pi/settings.json'), {
        extensions: ['./extensions/trail/index.ts'],
        prompts: ['./p'],
      });
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // 先 --no-hooks，再正常启用 Pi：原空 extensions 卸载还原。
  {
    const repo = makeRepo();
    try {
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r1 = runInstall(repo, hostFlags('pi', '--no-hooks'));
      assert.equal(r1.status, 0, r1.stdout + r1.stderr);
      let m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, null, '--no-hooks 不应锁定 piExtensionsExisted');
      assert.equal(exists(repo, '.pi/extensions/trail/index.ts'), false);
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
      const r2 = runInstall(repo, hostFlags('pi'));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, true);
      assert.ok(exists(repo, '.pi/extensions/trail/index.ts'));
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // 先非法 JSON / 结构不符跳过，修复配置后重装 Pi：仍记录真实基线并在卸载还原空 extensions。
  for (const bad of ['{ broken', `${JSON.stringify({ extensions: 'not-array', prompts: ['./p'] }, null, 2)}\n`]) {
    const repo = makeRepo();
    try {
      write(repo, '.pi/settings.json', bad);
      const r1 = runInstall(repo, hostFlags('pi'));
      assert.equal(r1.status, 0, r1.stdout + r1.stderr);
      assert.match(r1.stdout, /跳过 Pi hook/);
      let m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, null, '非法配置跳过时不应锁定 piExtensionsExisted');
      assert.equal(exists(repo, '.pi/extensions/trail/index.ts'), false);
      assert.equal(read(repo, '.pi/settings.json'), bad);
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r2 = runInstall(repo, hostFlags('pi'));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, true, '修复后重装应记录真实 extensions 基线');
      assert.ok(exists(repo, '.pi/extensions/trail/index.ts'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), {
        extensions: ['./extensions/trail/index.ts'],
        prompts: ['./p'],
      });
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }
});
