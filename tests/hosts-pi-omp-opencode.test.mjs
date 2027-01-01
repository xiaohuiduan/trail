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

test('AC-3/AC-5 Pi/OMP/OpenCode：设置合并与还原、扩展注册跳过、同名文件冲突不覆盖', () => {
  // Pi：保留 prompts/其它扩展，重复安装不重复，卸载精确还原。
  {
    const repo = makeRepo();
    try {
      const original = {
        theme: 'dark',
        prompts: ['./prompts'],
        extensions: ['./extensions/other/index.ts'],
      };
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('pi'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const expected = { ...original, extensions: [...original.extensions, PI_EXTENSION_ENTRY] };
      assert.deepEqual(readJson(repo, '.pi/settings.json'), expected);
      const ext = '.pi/extensions/trail/index.ts';
      assert.equal(read(repo, ext), read(KIT, '.trail/hook-templates/pi/index.ts'));
      assert.equal(readJson(repo, '.trail/.install-manifest.json').piExtensionsExisted, true);
      assert.equal(runInstall(repo, hostFlags('pi')).status, 0);
      assert.deepEqual(readJson(repo, '.pi/settings.json'), expected);
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(repo, ext), false);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // Pi：已有空 extensions 数组时也精确还原为 []。
  {
    const repo = makeRepo();
    try {
      const original = { extensions: [], prompts: ['./prompts'] };
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      assert.equal(runInstall(repo, hostFlags('pi')).status, 0);
      assert.deepEqual(readJson(repo, '.pi/settings.json'), { ...original, extensions: [PI_EXTENSION_ENTRY] });
      assert.equal(runInstall(repo, ['--uninstall']).status, 0);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // OMP：自动发现扩展；已存在的同名受管文件不静默覆盖；--force 才覆盖。
  {
    const repo = makeRepo();
    try {
      write(repo, '.omp/extensions/trail/index.ts', '// user custom trail extension\n');
      write(repo, '.omp/extensions/other/keep.ts', 'export default 1;\n');
      let r = runInstall(repo, hostFlags('omp'), { allowFail: true });
      assert.equal(r.status, 1, '同名受管文件冲突应非 0');
      assert.match(r.stdout, /冲突 1/);
      assert.equal(read(repo, '.omp/extensions/trail/index.ts'), '// user custom trail extension\n');
      assert.equal(exists(repo, '.omp/skills/trail-think/SKILL.md'), true);
      r = runInstall(repo, hostFlags('omp', '--force'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(read(repo, '.omp/extensions/trail/index.ts'), read(KIT, '.trail/hook-templates/omp/index.ts'));
      assert.equal(read(repo, '.omp/extensions/other/keep.ts'), 'export default 1;\n');
      assert.equal(runInstall(repo, ['--check']).status, 0);
      r = runInstall(repo, ['--uninstall']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(exists(repo, '.omp/extensions/trail/index.ts'), false);
      assert.equal(read(repo, '.omp/extensions/other/keep.ts'), 'export default 1;\n');
    } finally {
      cleanup(repo);
    }
  }

  // OpenCode：已有 package.json 只补 type=module，保留其它键；卸载恢复；新建的 package 卸载时删除。
  {
    const repo = makeRepo();
    try {
      const original = { name: 'fixture-oc', dependencies: { foo: '1.0.0' }, custom: { keep: true } };
      write(repo, '.opencode/package.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('opencode'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(readJson(repo, '.opencode/package.json'), { ...original, type: 'module' });
      const plugin = '.opencode/plugins/trail/index.js';
      assert.equal(read(repo, plugin), read(KIT, '.trail/hook-templates/opencode/index.js'));
      assert.equal(readJson(repo, '.trail/.install-manifest.json').opencodeTypeAdded, true);
      assert.equal(runInstall(repo, hostFlags('opencode')).status, 0);
      assert.deepEqual(readJson(repo, '.opencode/package.json'), { ...original, type: 'module' });
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(repo, plugin), false);
      assert.ok(exists(repo, '.opencode/package.json'));
      assert.deepEqual(readJson(repo, '.opencode/package.json'), original);
    } finally {
      cleanup(repo);
    }
  }
  {
    const repo = makeRepo();
    try {
      assert.equal(runInstall(repo, hostFlags('opencode')).status, 0);
      assert.deepEqual(readJson(repo, '.opencode/package.json'), { type: 'module' });
      assert.equal(readJson(repo, '.trail/.install-manifest.json').opencodeTypeAdded, true);
      assert.equal(runInstall(repo, ['--uninstall']).status, 0);
      assert.equal(exists(repo, '.opencode/package.json'), false);
      assert.equal(exists(repo, '.opencode/plugins/trail/index.js'), false);
      assert.equal(exists(repo, '.opencode'), false);
    } finally {
      cleanup(repo);
    }
  }

  // 用户已有的同名技能/自定义技能不被静默覆盖；卸载保留用户文件。
  {
    const repo = makeRepo();
    try {
      write(repo, '.claude/skills/trail-think/SKILL.md', '# 我的 trail-think 定制\n');
      write(repo, '.claude/skills/my-custom/SKILL.md', '# my skill\n');
      const r = runInstall(repo, hostFlags('claude'), { allowFail: true });
      assert.equal(r.status, 1);
      assert.match(r.stdout, /冲突 1/);
      assert.equal(read(repo, '.claude/skills/trail-think/SKILL.md'), '# 我的 trail-think 定制\n');
      assert.equal(read(repo, '.claude/skills/my-custom/SKILL.md'), '# my skill\n');
      assert.ok(exists(repo, '.claude/skills/trail-gotchas/SKILL.md'));
      const u = runInstall(repo, ['--uninstall'], { allowFail: true });
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.match(u.stdout, /keep\s+\.claude\/skills\/trail-think\/SKILL\.md（被改过/);
      assert.equal(read(repo, '.claude/skills/trail-think/SKILL.md'), '# 我的 trail-think 定制\n');
      assert.equal(read(repo, '.claude/skills/my-custom/SKILL.md'), '# my skill\n');
      assert.equal(exists(repo, '.claude/skills/trail-gotchas/SKILL.md'), false);
    } finally {
      cleanup(repo);
    }
  }
});
