import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  git,
  write,
  read,
  exists,
  activeTaskId,
  findTaskDir,
} from './helpers.mjs';

const envFor = (slug) => ({ TRAIL_SESSION_ID: `cleanup-session-${slug}` });

/** 建一个 Trail worktree 任务；close=true 时用 --force 收尾并提交（clean），merge=true 再合入主分支。 */
function newWorktreeTask(repo, slug, { close = true, merge = false } = {}) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} 清理测试`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  if (!close) return { slug, wt, id, rel: `.trail/worktrees/${slug}` };
  write(wt, `files/${slug}.txt`, `${slug} payload\n`);
  r = runTrail(wt, ['close', id, '--force', '--reason', 'cleanup fixture', '--type', 'chore'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  if (merge) {
    const m = git(repo, ['merge', '--no-edit', `trail/${slug}`], { allowFail: true });
    assert.equal(m.status, 0, `合并 trail/${slug} 失败：\n${m.stdout}\n${m.stderr}`);
  }
  return { slug, wt, id, rel: `.trail/worktrees/${slug}` };
}

test('AC-6 cleanup：dry-run 只列出；真实清理删 worktree 目录、分支与元数据；归档/journal 保留；只读提示与幂等', () => {
  const repo = makeRepo();
  let activeOther = null;
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const good = newWorktreeTask(repo, 'good', { merge: true });
    // 主根已合并归档与 journal。
    const archivedMain = findTaskDir(repo, good.id);
    assert.ok(archivedMain && archivedMain.includes(`${path.sep}archive${path.sep}`), '合并后主根应有归档目录');
    const journalFile = fs.readdirSync(path.join(repo, '.trail', 'journal')).find((f) => f.endsWith('.md'));
    assert.ok(read(repo, `.trail/journal/${journalFile}`).includes(good.id), '主根 journal 应有该任务记录');
    assert.ok(exists(repo, `.trail/worktrees/good/files/good.txt`));

    // 只读提示：status / doctor 标出可清理项并提示 dry-run，不删除。
    const status = runTrail(repo, ['status']);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /可清理 worktree/);
    assert.ok(status.stdout.includes(good.rel));
    assert.match(status.stdout, /cleanup --dry-run/);
    const doctor = runTrail(repo, ['doctor']);
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /可清理 worktree/);
    assert.ok(doctor.stdout.includes(good.rel));
    assert.ok(fs.existsSync(good.wt), 'status/doctor 只读，不删除 worktree');
    assert.ok(git(repo, ['branch', '--list', 'trail/good']).stdout.includes('trail/good'));

    // dry-run：只列出计划，不删目录/分支/元数据。
    let r = runTrail(repo, ['cleanup', '--dry-run']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /dry-run/);
    assert.match(r.stdout, /将清理/);
    assert.ok(r.stdout.includes(good.rel));
    assert.ok(r.stdout.includes('trail/good'));
    assert.ok(fs.existsSync(good.wt), 'dry-run 不删除目录');
    assert.ok(git(repo, ['branch', '--list', 'trail/good']).stdout.includes('trail/good'), 'dry-run 不删分支');
    assert.ok(git(repo, ['worktree', 'list', '--porcelain']).stdout.includes(good.wt.split(path.sep).join('/')), 'dry-run 不删元数据');

    // 真实清理：删除 worktree 目录、trail/good 分支与 Git worktree 元数据；主根归档/journal 保留。
    r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已清理/);
    assert.ok(r.stdout.includes(good.rel) && r.stdout.includes('trail/good'));
    assert.equal(fs.existsSync(good.wt), false, 'worktree 目录应删除');
    assert.equal(git(repo, ['branch', '--list', 'trail/good']).stdout.trim(), '', 'trail/good 分支应删除');
    assert.ok(!git(repo, ['worktree', 'list', '--porcelain']).stdout.includes(good.wt.split(path.sep).join('/')), 'worktree 元数据应移除');
    assert.ok(findTaskDir(repo, good.id), '主根归档保留');
    assert.ok(read(repo, `.trail/journal/${journalFile}`).includes(good.id), '主根 journal 保留');
    assert.ok(exists(repo, `.trail/worktrees/good/files/good.txt`) === false);

    // 重复运行幂等。
    r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /没有已注册的/);
    r = runTrail(repo, ['cleanup', 'good']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /跳过/);
    assert.match(r.stdout, /未找到已注册的 Trail worktree/);

    // 只在主工作树运行：linked worktree 中运行 cleanup 报错且不删除任何东西。
    activeOther = newWorktreeTask(repo, 'active-other', { close: false });
    r = runTrail(activeOther.wt, ['cleanup'], { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /只能在主工作树运行/);
    assert.ok(r.stderr.includes(repo), `错误应指出主工作树：${r.stderr}`);
    assert.ok(fs.existsSync(activeOther.wt), '非主工作树运行 cleanup 不删除 worktree');
  } finally {
    cleanup(repo);
  }
});

test('AC-6 cleanup 安全跳过：活跃/未归档、dirty、未合并/合并到别的分支、locked、分支不符/detached、缺失、宿主 worktree；slug 过滤', () => {
  const repo = makeRepo();
  const hostWt = path.join(path.dirname(repo), `host-cleanup-wt-${process.pid}-${Date.now()}`);
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const active = newWorktreeTask(repo, 'active', { close: false });
    const dirty = newWorktreeTask(repo, 'dirty', { merge: true });
    write(dirty.wt, 'untracked.txt', 'dirty\n');
    const unmerged = newWorktreeTask(repo, 'unmerged');
    const otherBranch = newWorktreeTask(repo, 'otherbranch');
    git(repo, ['branch', 'other']);
    git(repo, ['switch', 'other']);
    git(repo, ['merge', '--no-edit', 'trail/otherbranch']);
    git(repo, ['switch', 'main']);
    const locked = newWorktreeTask(repo, 'locked', { merge: true });
    git(repo, ['worktree', 'lock', locked.wt]);
    const wrongBranch = newWorktreeTask(repo, 'wrongbranch', { merge: true });
    git(wrongBranch.wt, ['switch', '-c', 'other-branch']);
    const detached = newWorktreeTask(repo, 'detached', { merge: true });
    git(detached.wt, ['checkout', '--detach', 'HEAD']);
    const ghost = newWorktreeTask(repo, 'ghost', { merge: true });
    fs.rmSync(ghost.wt, { recursive: true, force: true }); // 模拟手工删除目录，Git 元数据残留（损坏/缺失条目）
    // 宿主自建、位于主工作树之外的 worktree：永远不处理。
    git(repo, ['worktree', 'add', '-b', 'host-cleanup', hostWt, 'HEAD']);
    const hostBase = path.basename(hostWt);

    const dry = runTrail(repo, ['cleanup', '--dry-run']);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.doesNotMatch(dry.stdout, /将清理/, '所有候选都不满足条件，不应有可清理项');
    assert.ok(!dry.stdout.includes(hostBase), '宿主 worktree 不应出现在清理清单');

    // 每个场景给出具体原因。
    assert.match(dry.stdout, /active.*仍有活跃任务/);
    assert.match(dry.stdout, /dirty.*有未提交改动/);
    assert.match(dry.stdout, /unmerged.*尚未合入主工作树当前分支 main/);
    assert.match(dry.stdout, /otherbranch.*尚未合入主工作树当前分支 main（可能合到了别的分支/);
    assert.match(dry.stdout, /locked.*locked/);
    assert.match(dry.stdout, /wrongbranch.*当前分支是 other-branch，不是预期的 trail\/wrongbranch/);
    assert.match(dry.stdout, /detached.*detached HEAD/);
    assert.match(dry.stdout, /ghost.*目录不存在/);

    // 没有任何东西被误删；分支都还在。
    for (const item of [active, dirty, unmerged, otherBranch, locked, wrongBranch, detached]) {
      assert.ok(fs.existsSync(item.wt), `${item.slug} 的 worktree 不应被删除`);
      assert.ok(git(repo, ['branch', '--list', `trail/${item.slug}`]).stdout.includes(`trail/${item.slug}`), `${item.slug} 分支应保留`);
    }
    assert.ok(fs.existsSync(hostWt), '宿主 worktree 必须保留');
    assert.ok(git(repo, ['worktree', 'list', '--porcelain']).stdout.includes(hostWt.split(path.sep).join('/')));

    // slug 过滤：只处理指定 slug，不碰其他候选；未知 slug 报告未找到。
    let r = runTrail(repo, ['cleanup', '--dry-run', 'dirty', 'no-such-slug']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /dirty.*有未提交改动/);
    assert.match(r.stdout, /no-such-slug.*未找到已注册的 Trail worktree/);
    assert.ok(!r.stdout.includes(active.rel), 'slug 过滤不应列出未指定的 active');
    assert.ok(!r.stdout.includes(locked.rel), 'slug 过滤不应列出未指定的 locked');

    // 真实 cleanup：全部跳过，退出 0，不删任何东西。
    r = runTrail(repo, ['cleanup']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /已清理/);
    for (const item of [active, dirty, unmerged, otherBranch, locked, wrongBranch, detached]) {
      assert.ok(fs.existsSync(item.wt), `${item.slug} 在 cleanup 后仍应保留`);
      assert.ok(git(repo, ['branch', '--list', `trail/${item.slug}`]).stdout.includes(`trail/${item.slug}`));
    }
    assert.ok(fs.existsSync(hostWt));

    // 修正 dirty（移除未提交文件）后按 slug 清理：只清理 dirty，其他仍保留。
    fs.unlinkSync(path.join(dirty.wt, 'untracked.txt'));
    r = runTrail(repo, ['cleanup', 'dirty']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已清理/);
    assert.ok(r.stdout.includes(dirty.rel));
    assert.equal(fs.existsSync(dirty.wt), false, '修好后 dirty 应被清理');
    assert.equal(git(repo, ['branch', '--list', 'trail/dirty']).stdout.trim(), '');
    for (const item of [active, unmerged, otherBranch, locked, wrongBranch, detached]) {
      assert.ok(fs.existsSync(item.wt), `${item.slug} 不应被未指定的 slug 清理影响`);
    }
    assert.ok(fs.existsSync(hostWt));
  } finally {
    try {
      git(repo, ['worktree', 'unlock', path.join(repo, '.trail', 'worktrees', 'locked')], { allowFail: true });
    } catch {
      /* ignore */
    }
    try {
      git(repo, ['worktree', 'remove', '--force', hostWt], { allowFail: true });
    } catch {
      /* ignore */
    }
    try {
      git(repo, ['worktree', 'prune'], { allowFail: true });
    } catch {
      /* ignore */
    }
    if (fs.existsSync(hostWt)) {
      const asciiHost = path.join(path.dirname(hostWt), `host-cleanup-trash-${process.pid}-${Date.now()}`);
      try {
        fs.renameSync(hostWt, asciiHost);
        cleanup(asciiHost);
      } catch {
        /* ignore */
      }
    }
    cleanup(repo);
  }
});
