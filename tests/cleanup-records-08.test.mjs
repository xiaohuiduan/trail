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

test('AC-4 损坏/不可读的 worktree 记录不能误删 worktree；help 说明保留与冲突行为', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'badjournal', { merge: true });
    const arc = wtArchive(task.wt, task.id);
    const jr = wtJournal(task.wt);
    // 在 worktree 的 journal 目录里放一个目录（无法按月份文件读取），模拟损坏记录。
    const badDir = path.join(task.wt, '.trail', 'journal', '2025-04.md');
    fs.mkdirSync(badDir, { recursive: true });
    const mainArchiveBefore = snapshotIfExists(path.join(repo, '.trail', 'archive'));
    const mainJournalBefore = snapshotIfExists(path.join(repo, '.trail', 'journal'));

    const r = runTrail(repo, ['cleanup'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /失败/);
    assert.ok(r.stdout.includes('2025-04.md'), r.stdout);
    assert.match(r.stdout, /无法安全迁移|无法读取/);
    assert.ok(fs.existsSync(task.wt), '记录损坏时不能误删 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/badjournal']).stdout.includes('trail/badjournal'), '记录损坏时不能删分支');
    assert.deepEqual(snapshotIfExists(path.join(repo, '.trail', 'archive')), mainArchiveBefore, '记录损坏时不得写主根归档');
    assert.deepEqual(snapshotIfExists(path.join(repo, '.trail', 'journal')), mainJournalBefore, '记录损坏时不得写主根 journal');
    assert.ok(!fs.existsSync(path.join(repo, '.trail', 'archive', arc.month, task.id)), '不得部分迁移归档');

    // 移除损坏目录后正常清理（journal 文件仍有有效条目）。
    fs.rmdirSync(badDir);
    const ok = runTrail(repo, ['cleanup']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(fs.existsSync(task.wt), false);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'archive', arc.month, task.id)));
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'journal', jr.file)));

    // help 说明先保留归档/journal，并说明冲突/写入失败保留 worktree/分支、不提供强制删除。
    const help = runTrail(repo, ['cleanup', '--help']);
    assert.equal(help.status, 0, help.stdout + help.stderr);
    assert.match(help.stdout, /cleanup \[--dry-run\] \[slug\.\.\.\]/);
    assert.match(help.stdout, /保留/);
    assert.match(help.stdout, /归档/);
    assert.match(help.stdout, /journal/);
    assert.match(help.stdout, /冲突/);
    assert.match(help.stdout, /不提供强制删除/);
    assert.doesNotMatch(help.stdout, /不删归档\/journal\/任务记录/);
  } finally {
    cleanup(repo);
  }
});
