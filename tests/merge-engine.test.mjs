import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runNode,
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

const BIN = path.join(KIT, 'bin', 'trail.mjs');
const envFor = (slug) => ({ TRAIL_SESSION_ID: `merge-session-${slug}` });
const lf = (s) => String(s).replace(/\r\n/g, '\n');

function commitAll(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', message]);
}

/** 一个真实的最小 Trail 已安装仓库：主分支 main 有干净基线。 */
function makeBase() {
  const repo = makeRepo();
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  return repo;
}

/** 写入稳定的 package.json scripts（test-check 通过时打印 marker），供基线/回归检查调用。 */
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

/** 在隔离 worktree 里把当前分支的 merge 状态完成并提交（测试模拟 Agent 修复冲突）。 */
function resolveConflictInCandidate(wt, relPath, content, message = 'fix: resolve conflict in isolated worktree') {
  const abs = path.join(wt, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  git(wt, ['add', relPath]);
  const r = git(wt, ['commit', '--no-edit', '-m', message], { allowFail: true });
  if (r.status !== 0) git(wt, ['commit', '-m', message]);
  return git(wt, ['rev-parse', 'HEAD']).stdout.trim();
}

/** 在隔离 worktree 里新增一个提交（模拟 Agent 修复回归）。 */
function fixAndCommit(wt, relPath, content, message = 'fix: repair regression in isolated worktree') {
  write(wt, relPath, content);
  git(wt, ['add', relPath]);
  git(wt, ['commit', '-m', message]);
  return git(wt, ['rev-parse', 'HEAD']).stdout.trim();
}

/**
 * 在主工作树新建一个 Trail worktree 任务并（可选）收尾提交。
 * 选项：
 *   file/content  来源分支新增的文件（默认捕获在内容里）
 *   close=true    在来源 worktree 走 trail close --force 归档并提交（默认）
 *   setupSource   在 close 前对来源 worktree 做额外修改（如改 package.json scripts / 模板）
 *   extraCommits  在 close 后追加来源提交（数组 [{path, content}], 默认空）
 *   merge=true    收尾后直接 git merge 进 main 并在主树清理，用于成功/失败路径的主分支推进
 *   baseFile      在来源分支修改已有文件（用于制造与主分支同一位置的冲突）
 */
function newSourceTask(repo, slug, opts = {}) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} merge test`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  if (opts.baseFile) {
    write(wt, opts.baseFile.path, opts.baseFile.content);
  } else if (opts.file !== null) {
    const file = opts.file || `src/${slug}.txt`;
    write(wt, file, opts.content !== undefined ? opts.content : `${slug} change\n`);
  }
  if (opts.close === false) return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
  r = runTrail(wt, ['close', id, '--force', '--reason', 'merge engine fixture', '--type', 'feat'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const c of opts.extraCommits || []) {
    write(wt, c.path, c.content);
    commitAll(wt, c.message || `chore: source commit ${c.path}`);
  }
  if (opts.merge) {
    const m = git(repo, ['merge', '--no-edit', `trail/${slug}`], { allowFail: true });
    assert.equal(m.status, 0, `合并 trail/${slug} 失败：\n${m.stdout}\n${m.stderr}`);
  }
  return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
}

/** 断言主分支 HEAD、来源分支 HEAD、来源 worktree 及其它任务 worktree 都没被改动（失败路径用）。 */
function assertUntouched(repo, before, { mainBranch = 'main', sourceBranch = null, otherWt = null } = {}) {
  assert.equal(read(repo, '.git/HEAD').trim(), `ref: refs/heads/${mainBranch}`, '主工作树不应被切分支');
  assert.equal(git(repo, ['rev-parse', mainBranch]).stdout.trim(), before.main, `主分支 ${mainBranch} 不应被修改`);
  assert.equal(git(repo, ['branch', '--show-current']).stdout.trim(), mainBranch, '主工作树应仍在主分支');
  if (sourceBranch) {
    assert.equal(git(repo, ['rev-parse', sourceBranch]).stdout.trim(), before.source, `来源分支 ${sourceBranch} 不应被修改`);
  }
  if (before.sourceWt && exists(repo, before.sourceWt)) {
    assert.equal(git(path.join(repo, before.sourceWt), ['rev-parse', 'HEAD']).stdout.trim(), before.source, '来源 worktree HEAD 不应变化');
    assert.equal(git(path.join(repo, before.sourceWt), ['status', '--porcelain']).stdout.trim(), '', '来源 worktree 应保持干净');
  }
  if (otherWt) {
    const root = otherWt.root || path.join(repo, otherWt.rel);
    if (before.other) assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), before.other, '其它任务 worktree 的 HEAD 不应变化');
    if (before.otherStatus !== undefined) {
      assert.equal(git(root, ['status', '--porcelain']).stdout.trim(), before.otherStatus, '其它任务 worktree 的状态不应变化');
    }
    assert.ok(exists(root, `.trail/tasks/${otherWt.id}/state.md`), '其它任务 worktree 的任务文件应保留');
  }
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).stdout.includes('.trail/.runtime/merge'), false, '运行时隔离 worktree 不应出现在 .trail/.runtime/merge');
}

function snapshot(repo) {
  return {
    main: git(repo, ['rev-parse', 'main']).stdout.trim(),
    status: git(repo, ['status', '--porcelain']).stdout.trim(),
    branches: git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']).stdout.trim(),
    worktrees: git(repo, ['worktree', 'list', '--porcelain']).stdout.trim(),
  };
}

test('merge 无冲突成功：基线→试合并→合并后完整重验→ff-only 主分支；来源提交保留；状态/幂等/cleanup', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "console.log(\'base ok\')"', 'check-extra': 'node -e "console.log(\'extra ok\')"' });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: configure baseline checks');
    const onto = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const source = newSourceTask(repo, 'good', {
      content: 'good payload\n',
      extraCommits: [{ path: '.trail/templates/AGENTS.snippet.md', content: 'merged-change-marker\n' }],
    });
    const sourceHead = git(repo, ['rev-parse', `trail/${source.slug}`]).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    // 开始合并、保存状态与隔离区。
    let r = runTrail(repo, ['merge', 'good'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /基线检查|合并检查/);
    assert.match(r.stdout, /\[baseline\]/);
    assert.match(r.stdout, /\[post-merge-baseline\]/);
    assert.match(r.stdout, /\[post-merge-config\]/);
    assert.match(r.stdout, /已安全合并 trail\/good → main/);
    assert.match(r.stdout, /cleanup good/);
    // 主分支快进：是来源合并提交，包含开始的主分支提交与来源提交。
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.notEqual(mainNow, onto);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0, '主分支必须包含来源提交');
    assert.equal(git(repo, ['merge-base', '--is-ancestor', mainNow, sourceHead], { allowFail: true }).status === 0, false, '来源分支不应包含合并后的主分支提交');
    assert.equal(git(repo, ['rev-parse', `${mainNow}^1`]).stdout.trim(), onto, '合并提交第一父应是原主分支');
    assert.equal(git(repo, ['rev-parse', `${mainNow}^2`]).stdout.trim(), sourceHead, '合并提交第二父应是来源分支');
    assert.equal(git(repo, ['branch', '--show-current']).stdout.trim(), 'main');
    // 主工作树干净；来源 worktree 保留且可 cleanup。
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '成功后主工作树应干净');
    assert.equal(exists(repo, '.trail/worktrees/good'), true, '来源 worktree 仍保留到 cleanup');
    assert.equal(git(repo, ['rev-parse', 'trail/good']).stdout.trim(), sourceHead, '来源分支未被移动');
    assert.ok(exists(repo, '.trail/tasks/placeholder') === false);
    // 状态：只读 --status [--json] 显示 merged，锁已释放、隔离区已清理。
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    assert.ok(fs.existsSync(path.join(rtDir, 'state.json')), '成功后应保留完成记录');
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false, '成功后应释放合并锁');
    assert.equal(fs.existsSync(path.join(rtDir, 'worktree')), false, '成功后应删除隔离 worktree');
    r = runTrail(repo, ['merge', 'good', '--status', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const status = JSON.parse(r.stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.state.slug, 'good');
    assert.equal(status.state.mergedSha, mainNow);
    assert.equal(status.state.sourceHead, sourceHead);
    assert.equal(status.state.onto, onto);
    assert.ok(status.state.runs.length >= 3);
    assert.equal(status.state.runs.some((run) => run.passed === false), false);
    assert.equal(runTrail(repo, ['merge', '--status']).status, 0);

    // 幂等：对同一 slug 重复发起被拒绝且不改 main。
    r = runTrail(repo, ['merge', 'good'], { allowFail: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /已合并/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), mainNow);
    // 已合并的尝试不能 --continue / --abort。
    r = runTrail(repo, ['merge', 'good', '--continue'], { allowFail: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /已经合并成功|已合并/);
    r = runTrail(repo, ['merge', 'good', '--abort'], { allowFail: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /已合并成功|不能撤销/);
    assert.equal(exists(repo, '.trail/worktrees/good'), true, 'abort 不得删已合并的来源 worktree');

    // cleanup 仍按原规则清理已合入的来源 worktree 与分支，保留归档。
    r = runTrail(repo, ['cleanup', 'good']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已清理/);
    assert.equal(exists(repo, '.trail/worktrees/good'), false);
    assert.equal(git(repo, ['branch', '--list', 'trail/good']).stdout.trim(), '');
    assert.ok(findTaskDir(repo, source.id), 'cleanup 后主根归档保留');
  } finally {
    cleanup(repo);
  }
});

test('merge 冲突修复后继续：主分支/其它 worktree 不变，隔离区列冲突，修复提交后 --continue 成功且来源提交保留', () => {
  const repo = makeBase();
  let otherWtDir = '';
  const other = { slug: 'other-task', rel: '', id: '', root: repo };
  try {
    // 其它任务 worktree：合并全程不得被触碰。
    let r = runTrail(repo, ['new', 'other-task', '--title', 'other active task', '--worktree'], { env: envFor('other-task') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    otherWtDir = path.join(repo, '.trail', 'worktrees', 'other-task');
    other.rel = '.trail/worktrees/other-task';
    other.id = activeTaskId(otherWtDir);
    write(otherWtDir, 'src/other.txt', 'other work in progress\n');
    const otherHeadBefore = git(otherWtDir, ['rev-parse', 'HEAD']).stdout.trim();
    const otherStatusBefore = git(otherWtDir, ['status', '--porcelain']).stdout.trim();
    other.root = otherWtDir;
    const source = newSourceTask(repo, 'clash', { baseFile: { path: 'src/shared.js', content: 'export const value = "from-source";\n' } });
    const mainHeadBefore = git(repo, ['rev-parse', 'main']).stdout.trim();
    const sourceHead = git(repo, ['rev-parse', 'trail/clash']).stdout.trim();
    // 主分支在来源分叉后修改同一位置 → 文本冲突。
    write(repo, 'src/shared.js', 'export const value = "from-main";\n');
    commitAll(repo, 'feat: main side change');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel, other: otherHeadBefore, otherStatus: otherStatusBefore };

    r = runTrail(repo, ['merge', 'clash'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并停在隔离 worktree 的冲突/);
    assert.ok(r.stderr.includes('src/shared.js'), '应列出冲突文件');
    assert.match(r.stderr, /不会自动选择 ours\/theirs 或自动提交/);
    // 失败路径：主分支、来源分支、来源 worktree、其它任务 worktree 全部未被修改。
    assertUntouched(repo, before, { sourceBranch: 'trail/clash', otherWt: other });
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '主工作树应保持干净（冲突只在隔离区）');
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand), '隔离 worktree 应保留');
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false, '失败返回后锁应释放');
    const st = JSON.parse(runTrail(repo, ['merge', 'clash', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'conflict');
    assert.deepEqual(st.conflictFiles, ['src/shared.js']);
    assert.equal(st.onto, onto);
    assert.equal(st.sourceHead, sourceHead);
    assert.ok(fs.existsSync(path.join(cand, 'src', 'shared.js')));
    assert.match(lf(fs.readFileSync(path.join(cand, 'src', 'shared.js'), 'utf8')), /<<<<<<<|=======|>>>>>>>/, '隔离区应保留 Git 冲突标记，未自动解决');
    assert.equal(git(cand, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(), 'HEAD', '隔离区必须是 detached HEAD');

    // 有未解决的冲突时 --continue 必须拒绝，且不改 main。
    r = runTrail(repo, ['merge', 'clash', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /未完成的合并|未提交改动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 在隔离区解决冲突并提交，再 --continue。
    resolveConflictInCandidate(cand, 'src/shared.js', 'export const value = "merged";\n');
    assertUntouched(repo, before, { sourceBranch: 'trail/clash', otherWt: other });
    r = runTrail(repo, ['merge', 'clash', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /已安全合并 trail\/clash → main/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0, '主分支包含来源提交');
    assert.match(read(repo, 'src/shared.js'), /merged/);
    assert.equal(exists(repo, '.trail/worktrees/clash'), true, '来源 worktree 等 cleanup 处理');
    assert.equal(git(otherWtDir, ['rev-parse', 'HEAD']).stdout.trim(), otherHeadBefore);
    assert.equal(fs.readFileSync(path.join(otherWtDir, 'src', 'other.txt'), 'utf8'), 'other work in progress\n', '其它任务 worktree 的工作区不应被改动');
    assert.equal(fs.existsSync(cand), false, '成功后隔离区删除');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});

test('merge 合并后回归：首次停在隔离区并拦截快进，修复并提交后 --continue 完整重验通过；基线被改弱时拒绝', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'npm run type-check', 'check-extra': 'node -e "console.log(\'extra ok\')"' });
    setChecks(repo, [
      { name: 'base', cmd: 'npm run check-base' },
      { name: 'extra', cmd: 'npm run check-extra' },
    ]);
    commitAll(repo, 'chore: configure baseline + extra checks');
    // 来源分支只加文件：不冲突，但把主分支「回归检查」脚本改成失败（只在合并后失败）。
    // 要让合并前主分支通过、合并后失败：来源修改 type-check 指向的 src/app.js，或修改 type-check 脚本。
    const source = newSourceTask(repo, 'regress', {
      content: 'regression payload\n',
      extraCommits: [
        {
          path: 'src/app.js',
          content: 'const answer = ;\n',
          message: 'feat: introduce syntax regression',
        },
      ],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/regress']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    let r = runTrail(repo, ['merge', 'regress'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    assert.match(r.stderr, /post-merge-baseline/);
    assert.match(r.stderr, /基础检查失败|\[post-merge-baseline\] base/);
    assert.match(r.stderr, /--continue/);
    assert.match(r.stderr, /--abort/);
    assertUntouched(repo, before, { sourceBranch: 'trail/regress' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand), '回归失败时隔离 worktree 保留');
    const st = JSON.parse(runTrail(repo, ['merge', 'regress', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'regression');
    assert.equal(st.phase, 'post');
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false);

    // 修复前 --continue：检查仍失败，main 不动；不会拿旧结果/跳过失败。
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /重验检查未通过/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 隔离区里有未提交改动时 --continue 也拒绝（不会把未提交修改带入主分支）。
    write(cand, 'src/scratch.txt', 'uncommitted\n');
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未提交改动/);
    fs.unlinkSync(path.join(cand, 'src', 'scratch.txt'));

    // 弱化基线命令：删除/改 cmd/缩短超时 均拒绝继续（不能删除或放宽检查）。
    const candCfgPath = path.join(cand, '.trail', 'config.json');
    const origCfg = read(repo, '.trail/config.json');
    const weakened = JSON.parse(origCfg);
    weakened.checks = weakened.checks.map((c) => (c.name === 'base' ? { ...c, cmd: 'node -e "process.exit(0)"' } : c));
    fs.writeFileSync(candCfgPath, `${JSON.stringify(weakened, null, 2)}\n`, 'utf8');
    write(cand, 'src/app.js', 'const answer = 42;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: repair regression but weaken base check']);
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /不能继续合并.*基线检查|修改了基线检查|放宽/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    // 恢复基线配置 + 真实修复，重新提交。
    fs.writeFileSync(candCfgPath, origCfg, 'utf8');
    write(cand, 'src/app.js', 'const answer = 42;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: repair regression and restore base check']);
    r = runTrail(repo, ['merge', 'regress', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /重验检查|已安全合并 trail\/regress → main/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0, '主分支包含来源提交');
    assert.match(git(repo, ['log', '--oneline', '-3', 'main']).stdout, /repair regression and restore base check/);
    assert.equal(runNode(['--check', 'src/app.js'], { cwd: repo }).status, 0);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(exists(repo, '.trail/worktrees/regress'), true);
  } finally {
    cleanup(repo);
  }
});

test('merge 配置检查：合并后配置删掉基线检查/改弱命令/空 checks/坏 JSON 都拦截且主分支不变', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, {
      'check-base': 'node -e "console.log(\'base ok\')"',
      'check-extra': 'node -e "console.log(\'extra ok\')"',
    });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: baseline config');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const source = newSourceTask(repo, 'cfg', {
      content: 'cfg payload\n',
      extraCommits: [
        {
          path: '.trail/config.json',
          content: `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [] }, null, 2)}\n`,
          message: 'chore: empty merged checks',
        },
      ],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/cfg']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    // 合并结果配置 checks 为空：不能合并（也不会用空清单放行）。
    let r = runTrail(repo, ['merge', 'cfg'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后配置检查失败|checks 为空|配置检查失败/);
    assertUntouched(repo, before, { sourceBranch: 'trail/cfg' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand), '配置失败时隔离区保留');
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'cfg', '--status', '--json']).stdout).state.status, 'regression');

    // 恢复空 checks 为删掉基线检查（仅保留另一个）：仍拒绝。
    let cfg = { version: 1, checks: [{ name: 'extra', cmd: 'npm run check-extra' }] };
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    commitAll(cand, 'chore: drop base check');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /删除了基线检查「base」/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 改弱基线命令（原 base 变成空操作）+ 新增额外检查：拒绝。
    cfg = { version: 1, checks: [{ name: 'base', cmd: 'node -e "process.exit(0)"' }, { name: 'extra', cmd: 'npm run check-extra' }] };
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    commitAll(cand, 'chore: weaken base check');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /修改了基线检查「base」的命令/);

    // 基线配置不合法 JSON：拒绝且主分支不动。
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), '{ not json\n', 'utf8');
    commitAll(cand, 'chore: break config json');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /不是合法 JSON|不能继续合并/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 恢复原基线配置并允许新增 extra：合并后两项都重验通过，才快进。
    cfg = { version: 1, checks: [{ name: 'base', cmd: 'npm run check-base' }, { name: 'extra', cmd: 'npm run check-extra' }] };
    fs.writeFileSync(path.join(cand, '.trail', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    commitAll(cand, 'fix: restore baseline and add extra check');
    r = runTrail(repo, ['merge', 'cfg', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[recheck-baseline\]/);
    assert.match(r.stdout, /\[recheck-config\]/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['rev-parse', 'trail/cfg']).stdout.trim(), sourceHead, '来源分支仍应是原提交');
    assert.equal(exists(repo, '.trail/worktrees/cfg'), true);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    const st = JSON.parse(runTrail(repo, ['merge', 'cfg', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'merged');
    assert.deepEqual(st.mergedChecks.map((c) => c.name), ['base', 'extra']);
  } finally {
    cleanup(repo);
  }
});

test('merge 基线失败与空 checks：不创建可继续的候选，主分支/来源不变；可 --abort 清理', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "process.exit(1)"' });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: failing baseline check');
    const source = newSourceTask(repo, 'baseline', { content: 'baseline payload\n' });
    const sourceHead = git(repo, ['rev-parse', 'trail/baseline']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    let r = runTrail(repo, ['merge', 'baseline'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /基线检查未通过|主分支当前提交.*就不通过/);
    assert.match(r.stderr, /\[baseline\] base/);
    assert.match(r.stderr, /--abort/);
    assertUntouched(repo, before, { sourceBranch: 'trail/baseline' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand), '基线失败后隔离 worktree 保留');
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'baseline', '--status', '--json']).stdout).state.status, 'baseline-failed');
    assert.equal(git(cand, ['rev-parse', 'HEAD']).stdout.trim(), onto, '基线失败时隔离区停在主分支起点，未混入来源分支');
    assert.equal(exists(cand, 'src/baseline.txt'), false, '基线失败时不应合入来源文件');
    // 基线失败不能 --continue 掩盖。
    r = runTrail(repo, ['merge', 'baseline', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /基线检查失败|不能 --continue/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // --abort 丢弃隔离区/状态，主分支与来源不动。
    r = runTrail(repo, ['merge', 'baseline', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已中止合并 baseline/);
    assertUntouched(repo, before, { sourceBranch: 'trail/baseline' });
    assert.equal(fs.existsSync(cand), false, 'abort 后隔离 worktree 应删除');
    assert.equal(fs.existsSync(path.join(rtDir, 'state.json')), false, 'abort 后状态应清理');
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false);
    assert.equal(exists(repo, '.trail/worktrees/baseline'), true, 'abort 不删来源 worktree');
    assert.equal(git(repo, ['branch', '--list', 'trail/baseline']).stdout.includes('trail/baseline'), true);
    r = runTrail(repo, ['merge', 'baseline', '--status', '--json']);
    assert.equal(JSON.parse(r.stdout).active, false);

    // 空 checks 的新任务：主分支启动前拒绝，不创建候选。
    setChecks(repo, []);
    commitAll(repo, 'chore: empty checks');
    const emptySource = newSourceTask(repo, 'nochecks', { content: 'no checks payload\n' });
    const emptyHead = git(repo, ['rev-parse', 'trail/nochecks']).stdout.trim();
    const emptyOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    r = runTrail(repo, ['merge', 'nochecks'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /checks 为空/);
    assertUntouched(repo, { main: emptyOnto, source: emptyHead, sourceWt: emptySource.rel }, { sourceBranch: 'trail/nochecks' });
    assert.equal(fs.existsSync(cand), false, '启动前拒绝不得创建隔离 worktree');
    assert.equal(fs.existsSync(path.join(rtDir, 'state.json')), false);
  } finally {
    cleanup(repo);
  }
});

test('merge 锁/重复启动/并发：活锁存在时拒绝；第二次进行中启动被拒；过期锁不自动抢占而由 --abort 回收', async () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "console.log(\'base ok\')"', 'slow-check': 'node -e "setTimeout(() => console.log(\'slow done\'), 1200)"' });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: base');
    const source = newSourceTask(repo, 'locky', { content: 'lock payload\n' });
    const sourceHead = git(repo, ['rev-parse', 'trail/locky']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const rtDir = path.resolve(repo, '.git', 'trail-merge');

    // 1) 编辑中的活锁：当前进程（真实 PID）持有 → 拒绝，且不创建候选/状态。
    fs.mkdirSync(rtDir, { recursive: true });
    const liveLock = { version: 1, slug: 'locky', pid: process.pid, attemptId: 'live-holder', startedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(rtDir, 'lock.json'), `${JSON.stringify(liveLock, null, 2)}\n`, 'utf8');
    let r = runTrail(repo, ['merge', 'locky'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并锁被占用/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    assert.equal(fs.existsSync(path.join(rtDir, 'state.json')), false);
    assert.equal(fs.existsSync(path.join(rtDir, 'worktree')), false);
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), true, '活锁不应被自动删除');
    // 损坏的锁也不自动覆盖。
    fs.writeFileSync(path.join(rtDir, 'lock.json'), '{ broken\n', 'utf8');
    r = runTrail(repo, ['merge', 'locky'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /合并锁文件存在但内容无法识别|损坏/);
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), true);
    fs.unlinkSync(path.join(rtDir, 'lock.json'));

    // 2) 过期锁（死 PID）：merge 不抢占，--abort 显式回收。
    const deadPid = 999999;
    const stale = { version: 1, slug: 'old-attempt', pid: deadPid, attemptId: 'stale-attempt', startedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(rtDir, 'lock.json'), `${JSON.stringify(stale, null, 2)}\n`, 'utf8');
    r = runTrail(repo, ['merge', 'locky'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /持有进程（PID 999999）已退出|不会自动抢占/);
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), true, '过期锁不能被 merge 自动抢占');
    r = runTrail(repo, ['merge', 'old-attempt', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /没有进行中的合并尝试.*清理过期锁/);
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 3) 真实并发 / 重复启动：两个 trail merge 同时启动，只有一个拿到锁；不产生第二个候选或第二次合并。
    const slowConfig = [{ name: 'slow', cmd: 'npm run slow-check' }];
    setChecks(repo, slowConfig);
    commitAll(repo, 'chore: slow check');
    const onto2 = git(repo, ['rev-parse', 'main']).stdout.trim();
    const env = cleanEnv({ TRAIL_SESSION_ID: 'merge-session-main' });
    const script = path.join(repo, '.trail', 'trail.mjs');
    const { spawn } = await import('node:child_process');
    const startOne = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, 'merge', 'locky'], { cwd: repo, env, windowsHide: true });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stderr += d));
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });
    const [a, b] = await Promise.all([startOne(), startOne()]);
    const results = [a, b];
    const successes = results.filter((x) => x.status === 0);
    const refused = results.filter((x) => x.status !== 0);
    assert.equal(successes.length, 1, `并发启动应恰好一个成功：${JSON.stringify(results.map((x) => ({ s: x.status, e: x.stderr, o: x.stdout })))}`);
    assert.equal(refused.length, 1);
    assert.match(refused[0].stderr, /合并锁被占用|已有未完成的合并尝试|合并检查/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['rev-parse', 'main^2']).stdout.trim(), sourceHead, '只应有一次合并提交且第二父为来源');
    assert.equal(git(repo, ['rev-list', '--merges', '--count', `${onto2}..${mainNow}`]).stdout.trim(), '1', '只应存在一个合并提交');
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto2, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, mainNow], { allowFail: true }).status, 0);
    assert.equal(fs.existsSync(path.join(rtDir, 'lock.json')), false, '并发结束后锁必须释放');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(exists(repo, '.trail/worktrees/locky'), true);
  } finally {
    cleanup(repo);
  }
});

test('merge 检测移动与脏树：来源分支移动、主分支移动、主工作树脏/切分支、来源 dirty/活跃/未归档/分支不符都拒绝且不改动', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "console.log(\'base ok\')"' });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: base');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const source = newSourceTask(repo, 'moving', { content: 'moving payload\n' });
    const sourceHead = git(repo, ['rev-parse', 'trail/moving']).stdout.trim();
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');

    // 先制造一个回归失败，停在隔离区以测试修复期间的移动。
    const regressed = newSourceTask(repo, 'movreg', { content: 'reg payload\n' });
    // 用配置检查让它回归失败：来源改检查脚本为失败（不冲突）。
    const wtReg = regressed.wt;
    const regPkg = JSON.parse(fs.readFileSync(path.join(wtReg, 'package.json'), 'utf8'));
    regPkg.scripts['check-base'] = 'node -e "process.exit(2)"';
    fs.writeFileSync(path.join(wtReg, 'package.json'), `${JSON.stringify(regPkg, null, 2)}\n`, 'utf8');
    commitAll(wtReg, 'chore: regress post-merge check');
    const regHead = git(repo, ['rev-parse', 'trail/movreg']).stdout.trim();
    let r = runTrail(repo, ['merge', 'movreg'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'movreg', '--status', '--json']).stdout).state.status, 'regression');
    assert.ok(fs.existsSync(cand));
    // 修复候选以具备可继续的状态，但先不动主/来源，测试各种移动。
    write(cand, 'package.json', read(repo, 'package.json'));
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: restore check in isolated worktree']);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 来源分支移动：不能在隔离区追加提交后 --continue。
    // 这里移动的是当前尝试对应的来源分支（movreg），候选只包含旧来源提交。
    const tempOther = path.join(repo, '.trail', 'worktrees', 'movreg');
    git(tempOther, ['commit', '--allow-empty', '-m', 'chore: third party moves source']);
    const movedSource = git(repo, ['rev-parse', 'trail/movreg']).stdout.trim();
    assert.notEqual(movedSource, regHead);
    r = runTrail(repo, ['merge', 'movreg', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /来源分支已移动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    assert.ok(fs.existsSync(cand), '拒绝后隔离区保留');
    // 来源分支移动后的失败尝试不自动重置：abort 只清隔离区与状态；主分支/来源分支仍在原处。
    assert.equal(git(repo, ['rev-parse', 'trail/movreg']).stdout.trim(), movedSource);

    // abort 后不碰主分支与已移动的来源分支。
    r = runTrail(repo, ['merge', 'movreg', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(cand), false);
    assert.equal(git(repo, ['rev-parse', 'trail/movreg']).stdout.trim(), movedSource);

    // 主工作树脏（未跟踪文件也拦截）：不创建候选。
    write(repo, 'untracked-note.txt', 'dirty\n');
    r = runTrail(repo, ['merge', 'moving'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /主工作树有未提交改动/);
    assert.equal(fs.existsSync(cand), false, '主工作树脏时不得创建候选');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    assert.equal(git(repo, ['rev-parse', 'trail/moving']).stdout.trim(), sourceHead);
    fs.unlinkSync(path.join(repo, 'untracked-note.txt'));

    // 主工作树已暂存改动（git add 但未提交）：同样拦截。
    write(repo, 'src/staged.txt', 'staged\n');
    git(repo, ['add', 'src/staged.txt']);
    r = runTrail(repo, ['merge', 'moving'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /主工作树有未提交改动/);
    assert.equal(fs.existsSync(cand), false);
    git(repo, ['reset', '--quiet', 'HEAD', '--', 'src/staged.txt']);
    git(repo, ['clean', '-fd', '--', 'src/staged.txt']);
    // 注意：上面只清理测试自己创建的暂存文件，不动候选。

    // 主工作树在 detached HEAD：拦截（trail merge 不替主工作树切分支）。
    git(repo, ['switch', '--detach', 'HEAD']);
    r = runTrail(repo, ['merge', 'moving'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /detached HEAD/);
    assert.ok(!fs.existsSync(cand), 'detached HEAD 不应创建候选');
    git(repo, ['switch', 'main']);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 来源活跃/未归档：新任务未收尾 → 拒绝。
    const active = newSourceTask(repo, 'active-src', { close: false });
    r = runTrail(repo, ['merge', 'active-src'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /仍有活跃任务/);
    assert.equal(fs.existsSync(cand), false);

    // 来源有未提交改动（归档后）→ 拒绝。
    const dirty = newSourceTask(repo, 'dirty-src', { content: 'dirty src\n' });
    write(repo, `${dirty.rel}/untracked.txt`, 'dirty source\n');
    const dirtyHead = git(repo, ['rev-parse', 'trail/dirty-src']).stdout.trim();
    r = runTrail(repo, ['merge', 'dirty-src'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /来源 worktree 有未提交改动/);
    assert.equal(git(repo, ['rev-parse', 'trail/dirty-src']).stdout.trim(), dirtyHead);
    assert.equal(fs.existsSync(cand), false);

    // 来源 worktree 分支不符：拦截。
    const wrong = newSourceTask(repo, 'wrong-src', { content: 'wrong src\n' });
    git(path.join(repo, wrong.rel), ['switch', '-c', 'other-branch']);
    r = runTrail(repo, ['merge', 'wrong-src'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /不是预期的 trail\/wrong-src|需要分支|当前分支/);
    assert.equal(fs.existsSync(cand), false);

    // 未归档（归档后又被删除归档目录）的来源：拦截。
    const unarchived = newSourceTask(repo, 'no-archive', { content: 'no archive payload\n' });
    const archDir = findTaskDir(path.join(repo, unarchived.rel), unarchived.id);
    assert.ok(archDir && archDir.includes(`${path.sep}archive${path.sep}`));
    fs.rmSync(archDir, { recursive: true, force: true });
    git(path.join(repo, unarchived.rel), ['add', '-A']);
    git(path.join(repo, unarchived.rel), ['commit', '-m', 'chore: drop archive of source task']);
    r = runTrail(repo, ['merge', 'no-archive'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /没有已归档任务/);
    assert.equal(fs.existsSync(cand), false);

    // 来源分支 ref 被删：拦截（从来源 worktree 切到 detached 后再删分支，避免 worktree 占用）。
    git(path.join(repo, unarchived.rel), ['switch', '--detach', 'HEAD']);
    git(repo, ['branch', '-D', 'trail/no-archive']);
    r = runTrail(repo, ['merge', 'no-archive'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /detached HEAD|不是预期的 trail\/no-archive|不存在/);
    assert.ok(!fs.existsSync(cand));

    // 来源分支 ref 存在但 worktree 路径不符：拦截。
    const wrongSlug = newSourceTask(repo, 'slug-match', { content: 'slug payload\n' });
    const wrongSlugHead = git(repo, ['rev-parse', 'trail/slug-match']).stdout.trim();
    git(repo, ['branch', 'trail/other-slug', wrongSlugHead]);
    r = runTrail(repo, ['merge', 'other-slug'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /没有已注册的 Trail worktree/);
    assert.equal(fs.existsSync(cand), false);

    // 主分支移动是下一次尝试的门禁，另由回归失败后继续的测试覆盖；这里验证来源任务 moving 仍可成功合并
    // （主分支此时仍是 onto，来源 moving 仍是 sourceHead）。
    r = runTrail(repo, ['merge', 'moving'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const finalMain = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, finalMain], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', sourceHead, finalMain], { allowFail: true }).status, 0);
    assert.equal(exists(repo, '.trail/worktrees/moving'), true);
  } finally {
    cleanup(repo);
  }
});

test('merge 修复期间主分支移动/来源分支移动/主工作树变脏：回归失败的隔离候选不能快进；abort 只清隔离区', () => {
  const repo = makeBase();
  try {
    const vt = `node -e "const fs=require('fs');const s=fs.readFileSync('src/app.js','utf8');if(/REGRESSION/.test(s))process.exit(3)"`;
    writeScripts(repo, { 'check-base': vt });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: regression-sensitive baseline');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const source = newSourceTask(repo, 'regbase', {
      content: 'payload\n',
      extraCommits: [{ path: 'src/app.js', content: '// REGRESSION introduced by source\nconst answer = 42;\n', message: 'feat: introduce regression' }],
    });
    const sourceHead = git(repo, ['rev-parse', 'trail/regbase']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };

    // 第一次：合并后回归失败（隔离区保留）。
    let r = runTrail(repo, ['merge', 'regbase'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    assertUntouched(repo, before, { sourceBranch: 'trail/regbase' });
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand));

    // 隔离区修复并提交，但主分支被他人移动 → --continue 必须拒绝且不重置主分支。
    write(cand, 'src/app.js', 'const answer = 42;\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'fix: repair regression']);
    write(repo, 'src/other-main.txt', 'another commit\n');
    commitAll(repo, 'feat: advance main during repair');
    const advanced = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.notEqual(advanced, onto);
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /主分支已移动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), advanced, 'main 不被回退');
    assert.equal(git(repo, ['branch', '--show-current']).stdout.trim(), 'main');
    assert.equal(fs.existsSync(cand), true, '主分支移动时隔离区保留供检查');
    // abort 丢弃隔离区，保留 main 的新提交与来源。
    r = runTrail(repo, ['merge', 'regbase', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), advanced);
    assert.equal(git(repo, ['rev-parse', 'trail/regbase']).stdout.trim(), sourceHead);
    assert.equal(fs.existsSync(cand), false);
    assert.equal(exists(repo, '.trail/worktrees/regbase'), true);

    // 再发起一次并制造回归失败（此时主分支已推进，来源仍未被合入）；
    // 测试来源分支移动：在来源 worktree 追加提交后 --continue 拒绝且不碰 main。
    r = runTrail(repo, ['merge', 'regbase'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'regbase', '--status', '--json']).stdout).state.status, 'regression');
    const newOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.notEqual(newOnto, onto);
    const secondCand = path.join(rtDir, 'worktree');
    write(secondCand, 'src/app.js', 'const answer = 42;\n');
    git(secondCand, ['add', '-A']);
    git(secondCand, ['commit', '-m', 'fix: repair regression second']);
    // 在来源 worktree 加一个并发提交（来源分支移动）。
    write(path.join(repo, source.rel), 'src/source-late.txt', 'late source commit\n');
    git(path.join(repo, source.rel), ['add', '-A']);
    git(path.join(repo, source.rel), ['commit', '-m', 'chore: source moved during repair']);
    const movedSource = git(repo, ['rev-parse', 'trail/regbase']).stdout.trim();
    assert.notEqual(movedSource, sourceHead);
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /来源分支已移动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), newOnto);
    assert.equal(git(repo, ['rev-parse', 'trail/regbase']).stdout.trim(), movedSource);
    assert.equal(fs.existsSync(secondCand), true);
    assert.equal(git(path.join(repo, source.rel), ['status', '--porcelain']).stdout.trim(), '');
    r = runTrail(repo, ['merge', 'regbase', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), newOnto);
    assert.equal(git(repo, ['rev-parse', 'trail/regbase']).stdout.trim(), movedSource);
    assert.equal(fs.existsSync(secondCand), false);

    // 主工作树在尝试期间变脏（已有修复候选、回归状态下）：--continue 拒绝且主分支不动。
    r = runTrail(repo, ['merge', 'regbase'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    const thirdCand = path.join(rtDir, 'worktree');
    write(thirdCand, 'src/app.js', 'const answer = 42;\n');
    git(thirdCand, ['add', '-A']);
    git(thirdCand, ['commit', '-m', 'fix: repair regression third']);
    const thirdOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    write(repo, 'src/main-dirty.txt', 'dirty during repair\n');
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /主工作树有未提交改动/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), thirdOnto);
    assert.equal(fs.existsSync(thirdCand), true, '主工作树脏时隔离区应保留，不能继续也不能偷偷修改');
    fs.unlinkSync(path.join(repo, 'src/main-dirty.txt'));
    // 清掉主工作树脏文件后，同一个候选可以继续成功。
    r = runTrail(repo, ['merge', 'regbase', '--continue'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const finalMain = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', thirdOnto, finalMain], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', movedSource, finalMain], { allowFail: true }).status, 0, '主分支应包含移动后的来源提交');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(fs.existsSync(thirdCand), false);
  } finally {
    cleanup(repo);
  }
});

test('merge 只能在主工作树运行；参数错误、未知状态、已合并/空 checks 等帮助与可见行为同步', () => {
  const repo = makeBase();
  try {
    const source = newSourceTask(repo, 'mainonly', { content: 'mainonly payload\n' });
    const wt = path.join(repo, source.rel);
    // 在 linked worktree 内运行 merge：拒绝并给出主工作树路径，不改任何分支/候选。
    const beforeMain = git(repo, ['rev-parse', 'main']).stdout.trim();
    const beforeSource = git(repo, ['rev-parse', 'trail/mainonly']).stdout.trim();
    let r = runTrail(wt, ['merge', 'mainonly'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /只能在主工作树运行/);
    assert.ok(r.stderr.includes(repo), '错误应指出主工作树');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), beforeMain);
    assert.equal(git(repo, ['rev-parse', 'trail/mainonly']).stdout.trim(), beforeSource);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'trail-merge', 'worktree')), false);

    // 参数错误：缺失 slug、多个动作、多个 slug、非法 slug、--json 非 status。
    for (const args of [
      ['merge'],
      ['merge', 'mainonly', '--continue', '--abort'],
      ['merge', 'mainonly', 'extra'],
      ['merge', 'Bad/Slug'],
      ['merge', 'mainonly', '--json'],
    ]) {
      r = runTrail(repo, args, { allowFail: true });
      assert.equal(r.status, 2, `参数错误应以退出码 2 结束：${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
    }
    // 没有进行中尝试时：--continue/--abort 行为与提示。
    r = runTrail(repo, ['merge', 'mainonly', '--continue'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /没有进行中的合并尝试/);
    r = runTrail(repo, ['merge', 'mainonly', '--abort']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /没有进行中的合并尝试/);
    // --status 无状态时只读不写。
    r = runTrail(repo, ['merge', 'mainonly', '--status', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).active, false);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'trail-merge', 'state.json')), false);

    // 帮助：完整覆盖文档化行为，CLI 帮助与 merge --help、README 同步；bin 帮助也可用。
    const help = runTrail(repo, ['merge', '--help']).stdout;
    for (const phrase of [
      'trail merge <slug> [--continue | --abort | --status [--json]]',
      '只在主工作树运行',
      '隔离 worktree',
      '基线检查',
      '试合并',
      '合并后配置检查',
      'git merge --ff-only',
      '--continue',
      '--abort',
      '--status',
      'trail-merge/worktree',
      '不自动选择 ours/theirs',
      '删除/跳过/放宽',
      'O_EXCL',
      '过期锁',
      'trail cleanup',
    ]) {
      assert.ok(help.includes(phrase), `merge --help 缺少：${phrase}`);
    }
    const mainHelp = runTrail(repo, ['--help']).stdout;
    assert.match(mainHelp, /merge <slug> \[--continue \| --abort \| --status \[--json\]\]/);
    assert.match(mainHelp, /git merge --ff-only/);
    assert.match(mainHelp, /trail merge --help/);
    const binHelp = runNode([BIN, '--help'], { cwd: repo }).stdout;
    assert.match(binHelp, /trail merge <slug> \[--continue \| --abort \| --status \[--json\]\]/);
    assert.match(binHelp, /隔离 worktree/);
    const readme = read(KIT, 'README.md');
    assert.match(readme, /trail merge <slug>/);
    assert.match(readme, /--continue/);
    assert.match(readme, /--abort/);
    assert.match(readme, /git merge --ff-only/);
    assert.match(readme, /trail-merge\/worktree|隔离 worktree/);
    assert.match(readme, /不自动选择 ours\/theirs/);
    assert.match(readme, /安全合并与清理/);
    assert.match(readme, /成功或 `--abort` 后删隔离区|成功或 --abort/);
  } finally {
    cleanup(repo);
  }
});

