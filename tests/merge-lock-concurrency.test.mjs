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

test('merge 锁/重复启动/并发：活锁存在时拒绝；第二次进行中启动被拒；过期锁不自动抢占而由 --abort 回收', async () => {
  const repo = makeBase();
  try {
    writeScripts(repo, { 'check-base': 'node -e "console.log(\'base ok\')"', 'slow-check': 'node -e "setTimeout(() => console.log(\'slow done\'), 1200)"' });
    setChecks(repo, [{ name: 'base', cmd: 'node -e "console.log(\'base ok\')"' }]);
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
    const slowConfig = [{ name: 'slow', cmd: 'node -e "setTimeout(() => console.log(\'slow done\'), 1200)"' }];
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
