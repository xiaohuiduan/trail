import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, runTrail, git, write, read, exists, KIT } from './helpers.mjs';
import { envFor, makeBase, commitAll, writeScripts, setChecks, newSourceTask } from './merge-dedupe-status.helpers.mjs';

test('M1 --continue 只重验候选：不重复已通过的合并前基线；失败后状态候选/错误/冲突陈旧信息被清理', () => {
  const repo = makeBase();
  try {
    writeScripts(repo, {
      'check-base': 'node --check src/app.js',
      'slow-check': 'node -e "setTimeout(() => console.log(\'slow ok\'), 1500)"',
    });
    setChecks(repo, [{ name: 'base', cmd: 'node --check src/app.js', timeoutMs: 600000 }]);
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
