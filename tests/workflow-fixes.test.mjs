import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runNode,
  runInstall,
  git,
  write,
  read,
  exists,
  activeTaskId,
  findTaskDir,
  writeBrief,
  writeDesignPlan,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  prepareApprovedStandard,
  cleanEnv,
  KIT,
} from './helpers.mjs';

const lf = (s) => String(s).replace(/\r\n/g, '\n');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(KIT, 'package.json'), 'utf8')).version;

function latestMachine(repo, id) {
  const text = read(repo, `.trail/tasks/${id}/evidence.md`);
  const line = text.split(/\r?\n/).filter((l) => l.startsWith('<!-- trail-evidence ')).pop();
  assert.ok(line, 'evidence.md 缺少机器行');
  return { raw: line, value: JSON.parse(line.slice('<!-- trail-evidence '.length, -' -->'.length)) };
}

// ---------------------------------------------------------------------------
// M6 版本口径
// ---------------------------------------------------------------------------
test('M6 本地版本：自举仓库取 package.json；安装项目取清单 kitVersion；读不到显示版本未知', () => {
  const repo = makeRepo();
  try {
    // 自举仓库：--version / --help 首行 / doctor 首行都显示 package.json 版本。
    let r = runTrail(KIT, ['--version']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `trail ${PKG_VERSION}`);
    r = runTrail(KIT, ['--help']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.split(/\r?\n/)[0], new RegExp(`^Trail ${PKG_VERSION.replace(/\./g, '\\.')} — `));
    r = runTrail(KIT, ['doctor'], { allowFail: true });
    assert.match(r.stdout.split(/\r?\n/)[0], new RegExp(`^Trail doctor · ${PKG_VERSION.replace(/\./g, '\\.')} · `));
    // 源码不再以硬编码 0.1.0 作为展示来源。
    assert.doesNotMatch(read(KIT, '.trail/lib/version.mjs'), /VERSION\s*=\s*['"]0\.1\.0['"]/);
    assert.doesNotMatch(read(KIT, '.trail/lib/constants.mjs'), /VERSION\s*=\s*['"]0\.1\.0['"]/);

    // 安装后的项目：读清单 kitVersion（改清单即可证明来源，不是 package.json 或硬编码）。
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const manifestPath = path.join(repo, '.trail', '.install-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.kitVersion, PKG_VERSION);
    manifest.kitVersion = '9.8.7';
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    r = runTrail(repo, ['--version']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'trail 9.8.7');
    r = runTrail(repo, ['--help']);
    assert.match(r.stdout.split(/\r?\n/)[0], /^Trail 9\.8\.7 — /);
    r = runTrail(repo, ['doctor'], { allowFail: true });
    assert.match(r.stdout.split(/\r?\n/)[0], /^Trail doctor · 9\.8\.7 · /);

    // 清单损坏/缺失：明确显示「版本未知」，不崩溃、不退回旧硬编码。
    fs.writeFileSync(manifestPath, '{ not json\n', 'utf8');
    r = runTrail(repo, ['--version']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim(), /^trail 版本未知$/);
    r = runTrail(repo, ['--help']);
    assert.match(r.stdout.split(/\r?\n/)[0], /^Trail 版本未知 — /);
    r = runTrail(repo, ['doctor'], { allowFail: true });
    assert.match(r.stdout.split(/\r?\n/)[0], /^Trail doctor · 版本未知 · /);
    fs.unlinkSync(manifestPath);
    r = runTrail(repo, ['--version']);
    assert.match(r.stdout.trim(), /^trail 版本未知$/);
    assert.doesNotMatch(r.stdout, /0\.1\.0/);
  } finally {
    cleanup(repo);
  }
});

// ---------------------------------------------------------------------------
// M2 review 只读与归属
// ---------------------------------------------------------------------------
test('M2 review：普通查询只读且不因归属拒绝；只有 --prepare 写入并检查归属', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const envA = { TRAIL_SESSION_ID: 'review-session-A' };
    const envB = { TRAIL_SESSION_ID: 'review-session-B' };
    let r = runTrail(repo, ['new', 'deep-review-ro', '--title', '只读评审演示', '--tier', 'deep'], { env: envA });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    const taskFile = (name) => `.trail/tasks/${id}/${name}`;
    writeBrief(repo, id);
    writeDesignPlan(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '开始'], { env: envA });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 归属：任务由 envA 持有（new 时已登记）；用 B 查询 review 不应被拒绝。
    r = runTrail(repo, ['verify'], { env: envA });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    // B 会话（非持有者）普通 review：只读、退出 0、不出包、不因归属拒绝。
    const before = git(repo, ['status', '--porcelain']).stdout;
    r = runTrail(repo, ['review', id], { env: envB, allowFail: true });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /评审要求：必须/);
    assert.match(r.stdout, /review\.md：未生成/);
    assert.doesNotMatch(r.stdout, /当前由其他会话|claim .*--takeover/);
    assert.equal(exists(repo, taskFile('review-pack.md')), false, '普通 review 不写评审包');
    assert.equal(exists(repo, taskFile('review.md')), false, '普通 review 不写骨架');
    assert.equal(git(repo, ['status', '--porcelain']).stdout, before, '普通 review 不改文件');
    // B 会话 --prepare：仍检查归属，拒绝且不写文件。
    r = runTrail(repo, ['review', '--prepare', '--task', id], { env: envB, allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /当前由其他会话/);
    assert.match(r.stderr, /交回持有任务的主会话/);
    assert.equal(exists(repo, taskFile('review-pack.md')), false);
    // 持有者 A 的普通 review 仍只读；--prepare 才写。
    r = runTrail(repo, ['review', id], { env: envA });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(exists(repo, taskFile('review-pack.md')), false);
    r = runTrail(repo, ['review', '--prepare', '--task', id], { env: envA });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已生成评审包/);
    assert.equal(exists(repo, taskFile('review-pack.md')), true);
    assert.equal(exists(repo, taskFile('review.md')), true);
    // 已有报告后普通 review 只读、不改包。
    const packBefore = read(repo, taskFile('review-pack.md'));
    r = runTrail(repo, ['review', id], { env: envB });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(read(repo, taskFile('review-pack.md')), packBefore);
  } finally {
    cleanup(repo);
  }
});

// ---------------------------------------------------------------------------
// M2 归属拒绝文案：提示 worker 交回主会话；保留真正换会话的 --takeover
// ---------------------------------------------------------------------------
test('M2/M4 归属拒绝文案：worker 被提示交回主会话，不再教设置会话变量绕过；主会话仍可 --takeover', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const envA = { TRAIL_SESSION_ID: 'owner-session-A' };
    const envB = { TRAIL_SESSION_ID: 'worker-session-B' };
    let r = runTrail(repo, ['new', 'owner-msg', '--title', '归属文案演示'], { env: envA });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    // B（worker）尝试写：拒绝文案提示交回主会话、不教设置 TRAIL_SESSION_ID 后 takeover 绕过；仍保留真正换会话可用的 --takeover。
    r = runTrail(repo, ['checkpoint', id, '--next', 'worker 想改', '--stage', 'check'], { env: envB, allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /交回持有任务的主会话/);
    assert.match(r.stderr, /不要用 claim --takeover 抢归属|不要设置或伪造/);
    assert.match(r.stderr, /真正换会话/);
    assert.ok(r.stderr.includes(`claim ${id} --takeover`), '真正换会话的接管路径仍保留');
    assert.doesNotMatch(r.stderr, /设置 TRAIL_SESSION_ID 后运行 `node \.trail\/trail\.mjs claim/);
    // 未识别会话（无环境变量）写入：拒绝并提示 worker 不要设置父会话变量；保留主会话设置自己的会话后接管。
    r = runTrail(repo, ['checkpoint', id, '--next', '匿名想改', '--stage', 'check'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /交回持有任务的主会话/);
    assert.match(r.stderr, /不要设置父会话或他人的 TRAIL_SESSION_ID/);
    assert.match(r.stderr, /真正换会话的主会话/);
    assert.ok(r.stderr.includes(`claim ${id} --takeover`));
    // 真正换会话的主会话仍可 --takeover，接管后原会话被拒。
    r = runTrail(repo, ['claim', id, '--takeover'], { env: envB });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['checkpoint', id, '--next', '新主会话推进', '--stage', 'build'], { env: envB });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

// ---------------------------------------------------------------------------
// M4 嵌套 worktree 拒绝
// ---------------------------------------------------------------------------
test('M4 嵌套 worktree：主工作树可建，linked worktree 里再 --worktree 被拒并提示回主工作树', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'outer-wt', '--title', '外层任务', '--worktree'], { env: { TRAIL_SESSION_ID: 'nested-A' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const wt = path.join(repo, '.trail', 'worktrees', 'outer-wt');
    assert.ok(fs.existsSync(wt));
    // 在 linked worktree 里再 --worktree：拒绝，不建目录/分支。
    r = runTrail(wt, ['new', 'inner-wt', '--title', '内层任务', '--worktree'], { env: { TRAIL_SESSION_ID: 'nested-B' }, allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /不能在 linked worktree 里再创建 worktree/);
    assert.ok(r.stderr.includes(repo), '应指出主工作树路径');
    assert.match(r.stderr, /cd ".+" && node \.trail\/trail\.mjs new inner-wt/);
    assert.equal(fs.existsSync(path.join(wt, '.trail', 'worktrees', 'inner-wt')), false, '不得创建嵌套 worktree 目录');
    assert.equal(git(repo, ['branch', '--list', 'trail/inner-wt']).stdout.trim(), '', '不得创建嵌套分支');
    // 普通（非 worktree）new 在 linked worktree 里仍正常，不误伤。
    const outerId = activeTaskId(wt);
    r = runTrail(wt, ['close', outerId, '--force', '--reason', 'nested test cleanup'], { env: { TRAIL_SESSION_ID: 'nested-A' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(wt, ['new', 'local-task', '--title', 'worktree 本地任务'], { env: { TRAIL_SESSION_ID: 'nested-C' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

// ---------------------------------------------------------------------------
// M4 close 归档原子性：rename 失败时不留半归档、可重试
// ---------------------------------------------------------------------------
test('M4 close：模拟归档 rename EPERM 失败不写 archived/done、不写 journal/提交，任务可重试；重试成功正常归档', () => {
  const repo = makeRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-close-eperm-'));
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    const headBefore = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const journalBefore = fs.readdirSync(path.join(repo, '.trail', 'journal')).length;
    // 预加载脚本：把“改名到 .trail/archive”的 renameSync 变成 EPERM，模拟 Windows 文件占用。
    const shim = path.join(dir, 'eperm.cjs');
    fs.writeFileSync(
      shim,
      [
        "const fs = require('node:fs');",
        'const orig = fs.renameSync;',
        'fs.renameSync = function patched(from, to) {',
        "  const s = String(to || '').replace(/\\\\/g, '/');",
        "  if (s.includes('/.trail/archive/')) { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; }",
        '  return orig.apply(fs, arguments);',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    const script = path.join(repo, '.trail', 'trail.mjs');
    r = runNode(['--require', shim, script, 'close', id, '--type', 'feat'], { cwd: repo, allowFail: true });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /归档失败/);
    assert.match(r.stderr, /state\.md 未改写/);
    // 状态未归档、目录仍在 tasks、无归档目录、无 journal 追加、无提交。
    const stateText = read(repo, `.trail/tasks/${id}/state.md`);
    assert.match(stateText, /status: "active"/, 'rename 失败后 state 不能是 archived');
    assert.doesNotMatch(stateText, /status: "archived"/);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'tasks', id)));
    const archiveRoot = path.join(repo, '.trail', 'archive');
    const monthDirs = fs.existsSync(archiveRoot) ? fs.readdirSync(archiveRoot) : [];
    for (const m of monthDirs) {
      assert.equal(fs.existsSync(path.join(archiveRoot, m, id)), false, '失败不应留下任务归档目录');
    }
    assert.equal(fs.readdirSync(path.join(repo, '.trail', 'journal')).length, journalBefore, '失败不应写 journal');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, '失败不应提交');
    // 重试（故障移除）：正常归档、写 journal、提交、移除 owner。
    r = runTrail(repo, ['close', id, '--type', 'feat']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`));
    assert.equal(exists(repo, `.trail/tasks/${id}`), false);
    assert.match(fs.readFileSync(path.join(archived, 'state.md'), 'utf8'), /status: "archived"/);
    assert.equal(fs.readdirSync(path.join(repo, '.trail', 'journal')).length, journalBefore + 1);
    assert.notEqual(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
    assert.equal(exists(repo, `.trail/.runtime/owners/${id}.json`), false, '成功后移除 owner');
  } finally {
    cleanup(repo);
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// M5 verify：超时终止子进程树；证据记录 cmd / 生效 timeoutMs；旧证据兼容
// ---------------------------------------------------------------------------
test('M5 verify：超时终止整个子进程树并按超时记失败；evidence 记录实际 cmd 与生效 timeoutMs；旧证据可读', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    // 父进程写子进程 PID 到 pid 文件后长时间睡眠；子进程也睡眠 60s。
    const pidFile = path.join(repo, 'child.pid');
    const script = [
      "const fs=require('fs');",
      "const {spawn}=require('child_process');",
      "const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore',windowsHide:true});",
      "fs.writeFileSync('child.pid', String(c.pid));",
      "console.log('spawned', c.pid);",
      'setTimeout(()=>{},60000);',
    ].join('');
    const cmd = `node -e "${script.replace(/"/g, '\\"')}"`;
    const started = Date.now();
    let r = runTrail(repo, ['verify', '--cmd', cmd, '--timeout', '800'], { allowFail: true });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /失败 custom|超时/, '应记超时失败');
    assert.ok(elapsed < 20000, `超时应及时返回，实际 ${elapsed}ms`);
    // 子进程（PID 文件记录）必须已被终止，不能残留。
    assert.ok(fs.existsSync(pidFile), '检查命令应写出子进程 PID');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    let alive = true;
    for (let i = 0; i < 30 && alive; i += 1) {
      try {
        process.kill(childPid, 0);
        // 再等一会（taskkill 是异步/需要时间）
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, `超时后子进程 ${childPid} 不应继续存活（进程树未终止）`);
    // 证据：机器行与实际生效 timeoutMs（--timeout 800）。
    let ev = latestMachine(repo, id);
    assert.equal(ev.value.result, 'fail');
    assert.equal(ev.value.checks[0].timedOut, true);
    assert.equal(ev.value.checks[0].cmd, cmd, '机器行应记录实际 cmd');
    assert.equal(ev.value.checks[0].timeoutMs, 800, '机器行应记录 --timeout 覆盖后的生效 timeoutMs');
    const human = read(repo, `.trail/tasks/${id}/evidence.md`);
    assert.ok(human.includes(`timeoutMs 800`), '人读段应记录生效 timeoutMs');
    assert.ok(human.includes('cmd `'), '人读段应记录实际 cmd');
    // 配置检查（不带 --timeout）：记录配置的 timeoutMs（fixture 默认 600000）。
    r = runTrail(repo, ['verify', '--name', 'test']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = latestMachine(repo, id);
    assert.equal(ev.value.checks[0].name, 'test');
    assert.ok(ev.value.checks[0].cmd.includes('tests ok'));
    assert.equal(ev.value.checks[0].timeoutMs, 600000);
    // 旧 evidence（无 cmd/timeoutMs 字段）仍可解析，不阻塞 next/close 门禁逻辑。
    const oldText = lf(read(repo, `.trail/tasks/${id}/evidence.md`))
      .replace(/,?"cmd":"[^"]*(?:\\.[^"]*)*"/g, '')
      .replace(/,?"timeoutMs":\d+/g, '');
    write(repo, `.trail/tasks/${id}/evidence.md`, oldText);
    r = runTrail(repo, ['next']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^下一步：/m);
    // 旧证据上的 verify 追加新 Run 仍记录新字段。
    r = runTrail(repo, ['verify', '--name', 'test']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = latestMachine(repo, id);
    assert.equal(ev.value.run, 3, '追加为 Run 3');
    assert.equal(ev.value.checks[0].timeoutMs, 600000);
  } finally {
    cleanup(repo);
  }
});

// ---------------------------------------------------------------------------
// AC-14 installer：首次安装 / 未提交安装改动才打印「首次安装先 commit」
// ---------------------------------------------------------------------------
test('AC-14 installer：首次安装或未提交安装改动时提示先 commit；非首次且已提交的重跑/更新不提示，退出码不变', () => {
  const repo = makeRepo();
  try {
    // 首次安装：打印 0) 提示，退出码 0。
    let r = runInstall(repo, ['--dsh']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /0\) 首次安装：先 git add -A && git commit -m "chore: install trail"/, '首次安装应提示先 commit');
    // 提交安装结果后重跑：非首次且无未提交安装改动 → 不再打印该提示，退出码仍 0。
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
    r = runInstall(repo, ['--dsh']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /首次安装：先 git add/, '非首次且已提交的重跑不应提示先 commit');
    assert.match(r.stdout, /受管文件：/, '仍输出正常安装摘要');
    // 再次无改动重跑（等价于已是最新）：仍不提示。
    r = runInstall(repo, ['--dsh']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /首次安装：先 git add/);
    // 存在未提交的安装改动：受管文件被删除并已提交，重装会补装出未提交的新文件 → 重新提示先 commit，退出码仍 0。
    fs.unlinkSync(path.join(repo, '.trail', 'templates', 'check.md'));
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: drop managed template']);
    r = runInstall(repo, ['--dsh']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /补装|复制 1/, '应补装缺失的受管文件');
    assert.match(r.stdout, /0\) 首次安装：先 git add -A && git commit -m "chore: install trail"/, '存在未提交安装改动时应提示先 commit');
    // --check 只读检查不打印下一步提示；退出码仍按受管文件与清单一致性判定（补装后一致 → 0）。
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /首次安装：先 git add/);
  } finally {
    cleanup(repo);
  }
});
