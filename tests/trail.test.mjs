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

function journalPath(repo) {
  const dir = path.join(repo, '.trail', 'journal');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  assert.equal(files.length, 1, `expected one journal file, got ${files.join(',')}`);
  return path.join(dir, files[0]);
}

function latestEvidence(repo, id) {
  const text = read(repo, `.trail/tasks/${id}/evidence.md`);
  const line = text.split(/\r?\n/).filter((l) => l.startsWith('<!-- trail-evidence ')).pop();
  assert.ok(line, 'evidence.md 缺少机器行');
  return JSON.parse(line.slice('<!-- trail-evidence '.length, -' -->'.length));
}

function hook(repo, event) {
  const r = runNode([path.join(repo, '.trail', 'zcode-hook.mjs')], {
    cwd: repo,
    input: JSON.stringify({ hook_event_name: event, cwd: repo, session_id: 'test-session' }),
  });
  assert.equal(r.status, 0);
  return r.stdout;
}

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

test('voice-examples 作为用户文件安装：首次创建，改过仍保留', () => {
  const repo = makeRepo();
  try {
    let r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(exists(repo, '.trail/voice-examples.md'), true);
    assert.equal(
      read(repo, '.trail/voice-examples.md'),
      read(repo, '.trail/templates/voice-examples.md'),
      '首次安装的 voice-examples.md 应与模板一致',
    );
    assert.match(r.stdout, /\.trail\/voice-examples\.md：创建/);
    write(repo, '.trail/voice-examples.md', '# 我的例子\n\n只留我自己的写法。\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\.trail\/voice-examples\.md：保留/);
    assert.equal(read(repo, '.trail/voice-examples.md'), '# 我的例子\n\n只留我自己的写法。\n');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '重装不应覆盖改过的 voice-examples');
  } finally {
    cleanup(repo);
  }
});

test('doctor 按 10 个技能核对，缺少 trail-continue 或 trail-gotchas 技能/薄命令即失败/警告', () => {
  const repo = makeRepo({ install: true });
  try {
    fs.rmSync(path.join(repo, '.agents', 'skills', 'trail-gotchas'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, '.zcode', 'commands', 'trail-gotchas.md'));
    fs.rmSync(path.join(repo, '.agents', 'skills', 'trail-continue'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, '.zcode', 'commands', 'trail-continue.md'));
    const r = runTrail(repo, ['doctor'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /共享技能[^\n]*缺少：(?:trail-continue、trail-gotchas|trail-gotchas、trail-continue)/);
    assert.match(r.stdout, /ZCode 命令[^\n]*缺少 (?:trail-continue、trail-gotchas|trail-gotchas、trail-continue)/);
  } finally {
    cleanup(repo);
  }
});

test('doctor 不把未生成的本地 NOW.md 当记录缺失；首次写入会重新生成', () => {
  const repo = makeRepo({ install: true });
  try {
    fs.rmSync(path.join(repo, '.trail', 'NOW.md'));
    let r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /记录骨架[^\n]*NOW\.md 是本地生成记录，尚未生成/);
    assert.equal(exists(repo, '.trail/NOW.md'), false, 'doctor 只读，不生成 NOW.md');
    r = runTrail(repo, ['close', '--quick', '--title', '体检', '--why', '验证 NOW 首次写入', '--what', '本地生成记录', '--verify', 'doctor pass', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(exists(repo, '.trail/NOW.md'), true, '首次写入应重新生成本地 NOW.md');
  } finally {
    cleanup(repo);
  }
});

test('init 不再识别 package.json：五种脚本仍生成空 checks；已有 config 原样保留', () => {
  const repo = makeRepo();
  try {
    write(
      repo,
      'package.json',
      `${JSON.stringify(
        {
          name: 'trail-fixture',
          private: true,
          scripts: {
            'type-check': 'node --check src/app.js',
            typecheck: 'node --check src/app.js',
            lint: 'node --check src/app.js',
            test: 'node -e "console.log(\'tests ok\')"',
            build: 'node --check src/app.js',
          },
        },
        null,
        2,
      )}\n`,
    );
    git(repo, ['add', 'package.json']);
    git(repo, ['commit', '-m', 'chore: add all scripts']);
    let r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stderr);
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.deepEqual(cfg.checks, [], '含五种脚本的 package.json 也不应被识别');
    assert.match(r.stdout, /checks 为空数组/);
    assert.doesNotMatch(r.stdout, /自动识别/);

    // 已有 config 不被覆盖（包括用户手动配置的 checks）
    const custom = { ...cfg, checks: [{ name: 'custom', cmd: 'node --check src/app.js' }], defaultTier: 'deep' };
    write(repo, '.trail/config.json', `${JSON.stringify(custom, null, 2)}\n`);
    r = runInstall(repo, ['--force']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(read(repo, '.trail/config.json')), custom);
  } finally {
    cleanup(repo);
  }
});

test('改名：finish 未注册、checkpoint 只接受 finish 阶段；help/resume/hook 用新名', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    let r = runTrail(repo, ['finish', id], { allowFail: true });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /未知命令：finish/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '旧 finish 不应归档');

    r = runTrail(repo, ['checkpoint', id, '--stage', 'wrap'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--stage 只能是 think \/ build \/ check \/ finish/);
    r = runTrail(repo, ['checkpoint', id, '--stage', 'finish', '--next', '等 review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/state.md`), /stage: "finish"/);

    r = runTrail(repo, ['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /close \[id\]/);
    assert.match(r.stdout, /--stage think\|build\|check\|finish/);
    assert.match(r.stdout, /trail next 只读/);
    assert.match(r.stdout, /共享技能 10 个/);
    assert.doesNotMatch(r.stdout, /trail finish|trail-wrap|--stage[^\n]*wrap/);
    assert.doesNotMatch(r.stdout, /\n\s+finish \[id\]/);

    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /阶段：finish/);
    assert.doesNotMatch(r.stdout, /trail-wrap|trail finish/);
    const ctx = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.match(ctx, /建议：trail-check/);
    assert.doesNotMatch(ctx, /trail-wrap|trail finish/);
  } finally {
    cleanup(repo);
  }
});

test('ZCode 三个子代理定义：安装齐全、doctor 核对、缺失时警告', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    for (const name of ['trail-builder', 'trail-checker', 'trail-reviewer']) {
      const text = read(repo, `.zcode/agents/${name}.md`);
      assert.match(text, new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`));
      assert.match(text, /description:/);
    }
    const manifest = JSON.parse(read(repo, '.trail/.install-manifest.json'));
    for (const name of ['trail-builder', 'trail-checker', 'trail-reviewer']) {
      assert.ok(manifest.files[`.zcode/agents/${name}.md`], `manifest missing ${name}`);
    }
    let r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ZCode 子代理 — 3 个定义存在/);
    fs.unlinkSync(path.join(repo, '.zcode', 'agents', 'trail-checker.md'));
    r = runTrail(repo, ['doctor'], { allowFail: true });
    assert.match(r.stdout, /ZCode 子代理 — 缺少 trail-checker/);
  } finally {
    cleanup(repo);
  }
});

test('Standard 全流程：brief → approve → verify → check → close → resume / recall', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'add-tag-filter', '--title', '给随手记加按标签筛选']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    assert.match(id, /^\d{4}-\d{2}-\d{2}-add-tag-filter$/);
    assert.ok(exists(repo, `.trail/tasks/${id}/brief.md`));
    assert.ok(exists(repo, `.trail/tasks/${id}/progress.md`));
    assert.ok(exists(repo, `.trail/tasks/${id}/evidence.md`) === false);
    // think 阶段也允许 checkpoint（trail-think 的用法）
    r = runTrail(repo, ['checkpoint', id, '--stage', 'think', '--next', '写 brief 并请用户批准']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /阶段：think/);
    // brief 未填时不能批准
    r = runTrail(repo, ['approve', id, '--note', '可以，按这个做'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /trail:placeholder/);

    writeBrief(repo, id, { why: '用户想要按标签筛随手记，避免在列表里翻找' });
    writeDecisions(repo, id, '- D1（2026-12-24）：复用现有过滤逻辑，不新建模块。为什么：改动面最小。放弃：抽独立筛选模块。代价：后续复用需再抽离。');
    writePitfalls(repo, id, '- P1（2026-12-24）：空查询时若直接 includes 会匹配全部。根因：未先 trim 判空。修法：先 trim 再判空。避免：给空输入加一条测试。');
    r = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已记录用户批准/);
    const state1 = read(repo, `.trail/tasks/${id}/state.md`);
    assert.match(state1, /approved_at: "/);
    assert.match(state1, /approved_note: "可以，按这个做"/);
    assert.match(state1, /stage: "build"/);

    r = runTrail(repo, ['checkpoint', id, '--stage', 'build', '--next', '实现筛选并补测试']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /阶段：build · 下一步：实现筛选并补测试/);

    // 实现：改代码 + 新文件，并写一条会进 docs 的知识
    write(repo, 'src/app.js', 'const answer = 42;\n');
    write(repo, 'src/filter.js', 'export function filterByTag(notes, tag) { return notes.filter((n) => n.tags.includes(tag)); }\n');

    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /全部通过/);
    assert.match(r.stdout, /type-check/);
    assert.match(r.stdout, /test/);
    const evidenceRaw = read(repo, `.trail/tasks/${id}/evidence.md`);
    assert.match(evidenceRaw, /## Run 1/);
    assert.match(evidenceRaw, /<!-- trail-evidence \{/);
    assert.ok(exists(repo, `.trail/tasks/${id}/logs`));
    assert.equal(fs.readdirSync(path.join(repo, '.trail', 'tasks', id, 'logs')).length, 2);

    // 验证之后再写知识文档（docs 属于 knowledgePaths，不应让证据过期）
    write(repo, 'docs/note.md', '# 记录\n\n按标签筛选的动机-ALPHA：先做能验证的小闭环。\n');
    writeCheck(repo, id);
    writeJournalEntry(repo, id, { why: '复用现有过滤逻辑，减少改动面。', pitfall: '空查询要先 trim，已补测试。' });
    append(repo, `.trail/tasks/${id}/progress.md`, '\n- [x] 实现筛选 — evidence.md Run 1\nRuling: 复用现有 filter — 改动最小 — 抽模块可回滚\n');
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /执行台账/);
    assert.match(r.stdout, /实现筛选/);
    assert.match(r.stdout, /Ruling: 复用现有 filter/);
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(r.stdout, /检查：pass · AC 2\/2/);
    assert.match(r.stdout, /提交：\w{7} · feat: 给随手记加按标签筛选 \[/);

    assert.equal(exists(repo, `.trail/tasks/${id}`), false);
    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`), 'task should be archived');
    for (const f of ['brief.md', 'state.md', 'decisions.md', 'pitfalls.md', 'check.md', 'evidence.md', 'journal-entry.md', 'logs']) {
      assert.ok(fs.existsSync(path.join(archived, f)), `archived missing ${f}`);
    }
    const archivedState = fs.readFileSync(path.join(archived, 'state.md'), 'utf8');
    assert.match(archivedState, /status: "archived"/);
    assert.match(archivedState, /stage: "done"/);
    assert.match(archivedState, /finished_at: "/);
    assert.doesNotMatch(archivedState, /forced: true/);

    // 一个原子提交：代码 + 归档 + journal + docs 全在里面
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', 'close 后工作区应当干净');
    const subject = git(repo, ['log', '-1', '--format=%s']).stdout.trim();
    assert.match(subject, new RegExp(`^feat: 给随手记加按标签筛选 \\[${id}\\]$`));
    const filesInCommit = git(repo, ['show', '--name-only', '--format=', 'HEAD']).stdout;
    assert.match(filesInCommit, /src\/app\.js/);
    assert.match(filesInCommit, /src\/filter\.js/);
    assert.match(filesInCommit, /docs\/note\.md/);
    assert.match(filesInCommit, new RegExp(`\\.trail/archive/.+/${id}/check\\.md`));
    assert.match(filesInCommit, /\.trail\/journal\/\d{4}-\d{2}\.md/);

    // journal：只有一条任务条目；链接归档、包含 why/pitfall
    const jtext = fs.readFileSync(journalPath(repo), 'utf8');
    assert.match(jtext, new RegExp(`## .* · ${id} · 给随手记加按标签筛选`));
    assert.match(jtext, /档位：standard/);
    assert.match(jtext, /检查：pass（AC 2\/2）/);
    assert.match(jtext, /做了什么：把 src\/app\.js 的 answer 从 41 改成 42/);
    assert.match(jtext, /为什么：复用现有过滤逻辑/);
    assert.match(jtext, /坑：空查询要先 trim/);

    // resume：带回上次完成、决策、坑、真实提交
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /## 上次完成/);
    assert.match(r.stdout, new RegExp(id));
    assert.match(r.stdout, /D1（2026-12-24）：复用现有过滤逻辑/);
    assert.match(r.stdout, /P1（2026-12-24）：空查询时若直接 includes 会匹配全部/);
    assert.match(r.stdout, /提交：\w{7} · feat: 给随手记加按标签筛选/);
    assert.match(r.stdout, /归档时验证：pass/);

    // recall：命中归档里的坑，也会命中知识文档；支持 scope
    r = runTrail(repo, ['recall', '空查询']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /pitfalls\.md:\d+:/);
    assert.match(r.stdout, /找到 \d+ 条/);
    r = runTrail(repo, ['recall', 'ALPHA']);
    assert.match(r.stdout, /docs\/note\.md:\d+:/);
    r = runTrail(repo, ['recall', 'ALPHA', '--scope', 'trail']);
    assert.doesNotMatch(r.stdout, /docs\/note\.md/);
    r = runTrail(repo, ['recall', '不存在的词牌名XYZ']);
    assert.match(r.stdout, /未找到/);
  } finally {
    cleanup(repo);
  }
});

test('四道硬门：未批准 / 缺 AC / 证据过期 / 记录占位 都会被拒绝；--force 留痕', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'gate-demo', '--title', '硬门演示']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 只跑单项检查不构成收尾证据：最新证据必须覆盖 config.checks 的全部检查
    r = runTrail(repo, ['verify', '--name', 'test']);
    assert.equal(r.status, 0, r.stderr);
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /尚未记录用户批准/);
    assert.match(r.stderr, /没有覆盖全部配置的检查（缺少 type-check）/);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 1) 未批准
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /收尾被拒绝/);
    assert.match(r.stderr, /尚未记录用户批准/);
    assert.ok(findTaskDir(repo, id) && !findTaskDir(repo, id).includes(`${path.sep}archive${path.sep}`));

    // 有活跃任务时 Quick 必须拒绝，避免把任务改动混进 Quick 提交
    r = runTrail(repo, ['close', '--quick', '--title', 'x', '--why', 'y', '--what', 'z', '--verify', 'ok'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /有活跃任务/);
    assert.equal(exists(repo, '.trail/journal'), true);
    assert.equal(fs.readdirSync(path.join(repo, '.trail', 'journal')).length, 0);

    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);

    // 2) check 缺少 AC-2
    writeCheck(repo, id, { rows: [['AC-1', 'pass', 'answer = 42']] });
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /缺少 AC-2 的逐条结果/);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'tasks', id)), '被拒绝时不应归档');

    // 3) verify 后改代码 → 证据过期
    writeCheck(repo, id);
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /证据已过期/);
    // 重验后恢复；顺便验证「最近一次验证」是判定依据
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    // 新证据 Run 4：检查回执必须同步更新，后续只剩 decisions 占位这一项缺口。
    writeCheck(repo, id);
    // 3b) 改 .trail/config.json（检查命令）→ 配置纳入指纹，旧证据立即过期
    const cfgFile = path.join(repo, '.trail', 'config.json');
    const originalCfg = fs.readFileSync(cfgFile, 'utf8');
    const modifiedCfg = JSON.parse(originalCfg);
    modifiedCfg.checks[0].cmd = `${modifiedCfg.checks[0].cmd} && true`;
    fs.writeFileSync(cfgFile, `${JSON.stringify(modifiedCfg, null, 2)}\n`);
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1, 'changing .trail/config.json checks must expire evidence');
    assert.match(r.stderr, /证据已过期/);
    fs.writeFileSync(cfgFile, originalCfg);
    writeDecisions(repo, id, '<!-- trail:placeholder -->\n（待填写：没有就写「无」，有就写 D1…）\n');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /decisions\.md 仍未填写/);

    // 4) decisions 仍有占位 → 被拒；--force 不给 reason 仍被拒
    r = runTrail(repo, ['close', id, '--force'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--force 必须同时给 --reason/);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'tasks', id)));

    // --force --reason：收尾成功并留痕
    r = runTrail(repo, ['close', id, '--force', '--reason', '用户同意先收尾，决策随后补']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /--force：将越过 1 项硬门/);
    assert.match(r.stdout, /本次收尾带 --force/);
    const archived = findTaskDir(repo, id);
    assert.ok(archived.includes(`${path.sep}archive${path.sep}`));
    const state = fs.readFileSync(path.join(archived, 'state.md'), 'utf8');
    assert.match(state, /forced: true/);
    assert.match(state, /forced_reason: "用户同意先收尾，决策随后补"/);
    assert.match(state, /forced_gaps: \[/);
    const journal = fs.readFileSync(journalPath(repo), 'utf8');
    assert.match(journal, /forced：是 — 用户同意先收尾，决策随后补/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});

