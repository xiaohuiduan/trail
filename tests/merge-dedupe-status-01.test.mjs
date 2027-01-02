import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, runTrail, git, write, read, exists, KIT } from './helpers.mjs';
import { envFor, makeBase, commitAll, writeScripts, setChecks, newSourceTask } from './merge-dedupe-status.helpers.mjs';

test('M1 合并去重：合并后配置新增的检查在候选阶段执行一次并只覆盖合并后配置；覆盖信息写入状态与输出', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, {
      'check-base': 'node -e "console.log(\'base ok\')"',
      'check-extra': 'node -e "console.log(\'extra ok\')"',
    });
    // 占位检查直接写 node 命令，不验证 npm 语义的用例不必再启动 npm。
    setChecks(repo, [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"' }]);
    commitAll(repo, 'chore: baseline config');
    const onto = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const source = newSourceTask(repo, 'added', {
      extraCommits: [
        {
          path: '.trail/config.json',
          content: `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"' }, { name: 'extra', cmd: 'node -e "console.log(\'extra ok\')"' }] }, null, 2)}\n`,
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
