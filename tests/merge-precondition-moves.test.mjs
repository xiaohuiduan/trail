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

test('merge 检测移动与脏树：来源分支移动、主分支移动、主工作树脏/切分支、来源 dirty/活跃/未归档/分支不符都拒绝且不改动', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node --check src/app.js' });
    setChecks(repo, [{ name: 'base', cmd: 'npm run check-base' }]);
    commitAll(repo, 'chore: base');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    const source = newSourceTask(repo, 'moving', { content: 'moving payload\n' });
    const sourceHead = git(repo, ['rev-parse', 'trail/moving']).stdout.trim();
    const rtDir = path.resolve(repo, '.git', 'trail-merge');
    const cand = path.join(rtDir, 'worktree');

    // 先制造一个回归失败，停在隔离区以测试修复期间的移动。
    const regressed = newSourceTask(repo, 'movreg', { content: 'reg payload\n' });
    // 用源码回归让它合并后检查失败（不改 package.json 等受冻结测试入口，避免触发 M4 预检）。
    // check-base 是 `npm run check-base` → `node --check src/app.js`，语法错误会让候选检查失败。
    const wtReg = regressed.wt;
    write(wtReg, 'src/app.js', 'const answer = ;\n');
    commitAll(wtReg, 'chore: regress post-merge check');
    const regHead = git(repo, ['rev-parse', 'trail/movreg']).stdout.trim();
    let r = runTrail(repo, ['merge', 'movreg'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'movreg', '--status', '--json']).stdout).state.status, 'regression');
    assert.ok(fs.existsSync(cand));
    // 修复候选以具备可继续的状态，但先不动主/来源，测试各种移动。
    write(cand, 'src/app.js', 'const answer = 41;\n');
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
