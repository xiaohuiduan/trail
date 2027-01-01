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

test('评审返工 Major 1：JSON 事件宿主原有空 hooks:{} 首装与 claude-first 追加后卸载仍保留', () => {
  const shapes = [
    ['空 hooks', { hooks: {} }],
    ['空 hooks + 用户键', { hooks: {}, customKey: 'keep' }],
    ['无 hooks 键', { customKey: 'keep' }],
  ];
  for (const c of JSON_HOST_CASES) {
    // 每个 JSON 宿主首装：原有配置含空 hooks（或没有 hooks 键）时，卸载还原原对象。
    for (const [label, original] of shapes) {
      const repo = makeRepo();
      try {
        write(repo, c.rel, `${JSON.stringify(original, null, 2)}\n`);
        const r = runInstall(repo, hostFlags(c.id));
        assert.equal(r.status, 0, `${c.id}/${label}: ${r.stdout}\n${r.stderr}`);
        assert.equal(trailHandlers(readJson(repo, c.rel), c.id).length, Object.keys(c.events).length);
        const m = readJson(repo, '.trail/.install-manifest.json');
        assert.equal(m.hookHadHooksKey[c.rel], Object.prototype.hasOwnProperty.call(original, 'hooks'), `${c.id}/${label} hookHadHooksKey 基线不符`);
        assert.equal(runInstall(repo, ['--check']).status, 0);
        const u = runInstall(repo, ['--uninstall']);
        assert.equal(u.status, 0, `${c.id}/${label}: ${u.stdout}\n${u.stderr}`);
        assert.ok(exists(repo, c.rel), `${c.id}/${label} 用户配置不应被删除`);
        assert.deepEqual(readJson(repo, c.rel), original, `${c.id}/${label} 卸载未还原原对象`);
      } finally {
        cleanup(repo);
      }
    }
  }

  // 先装 claude，再追加其它 JSON 宿主；追加前目标配置已有空 hooks:{}，卸载后仍保留空对象。
  for (const c of JSON_HOST_CASES) {
    const repo = makeRepo();
    try {
      const original = { hooks: {} };
      write(repo, c.rel, `${JSON.stringify(original, null, 2)}\n`);
      const first = runInstall(repo, hostFlags('claude'));
      assert.equal(first.status, 0, `${c.id} claude-first: ${first.stdout}\n${first.stderr}`);
      if (c.id !== 'claude-code') {
        const m1 = readJson(repo, '.trail/.install-manifest.json');
        assert.equal(m1.hookHadHooksKey[c.rel], undefined, '尚未追加的宿主不应提前记录空 hooks 基线');
        const second = runInstall(repo, hostFlags(c.id));
        assert.equal(second.status, 0, `${c.id} 追加失败：${second.stdout}\n${second.stderr}`);
        const m2 = readJson(repo, '.trail/.install-manifest.json');
        assert.deepEqual(m2.hosts, ['claude-code', c.id]);
        assert.equal(m2.hookHadHooksKey[c.rel], true, `${c.id} 追加时未记录空 hooks 基线`);
      }
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, `${c.id} 卸载失败：${u.stdout}\n${u.stderr}`);
      assert.ok(exists(repo, c.rel), `${c.id} 追加后用户配置不应被删除`);
      assert.deepEqual(readJson(repo, c.rel), original, `${c.id} 追加后卸载未还原空 hooks`);
      if (c.id !== 'claude-code') assert.equal(exists(repo, '.claude/settings.json'), false);
    } finally {
      cleanup(repo);
    }
  }
});
