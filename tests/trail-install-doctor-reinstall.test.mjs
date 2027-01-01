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

test('安装、doctor、CLI 入口与幂等重装', () => {
  const repo = makeRepo();
  try {
    let r = runNode([path.join(KIT, 'install.mjs'), '--help']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /10 个技能/);
    assert.doesNotMatch(r.stdout, /[89] 个技能/);
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /受管文件：\d+ 个/);
    for (const rel of [
      '.trail/trail.mjs',
      '.trail/zcode-hook.mjs',
      '.trail/lib/commands.mjs',
      '.trail/templates/brief.md',
      '.trail/templates/progress.md',
      '.trail/templates/review.md',
      '.trail/voice.md',
      '.trail/voice-examples.md',
      '.trail/INDEX.md',
      '.trail/config.json',
      '.trail/NOW.md',
      '.agents/skills/trail-think/SKILL.md',
      '.agents/skills/trail-check/references/reviewer.md',
      '.agents/skills/trail-review/SKILL.md',
      '.agents/skills/trail-debug/SKILL.md',
      '.agents/skills/trail-gotchas/SKILL.md',
      '.agents/skills/trail-continue/SKILL.md',
      '.zcode/commands/trail-finish.md',
      '.zcode/commands/trail-review.md',
      '.zcode/commands/trail-debug.md',
      '.zcode/commands/trail-gotchas.md',
      '.zcode/commands/trail-continue.md',
      '.zcode/agents/trail-builder.md',
      '.zcode/agents/trail-checker.md',
      '.zcode/agents/trail-reviewer.md',
      '.zcode/config.json',
      'AGENTS.md',
    ]) {
      assert.ok(exists(repo, rel), `missing ${rel}`);
    }
    const installedSkills = fs.readdirSync(path.join(repo, '.agents', 'skills')).filter((n) => n.startsWith('trail-'));
    assert.equal(installedSkills.length, 10, `应安装 10 个技能：${installedSkills.join('、')}`);
    assert.ok(installedSkills.includes('trail-continue'), '应安装 trail-continue 技能');
    const installedCommands = fs.readdirSync(path.join(repo, '.zcode', 'commands')).filter((n) => /^trail-.*\.md$/.test(n));
    assert.equal(installedCommands.length, 10, `应安装 10 个薄命令：${installedCommands.join('、')}`);
    assert.ok(installedCommands.includes('trail-continue.md'), '应安装 trail-continue 薄命令');
    const manifest = JSON.parse(read(repo, '.trail/.install-manifest.json'));
    for (const rel of [
      '.agents/skills/trail-gotchas/SKILL.md',
      '.zcode/commands/trail-gotchas.md',
      '.agents/skills/trail-continue/SKILL.md',
      '.zcode/commands/trail-continue.md',
      '.trail/lib/next.mjs',
      '.trail/lib/gates.mjs',
    ]) {
      assert.ok(manifest.files[rel], `manifest 缺 ${rel}`);
    }
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.deepEqual(cfg.checks, [], '首次 init 的 checks 固定为空数组，不再从 package.json 识别');
    assert.equal(cfg.commit, true);
    assert.equal(exists(repo, '.agents/skills/trail-wrap'), false, '旧 trail-wrap 技能不应再安装');
    assert.equal(exists(repo, '.zcode/commands/trail-wrap.md'), false, '旧 trail-wrap 命令不应再安装');
    const zc = JSON.parse(read(repo, '.zcode/config.json'));
    assert.equal(zc.hooks.enabled, true);
    assert.match(JSON.stringify(zc.hooks.events.SessionStart), /zcode-hook\.mjs/);
    assert.match(JSON.stringify(zc.hooks.events.UserPromptSubmit), /zcode-hook\.mjs/);
    const agents = read(repo, 'AGENTS.md');
    assert.match(agents, /<!-- TRAIL:START -->/);
    assert.match(agents, /<!-- TRAIL:END -->/);
    assert.match(agents, /需要上次任务上下文且本轮无续接卡（宿主无输出 hook 或卡片被截断）才运行 `node \.trail\/trail\.mjs resume`（只读）/);
    // 未提交时，分支也能正确显示
    r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /doctor 通过/);
    assert.match(r.stdout, /Git 仓库 — main/);
    assert.match(r.stdout, /10 个目录包/);
    assert.match(r.stdout, /10 个薄命令/);
    assert.match(r.stdout, /3 个定义存在（trail-builder \/ trail-checker \/ trail-reviewer）/);
    // 没有记录时 resume 不报错；hook 不输出
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /暂无 Trail 记录/);
    assert.match(r.stdout, /## 项目知识/);
    assert.match(r.stdout, /\.trail\/INDEX\.md/);
    assert.equal(hook(repo, 'SessionStart'), '');
    assert.equal(hook(repo, 'UserPromptSubmit'), '');
    // 提交后重装应当零差异
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /复制 0 · 升级 0 · 覆盖 0/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '重装不应弄脏工作区');
    // --check 正常；改动受管文件后应报不一致
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout);
    append(repo, '.agents/skills/trail-think/SKILL.md', '\n<!-- local tweak -->\n');
    r = runInstall(repo, ['--check'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /不一致/);
  } finally {
    cleanup(repo);
  }
});
