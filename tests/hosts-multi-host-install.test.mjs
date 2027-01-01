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

test('AC-2 多宿主安装：claude+codex、幂等、追加、规范开关、旧清单兼容与完整卸载', () => {
  // 显式 --dsh --zcode 安装 DSH + ZCode（含 ZCode 命令/子代理与 hooks）。
  {
    const repo = makeRepo();
    try {
      const r = runInstall(repo, ['--dsh', '--zcode']);
      assert.equal(r.status, 0, r.stderr);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, ['dsh', 'zcode']);
      assert.ok(exists(repo, '.zcode/commands/trail-continue.md'));
      assert.ok(exists(repo, '.zcode/agents/trail-builder.md'));
      assert.equal(trailsCount(readJson(repo, '.zcode/config.json'), 'zcode-hook.mjs'), 2);
      assert.equal(exists(repo, '.claude'), false);
      assert.equal(exists(repo, '.codex'), false);
      assert.equal(exists(repo, '.claude/settings.json'), false);
    } finally {
      cleanup(repo);
    }
  }

  const repo = makeRepo();
  try {
    let r = runInstall(repo, hostFlags('claude,codex'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const rel of [
      '.agents/skills/trail-think/SKILL.md',
      '.claude/skills/trail-think/SKILL.md',
      '.claude/rules/trail.md',
      '.claude/settings.json',
      '.codex/hooks.json',
      '.zcode/config.json',
    ]) {
      assert.equal(exists(repo, rel), rel !== '.zcode/config.json', `多宿主安装后 ${rel} 存在性不符`);
    }
    let m = readJson(repo, '.trail/.install-manifest.json');
    assert.deepEqual(m.hosts, ['claude-code', 'codex']);
    assert.deepEqual(m.hookHosts, ['claude-code', 'codex']);
    assert.deepEqual(m.hookFiles, []);
    assert.deepEqual(m.createdConfigs.sort(), ['.claude/settings.json', '.codex/hooks.json']);
    assert.equal(trailHandlers(readJson(repo, '.claude/settings.json'), 'claude-code').length, 2);
    assert.equal(trailHandlers(readJson(repo, '.codex/hooks.json'), 'codex').length, 2);

    // 幂等：重复安装零复制/升级/覆盖、不产生第二个 Trail 条目、工作区保持干净。
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
    const claudeBefore = read(repo, '.claude/settings.json');
    const codexBefore = read(repo, '.codex/hooks.json');
    r = runInstall(repo, hostFlags('claude,codex'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /复制 0 · 升级 0 · 覆盖 0/);
    assert.equal(read(repo, '.claude/settings.json'), claudeBefore);
    assert.equal(read(repo, '.codex/hooks.json'), codexBefore);
    assert.equal(trailHandlers(readJson(repo, '.claude/settings.json'), 'claude-code').length, 2);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '重复安装不应有差异');
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /宿主：claude-code、codex/);

    // 追加宿主不删除已有资产/设置；只选 Claude 时不写 .zcode；只选 ZCode 时不写 .claude。
    r = runInstall(repo, hostFlags('trae'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    m = readJson(repo, '.trail/.install-manifest.json');
    assert.deepEqual(m.hosts, ['claude-code', 'codex', 'trae']);
    assert.equal(read(repo, '.claude/settings.json'), claudeBefore);
    assert.equal(read(repo, '.codex/hooks.json'), codexBefore);
    assert.ok(exists(repo, '.trae/hooks.json'));
    assert.ok(exists(repo, '.trae/skills/trail-think/SKILL.md'));
    assert.equal(exists(repo, '.zcode'), false);

    r = runInstall(repo, hostFlags('zcode'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    m = readJson(repo, '.trail/.install-manifest.json');
    assert.deepEqual(m.hosts, ['claude-code', 'codex', 'trae', 'zcode']);
    assert.ok(exists(repo, '.zcode/commands/trail-think.md'));
    assert.match(JSON.stringify(readJson(repo, '.zcode/config.json')), /zcode-hook\.mjs/);
    assert.equal(read(repo, '.claude/settings.json'), claudeBefore);
    assert.equal(read(repo, '.codex/hooks.json'), codexBefore);
  } finally {
    cleanup(repo);
  }

  // 规范开关：--dsh / --zcode / --dsh --zcode；纯 DSH 不顺带写 .zcode 文件；两个一起给也是并集合集。
  for (const [args, expectedHosts, zcodeExists] of [
    [['--dsh'], ['dsh'], false],
    [['--zcode'], ['zcode'], true],
    [['--dsh', '--zcode'], ['dsh', 'zcode'], true],
  ]) {
    const r = makeRepo();
    try {
      const res = runInstall(r, args, { allowFail: true });
      assert.equal(res.status, 0, `${args.join(' ')} 失败：${res.stdout}\n${res.stderr}`);
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, expectedHosts, `${args.join(' ')} hosts 不符`);
      assert.equal(exists(r, '.zcode'), zcodeExists, `${args.join(' ')} .zcode 存在性不符`);
      if (args.includes('--zcode')) {
        assert.match(JSON.stringify(readJson(r, '.zcode/config.json')), /zcode-hook\.mjs/);
        assert.equal(exists(r, '.claude'), false);
      } else {
        assert.equal(exists(r, '.zcode/config.json'), false);
      }
      assert.ok(exists(r, '.agents/skills/trail-gotchas/SKILL.md'));
    } finally {
      cleanup(r);
    }
  }

  // 只看 Claude 时的 doctor：报告宿主/规则/hook，不报 ZCode 命令/hooks 缺失。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, hostFlags('claude')).status, 0);
      const d = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(d.status, 0, d.stdout + d.stderr);
      assert.match(d.stdout, /已安装宿主 — Claude Code（1 个/);
      assert.match(d.stdout, /Claude Code 技能 — \.claude\/skills 下 10 个技能存在/);
      assert.match(d.stdout, /Claude Code 指令 — \.claude\/rules\/trail\.md 引用 @\.\.\/\.\.\/AGENTS\.md/);
      assert.match(d.stdout, /Claude Code hooks — SessionStart.*已注册在 \.claude\/settings\.json/);
      assert.match(d.stdout, /在 Claude Code 中审阅并信任本工作区 hooks/);
      assert.doesNotMatch(d.stdout, /ZCode 命令|ZCode hooks|ZCode 子代理/);
      assert.match(d.stdout, /doctor 通过/);
    } finally {
      cleanup(r);
    }
  }

  // 卸载：移除受管文件、hook 脚本/配置（仅含 Trail 条目时）、技能副本；保留任务记录/用户数据。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, hostFlags('claude,codex')).status, 0);
      const dryU = runInstall(r, ['--uninstall', '--dry-run']);
      assert.equal(dryU.status, 0, dryU.stdout + dryU.stderr);
      assert.match(dryU.stdout, /uninstall.*dry-run/i);
      assert.ok(exists(r, '.claude/settings.json'), '卸载 dry-run 不应删除文件');
      assert.ok(exists(r, '.trail/.install-manifest.json'), '卸载 dry-run 不应删除 manifest');
      assert.match(read(r, '.claude/settings.json'), /trail-hook\.mjs/);
      write(r, '.trail/tasks/keep-me.txt', 'user data\n');
      const u = runInstall(r, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      for (const rel of [
        '.trail/trail.mjs',
        '.trail/hooks/trail-hook.mjs',
        '.trail/lib/hosts.mjs',
        '.trail/lib/hooks.mjs',
        '.trail/.install-manifest.json',
        '.agents/skills/trail-think/SKILL.md',
        '.claude/skills/trail-think/SKILL.md',
        '.claude/rules/trail.md',
        '.claude/settings.json',
        '.codex/hooks.json',
      ]) {
        assert.equal(exists(r, rel), false, `卸载后仍存在 ${rel}`);
      }
      assert.equal(exists(r, '.claude'), false, '空的 .claude 目录应被清掉');
      assert.equal(exists(r, '.codex'), false, '空的 .codex 目录应被清掉');
      assert.equal(exists(r, '.trail/tasks/keep-me.txt'), true);
      assert.equal(exists(r, '.trail/voice.md'), true);
      assert.equal(exists(r, '.trail/INDEX.md'), true);
    } finally {
      cleanup(r);
    }
  }

  // 旧清单没有 hosts 字段：按旧 DSH/ZCode 行为处理（--check/doctor/--uninstall 兼容）。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, ['--dsh', '--zcode']).status, 0);
      const mf = '.trail/.install-manifest.json';
      const m = readJson(r, mf);
      delete m.hosts;
      delete m.hookHosts;
      delete m.hookFiles;
      delete m.createdConfigs;
      delete m.hookAddedEvents;
      delete m.hookAddedVersion;
      delete m.piExtensionsExisted;
      delete m.opencodeTypeAdded;
      delete m.opencodeTypeBaseline;
      delete m.zcodeHooksBaseline;
      delete m.hookHadHooksKey;
      write(r, mf, `${JSON.stringify(m, null, 2)}\n`);
      const chk = runInstall(r, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      assert.match(chk.stdout, /旧清单按 dsh、zcode 兼容/);
      const d = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(d.status, 0, d.stdout + d.stderr);
      assert.match(d.stdout, /已安装宿主 — 旧清单无 hosts 字段：按 dsh、zcode 兼容/);
      assert.match(d.stdout, /doctor 通过/);
      write(r, '.trail/tasks/keep-legacy.txt', 'legacy user data\n');
      const u = runInstall(r, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(r, mf), false);
      assert.equal(exists(r, '.zcode/config.json'), false);
      assert.equal(exists(r, '.zcode/commands/trail-think.md'), false);
      assert.equal(exists(r, '.agents/skills/trail-think/SKILL.md'), false);
      assert.equal(exists(r, '.trail/tasks/keep-legacy.txt'), true);
    } finally {
      cleanup(r);
    }
  }
});
