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

test('AC-4 归档迁移逐文件复制：fs.cpSync 不可用或抛错时仍能清理含子目录的归档', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'cpunsupported', { merge: true });
    const arc = wtArchive(task.wt, task.id);
    // 归档里有嵌套子目录（真实场景的 logs/*.log）：Node 24.12 在 Windows 上 cpSync 这类目录会快速失败。
    fs.mkdirSync(path.join(arc.dir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(arc.dir, 'logs', 'check-1.log'), 'first log\n', 'utf8');
    fs.writeFileSync(path.join(arc.dir, 'extra.md'), 'extra\n', 'utf8');
    const jr = wtJournal(task.wt);

    const origCp = fs.cpSync;
    let cpCalls = 0;
    fs.cpSync = function patchedCp() {
      cpCalls += 1;
      throw new Error('simulated cpSync crash');
    };
    let res;
    try {
      res = cleanupTrailWorktrees(repo, {});
    } finally {
      fs.cpSync = origCp;
    }
    assert.equal(cpCalls, 0, '归档迁移不应调用 fs.cpSync');
    assert.equal(res.ok, true);
    const item = res.items.find((i) => i.slug === 'cpunsupported');
    assert.ok(item, '结果应包含 cpunsupported');
    assert.equal(item.status, 'removed', item.reason);
    assert.equal(fs.existsSync(task.wt), false, '清理成功应删除 worktree');
    const copiedArchive = path.join(repo, '.trail', 'archive', arc.month, task.id);
    assert.ok(fs.existsSync(path.join(copiedArchive, 'logs', 'check-1.log')), '子目录日志应被复制');
    assert.equal(fs.readFileSync(path.join(copiedArchive, 'logs', 'check-1.log'), 'utf8'), 'first log\n');
    assert.ok(fs.existsSync(path.join(copiedArchive, 'extra.md')), '普通文件应被复制');
    const journal = fs.readFileSync(path.join(repo, '.trail', 'journal', jr.file), 'utf8');
    assert.ok(journal.includes(`· ${task.id} ·`), 'journal 条目应被追加');
    const cleanupSrc = fs.readFileSync(path.join(KIT, '.trail', 'lib', 'cleanup-records.mjs'), 'utf8');
    assert.doesNotMatch(cleanupSrc, /fs\.cpSync\s*\(/, '清理模块不应再调用 fs.cpSync');
  } finally {
    cleanup(repo);
  }
});
