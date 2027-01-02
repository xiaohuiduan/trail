import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, runTrail, git, write, read, exists, KIT } from './helpers.mjs';
import { envFor, makeBase, commitAll, writeScripts, setChecks, newSourceTask } from './merge-dedupe-status.helpers.mjs';

test('M1 合并去重：缩短基线检查超时被拒绝（执行前），不因去重放过；改弱命令仍拒绝', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "console.log(\'base ok\')"' });
    setChecks(repo, [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"', timeoutMs: 600000 }]);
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
      `${JSON.stringify({ version: 1, language: 'zh-CN', checks: [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"', timeoutMs: 1000 }] }, null, 2)}\n`,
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
