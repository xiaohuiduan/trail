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

test('AC-4 journal 冲突：同任务已有不同正文时拒绝追加并保留 worktree/分支，解决后正常迁移', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'jconflict', { merge: true });
    const arc = wtArchive(task.wt, task.id);
    const jr = wtJournal(task.wt);
    const mainJournalRel = `.trail/journal/${jr.file}`;
    const conflictText = `# Trail Journal · ${jr.month}\n\n## ${jr.month}-01 · ${task.id} · 主根旧标题\n\n- 做了什么：主工作树里已有不同正文，不得覆盖。\n`;
    write(repo, mainJournalRel, conflictText);
    const mainJournalAbs = path.join(repo, ...mainJournalRel.split('/'));
    const before = fs.readFileSync(mainJournalAbs);

    // dry-run 也只报告冲突，不写主根、不删 worktree。
    const dry = runTrail(repo, ['cleanup', '--dry-run'], { allowFail: true });
    assert.equal(dry.status, 1, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /失败/);
    assert.match(dry.stdout, /冲突/);
    assert.ok(fs.existsSync(task.wt), 'dry-run 冲突不删 worktree');

    const r = runTrail(repo, ['cleanup'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /失败/);
    assert.match(r.stdout, /journal/);
    assert.ok(r.stdout.includes(task.id) || r.stdout.includes(jr.month), r.stdout);
    assert.match(r.stdout, /不同条目|冲突/);
    assert.ok(fs.existsSync(task.wt), 'journal 冲突不删 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/jconflict']).stdout.includes('trail/jconflict'), 'journal 冲突不删分支');
    assert.ok(fs.readFileSync(mainJournalAbs).equals(before), 'journal 冲突不改主根文件');
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'archive', arc.month, task.id)), false, '整体失败时不得部分迁移归档');
    assert.ok(!fs.existsSync(path.join(repo, '.trail', 'archive', arc.month)) || fs.readdirSync(path.join(repo, '.trail', 'archive', arc.month)).length === 0, '失败时不应留下归档写入');

    // 解决冲突（移除主根冲突条目）后可正常迁移。
    fs.unlinkSync(mainJournalAbs);
    const ok = runTrail(repo, ['cleanup']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /已清理/);
    assert.equal(fs.existsSync(task.wt), false, '解决冲突后清理 worktree');
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'archive', arc.month, task.id)), '解决冲突后迁移归档');
    const after = fs.readFileSync(mainJournalAbs, 'utf8');
    assert.ok(after.includes(`· ${task.id} ·`));
    assert.ok(!after.includes('主工作树里已有不同正文'), '不应带入主根冲突正文');
  } finally {
    cleanup(repo);
  }
});
