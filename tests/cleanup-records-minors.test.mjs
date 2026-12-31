import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KIT,
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  git,
  write,
  activeTaskId,
} from './helpers.mjs';
import { cleanupTrailWorktrees } from '../.trail/lib/cleanup.mjs';
import {
  planCleanupRecords,
  applyCleanupRecords,
  splitJournalEntries,
  composeJournalText,
} from '../.trail/lib/cleanup-records.mjs';
import { writeTextAtomic } from '../.trail/lib/util.mjs';

const envFor = (slug) => ({ TRAIL_SESSION_ID: `cleanup-minors-session-${slug}` });
const IGNORE_RULES = ['.trail/journal/', '.trail/archive/', '.trail/tasks/', '.trail/imported/', '.trail/NOW.md', ''].join('\n');

function initRepo() {
  const repo = makeRepo();
  write(repo, '.gitignore', IGNORE_RULES);
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  const st = git(repo, ['status', '--porcelain']);
  assert.equal(st.stdout.trim(), '', `夹具安装后应干净：\n${st.stdout}`);
  return repo;
}

function newWorktreeTask(repo, slug) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} 记录清理测试`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  write(wt, `files/${slug}.txt`, `${slug} payload\n`);
  r = runTrail(wt, ['close', id, '--force', '--reason', 'cleanup records fixture', '--type', 'chore'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const m = git(repo, ['merge', '--no-edit', `trail/${slug}`]);
  assert.equal(m.status, 0, `合并 trail/${slug} 失败：\n${m.stdout}\n${m.stderr}`);
  return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
}

function wtArchive(wt, id) {
  const root = path.join(wt, '.trail', 'archive');
  for (const m of fs.readdirSync(root, { withFileTypes: true })) {
    if (!m.isDirectory()) continue;
    const dir = path.join(root, m.name, id);
    if (fs.existsSync(dir)) return { month: m.name, dir };
  }
  throw new Error(`worktree 中找不到任务 ${id} 的归档`);
}

function wtJournal(wt) {
  const dir = path.join(wt, '.trail', 'journal');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.md$/.test(f));
  assert.equal(files.length, 1, `worktree journal 应只有一个月份文件：${files.join(', ')}`);
  return { file: files[0], month: files[0].slice(0, 7), abs: path.join(dir, files[0]) };
}

function openMainJournal(repo, file) {
  const abs = path.join(repo, '.trail', 'journal', file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return abs;
}

test('AC-1 writeTextAtomic 写/改名失败不留临时文件；cleanup 写 journal 失败回滚归档并保留 worktree', () => {
  // 1) 直接验证 writeTextAtomic：临时文件名点开头；写阶段、改名阶段失败都清理临时文件。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-atomic-minor-'));
  const target = path.join(dir, '2026-12.md');
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  try {
    let seenTmp = null;
    fs.writeFileSync = function patchedWrite(p, ...args) {
      seenTmp = String(p);
      origWrite.call(fs, p, 'partial', 'utf8');
      throw new Error('simulated tmp write failure');
    };
    assert.throws(() => writeTextAtomic(target, 'new content'), /simulated tmp write failure/);
    fs.writeFileSync = origWrite;
    assert.ok(seenTmp, '应观察写入的临时文件路径');
    assert.ok(path.basename(seenTmp).startsWith('.'), `临时文件应以点开头：${seenTmp}`);
    assert.equal(fs.existsSync(seenTmp), false, '写阶段失败应清理临时文件');
    assert.equal(fs.existsSync(target), false, '写阶段失败不应生成目标文件');
    assert.deepEqual(fs.readdirSync(dir), [], '写阶段失败后目录不应有残留');

    seenTmp = null;
    fs.writeFileSync = function patchedWrite2(p, ...args) {
      seenTmp = String(p);
      return origWrite.call(fs, p, ...args);
    };
    fs.renameSync = function patchedRename() {
      throw new Error('simulated rename failure');
    };
    assert.throws(() => writeTextAtomic(target, 'new content'), /simulated rename failure/);
    fs.renameSync = origRename;
    fs.writeFileSync = origWrite;
    assert.ok(seenTmp && path.basename(seenTmp).startsWith('.'), `临时文件应以点开头：${seenTmp}`);
    assert.equal(fs.existsSync(seenTmp), false, '改名阶段失败应清理临时文件');
    assert.deepEqual(fs.readdirSync(dir), [], '改名阶段失败后目录不应有残留');
  } finally {
    fs.writeFileSync = origWrite;
    fs.renameSync = origRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2) cleanup 层：主根 journal 写临时文件阶段失败 → 报失败、原 journal 不变、归档回滚、worktree/分支保留。
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'wfail');
    const arc = wtArchive(task.wt, task.id);
    const jr = wtJournal(task.wt);
    const mainJournalAbs = openMainJournal(repo, jr.file);
    const prior = `# Trail Journal · ${jr.month}\n\n## ${jr.month}-01 · ${jr.month}-01-prior · 原有\n\n- 原有内容\n`;
    fs.writeFileSync(mainJournalAbs, prior, 'utf8');
    const priorBytes = fs.readFileSync(mainJournalAbs);
    const mainArchiveDir = path.join(repo, '.trail', 'archive', arc.month, task.id);
    let failedWrites = 0;
    fs.writeFileSync = function patchJournalWrite(p, ...args) {
      const norm = String(p).replace(/\\/g, '/');
      if (norm.includes('/.trail/journal/') && path.basename(String(p)).startsWith(`.${jr.file}.tmp-`)) {
        failedWrites += 1;
        throw new Error('simulated journal temp write failure');
      }
      return origWrite.call(fs, p, ...args);
    };
    let res;
    try {
      res = cleanupTrailWorktrees(repo, {});
    } finally {
      fs.writeFileSync = origWrite;
    }
    assert.ok(failedWrites >= 1, '应尝试写主根 journal 临时文件');
    assert.equal(res.ok, true);
    const item = res.items.find((i) => i.slug === 'wfail');
    assert.ok(item, '结果应含 wfail');
    assert.equal(item.status, 'failed');
    assert.equal(item.stage, 'records');
    assert.match(item.reason, /simulated journal temp write failure/);
    assert.ok(fs.existsSync(task.wt), '写失败保留 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/wfail']).stdout.includes('trail/wfail'), '写失败保留分支');
    assert.ok(fs.readFileSync(mainJournalAbs).equals(priorBytes), '写失败不得改动主根 journal 原字节');
    assert.deepEqual(fs.readdirSync(path.join(repo, '.trail', 'journal')), [jr.file], '主根 journal 目录不应残留临时文件');
    assert.equal(fs.existsSync(mainArchiveDir), false, '写失败应回滚本次复制的归档');
    const leftovers = fs.existsSync(path.join(repo, '.trail', 'archive', arc.month))
      ? fs.readdirSync(path.join(repo, '.trail', 'archive', arc.month))
      : [];
    assert.deepEqual(leftovers, [], '归档月份目录不应留下任务目录或临时目录');

    // 故障解除后重试成功。
    const retry = runTrail(repo, ['cleanup', 'wfail']);
    assert.equal(retry.status, 0, retry.stdout + retry.stderr);
    assert.equal(fs.existsSync(task.wt), false);
    assert.ok(fs.existsSync(mainArchiveDir));
  } finally {
    fs.writeFileSync = origWrite;
    cleanup(repo);
  }
});

