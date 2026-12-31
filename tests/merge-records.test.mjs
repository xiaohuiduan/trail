import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runInstall,
  git,
  read,
  write,
  exists,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
} from './helpers.mjs';
import { sha256TextCanonical } from '../.trail/lib/util.mjs';

const SA = { TRAIL_SESSION_ID: 'merge-session-A' };
const SB = { TRAIL_SESSION_ID: 'merge-session-B' };

function closeStandardInWorktree(wt, slug, title, env, file, content) {
  const r = runTrail(wt, ['new', slug, '--title', title, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const relWt = path.join(wt, '.trail', 'worktrees', slug);
  const id = activeTaskId(relWt);
  write(relWt, file, content);
  writeBrief(relWt, id, {
    acs: [`新增 ${file}`, 'type-check 与 test 通过'],
    scope: `在 worktree 里新增 ${file}`,
    why: `${title}：验证合并记录`,
  });
  let res = runTrail(relWt, ['approve', id, '--note', '可以，按这个做'], { env });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  res = runTrail(relWt, ['verify'], { env });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  writeCheck(relWt, id, {
    rows: [
      ['AC-1', 'pass', `${file} 在 worktree 中新增`],
      ['AC-2', 'pass', 'trail verify: type-check + test exit 0'],
    ],
  });
  writeDecisions(relWt, id);
  writePitfalls(relWt, id);
  writeJournalEntry(relWt, id, {
    what: `在 ${wt} 中完成 ${title} 并归档。`,
    why: '验证多 worktree 的 journal union 与归档合并。',
    evidence: 'trail verify pass；close 通过硬门。',
  });
  res = runTrail(relWt, ['close', id, '--type', 'feat'], { env });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /已收尾并归档/);
  assert.match(res.stdout, /在 linked worktree 中收尾/, 'worktree 中 close 应提示合并后运行 cleanup');
  assert.match(res.stdout, /cleanup --dry-run/);
  return { id, relWt };
}

test('AC-5 两个 worktree 各自 close 后真实 git merge：journal union、NOW 不跟踪、owner 不入库', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const wtAlpha = path.join(repo, '.trail', 'worktrees', 'alpha');
    const wtBeta = path.join(repo, '.trail', 'worktrees', 'beta');

    // 两个 worktree 各自从主根建任务并完整收尾（分别提交在自己的分支）。
    const a = closeStandardInWorktree(repo, 'alpha', 'Alpha 任务', SA, 'alpha.txt', 'alpha only\n');
    const b = closeStandardInWorktree(repo, 'beta', 'Beta 任务', SB, 'beta.txt', 'beta only\n');
    assert.notEqual(a.id, b.id);

    // 每次 close 的提交不含 runtime/owner/NOW，但包含自己的归档与 journal。
    for (const [wt, label, id] of [
      [a.relWt, 'alpha', a.id],
      [b.relWt, 'beta', b.id],
    ]) {
      const files = git(wt, ['show', '--name-only', '--format=', 'HEAD']).stdout.split(/\r?\n/).filter(Boolean);
      assert.ok(files.some((f) => f.startsWith(`.trail/`) && f.includes(id)), `${label} 提交应包含任务记录`);
      assert.ok(files.some((f) => f.startsWith('.trail/journal/')), `${label} 提交应包含 journal`);
      assert.ok(!files.some((f) => f.startsWith('.trail/.runtime')), `${label} 提交不得包含 runtime`);
      assert.ok(!files.includes('.trail/NOW.md'), `${label} 提交不得包含 NOW.md`);
      assert.ok(!files.some((f) => f.startsWith('.trail/.runtime')), `${label} 不提交 owner`);
    }
    // close 成功后该 worktree 的 owner 文件已删除。
    assert.equal(exists(a.relWt, `.trail/.runtime/owners/${a.id}.json`), false);
    assert.equal(exists(b.relWt, `.trail/.runtime/owners/${b.id}.json`), false);

    // 主工作树此时干净（从未提交过 runtime/NOW）；按普通 Git 合并两个分支，不应有冲突。
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    for (const [branch, label] of [
      ['trail/alpha', 'alpha'],
      ['trail/beta', 'beta'],
    ]) {
      const merge = git(repo, ['merge', '--no-edit', branch], { allowFail: true });
      assert.equal(merge.status, 0, `${label} 合并失败：\n${merge.stdout}\n${merge.stderr}`);
      assert.doesNotMatch(merge.stdout + merge.stderr, /CONFLICT|冲突/, `${label} 合并没有冲突`);
    }

    // .trail/.gitattributes 已安装且 journal union 规则生效；两个分支的新增文件都在主树。
    const attrs = read(repo, '.trail/.gitattributes');
    assert.match(attrs, /^journal\/\*\.md merge=union$/m);
    assert.ok(exists(repo, 'alpha.txt') && exists(repo, 'beta.txt'));

    // journal 自动合并：两边条目都保留，无冲突标记。
    const journalDir = path.join(repo, '.trail', 'journal');
    const journalFiles = fs.readdirSync(journalDir).filter((f) => /^\d{4}-\d{2}\.md$/.test(f));
    assert.ok(journalFiles.length >= 1);
    const journalText = journalFiles.map((f) => read(repo, `.trail/journal/${f}`)).join('\n');
    assert.ok(journalText.includes(a.id), `合并后的 journal 应保留 alpha 任务条目：\n${journalText}`);
    assert.ok(journalText.includes(b.id), `合并后的 journal 应保留 beta 任务条目：\n${journalText}`);
    assert.ok(journalText.includes('Alpha 任务') && journalText.includes('Beta 任务'));
    assert.doesNotMatch(journalText, /^(<{7}|={7}|>{7})/m, 'journal 不应有冲突标记');

    // 归档任务目录按普通 Git 合并：两个任务都在主树归档里。
    const archivedMain = exists(repo, `.trail/archive/`) && fs.readdirSync(path.join(repo, '.trail', 'archive')).length > 0;
    assert.ok(archivedMain);

    // NOW.md：主树本地存在，但任何提交都不跟踪它，也不产生合并冲突。
    assert.ok(exists(repo, '.trail/NOW.md'));
    assert.equal(git(repo, ['ls-files', '--', '.trail/NOW.md']).stdout.trim(), '');
    const allCommitsFiles = git(repo, ['log', '--all', '--name-only', '--format=']).stdout.split(/\r?\n/).filter(Boolean);
    assert.ok(!allCommitsFiles.includes('.trail/NOW.md'), 'NOW.md 不出现在任何提交里');
    assert.ok(!allCommitsFiles.some((f) => f.startsWith('.trail/.runtime')), 'runtime/owner 不出现在任何提交里');
    assert.equal(git(repo, ['ls-files', '--', '.trail/.runtime']).stdout.trim(), '');

    // 合并后主树无活跃任务（两个任务都已归档），status 正常；归档目录里能找到两个任务。
    const status = runTrail(repo, ['status']);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /活跃任务：\n  （无）/);
    for (const id of [a.id, b.id]) {
      assert.ok(exists(repo, `.trail/tasks`) === false || !fs.readdirSync(path.join(repo, '.trail', 'tasks')).includes(id));
    }
    const archiveRoot = path.join(repo, '.trail', 'archive');
    const archivedIds = fs
      .readdirSync(archiveRoot)
      .flatMap((m) => fs.readdirSync(path.join(archiveRoot, m)))
      // 任务 ID 以日期开头（YYYY-MM-DD-<slug>）；不绑定具体年份，跨年后归档仍能找到。
      .filter((n) => /^\d{4}-\d{2}-\d{2}-/.test(n));
    assert.ok(archivedIds.includes(a.id) && archivedIds.includes(b.id));
  } finally {
    cleanup(repo);
  }
});

