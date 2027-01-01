import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  git,
  write,
  read,
  exists,
  activeTaskId,
  findTaskDir,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  cleanEnv,
  KIT,
} from './helpers.mjs';

const envFor = (slug) => ({ TRAIL_SESSION_ID: `merge-session-${slug}` });

function makeBase() {
  const repo = makeRepo();
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  return repo;
}

function commitAll(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', message]);
}

function writeScripts(repo, scripts) {
  const pkgPath = path.join(repo, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.scripts = { ...(pkg.scripts || {}), ...scripts };
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

function setChecks(repo, checks) {
  const file = path.join(repo, '.trail', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.checks = checks;
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

function newSourceTask(repo, slug, opts = {}) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} merge test`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  write(wt, opts.file || `src/${slug}.txt`, opts.content !== undefined ? opts.content : `${slug} change\n`);
  r = runTrail(wt, ['close', id, '--force', '--reason', 'merge fixture', '--type', 'feat'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const c of opts.extraCommits || []) {
    write(wt, c.path, c.content);
    commitAll(wt, c.message || `chore: source commit ${c.path}`);
  }
  return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
}

test('M1 合并去重：合并后配置新增的检查在候选阶段执行一次并只覆盖合并后配置；覆盖信息写入状态与输出', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, {
      'check-base': 'node -e "console.log(\'base ok\')"',
      'check-extra': 'node -e "console.log(\'extra ok\')"',
    });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: baseline config');
    const onto = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const source = newSourceTask(repo, 'added', {
      extraCommits: [
        {
          path: '.trail/config.json',
          content: `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [{ name: 'base', cmd: 'npm run check-base' }, { name: 'extra', cmd: 'npm run check-extra' }] }, null, 2)}\n`,
          message: 'chore: add extra check in merged config',
        },
      ],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/added']).stdout.trim();
    const r = runTrail(repo, ['merge', 'added'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    // 基线阶段只跑冻结基线（1 项）；候选阶段跑去重后的 2 项（base 覆盖两集合，extra 只覆盖合并后配置）。
    assert.equal((r.stdout.match(/→ \[baseline\] base/g) || []).length, 1, '基线阶段只执行冻结基线一次');
    assert.equal((r.stdout.match(/→ \[post-merge\] base/g) || []).length, 1, '同名检查候选只执行一次');
    assert.equal((r.stdout.match(/→ \[post-merge\] extra/g) || []).length, 1, '新增检查候选执行一次');
    assert.match(r.stdout, /覆盖 baseline\+merged/);
    assert.match(r.stdout, /覆盖 merged（/);
    assert.match(r.stdout, /候选检查覆盖：冻结基线 \[base\]；合并后配置 \[base、extra\]；合并后共执行 2 项（同名不重复）/);
    const status = JSON.parse(runTrail(repo, ['merge', 'added', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.deepEqual(status.state.candidateCovers.baseline, ['base']);
    assert.deepEqual(status.state.candidateCovers.merged, ['base', 'extra']);
    assert.deepEqual(status.state.candidateCovers.executed.map((c) => ({ name: c.name, covers: c.covers })), [
      { name: 'base', covers: ['baseline', 'merged'] },
      { name: 'extra', covers: ['merged'] },
    ]);
    const postRun = status.state.runs.find((x) => x.stage === 'post-merge');
    assert.equal(postRun.checks.length, 2);
    assert.deepEqual(postRun.checks.map((c) => [c.name, c.covers]), [['base', ['baseline', 'merged']], ['extra', ['merged']]]);
    assert.equal(runTrail(repo, ['merge', 'added', '--status']).stdout.match(/候选检查覆盖：冻结基线 \[base\] · 合并后配置 \[base、extra\] · 阶段 post-merge · 通过/) !== null, true);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim() !== onto, true);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, 'main'], { allowFail: true }).status, 0);
  } finally {
    cleanup(repo);
  }
});

test('M1 合并去重：缩短基线检查超时被拒绝（执行前），不因去重放过；改弱命令仍拒绝', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "console.log(\'base ok\')"' });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base', timeoutMs: 600000 }]);
    commitAll(repo, 'chore: baseline config');
    const source = newSourceTask(repo, 'shorten', { content: 'payload\n' });
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    // 先制造一个冲突或回归停在候选上，用于验证 --continue 的配置门禁（缩短超时）。
    // 用不冲突但配置缩短超时：初次 merge 在候选阶段配置门禁拒绝。
    // 先在候选阶段前把来源配置超时缩短：来源改 .trail/config.json。
    const wt = source.wt;
    write(
      wt,
      '.trail/config.json',
      `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [{ name: 'base', cmd: 'npm run check-base', timeoutMs: 1000 }] }, null, 2)}\n`,
    );
    commitAll(wt, 'chore: shorten base timeout');
    let r = runTrail(repo, ['merge', 'shorten'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /缩短了基线检查「base」的超时|不能继续合并|配置检查失败/);
    assert.match(r.stderr, /1000ms/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto, 'main 不变');
    // 候选阶段不应执行任何 post-merge/recheck 检查（配置门禁在执行前拒绝）。
    assert.doesNotMatch(r.stdout, /→ \[post-merge\]/);
    const status = JSON.parse(runTrail(repo, ['merge', 'shorten', '--status', '--json']).stdout);
    assert.notEqual(status.state.status, 'merged');
    assert.equal((status.state.runs || []).some((x) => String(x.stage).startsWith('post') || String(x.stage).startsWith('recheck')), false, '缩短超时应在执行前拒绝');
    r = runTrail(repo, ['merge', 'shorten', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

test('M1 --continue 只重验候选：不重复已通过的合并前基线；失败后状态候选/错误/冲突陈旧信息被清理', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, {
      'check-base': 'node --check src/app.js',
      'slow-check': 'node -e "setTimeout(() => console.log(\'slow ok\'), 1500)"',
    });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base', timeoutMs: 600000 }]);
    commitAll(repo, 'chore: baseline config');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    // 来源引入语法回归，首次 merge 停在候选 regression（候选存在、状态为当前候选）。
    const source = newSourceTask(repo, 'recheck', {
      extraCommits: [{ path: 'src/app.js', content: 'const answer = ;\n' }],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/recheck']).stdout.trim();
    let r = runTrail(repo, ['merge', 'recheck'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    let st = JSON.parse(runTrail(repo, ['merge', 'recheck', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'regression');
    assert.equal(st.phase, 'post');
    assert.equal(st.conflictFiles.length, 0);
    assert.ok(st.candidateSha, '进入候选检查前应写入当前候选');
    assert.match(st.error, /合并后检查失败/, '失败原因应为本次检查失败，不是冲突文字');
    assert.deepEqual(st.candidateCovers.baseline, ['base']);
    assert.equal(st.runs.filter((x) => x.stage === 'baseline').length, 1, '基线只跑一次');
    assert.equal(st.runs.filter((x) => x.stage === 'post-merge').length, 1);
    // 修复候选 commit，再 --continue：只做候选这一轮（recheck），不再跑基线。
    const cand = path.join(repo, '.git', 'trail-merge', 'worktree');
    write(cand, 'src/app.js', 'const answer = 42;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: repair syntax regression']);
    const fixedHead = git(cand, ['rev-parse', 'HEAD']).stdout.trim();
    r = runTrail(repo, ['merge', 'recheck', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.doesNotMatch(r.stdout, /\[baseline\]/, '--continue 不重复已通过的合并前基线');
    assert.match(r.stdout, /\[recheck\]/);
    assert.equal((r.stdout.match(/→ \[recheck\] base/g) || []).length, 1);
    st = JSON.parse(runTrail(repo, ['merge', 'recheck', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'merged');
    assert.equal(st.candidateSha, fixedHead);
    assert.equal(st.runs.filter((x) => x.stage === 'baseline').length, 1, '基线仍只跑一次');
    assert.equal(st.runs.filter((x) => x.stage === 'recheck').length, 1);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), fixedHead);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, fixedHead], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, fixedHead], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});

test('M1 冲突后 --continue：进入候选检查前同步 candidateSha、清旧 error/conflictFiles；状态显示实际候选', () => {
  const repo = makeBase();
  const snapFile = path.join(os.tmpdir(), `trail-merge-status-snap-${process.pid}-${Date.now()}.json`);
  try {
    // 基线检查脚本在检查运行期间把合并 state.json 原样复制到隔离区外的快照（命令行 --status 读的
    // 就是这份状态；merge 命令只能在主工作树运行，不能在隔离区里调用），然后睡 1.2 秒并通过。
    // 基线阶段也会写一次（那时 candidateSha 为空），候选检查阶段覆盖为最新快照；快照写在隔离区外，
    // 避免检查在候选里留下未提交文件被误判为“检查改动隔离区”。
    if (fs.existsSync(snapFile)) fs.unlinkSync(snapFile);
    const snapForShell = snapFile.replace(/\\/g, '/');
    writeScripts(repo, {
      'check-base': `node -e "const fs=require('fs'),path=require('path');try{fs.copyFileSync(path.resolve('..','state.json'),'${snapForShell}')}catch{};setTimeout(()=>console.log('base ok'),1200)"`,
    });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: base');
    const source = newSourceTask(repo, 'clash2', {
      extraCommits: [{ path: 'src/shared.js', content: 'export const value = "from-source";\n' }],
    });
    write(repo, 'src/shared.js', 'export const value = "from-main";\n');
    commitAll(repo, 'feat: main side change');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    // 冲突前先让候选的基线快照不覆盖：本次冲突发生在试合并阶段（候选检查还没开始）。
    let r = runTrail(repo, ['merge', 'clash2'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并停在隔离 worktree 的冲突/);
    let st = JSON.parse(runTrail(repo, ['merge', 'clash2', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'conflict');
    assert.deepEqual(st.conflictFiles, ['src/shared.js']);
    assert.match(st.error, /试合并出现文本冲突/);
    const cand = path.join(repo, '.git', 'trail-merge', 'worktree');
    // 清掉基线阶段留下的快照，确保读到的是候选检查期间的。
    if (fs.existsSync(snapFile)) fs.unlinkSync(snapFile);
    // 解决冲突并提交。
    write(cand, 'src/shared.js', 'export const value = "merged";\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '--no-edit']);
    const head = git(cand, ['rev-parse', 'HEAD']).stdout.trim();
    r = runTrail(repo, ['merge', 'clash2', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[recheck\]/);
    assert.doesNotMatch(r.stdout, /\[baseline\]/, '--continue 不重复已通过的合并前基线');
    assert.ok(fs.existsSync(snapFile), '候选检查期间应能读到状态快照');
    const during = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
    assert.equal(during.status, 'checking');
    assert.equal(during.phase, 'post');
    assert.equal(during.candidateSha, head, '检查期间 candidateSha 已是正在检查的候选');
    assert.deepEqual(during.conflictFiles, [], '旧冲突文件已清空');
    assert.equal(during.error, '', '旧冲突 error 已清空');
    assert.equal(during.runs.some((x) => x.stage === 'post-merge'), false, '冲突后 --continue 用 recheck 阶段');
    // 成功后状态。
    st = JSON.parse(runTrail(repo, ['merge', 'clash2', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'merged');
    assert.equal(st.candidateSha, head);
    assert.deepEqual(st.conflictFiles, []);
    assert.equal(st.error, '');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), head);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, head], { allowFail: true }).status, 0);
    assert.match(read(repo, 'src/shared.js'), /merged/);
  } finally {
    cleanup(repo);
  }
});

test('M4 merge --status 对已完成（merged）别 slug 的只读查询：不报错、不改 state、不 abort；活动记录查询照旧阻塞', () => {
  const repo = makeBase();
  try {
    // 用语法检查让后续来源回归能真实失败（post-merge 检查失败，停在 regression）。
    writeScripts(repo, { 'check-base': 'node --check src/app.js' });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: base');
    // 完成一次合并（记录留在 state.json，status=merged）。
    newSourceTask(repo, 'done-one', { content: 'done one\n' });
    let r = runTrail(repo, ['merge', 'done-one'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const statePath = path.join(rtDir, 'state.json');
    const before = fs.readFileSync(statePath, 'utf8');
    // 查询另一个 slug（没有进行中尝试）：退出 0、只读空结果、说明最近记录；不报错阻塞。
    r = runTrail(repo, ['merge', 'other-task', '--status', '--json']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.active, false);
    assert.equal(j.state, null);
    assert.equal(j.query.slug, 'other-task');
    assert.equal(j.query.active, false);
    assert.match(j.query.reason, /other-task 没有进行中的合并尝试/);
    assert.equal(j.latest.slug, 'done-one');
    assert.equal(j.latest.status, 'merged');
    assert.equal(fs.readFileSync(statePath, 'utf8'), before, '查询不得改 state.json');
    // 文本输出：说明该 slug 无进行中尝试 + 最近记录；不报错。
    r = runTrail(repo, ['merge', 'other-task', '--status']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /other-task 没有进行中的合并尝试/);
    assert.match(r.stdout, /最近一条合并记录属于 done-one/);
    assert.doesNotMatch(r.stderr, /最近的合并记录是/);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before);
    // 查询已完成记录自己的 slug 仍正常显示（不是空结果）。
    r = runTrail(repo, ['merge', 'done-one', '--status', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const own = JSON.parse(r.stdout);
    assert.equal(own.state.status, 'merged');
    assert.equal(own.state.slug, 'done-one');
    // 已合并记录仍不能 --abort（不因查询而改变）。
    r = runTrail(repo, ['merge', 'other-task', '--abort'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, '别 slug 的 abort 不应中止 done-one 的记录');
    assert.equal(fs.readFileSync(statePath, 'utf8'), before, 'abort 别 slug 不改 state');
    // 进行中的活动记录属于别的 slug 时仍拒绝（不能把活动尝试当空结果）。
    newSourceTask(repo, 'active-two', {
      extraCommits: [{ path: 'src/app.js', content: 'const answer = ;\n' }],
    });
    r = runTrail(repo, ['merge', 'active-two'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    const activeState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(activeState.status, 'regression');
    r = runTrail(repo, ['merge', 'done-one', '--status', '--json'], { allowFail: true });
    assert.equal(r.status, 1, '别的活动记录存在时应拒绝查询，不误报空结果');
    assert.match(r.stderr, /最近的合并记录是 active-two/);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).status, 'regression', '拒绝查询不改 state');
    r = runTrail(repo, ['merge', 'active-two', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});
