import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runNode,
  git,
  write,
  read,
  exists,
  activeTaskId,
  writeBrief,
} from './helpers.mjs';
import { commitAll } from '../.trail/lib/git.mjs';

const SESSION_A = { TRAIL_SESSION_ID: 'raw-session-A' };
const SESSION_B = { TRAIL_SESSION_ID: 'raw-session-B' };
const SESSION_C = { TRAIL_SESSION_ID: 'raw-session-C' };

const keyOf = (raw) => crypto.createHash('sha256').update(String(raw), 'utf8').digest('hex').slice(0, 16);

function snapshotTree(root) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(root, ...relDir.split('/')) : root;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(root, ...relPath.split('/'));
      if (ent.isDirectory()) {
        out[relPath] = { type: 'dir' };
        stack.push(relPath);
      } else if (ent.isFile()) {
        out[relPath] = {
          type: 'file',
          size: fs.statSync(abs).size,
          mtimeMs: fs.statSync(abs).mtimeMs,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'),
        };
      }
    }
  }
  return out;
}

function listFilesRecursive(root, filter = () => true) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, ent.name);
    if (ent.isDirectory()) out.push(...listFilesRecursive(abs, filter));
    else if (ent.isFile() && filter(abs)) out.push(abs);
  }
  return out;
}

