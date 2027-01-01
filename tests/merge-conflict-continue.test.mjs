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
import { BIN, envFor, lf, commitAll, makeBase, writeScripts, setChecks, resolveConflictInCandidate, fixAndCommit, newSourceTask, assertUntouched, snapshot, makePinnedTestRepo } from './merge-engine.helpers.mjs';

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
