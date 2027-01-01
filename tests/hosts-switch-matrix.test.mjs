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

test('AC-1 逐一遍历 12 个规范宿主开关：只装所选宿主并拒绝未知开关 / --host / 别名', () => {
  for (const host of HOSTS) {
    const repo = makeRepo();
    try {
      const r = runInstall(repo, hostFlags(host.id), { allowFail: true });
      assert.equal(r.status, 0, `${host.id} 安装失败：${r.stdout}\n${r.stderr}`);
      assert.ok(exists(repo, '.agents/skills/trail-think/SKILL.md'), `${host.id} 缺共享技能`);
      assert.ok(exists(repo, '.agents/skills/trail-check/references/reviewer.md'), `${host.id} 缺共享技能 references`);
      const sharedSkills = fs.readdirSync(path.join(repo, '.agents', 'skills')).filter((n) => n.startsWith('trail-'));
      assert.equal(sharedSkills.length, 10, `${host.id} 共享技能数：${sharedSkills.join('、')}`);
      for (const dir of host.skillDirs) {
        assert.ok(exists(repo, `${dir}/trail-think/SKILL.md`), `${host.id} 缺 ${dir}/trail-think/SKILL.md`);
        assert.ok(exists(repo, `${dir}/trail-check/references/reviewer.md`), `${host.id} 缺 ${dir} references`);
        const names = fs.readdirSync(path.join(repo, ...dir.split('/'))).filter((n) => n.startsWith('trail-'));
        assert.equal(names.length, 10, `${host.id} 的 ${dir} 技能数：${names.join('、')}`);
      }
      if (host.instructionKind === 'claude-rule') {
        assert.ok(exists(repo, '.claude/rules/trail.md'));
        assert.match(read(repo, '.claude/rules/trail.md'), /@\.\.\/\.\.\/AGENTS\.md/);
      } else {
        assert.equal(exists(repo, '.claude/rules/trail.md'), false, `${host.id} 不应写 Claude 规则`);
      }
      const manifest = readJson(repo, '.trail/.install-manifest.json');
      assert.deepEqual(manifest.hosts, [host.id]);
      assert.equal(exists(repo, '.zcode'), host.id === 'zcode', `${host.id} 的 .zcode 存在性不符`);
      if (host.id === 'zcode') {
        const cmds = fs.readdirSync(path.join(repo, '.zcode', 'commands')).filter((n) => /^trail-.*\.md$/.test(n));
        assert.equal(cmds.length, 10);
        const agents = fs.readdirSync(path.join(repo, '.zcode', 'agents')).filter((n) => /^trail-.*\.md$/.test(n));
        assert.equal(agents.length, 3);
      }
    } finally {
      cleanup(repo);
    }
  }

  for (const badArgs of [
    ['--not-a-host'],
    ['--host', 'codex'],
    ['--host', 'not-a-host'],
    ['--claude'],
    ['--mcode'],
    ['--deepseek-harness'],
    ['dsh'],
    ['--codex', 'extra'],
  ]) {
    const repo = makeRepo();
    try {
      const r = runInstall(repo, badArgs, { cwd: repo, allowFail: true });
      assert.equal(r.status, 2, `${badArgs.join(' ')} 应退出 2：${r.stdout}\n${r.stderr}`);
      assert.match(
        r.stderr,
        badArgs.length === 1 && !badArgs[0].startsWith('-') ? /多余参数/ : /未知参数|多余参数/,
        `${badArgs.join(' ')} 应被拒绝`,
      );
      for (const id of listHostIds()) assert.ok(r.stderr.includes(`--${id}`), `拒绝报错缺可用开关 --${id}`);
      assert.equal(exists(repo, '.trail'), false, `${badArgs.join(' ')} 不应写任何文件`);
      assert.equal(exists(repo, '.codex'), false);
    } finally {
      cleanup(repo);
    }
  }
});
