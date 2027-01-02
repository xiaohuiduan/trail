import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, runTrail, git, write, read, exists, KIT } from './helpers.mjs';
import { envFor, makeBase, commitAll, writeScripts, setChecks, newSourceTask } from './merge-dedupe-status.helpers.mjs';

test('M1 冲突后 --continue：进入候选检查前同步 candidateSha、清旧 error/conflictFiles；状态显示实际候选', () => {
  const repo = makeBase();
  const snapFile = path.join(os.tmpdir(), `trail-merge-status-snap-${process.pid}-${Date.now()}.json`);
  try {
    // 基线检查脚本在检查运行期间把合并 state.json 原样复制到隔离区外的快照（命令行 --status 读的
    // 就是这份状态；merge 命令只能在主工作树运行，不能在隔离区里调用），然后睡 1.2 秒并通过。
    // 基线阶段也会写一次（那时 candidateSha 为空），候选检查阶段覆盖为最新快照；快照写在隔离区外，
    // 避免检查在候选里留下未提交文件被误判为“检查改动隔离区”。
    if (fs.existsSync(snapFile)) fs.unlinkSync(snapFile);
    const snapForShell = snapFile.replace(/\\/g, '/');
    writeScripts(repo, {
      'check-base': `node -e "const fs=require('fs'),path=require('path');try{fs.copyFileSync(path.resolve('..','state.json'),'${snapForShell}')}catch{};setTimeout(()=>console.log('base ok'),1200)"`,
    });
    setChecks(repo, [{ name: 'base', cmd: `node -e "const fs=require('fs'),path=require('path');try{fs.copyFileSync(path.resolve('..','state.json'),'${snapForShell}')}catch{};setTimeout(()=>console.log('base ok'),1200)"` }]);
    commitAll(repo, 'chore: base');
    const source = newSourceTask(repo, 'clash2', {
      extraCommits: [{ path: 'src/shared.js', content: 'export const value = "from-source";\n' }],
    });
    write(repo, 'src/shared.js', 'export const value = "from-main";\n');
    commitAll(repo, 'feat: main side change');
    const onto = git(repo, ['rev-parse', 'main']).stdout.trim();
    // 冲突前先让候选的基线快照不覆盖：本次冲突发生在试合并阶段（候选检查还没开始）。
    let r = runTrail(repo, ['merge', 'clash2'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /合并停在隔离 worktree 的冲突/);
    let st = JSON.parse(runTrail(repo, ['merge', 'clash2', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'conflict');
    assert.deepEqual(st.conflictFiles, ['src/shared.js']);
    assert.match(st.error, /试合并出现文本冲突/);
    const cand = path.join(repo, '.git', 'trail-merge', 'worktree');
    // 清掉基线阶段留下的快照，确保读到的是候选检查期间的。
    if (fs.existsSync(snapFile)) fs.unlinkSync(snapFile);
    // 解决冲突并提交。
    write(cand, 'src/shared.js', 'export const value = "merged";\n');
    git(cand, ['add', '-A']);
    git(cand, ['commit', '--no-edit']);
    const head = git(cand, ['rev-parse', 'HEAD']).stdout.trim();
    r = runTrail(repo, ['merge', 'clash2', '--continue'], { env: envFor('main'), allowFail: true });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[recheck\]/);
    assert.doesNotMatch(r.stdout, /\[baseline\]/, '--continue 不重复已通过的合并前基线');
    assert.ok(fs.existsSync(snapFile), '候选检查期间应能读到状态快照');
    const during = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
    assert.equal(during.status, 'checking');
    assert.equal(during.phase, 'post');
    assert.equal(during.candidateSha, head, '检查期间 candidateSha 已是正在检查的候选');
    assert.deepEqual(during.conflictFiles, [], '旧冲突文件已清空');
    assert.equal(during.error, '', '旧冲突 error 已清空');
    assert.equal(during.runs.some((x) => x.stage === 'post-merge'), false, '冲突后 --continue 用 recheck 阶段');
    // 成功后状态。
    st = JSON.parse(runTrail(repo, ['merge', 'clash2', '--status', '--json']).stdout).state;
    assert.equal(st.status, 'merged');
    assert.equal(st.candidateSha, head);
    assert.deepEqual(st.conflictFiles, []);
    assert.equal(st.error, '');
    assert.equal(git(repo, ['rev-parse', 'main']).stdout.trim(), head);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', onto, head], { allowFail: true }).status, 0);
    assert.match(read(repo, 'src/shared.js'), /merged/);
  } finally {
    cleanup(repo);
  }
});