test('指纹覆盖 .trail 运行时与模板；任务记录与知识文档不使 codeFingerprint 过期', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'fingerprint-demo', '--title', '指纹边界']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    const fp = () => computeFingerprints(repo, cfg);
    const base = fp();

    // 验证后写任务记录与知识文档：codeFingerprint 不变，完整 fingerprint 应看到知识文档变化。
    append(repo, `.trail/tasks/${id}/progress.md`, '\n- [x] 指纹回归 — 已验证\n');
    write(repo, 'docs/knowledge-after-verify.md', '# 知识\n\n验证后补充的知识文档。\n');
    const baseline = fp();
    assert.equal(baseline.codeFingerprint, base.codeFingerprint);
    assert.notEqual(baseline.fingerprint, base.fingerprint, 'full fingerprint 应看到知识文档变化');

    // 运行时、模板、两个入口任一修改都必须改变两个指纹；恢复后回到原值。
    const probes = [
      ['.trail/lib/util.mjs', '\n// fingerprint probe\n'],
      ['.trail/templates/check.md', '\n<!-- fingerprint probe -->\n'],
      ['.trail/trail.mjs', '\n// fingerprint probe\n'],
      ['.trail/zcode-hook.mjs', '\n// fingerprint probe\n'],
    ];
    for (const [file, suffix] of probes) {
      const original = read(repo, file);
      append(repo, file, suffix);
      const changed = fp();
      assert.notEqual(changed.codeFingerprint, baseline.codeFingerprint, `${file} 改动应使 codeFingerprint 过期`);
      assert.notEqual(changed.fingerprint, baseline.fingerprint, `${file} 改动应使 fingerprint 过期`);
      const fr = runTrail(repo, ['close', id], { allowFail: true });
      assert.equal(fr.status, 1, `${file} 改动后 close 应被拒绝`);
      assert.match(fr.stderr, /证据已过期/, `${file} 改动后应提示证据过期`);
      write(repo, file, original);
      assert.equal(fp().codeFingerprint, baseline.codeFingerprint, `${file} 恢复后指纹应回到原值`);
    }

    // 运行时/模板新增与删除都改变指纹；.DS_Store 不参与摘要。
    write(repo, '.trail/templates/fp-probe.md', '# 临时运行时模板\n');
    assert.notEqual(fp().codeFingerprint, baseline.codeFingerprint, '新增运行时文件应改变指纹');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', 'fp-probe.md'));
    assert.equal(fp().codeFingerprint, baseline.codeFingerprint, '删除新增的运行时文件后指纹应恢复');
    const decisionsTemplate = read(repo, '.trail/templates/decisions.md');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', 'decisions.md'));
    assert.notEqual(fp().codeFingerprint, baseline.codeFingerprint, '删除既有运行时模板应改变指纹');
    write(repo, '.trail/templates/decisions.md', decisionsTemplate);
    write(repo, '.trail/templates/.DS_Store', 'noise');
    assert.equal(fp().codeFingerprint, baseline.codeFingerprint, '.DS_Store 不应影响指纹');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', '.DS_Store'));

    // close 必须拒绝验证后被改过的运行时文件；在运行时仍改动时重验，新证据可收尾（该路径会触发 Standard 评审）。
    append(repo, '.trail/lib/util.mjs', '\n// runtime edit after verify\n');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /证据已过期/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '被拒后任务不应归档');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeReview(repo, id);
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(read(repo, '.trail/lib/util.mjs'), /runtime edit after verify/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});