/**
 * 建立“editable 既有测试”夹具：主分支已有 tests/pinned.test.mjs（真实测试，断言 PINNED=1），
 * package.json 的 npm test 运行仓库内所有 tests/*.test.mjs，且检查配置只用 npm test。
 * 返回 commit 后基线信息；之后在来源/候选里删除、改名、改弱断言并让 npm test 仍通过，
 * 用于验证既有测试文件门禁不依赖测试是否真正覆盖断言。
 */
function makePinnedTestRepo() {
  const repo = makeBase();
  write(
    repo,
    'tests/pinned.test.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); });\n",
  );
  write(
    repo,
    'test/pinned-spec.spec.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned spec', () => { assert.equal(PINNED, 1); });\n",
  );
  write(
    repo,
    'src/app.js',
    "export const PINNED = 1;\nexport const answer = 41;\n",
  );
  write(
    repo,
    'package.json',
    `${JSON.stringify(
      {
        name: 'trail-fixture',
        private: true,
        type: 'module',
        scripts: {
          test: 'node --test tests/*.test.mjs test/*.spec.mjs',
          'type-check': 'node --check src/app.js tests/pinned.test.mjs test/pinned-spec.spec.mjs',
        },
      },
      null,
      2,
    )}\n`,
  );
  setChecks(repo, [{ name: 'pinned', cmd: 'npm test' }]);
  commitAll(repo, 'chore: pin existing tests');
  return repo;
}

