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

test('AC-3 主根其它月份已有同名一致归档与相同 journal 条目时，不重复写入、不报错且正常清理', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'crossmonth', { merge: true });
    const arc = wtArchive(task.wt, task.id);
    const jr = wtJournal(task.wt);
    const otherMonth = arc.month === '2026-08' ? '2026-07' : '2026-08';
    // 主工作树在另一月份已有同名且内容一致的归档。
    const otherArchiveRel = `.trail/archive/${otherMonth}/${task.id}`;
    write(repo, `${otherArchiveRel}/placeholder`, '');
    fs.rmSync(path.join(repo, ...otherArchiveRel.split('/')), { recursive: true, force: true });
    fs.cpSync(arc.dir, path.join(repo, ...otherArchiveRel.split('/')), { recursive: true });
    const otherArchiveSnap = snapshotDir(path.join(repo, ...otherArchiveRel.split('/')));
    // 主工作树另一月份的 journal 已有完全相同的任务条目。
    const srcJournalText = fs.readFileSync(jr.abs, 'utf8');
    const entry = journalEntries(srcJournalText)[0];
    const otherJournalRel = `.trail/journal/${otherMonth}.md`;
    write(repo, otherJournalRel, `# Trail Journal · ${otherMonth}\n\n${entry}\n`);
    const otherJournalAbs = path.join(repo, ...otherJournalRel.split('/'));
    const otherJournalBefore = fs.readFileSync(otherJournalAbs);

    const dry = runTrail(repo, ['cleanup', '--dry-run']);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /记录已在主工作树且内容一致，无需写入/);
    assert.ok(fs.existsSync(task.wt), 'dry-run 不删 worktree');

    const r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已清理/);
    assert.equal(fs.existsSync(task.wt), false, '一致时应允许清理 worktree');
    assert.deepEqual(snapshotDir(path.join(repo, ...otherArchiveRel.split('/'))), otherArchiveSnap, '已有一致归档不应被改写');
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'archive', arc.month, task.id)), false, '不应在源月份重复创建同名归档');
    assert.ok(fs.readFileSync(otherJournalAbs).equals(otherJournalBefore), '已有相同条目的 journal 不应被改写');
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'journal', jr.file)), false, '不应在源月份重复创建 journal 文件');

    const again = runTrail(repo, ['cleanup']);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /没有已注册的/);
  } finally {
    cleanup(repo);
  }
});