test('Quick 通道：journal + 单 commit、无任务卷宗；缺 --verify 被拒', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, [
      'close', '--quick',
      '--title', '按钮文案改为保存',
      '--why', '与设计稿一致，减少歧义',
      '--what', '改 src/app.js 的文案常量',
      '--verify', 'npm test — exit 0',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Quick 已收尾：按钮文案改为保存/);
    assert.match(r.stdout, /提交：\w{7} · chore: 按钮文案改为保存 \[q-\d{8}-\d{6}\]/);
    const subject = git(repo, ['log', '-1', '--format=%s']).stdout.trim();
    assert.match(subject, /^chore: 按钮文案改为保存 \[q-\d{8}-\d{6}\]$/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    const jtext = fs.readFileSync(journalPath(repo), 'utf8');
    assert.match(jtext, /· quick · 按钮文案改为保存/);
    assert.match(jtext, /做了什么：改 src\/app\.js 的文案常量/);
    assert.match(jtext, /为什么：与设计稿一致，减少歧义/);
    assert.match(jtext, /验证：npm test — exit 0/);
    assert.match(jtext, /坑：无/);
    assert.match(jtext, /编号：`q-\d{8}-\d{6}`/);
    assert.match(jtext, /提交：本次提交（消息含 \[q-/);
    // 没有任务卷宗
    assert.deepEqual(fs.readdirSync(path.join(repo, '.trail', 'tasks')), []);
    assert.equal(exists(repo, '.trail/archive') ? fs.readdirSync(path.join(repo, '.trail', 'archive')).length : 0, 0);
    // resume 能带回最近 Quick
    r = runTrail(repo, ['resume']);
    assert.match(r.stdout, /最近记录/);
    assert.match(r.stdout, /quick · 按钮文案改为保存/);
    assert.match(r.stdout, /做了什么：改 src\/app\.js 的文案常量/);
    // 缺 --verify 被拒，且不写 journal、不提交
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['close', '--quick', '--title', 'x', '--why', 'y', '--what', 'z'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Quick 需要 --verify/);
    assert.equal((fs.readFileSync(journalPath(repo), 'utf8').match(/· quick ·/g) || []).length, 1);
  } finally {
    cleanup(repo);
  }
});

test('Deep 档：design.md + plan.md 缺一不可；归档保留全部产物', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-demo', '--title', '深改演示', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    for (const f of ['design.md', 'plan.md', 'brief.md', 'progress.md', 'check.md', 'decisions.md', 'pitfalls.md', 'journal-entry.md', 'state.md']) {
      assert.ok(exists(repo, `.trail/tasks/${id}/${f}`), `deep task missing ${f}`);
    }
    writeBrief(repo, id, { acs: ['answer 改为 42', '测试通过'] });
    r = runTrail(repo, ['approve', id, '--note', '设计可以'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /design\.md/);
    assert.match(r.stderr, /plan\.md/);

    write(
      repo,
      `.trail/tasks/${id}/design.md`,
      '# 设计：深改演示\n\n## 目标与约束\n\n只改 answer 常量，不引入新依赖，保持模块导出不变。\n\n## 方案与备选\n\n直接改常量；不采用重构配置层。\n\n## 验证与回滚\n\nnode --check 与 npm test；回滚即还原 src/app.js。\n',
    );
    write(
      repo,
      `.trail/tasks/${id}/plan.md`,
      '# 计划：深改演示\n\n## 全局约束\n\n不改公共接口。\n\n## 里程碑\n\n### M1 · 改常量\n\n- 交付：src/app.js answer = 42\n- 验证：`npm test`（期望 exit 0）\n- 回滚：还原 src/app.js\n\n### M2 · 复验\n\n- 交付：全部检查通过\n- 验证：`npm run type-check`（期望 exit 0）\n',
    );
    r = runTrail(repo, ['approve', id, '--note', '设计可以']);
    assert.equal(r.status, 0, r.stderr);

    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    writeReview(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'refactor', '--message', 'refactor: 深改演示（自定义消息）']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const archived = findTaskDir(repo, id);
    assert.ok(archived.includes(`${path.sep}archive${path.sep}`));
    assert.ok(fs.existsSync(path.join(archived, 'design.md')));
    assert.ok(fs.existsSync(path.join(archived, 'plan.md')));
    assert.ok(fs.existsSync(path.join(archived, 'progress.md')));
    assert.ok(fs.existsSync(path.join(archived, 'review.md')));
    assert.match(git(repo, ['log', '-1', '--format=%s']).stdout.trim(), new RegExp(`^refactor: 深改演示（自定义消息） \\[${id}\\]$`));
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});

