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
    // M4：既有测试/检查入口改动在基线前预检停止；不创建候选、不跑基线。
    assert.match(r.stderr, /既有测试文件改动需要用户确认/);
    assert.ok(r.stderr.includes('package.json'), '应列出被修改的 package.json');
    assert.match(r.stderr, /检查入口|测试\/检查入口|内容已修改/);
    assertUntouched(repo, before, { sourceBranch: 'trail/entry-pkg' });
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'trail-merge', 'worktree')), false, '预检停止不得创建隔离区');
    // 注：冻结测试集合（package.json、lockfile、Makefile、CI、入口脚本、vitest 配置）
    // 与普通业务源码不冻结的覆盖，在来源不触发预检时由 --status --json 的 testState 断言：
    // 见场景 5；这里只验证预检列出的文件与基线冻结规则一致（package.json 被列出）。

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
    const status = JSON.parse(runTrail(repo, ['merge', 'entry-approved', '--status', '--json']).stdout);
    assert.equal(status.state.status, 'merged');
    assert.equal(status.testState.changed.length, 0);
    assert.equal(status.testState.baseline.some((f) => f.path === 'src/app.js'), false);
    // 冻结测试集合覆盖 package.json、lockfile、Makefile、CI、入口脚本与运行器配置；普通业务源码不冻结。
    for (const f of ['package.json', 'package-lock.json', 'Makefile', '.github/workflows/ci.yml', 'scripts/run-tests.sh', 'vitest.config.ts']) {
      assert.ok(status.testState.baseline.some((x) => x.path === f), `冻结基线应包含 ${f}`);
    }
    assert.ok(!status.testState.baseline.some((x) => x.path === 'metrics.py'), '普通业务文件不应因名字含 Test 子串被过度冻结');
    const approval = status.state.testChangeApprovals[0];
    assert.equal(approval.userNote, note);
    assert.ok(approval.files.some((f) => f.path === 'package.json' && f.kind === 'modified' && f.category), '确认留痕包含 package.json 类别/哈希');
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});