test('AC-2 迁移保留 journal 条目的原始 CRLF 与尾随空白', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'crlf');
    const jr = wtJournal(task.wt);
    let srcText = fs.readFileSync(jr.abs, 'utf8').replace(/\r\n/g, '\n');
    srcText = srcText.replace(/^(- .*)$/gm, '$1  ');
    srcText = srcText.replace(/\n/g, '\r\n');
    fs.writeFileSync(jr.abs, srcText, 'utf8');
    const headingIdx = srcText.indexOf('## ');
    assert.ok(headingIdx >= 0, '源 journal 应有条目');
    const rawSourceEntry = srcText.slice(headingIdx).replace(/[\r\n]+$/, '');
    assert.ok(rawSourceEntry.includes('\r\n') && rawSourceEntry.includes('  '), '夹具应含 CRLF 与尾随空格');

    const mainJournalAbs = openMainJournal(repo, jr.file);
    const prior = `# Trail Journal · ${jr.month}\n\n## ${jr.month}-01 · ${jr.month}-01-prior · 原有\n\n- 原有内容\n`;
    fs.writeFileSync(mainJournalAbs, prior, 'utf8');

    const r = runTrail(repo, ['cleanup', 'crlf']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(task.wt), false);
    const mainText = fs.readFileSync(mainJournalAbs, 'utf8');
    assert.ok(mainText.startsWith(prior), '主根原有 journal 前缀与顺序应保持');
    assert.ok(mainText.includes(rawSourceEntry), '迁入条目应在字节级保留原始 CRLF 与尾随空格');
    assert.equal((mainText.match(/^## /gm) || []).length, 2, '应只追加一个条目');
    assert.equal((mainText.match(new RegExp(`· ${task.id} ·`, 'g')) || []).length, 1, '任务条目只出现一次');

    // 再次运行幂等，不重复追加。
    const before = fs.readFileSync(mainJournalAbs, 'utf8');
    const again = runTrail(repo, ['cleanup']);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(fs.readFileSync(mainJournalAbs, 'utf8'), before, '再次 cleanup 不应改写 journal');
  } finally {
    cleanup(repo);
  }
});

