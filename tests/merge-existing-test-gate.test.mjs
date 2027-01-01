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
    // M4：既有测试改动预检在基线检查之前立刻停止，不创建隔离区、不跑基线、不改主分支。
    assert.match(r.stderr, /既有测试文件改动需要用户确认/);
    assert.match(r.stderr, /未运行基线检查|未创建隔离 worktree/);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'), '应列出被删除的既有测试文件');
    assert.match(r.stderr, /缺失|删除|改名/);
    assert.match(r.stderr, /--allow-test-changes/);
    assert.match(r.stderr, /--user-confirmed/);
    assertUntouched(repo, before, { sourceBranch: 'trail/drop-test' });
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    const cand = path.join(rtDir, 'worktree');
    assert.equal(fs.existsSync(cand), false, '预检停止不得创建隔离 worktree');
    assert.equal(fs.existsSync(path.join(rtDir, 'state.json')), false, '预检停止不写合并状态');
    assert.equal(fs.existsSync(path.join(rtDir, 'logs')), false, '预检停止不产生基线日志');
    let status = JSON.parse(runTrail(repo, ['merge', 'drop-test', '--status', '--json']).stdout);
    assert.equal(status.active, false, '预检停止后没有活动尝试');
    assert.equal(status.state, null);
    // 没有状态时 --continue 不存在可继续的尝试。
    r = runTrail(repo, ['merge', 'drop-test', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /没有进行中的合并尝试/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), onto);

    // 候选阶段的测试门禁：先让来源引入一个测试回归（不改测试文件），使 merge 停在带候选的
    // regression 状态，再在候选里改既有测试文件，验证 --continue 仍按内容哈希拒绝。
    const regSource = newSourceTask(repo, 'cand-gate', { file: 'src/cand-gate.txt', content: 'cand gate\n' });
    write(regSource.wt, 'src/app.js', 'const answer = ;\n');
    commitAll(regSource.wt, 'feat: regress pinned behavior for candidate gate');
    const regHead = git(repo, ['rev-parse', 'trail/cand-gate']).stdout.trim();
    const regOnto = git(repo, ['rev-parse', 'main']).stdout.trim();
    r = runTrail(repo, ['merge', 'cand-gate'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并后检查未通过/);
    assert.ok(fs.existsSync(cand), '回归失败后隔离 worktree 保留');
    assert.equal(JSON.parse(runTrail(repo, ['merge', 'cand-gate', '--status', '--json']).stdout).state.status, 'regression');

    // ---- 场景 2：修改既有测试文件默认拒绝 ----
    // 先在候选里删除既有测试文件：--continue 被内容哈希门禁拒绝。
    fs.unlinkSync(path.join(cand, 'tests', 'pinned.test.mjs'));
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: delete pinned test in candidate']);
    r = runTrail(repo, ['merge', 'cand-gate', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'));
    assert.match(r.stderr, /缺失|删除|改名|既有测试文件/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), regOnto);
    // 再写回一个改弱断言的版本：仍被拒绝。
    write(
      cand,
      'tests/pinned.test.mjs',
      "import test from 'node:test';\ntest('pinned behavior', () => { /* assertion removed */ });\n",
    );
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: weaken pinned assertion']);
    r = runTrail(repo, ['merge', 'cand-gate', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('tests/pinned.test.mjs'));
    assert.match(r.stderr, /内容已修改|内容哈希/);
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), regOnto);
    assert.equal(git(repo, ['rev-parse', 'trail/cand-gate']).stdout.trim(), regHead);
    // 候选内的 npm test 确实能通过（断言被删弱），门禁仍拦截。
    r = runNode(['--test', 'tests/pinned.test.mjs'], { cwd: cand });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // ---- 场景 3：把既有测试文件改名（git mv）成新名字，再保留内容/空测试，默认拒绝并显示旧路径 ----
    git(cand, ['mv', 'test/pinned-spec.spec.mjs', 'test/renamed-spec.spec.mjs']);
    git(cand, ['add', '-A']);
    git(cand, ['commit', '-m', 'test: rename pinned spec']);
    r = runTrail(repo, ['merge', 'cand-gate', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('test/pinned-spec.spec.mjs'), '应列出被改名的既有测试文件旧路径');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), regOnto);

    // ---- 场景 4：删除 basename 形式的既有测试（src/app.test.mjs）也属于门禁范围 ----
    write(repo, 'src/app.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { answer } from './app.js';\ntest('app', () => assert.equal(answer, 41));\n");
    write(repo, 'src/app.js', "export const PINNED = 1;\nexport const answer = 41;\n");
    // 当前主分支仍可改测试基线（未合并），提交为新的基线前先 abort 当前尝试。
    r = runTrail(repo, ['merge', 'cand-gate', '--abort'], { env: envFor('main') });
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
    assert.equal(fs.existsSync(cand), false, 'basename 预检停止不得创建隔离区');
    r = runTrail(repo, ['merge', 'basename-drop', '--abort'], { env: envFor('main') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(cand), false);

    // ---- 场景 5：新增测试文件但不碰既有测试 → 允许，且新增测试在合并后正常执行；结果保留在状态中 ----
    const source3 = newSourceTask(repo, 'add-test', { file: 'src/add-test-feature.txt', content: 'feature\n' });
    // close 之后在来源分支新增测试，并让 package.json 的 npm test 同时包含它。
    write(source3.wt, 'tests/new-feature.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\ntest('new feature file', () => assert.match(readFileSync(new URL('../src/add-test-feature.txt', import.meta.url), 'utf8'), /feature/));\n");
    commitAll(source3.wt, 'test: add new feature test only');
    const src3Head = git(repo, ['rev-parse', 'trail/add-test']).stdout.trim();
    const onto3 = git(repo, ['rev-parse', 'main']).stdout.trim();
    r = runTrail(repo, ['merge', 'add-test'], { env: envFor('main') });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[post-merge\]/);
    assert.doesNotMatch(r.stdout, /\[post-merge-baseline\]|\[post-merge-config\]/);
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