test('ZCode 钩子与 resume：有活跃时 SessionStart 带入决策/坑/证据状态；归档后只给短空闲卡；UserPromptSubmit 只在有活跃任务时输出面包屑', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    assert.equal(hook(repo, 'SessionStart'), '');
    assert.equal(hook(repo, 'UserPromptSubmit'), '');

    const id = prepareApprovedStandard(repo);
    writeDecisions(repo, id, '- D1（2026-12-24）：筛选在客户端做，接口保持不动。为什么：数据量小且无后端改动。放弃：服务端过滤。代价：数据大时需迁移。');
    writePitfalls(repo, id, '无。');
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 手动 resume
    r = runTrail(repo, ['resume']);
    assert.match(r.stdout, /## 当前任务/);
    assert.match(r.stdout, /档位：standard · 阶段：build/);
    assert.match(r.stdout, /为什么：验证 Trail 标准流程/);
    assert.match(r.stdout, /下一步：trail-build/);
    assert.match(r.stdout, /人读备注（state\.next）：实现并验证/);
    assert.match(r.stdout, /批准：/);
    assert.match(r.stdout, /最近验证：证据有效（与当前代码一致）/);
    assert.match(r.stdout, /D1（2026-12-24）：筛选在客户端做/);
    // resume --hook 独立调用也默认 ≤2000 字（与 ZCode 钩子同口径）
    r = runTrail(repo, ['resume', '--hook']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim().length <= 2000, `resume --hook too long: ${r.stdout.trim().length}`);
    assert.match(r.stdout, /## 项目知识/);

    // SessionStart 钩子：合法 JSON、包含续接信息、有长度上限
    const startRaw = hook(repo, 'SessionStart');
    assert.ok(startRaw.length > 0);
    let payload;
    assert.doesNotThrow(() => {
      payload = JSON.parse(startRaw);
    });
    assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
    const ctx = payload.hookSpecificOutput.additionalContext;
    assert.match(ctx, /Trail 续接卡/);
    assert.match(ctx, /## 项目知识/);
    assert.match(ctx, new RegExp(id));
    assert.match(ctx, /D1（2026-12-24）：筛选在客户端做/);
    assert.match(ctx, /证据有效（与当前代码一致）/);
    assert.ok(ctx.length <= 2000, `hook context too long: ${ctx.length}`);

    // UserPromptSubmit：短面包屑
    const promptRaw = hook(repo, 'UserPromptSubmit');
    const pp = JSON.parse(promptRaw);
    assert.equal(pp.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(pp.hookSpecificOutput.additionalContext, /^\[trail\] 活跃任务/);
    assert.match(pp.hookSpecificOutput.additionalContext, new RegExp(id));
    assert.match(pp.hookSpecificOutput.additionalContext, /建议：trail-build（无需人）：已批准且阶段为 build/);
    assert.match(pp.hookSpecificOutput.additionalContext, /人读备注（state\.next）：实现并验证/);
    assert.doesNotMatch(pp.hookSpecificOutput.additionalContext, /先运行|trail\.mjs next/);
    assert.ok(pp.hookSpecificOutput.additionalContext.length < 400);

    // 改代码 → 证据过期，续接卡里能看出来
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['resume']);
    assert.match(r.stdout, /证据已过期/);
    const staleCtx = JSON.parse(hook(repo, 'SessionStart')).hookSpecificOutput.additionalContext;
    assert.match(staleCtx, /证据已过期/);

    // 重验 → 写检查/交接 → 收尾
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 收尾后：B3 短空闲卡只给无活跃任务、上次归档任务与提交、完整 resume 入口；
    // 不带决策、坑、journal、仓库或项目知识。完整 resume 仍保留全部交接信息。
    const afterCtx = JSON.parse(hook(repo, 'SessionStart')).hookSpecificOutput.additionalContext;
    assert.match(afterCtx, /## 上次完成/);
    assert.match(afterCtx, new RegExp(id));
    assert.match(afterCtx, /下一步：idle · 无需人/);
    assert.match(afterCtx, /提交：\w{7} · feat: /);
    assert.match(afterCtx, /运行 `node \.trail\/trail\.mjs resume`/);
    assert.doesNotMatch(afterCtx, /D1（2026-12-24）|## 关键决策|## 已知坑|## 最近 journal|## 仓库|## 项目知识|归档时验证/);
    assert.ok(afterCtx.length < 2000);
    r = runTrail(repo, ['resume', '--hook']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## 上次完成/);
    assert.doesNotMatch(r.stdout, /D1（2026-12-24）|## 关键决策|## 项目知识/);
    r = runTrail(repo, ['resume']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## 上次完成/);
    assert.match(r.stdout, /D1（2026-12-24）：筛选在客户端做/);
    assert.match(r.stdout, /归档时验证：pass/);
    assert.match(r.stdout, /## 最近 journal/);
    assert.equal(hook(repo, 'UserPromptSubmit'), '');
  } finally {
    cleanup(repo);
  }
});

test('B2/B3 面包屑带动作、截断原因与人读备注；无活跃时钩子静默或短空闲卡，完整 resume 不缩短', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    assert.equal(hook(repo, 'SessionStart'), '', '无历史时 SessionStart 应静默');
    assert.equal(hook(repo, 'UserPromptSubmit'), '');
    const id = prepareApprovedStandard(repo);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 正常面包屑：带刚算出的 action、原因、是否需要人与人读备注，不再要求先运行 next。
    let crumb = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.match(crumb, /^\[trail\] 活跃任务 /);
    assert.match(crumb, new RegExp(id));
    assert.match(crumb, /建议：trail-build（无需人）：已批准且阶段为 build（standard）/);
    assert.ok(crumb.includes('人读备注（state.next）：实现并验证'));
    assert.doesNotMatch(crumb, /先运行|node \.trail\/trail\.mjs next/);
    assert.ok(crumb.length < 420, `面包屑过长：${crumb.length}`);

    // 长阻塞原因会被截断并带省略号，面包屑仍有长度上限。
    const longBlocker = `等待外部确认-${'很长的阻塞说明'.repeat(30)}`;
    let c = runTrail(repo, ['checkpoint', id, '--blockers', longBlocker]);
    assert.equal(c.status, 0, c.stderr);
    crumb = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.match(crumb, /建议：blocked（需要人）：/);
    assert.ok(crumb.includes('…'), '被截断的原因应带省略号');
    assert.ok(crumb.length < 420, `截断后面包屑仍应短：${crumb.length}`);
    assert.ok(crumb.includes('人读备注（state.next）：实现并验证'));
    c = runTrail(repo, ['checkpoint', id, '--blockers', '', '--next', '']);
    assert.equal(c.status, 0, c.stderr);
    crumb = JSON.parse(hook(repo, 'UserPromptSubmit')).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(crumb, /人读备注/, 'state.next 为空时不带人读备注');
    assert.match(crumb, /建议：trail-build（无需人）/);

    // 只有 Quick journal、没有归档任务的历史：SessionStart 短空闲卡指向完整 resume，不带 journal 正文。
    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    r = runTrail(repo2, ['close', '--quick', '--title', '快手修复LONG-TITLE', '--why', '小修', '--what', '改了一行', '--verify', '命令通过', '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const quickHook = JSON.parse(hook(repo2, 'SessionStart')).hookSpecificOutput.additionalContext;
    assert.match(quickHook, /下一步：idle · 无需人/);
    assert.match(quickHook, /无归档任务（最近可能只有 Quick 记录）/);
    assert.match(quickHook, /运行 `node \.trail\/trail\.mjs resume`/);
    assert.doesNotMatch(quickHook, /快手修复LONG-TITLE|做了什么：|## 最近记录|## 最近 journal|## 仓库|## 项目知识/);
    const fullQuick = runTrail(repo2, ['resume']);
    assert.equal(fullQuick.status, 0, fullQuick.stderr);
    assert.match(fullQuick.stdout, /## 最近记录/);
    assert.match(fullQuick.stdout, /快手修复LONG-TITLE/);
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});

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

test('Deep 评审门：必须有 review.md；未关闭 Major 阻断；pass-with-notes 可收尾', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'deep-review', '--title', '深评审演示', '--tier', 'deep']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);

    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /需要独立评审/);
    assert.match(r.stderr, /Deep 档必做独立评审/);

    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：必须/);
    assert.match(r.stdout, /已生成评审包/);
    assert.ok(exists(repo, `.trail/tasks/${id}/review-pack.md`), '必须评审且未生成 review.md 时，review 应自动出包');
    assert.ok(exists(repo, `.trail/tasks/${id}/review.md`), '自动出包应生成 review.md 骨架');
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(exists(repo, `.trail/tasks/${id}/review-pack.md`));
    assert.ok(exists(repo, `.trail/tasks/${id}/review.md`));
    const pack = read(repo, `.trail/tasks/${id}/review-pack.md`);
    assert.match(pack, /Reviewer 指令/);
    assert.match(pack, /src\/app\.js/);
    assert.match(pack, /AC-1/);
    assert.match(pack, new RegExp(`\\.trail/tasks/${id}/brief\\.md`));
    const briefText = read(repo, `.trail/tasks/${id}/brief.md`);
    const why = briefText.match(/## 为什么做\s*\n+([^\n]+)/)?.[1]?.trim();
    assert.ok(why, 'fixture brief 应有「为什么做」正文');
    assert.ok(!pack.includes(why), 'review-pack 不应再内嵌 brief 正文');
    assert.doesNotMatch(pack, /^## 为什么做/m);
    r = runTrail(repo, ['review', id]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /未关闭 Blocker\/Major：无/);

    // 初始 review.md 的结论是 pending，不能收尾
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /结论不是 pass\/pass-with-notes/);

    // 未关闭 Major 阻断
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- [未关闭] Major: src/app.js:1 — 缺边界测试' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未关闭 Blocker\/Major/);

    // changes-required 阻断
    writeReview(repo, id, { verdict: 'changes-required', findings: '- 无。' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /结论不是 pass\/pass-with-notes/);

    // 全角括号的未关闭 Major 也要阻断；无法解析的未关闭项按阻塞处理
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- 【未关闭】Major: src/app.js:1 — 全角标记也要阻断' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未关闭 Blocker\/Major/);
    writeReview(repo, id, { verdict: 'pass-with-notes', findings: '- [未关闭] 等级没写' });
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /无法解析的未关闭发现/);

    // review.md 含占位标记也不能收尾
    write(repo, `.trail/tasks/${id}/review.md`, '# 独立评审\n<!-- trail:placeholder -->\n- 结论: pass\n');
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /需要独立评审/);

    // 只有未关闭 Minor 的 pass-with-notes 可以通过
    writeReview(repo, id, {
      verdict: 'pass-with-notes',
      findings: '- [未关闭] Minor: src/app.js:1 — 不是 Major 级，只是空态文案；Deferred minors 已记录',
    });
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.ok(fs.existsSync(path.join(findTaskDir(repo, id), 'review.md')));
  } finally {
    cleanup(repo);
  }
});

test('Standard 评审触发：文件数阈值、riskPatterns、config.review.mode=off', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'std-threshold', '--title', '阈值评审']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    let r = runTrail(repo, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：不需要/);
    assert.ok(!exists(repo, `.trail/tasks/${id}/review-pack.md`), '不需要评审时 review 不应自动出包');
    assert.ok(!exists(repo, `.trail/tasks/${id}/review.md`), '不需要评审时 review 不应生成骨架');
    for (let i = 1; i <= 9; i += 1) write(repo, `src/unit/f${i}.js`, `export const v${i} = ${i};\n`);
    // 任务中途提交：评审触发必须仍能看见已提交的改动（start_head..工作区）
    git(repo, ['add', 'src/unit']);
    git(repo, ['commit', '-m', 'wip: nine unit files']);
    r = runTrail(repo, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：必须/);
    assert.match(r.stdout, /改动 9 个文件 > 阈值 8/);
    // 还没有通过证据与绑定的检查：首次出包只报原因，不写目标或骨架。
    assert.match(r.stdout, /暂不能出包/);
    assert.match(r.stdout, /没有验证证据|trail:placeholder/);
    assert.equal(exists(repo, `.trail/tasks/${id}/review-pack.md`), false, '前置条件不满足时不写 review-pack.md');
    assert.equal(exists(repo, `.trail/tasks/${id}/review.md`), false, '前置条件不满足时不写 review.md 骨架');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /改动 9 个文件 > 阈值 8/);

    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    cfg.review = { ...(cfg.review || {}), mode: 'off' };
    write(repo, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    r = runTrail(repo, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：不需要/);
    assert.match(r.stdout, /config\.review\.mode=off/);

    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    runTrail(repo2, ['new', 'std-risk', '--title', '风险评审']);
    const id2 = activeTaskId(repo2);
    writeBrief(repo2, id2);
    runTrail(repo2, ['approve', id2, '--note', '可以，按这个做']);
    write(repo2, 'src/auth/login.js', 'export const login = () => true;\n');
    r = runTrail(repo2, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：必须/);
    assert.match(r.stdout, /命中风险路径：src\/auth\/login\.js/);
    assert.match(r.stdout, /暂不能出包/);
    assert.equal(exists(repo2, `.trail/tasks/${id2}/review-pack.md`), false, '未验证未检查时不写 review-pack.md');
    assert.equal(exists(repo2, `.trail/tasks/${id2}/review.md`), false, '未验证未检查时不写 review.md 骨架');
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});

test('AC 证据格为空被拒；Standard fix 无 RED 只给警告', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    write(repo, 'dirty.txt', 'wip\n');
    runTrail(repo, ['new', 'evidence-demo', '--title', '证据检查', '--allow-dirty']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id, {
      rows: [
        ['AC-1', 'pass', ''],
        ['AC-2', 'pass', 'type-check + test exit 0（evidence.md Run 1）'],
      ],
    });
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'feat'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /AC-1 缺少有效证据/);

    writeCheck(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'fix']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /收尾提醒/);
    assert.match(r.stdout, /没有 RED 证据/);
    assert.match(r.stdout, /任务开始时工作区已有未提交改动/);
    assert.match(r.stdout, /dirty\.txt/);
  } finally {
    cleanup(repo);
  }
});