function hook(repo, event, env = {}) {
  const r = runNode([path.join(repo, '.trail', 'zcode-hook.mjs')], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: event, cwd: repo, session_id: 'test-session' }),
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('AC-2 会话归属：旧流程可用、首次写自动认领、写命令隔离、claim --takeover', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    // 未识别会话：旧流程可直接 new / approve，且不写 owner 文件。
    let r = runTrail(repo, ['new', 'legacy-flow', '--title', '旧流程任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const ownerRel = `.trail/.runtime/owners/${id}.json`;
    assert.equal(exists(repo, ownerRel), false, '无会话身份时不写归属');
    writeBrief(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '同意旧流程']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(exists(repo, ownerRel), false, '无会话身份写命令也不写归属');

    // 已识别会话第一次写（checkpoint）自动登记归属。
    r = runTrail(repo, ['checkpoint', id, '--next', 'A 会话推进', '--stage', 'build'], { env: SESSION_A });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(exists(repo, ownerRel), true, '已识别会话首次写应自动认领');
    const stored = JSON.parse(read(repo, ownerRel));
    assert.equal(stored.session, keyOf('raw-session-A'));
    assert.equal(stored.host, 'explicit');
    assert.ok(!read(repo, ownerRel).includes('raw-session-A'), '原始会话 ID 不落盘');

    // 其他会话的全部写命令都被拒绝，任务文件与证据保持不变。
    const before = snapshotTree(path.join(repo, '.trail', 'tasks'));
    const attempts = [
      ['approve', id, '--note', 'B 想批准'],
      ['checkpoint', id, '--next', 'B 改进度', '--stage', 'check'],
      ['verify', '--cmd', 'node -e "console.log(1)"', '--task', id],
      ['review', '--prepare', '--task', id],
      ['close', id, '--type', 'chore', '--force', '--reason', 'B 强收尾', '--no-commit'],
    ];
    for (const args of attempts) {
      const res = runTrail(repo, args, { env: SESSION_B, allowFail: true });
      assert.equal(res.status, 1, `${args[0]} 应被 B 拒绝：\n${res.stdout}\n${res.stderr}`);
      assert.match(res.stderr, /当前由其他会话 explicit:/, `${args[0]} 应说明持有者：${res.stderr}`);
      assert.ok(res.stderr.includes(id), `${args[0]} 应包含任务 id`);
      assert.ok(res.stderr.includes(`claim ${id} --takeover`), `${args[0]} 应给出 claim --takeover 动作`);
      assert.ok(res.stderr.includes('未改动'), `${args[0]} 应说明记录未改动：${res.stderr}`);
    }
    assert.deepEqual(snapshotTree(path.join(repo, '.trail', 'tasks')), before, '被拒写命令不得改动任务文件');
    assert.equal(exists(repo, `.trail/tasks/${id}/evidence.md`), false, '被拒的 verify 不得写证据');
    assert.equal(exists(repo, `.trail/tasks/${id}/logs`), false, '被拒的 verify 不得写日志');

    // 未识别会话面对已登记归属同样不能写。
    r = runTrail(repo, ['checkpoint', id, '--next', '匿名不能写', '--stage', 'check'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /未识别会话/);
    assert.match(r.stderr, new RegExp(`claim ${id} --takeover`));
    assert.deepEqual(snapshotTree(path.join(repo, '.trail', 'tasks')), before);

    // A 仍可写。
    r = runTrail(repo, ['checkpoint', id, '--next', 'A 继续推进', '--stage', 'build'], { env: SESSION_A });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/state.md`), /A 继续推进/);

    // B 无 --takeover 的 claim 被拒，归属不变。
    let cr = runTrail(repo, ['claim', id], { env: SESSION_B, allowFail: true });
    assert.equal(cr.status, 1);
    assert.match(cr.stderr, /由其他会话 explicit:/);
    assert.match(cr.stderr, new RegExp(`claim ${id} --takeover`));
    assert.equal(JSON.parse(read(repo, ownerRel)).session, keyOf('raw-session-A'));

    // 未识别会话 claim 失败并提示设置 TRAIL_SESSION_ID。
    cr = runTrail(repo, ['claim', id], { allowFail: true });
    assert.equal(cr.status, 1);
    assert.match(cr.stderr, /TRAIL_SESSION_ID/);

    // B --takeover 接管成功；A 的写命令被拒、B 可继续。
    cr = runTrail(repo, ['claim', id, '--takeover'], { env: SESSION_B });
    assert.equal(cr.status, 0, cr.stdout + cr.stderr);
    assert.match(cr.stdout, /已接管/);
    assert.equal(JSON.parse(read(repo, ownerRel)).session, keyOf('raw-session-B'));
    r = runTrail(repo, ['checkpoint', id, '--next', 'A 不应成功', '--stage', 'check'], { env: SESSION_A, allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /当前由其他会话 explicit:/);
    assert.match(read(repo, `.trail/tasks/${id}/state.md`), /A 继续推进/);
    r = runTrail(repo, ['checkpoint', id, '--next', 'B 已接管', '--stage', 'check'], { env: SESSION_B });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(read(repo, `.trail/tasks/${id}/state.md`), /B 已接管/);
    // 幂等 claim。
    cr = runTrail(repo, ['claim', id], { env: SESSION_B });
    assert.equal(cr.status, 0);
    assert.match(cr.stdout, /已由当前会话/);
    assert.equal(git(repo, ['status', '--porcelain', '--', '.trail/.runtime']).stdout.trim(), '', 'runtime 目录被忽略');

    // doctor 校验归属文件：损坏与指向不存在/已归档任务都报 warn，不阻塞。
    write(repo, '.trail/.runtime/owners/broken.json', '{not json');
    write(
      repo,
      '.trail/.runtime/owners/ghost-task.json',
      `${JSON.stringify({ version: 1, session: '0123456789abcdef', host: 'dsh', claimedAt: '2026-12-27T00:00:00+08:00' })}\n`,
    );
    const doc = runTrail(repo, ['doctor']);
    assert.equal(doc.status, 0, doc.stdout + doc.stderr);
    assert.match(doc.stdout, /会话归属 — 发现 2 个异常：/);
    assert.match(doc.stdout, /broken\.json 损坏或字段非法（归属未知）/);
    assert.match(doc.stdout, /ghost-task\.json 指向不存在的任务 ghost-task/);
    assert.ok(!doc.stdout.includes('raw-session-'), 'doctor 输出不得泄露原始会话 ID');

    // 原始会话 ID 不出现在仓库任何任务/运行时/状态文件里。
    for (const f of listFilesRecursive(path.join(repo, '.trail'))) {
      const content = fs.readFileSync(f, 'utf8');
      assert.ok(!content.includes('raw-session-A') && !content.includes('raw-session-B'), `${f} 泄露原始会话 ID`);
    }
  } finally {
    cleanup(repo);
  }
});

test('AC-2 宿主会话变量：DSH / ZCode / Claude 兼容回落、优先级与 Hook 同键', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    // ZCODE_SESSION_ID 优先于 Claude 兼容变量；owner host=zcode。
    let r = runTrail(repo, ['new', 'zcode-task', '--title', 'ZCode 会话任务'], {
      env: { ZCODE_SESSION_ID: 'zcode-raw', CLAUDE_CODE_SESSION_ID: 'claude-cc', CLAUDE_SESSION_ID: 'claude-old' },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idZ = activeTaskId(repo);
    const ownerZ = JSON.parse(read(repo, `.trail/.runtime/owners/${idZ}.json`));
    assert.equal(ownerZ.host, 'zcode');
    assert.equal(ownerZ.session, keyOf('zcode-raw'));

    // 已识别会话已有未归档任务时再 new（含 --worktree）被拒，并指出任务 id、标题与目录。
    let dupNew = runTrail(repo, ['new', 'another', '--title', '不应创建'], {
      env: { ZCODE_SESSION_ID: 'zcode-raw' },
      allowFail: true,
    });
    assert.equal(dupNew.status, 1, dupNew.stdout + dupNew.stderr);
    assert.ok(dupNew.stderr.includes(idZ), dupNew.stderr);
    assert.ok(dupNew.stderr.includes('ZCode 会话任务'), dupNew.stderr);
    assert.match(dupNew.stderr, /目录 \.（/);
    assert.match(dupNew.stderr, /一个已识别会话最多持有一个活跃任务/);
    dupNew = runTrail(repo, ['new', 'another-wt', '--title', '不应创建 worktree', '--worktree'], {
      env: { ZCODE_SESSION_ID: 'zcode-raw' },
      allowFail: true,
    });
    assert.equal(dupNew.status, 1, dupNew.stdout + dupNew.stderr);
    assert.ok(dupNew.stderr.includes(idZ) && dupNew.stderr.includes('ZCode 会话任务'));
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'worktrees', 'another-wt')), false);
    assert.equal(git(repo, ['branch', '--list', 'trail/another-wt']).stdout.trim(), '');
    assert.equal(activeTaskId(repo), idZ, '任务目录不变');

    // CLI：同一原始 ID 用 Claude 兼容变量也得到同一键，可写。
    writeBrief(repo, idZ);
    r = runTrail(repo, ['approve', idZ, '--note', '兼容变量同键'], { env: { CLAUDE_CODE_SESSION_ID: 'zcode-raw' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 不同 ZCode 会话被拒。
    r = runTrail(repo, ['checkpoint', idZ, '--next', '别的会话'], { env: { ZCODE_SESSION_ID: 'zcode-other' }, allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /其他会话 zcode:/);

    // Hook 环境继承同一变量：SessionStart 卡片显示会话标签并把本会话任务作为当前任务。
    const startSame = JSON.parse(hook(repo, 'SessionStart', { ZCODE_SESSION_ID: 'zcode-raw' })).hookSpecificOutput.additionalContext;
    assert.match(startSame, new RegExp(`会话：zcode:${keyOf('zcode-raw').slice(0, 8)}`));
    assert.match(startSame, /## 当前任务/);
    assert.ok(startSame.includes(idZ));
    const crumbSame = JSON.parse(hook(repo, 'UserPromptSubmit', { CLAUDE_CODE_SESSION_ID: 'zcode-raw' })).hookSpecificOutput.additionalContext;
    assert.ok(crumbSame.startsWith(`[trail] 活跃任务 ${idZ}`), crumbSame);
    // 不同原始 ID 的 Hook 不把别人的任务当当前任务。
    const startOther = JSON.parse(hook(repo, 'SessionStart', { ZCODE_SESSION_ID: 'zcode-other' })).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(startOther, /## 当前任务/);
    assert.match(startOther, /其他活跃任务/);
    assert.match(startOther, /下一步：blocked · 需要人/);
    assert.match(startOther, /claim/);
    const crumbOther = JSON.parse(hook(repo, 'UserPromptSubmit', { ZCODE_SESSION_ID: 'zcode-other' })).hookSpecificOutput.additionalContext;
    assert.match(crumbOther, /建议：blocked（需要人）/);
    assert.ok(!crumbOther.includes('本会话任务'), crumbOther);
    assert.match(crumbOther, /claim/);

    // DSH_SESSION_ID 自动识别；优先级 DSH > ZCODE > CLAUDE。
    r = runTrail(repo, ['new', 'prio-task', '--title', '优先级任务', '--worktree'], {
      env: { DSH_SESSION_ID: 'dsh-raw', ZCODE_SESSION_ID: 'zcode-raw', CLAUDE_SESSION_ID: 'claude-raw' },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const wt = path.join(repo, '.trail', 'worktrees', 'prio-task');
    const idP = activeTaskId(wt);
    const ownerP = JSON.parse(read(wt, `.trail/.runtime/owners/${idP}.json`));
    assert.equal(ownerP.host, 'dsh');
    assert.equal(ownerP.session, keyOf('dsh-raw'));

    // 同一原始 ID 经 ZCODE 变量（CLI）得到同一键，可写。
    r = runTrail(wt, ['checkpoint', idP, '--next', 'DSH 与 ZCode 同键', '--stage', 'build'], { env: { ZCODE_SESSION_ID: 'dsh-raw' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 优先级较低但值不同的是另一个会话，被拒。
    r = runTrail(wt, ['checkpoint', idP, '--next', 'ZCode 低优先级'], { env: { ZCODE_SESSION_ID: 'zcode-raw' }, allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /其他会话 dsh:/);

    // TRAIL_SESSION_ID > DSH：显式覆盖生效，host=explicit。
    r = runTrail(wt, ['claim', idP, '--takeover'], { env: { TRAIL_SESSION_ID: 'explicit-raw', DSH_SESSION_ID: 'zcode-raw' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const ownerE = JSON.parse(read(wt, `.trail/.runtime/owners/${idP}.json`));
    assert.equal(ownerE.host, 'explicit');
    assert.equal(ownerE.session, keyOf('explicit-raw'));
    // 空白 TRAIL_SESSION_ID 不覆盖：继续看 DSH。
    r = runTrail(wt, ['checkpoint', idP, '--next', '空白覆盖回落'], { env: { TRAIL_SESSION_ID: '   ', DSH_SESSION_ID: 'explicit-raw' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 显式覆盖与原 DSH 会话不同键：原会话被拒。
    r = runTrail(wt, ['checkpoint', idP, '--next', '原 DSH 不应写入'], { env: { DSH_SESSION_ID: 'dsh-raw' }, allowFail: true });
    assert.equal(r.status, 1);
    // Hook：DSH 变量（同一显式原始 ID）也识别为当前任务。
    const startDsh = JSON.parse(hook(wt, 'SessionStart', { DSH_SESSION_ID: 'explicit-raw' })).hookSpecificOutput.additionalContext;
    assert.match(startDsh, new RegExp(`会话：dsh:${keyOf('explicit-raw').slice(0, 8)}`));
    assert.match(startDsh, /## 当前任务/);
    assert.ok(startDsh.includes(idP));

    // 原始 ID 不落盘。
    for (const dir of [repo, wt]) {
      for (const f of listFilesRecursive(path.join(dir, '.trail'))) {
        if (f.includes(`${path.sep}.git${path.sep}`)) continue;
        const text = fs.readFileSync(f, 'utf8');
        for (const raw of ['dsh-raw', 'zcode-raw', 'explicit-raw', 'zcode-other']) {
          assert.ok(!text.includes(raw), `${f} 泄露原始会话 ID ${raw}`);
        }
      }
    }
  } finally {
    cleanup(repo);
  }
});

test('AC-4 其他 worktree 有任务不拦主根 new / Quick；提交只含当前工作区且排除 runtime 与 NOW.md', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  const repo3 = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    // 主根无本地任务，worktree 有任务：主根 new 可执行。
    let r = runTrail(repo, ['new', 'wt-task', '--title', '工作树任务', '--worktree'], { env: SESSION_B });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const wt = path.join(repo, '.trail', 'worktrees', 'wt-task');
    const wtId = activeTaskId(wt);
    r = runTrail(repo, ['new', 'main-task', '--title', '主根任务'], { env: SESSION_A });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const mainId = activeTaskId(repo);
    assert.notEqual(mainId, wtId);
    assert.equal(activeTaskId(wt), wtId, 'worktree 任务保持不变');
    const mainDirs = fs.readdirSync(path.join(repo, '.trail', 'tasks'), { withFileTypes: true }).filter((e) => e.isDirectory());
    assert.equal(mainDirs.length, 1, '主根只有自己的任务');

    // 同一工作区再 new 拒绝，错误给出可照抄的 --worktree 命令与“不依赖宿主工具”说明。
    r = runTrail(repo, ['new', 'third', '--title', '第三任务'], { env: SESSION_C, allowFail: true });
    assert.equal(r.status, 1);
    assert.ok(
      r.stderr.includes('node .trail/trail.mjs new third --title "第三任务" --worktree'),
      `错误应给出可直接照抄的命令：\n${r.stderr}`,
    );
    assert.match(r.stderr, /由 Trail 调用 Git 创建/);
    assert.match(r.stderr, /不需要当前 agent 工具内置 worktree 功能/);
    assert.match(r.stderr, /当前工作区已有活跃任务/);

    // 同一工作区 Quick 也拒绝，且不写 journal。
    const journalDir = path.join(repo, '.trail', 'journal');
    const journalBefore = exists(repo, '.trail/journal') ? snapshotTree(journalDir) : {};
    r = runTrail(
      repo,
      ['close', '--quick', '--title', '不应写入', '--why', '主根有活跃任务', '--what', '只验证拒绝', '--verify', '无', '--no-commit'],
      { env: SESSION_C, allowFail: true },
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /当前工作区有活跃任务/);
    assert.ok(r.stderr.includes(mainId));
    assert.deepEqual(exists(repo, '.trail/journal') ? snapshotTree(journalDir) : {}, journalBefore, '被拒 Quick 不写 journal');

    // ---- Quick 允许：别的 worktree 有活跃任务，但主根没有本地活跃任务。 ----
    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    r = runTrail(repo2, ['new', 'wt-only', '--title', '仅工作树任务', '--worktree'], { env: SESSION_B });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const wtOnlyId = activeTaskId(path.join(repo2, '.trail', 'worktrees', 'wt-only'));
    // 新安装：NOW.md 不被 Git 跟踪，.gitattributes 已安装并跟踪。
    assert.equal(git(repo2, ['ls-files', '--', '.trail/NOW.md']).stdout.trim(), '', '新安装不跟踪 NOW.md');
    assert.ok(exists(repo2, '.trail/NOW.md'), '本地 NOW.md 存在');
    assert.match(read(repo2, '.trail/.gitattributes'), /^journal\/\*\.md merge=union$/m);
    assert.ok(git(repo2, ['ls-files', '--', '.trail/.gitattributes']).stdout.includes('.trail/.gitattributes'));
    assert.match(read(repo2, '.trail/.gitignore'), /^NOW\.md$/m);
    assert.match(read(repo2, '.trail/.gitignore'), /^\.runtime\/$/m);
    assert.equal(git(repo2, ['check-ignore', '-q', '.trail/NOW.md']).status, 0);
    assert.equal(git(repo2, ['check-ignore', '-q', '.trail/.runtime/owners/x.json']).status, 0);

    write(repo2, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(
      repo2,
      ['close', '--quick', '--title', '主根小修', '--why', '验证 Quick 不受其他工作区影响', '--what', '改 src/app.js', '--verify', '测试夹具未运行'],
      { env: SESSION_A },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Quick 已收尾/);
    const committed = git(repo2, ['show', '--name-only', '--format=', 'HEAD']).stdout.split(/\r?\n/).filter(Boolean);
    assert.ok(committed.includes('src/app.js'), `Quick 提交应包含当前工作区改动：${committed.join(',')}`);
    assert.ok(committed.some((f) => f.startsWith('.trail/journal/')), 'Quick 提交应包含 journal');
    assert.ok(!committed.some((f) => f.startsWith('.trail/.runtime')), '提交不得包含 .runtime');
    assert.ok(!committed.includes('.trail/NOW.md'), '提交不得包含 NOW.md');
    assert.ok(!committed.some((f) => f.startsWith('.trail/tasks') || f.startsWith('.trail/worktrees')), '不提交其他工作区任务');
    assert.equal(activeTaskId(path.join(repo2, '.trail', 'worktrees', 'wt-only')), wtOnlyId, 'worktree 任务仍活跃不受影响');
    assert.equal(git(repo2, ['status', '--porcelain', '--', 'src', '.trail/journal']).stdout.trim(), '', '当前工作区改动都已提交');

    // ---- 旧项目 .gitignore 未忽略 runtime/NOW，且已有暂存内容：提交仍排除它们并保留其他暂存。 ----
    installRepo(repo3, { extra: ['--dsh', '--zcode'] });
    write(repo3, '.trail/.gitignore', '.backups/\n.tmp/\nworktrees/\n'); // 模拟用户改过的旧忽略文件
    write(repo3, '.trail/.runtime/owners/staged.json', '{"version":1,"session":"0000000000000000","host":"dsh","claimedAt":"2026-12-27T00:00:00+08:00"}\n');
    write(repo3, '.trail/NOW.md', 'stale local now\n');
    git(repo3, ['add', '-f', '.trail/.runtime/owners/staged.json', '.trail/NOW.md']);
    write(repo3, 'src/app.js', 'const answer = 44;\n');
    r = runTrail(repo3, ['close', '--quick', '--title', '排除运行时', '--why', '旧忽略文件未更新', '--what', '改 src/app.js', '--verify', '测试夹具未运行']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const committed3 = git(repo3, ['show', '--name-only', '--format=', 'HEAD']).stdout.split(/\r?\n/).filter(Boolean);
    assert.ok(committed3.includes('src/app.js'), '已有暂存/工作区改动应进入提交');
    assert.ok(committed3.some((f) => f.startsWith('.trail/journal/')), 'journal 应进入提交');
    assert.ok(!committed3.some((f) => f.startsWith('.trail/.runtime')), `提交不得包含 .runtime：${committed3.join(',')}`);
    assert.ok(!committed3.includes('.trail/NOW.md'), `提交不得包含 NOW.md：${committed3.join(',')}`);
    assert.equal(git(repo3, ['ls-files', '--', '.trail/NOW.md']).stdout.trim(), '', 'NOW.md 不应留在 Git 索引');
    assert.equal(git(repo3, ['ls-files', '--', '.trail/.runtime']).stdout.trim(), '', '.runtime 不应留在 Git 索引');
    assert.ok(exists(repo3, '.trail/NOW.md'), 'NOW.md 文件保留');
    assert.ok(exists(repo3, '.trail/.runtime/owners/staged.json'), 'runtime 文件保留');
  } finally {
    cleanup(repo);
    cleanup(repo2);
    cleanup(repo3);
  }
});

test('AC-3/AC-7 中文与空格路径：Trail worktree 与宿主自建 worktree 均被发现，显示路径正确', () => {
  const base = makeRepo();
  const repo = path.join(path.dirname(base), `仓库 中文 空格 ${process.pid}-${Date.now()}`);
  fs.renameSync(base, repo);
  const hostWt = path.join(path.dirname(repo), `宿主 工作树 ${process.pid}-${Date.now()}`);
  const emptyWt = path.join(path.dirname(repo), `empty-wt-${process.pid}-${Date.now()}`);
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'local-cn', '--title', '中文主根任务'], { env: SESSION_A });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idA = activeTaskId(repo);
    r = runTrail(repo, ['new', 'wt-cn', '--title', '中文工作树任务', '--worktree'], { env: SESSION_B });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const wt = path.join(repo, '.trail', 'worktrees', 'wt-cn');
    const idB = activeTaskId(wt);
    assert.ok(wt.includes('中文 空格'));

    let status = runTrail(repo, ['status'], { env: SESSION_A });
    assert.equal(status.status, 0, status.stderr);
    assert.ok(status.stdout.includes(idA) && status.stdout.includes(idB));
    assert.ok(status.stdout.includes('.trail/worktrees/wt-cn'));
    assert.match(status.stdout, /\[当前工作区\]/);
    assert.match(status.stdout, /\[其他工作区\]/);

    let next = runTrail(repo, ['next'], { env: SESSION_A });
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /^下一步：trail-think$/m);
    next = runTrail(wt, ['next'], { env: SESSION_B });
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /^下一步：trail-think$/m);

    // 宿主自建 worktree 在主树之外（路径含空格/中文）：Git 已注册 → 也被发现，显示绝对路径。
    git(repo, ['worktree', 'add', '-b', 'host/cn', hostWt, 'HEAD']);
    r = runTrail(hostWt, ['new', 'host-task', '--title', '宿主工作树任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idH = activeTaskId(hostWt);
    status = runTrail(repo, ['status'], { env: SESSION_C });
    assert.equal(status.status, 0, status.stderr);
    assert.ok(status.stdout.includes(idH), `status 应列出宿主 worktree 任务：\n${status.stdout}`);
    assert.ok(status.stdout.includes(hostWt.split(path.sep).join('/')), `主树外 worktree 应显示绝对路径：\n${status.stdout}`);

    // 未识别会话：resume 不把任何一个当作当前任务；列清任务、归属与目录。
    let resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.doesNotMatch(resume.stdout, /## 当前任务/);
    assert.match(resume.stdout, /其他活跃任务/);
    assert.ok(resume.stdout.includes(idA) && resume.stdout.includes(idB) && resume.stdout.includes(idH));
    assert.ok(resume.stdout.includes(hostWt.split(path.sep).join('/')), `resume 应显示宿主 worktree 绝对路径：\n${resume.stdout}`);
    assert.match(resume.stdout, /未识别会话：设置 TRAIL_SESSION_ID 可启用会话归属/);

    // 会话 C 在主根（本地任务被 A 持有）：不给当前任务，列出其他活跃任务并提示 claim/--worktree。
    resume = runTrail(repo, ['resume'], { env: SESSION_C });
    assert.equal(resume.status, 0, resume.stderr);
    assert.doesNotMatch(resume.stdout, /## 当前任务/);
    assert.match(resume.stdout, /^- 下一步：blocked$/m);
    assert.ok(resume.stdout.includes(idA) && resume.stdout.includes(idB) && resume.stdout.includes(idH));
    assert.match(resume.stdout, /--worktree/);

    // 会话 C 在一个没有本地活跃任务的工作区：next idle 并说明其他工作区的活跃任务；resume 不任选一个当前任务。
    git(repo, ['worktree', 'add', '-b', 'host/empty', emptyWt, 'HEAD']);
    const emptyNext = runTrail(emptyWt, ['next'], { env: SESSION_C });
    assert.equal(emptyNext.status, 0, emptyNext.stderr);
    assert.match(emptyNext.stdout, /^下一步：idle$/m);
    assert.match(emptyNext.stdout, /其他工作区另有 3 个活跃任务/);
    assert.ok(emptyNext.stdout.includes(idA) && emptyNext.stdout.includes(idB) && emptyNext.stdout.includes(idH));
    resume = runTrail(emptyWt, ['resume'], { env: SESSION_C });
    assert.equal(resume.status, 0, resume.stderr);
    assert.doesNotMatch(resume.stdout, /## 当前任务/);
    assert.match(resume.stdout, /^- 下一步：idle$/m);
    assert.ok(resume.stdout.includes(idA) && resume.stdout.includes(idB) && resume.stdout.includes(idH));
    assert.match(resume.stdout, /不属于当前会话的当前任务/);

    const doctor = runTrail(repo, ['doctor'], { env: SESSION_C });
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /活跃任务 — 3 个活跃任务分布在 3 个工作区/);
    assert.ok(doctor.stdout.includes(idH));
    assert.match(doctor.stdout, /doctor 通过/);

    // status / doctor 只读：主根、worktree 与宿主 worktree 的 .trail 文件不变。
    const beforeMain = snapshotTree(path.join(repo, '.trail'));
    const beforeWt = snapshotTree(path.join(wt, '.trail'));
    const beforeHost = snapshotTree(path.join(hostWt, '.trail'));
    status = runTrail(repo, ['status'], { env: SESSION_A });
    assert.equal(status.status, 0);
    next = runTrail(repo, ['next'], { env: SESSION_B });
    assert.equal(next.status, 0);
    const start = JSON.parse(hook(repo, 'SessionStart', { TRAIL_SESSION_ID: 'raw-session-C' })).hookSpecificOutput.additionalContext;
    assert.ok(start.includes(idH), 'Hook 卡片应列出宿主 worktree 的任务');
    assert.deepEqual(snapshotTree(path.join(repo, '.trail')), beforeMain, '读命令不应改主根 .trail');
    assert.deepEqual(snapshotTree(path.join(wt, '.trail')), beforeWt, '读命令不应改 worktree .trail');
    assert.deepEqual(snapshotTree(path.join(hostWt, '.trail')), beforeHost, '读命令不应改宿主 worktree .trail');
  } finally {
    try {
      git(repo, ['worktree', 'remove', '--force', hostWt], { allowFail: true });
    } catch {
      /* ignore */
    }
    try {
      git(repo, ['worktree', 'remove', '--force', emptyWt], { allowFail: true });
    } catch {
      /* ignore */
    }
    // Node 24 Windows 上 fs.rmSync 对非 ASCII 根路径会崩溃：先改成 ASCII 路径再删。
    const stamp = `${process.pid}-${Date.now()}`;
    let asciiHost = hostWt;
    try {
      if (fs.existsSync(hostWt)) {
        asciiHost = path.join(path.dirname(hostWt), `trail-host-trash-${stamp}`);
        fs.renameSync(hostWt, asciiHost);
      }
    } catch {
      /* ignore */
    }
    // 只在路径已是 ASCII 且存在时清理（不存在的非 ASCII 路径上传给 rmSync 也会触发 Node 崩溃）。
    if (asciiHost !== hostWt && fs.existsSync(asciiHost)) cleanup(asciiHost);
    let asciiRepo = repo;
    try {
      if (fs.existsSync(repo)) {
        asciiRepo = path.join(path.dirname(repo), `trail-repo-trash-${stamp}`);
        fs.renameSync(repo, asciiRepo);
      }
    } catch {
      /* ignore */
    }
    if (asciiRepo !== repo && fs.existsSync(asciiRepo)) cleanup(asciiRepo);
  }
});

test('AC-5/AC-7 commitAll：无 HEAD、无其他改动、已有暂存内容与排除路径', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-nohead-'));
  try {
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Trail Tester']);
    git(repo, ['config', 'user.email', 'trail-tester@example.com']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    write(repo, 'a.txt', 'hello\n');
    write(repo, '.trail/NOW.md', 'local only\n');
    write(repo, '.trail/.runtime/owners/t.json', '{"v":1}\n');
    // 无 HEAD：直接 commitAll 应能提交 a.txt 并排除 NOW/runtime。
    const c = commitAll(repo, 'chore: init without head');
    assert.equal(c.short.length, 7);
    const files = git(repo, ['show', '--name-only', '--format=', 'HEAD']).stdout.split(/\r?\n/).filter(Boolean);
    assert.deepEqual(files, ['a.txt']);
    assert.ok(exists(repo, '.trail/NOW.md'));
    assert.ok(exists(repo, '.trail/.runtime/owners/t.json'));
    assert.equal(git(repo, ['ls-files', '--', '.trail/NOW.md', '.trail/.runtime']).stdout.trim(), '');

    // 已有暂存内容（其他文件）不被破坏，仍进入提交；runtime/NOW 即使被强行暂存也排除。
    write(repo, 'b.txt', 'staged first\n');
    git(repo, ['add', 'b.txt']);
    write(repo, '.trail/NOW.md', 'changed local\n');
    write(repo, '.trail/.runtime/owners/t.json', '{"v":2}\n');
    git(repo, ['add', '-f', '.trail/NOW.md', '.trail/.runtime/owners/t.json']);
    write(repo, 'a.txt', 'hello 2\n');
    commitAll(repo, 'chore: second');
    const files2 = git(repo, ['show', '--name-only', '--format=', 'HEAD']).stdout.split(/\r?\n/).filter(Boolean).sort();
    assert.deepEqual(files2, ['a.txt', 'b.txt']);
    assert.equal(git(repo, ['ls-files', '--', '.trail/NOW.md', '.trail/.runtime']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});
