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

test('AC-3 多归档/多月份 journal：保留主根原有记录与无结尾换行文件，只追加缺失条目', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'multi', { merge: true });
    const arc = wtArchive(task.wt, task.id);
    const jr = wtJournal(task.wt);
    const curMonth = jr.month;
    // 选取与当前月不同的旧月份，保证主根预置文件不受 worktree 当前月写入影响。
    const candidates = ['2026-11', '2026-10', '2026-09', '2025-03', '2025-04', '2025-05'].filter((m) => m !== curMonth);
    const oldMonth = candidates.find((m) => m >= '2026-09');
    const legacyMonth = candidates.find((m) => m <= '2025-05');

    // 主根原有其它任务归档与无结尾换行的 journal。
    const oldId = `${oldMonth}-01-old-task`;
    const oldArchiveRel = `.trail/archive/${oldMonth}/${oldId}`;
    write(repo, `${oldArchiveRel}/state.md`, `---\nid: "${oldId}"\ntitle: "主根原有任务"\nstatus: "archived"\nfinished_at: "2026-11-11T10:00:00+08:00"\n---\n\n# 状态：主根原有任务\n`);
    write(repo, `${oldArchiveRel}/logs/old.txt`, 'old log\n');
    const oldJournalRel = `.trail/journal/${oldMonth}.md`;
    const oldJournal = `# Trail Journal · ${oldMonth}\n\n## ${oldMonth}-01 · ${oldId} · 主根原有任务\n\n- 做了什么：主根原有内容，不可改动。\n- 尾行无换行`;
    write(repo, oldJournalRel, oldJournal);
    const oldJournalAbs = path.join(repo, ...oldJournalRel.split('/'));
    const oldJournalBytes = fs.readFileSync(oldJournalAbs);
    const oldArchiveSnap = snapshotDir(path.join(repo, ...oldArchiveRel.split('/')));

    // 主根当前月 journal 已有其它条目且无结尾换行。
    const curJournalRel = `.trail/journal/${jr.file}`;
    const curUnrelated = `# Trail Journal · ${curMonth}\n\n## ${curMonth}-01 · ${curMonth}-01-unrelated · 已有条目\n\n- 原有内容：不动`;
    write(repo, curJournalRel, curUnrelated);
    const curJournalAbs = path.join(repo, ...curJournalRel.split('/'));

    // worktree 中另有历史遗留的旧月份归档与 journal（不限于当前 slug）。
    const legacyId = `${legacyMonth}-01-legacy-task`;
    const legacyArchiveRel = `.trail/archive/${legacyMonth}/${legacyId}`;
    write(task.wt, `${legacyArchiveRel}/state.md`, `---\nid: "${legacyId}"\ntitle: "遗留归档"\nstatus: "archived"\nfinished_at: "2025-03-01T10:00:00+08:00"\n---\n\n# 状态：遗留归档\n`);
    write(task.wt, `${legacyArchiveRel}/logs/note.txt`, 'legacy log\n');
    const legacyJournalEntry = `## ${legacyMonth}-01 · ${legacyId} · 遗留归档\n\n- 做了什么：来自 worktree 的旧月份条目\n`;
    write(
      task.wt,
      `.trail/journal/${legacyMonth}.md`,
      `# Trail Journal · ${legacyMonth}\n\n> 按时间追加的短记录。查提交用任务 ID：\`git log --grep <id>\`；全文检索用 \`trail recall <词>\`。\n\n${legacyJournalEntry}`,
    );

    // dry-run 应列出两个月份/归档的迁移计划，且不创建主根目标。
    const dry = runTrail(repo, ['cleanup', '--dry-run']);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.ok(dry.stdout.includes(`.trail/archive/${legacyMonth}/${legacyId}`), dry.stdout);
    assert.ok(dry.stdout.includes(`.trail/journal/${legacyMonth}.md`), dry.stdout);
    assert.ok(dry.stdout.includes(`.trail/archive/${arc.month}/${task.id}`), dry.stdout);
    assert.ok(dry.stdout.includes(`.trail/journal/${jr.file}`), dry.stdout);
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'archive', legacyMonth)), false, 'dry-run 不创建旧月份归档');
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'journal', `${legacyMonth}.md`)), false, 'dry-run 不创建旧月份 journal');

    const r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(task.wt), false, 'worktree 应被清理');

    // 主根原有归档与 journal 字节不变。
    assert.deepEqual(snapshotDir(path.join(repo, '.trail', 'archive', oldMonth, oldId)), oldArchiveSnap, '主根原有归档不应被改动');
    assert.ok(fs.readFileSync(oldJournalAbs).equals(oldJournalBytes), '主根原有 journal 文件不应被改写');

    // 当前月 journal 保留原有前缀（含无结尾换行），只追加任务条目。
    const curAfter = fs.readFileSync(curJournalAbs, 'utf8');
    assert.ok(curAfter.startsWith(curUnrelated), '主根 journal 原有内容（含无结尾换行）应保留');
    assert.equal((curAfter.match(/# Trail Journal/g) || []).length, 1, '不应重复写 journal 文件头');
    const curEntries = journalEntries(curAfter);
    assert.equal(curEntries.length, 2, `应保留原有条目并追加 1 条：${curEntries.length}`);
    assert.ok(curEntries.some((e) => e.includes(`${curMonth}-01-unrelated`)), '原有其它任务条目应保留');
    assert.equal(curEntries.filter((e) => e.includes(`· ${task.id} ·`)).length, 1, '任务条目只追加一次');

    // 当前月归档与原 worktree 快照一致。
    const mainArchiveDir = path.join(repo, '.trail', 'archive', arc.month, task.id);
    assert.ok(fs.existsSync(mainArchiveDir), '当前月归档应迁移');
    assert.ok(fs.existsSync(path.join(mainArchiveDir, 'state.md')));

    // 旧月份归档与 journal 也一并迁移。
    const mainLegacyArchive = path.join(repo, '.trail', 'archive', legacyMonth, legacyId);
    assert.ok(fs.existsSync(path.join(mainLegacyArchive, 'state.md')), '历史归档应迁移');
    assert.equal(read(repo, `${legacyArchiveRel}/logs/note.txt`), 'legacy log\n');
    const legacyJournalAbs = path.join(repo, '.trail', 'journal', `${legacyMonth}.md`);
    assert.ok(fs.existsSync(legacyJournalAbs), '历史月份 journal 应迁移');
    const legacyText = fs.readFileSync(legacyJournalAbs, 'utf8');
    assert.ok(legacyText.startsWith(`# Trail Journal · ${legacyMonth}`), '新月份 journal 应有标准头');
    const legacyEntries = journalEntries(legacyText);
    assert.equal(legacyEntries.length, 1, '新月份 journal 应只含迁移条目');
    assert.ok(legacyEntries[0].includes(`· ${legacyId} ·`));
    assert.ok(legacyText.includes('来自 worktree 的旧月份条目'));

    // 再次 cleanup 幂等。
    const curFinal = fs.readFileSync(curJournalAbs, 'utf8');
    const again = runTrail(repo, ['cleanup']);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(fs.readFileSync(curJournalAbs, 'utf8'), curFinal, '重复 cleanup 不应改写 journal');
  } finally {
    cleanup(repo);
  }
});
