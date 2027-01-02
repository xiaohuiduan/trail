import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, runTrail, git, write, read, exists, KIT } from './helpers.mjs';
import { envFor, makeBase, commitAll, writeScripts, setChecks, newSourceTask } from './merge-dedupe-status.helpers.mjs';

test('M4 merge --status 对已完成（merged）别 slug 的只读查询：不报错、不改 state、不 abort；活动记录查询照旧阻塞', () => {
  const repo = makeBase();
  try {
    // 用语法检查让后续来源回归能真实失败（post-merge 检查失败，停在 regression）。
    writeScripts(repo, { 'check-base': 'node --check src/app.js' });
    setChecks(repo, [{ name: 'base', cmd: 'node --check src/app.js' }]);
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