test('AC-3 忽略旧式 .tmp 临时文件，未知非月份文件仍拒绝清理', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'tmpignore');
    const jr = wtJournal(task.wt);
    const srcArchive = wtArchive(task.wt, task.id);
    const oldTmp = `${jr.file}.tmp-12345-1700000000000`;
    write(task.wt, `.trail/journal/${oldTmp}`, 'partial old temp content\n');
    // 新命名（点开头）残留也应被忽略。
    write(task.wt, `.trail/journal/.${jr.file}.tmp-999-1700000000001`, 'partial dot temp content\n');

    const r = runTrail(repo, ['cleanup', 'tmpignore']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(task.wt), false, '残留临时文件不应阻塞清理');
    const mainArchiveDir = path.join(repo, '.trail', 'archive', srcArchive.month, task.id);
    assert.ok(fs.existsSync(mainArchiveDir), '旧临时文件不影响有效归档迁移');
    const mainJournalDir = path.join(repo, '.trail', 'journal');
    assert.deepEqual(fs.readdirSync(mainJournalDir).sort(), [jr.file], '主根 journal 不应迁入任何临时文件');
    const mainText = fs.readFileSync(path.join(mainJournalDir, jr.file), 'utf8');
    assert.ok(mainText.includes(task.id));
    assert.ok(!mainText.includes('partial old temp content'));
    assert.ok(!mainText.includes('partial dot temp content'));

    // 真正的未知文件（非日期、非临时模式）仍拒绝并保留 worktree/分支。
    const task2 = newWorktreeTask(repo, 'badfile');
    write(task2.wt, '.trail/journal/notes.txt', 'unknown file\n');
    const mainJournalBefore = fs.readFileSync(path.join(mainJournalDir, jr.file));
    const r2 = runTrail(repo, ['cleanup', 'badfile'], { allowFail: true });
    assert.equal(r2.status, 1, r2.stdout + r2.stderr);
    assert.match(r2.stdout, /失败/);
    assert.ok(r2.stdout.includes('notes.txt'), r2.stdout);
    assert.ok(fs.existsSync(task2.wt), '未知文件时不能误删 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/badfile']).stdout.includes('trail/badfile'), '未知文件时不能删分支');
    assert.ok(fs.readFileSync(path.join(mainJournalDir, jr.file)).equals(mainJournalBefore), '未知文件时不得写主根 journal');
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'archive', srcArchive.month, task2.id)), false, '未知文件时不得部分迁移归档');

    // 移除未知文件后可正常清理。
    fs.unlinkSync(path.join(task2.wt, '.trail', 'journal', 'notes.txt'));
    const r3 = runTrail(repo, ['cleanup', 'badfile']);
    assert.equal(r3.status, 0, r3.stdout + r3.stderr);
    assert.equal(fs.existsSync(task2.wt), false);
  } finally {
    cleanup(repo);
  }
});

