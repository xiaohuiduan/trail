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

test('评审返工 Minor：Pi 同名扩展文件冲突时跳过设置注册/hookHosts，不输出 created', () => {
  const repo = makeRepo();
  try {
    const userExt = '// my custom pi trail extension\n';
    write(repo, '.pi/extensions/trail/index.ts', userExt);
    const r = runInstall(repo, hostFlags('pi'), { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /冲突 1/);
    assert.match(r.stdout, /Pi hooks：conflict/);
    assert.doesNotMatch(r.stdout, /Pi hooks：created/, '冲突时不应输出 created');
    assert.equal(read(repo, '.pi/extensions/trail/index.ts'), userExt, '用户扩展文件不得被覆盖');
    assert.equal(exists(repo, '.pi/settings.json'), false, '冲突时不应写 .pi/settings.json 注册');
    const m = readJson(repo, '.trail/.install-manifest.json');
    assert.ok(!m.hookHosts.includes('pi'), '冲突时不应把 pi 标进 hookHosts');
    assert.ok(!m.hookFiles.includes('.pi/extensions/trail/index.ts'), '冲突文件不应登记为 hookFiles');
    assert.equal(m.piExtensionsExisted, null, '冲突跳过时不应锁定 Pi extensions 基线');

    // 用户移除冲突文件后再正常安装：扩展、设置注册、基线与输出恢复；卸载还原空 extensions。
    fs.unlinkSync(path.join(repo, ...'.pi/extensions/trail/index.ts'.split('/')));
    write(repo, '.pi/settings.json', `${JSON.stringify({ extensions: [] }, null, 2)}\n`);
    const r2 = runInstall(repo, hostFlags('pi'));
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.match(r2.stdout, /Pi hooks：(created|merged)/);
    assert.equal(read(repo, '.pi/extensions/trail/index.ts'), read(KIT, '.trail/hook-templates/pi/index.ts'));
    assert.deepEqual(readJson(repo, '.pi/settings.json'), { extensions: ['./extensions/trail/index.ts'] });
    const m2 = readJson(repo, '.trail/.install-manifest.json');
    assert.ok(m2.hookHosts.includes('pi'));
    assert.ok(m2.hookFiles.includes('.pi/extensions/trail/index.ts'));
    assert.equal(m2.piExtensionsExisted, true);
    const u = runInstall(repo, ['--uninstall']);
    assert.equal(u.status, 0, u.stdout + u.stderr);
    assert.ok(exists(repo, '.pi/settings.json'));
    assert.deepEqual(readJson(repo, '.pi/settings.json'), { extensions: [] });
    assert.equal(exists(repo, '.pi/extensions/trail/index.ts'), false);
  } finally {
    cleanup(repo);
  }
});
