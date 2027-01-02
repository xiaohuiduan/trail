import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  KIT,
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  git,
  write,
  read,
  exists,
  activeTaskId,
} from './helpers.mjs';
import { cleanupTrailWorktrees } from '../.trail/lib/cleanup.mjs';
import { initRepo, newWorktreeTask, wtArchive, wtJournal, snapshotDir, snapshotIfExists, journalEntries } from './cleanup-records.helpers.mjs';

test('AC-4 归档冲突：dry-run/cleanup 不覆盖、不追加 journal、不删 worktree/分支；内容一致时正常清理且不重复写入', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'conflict', { merge: true });
    const arc = wtArchive(task.wt, task.id);
    const jr = wtJournal(task.wt);
    const mainArchiveDir = path.join(repo, '.trail', 'archive', arc.month, task.id);
    // 主根已有同名但内容不同的归档。
    fs.mkdirSync(mainArchiveDir, { recursive: true });
    fs.writeFileSync(path.join(mainArchiveDir, 'state.md'), '# 主工作树已有不同归档\n', 'utf8');
    const mainArchiveSnap = snapshotDir(mainArchiveDir);
    const mainJournalAbs = path.join(repo, '.trail', 'journal', jr.file);
    assert.equal(fs.existsSync(mainJournalAbs), false, '夹具中主根不应已有该月 journal');

    // dry-run：报告冲突、退出 1、不写不删。
    const dry = runTrail(repo, ['cleanup', '--dry-run'], { allowFail: true });
    assert.equal(dry.status, 1, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /失败/);
    assert.ok(dry.stdout.includes(task.slug) || dry.stdout.includes(task.id), dry.stdout);
    assert.match(dry.stdout, /归档/);
    assert.match(dry.stdout, /冲突/);
    assert.ok(fs.existsSync(task.wt), 'dry-run 冲突不删 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/conflict']).stdout.includes('trail/conflict'));
    assert.deepEqual(snapshotDir(mainArchiveDir), mainArchiveSnap, '冲突不覆盖主根归档');
    assert.equal(fs.existsSync(mainJournalAbs), false, '冲突时不写主根 journal');

    // 真实 cleanup：报告冲突、退出 1、保留 worktree 与分支、不改主根记录。
    let r = runTrail(repo, ['cleanup'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /失败/);
    assert.match(r.stdout, /冲突/);
    assert.ok(r.stdout.includes(arc.month) && r.stdout.includes(task.id), r.stdout);
    assert.ok(fs.existsSync(task.wt), '归档冲突不删 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/conflict']).stdout.includes('trail/conflict'), '归档冲突不删分支');
    assert.ok(git(repo, ['worktree', 'list', '--porcelain']).stdout.replace(/\\/g, '/').includes(task.wt.replace(/\\/g, '/')), '归档冲突保留 worktree 元数据');
    assert.deepEqual(snapshotDir(mainArchiveDir), mainArchiveSnap, '冲突不改主根归档');
    assert.equal(fs.existsSync(mainJournalAbs), false, '冲突时不追加 journal');
    const leftovers = fs.readdirSync(path.join(repo, '.trail', 'archive', arc.month)).filter((n) => n !== task.id);
    assert.deepEqual(leftovers, [], '冲突不应留下临时目录');

    // 把主根同名归档变成与 worktree 内容完全一致：cleanup 应成功、不重复写入、不报错。
    fs.rmSync(mainArchiveDir, { recursive: true, force: true });
    fs.cpSync(arc.dir, mainArchiveDir, { recursive: true });
    const identicalSnap = snapshotDir(mainArchiveDir);
    r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已清理/);
    assert.equal(fs.existsSync(task.wt), false, '内容一致时允许清理 worktree');
    assert.equal(git(repo, ['branch', '--list', 'trail/conflict']).stdout.trim(), '', '内容一致时允许删除分支');
    assert.deepEqual(snapshotDir(mainArchiveDir), identicalSnap, '一致归档不应被重复写入或改写');
    const journal = fs.readFileSync(mainJournalAbs, 'utf8');
    assert.equal(journalEntries(journal).filter((e) => e.includes(`· ${task.id} ·`)).length, 1, 'journal 条目应只写入一次');

    // 再次 cleanup 幂等。
    r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(mainJournalAbs, 'utf8'), journal, '重复 cleanup 不改 journal');
    assert.deepEqual(snapshotDir(mainArchiveDir), identicalSnap, '重复 cleanup 不改归档');
  } finally {
    cleanup(repo);
  }
});
