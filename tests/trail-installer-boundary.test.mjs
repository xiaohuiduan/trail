import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  KIT,
  makeRepo,
  makeTrellisRepo,
  installRepo,
  cleanup,
  runTrail,
  runInstall,
  runNode,
  git,
  write,
  append,
  read,
  exists,
  findTaskDir,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  writeReview,
  writeDesignPlan,
  prepareApprovedStandard,
} from './helpers.mjs';
import { detectTrellis, migrateTrellis, restoreTrellis, movePath, parseImportAnswer } from '../.trail/lib/trellis-migrate.mjs';
import { computeFingerprints } from '../.trail/lib/git.mjs';
import { journalPath, latestEvidence, hook, BIN } from './trail.helpers.mjs';

test('安装器边界：dry-run、保留 AGENTS、hooks 冲突默认跳过/显式合并、--check、--force、--uninstall', () => {
  // dry-run 不写文件
  const fresh = makeRepo();
  try {
    let r = runInstall(fresh, ['--dsh', '--zcode', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /dry-run/);
    assert.equal(exists(fresh, '.trail/trail.mjs'), false);
    assert.equal(exists(fresh, 'AGENTS.md'), false);
    assert.equal(git(fresh, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(fresh);
  }

  // --no-zcode-hooks：不写 .zcode/config.json
  const noHooks = makeRepo();
  try {
    const r = runInstall(noHooks, ['--dsh', '--zcode', '--no-zcode-hooks']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ZCode hooks：disabled/);
    assert.equal(exists(noHooks, '.zcode/config.json'), false);
    const manifest = JSON.parse(read(noHooks, '.trail/.install-manifest.json'));
    assert.equal(manifest.zcodeHooks, false);
  } finally {
    cleanup(noHooks);
  }

  const repo = makeRepo();
  try {
    write(repo, 'AGENTS.md', '# 我的规则\n\n保留我。\n');
    write(
      repo,
      '.zcode/config.json',
      `${JSON.stringify(
        {
          customKey: 'keep',
          hooks: {
            enabled: false,
            events: {
              Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }],
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    // 已有别的 hooks：只给 --dsh（没给 --zcode）时默认跳过、不覆盖、不合并（隐式 --no-zcode-hooks）
    let r = runInstall(repo, ['--dsh']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ZCode hooks：not-installed/);
    let zc = JSON.parse(read(repo, '.zcode/config.json'));
    assert.equal(zc.customKey, 'keep');
    assert.equal(zc.hooks.enabled, false);
    assert.doesNotMatch(JSON.stringify(zc), /zcode-hook\.mjs/);
    assert.match(JSON.stringify(zc.hooks.events.Stop), /echo stop/);
    let agents = read(repo, 'AGENTS.md');
    assert.match(agents, /# 我的规则/);
    assert.match(agents, /保留我。/);
    assert.equal((agents.match(/<!-- TRAIL:START -->/g) || []).length, 1);
    // 修改已有 AGENTS / 配置前有备份
    const backups = fs.readdirSync(path.join(repo, '.trail', '.backups'));
    assert.ok(backups.some((f) => f.startsWith('AGENTS.md')), `AGENTS backup missing: ${backups.join(',')}`);

    // 规范 --zcode（含 --dsh --zcode）恢复旧行为：自动合并 hooks，保留原有配置并备份
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /merged/);
    zc = JSON.parse(read(repo, '.zcode/config.json'));
    assert.equal(zc.customKey, 'keep');
    assert.equal(zc.hooks.enabled, true);
    assert.match(JSON.stringify(zc.hooks.events.Stop), /echo stop/);
    assert.match(JSON.stringify(zc.hooks.events.SessionStart), /zcode-hook\.mjs/);
    assert.match(JSON.stringify(zc.hooks.events.UserPromptSubmit), /zcode-hook\.mjs/);
    agents = read(repo, 'AGENTS.md');
    assert.equal((agents.match(/<!-- TRAIL:START -->/g) || []).length, 1);
    const backups2 = fs.readdirSync(path.join(repo, '.trail', '.backups'));
    assert.ok(backups2.some((f) => f.startsWith('.zcode__config.json')), `zcode config backup missing: ${backups2.join(',')}`);

    // 显式 --no-zcode-hooks 仍压过自动合并：不写 hooks、不改写已有配置。
    const noZcodeHooks = makeRepo();
    try {
      write(noZcodeHooks, '.zcode/config.json', `${JSON.stringify({ hooks: { enabled: false, events: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] } } }, null, 2)}\n`);
      const beforeNoHooks = read(noZcodeHooks, '.zcode/config.json');
      const nr = runInstall(noZcodeHooks, ['--dsh', '--zcode', '--no-zcode-hooks']);
      assert.equal(nr.status, 0, nr.stdout + nr.stderr);
      assert.match(nr.stdout, /ZCode hooks：disabled/);
      assert.equal(read(noZcodeHooks, '.zcode/config.json'), beforeNoHooks);
      assert.equal(JSON.parse(read(noZcodeHooks, '.trail/.install-manifest.json')).zcodeHooks, false);
    } finally {
      cleanup(noZcodeHooks);
    }

    // 提交后 --check 通过
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout);

    // 用户改了受管文件：默认重装不覆盖（冲突，退出 1）；--force 才覆盖
    append(repo, '.agents/skills/trail-think/SKILL.md', '\n<!-- my edit -->\n');
    r = runInstall(repo, ['--dsh', '--zcode'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /冲突 1/);
    assert.match(read(repo, '.agents/skills/trail-think/SKILL.md'), /my edit/);
    r = runInstall(repo, ['--check'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /不一致/);
    r = runInstall(repo, ['--dsh', '--zcode', '--force']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(read(repo, '.agents/skills/trail-think/SKILL.md'), /my edit/);
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0);

    // 卸载：移除受管文件、AGENTS 块、Trail hooks；保留用户内容与 .trail 记录
    write(repo, '.trail/tasks/keep-me.txt', 'user data\n');
    r = runInstall(repo, ['--uninstall']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Trail uninstall/);
    assert.equal(exists(repo, '.trail/trail.mjs'), false);
    assert.equal(exists(repo, '.agents/skills/trail-think/SKILL.md'), false);
    assert.equal(exists(repo, '.trail/tasks/keep-me.txt'), true);
    assert.equal(exists(repo, '.trail/voice.md'), true);
    assert.equal(exists(repo, '.trail/voice-examples.md'), true);
    assert.equal(exists(repo, '.trail/templates/voice-examples.md'), false);
    assert.equal(exists(repo, '.trail/INDEX.md'), true);
    agents = read(repo, 'AGENTS.md');
    assert.doesNotMatch(agents, /<!-- TRAIL:START -->/);
    assert.match(agents, /保留我。/);
    zc = JSON.parse(read(repo, '.zcode/config.json'));
    assert.doesNotMatch(JSON.stringify(zc), /zcode-hook\.mjs/);
    assert.match(JSON.stringify(zc.hooks.events.Stop), /echo stop/);
    assert.equal(zc.customKey, 'keep');
    assert.equal(exists(repo, '.trail/.install-manifest.json'), false);
  } finally {
    cleanup(repo);
  }
});
