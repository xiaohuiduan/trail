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

test('AC-2/AC-3 未选宿主、--no-hooks 与 --no-zcode-hooks：只装所选宿主、DSH/Kimi 无项目级 hook', () => {
  // 选全部 9 个有 hook 的新宿主：各自配置/插件/扩展存在，ZCode 不出现。
  {
    const r = makeRepo();
    try {
      const nine = ['claude', 'codex', 'opencode', 'trae', 'codebuddy', 'qoder', 'minimax', 'pi', 'omp'];
      const res = runInstall(r, hostFlags(nine.join(',')));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, [
        'claude-code',
        'codex',
        'opencode',
        'trae',
        'codebuddy',
        'qoder',
        'minimax',
        'pi',
        'omp',
      ]);
      assert.equal(exists(r, '.zcode'), false);
      assert.deepEqual(m.hookHosts, [
        'claude-code',
        'codex',
        'opencode',
        'trae',
        'codebuddy',
        'qoder',
        'minimax',
        'pi',
        'omp',
      ]);
      for (const rel of [
        '.claude/settings.json',
        '.codex/hooks.json',
        '.opencode/plugins/trail/index.js',
        '.opencode/package.json',
        '.trae/hooks.json',
        '.codebuddy/settings.json',
        '.qoder/settings.json',
        '.minimax/hooks.json',
        '.pi/extensions/trail/index.ts',
        '.pi/settings.json',
        '.omp/extensions/trail/index.ts',
      ]) {
        assert.ok(exists(r, rel), `9 宿主矩阵缺 ${rel}`);
      }
      assert.match(read(r, '.opencode/package.json'), /"type":\s*"module"/);
      for (const dir of ['.claude/skills', '.opencode/skills', '.trae/skills', '.codebuddy/skills', '.qoder/skills', '.minimax/skills', '.omp/skills']) {
        assert.ok(exists(r, `${dir}/trail-gotchas/SKILL.md`), `9 宿主矩阵缺 ${dir}`);
      }
      assert.deepEqual(
        m.hookFiles.sort(),
        ['.omp/extensions/trail/index.ts', '.opencode/plugins/trail/index.js', '.pi/extensions/trail/index.ts'].sort(),
      );
      assert.equal(exists(r, '.pi/settings.json'), true);
      assert.equal(exists(r, '.omp/settings.json'), false);
      const chk = runInstall(r, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const doc = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, doc.stdout + doc.stderr);
      for (const name of ['Claude Code', 'Codex', 'OpenCode', 'Trae', 'CodeBuddy', 'Qoder', 'MiniMax Code', 'Pi', 'Oh My Pi（OMP）']) {
        assert.ok(doc.stdout.includes(`已安装宿主 —`) && doc.stdout.includes(name), `doctor 缺宿主 ${name}`);
      }
      assert.match(doc.stdout, /MiniMax Code hooks — SessionStart\(10s\) 已注册在 \.minimax\/hooks\.json/);
      assert.match(doc.stdout, /OpenCode hooks — V2 插件 \.opencode\/plugins\/trail\/index\.js 存在，\.opencode\/package\.json type=module/);
      assert.match(doc.stdout, /Pi hooks — 扩展 \.pi\/extensions\/trail\/index\.ts 与 \.pi\/settings\.json 注册存在/);
    } finally {
      cleanup(r);
    }
  }

  // --no-hooks：只装基础支持（共享技能 + 宿主技能目录/规则），不写任何宿主 hook 配置/插件/扩展。
  {
    const r = makeRepo();
    try {
      const res = runInstall(r, hostFlags('claude,pi,opencode', '--no-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      for (const rel of ['.claude/settings.json', '.pi/settings.json', '.pi/extensions/trail/index.ts', '.opencode/package.json', '.opencode/plugins/trail/index.js']) {
        assert.equal(exists(r, rel), false, `--no-hooks 不应生成 ${rel}`);
      }
      assert.ok(exists(r, '.claude/skills/trail-think/SKILL.md'));
      assert.ok(exists(r, '.claude/rules/trail.md'));
      assert.ok(exists(r, '.opencode/skills/trail-think/SKILL.md'));
      assert.ok(exists(r, '.agents/skills/trail-think/SKILL.md'));
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, ['claude-code', 'opencode', 'pi']);
      assert.deepEqual(m.hookHosts, []);
      assert.deepEqual(m.hookFiles, []);
      assert.match(res.stdout, /Claude Code hooks：disabled/);
      assert.match(res.stdout, /OpenCode hooks：disabled/);
      const chk = runInstall(r, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const doc = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, doc.stdout + doc.stderr);
      assert.match(doc.stdout, /Claude Code hooks — 未启用自动 hook（--no-hooks 或安装时跳过）/);
      assert.match(doc.stdout, /doctor 通过/);
    } finally {
      cleanup(r);
    }
  }

  // 已启用过的 Trail 注册不因 --no-hooks 被删除；--uninstall 仍清理它们。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, hostFlags('pi,claude')).status, 0);
      const piSettings = read(r, '.pi/settings.json');
      const claudeSettings = read(r, '.claude/settings.json');
      const res = runInstall(r, hostFlags('pi,claude', '--no-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(read(r, '.pi/settings.json'), piSettings);
      assert.equal(read(r, '.claude/settings.json'), claudeSettings);
      assert.ok(exists(r, '.pi/extensions/trail/index.ts'));
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hookHosts, ['claude-code', 'pi']);
      assert.deepEqual(m.hookFiles, ['.pi/extensions/trail/index.ts']);
      const chk = runInstall(r, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const u = runInstall(r, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      for (const rel of ['.pi/extensions/trail/index.ts', '.pi/settings.json', '.pi', '.claude/settings.json']) {
        assert.equal(exists(r, rel), false, `卸载后仍存在 ${rel}`);
      }
    } finally {
      cleanup(r);
    }
  }

  // --no-zcode-hooks 只跳 ZCode；--no-hooks 跳过全部。
  {
    const r = makeRepo();
    try {
      const res = runInstall(r, hostFlags('claude,zcode', '--no-zcode-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(exists(r, '.claude/settings.json'), true);
      assert.equal(trailHandlers(readJson(r, '.claude/settings.json'), 'claude-code').length, 2);
      assert.equal(exists(r, '.zcode/config.json'), false);
      assert.ok(exists(r, '.zcode/commands/trail-think.md'), '--no-zcode-hooks 仍装 ZCode 命令');
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hookHosts, ['claude-code']);
      assert.equal(m.zcodeHooks, false);
      assert.equal(runInstall(r, ['--check']).status, 0);
    } finally {
      cleanup(r);
    }
    const r2 = makeRepo();
    try {
      const res = runInstall(r2, hostFlags('claude,zcode', '--no-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(exists(r2, '.claude/settings.json'), false);
      assert.equal(exists(r2, '.zcode/config.json'), false);
      assert.ok(exists(r2, '.zcode/commands/trail-think.md'));
      assert.ok(exists(r2, '.claude/skills/trail-think/SKILL.md'));
      const m = readJson(r2, '.trail/.install-manifest.json');
      assert.deepEqual(m.hookHosts, []);
      assert.equal(m.zcodeHooks, false);
      assert.equal(runInstall(r2, ['--check']).status, 0);
    } finally {
      cleanup(r2);
    }
  }

  // DSH / Kimi Code：基础支持（共享技能 + AGENTS.md），无任何项目级 hook 文件。
  for (const [hostId, name] of [
    ['dsh', 'DSH'],
    ['kimi', 'Kimi Code'],
  ]) {
    const r = makeRepo();
    try {
      const res = runInstall(r, hostFlags(hostId));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      for (const rel of [
        '.zcode',
        '.claude',
        '.codex',
        '.opencode',
        '.trae',
        '.codebuddy',
        '.qoder',
        '.minimax',
        '.pi',
        '.omp',
      ]) {
        assert.equal(exists(r, rel), false, `${hostId} 不应生成 ${rel}`);
      }
      assert.ok(exists(r, '.agents/skills/trail-think/SKILL.md'));
      assert.match(read(r, 'AGENTS.md'), /<!-- TRAIL:START -->/);
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, [hostId]);
      assert.deepEqual(m.hookHosts, []);
      assert.deepEqual(m.hookFiles, []);
      const chk = runInstall(r, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const doc = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, doc.stdout + doc.stderr);
      assert.match(doc.stdout, new RegExp(`${esc(name)} hooks — 无项目级 hook`));
    } finally {
      cleanup(r);
    }
  }
});