test('AC-4/AC-7 安装升级：旧项目 NOW.md 移出索引但文件保留；.gitattributes 与 .gitignore 升级、dry-run、重装幂等与用户改动保留', () => {
  const repo = makeRepo();
  try {
    // 先按旧版本安装，再手动制造旧状态：NOW.md 被 Git 跟踪、没有 .gitattributes、.gitignore 是旧内容。
    let r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const oldIgnore = '.backups/\n.tmp/\nworktrees/\n';
    write(repo, '.trail/.gitignore', oldIgnore);
    fs.rmSync(path.join(repo, '.trail', '.gitattributes'));
    const manifestPath = '.trail/.install-manifest.json';
    const manifest = JSON.parse(read(repo, manifestPath));
    delete manifest.files['.trail/.gitattributes'];
    manifest.files['.trail/.gitignore'] = sha256TextCanonical(oldIgnore);
    write(repo, manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: old trail install']);
    assert.ok(git(repo, ['ls-files', '--', '.trail/NOW.md']).stdout.trim(), '旧项目应跟踪 NOW.md');
    assert.equal(exists(repo, '.trail/.gitattributes'), false);

    // dry-run：报告会移出索引，但不改索引/文件。
    r = runInstall(repo, ['--dry-run']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /NOW\.md 迁移：已在 Git 索引中/);
    assert.ok(git(repo, ['ls-files', '--', '.trail/NOW.md']).stdout.trim(), 'dry-run 不应移出索引');
    assert.equal(exists(repo, '.trail/.gitattributes'), false, 'dry-run 不写文件');

    // 正式升级：NOW.md 从索引移除、文件保留；.gitignore 升级（旧文件等于旧清单哈希，不算用户改动）；
    // .gitattributes 安装并进入清单。
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /NOW\.md 迁移：已从 Git 索引移除（文件保留/);
    assert.equal(git(repo, ['ls-files', '--', '.trail/NOW.md']).stdout.trim(), '', 'NOW.md 应移出 Git 索引');
    assert.ok(exists(repo, '.trail/NOW.md'), 'NOW.md 文件保留');
    assert.ok(exists(repo, '.trail/.gitattributes'));
    assert.match(read(repo, '.trail/.gitattributes'), /^journal\/\*\.md merge=union$/m);
    assert.match(read(repo, '.trail/.gitignore'), /^NOW\.md$/m);
    assert.match(read(repo, '.trail/.gitignore'), /^\.runtime\/$/m);
    assert.equal(git(repo, ['check-ignore', '-q', '.trail/NOW.md']).status, 0);
    assert.equal(git(repo, ['check-ignore', '-q', '.trail/.runtime/owners/x.json']).status, 0);
    const nextManifest = JSON.parse(read(repo, manifestPath));
    assert.ok(nextManifest.files['.trail/.gitattributes'], 'manifest 应登记 .gitattributes');
    assert.equal(
      nextManifest.files['.trail/.gitattributes'],
      sha256TextCanonical(read(repo, '.trail/.gitattributes')),
    );
    assert.equal(runInstall(repo, ['--check']).status, 0, '升级后 --check 通过');

    // doctor 确认 NOW 不跟踪、忽略规则与合并属性齐全（合并属性未提交时会提示先提交）。
    let doctor = runTrail(repo, ['doctor']);
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /NOW\.md 跟踪 — \.trail\/NOW\.md 未被 Git 跟踪/);
    assert.match(doctor.stdout, /Git 忽略规则 — \.trail\/\.gitignore 已忽略 NOW\.md 与 \.runtime\//);
    assert.match(doctor.stdout, /合并属性 — \.trail\/\.gitattributes 含 journal\/\*\.md merge=union/);

    // 重装幂等：不再迁移、不再复制/升级。
    const statusBefore = git(repo, ['status', '--porcelain']).stdout;
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /复制 0 · 升级 0 · 覆盖 0/);
    assert.doesNotMatch(r.stdout, /NOW\.md 迁移/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout, statusBefore, '重装不应产生新改动');

    // 用户改过 .trail/.gitignore：安装不悄悄覆盖；doctor 警告缺失忽略规则。
    const customIgnore = `${oldIgnore}# my custom ignore\nmy-local/\n`;
    write(repo, '.trail/.gitignore', customIgnore);
    r = runInstall(repo, ['--dsh', '--zcode'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /冲突 1/);
    assert.equal(read(repo, '.trail/.gitignore'), customIgnore, '用户改过的 .gitignore 必须保留');
    doctor = runTrail(repo, ['doctor']);
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /Git 忽略规则/);
    assert.match(doctor.stdout, /未忽略 NOW\.md、\.runtime\//);
    assert.match(doctor.stdout, /doctor 通过（\d+ 条警告）/);
  } finally {
    cleanup(repo);
  }
});