test('verify --red：unexpected-pass 退出 1；记录 logSha256/tail；Deep fix 无 RED 拒绝、有 RED 通过', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'deep-fix', '--title', '深修演示', '--tier', 'deep']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    runTrail(repo, ['approve', id, '--note', '设计可以']);
    write(repo, 'src/app.js', 'const answer = 42;\n');

    let r = runTrail(repo, ['verify', '--red', '--cmd', 'node -e "process.exit(0)"'], { allowFail: true });
    assert.equal(r.status, 1);
    let ev = read(repo, `.trail/tasks/${id}/evidence.md`);
    assert.match(ev, /"mode":"red"/);
    assert.match(ev, /"result":"unexpected-pass"/);
    assert.match(ev, /"logSha256":"[0-9a-f]{64}"/);
    assert.match(ev, /"tail":/);

    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    writeReview(repo, id);

    r = runTrail(repo, ['close', id, '--type', 'fix'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /RED 证据/);

    r = runTrail(repo, ['verify', '--red', '--cmd', 'node -e "process.exit(1)"']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/evidence.md`), /"result":"red"/);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    // 新证据 Run 4：检查回执与评审目标都要更新；旧评审不能沿用。
    writeCheck(repo, id);
    r = runTrail(repo, ['review', '--prepare', '--task', id]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeReview(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'fix']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
  } finally {
    cleanup(repo);
  }
});

test('verify 失败快停：默认不跑后续检查并记 skipped；--all 跑全；--red 语义保持', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    cfg.checks = [
      { name: 'alpha-fail', cmd: 'node check-fail.js' },
      { name: 'beta-marker', cmd: 'node check-marker.js' },
    ];
    write(repo, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    write(repo, 'check-fail.js', 'process.exit(1);\n');
    write(repo, 'check-marker.js', "import fs from 'node:fs'; fs.writeFileSync('beta-ran.txt', 'yes');\n");

    let r = runTrail(repo, ['verify'], { allowFail: true });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /失败 alpha-fail/);
    assert.match(r.stdout, /失败快停：未运行 beta-marker/);
    assert.equal(exists(repo, 'beta-ran.txt'), false, '默认失败快停不应执行后续检查');
    let ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'fail');
    assert.deepEqual(ev.skippedChecks, ['beta-marker']);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail']);

    r = runTrail(repo, ['verify', '--all'], { allowFail: true });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /通过 beta-marker/);
    assert.equal(exists(repo, 'beta-ran.txt'), true, '--all 应执行后续检查');
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'fail');
    assert.equal(ev.skippedChecks, undefined);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail', 'beta-marker']);

    write(repo, 'check-fail.js', 'process.exit(0);\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'pass');
    assert.equal(ev.skippedChecks, undefined);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail', 'beta-marker']);

    // --red 默认同样快停；全过时仍跑全并给 unexpected-pass。
    write(repo, 'check-fail.js', 'process.exit(1);\n');
    r = runTrail(repo, ['verify', '--red']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'red');
    assert.deepEqual(ev.skippedChecks, ['beta-marker']);

    write(repo, 'check-fail.js', 'process.exit(0);\n');
    r = runTrail(repo, ['verify', '--red'], { allowFail: true });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /unexpected-pass/);
    ev = latestEvidence(repo, id);
    assert.equal(ev.result, 'unexpected-pass');
    assert.equal(ev.skippedChecks, undefined);
    assert.deepEqual(ev.checks.map((c) => c.name), ['alpha-fail', 'beta-marker']);
  } finally {
    cleanup(repo);
  }
});

test('脏工作区保护：默认拒绝、--worktree 独立工作树、--allow-dirty 留痕', () => {
  const repo = makeRepo();
  const dirtyRepo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    write(repo, 'dirty.txt', 'wip\n');
    let r = runTrail(repo, ['new', 'dirty-deny', '--title', '脏树守卫'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未提交改动/);
    assert.match(r.stderr, /--worktree/);
    assert.match(r.stderr, /--allow-dirty/);

    // 非法档位要在建 worktree 之前被拒，不留下孤儿 worktree/分支
    r = runTrail(repo, ['new', 'bad-tier', '--title', '坏档位', '--tier', 'foo', '--worktree'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'worktrees', 'bad-tier')), false);
    assert.equal(git(repo, ['branch', '--list', 'trail/bad-tier']).stdout.trim(), '');

    // HEAD 未提交 .trail 时也要在建 worktree 前拒绝
    const repoNoCommit = makeRepo();
    try {
      installRepo(repoNoCommit, { extra: ['--dsh', '--zcode'], commit: false });
      r = runTrail(repoNoCommit, ['new', 'wt-uncommitted', '--title', '未提交安装', '--worktree'], { allowFail: true });
      assert.equal(r.status, 1);
      assert.equal(fs.existsSync(path.join(repoNoCommit, '.trail', 'worktrees', 'wt-uncommitted')), false);
      assert.equal(git(repoNoCommit, ['branch', '--list', 'trail/wt-uncommitted']).stdout.trim(), '');
    } finally {
      cleanup(repoNoCommit);
    }

    r = runTrail(repo, ['new', 'wt-demo', '--title', '工作树演示', '--worktree']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /worktree：/);
    assert.match(r.stdout, /trail\/wt-demo/);
    const wt = path.join(repo, '.trail', 'worktrees', 'wt-demo');
    assert.ok(fs.existsSync(wt));
    const wtId = activeTaskId(wt);
    assert.ok(wtId.endsWith('-wt-demo'));
    const mainTaskDirs = fs
      .readdirSync(path.join(repo, '.trail', 'tasks'), { withFileTypes: true })
      .filter((e) => e.isDirectory());
    assert.equal(mainTaskDirs.length, 0, 'worktree 任务不应建在主工作区');
    const rr = runTrail(wt, ['resume']);
    assert.equal(rr.status, 0, rr.stderr);
    assert.match(rr.stdout, new RegExp(wtId));
    assert.match(git(repo, ['worktree', 'list']).stdout, /trail\/wt-demo/);
    assert.match(git(wt, ['branch', '--show-current']).stdout.trim(), /^trail\/wt-demo$/);
    const status = git(repo, ['status', '--short']).stdout;
    assert.match(status, /\?\? dirty\.txt/);
    assert.doesNotMatch(status, /worktrees/);

    // 多工作区并行：其他 worktree 有活跃任务不阻止主根新建（主根本地无活跃任务）；--allow-dirty 记录 dirty_at_start。
    r = runTrail(repo, ['new', 'dirty-ok', '--title', '允许脏树', '--allow-dirty']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const mainDid = activeTaskId(repo);
    assert.ok(mainDid.endsWith('-dirty-ok'));
    assert.match(read(repo, `.trail/tasks/${mainDid}/state.md`), /dirty_at_start: "dirty\.txt"/);
    installRepo(dirtyRepo, { extra: ['--dsh', '--zcode'] });
    write(dirtyRepo, 'dirty.txt', 'wip\n');
    r = runTrail(dirtyRepo, ['new', 'dirty-ok', '--title', '允许脏树', '--allow-dirty']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const did = activeTaskId(dirtyRepo);
    assert.ok(did.endsWith('-dirty-ok'));
    assert.match(read(dirtyRepo, `.trail/tasks/${did}/state.md`), /dirty_at_start: "dirty\.txt"/);
  } finally {
    cleanup(repo);
    cleanup(dirtyRepo);
  }
});

const BIN = path.join(KIT, 'bin', 'trail.mjs');

test('全局 trail 命令：版本/help、init --dsh、子目录转发、幂等、拒绝 --init 入口别名', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    const pkg = JSON.parse(read(KIT, 'package.json'));
    assert.equal(pkg.bin.trail, 'bin/trail.mjs');
    assert.notEqual(pkg.private, true);
    assert.equal(pkg.publishConfig.registry, 'https://registry.npmjs.org/');
    assert.equal(pkg.publishConfig.access, 'public');
    for (const p of ['.trail/templates/', '.agents/skills/', '.zcode/commands/', 'bin/', 'install.mjs']) {
      assert.ok(pkg.files.includes(p), `package.json files missing ${p}`);
    }
    let r = runNode([BIN, '--version'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/);
    r = runNode([BIN, '--help'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /trail init/);
    assert.match(r.stdout, /restore-trellis/);
    assert.match(r.stdout, /trail new/);
    assert.match(r.stdout, /trail next/);

    // 从子目录跑 init：缺省目标应是当前 git 仓库根
    r = runNode([BIN, 'init', '--dsh'], { cwd: path.join(repo, 'src') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(exists(repo, '.trail/trail.mjs'));
    assert.ok(exists(repo, '.trail/templates/progress.md'));
    for (const s of ['trail-think', 'trail-review', 'trail-debug']) assert.ok(exists(repo, `.agents/skills/${s}/SKILL.md`));
    assert.match(read(repo, 'AGENTS.md'), /<!-- TRAIL:START -->/);
    const zc = exists(repo, '.zcode/config.json') ? read(repo, '.zcode/config.json') : '';
    assert.doesNotMatch(zc, /zcode-hook\.mjs/, '--dsh 不应写 ZCode hooks');

    r = runNode([BIN, 'resume'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /续接卡/);
    r = runNode([BIN, 'next'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /下一步：idle/);
    r = runNode([BIN, 'status'], { cwd: path.join(repo, 'src') });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Trail \d+\.\d+\.\d+/);
    assert.match(r.stdout, /活跃任务/);

    // 幂等：再 init 一次不复制/覆盖
    r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /复制 0 · 升级 0 · 覆盖 0/);

    // 已删除的入口别名 `trail --init` 被拒绝，不写任何文件。
    r = runNode([BIN, '--init', 'dsh', '--target', repo2], { cwd: repo2, allowFail: true });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /不再支持 trail --init/);
    assert.equal(exists(repo2, '.trail'), false, 'trail --init 不应写任何文件');
    r = runNode([BIN, '--init', '--dsh', '--target', repo2], { cwd: repo2, allowFail: true });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(exists(repo2, '.trail'), false, 'trail --init --dsh 不应写任何文件');
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});

test('Trellis 检测与询问：非 TTY 零改动、dry-run 不写、--keep-trellis 共存', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: KIT, allowFail: true });
    assert.equal(r.status, 2);
    assert.match(r.stdout, /非交互环境/);
    assert.match(r.stdout, /--import-trellis/);
    assert.match(r.stdout, /--no-import-trellis/);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'));
    assert.equal(exists(repo, '.trail/templates/brief.md'), false);
    assert.equal(exists(repo, 'bak'), false);
    assert.match(read(repo, 'AGENTS.md'), /TRELLIS:START/);

    r = runNode([BIN, 'init', '--dsh', '--target', repo, '--dry-run'], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /dry-run/);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'));
    assert.equal(exists(repo, '.trail/templates/brief.md'), false);
    assert.equal(exists(repo, 'bak'), false);

    r = runNode([BIN, 'init', '--dsh', '--target', repo, '--keep-trellis'], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'));
    assert.ok(exists(repo, '.trail/templates/brief.md'));
    assert.equal(exists(repo, 'bak'), false);
    const agents = read(repo, 'AGENTS.md');
    assert.match(agents, /TRELLIS:START/);
    assert.match(agents, /TRAIL:START/);
    assert.match(read(repo, '.zcode/config.json'), /session-start\.py/);

    // 只有 Trellis 指令块、没有 .trellis 目录：--import-trellis 不应失败
    const onlyBlock = makeRepo();
    try {
      write(onlyBlock, 'AGENTS.md', '<!-- TRELLIS:START -->\n# Trellis only block\n<!-- TRELLIS:END -->\n\nKeep block-only.\n');
      git(onlyBlock, ['add', 'AGENTS.md']);
      git(onlyBlock, ['commit', '-m', 'chore: trellis block only']);
      r = runNode([BIN, 'init', '--dsh', '--import-trellis', '--target', onlyBlock], { cwd: KIT });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /没有 \.trellis 文档|跳过导入/);
      assert.equal(exists(onlyBlock, '.trail/imported/trellis'), false);
      assert.equal(exists(onlyBlock, '.trellis'), false);
    } finally {
      cleanup(onlyBlock);
    }
  } finally {
    cleanup(repo);
  }
});

test('Trellis 迁移备份与导入转换：--dsh --import-trellis', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--dsh', '--import-trellis', '--target', repo], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /检测到 Trellis 资产/);
    assert.match(r.stdout, /Trellis 迁移摘要/);

    for (const p of [
      '.trellis',
      '.zcode/skills/trellis-check',
      '.zcode/agents/trellis-check.md',
      '.zcode/commands/trellis',
      '.zcode/hooks/session-start.py',
    ]) {
      assert.equal(exists(repo, p), false, `should be moved: ${p}`);
    }
    assert.ok(exists(repo, '.zcode/hooks/keep.py'), 'non-trellis hook file kept');
    const zc = JSON.parse(read(repo, '.zcode/config.json'));
    assert.match(JSON.stringify(zc), /echo keep-me/);
    assert.doesNotMatch(JSON.stringify(zc), /trellis|session-start\.py|zcode-hook\.mjs/i);
    const agents = read(repo, 'AGENTS.md');
    assert.doesNotMatch(agents, /TRELLIS:START/);
    assert.match(agents, /Keep outside text\./);
    assert.match(agents, /TRAIL:START/);
    const claude = read(repo, 'CLAUDE.md');
    assert.doesNotMatch(claude, /TRELLIS:START/);
    assert.match(claude, /Claude outside\./);

    const baks = fs.readdirSync(path.join(repo, 'bak')).filter((n) => /^trellis-/.test(n));
    assert.equal(baks.length, 1);
    const backupRel = `bak/${baks[0]}`;
    for (const p of [
      `${backupRel}/.trellis/spec/backend/java-conventions.md`,
      `${backupRel}/.zcode/hooks/session-start.py`,
      `${backupRel}/AGENTS.md`,
      `${backupRel}/CLAUDE.md`,
      `${backupRel}/.zcode/config.json`,
      `${backupRel}/MANIFEST.json`,
      `${backupRel}/RESTORE.md`,
    ]) {
      assert.ok(exists(repo, p), `backup missing ${p}`);
    }
    assert.match(read(repo, `${backupRel}/AGENTS.md`), /TRELLIS:START/);
    assert.match(read(repo, `${backupRel}/CLAUDE.md`), /TRELLIS:START/);
    assert.match(read(repo, `${backupRel}/.zcode/config.json`), /session-start\.py/);
    const manifest = JSON.parse(read(repo, `${backupRel}/MANIFEST.json`));
    assert.equal(manifest.status, 'complete');
    assert.match(read(repo, '.zcode/hooks/keep.py'), /keep/);
    const ignoreRes = git(repo, ['check-ignore', '-q', `${backupRel}/`], { allowFail: true });
    assert.equal(ignoreRes.status, 0, 'backup dir must be git-ignored');
    assert.doesNotMatch(git(repo, ['status', '--short']).stdout, new RegExp(`^\\?\\? ${backupRel}`, 'm'));

    const imported = '.trail/imported/trellis';
    for (const p of [
      `${imported}/IMPORT.md`,
      `${imported}/TASKS.md`,
      `${imported}/spec/backend/java-conventions.md`,
      `${imported}/workspace/maintainer/journal-1.md`,
      `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/prd.md`,
      `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/CONTEXT.md`,
      `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/task.json`,
      `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/check.jsonl`,
      `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/implement.jsonl`,
    ]) {
      assert.ok(exists(repo, p), `imported missing ${p}`);
    }
    assert.equal(exists(repo, `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/models`), false);
    assert.equal(exists(repo, `${imported}/_raw/tasks/archive/2026-12/12-07-qa-ask-log/models`), false);
    const tasksMd = read(repo, `${imported}/TASKS.md`);
    assert.match(tasksMd, /问答日志落库/);
    assert.match(tasksMd, /completed/);
    assert.match(tasksMd, /abc1234/);
    const contextMd = read(repo, `${imported}/tasks/archive/2026-12/12-07-qa-ask-log/CONTEXT.md`);
    assert.match(contextMd, /检查工程规范/);
    assert.match(contextMd, /核对 AC/);
    assert.match(read(repo, `${imported}/IMPORT.md`), /识别说明/);

    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.ok(cfg.knowledgePaths.includes(imported));
    assert.match(read(repo, '.trail/INDEX.md'), /\.trail\/imported\/trellis/);

    r = runNode([BIN, 'recall', '问答日志'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\.trail\\imported\\trellis\\TASKS\.md|\.trail\/imported\/trellis\/TASKS\.md/);
    assert.match(r.stdout, /prd\.md/);
    r = runNode([BIN, 'recall', '检查工程规范'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTEXT\.md/);
    r = runNode([BIN, 'recall', 'skip-too-big'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /未找到/);
    r = runNode([BIN, 'status'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /活跃任务/);
    assert.doesNotMatch(r.stdout, /qa-ask-log/);
    r = runNode([BIN, 'resume'], { cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /暂无 Trail 记录/);
  } finally {
    cleanup(repo);
  }
});

test('restore-trellis：冲突拒绝不覆盖，恢复资产/指令块/hooks 且保留 Trail', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--dsh', '--import-trellis', '--target', repo], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const baks = fs.readdirSync(path.join(repo, 'bak')).filter((n) => /^trellis-/.test(n));
    const bakRel = `bak/${baks[0]}`;

    // 原路径被占用 → 拒绝、不改任何文件
    fs.mkdirSync(path.join(repo, '.trellis'), { recursive: true });
    write(repo, '.trellis/conflict.txt', 'keep me\n');
    r = runNode([BIN, 'restore-trellis'], { cwd: repo, allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /恢复被拒绝/);
    assert.ok(exists(repo, '.trellis/conflict.txt'));
    assert.equal(exists(repo, '.zcode/skills/trellis-check'), false, '冲突时不应部分恢复');
    assert.ok(exists(repo, `${bakRel}/.zcode/hooks/session-start.py`));

    fs.rmSync(path.join(repo, '.trellis'), { recursive: true, force: true });
    r = runNode([BIN, 'restore-trellis'], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const p of [
      '.trellis/spec/backend/java-conventions.md',
      '.zcode/skills/trellis-check/SKILL.md',
      '.zcode/agents/trellis-check.md',
      '.zcode/commands/trellis/continue.md',
      '.zcode/hooks/session-start.py',
    ]) {
      assert.ok(exists(repo, p), `restore missing ${p}`);
    }
    const agents = read(repo, 'AGENTS.md');
    assert.match(agents, /TRELLIS:START/);
    assert.match(agents, /TRAIL:START/);
    assert.equal((agents.match(/TRELLIS:START/g) || []).length, 2, 'two AGENTS trellis blocks restored');
    const claude = read(repo, 'CLAUDE.md');
    assert.match(claude, /TRELLIS:START/);
    assert.match(claude, /Claude outside\./);
    const zc = JSON.parse(read(repo, '.zcode/config.json'));
    const zcText = JSON.stringify(zc);
    assert.match(zcText, /session-start\.py/);
    assert.match(zcText, /echo keep-me/);
    assert.doesNotMatch(zcText, /zcode-hook\.mjs/);
    assert.ok(exists(repo, '.trail/trail.mjs'));
    assert.ok(exists(repo, `${bakRel}/MANIFEST.json`));
    // 幂等重试：已恢复时再调用不应报错（备份源已空、目标已在 → alreadyRestored）
    r = runNode([BIN, 'restore-trellis'], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已恢复 Trellis：0 项资产/);
  } finally {
    cleanup(repo);
  }
});

test('迁移中途失败仍增量写 MANIFEST/RESTORE，并可用 restore 恢复已移动资产', () => {
  const repo = makeTrellisRepo();
  try {
    const detection = detectTrellis(repo);
    // 构造必然失败：blocker 是文件，无法作为 blocker/AGENTS.md 的父目录（发生在资产移动之后）
    write(repo, 'blocker', 'not a directory\n');
    detection.agentsBlocks.push({ file: 'blocker/AGENTS.md', block: '<!-- TRELLIS:START -->\nX\n<!-- TRELLIS:END -->' });
    let err = null;
    try {
      migrateTrellis(repo, detection, {});
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'migrate should fail on invalid agents block path');
    assert.ok(err.backupDir, 'error carries backupDir');
    const baks = fs.readdirSync(path.join(repo, 'bak')).filter((n) => /^trellis-/.test(n));
    assert.equal(baks.length, 1);
    const backupDir = path.join(repo, 'bak', baks[0]);
    const mf = JSON.parse(fs.readFileSync(path.join(backupDir, 'MANIFEST.json'), 'utf8'));
    assert.equal(mf.status, 'failed');
    assert.ok(mf.error);
    assert.ok(mf.moved.some((m) => m.from === '.trellis'));
    assert.ok(fs.existsSync(path.join(backupDir, 'RESTORE.md')));
    assert.equal(exists(repo, '.trellis'), false, 'asset moved before failure');

    const res = restoreTrellis(repo, 'bak/' + baks[0]);
    assert.ok(res.moved >= 1);
    assert.ok(exists(repo, '.trellis/spec/backend/java-conventions.md'), 'restore recovers moved assets');
    assert.ok(exists(repo, '.zcode/skills/trellis-check/SKILL.md'));
  } finally {
    cleanup(repo);
  }
});

test('init --zcode --no-import-trellis：写 ZCode hooks、不导入、清理 Trellis hooks', () => {
  const repo = makeTrellisRepo();
  try {
    let r = runNode([BIN, 'init', '--zcode', '--no-import-trellis', '--bak-dir', 'custom-bak', '--target', repo], { cwd: KIT });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /导入：否/);
    assert.equal(exists(repo, '.trellis'), false);
    assert.equal(exists(repo, '.trail/imported/trellis'), false);
    const customBaks = fs.readdirSync(path.join(repo, 'custom-bak')).filter((n) => /^trellis-/.test(n));
    assert.equal(customBaks.length, 1);
    assert.equal(git(repo, ['check-ignore', '-q', `custom-bak/${customBaks[0]}/`], { allowFail: true }).status, 0);
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.equal(cfg.knowledgePaths.includes('.trail/imported/trellis'), false);
    const zc = JSON.parse(read(repo, '.zcode/config.json'));
    const zcText = JSON.stringify(zc);
    assert.match(zcText, /zcode-hook\.mjs/);
    assert.match(zcText, /echo keep-me/);
    assert.doesNotMatch(zcText, /session-start\.py/);
    const agents = read(repo, 'AGENTS.md');
    assert.doesNotMatch(agents, /TRELLIS:START/);
    assert.match(agents, /TRAIL:START/);
  } finally {
    cleanup(repo);
  }
});

test('提交开关：--no-commit 归档不提交；config.commit=false 默认不提交；--commit 覆盖且与 --no-commit 互斥', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    const headBefore = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    // 互斥参数在归档前拒绝任务，保持活跃且不产生提交。
    r = runTrail(repo, ['close', id, '--commit', '--no-commit'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--commit 与 --no-commit 不能同时使用/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '参数错误不应归档');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);

    // --no-commit：照常校验、归档、写 journal，但不产生新 commit；工作区保留改动可手动提交。
    r = runTrail(repo, ['close', id, '--no-commit']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(r.stdout, /未提交/);
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, '--no-commit 不应改变 HEAD');
    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`), '任务应已归档');
    assert.equal(exists(repo, `.trail/tasks/${id}`), false);
    assert.match(fs.readFileSync(journalPath(repo), 'utf8'), new RegExp(id));
    let status = git(repo, ['status', '--porcelain']).stdout;
    assert.match(status, /src\/app\.js/);
    assert.match(status, /\.trail\/archive\//);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', `chore: manual commit ${id}`]);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }

  // config.commit=false 关闭默认提交；--commit 显式覆盖配置；Quick 同样走该开关。
  const repo2 = makeRepo();
  try {
    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    const head0 = git(repo2, ['rev-parse', 'HEAD']).stdout.trim();
    const cfg = JSON.parse(read(repo2, '.trail/config.json'));
    cfg.commit = false;
    write(repo2, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    write(repo2, 'src/app.js', 'const answer = 43;\n');
    let r = runTrail(repo2, [
      'close', '--quick', '--title', '关闭默认提交', '--why', '验证配置提交开关', '--what', '改 src/app.js 的 answer', '--verify', 'node --check src/app.js',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /未提交/);
    assert.equal(git(repo2, ['rev-parse', 'HEAD']).stdout.trim(), head0, 'config.commit=false 不应自动提交');
    assert.match(git(repo2, ['status', '--porcelain']).stdout, /src\/app\.js/);

    write(repo2, 'src/app.js', 'const answer = 44;\n');
    r = runTrail(repo2, [
      'close', '--quick', '--commit', '--title', '覆盖配置提交', '--why', '验证 --commit 覆盖', '--what', '改 src/app.js 的 answer 到 44', '--verify', 'node --check src/app.js',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /提交：/);
    assert.notEqual(git(repo2, ['rev-parse', 'HEAD']).stdout.trim(), head0, '--commit 应覆盖 config.commit=false');
    assert.equal(git(repo2, ['status', '--porcelain']).stdout.trim(), '');
    const subject = git(repo2, ['log', '-1', '--format=%s']).stdout.trim();
    assert.match(subject, /^chore: 覆盖配置提交 \[q-\d{8}-\d{6}(?:-\d+)?\]$/);
  } finally {
    cleanup(repo2);
  }
});

test('git commit 失败：记录已归档/journal 已写、HEAD 未变，移除 hook 后手动提交成功', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    const headBefore = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const hookFile = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.writeFileSync(hookFile, '#!/bin/sh\necho "blocked by trail test hook" >&2\nexit 1\n', 'utf8');
    try {
      fs.chmodSync(hookFile, 0o755);
    } catch {
      /* Windows 上由 Git 自带 sh 执行 hook，chmod 不是必需 */
    }

    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /git commit 失败（记录已写入，但尚未提交）/);
    assert.match(r.stderr, /blocked by trail test hook/);
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, '提交失败不应改变 HEAD');

    const hintMatch = r.stderr.match(/可修正后手动执行 ([^\r\n]+)/);
    assert.ok(hintMatch, `错误应给出手动提交命令：${r.stderr}`);
    const hint = hintMatch[1].trim();
    assert.match(
      hint,
      /^git add -A && git rm -r --cached --ignore-unmatch -q -- \.trail\/\.runtime \.trail\/NOW\.md && git commit -F \.trail\/\.tmp\/trail-commit-msg-\d+-\d+\.txt$/,
    );
    const messageFile = hint.replace(/^.* -F /, '');
    const messageAbs = path.join(repo, ...messageFile.split('/'));
    assert.equal(fs.existsSync(messageAbs), true, '提示里的消息文件应存在');
    assert.match(fs.readFileSync(messageAbs, 'utf8'), new RegExp(`\\[${id}\\]`));

    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`), '任务在 commit 前已归档');
    assert.equal(exists(repo, `.trail/tasks/${id}`), false);
    assert.match(fs.readFileSync(path.join(archived, 'state.md'), 'utf8'), /status: "archived"/);
    assert.match(fs.readFileSync(journalPath(repo), 'utf8'), new RegExp(id));
    assert.match(git(repo, ['status', '--porcelain']).stdout, /src\/app\.js/);

    fs.unlinkSync(hookFile);
    // 直接执行错误提示给出的命令，验证它真实可用；-F 消息文件避免在 shell 双引号里展开消息内容。
    const exec = spawnSync(hint, { cwd: repo, shell: true, encoding: 'utf8', windowsHide: true });
    assert.equal(exec.status, 0, `${hint}\n${exec.stdout}\n${exec.stderr}`);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(git(repo, ['log', '-1', '--format=%s']).stdout.trim(), `chore: 演示任务 [${id}]`);
  } finally {
    cleanup(repo);
  }
});

test('EXDEV 回退：movePath 逐文件复制保留空目录；中途失败清理目标且源完整', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-move-'));
  try {
    const src = path.join(root, 'src');
    fs.mkdirSync(path.join(src, 'nested', 'empty'), { recursive: true });
    fs.writeFileSync(path.join(src, 'a.txt'), 'A', 'utf8');
    fs.writeFileSync(path.join(src, 'nested', 'b.txt'), 'B', 'utf8');
    const dest = path.join(root, 'dest');
    const exdev = () => {
      const err = new Error('simulated EXDEV');
      err.code = 'EXDEV';
      throw err;
    };
    let copies = 0;
    movePath(src, dest, {
      renameSync: exdev,
      copyFileSync: (s, d, flags) => {
        copies += 1;
        fs.copyFileSync(s, d, flags);
      },
    });
    assert.equal(copies, 2, '两个普通文件都应逐文件复制');
    assert.equal(fs.existsSync(src), false, '复制完成后源应移除');
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'A');
    assert.equal(fs.readFileSync(path.join(dest, 'nested', 'b.txt'), 'utf8'), 'B');
    assert.equal(fs.statSync(path.join(dest, 'nested', 'empty')).isDirectory(), true, '空目录应保留');

    // 中途复制失败：目标与已复制的半成品应清理，源完整保留。
    const src2 = path.join(root, 'src2');
    fs.mkdirSync(path.join(src2, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(src2, 'a.txt'), 'A2', 'utf8');
    fs.writeFileSync(path.join(src2, 'nested', 'b.txt'), 'B2', 'utf8');
    const dest2 = path.join(root, 'dest2');
    let calls = 0;
    assert.throws(
      () =>
        movePath(src2, dest2, {
          renameSync: exdev,
          copyFileSync: (s, d, flags) => {
            calls += 1;
            if (calls === 2) {
              const err = new Error('simulated EIO');
              err.code = 'EIO';
              throw err;
            }
            fs.copyFileSync(s, d, flags);
          },
        }),
      /simulated EIO/,
    );
    assert.equal(calls, 2);
    assert.equal(fs.existsSync(dest2), false, '失败后应清理整个目标');
    assert.equal(fs.readFileSync(path.join(src2, 'a.txt'), 'utf8'), 'A2');
    assert.equal(fs.readFileSync(path.join(src2, 'nested', 'b.txt'), 'utf8'), 'B2');

    // 顶层普通文件也可走回退；目标已存在时拒绝且不删除已有目标。
    const src3 = path.join(root, 'single.txt');
    const dest3 = path.join(root, 'single-moved.txt');
    fs.writeFileSync(src3, 'S', 'utf8');
    movePath(src3, dest3, { renameSync: exdev });
    assert.equal(fs.readFileSync(dest3, 'utf8'), 'S');
    assert.equal(fs.existsSync(src3), false);
    const occupied = path.join(root, 'occupied');
    fs.mkdirSync(occupied);
    fs.writeFileSync(path.join(occupied, 'keep.txt'), 'KEEP', 'utf8');
    assert.throws(() => movePath(src2, occupied, { renameSync: exdev }), /目标已存在/);
    assert.equal(fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8'), 'KEEP', '已有目标不应被清理');
    assert.ok(fs.existsSync(path.join(src2, 'a.txt')), '被拒后源应保持完整');

    // 源删除失败：EXDEV 副本已完整落盘并先登记 MANIFEST；迁移失败后 restore 遇到仍在的源会冲突拒绝。
    const repo = makeTrellisRepo();
    try {
      const detection = detectTrellis(repo);
      const simExdev = () => {
        const err = new Error('simulated EXDEV');
        err.code = 'EXDEV';
        throw err;
      };
      let migErr = null;
      try {
        migrateTrellis(repo, detection, {
          moveOptions: {
            renameSync: simExdev,
            removeSync: () => {
              const err = new Error('simulated remove failure');
              err.code = 'EACCES';
              throw err;
            },
          },
        });
      } catch (err) {
        migErr = err;
      }
      assert.ok(migErr && /simulated remove failure/.test(migErr.message), '应抛出源删除失败');
      assert.ok(migErr.backupDir, '错误应携带备份目录');
      const mf = JSON.parse(fs.readFileSync(path.join(migErr.backupDir, 'MANIFEST.json'), 'utf8'));
      assert.equal(mf.status, 'failed');
      assert.ok(mf.moved.some((m) => m.from === '.trellis'), '副本落盘后、删源前应先登记 MANIFEST');
      assert.ok(fs.existsSync(path.join(migErr.backupDir, '.trellis', 'spec', 'backend', 'java-conventions.md')), '备份副本应完整');
      let restoreErr = null;
      try {
        restoreTrellis(repo, migErr.backupDir);
      } catch (err) {
        restoreErr = err;
      }
      assert.ok(restoreErr && /恢复被拒绝/.test(restoreErr.message), '源仍在时 restore 应冲突拒绝');
      assert.ok(fs.existsSync(path.join(repo, '.trellis', 'spec', 'backend', 'java-conventions.md')), '源文件不应被覆盖或删除');
    } finally {
      cleanup(repo);
    }

    // 迁移模块的运行时路径不再调用 fs.cpSync。
    const migrateSrc = fs.readFileSync(path.join(KIT, '.trail', 'lib', 'trellis-migrate.mjs'), 'utf8');
    assert.doesNotMatch(migrateSrc, /fs\.cpSync\s*\(/, '迁移模块不应再调用 fs.cpSync');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Trellis 导入询问解析：空串/肯定答案导入，n/no/否/0 不导入', () => {
  for (const answer of ['', '   ', 'y', 'Y', 'yes', 'YES', '是', 'maybe']) {
    assert.equal(parseImportAnswer(answer), true, `${JSON.stringify(answer)} 应默认导入`);
  }
  for (const answer of ['n', 'N', 'no', 'NO', '否', '0', ' no ']) {
    assert.equal(parseImportAnswer(answer), false, `${JSON.stringify(answer)} 不应导入`);
  }
});

test('recall 默认上限 30：.trail 命中超过 10 条时仍返回 knowledgePaths 文档', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const needle = 'RECALL-DEFAULT-NEEDLE';
    for (let i = 0; i < 4; i += 1) {
      const lines = Array.from({ length: 3 }, (_, j) => `row ${j + 5} ${needle}`).join('\n');
      write(repo, `.trail/archive/2026-12/old-${i}/check.md`, `${lines}\n`);
    }
    write(repo, 'docs/note.md', `# Doc\n\nknowledge ${needle}\n`);
    let r = runTrail(repo, ['recall', needle]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /找到 13 条/);
    assert.match(r.stdout, /docs\/note\.md:\d+:/, '默认上限 30 应覆盖到 knowledgePaths 文档');
    r = runTrail(repo, ['recall', needle, '--limit', '5']);
    assert.match(r.stdout, /找到 5 条/);
    assert.doesNotMatch(r.stdout, /docs\/note\.md/);
  } finally {
    cleanup(repo);
  }
});

