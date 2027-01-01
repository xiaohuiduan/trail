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

const envFor = (slug) => ({ TRAIL_SESSION_ID: `cleanup-records-session-${slug}` });

// 模拟真实仓库：Trail 的本地记录目录被根 .gitignore 排除，不随分支进入 Git。
const IGNORE_RULES = ['.trail/journal/', '.trail/archive/', '.trail/tasks/', '.trail/imported/', '.trail/NOW.md', ''].join('\n');

function initRepo() {
  const repo = makeRepo();
  write(repo, '.gitignore', IGNORE_RULES);
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  const st = git(repo, ['status', '--porcelain']);
  assert.equal(st.stdout.trim(), '', `夹具安装后应干净：\n${st.stdout}`);
  return repo;
}

/** 建一个 Trail worktree 任务；close=true 时用 --force 收尾并提交（worktree 干净），merge=true 再合入主分支。 */
function newWorktreeTask(repo, slug, { close = true, merge = false } = {}) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} 记录清理测试`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  if (!close) return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
  write(wt, `files/${slug}.txt`, `${slug} payload\n`);
  r = runTrail(wt, ['close', id, '--force', '--reason', 'cleanup records fixture', '--type', 'chore'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  if (merge) {
    const m = git(repo, ['merge', '--no-edit', `trail/${slug}`]);
    assert.equal(m.status, 0, `合并 trail/${slug} 失败：\n${m.stdout}\n${m.stderr}`);
  }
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

/** 目录快照：相对路径（/ 分隔）到原始字节。符号链接/非常规文件直接断言失败。 */
function snapshotDir(dir) {
  const out = new Map();
  const walk = (d, prefix) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(d, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) out.set(rel, fs.readFileSync(abs));
      else assert.fail(`快照遇到非常规文件：${abs}`);
    }
  };
  walk(dir, '');
  return out;
}

function snapshotIfExists(dir) {
  return fs.existsSync(dir) ? snapshotDir(dir) : null;
}

function journalEntries(text) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .split(/\n(?=## )/)
    .map((p) => p.trim())
    .filter((p) => p.startsWith('## '));
}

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
