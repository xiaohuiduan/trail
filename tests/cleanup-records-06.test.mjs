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

test('AC-4 写入失败：归档或 journal 写入失败时回滚、保留 worktree/分支与主根原有记录', () => {
  const repo = initRepo();
  try {
    const a = newWorktreeTask(repo, 'failwrite', { merge: true });
    const aArc = wtArchive(a.wt, a.id);
    const aJr = wtJournal(a.wt);
    const aMainArchiveDir = path.join(repo, '.trail', 'archive', aArc.month, a.id);
    const aMainJournalAbs = path.join(repo, '.trail', 'journal', aJr.file);

    // 1) 归档复制失败：模拟磁盘/IO 错误。归档迁移逐文件复制，不依赖 fs.cpSync。
    const origCopy = fs.copyFileSync;
    let copyCalls = 0;
    fs.copyFileSync = function patchedCopy(...args) {
      const dest = String(args[1] || '').replace(/\\/g, '/');
      if (dest.includes('/.trail/archive/')) {
        copyCalls += 1;
        throw new Error('simulated archive copy failure');
      }
      return origCopy.apply(fs, args);
    };
    let res;
    try {
      res = cleanupTrailWorktrees(repo, {});
    } finally {
      fs.copyFileSync = origCopy;
    }
    assert.equal(copyCalls, 1, '应尝试复制归档');
    assert.equal(res.ok, true);
    let item = res.items.find((i) => i.slug === 'failwrite');
    assert.ok(item, '结果应包含 failwrite');
    assert.equal(item.status, 'failed');
    assert.equal(item.stage, 'records');
    assert.match(item.reason, /失败/);
    assert.match(item.reason, /simulated archive copy failure/);
    assert.ok(fs.existsSync(a.wt), '归档写入失败保留 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/failwrite']).stdout.includes('trail/failwrite'), '归档写入失败保留分支');
    assert.equal(fs.existsSync(aMainArchiveDir), false, '失败后不应留下归档目录');
    assert.equal(fs.existsSync(aMainJournalAbs), false, '归档失败时不应写 journal');
    assert.deepEqual(fs.readdirSync(path.join(repo, '.trail', 'archive')), [], '回滚后不应留下归档月份目录或临时目录');
    assert.deepEqual(fs.readdirSync(path.join(repo, '.trail', 'journal')), [], '回滚后不应留下 journal 文件或临时文件');

    // 去掉故障后用 CLI 清理成功。
    let r = runTrail(repo, ['cleanup', 'failwrite']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(a.wt), false, '故障移除后应清理 worktree');
    assert.ok(fs.existsSync(aMainArchiveDir), '故障移除后应写入归档');
    assert.ok(fs.existsSync(aMainJournalAbs), '故障移除后应写入 journal');

    // 2) journal 写入失败：归档已复制后回滚归档，journal 保持原样。
    const b = newWorktreeTask(repo, 'failjournal', { merge: true });
    const bArc = wtArchive(b.wt, b.id);
    const bJr = wtJournal(b.wt);
    const bMainArchiveDir = path.join(repo, '.trail', 'archive', bArc.month, b.id);
    const bMainJournalAbs = path.join(repo, '.trail', 'journal', bJr.file);
    const journalBefore = fs.readFileSync(bMainJournalAbs);
    assert.ok(journalBefore.toString('utf8').includes(a.id), '主根 journal 应已有上一任务条目');

    const origRename = fs.renameSync;
    let renameBlocked = 0;
    fs.renameSync = function patchedRename(from, to) {
      const toNorm = String(to).replace(/\\/g, '/');
      if (toNorm.endsWith(`/.trail/journal/${bJr.file}`)) {
        renameBlocked += 1;
        throw new Error('simulated journal write failure');
      }
      return origRename.call(fs, from, to);
    };
    try {
      res = cleanupTrailWorktrees(repo, {});
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(renameBlocked, 1, '应尝试写入 journal');
    assert.equal(res.ok, true);
    item = res.items.find((i) => i.slug === 'failjournal');
    assert.ok(item, '结果应包含 failjournal');
    assert.equal(item.status, 'failed');
    assert.equal(item.stage, 'records');
    assert.match(item.reason, /失败/);
    assert.match(item.reason, /simulated journal write failure/);
    assert.ok(fs.existsSync(b.wt), 'journal 写入失败保留 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/failjournal']).stdout.includes('trail/failjournal'), 'journal 写入失败保留分支');
    assert.equal(fs.existsSync(bMainArchiveDir), false, 'journal 写入失败应回滚已复制的归档');
    assert.ok(fs.readFileSync(bMainJournalAbs).equals(journalBefore), 'journal 写入失败后主根 journal 应保持原字节');
    const monthEntries = fs.readdirSync(path.join(repo, '.trail', 'archive', bArc.month));
    assert.deepEqual(monthEntries.sort(), [a.id].sort(), '归档月份目录只应保留原有任务，不留下临时/失败目标');
    const journalEntriesOnDisk = fs.readdirSync(path.join(repo, '.trail', 'journal')).sort();
    assert.deepEqual(journalEntriesOnDisk, [aJr.file], 'journal 目录不应留下临时文件');

    // 去掉故障后清理成功，原记录不被改写，新条目只追加。
    r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(b.wt), false, '故障移除后应清理 worktree');
    assert.ok(fs.existsSync(bMainArchiveDir), '故障移除后应写入归档');
    const journalAfter = fs.readFileSync(bMainJournalAbs, 'utf8');
    assert.ok(journalAfter.includes(`· ${b.id} ·`), '应追加失败任务条目');
    assert.ok(journalAfter.includes(`· ${a.id} ·`), '原有任务条目应保留');
    assert.equal(journalEntries(journalAfter).filter((e) => e.includes(`· ${b.id} ·`)).length, 1, 'B 的 journal 条目只出现一次');
  } finally {
    cleanup(repo);
  }
});