test('AC-4 主根 journal 为空或仅空白时迁入后补标准文件头且不重复', () => {
  // 纯函数：空与仅空白输入都补一次标准文件头。
  for (const empty of ['', '   \n\t\n']) {
    const out = composeJournalText(empty, '2026-08', [{ text: '## 2026-08-01 · 2026-08-01-demo · 演示\n\n- 做了什么：演示' }]);
    assert.ok(out.startsWith('# Trail Journal · 2026-08'), `应补文件头：${JSON.stringify(empty)}`);
    assert.equal((out.match(/# Trail Journal/g) || []).length, 1, '文件头只应出现一次');
    assert.ok(out.includes('## 2026-08-01 · 2026-08-01-demo · 演示'));
  }

  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'emptymain');
    const jr = wtJournal(task.wt);
    const mainJournalAbs = openMainJournal(repo, jr.file);
    fs.writeFileSync(mainJournalAbs, '', 'utf8');
    const r = runTrail(repo, ['cleanup', 'emptymain']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(task.wt), false);
    const text = fs.readFileSync(mainJournalAbs, 'utf8');
    assert.ok(text.startsWith(`# Trail Journal · ${jr.month}`), '迁入后应补标准文件头');
    assert.equal((text.match(/# Trail Journal/g) || []).length, 1, '文件头只出现一次');
    assert.ok(text.includes(task.id), '应含迁入条目');
    assert.equal((text.match(/^## /gm) || []).length, 1, '应只有一个条目');
  } finally {
    cleanup(repo);
  }
});

test('AC-5 trail-finish 技能恢复原文措辞且技能文档不超字节预算', () => {
  const skillPath = path.join(KIT, '.agents', 'skills', 'trail-finish', 'SKILL.md');
  const finish = fs.readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n');
  for (const phrase of [
    '## 2. journal-entry.md（5 行）',
    '删 HTML 注释占位',
    'commit short hash',
    '（检查与证据已通过并绑定当前范围/代码，需要评审时也已通过）',
  ]) {
    assert.ok(finish.includes(phrase), `trail-finish 应恢复原文措辞：${phrase}`);
  }
  assert.ok(!finish.includes('先保留归档与 journal'), '上一任务为预算新增的措辞应移除，恢复原文');

  const names = ['trail-think', 'trail-build', 'trail-check', 'trail-finish', 'trail-continue', 'trail-resume', 'trail-recall', 'trail-review', 'trail-debug', 'trail-gotchas'];
  let total = 0;
  for (const name of names) {
    const text = fs.readFileSync(path.join(KIT, '.agents', 'skills', name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    total += Buffer.byteLength(text);
  }
  total += Buffer.byteLength(
    fs.readFileSync(path.join(KIT, '.agents', 'skills', 'trail-check', 'references', 'reviewer.md'), 'utf8').replace(/\r\n/g, '\n'),
  );
  assert.ok(total <= 25399, `技能文档总字节 ${total} 应 ≤ 25399`);
});

test('AC-6 apply 写前复查主根全部月份 journal：跨月冲突回滚，跨月一致跳过', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'crosscheck');
    const arc = wtArchive(task.wt, task.id);
    const jr = wtJournal(task.wt);
    const mainJournalAbs = path.join(repo, '.trail', 'journal', jr.file);
    const otherMonth = jr.month === '2026-08' ? '2026-07' : '2026-08';
    const otherRel = `.trail/journal/${otherMonth}.md`;
    const otherAbs = path.join(repo, ...otherRel.split('/'));
    const mainArchiveDir = path.join(repo, '.trail', 'archive', arc.month, task.id);

    // 计划生成时主根还没有其它月份 journal。
    const plan = planCleanupRecords(repo, task.wt);
    assert.equal(plan.ok, true);
    assert.ok(plan.journals.some((j) => j.month === jr.month && j.newEntries.length > 0), '计划应含待追加条目');

    // 计划后、apply 前，另一个进程往主根其它月份写入同任务 ID 但正文不同的条目。
    const conflictText = `# Trail Journal · ${otherMonth}\n\n## ${otherMonth}-01 · ${task.id} · 外部并发冲突\n\n- 做了什么：另一个进程写入的不同正文\n`;
    fs.mkdirSync(path.dirname(otherAbs), { recursive: true });
    fs.writeFileSync(otherAbs, conflictText, 'utf8');
    const conflictBytes = fs.readFileSync(otherAbs);
    const res = applyCleanupRecords(repo, plan);
    assert.equal(res.ok, false, '跨月同任务不同正文应失败');
    const errText = res.errors.join('；');
    assert.ok(errText.includes(task.id), `错误应指出任务 ID：${errText}`);
    assert.ok(errText.includes(otherMonth), `错误应指出冲突月份：${errText}`);
    assert.ok(fs.readFileSync(otherAbs).equals(conflictBytes), '冲突时不得改写主根其它月份 journal');
    assert.equal(fs.existsSync(mainJournalAbs), false, '冲突时不得写入当前月份 journal');
    assert.equal(fs.existsSync(mainArchiveDir), false, '冲突时本次复制的归档应回滚');
    assert.deepEqual(
      fs.readdirSync(path.join(repo, '.trail', 'journal')).sort(),
      [`${otherMonth}.md`],
      'journal 目录不应残留临时文件或当前月份文件',
    );

    // 移除冲突文件，重新生成计划；再在 apply 前写入同任务且正文一致的条目（其它月份）→ 跳过不追加。
    fs.unlinkSync(otherAbs);
    const plan2 = planCleanupRecords(repo, task.wt);
    assert.equal(plan2.ok, true);
    assert.ok(plan2.journals.some((j) => j.month === jr.month && j.newEntries.length > 0), '新计划应仍含待追加条目');
    const srcEntry = splitJournalEntries(fs.readFileSync(jr.abs, 'utf8')).entries[0];
    assert.ok(srcEntry, '源 journal 应有条目');
    const sameText = `# Trail Journal · ${otherMonth}\n\n${srcEntry}\n\n`;
    fs.writeFileSync(otherAbs, sameText, 'utf8');
    const sameBytes = fs.readFileSync(otherAbs);
    const res2 = applyCleanupRecords(repo, plan2);
    assert.equal(res2.ok, true, `跨月正文一致应允许继续：${res2.errors.join('；')}`);
    assert.equal(res2.archivesCopied, 1, '归档应正常复制');
    assert.equal(res2.journalEntriesAppended, 0, '同任务正文一致已在其它月份存在时不应重复追加');
    assert.ok(fs.readFileSync(otherAbs).equals(sameBytes), '其它月份 journal 不应被改写');
    assert.equal(fs.existsSync(mainJournalAbs), false, '不应在当前月份重复创建 journal 文件');
    assert.ok(fs.existsSync(mainArchiveDir), '归档已复制');
  } finally {
    cleanup(repo);
  }
});

test('AC-3 临时文件忽略规则收窄：tmp-backup 文件、tmp-dir 目录、隐藏未知文件拒绝清理；真实临时文件与 .DS_Store 忽略', () => {
  const repo = initRepo();
  try {
    const task = newWorktreeTask(repo, 'tmpguard');
    const jr = wtJournal(task.wt);
    const wtJournalDir = path.join(task.wt, '.trail', 'journal');
    const mainJournalAbs = path.join(repo, '.trail', 'journal', jr.file);
    const arc = wtArchive(task.wt, task.id);
    const mainArchiveDir = path.join(repo, '.trail', 'archive', arc.month, task.id);
    const assertRejected = (label) => {
      const r = runTrail(repo, ['cleanup', 'tmpguard'], { allowFail: true });
      assert.equal(r.status, 1, `${label} 应让 cleanup 失败：\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /失败/, label);
      assert.ok(fs.existsSync(task.wt), `${label} 时不能删除 worktree`);
      assert.ok(git(repo, ['branch', '--list', 'trail/tmpguard']).stdout.includes('trail/tmpguard'), `${label} 时不能删除分支`);
      assert.equal(fs.existsSync(mainJournalAbs), false, `${label} 时不得写主根 journal`);
      assert.equal(fs.existsSync(mainArchiveDir), false, `${label} 时不得部分迁移归档`);
    };

    // 1) 普通备份文件仅共享 `YYYY-MM.md.tmp-` 前缀，不是 Trail 临时文件。
    const backupFile = path.join(wtJournalDir, `${jr.file}.tmp-backup`);
    fs.writeFileSync(backupFile, 'real user backup that is not a Trail temp file\n', 'utf8');
    assertRejected('tmp-backup 文件');
    fs.unlinkSync(backupFile);

    // 2) 同名目录同样不能被忽略。
    const tmpDir = path.join(wtJournalDir, `${jr.file}.tmp-dir`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'keep.md'), 'user data in a tmp-dir\n', 'utf8');
    assertRejected('tmp-dir 目录');
    fs.rmSync(tmpDir, { recursive: true, force: true });

    // 3) 未知的隐藏文件 / 隐藏目录也不得静默跳过。
    const hiddenFile = path.join(wtJournalDir, '.notes');
    fs.writeFileSync(hiddenFile, 'hidden but not a system junk file\n', 'utf8');
    assertRejected('.notes 隐藏文件');
    fs.unlinkSync(hiddenFile);
    const hiddenDir = path.join(wtJournalDir, '.hidden-dir');
    fs.mkdirSync(hiddenDir, { recursive: true });
    fs.writeFileSync(path.join(hiddenDir, 'keep.md'), 'hidden dir data\n', 'utf8');
    assertRejected('.hidden-dir 目录');
    fs.rmSync(hiddenDir, { recursive: true, force: true });

    // 4) 真实 Trail 临时残留（旧非点命名/新点命名）与系统垃圾文件被忽略，清理正常完成。
    fs.writeFileSync(path.join(wtJournalDir, `${jr.file}.tmp-12345-1700000000000`), 'old trail temp\n', 'utf8');
    fs.writeFileSync(path.join(wtJournalDir, `.${jr.file}.tmp-999-1700000000001`), 'new trail temp\n', 'utf8');
    fs.writeFileSync(path.join(wtJournalDir, '.DS_Store'), 'os junk\n', 'utf8');
    const ok = runTrail(repo, ['cleanup', 'tmpguard']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(fs.existsSync(task.wt), false, '真实临时文件与 .DS_Store 不应阻塞清理');
    assert.ok(fs.existsSync(mainArchiveDir), '归档应迁移');
    const mainJournal = fs.readFileSync(mainJournalAbs, 'utf8');
    assert.ok(mainJournal.includes(task.id), '有效 journal 条目应迁移');
    assert.ok(!mainJournal.includes('old trail temp') && !mainJournal.includes('new trail temp'), '临时文件内容不应迁入主根');
    assert.deepEqual(
      fs.readdirSync(path.join(repo, '.trail', 'journal')).sort(),
      [jr.file],
      '主根 journal 不应出现临时文件或 .DS_Store',
    );
  } finally {
    cleanup(repo);
  }
});

test('AC-6 源记录内同任务不同正文在规划阶段即冲突；源跨月同任务同正文去重；CR-only 换行仍可迁移', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-minors-unit-'));
  const main = path.join(base, 'main');
  const wt = path.join(base, 'wt');
  const mainJournalDir = path.join(main, '.trail', 'journal');
  const wtJournalDir = path.join(wt, '.trail', 'journal');
  const resetJournals = () => {
    fs.rmSync(wtJournalDir, { recursive: true, force: true });
    fs.rmSync(mainJournalDir, { recursive: true, force: true });
    fs.mkdirSync(wtJournalDir, { recursive: true });
    fs.mkdirSync(mainJournalDir, { recursive: true });
  };
  try {
    resetJournals();
    // 1) 同一源月份内同任务不同正文：plan 即冲突，apply 拒绝且不写主根。
    fs.writeFileSync(
      path.join(wtJournalDir, '2026-08.md'),
      '## 2026-08-01 · 2026-08-01-duptask · 标题\r\n\r\n- 做了什么：A\r\n\r\n## 2026-08-02 · 2026-08-01-duptask · 标题\r\n\r\n- 做了什么：B\r\n',
      'utf8',
    );
    let plan = planCleanupRecords(main, wt);
    assert.equal(plan.ok, false, '源内同任务不同正文应让 plan 冲突');
    assert.ok(plan.conflicts.some((c) => c.includes('2026-08-01-duptask') && c.includes('2026-08')), JSON.stringify(plan.conflicts));
    let applied = applyCleanupRecords(main, plan);
    assert.equal(applied.ok, false, '冲突计划不得写入主根');
    assert.equal(fs.existsSync(path.join(mainJournalDir, '2026-08.md')), false);

    // 2) 源跨月份同任务不同正文：plan 即冲突（不再等到 apply 写第二个月份才失败）。
    resetJournals();
    fs.writeFileSync(path.join(wtJournalDir, '2026-08.md'), '## 2026-08-01 · 2026-08-01-cross · 标题\n\n- 做了什么：A\n', 'utf8');
    fs.writeFileSync(path.join(wtJournalDir, '2026-09.md'), '## 2026-09-01 · 2026-08-01-cross · 标题\n\n- 做了什么：B\n', 'utf8');
    plan = planCleanupRecords(main, wt);
    assert.equal(plan.ok, false, '源跨月同任务不同正文应让 plan 冲突');
    assert.ok(plan.conflicts.some((c) => c.includes('2026-08-01-cross') && c.includes('2026-08') && c.includes('2026-09')), JSON.stringify(plan.conflicts));
    applied = applyCleanupRecords(main, plan);
    assert.equal(applied.ok, false);
    assert.deepEqual(fs.readdirSync(mainJournalDir), [], '冲突时主根 journal 目录不得有新文件或临时文件');

    // 3) 源跨月同任务同正文：去重只追加一次。
    resetJournals();
    const entryA = '## 2026-08-01 · 2026-08-01-same · 标题\n\n- 做了什么：相同正文\n';
    const entryB = entryA.replace('## 2026-08-01', '## 2026-09-01');
    fs.writeFileSync(path.join(wtJournalDir, '2026-08.md'), entryA, 'utf8');
    fs.writeFileSync(path.join(wtJournalDir, '2026-09.md'), entryB, 'utf8');
    plan = planCleanupRecords(main, wt);
    assert.equal(plan.ok, true, JSON.stringify(plan.conflicts));
    assert.equal(plan.journals.reduce((n, j) => n + j.newEntries.length, 0), 1, '源跨月同任务同正文应只保留一份待追加');
    applied = applyCleanupRecords(main, plan);
    assert.equal(applied.ok, true, applied.errors.join('；'));
    assert.equal(applied.journalEntriesAppended, 1);
    assert.ok(fs.readFileSync(path.join(mainJournalDir, '2026-08.md'), 'utf8').includes('2026-08-01-same'));
    assert.equal(fs.existsSync(path.join(mainJournalDir, '2026-09.md')), false, '不应在第二个月份重复追加');

    // 4) CR-only 换行兼容：仍能识别条目并保留原文（含内部 CR）。
    resetJournals();
    const crRaw = '## 2026-10-01 · 2026-10-01-cronly · 标题\r\r- 做了什么：仅 CR 换行\r- 证据：无\r';
    fs.writeFileSync(path.join(wtJournalDir, '2026-10.md'), crRaw, 'utf8');
    assert.equal(splitJournalEntries(crRaw).entries.length, 1, 'CR-only 文本应识别出一个条目');
    plan = planCleanupRecords(main, wt);
    assert.equal(plan.ok, true, JSON.stringify(plan.conflicts));
    applied = applyCleanupRecords(main, plan);
    assert.equal(applied.ok, true, applied.errors.join('；'));
    const mj10 = fs.readFileSync(path.join(mainJournalDir, '2026-10.md'), 'utf8');
    assert.ok(mj10.includes('2026-10-01-cronly'));
    assert.ok(mj10.includes('- 做了什么：仅 CR 换行\r- 证据：无'), 'CR-only 条目原文应保留');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('AC-2 混合换行且条目间无空行时切分不截断条目字符', () => {
  const mixed = '# H\r\n## A\n- alpha\n## B\r\n- beta\n\n## C\r- gamma\r';
  const parsed = splitJournalEntries(mixed);
  assert.equal(parsed.entries.length, 3, JSON.stringify(parsed.entries));
  assert.equal(parsed.entries[0], '## A\n- alpha');
  assert.equal(parsed.entries[1], '## B\r\n- beta');
  assert.equal(parsed.entries[2], '## C\r- gamma');
  // 标准空行布局不受影响。
  const standard = '# H\n\n## A\n- alpha\n\n## B\n- beta\n';
  const std = splitJournalEntries(standard);
  assert.deepEqual(std.entries, ['## A\n- alpha', '## B\n- beta']);
});