test('merge 既有测试文件门禁：删除/改名/删断言/改测试配置都被拒绝，主分支与来源不变，新增测试允许；--abort 清理', () => {
  const repo = makePinnedTestRepo();
  try {
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    let r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 主分支真实 npm test 能跑通，确保下面的拒绝来自门禁而不是基线失败。
    r = runNode(['--test', 'tests/pinned.test.mjs', 'test/pinned-spec.spec.mjs'], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const baseline = git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).stdout;
    assert.match(baseline, /tests\/pinned\.test\.mjs/);
    assert.match(baseline, /test\/pinned-spec\.spec\.mjs/);

    // ---- 场景 1：删除既有测试文件 + 同时新增一个测试替代，npm test 仍全绿，但门禁拒绝 ----
    const source = newSourceTask(repo, 'drop-test', {
      file: 'src/drop-test-feature.txt',
      content: 'feature change\n',
    });
    // newSourceTask 已 close；在来源 worktree 删除既有测试并加入替代测试，提交到来源分支。
    fs.unlinkSync(path.join(source.wt, 'tests', 'pinned.test.mjs'));
    write(source.wt, 'tests/replacement.test.mjs', "import test from 'node:test';\ntest('replacement noop', () => {});\n");
    commitAll(source.wt, 'test: delete pinned test and add replacement');
    const sourceHead = git(repo, ['rev-parse', 'trail/drop-test']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };
    // 该来源自己的 npm test 确实通过（删除/替换后测试仍绿）。
    r = runNode(['--test', 'tests/replacement.test.mjs'], { cwd: path.join(repo, source.rel) });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    r = runTrail(repo, ['merge', 'drop-test'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /既有测试文件|既有测试文件门禁未通过/);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'), '应列出被删除的既有测试文件');
    assert.match(r.stderr, /缺失|删除|改名/);
    assert.match(r.stderr, /--allow-test-changes/);
    assert.match(r.stderr, /--user-confirmed/);
    assertUntouched(repo, before, { sourceBranch: 'trail/drop-test' });
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    let status = JSON.parse(runTrail(repo, ['merge', 'drop-test', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'regression');
    assert.equal(status.state.phase, 'post-test-gate');
    assert.equal(status.testState.ok, false);
    assert.ok(status.testState.baseline.some((f) => f.path === 'tests/pinned.test.mjs'));
    assert.ok(status.testState.source.some((f) => f.path === 'test/pinned-spec.spec.mjs'));
    assert.ok(status.testState.changed.some((v) => v.path === 'tests/pinned.test.mjs' && v.kind === 'deleted'));
    // --continue 仍然拒绝且 main 不变（没有默认绕过）。
    r = runTrail(repo, ['merge', 'drop-test', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'));
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // ---- 场景 2：改弱既有断言（删掉 PINNED 导出/断言）但 npm test 仍通过，默认拒绝 ----
    const cand = path.join(rtDir, 'worktree');
    write(
      cand,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\ntest('pinned behavior', () => { /* assertion removed */ });\n",
    );
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: weaken pinned assertion']);
    r = runTrail(repo, ['merge', 'drop-test', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'));
    assert.match(r.stderr, /内容已修改|内容哈希/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    assert.equal(git(repo, ['rev-parse', 'trail/drop-test']).stdout.trim(), sourceHead);
    // 候选内的 npm test 确实能通过（断言被删弱），门禁仍拦截。
    r = runNode(['--test', 'tests/pinned.test.mjs', 'tests/replacement.test.mjs', '--test-name-pattern', 'pinned behavior|replacement noop'], { cwd: cand });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // ---- 场景 3：把既有测试文件改名（git mv）成新名字，再保留内容/空测试，默认拒绝并显示旧路径 ----
    git(cand, ['mv', 'test/pinned-spec.spec.mjs', 'test/renamed-spec.spec.mjs']);
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: rename pinned spec']);
    r = runTrail(repo, ['merge', 'drop-test', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('test/pinned-spec.spec.mjs'), '应列出被改名的既有测试文件旧路径');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // ---- 场景 4：删除 basename 形式的既有测试（src/app.test.mjs）也属于门禁范围 ----
    write(repo, 'src/app.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { answer } from './app.js';\ntest('app', () => assert.equal(answer, 41));\n");
    write(repo, 'src/app.js', "export const PINNED = 1;\nexport const answer = 41;\n");
    // 当前主分支仍可改测试基线（未合并），提交为新的基线前先 abort 当前尝试。
    r = runTrail(repo, ['merge', 'drop-test', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    commitAll(repo, 'test: add baseline basename test');
    const source2 = newSourceTask(repo, 'basename-drop', { file: 'src/basename-feature.txt', content: 'x\n' });
    // 来源基于含 src/app.test.mjs 的主分支分叉；删除该既有 basename 测试并提交。
    fs.unlinkSync(path.join(source2.wt, 'src', 'app.test.mjs'));
    commitAll(source2.wt, 'test: delete basename test');
    const src2Head = git(repo, ['rev-parse', 'trail/basename-drop']).stdout.trim();
    const onto2 = git(repo, ['rev-parse', 'main']).stdout.trim();
    r = runTrail(repo, ['merge', 'basename-drop'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('src/app.test.mjs'), '应识别 *.test.* 形式的既有测试文件并列出');
    assert.match(r.stderr, /既有测试文件/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto2);
    assert.equal(git(repo, ['rev-parse', 'trail/basename-drop']).stdout.trim(), src2Head);
    r = runTrail(repo, ['merge', 'basename-drop', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(cand), false);

    // ---- 场景 5：新增测试文件但不碰既有测试 → 允许，且新增测试在合并后正常执行；结果保留在状态中 ----
    const source3 = newSourceTask(repo, 'add-test', { file: 'src/add-test-feature.txt', content: 'feature\n' });
    // close 之后在来源分支新增测试，并让 package.json 的 npm test 同时包含它。
    write(source3.wt, 'tests/new-feature.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\ntest('new feature file', () => assert.match(readFileSync(new URL('../src/add-test-feature.txt', import.meta.url), 'utf8'), /feature/));\n");
    const pkgPath3 = path.join(source3.wt, 'package.json');
    const pkg3 = JSON.parse(fs.readFileSync(pkgPath3, 'utf8'));
    pkg3.scripts.test = 'node --test tests/*.test.mjs test/*.spec.mjs';
    fs.writeFileSync(pkgPath3, `${JSON.stringify(pkg3, null, 2)}\n`, 'utf8');
    commitAll(source3.wt, 'test: add new feature test only');
    const src3Head = git(repo, ['rev-parse', 'trail/add-test']).stdout.trim();
    const onto3 = git(repo, ['rev-parse', 'main']).stdout.trim();
    r = runTrail(repo, ['merge', 'add-test'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[post-merge-baseline\]/);
    assert.match(r.stdout, /\[post-merge-config\]/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto3, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', src3Head, mainNow], { allowFail: true }).status, 0, '主分支包含来源提交');
    assert.equal(exists(repo, 'tests/new-feature.test.mjs'), true, '新增测试应随来源合入主分支');
    assert.equal(exists(repo, 'src/app.test.mjs'), true, '既有测试应仍在');
    status = JSON.parse(runTrail(repo, ['merge', 'add-test', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.testState.changed.length, 0);
    assert.equal(status.testState.candidate, null, '成功清理隔离区后候选已不在，候选差异为空');
    assert.equal(status.testState.baseline.length, status.testState.sourceCount >= 0 ? status.testState.baselineCount : -1);
    assert.ok(status.testState.baseline.some((f) => f.path === 'tests/pinned.test.mjs'));
    assert.ok(status.testState.baseline.some((f) => f.path === 'test/pinned-spec.spec.mjs'));
    assert.ok(status.testState.source.some((f) => f.path === 'tests/new-feature.test.mjs'), '来源分支新增测试进入来源测试文件集合');
    assert.equal(status.testState.baseline.some((f) => f.path === 'tests/new-feature.test.mjs'), false, '新增测试不属于既有测试');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});

test('merge 既有测试修改的用户确认路径：参数必须成对/非空；确认原话留痕且只绑定当前哈希；未确认或配置 weaken 仍拒绝', () => {
  const repo = makePinnedTestRepo();
  try {
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    const source = newSourceTask(repo, 'approved-test', { file: 'src/approved-feature.txt', content: 'approved feature\n' });
    const sourceHead = git(repo, ['rev-parse', 'trail/approved-test']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };
    // 在来源分支合理修改既有测试之一（断言跟随新行为：PINNED 改为 2），模拟需要用户确认的改动。
    write(
      source.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* changed: also assert exported flag */ assert.equal(typeof PINNED, 'number'); });\n",
    );
    commitAll(source.wt, 'test: explicitly update pinned test for confirmed behavior');
    const movedSourceHead = git(repo, ['rev-parse', 'trail/approved-test']).stdout.trim();
    const beforeRun = { main: onto, source: movedSourceHead, sourceWt: source.rel };
    assertUntouched(repo, beforeRun, { sourceBranch: 'trail/approved-test' });
    assert.notEqual(before.source, movedSourceHead);

    // 参数错误：单给 --allow-test-changes、单给 --user-confirmed、空原话、与 --status/--abort 同用。
    for (const args of [
      ['merge', 'approved-test', '--allow-test-changes'],
      ['merge', 'approved-test', '--user-confirmed', '可以改'],
      ['merge', 'approved-test', '--allow-test-changes', '--user-confirmed', '   '],
      ['merge', 'approved-test', '--status', '--allow-test-changes', '--user-confirmed', '可以改'],
      ['merge', 'approved-test', '--abort', '--allow-test-changes', '--user-confirmed', '可以改'],
      ['merge', 'approved-test', '--continue', '--user-confirmed', '可以改'],
    ]) {
      const x = runTrail(repo, args, { allowFail: true });
      assert.equal(x.status, 2, `参数错误应退出 2：${args.join(' ')}\n${x.stdout}\n${x.stderr}`);
    }
    assert.equal(fs.existsSync(cand), false, '参数错误不得创建候选');
    assertUntouched(repo, beforeRun, { sourceBranch: 'trail/approved-test' });

    // 无确认初次 merge：必须停在隔离区，不自动合入。
    let r = runTrail(repo, ['merge', 'approved-test'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'));
    assert.match(r.stderr, /既有测试文件/);
    assertUntouched(repo, beforeRun, { sourceBranch: 'trail/approved-test' });
    assert.ok(fs.existsSync(cand));
    let status = JSON.parse(runTrail(repo, ['merge', 'approved-test', '--status', '--json']).stdout);
    assert.equal(status.testState.ok, false);
    assert.ok(status.testState.changed.some((v) => v.path === 'tests/pinned.test.mjs' && v.kind === 'modified'));
    assert.equal((status.state.testChangeApprovals || []).length, 0, '未确认不应有确认留痕');

    // 用户明确确认原话后 --continue：成功合并；状态与原话留痕。
    const userNote = '用户原话：可以修改 tests/pinned.test.mjs 的断言，我确认过这次行为变化';
    r = runTrail(repo, ['merge', 'approved-test', '--continue', '--allow-test-changes', '--user-confirmed', userNote], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /已记录用户对既有测试文件修改的确认/);
    assert.ok(r.stdout.includes(userNote), '输出应包含用户确认原话');
    assert.match(r.stdout, /tests\/pinned\.test\.mjs/);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', movedSourceHead, mainNow], { allowFail: true }).status, 0, '主分支包含来源提交');
    status = JSON.parse(runTrail(repo, ['merge', 'approved-test', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.testState.candidate, null, '成功后隔离区已清理，历史差异为空');
    assert.equal(status.testState.changed.length, 0);
    assert.ok(Array.isArray(status.state.testChangeApprovals) && status.state.testChangeApprovals.length >= 1, '状态应保留用户确认记录');
    const approval = status.state.testChangeApprovals[status.state.testChangeApprovals.length - 1];
    assert.equal(approval.userNote, userNote);
    assert.equal(approval.candidateSha, mainNow);
    assert.equal(approval.baselineCommit, onto);
    assert.equal(approval.sourceCommit, movedSourceHead);
    assert.ok(approval.files.some((f) => f.path === 'tests/pinned.test.mjs' && f.kind === 'modified' && f.baselineHash && f.candidateHash && f.baselineHash !== f.candidateHash));
    // 文本 --status 也显示用户确认原话与改动文件。
    const textStatus = runTrail(repo, ['merge', 'approved-test', '--status'], { allowFail: true });
    assert.equal(textStatus.status, 0, textStatus.stdout + textStatus.stderr);
    assert.ok(textStatus.stdout.includes('tests/pinned.test.mjs'));
    assert.ok(textStatus.stdout.includes('用户确认修改既有测试') || textStatus.stdout.includes('既有测试文件基线'));

    // 确认后测试配置仍受原有防削弱门禁：另起任务，来源同时改既有测试并删弱 checks 命令；
    // 即使用户确认了测试改动，也不能通过删弱 checks 绕过基线配置门禁。
    const source2 = newSourceTask(repo, 'approved-plus-config', { file: 'src/approved-config.txt', content: 'x\n' });
    const src2Head = git(repo, ['rev-parse', 'trail/approved-plus-config']).stdout.trim();
    const onto2 = git(repo, ['rev-parse', 'main']).stdout.trim();
    write(
      source2.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* changed: extra harmless comment for confirmation */ });\n",
    );
    write(source2.wt, '.trail/config.json', `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [{ name: 'pinned', cmd: 'node -e "process.exit(0)"' }] }, null, 2)}\n`);
    commitAll(source2.wt, 'test: change test and weaken baseline check');
    const movedSrc2 = git(repo, ['rev-parse', 'trail/approved-plus-config']).stdout.trim();
    assert.notEqual(src2Head, movedSrc2);
    const note2 = '用户确认测试这次要调整，但没有允许改弱检查命令';
    r = runTrail(repo, ['merge', 'approved-plus-config', '--allow-test-changes', '--user-confirmed', note2], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /配置检查失败|修改了基线检查|放宽/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto2, '配置门禁仍拦截，main 不动');
    assert.equal(git(repo, ['rev-parse', 'trail/approved-plus-config']).stdout.trim(), movedSrc2);
    // 清掉该尝试，确认状态里不会错误记录已合入。
    status = JSON.parse(runTrail(repo, ['merge', 'approved-plus-config', '--status', '--json']).stdout);
    assert.notEqual(status.state.status, 'merged');
    r = runTrail(repo, ['merge', 'approved-plus-config', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto2);
  } finally {
    cleanup(repo);
  }
});

test('merge 既有测试确认只绑定已确认哈希：确认后新增未确认的测试改动仍被拒绝；快照删除同样拦截', () => {
  const repo = makePinnedTestRepo();
  try {
    // 既有快照：删快照并新增替代快照应被改名/删除门禁抓住。
    write(repo, 'tests/__snapshots__/pinned.snap', 'old snapshot payload\n');
    commitAll(repo, 'test: add baseline snapshot');
    const snapSource = newSourceTask(repo, 'snap-drop', { file: 'src/snap-feature.txt', content: 'snap feature\n' });
    fs.unlinkSync(path.join(snapSource.wt, 'tests', '__snapshots__', 'pinned.snap'));
    write(snapSource.wt, 'tests/__snapshots__/new.snap', 'new snapshot payload\n');
    commitAll(snapSource.wt, 'test: replace snapshot file');
    const snapSrcHead = git(repo, ['rev-parse', 'trail/snap-drop']).stdout.trim();
    const snapOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    let r = runTrail(repo, ['merge', 'snap-drop'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/__snapshots__/pinned.snap'), '应列出被删除的既有快照');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), snapOnto);
    assert.equal(git(repo, ['rev-parse', 'trail/snap-drop']).stdout.trim(), snapSrcHead);
    r = runTrail(repo, ['merge', 'snap-drop', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 确认覆盖当前测试改动；若之后又改了另一个既有测试，必须重新确认而不是沿用旧确认。
    const source = newSourceTask(repo, 'scoped-approval', { file: 'src/scoped-feature.txt', content: 'scoped\n' });
    write(
      source.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* scoped confirmation change one */ });\n",
    );
    commitAll(source.wt, 'test: confirmed change to first test');
    const srcHead = git(repo, ['rev-parse', 'trail/scoped-approval']).stdout.trim();
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    r = runTrail(repo, ['merge', 'scoped-approval'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');
    assert.ok(fs.existsSync(cand));
    const note = '用户确认：仅允许这次 tests/pinned.test.mjs 的改动';
    r = runTrail(repo, ['merge', 'scoped-approval', '--continue', '--allow-test-changes', '--user-confirmed', note], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /已记录用户对既有测试文件修改的确认/);
    // 已确认当前哈希的修改被状态记录。
    let status = JSON.parse(runTrail(repo, ['merge', 'scoped-approval', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.state.testChangeApprovals.length, 1);
    assert.equal(status.state.testChangeApprovals[0].userNote, note);
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', srcHead, mainNow], { allowFail: true }).status, 0);

    // 另起一次基于新主分支的尝试：先确认修改 tests/pinned.test.mjs；随后又修改另一个既有测试，
    // 旧确认只覆盖第一项，新增未确认差异必须再次拒绝并让 main 不动。
    const onto2 = mainNow;
    const source2 = newSourceTask(repo, 'scoped-approval-2', { file: 'src/scoped-feature-2.txt', content: 'scoped2\n' });
    write(
      source2.wt,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned behavior', () => { assert.equal(PINNED, 1); /* scoped confirmation change two */ });\n",
    );
    commitAll(source2.wt, 'test: confirmed change for second attempt');
    const srcHead2 = git(repo, ['rev-parse', 'trail/scoped-approval-2']).stdout.trim();
    r = runTrail(repo, ['merge', 'scoped-approval-2'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(fs.existsSync(cand));
    // 在未确认的候选上先加另一个既有测试改动 → 拒绝。
    write(
      cand,
      'test/pinned-spec.spec.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { PINNED } from '../src/app.js';\ntest('pinned spec', () => { assert.equal(PINNED, 1); /* accompanies pinned change */ });\n",
    );
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: change two tests together']);
    r = runTrail(repo, ['merge', 'scoped-approval-2', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('test/pinned-spec.spec.mjs'));
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto2);
    // 用户确认当前两项改动（原话只针对 tests/pinned.test.mjs 不应出现，真实确认必须列明范围）。
    const note2 = '用户确认：本次 tests/pinned.test.mjs 与 test/pinned-spec.spec.mjs 两处测试改动都允许';
    r = runTrail(repo, ['merge', 'scoped-approval-2', '--continue', '--allow-test-changes', '--user-confirmed', note2], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const mainNow2 = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto2, mainNow2], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', srcHead2, mainNow2], { allowFail: true }).status, 0);
    status = JSON.parse(runTrail(repo, ['merge', 'scoped-approval-2', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.state.testChangeApprovals.length, 1);
    assert.equal(status.state.testChangeApprovals[0].userNote, note2);
    assert.equal(status.state.testChangeApprovals[0].files.length, 2);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});

test('merge 检查入口门禁：改/删 package.json 的 scripts.test、改 Makefile/运行器配置/CI 入口/入口脚本/lockfile 默认拒绝；普通源码与新增测试允许；确认原话放行并留痕', () => {
  const repo = makeBase();
  try {
    // 基线：固定测试入口与检查脚本，确保候选保留测试文件但把入口改弱时仍会被门禁拦截。
    write(repo, 'tests/contract.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { answer } from '../src/app.js';\ntest('contract', () => assert.equal(answer, 41));\n");
    write(repo, 'package.json', `${JSON.stringify({
      name: 'trail-fixture',
      private: true,
      type: 'module',
      scripts: { test: 'node --test tests/contract.test.mjs', 'test:ci': 'npm test', lint: 'node --check src/app.js', 'check-extra': 'node -e "console.log(1)"' },
    }, null, 2)}\n`);
    write(repo, 'Makefile', 'test:\n\t@npm test\n\ncheck: test\n\t@npm run lint\n');
    write(repo, 'vitest.config.ts', 'export default {};\n');
    write(repo, 'scripts/run-tests.sh', '#!/bin/sh\nnpm test\n');
    write(repo, 'scripts/check-all.mjs', 'console.log("check entrypoint");\n');
    write(repo, '.github/workflows/ci.yml', 'name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n');
    write(repo, 'package-lock.json', '{"name":"trail-fixture","lockfileVersion":3,"requires":true,"packages":{}}\n');
    write(repo, 'tsconfig.json', '{"compilerOptions":{"strict":true}}\n');
    write(repo, '.eslintrc.json', '{"root":true}\n');
    write(repo, 'metrics.py', 'class MetricsTestHelper:\n    pass\n');
    write(repo, 'src/app.js', 'export const answer = 41;\nexport const unrelated = 7;\n');
    setChecks(repo, [{ name: 'unit', cmd: 'npm test' }]);
    commitAll(repo, 'chore: pin test entrypoints and checks');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();

    // 1) 来源分支只修改 package.json scripts.test 为空操作且删除 lint 脚本（保留全部测试文件），npm test 仍通过。
    const source = newSourceTask(repo, 'entry-pkg', { file: 'src/feature.txt', content: 'feature\n' });
    write(source.wt, 'package.json', `${JSON.stringify({
      name: 'trail-fixture',
      private: true,
      type: 'module',
      scripts: { test: 'node -e "console.log(\'tests skipped\')"', 'test:ci': 'npm test', 'check-extra': 'node -e "console.log(1)"' },
    }, null, 2)}\n`);
    commitAll(source.wt, 'chore: weaken package scripts.test but keep test files');
    const sourceHead = git(repo, ['rev-parse', 'trail/entry-pkg']).stdout.trim();
    const before = { main: onto, source: sourceHead, sourceWt: source.rel };
    let r = runTrail(repo, ['merge', 'entry-pkg'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('package.json'), '应列出被修改的 package.json');
    assert.match(r.stderr, /检查入口|测试\/检查入口|内容已修改/);
    assertUntouched(repo, before, { sourceBranch: 'trail/entry-pkg' });
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    let status = JSON.parse(runTrail(repo, ['merge', 'entry-pkg', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'regression');
    assert.ok(status.testState.changed.some((v) => v.path === 'package.json' && v.kind === 'modified'));
    assert.ok(status.testState.baseline.some((f) => f.path === 'package.json'), 'package.json 应被纳入冻结基线');
    assert.ok(status.testState.baseline.some((f) => f.path === 'package-lock.json'), 'lockfile 应被纳入冻结基线');
    assert.ok(status.testState.baseline.some((f) => f.path === 'Makefile'));
    assert.ok(status.testState.baseline.some((f) => f.path === '.github/workflows/ci.yml'));
    assert.ok(status.testState.baseline.some((f) => f.path === 'scripts/run-tests.sh'));
    assert.ok(status.testState.baseline.some((f) => f.path === 'vitest.config.ts'));
    assert.ok(!status.testState.baseline.some((f) => f.path === 'src/app.js'), '普通业务源码不应进入冻结测试集合');
    assert.ok(!status.testState.baseline.some((f) => f.path === 'metrics.py'), '普通业务文件不应因名字含 Test 子串被过度冻结');
    // --abort 清理，准备逐项验证其它入口。
    r = runTrail(repo, ['merge', 'entry-pkg', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 2) 保留 package.json 和测试文件，仅删除 scripts.test 字段（仅剩其它脚本）：仍拒绝。
    const source2 = newSourceTask(repo, 'entry-drop-script', { file: 'src/feature2.txt', content: 'f2\n' });
    write(source2.wt, 'package.json', `${JSON.stringify({
      name: 'trail-fixture',
      private: true,
      type: 'module',
      scripts: { lint: 'node --check src/app.js', 'check-extra': 'node -e "console.log(1)"' },
    }, null, 2)}\n`);
    commitAll(source2.wt, 'chore: delete scripts.test');
    r = runTrail(repo, ['merge', 'entry-drop-script'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('package.json'));
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    r = runTrail(repo, ['merge', 'entry-drop-script', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 3) 改弱测试运行器配置（jest/vitest 的 testMatch/exclude 等）和 Makefile 测试目标：拒绝。
    const source3 = newSourceTask(repo, 'entry-runner', { file: 'src/feature3.txt', content: 'f3\n' });
    write(source3.wt, 'vitest.config.ts', 'export default { test: { include: ["nothing/**"], passWithNoTests: true } };\n');
    write(source3.wt, 'Makefile', 'test:\n\t@echo skipped\n\ncheck:\n\t@echo skipped\n');
    write(source3.wt, '.github/workflows/ci.yml', 'name: ci\non: [push]\njobs: {}\n');
    commitAll(source3.wt, 'chore: weaken runner config, make target, and CI workflow');
    r = runTrail(repo, ['merge', 'entry-runner'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    for (const f of ['vitest.config.ts', 'Makefile', '.github/workflows/ci.yml']) {
      assert.ok(r.stderr.includes(f), `应列出被修改的检查入口：${f}`);
    }
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    r = runTrail(repo, ['merge', 'entry-runner', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 4) 改 CI/入口脚本/lockfile/tsconfig/eslint：同样按入口冻结并拒绝。
    const source4 = newSourceTask(repo, 'entry-ci', { file: 'src/feature4.txt', content: 'f4\n' });
    write(source4.wt, '.github/workflows/ci.yml', 'name: ci\non: [push]\njobs: {}\n');
    write(source4.wt, 'scripts/run-tests.sh', '#!/bin/sh\nexit 0\n');
    write(source4.wt, 'scripts/check-all.mjs', 'console.log("noop");\n');
    write(source4.wt, 'package-lock.json', '{"name":"trail-fixture","lockfileVersion":3,"packages":{"x":{"version":"1.0.0"}}}\n');
    write(source4.wt, 'tsconfig.json', '{"compilerOptions":{"strict":false}}\n');
    write(source4.wt, '.eslintrc.json', '{"root":false}\n');
    commitAll(source4.wt, 'chore: weaken CI, entry scripts, lockfile and check config');
    r = runTrail(repo, ['merge', 'entry-ci'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    for (const f of ['.github/workflows/ci.yml', 'scripts/run-tests.sh', 'scripts/check-all.mjs', 'package-lock.json', 'tsconfig.json', '.eslintrc.json']) {
      assert.ok(r.stderr.includes(f), `应列出被修改的检查入口：${f}`);
    }
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);
    r = runTrail(repo, ['merge', 'entry-ci', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 5) 用户明确确认原话可以放行被修改的 package.json / Makefile 等入口，且原话与文件留痕；普通源码可自由改。
    const source5 = newSourceTask(repo, 'entry-approved', {
      file: 'src/feature5.txt',
      content: 'feature 5\n',
      baseFile: undefined,
    });
    // 普通业务源码变更（允许）+ 经用户确认的 package.json 测试脚本变化。
    write(source5.wt, 'src/app.js', 'export const answer = 41;\nexport const unrelated = 8;\n');
    write(source5.wt, 'package.json', `${JSON.stringify({
      name: 'trail-fixture',
      private: true,
      type: 'module',
      scripts: { test: 'node --test tests/contract.test.mjs && node -e "console.log(\'confirmed update\')"', 'lint': 'node --check src/app.js', 'check-extra': 'node -e "console.log(1)"' },
    }, null, 2)}\n`);
    commitAll(source5.wt, 'test: confirmed package script change');
    const src5Head = git(repo, ['rev-parse', 'trail/entry-approved']).stdout.trim();
    const note = '用户原话：确认更新 package.json 的 scripts.test，在既有测试后追加说明输出；普通源码变更无需额外确认';
    r = runTrail(repo, ['merge', 'entry-approved', '--allow-test-changes', '--user-confirmed', note], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /已记录用户对既有测试文件修改的确认/);
    assert.ok(r.stdout.includes(note), '输出应打印用户确认原话');
    assert.ok(r.stdout.includes('package.json'), '输出应列出被确认的检查入口路径');
    const mainNow = git(repo, ['rev-parse', 'main']).stdout.trim();
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, mainNow], { allowFail: true }).status, 0);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', src5Head, mainNow], { allowFail: true }).status, 0, '确认后主分支包含来源提交');
    assert.match(read(repo, 'src/app.js'), /unrelated = 8/);
    assert.match(read(repo, 'package.json'), /confirmed update/);
    status = JSON.parse(runTrail(repo, ['merge', 'entry-approved', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.testState.changed.length, 0);
    assert.equal(status.testState.baseline.some((f) => f.path === 'src/app.js'), false);
    const approval = status.state.testChangeApprovals[0];
    assert.equal(approval.userNote, note);
    assert.ok(approval.files.some((f) => f.path === 'package.json' && f.kind === 'modified' && f.category), '确认留痕包含 package.json 类别/哈希');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});
