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

test('AC-1/2/3 真实忽略规则：close 后记录只在 worktree；dry-run 只读；cleanup 完整迁回主根且幂等', () => {
  const repo = initRepo();
  try {
    const good = newWorktreeTask(repo, 'good', { merge: true });
    const arc = wtArchive(good.wt, good.id);
    const jr = wtJournal(good.wt);

    // close 后记录只在 worktree；普通 Git 合并不会带主根归档/journal（被 ignore 忽略）。
    assert.ok(fs.existsSync(arc.dir), 'worktree 中应有归档');
    assert.ok(fs.existsSync(jr.abs), 'worktree 中应有 journal');
    const mainArchiveDir = path.join(repo, '.trail', 'archive', arc.month, good.id);
    assert.equal(fs.existsSync(mainArchiveDir), false, '合并后主根不应自动出现被忽略的归档');
    const mainJournalAbs = path.join(repo, '.trail', 'journal', jr.file);
    assert.ok(
      !fs.existsSync(mainJournalAbs) || !fs.readFileSync(mainJournalAbs, 'utf8').includes(good.id),
      '主根 journal 不应已有该任务条目',
    );

    // 归档里加中文文件名、二进制/CRLF 字节，验证逐文件原样复制。
    const extraAbs = path.join(arc.dir, 'logs', '中文 记录.txt');
    fs.mkdirSync(path.dirname(extraAbs), { recursive: true });
    fs.writeFileSync(extraAbs, Buffer.from('中文记录\r\nline2\r\n', 'utf8'));
    const archiveSnap = snapshotDir(arc.dir);
    const archiveRootBefore = snapshotIfExists(path.join(repo, '.trail', 'archive'));
    const journalRootBefore = snapshotIfExists(path.join(repo, '.trail', 'journal'));

    // status / doctor 只读：不得创建或改写主根归档、journal。
    const status = runTrail(repo, ['status']);
    assert.equal(status.status, 0, status.stdout + status.stderr);
    assert.match(status.stdout, /可清理 worktree/);
    const doctor = runTrail(repo, ['doctor']);
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /可清理 worktree/);

    // dry-run：列出将迁移的记录与将清理项；不写主根、不删 worktree/分支/元数据。
    const dry = runTrail(repo, ['cleanup', '--dry-run']);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /dry-run/);
    assert.match(dry.stdout, /将清理/);
    assert.ok(dry.stdout.includes(good.rel), dry.stdout);
    assert.ok(dry.stdout.includes('trail/good'), dry.stdout);
    assert.match(dry.stdout, /将保留归档/);
    assert.ok(dry.stdout.includes(`.trail/archive/${arc.month}/${good.id}`), dry.stdout);
    assert.match(dry.stdout, /将保留 journal/);
    assert.ok(dry.stdout.includes(`.trail/journal/${jr.file}`), dry.stdout);
    assert.ok(fs.existsSync(good.wt), 'dry-run 不删除 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/good']).stdout.includes('trail/good'), 'dry-run 不删除分支');
    assert.ok(
      git(repo, ['worktree', 'list', '--porcelain']).stdout.replace(/\\/g, '/').includes(good.wt.replace(/\\/g, '/')),
      'dry-run 不删除 worktree 元数据',
    );
    assert.deepEqual(snapshotIfExists(path.join(repo, '.trail', 'archive')), archiveRootBefore, 'status/doctor/dry-run 不得写主根归档');
    assert.deepEqual(snapshotIfExists(path.join(repo, '.trail', 'journal')), journalRootBefore, 'status/doctor/dry-run 不得写主根 journal');
    assert.equal(fs.existsSync(mainArchiveDir), false, 'dry-run 不得复制归档');
    assert.ok(!fs.existsSync(mainJournalAbs), 'dry-run 不得创建主根 journal');

    // 真实 cleanup：保留记录后删除 worktree、分支与元数据。
    const r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已清理/);
    assert.ok(r.stdout.includes(good.rel) && r.stdout.includes('trail/good'), r.stdout);
    assert.match(r.stdout, /保留/);
    assert.equal(fs.existsSync(good.wt), false, 'worktree 目录应删除');
    assert.equal(git(repo, ['branch', '--list', 'trail/good']).stdout.trim(), '', '分支应删除');
    assert.ok(
      !git(repo, ['worktree', 'list', '--porcelain']).stdout.replace(/\\/g, '/').includes(good.wt.replace(/\\/g, '/')),
      'worktree 元数据应移除',
    );

    assert.ok(fs.existsSync(mainArchiveDir), '主根应有完整归档');
    assert.deepEqual(snapshotDir(mainArchiveDir), archiveSnap, '归档逐文件内容应与清理前 worktree 一致');
    const mainJournal = fs.readFileSync(mainJournalAbs, 'utf8');
    assert.ok(mainJournal.includes(`· ${good.id} ·`), '主根 journal 应包含该任务条目');
    assert.ok(mainJournal.includes('cleanup records fixture'), '主根 journal 应保留条目正文与元信息');
    assert.equal(journalEntries(mainJournal).length, 1, '应只追加 1 条 journal 条目');

    // 清理后只读命令能读取归档和 journal。
    const statusAfter = runTrail(repo, ['status']);
    assert.equal(statusAfter.status, 0, statusAfter.stdout + statusAfter.stderr);
    assert.match(statusAfter.stdout, /最近归档/);
    assert.ok(statusAfter.stdout.includes(good.id), statusAfter.stdout);
    const recall = runTrail(repo, ['recall', 'cleanup fixture', '--scope', 'trail']);
    assert.equal(recall.status, 0, recall.stdout + recall.stderr);
    assert.ok(recall.stdout.includes('.trail/archive/'), recall.stdout);
    assert.ok(recall.stdout.includes('.trail/journal/'), recall.stdout);

    // 再次 cleanup 幂等：没有候选/未找到，不产生新写入或重复条目。
    const journalAfter = fs.readFileSync(mainJournalAbs, 'utf8');
    const again = runTrail(repo, ['cleanup']);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /没有已注册的/);
    const againNamed = runTrail(repo, ['cleanup', 'good']);
    assert.equal(againNamed.status, 0, againNamed.stdout + againNamed.stderr);
    assert.match(againNamed.stdout, /未找到已注册的 Trail worktree/);
    assert.equal(fs.readFileSync(mainJournalAbs, 'utf8'), journalAfter, '重复 cleanup 不得重复追加 journal');
    assert.deepEqual(snapshotDir(mainArchiveDir), archiveSnap, '重复 cleanup 不得改写归档');
  } finally {
    cleanup(repo);
  }
});