test('recall 标注 superseded_by 替代链与异常，达到 limit 时提示可能还有更多', () => {
  const repo = makeRepo();
  let outsideDir = null;
  const symlinks = [];
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });

    write(repo, 'docs/old.md', '---\nstatus: superseded\nsuperseded_by: docs/mid.md\n---\n\n# Old rule\nOLD-LINEAGE-NEEDLE\n');
    write(repo, 'docs/mid.md', '---\nsuperseded_by: docs/current.md\n---\nMID-LINEAGE-NEEDLE\n');
    write(repo, 'docs/current.md', '# Current\nCURRENT-LINEAGE-NEEDLE\n');
    let r = runTrail(repo, ['recall', 'OLD-LINEAGE-NEEDLE']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /docs\/old\.md:\d+: OLD-LINEAGE-NEEDLE/);
    assert.match(r.stdout, /已取代：docs\/old\.md → docs\/mid\.md → docs\/current\.md/);

    write(repo, 'docs/flagged.md', '---\nstatus: superseded\n---\n\nFLAGGED-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'FLAGGED-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/flagged\.md（标记为 superseded 但缺 superseded_by）/);

    write(repo, 'docs/missing-ref.md', '---\nsuperseded_by: docs/nope.md\n---\n\nMISSING-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'MISSING-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/missing-ref\.md → docs\/nope\.md（目标缺失）/);

    write(repo, 'docs/outside.md', '---\nsuperseded_by: ../outside.md\n---\n\nOUTSIDE-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'OUTSIDE-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/outside\.md → \.\.\/outside\.md（目标在仓库外）/);

    fs.mkdirSync(path.join(repo, 'docs', 'a-dir'), { recursive: true });
    write(repo, 'docs/to-dir.md', '---\nsuperseded_by: docs/a-dir\n---\n\nDIR-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'DIR-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/to-dir\.md → docs\/a-dir（目标不是文件）/);

    write(repo, 'docs/cycle-a.md', '---\nsuperseded_by: docs/cycle-b.md\n---\n\nCYCLE-LINEAGE-NEEDLE\n');
    write(repo, 'docs/cycle-b.md', '---\nsuperseded_by: docs/cycle-a.md\n---\n\nCYCLE-B-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'CYCLE-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/cycle-a\.md → docs\/cycle-b\.md → docs\/cycle-a\.md（循环）/);

    for (let i = 1; i <= 7; i += 1) {
      const next = i < 7 ? `---\nsuperseded_by: docs/l${i + 1}.md\n---\n` : '---\n';
      write(repo, `docs/l${i}.md`, `${next}\nLONG-CHAIN-NEEDLE-${i}\n`);
    }
    r = runTrail(repo, ['recall', 'LONG-CHAIN-NEEDLE-1']);
    assert.match(r.stdout, /已取代关系异常：docs\/l1\.md → docs\/l2\.md → docs\/l3\.md → docs\/l4\.md → docs\/l5\.md → docs\/l6\.md（超过 5 跳）/);

    for (let i = 1; i <= 6; i += 1) {
      const next = i < 6 ? `---\nsuperseded_by: docs/h${i + 1}.md\n---\n` : '---\n';
      write(repo, `docs/h${i}.md`, `${next}\nFIVE-HOP-${i}-NEEDLE\n`);
    }
    r = runTrail(repo, ['recall', 'FIVE-HOP-1-NEEDLE']);
    assert.match(r.stdout, /已取代：docs\/h1\.md → docs\/h2\.md → docs\/h3\.md → docs\/h4\.md → docs\/h5\.md → docs\/h6\.md/);
    assert.doesNotMatch(r.stdout, /已取代关系异常/);

    write(repo, 'docs/root-ref.md', '---\nsuperseded_by: .\n---\n\nROOT-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'ROOT-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/root-ref\.md → \.（目标不是文件）/);

    write(repo, 'docs/array-ref.md', '---\nsuperseded_by: ["docs/current.md"]\n---\n\nARRAY-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'ARRAY-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/array-ref\.md（superseded_by 不是字符串）/);
    write(repo, 'docs/object-ref.md', '---\nsuperseded_by: {"toString": null}\n---\n\nOBJECT-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'OBJECT-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/object-ref\.md（superseded_by 不是字符串）/);
    write(repo, 'docs/number-ref.md', '---\nsuperseded_by: 123\n---\n\nNUMBER-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'NUMBER-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/number-ref\.md（superseded_by 不是字符串）/);
    write(repo, 'docs/null-status-ref.md', '---\nstatus: superseded\nsuperseded_by:\n---\n\nNULL-STATUS-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'NULL-STATUS-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/null-status-ref\.md（标记为 superseded 但缺 superseded_by）/);
    write(repo, 'docs/null-ref.md', '---\nsuperseded_by: null\n---\n\nNULL-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'NULL-REF-NEEDLE']);
    assert.doesNotMatch(r.stdout, /已取代/);
    const deepArray = `${'['.repeat(6000)}"docs/current.md"${']'.repeat(6000)}`;
    write(repo, 'docs/deep-ref.md', `---\nsuperseded_by: ${deepArray}\n---\n\nDEEP-REF-NEEDLE\n`);
    r = runTrail(repo, ['recall', 'DEEP-REF-NEEDLE']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已取代关系异常：docs\/deep-ref\.md/);

    write(repo, 'docs/multi-old.md', '---\nsuperseded_by: docs/current.md\n---\nMULTI-LINEAGE-NEEDLE one\nMULTI-LINEAGE-NEEDLE two\n');
    r = runTrail(repo, ['recall', 'MULTI-LINEAGE-NEEDLE']);
    assert.equal((r.stdout.match(/^已取代：/gm) || []).length, 1);
    assert.equal((r.stdout.match(/^docs\/multi-old\.md:/gm) || []).length, 2);

    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-recall-outside-'));
    const outsideFile = path.join(outsideDir, 'outside.md');
    fs.writeFileSync(outsideFile, 'OUTSIDE-SYMLINK-CONTENT\n');
    const fileAlias = path.join(repo, 'docs', 'alias-current.md');
    fs.symlinkSync(outsideFile, fileAlias, 'file');
    symlinks.push(fileAlias);
    write(repo, 'docs/escape-to-outside-current.md', '---\nsuperseded_by: docs/alias-current.md\n---\n\nLINK-ESCAPE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'LINK-ESCAPE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/escape-to-outside-current\.md → docs\/alias-current\.md（目标在仓库外）/);
    const dirAlias = path.join(repo, 'docs', 'alias-dir');
    fs.symlinkSync(outsideDir, dirAlias, process.platform === 'win32' ? 'junction' : 'dir');
    symlinks.push(dirAlias);
    write(repo, 'docs/escape-to-outside-dir.md', '---\nsuperseded_by: docs/alias-dir\n---\n\nDIR-ESCAPE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'DIR-ESCAPE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/escape-to-outside-dir\.md → docs\/alias-dir（目标在仓库外）/);

    write(repo, 'docs/body-mention.md', '# Body\nsuperseded_by: docs/current.md\n\nBODY-MENTION-NEEDLE\n');
    r = runTrail(repo, ['recall', 'BODY-MENTION-NEEDLE']);
    assert.doesNotMatch(r.stdout, /已取代/);

    const needle = 'LIMIT-RECALL-NEEDLE';
    write(repo, 'docs/many.md', Array.from({ length: 6 }, (_, i) => `line ${i} ${needle}`).join('\n'));
    r = runTrail(repo, ['recall', needle, '--limit', '2']);
    assert.match(r.stdout, /找到 2 条/);
    assert.match(r.stdout, /达到 --limit 上限，可能还有更多/);
    r = runTrail(repo, ['recall', needle]);
    assert.match(r.stdout, /找到 3 条/);
    assert.doesNotMatch(r.stdout, /达到 --limit 上限/);
    r = runTrail(repo, ['recall', '--help']);
    assert.match(r.stdout, /status: superseded/);
    assert.match(r.stdout, /最多 5 跳/);
    assert.match(r.stdout, /已取代关系异常/);
    assert.match(r.stdout, /可能还有更多/);
    r = runTrail(repo, ['--help']);
    assert.match(r.stdout, /status: superseded \/ superseded_by/);
    assert.match(r.stdout, /最多 5 跳/);
  } finally {
    for (const link of symlinks) {
      try {
        fs.unlinkSync(link);
      } catch {
        try {
          fs.rmdirSync(link);
        } catch {
          /* cleanup(repo) 兜底 */
        }
      }
    }
    if (outsideDir) fs.rmSync(outsideDir, { recursive: true, force: true });
    cleanup(repo);
  }
});
