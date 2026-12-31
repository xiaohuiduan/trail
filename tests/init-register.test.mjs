import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KIT,
  makeRepo,
  makeTrellisRepo,
  installRepo,
  cleanup,
  runNode,
  runInstall,
  git,
  read,
  write,
  exists,
  homeEnv,
} from './helpers.mjs';

const INSTALLER = path.join(KIT, 'install.mjs');
const BIN = path.join(KIT, 'bin', 'trail.mjs');

/** 每次测试用独立临时 HOME，避免读/写真实 ~/.trail，并保证从空索引开始。 */
function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-init-home-'));
  return { home, cleanup: () => cleanup(home) };
}

function indexPath(home) {
  return path.join(home, '.trail', 'panel-repos.json');
}

function readIndex(home) {
  const file = indexPath(home);
  const raw = fs.readFileSync(file, 'utf8');
  return { raw, json: JSON.parse(raw) };
}

/** 不同平台对路径大小写的比较：Windows 上 realpath 可能改变短名/大小写，统一用 realpath 后按平台语义比较。 */
function samePath(a, b) {
  const ra = fs.realpathSync(a);
  const rb = fs.realpathSync(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

test('AC-1 首次 trail init --dsh 成功：在 HOME/.trail/panel-repos.json 登记目标仓库主工作树根，并输出已登记', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  try {
    const r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /面板索引：已登记仓库/, 'stdout 应说明已登记');
    assert.ok(r.stdout.includes(repo), 'stdout 应给出登记的路径');

    const { json, raw } = readIndex(home);
    assert.equal(json.version, 1, '索引 version 必须为 1');
    assert.equal(json.repos.length, 1, '首次登记应恰有一个仓库');
    assert.ok(path.isAbsolute(json.repos[0]), '索引应存绝对路径');
    assert.ok(samePath(json.repos[0], repo), `索引应指向目标仓库根：${json.repos[0]}`);
    assert.ok(raw.endsWith('\n'), '索引文件以换行结尾（与 panel --add-repo 一致）');
    assert.equal(raw, `${JSON.stringify({ version: 1, repos: json.repos }, null, 2)}\n`, '格式与 trail panel --add-repo 写入一致');
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-1/AC-2 直接 node install.mjs --init 也登记；重复 init 幂等且保留其它仓库', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  const other = makeRepo();
  try {
    // 直接调用底层安装器（不经全局 trail）同样登记。
    const first = runNode([INSTALLER, '--init', '--dsh', '--target', repo], { cwd: KIT, env: homeEnv(home) });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /面板索引：已登记仓库/);
    let { json } = readIndex(home);
    assert.equal(json.repos.length, 1);
    assert.ok(samePath(json.repos[0], repo));

    // 先让另一个仓库进入索引（模拟已有其它仓库）；再对同一仓库 init：只保留/追加，不重复、不覆盖。
    const rOther = runNode([BIN, 'init', '--dsh', '--target', other], { cwd: other, env: homeEnv(home) });
    assert.equal(rOther.status, 0, rOther.stdout + rOther.stderr);
    ({ json } = readIndex(home));
    assert.equal(json.repos.length, 2, '两个仓库都应在索引中');

    // 再次 init 同一仓库：不重复写入，输出说明已在索引中。
    const beforeRaw = readIndex(home).raw;
    const again = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /已在索引中/, '重复 init 应说明仓库已在索引中');
    const afterRaw = readIndex(home).raw;
    assert.equal(afterRaw, beforeRaw, '重复 init 不应改写索引');
    ({ json } = readIndex(home));
    assert.equal(json.repos.length, 2, '重复 init 不应产生重复条目');
    assert.deepEqual(
      json.repos.map((p) => fs.realpathSync(p).toLowerCase()).sort(),
      [repo, other].map((p) => fs.realpathSync(p).toLowerCase()).sort(),
      '两个仓库都应保留',
    );
  } finally {
    cleanup(repo);
    cleanup(other);
    rmHome();
  }
});

test('AC-2 索引已有其它仓库时只追加不覆盖（不相关的其它索引内容与手写格式）', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  const other = makeRepo();
  try {
    fs.mkdirSync(path.dirname(indexPath(home)), { recursive: true });
    fs.writeFileSync(indexPath(home), `${JSON.stringify({ version: 1, repos: [other] }, null, 2)}\n`, 'utf8');
    const r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { json } = readIndex(home);
    assert.equal(json.version, 1);
    assert.equal(json.repos.length, 2, '应追加到已有索引');
    assert.ok(json.repos.some((p) => samePath(p, other)), '原有仓库应保留');
    assert.ok(json.repos.some((p) => samePath(p, repo)), '新仓库应追加');
  } finally {
    cleanup(repo);
    cleanup(other);
    rmHome();
  }
});

test('AC-3 --target 指向子目录或 linked worktree 时登记主工作树根，不是 worktree/子目录', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  try {
    // 子目录：安装到仓库根，登记主工作树根。
    const sub = path.join(repo, 'src');
    const r1 = runNode([BIN, 'init', '--dsh', '--target', sub], { cwd: KIT, env: homeEnv(home) });
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    assert.ok(exists(repo, '.trail/trail.mjs'), '子目录目标应安装到仓库根');
    let { json } = readIndex(home);
    assert.equal(json.repos.length, 1);
    assert.ok(samePath(json.repos[0], repo), `子目录应登记主工作树根：${json.repos[0]}`);

    // linked worktree：安装到 worktree 根，但登记的是主工作树根。
    const wtDir = path.join(repo, '.trail', 'worktrees', 'register-wt');
    git(repo, ['worktree', 'add', '-b', 'register-wt-branch', wtDir, 'HEAD']);
    const r2 = runNode([BIN, 'init', '--dsh', '--target', wtDir], { cwd: KIT, env: homeEnv(home) });
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.ok(exists(wtDir, '.trail/trail.mjs'), 'worktree 应安装在自己的根');
    ({ json } = readIndex(home));
    assert.equal(json.repos.length, 1, 'worktree 不应产生第二条主仓重复项');
    assert.ok(samePath(json.repos[0], repo), `worktree 应登记主工作树根：${json.repos[0]}`);
    assert.ok(!samePath(json.repos[0], wtDir), '不应登记 worktree 路径');

    // linked worktree 的子目录同样登记主工作树根。
    const wtSub = path.join(wtDir, 'src');
    const beforeRaw = readIndex(home).raw;
    const r3 = runNode([BIN, 'init', '--dsh', '--target', wtSub], { cwd: KIT, env: homeEnv(home) });
    assert.equal(r3.status, 0, r3.stdout + r3.stderr);
    assert.match(r3.stdout, /已在索引中/, 'worktree 子目录应命中已登记的主工作树根');
    assert.equal(readIndex(home).raw, beforeRaw, '命中主仓后不应再写索引');
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-4 --dry-run、--check、参数错误、受管文件冲突退出 1 都不创建/不改变索引', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  const conflictRepo = makeRepo();
  try {
    // --dry-run：不写索引。
    let r = runNode([BIN, 'init', '--dsh', '--target', repo, '--dry-run'], { cwd: repo, env: homeEnv(home), allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, '--dry-run 不应创建索引');

    // --check：对已安装仓库只读；先正常安装建索引，再删除索引场景。
    r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rawAfterInstall = readIndex(home).raw;
    r = runNode([BIN, 'init', '--check', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readIndex(home).raw, rawAfterInstall, '--check 不应改动索引');

    // 参数错误（缺宿主开关退出 2）：不改索引。
    const fresh = makeRepo();
    try {
      r = runNode([BIN, 'init', '--target', fresh], { cwd: fresh, env: homeEnv(home), allowFail: true, input: '' });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.equal(readIndex(home).raw, rawAfterInstall, '参数错误不应改动索引');
      assert.equal(fs.existsSync(indexPath(home)), true);

      // 受管文件冲突导致安装退出 1：另一个仓库先非 init 安装、改一个受管文件，再 init 出冲突并确认索引不变。
      installRepo(conflictRepo, { extra: ['--dsh'] });
      write(conflictRepo, '.trail/trail.mjs', `${read(conflictRepo, '.trail/trail.mjs')}\n// user edit\n`);
      r = runNode([BIN, 'init', '--dsh', '--target', conflictRepo], { cwd: conflictRepo, env: homeEnv(home), allowFail: true });
      assert.equal(r.status, 1, `受管文件冲突应退出 1：${r.stdout}\n${r.stderr}`);
      assert.equal(readIndex(home).raw, rawAfterInstall, '冲突退出 1 不应改动索引');
      assert.ok(
        !readIndex(home).json.repos.some((p) => samePath(p, conflictRepo)),
        '冲突退出 1 的仓库不应进入索引',
      );
      assert.doesNotMatch(r.stdout, /面板索引：已登记仓库/, '失败时不应报告已登记');
    } finally {
      cleanup(fresh);
    }
  } finally {
    cleanup(repo);
    cleanup(conflictRepo);
    rmHome();
  }
});

test('AC-4 冲突退出 1：全新索引也不创建', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh'] });
    write(repo, '.trail/trail.mjs', `${read(repo, '.trail/trail.mjs')}\n// user edit\n`);
    // 清空该 HOME 的索引，模拟全新索引。
    fs.rmSync(path.dirname(indexPath(home)), { recursive: true, force: true });
    const r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home), allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, '安装失败（退出 1）不应创建索引');
    assert.doesNotMatch(r.stdout, /面板索引：已登记仓库/, '失败时不应报告已登记');
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-4 Trellis 迁移中止（非交互未指定导入）与 --dry-run 不写索引', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeTrellisRepo();
  try {
    const r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: KIT, env: homeEnv(home), allowFail: true });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, 'Trellis 非交互中止不应写索引');

    const dry = runNode([BIN, 'init', '--dsh', '--target', repo, '--dry-run'], { cwd: KIT, env: homeEnv(home) });
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, 'Trellis dry-run 不应写索引');
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-5 索引损坏：安装仍成功退出 0、索引原样保留、输出给出路径/原因/修复命令', () => {
  for (const [label, corrupt] of [
    ['非法 JSON', '{ broken json\n'],
    ['结构不符', `${JSON.stringify({ version: 1, repos: 'not-an-array' }, null, 2)}\n`],
  ]) {
    const { home, cleanup: rmHome } = tempHome();
    const repo = makeRepo();
    try {
      fs.mkdirSync(path.dirname(indexPath(home)), { recursive: true });
      fs.writeFileSync(indexPath(home), corrupt, 'utf8');
      const r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
      assert.equal(r.status, 0, `${label}：安装应仍成功：${r.stdout}\n${r.stderr}`);
      assert.equal(fs.readFileSync(indexPath(home), 'utf8'), corrupt, `${label}：损坏索引必须原样保留`);
      assert.match(r.stdout, /面板索引损坏/, `${label}：应报出面板索引损坏`);
      assert.ok(r.stdout.includes(indexPath(home)), `${label}：应报出索引路径`);
      assert.match(r.stdout, /原因：/, `${label}：应报出失败原因`);
      assert.match(r.stdout, /trail panel --add-repo/, `${label}：应给出 --add-repo 修复命令`);
      assert.ok(r.stdout.includes(repo), `${label}：修复命令应包含目标仓库路径`);
      assert.equal(exists(repo, '.trail/trail.mjs'), true, '安装本身应完成');
    } finally {
      cleanup(repo);
      rmHome();
    }
  }
});

test('AC-6 trail uninstall 与 trail update 不写索引（缺失不创建、已有不改动）', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  const other = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    installRepo(other, { extra: ['--dsh'] });
    // 从空 HOME 开始，先 uninstall：不创建索引。
    let r = runNode([BIN, 'uninstall'], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, 'uninstall 不应创建索引');

    // 重新安装 repo（会登记），再 update：索引保持原样。
    r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rawBefore = readIndex(home).raw;

    r = runNode([BIN, 'update', '--dry-run'], { cwd: other, env: homeEnv(home), allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readIndex(home).raw, rawBefore, 'update --dry-run 不应写索引');

    r = runNode([BIN, 'update'], { cwd: other, env: homeEnv(home), allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readIndex(home).raw, rawBefore, 'update 不应写索引');

    // 再 uninstall repo：已有索引也不被改动。
    r = runNode([BIN, 'uninstall'], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readIndex(home).raw, rawBefore, 'uninstall 不应改动索引');
    const { json } = readIndex(home);
    assert.ok(json.repos.some((p) => samePath(p, repo)), 'uninstall 不应移除已登记仓库');
  } finally {
    cleanup(repo);
    cleanup(other);
    rmHome();
  }
});

test('AC-6 底层 install.mjs --update / --uninstall 不写索引', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh'] });
    // installRepo 走的是非 --init 路径，不应登记；对 HOME 的索引保持缺失。
    assert.equal(fs.existsSync(indexPath(home)), false, '非 --init 安装不登记索引');
    // 通过底层安装器安装（--dsh 非 --init），也不登记。
    let r = runInstall(repo, ['--dsh'], { env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, '底层 --dsh 安装不登记索引');
    r = runInstall(repo, ['--update'], { env: homeEnv(home), allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, '底层 --update 不写索引');
    r = runInstall(repo, ['--uninstall'], { env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(indexPath(home)), false, '底层 --uninstall 不写索引');
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-5/AC-2 索引损坏时重复 init 仍不覆盖；修好后再 init 才登记', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  try {
    fs.mkdirSync(path.dirname(indexPath(home)), { recursive: true });
    const corrupt = '{ bad json\n';
    fs.writeFileSync(indexPath(home), corrupt, 'utf8');
    let r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(indexPath(home), 'utf8'), corrupt);
    r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(indexPath(home), 'utf8'), corrupt, '再次 init 仍不能覆盖损坏索引');

    // 按提示修复（删除损坏索引）后，再次 init 正常登记。
    fs.rmSync(indexPath(home), { force: true });
    r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /面板索引：已登记仓库/);
    const { json } = readIndex(home);
    assert.equal(json.repos.length, 1);
    assert.ok(samePath(json.repos[0], repo));
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-1 显式宿主组合（--dsh --zcode）与默认当前目录（cwd=仓库根）也登记；不登记 --target 之外的其他目录', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  const other = makeRepo();
  try {
    const r = runNode([BIN, 'init', '--dsh', '--zcode'], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { json } = readIndex(home);
    assert.equal(json.repos.length, 1, '只登记目标仓库，不登记其它仓库');
    assert.ok(samePath(json.repos[0], repo));
    assert.ok(!json.repos.some((p) => samePath(p, other)), '不应登记未被 --target 提到的仓库');
  } finally {
    cleanup(repo);
    cleanup(other);
    rmHome();
  }
});

test('AC-2 大小写/等价路径去重：已登记路径与目标 realpath 相同不重复写（Windows 大小写不敏感）', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh'] });
    // 手工用不同大小写/等价写法写入索引（如盘符小写或末尾分隔符）。
    fs.mkdirSync(path.dirname(indexPath(home)), { recursive: true });
    const alt = process.platform === 'win32' ? repo.toLowerCase() : path.resolve(repo);
    fs.writeFileSync(indexPath(home), `${JSON.stringify({ version: 1, repos: [alt] }, null, 2)}\n`, 'utf8');
    const before = readIndex(home).raw;
    const r = runNode([BIN, 'init', '--dsh', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已在索引中/, '等价路径应被视为已登记');
    assert.equal(readIndex(home).raw, before, '等价路径不应重复写入');
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-1 脚本/非交互路径：--no-hooks 下 init 仍成功并登记；本测试写索引前确认 HOME 隔离标记', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  try {
    const r = runNode([BIN, 'init', '--dsh', '--no-hooks', '--target', repo], { cwd: repo, env: homeEnv(home) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { json } = readIndex(home);
    assert.ok(samePath(json.repos[0], repo));
    // 隔离自检：索引确实在临时 HOME 下，而非真实用户目录。
    assert.ok(indexPath(home).startsWith(home));
  } finally {
    cleanup(repo);
    rmHome();
  }
});

test('AC-5 返工：os.homedir() 抛错（拿不到索引路径）时 init 仍退出 0，dry-run 也退出 0 并给出警告', () => {
  const { home, cleanup: rmHome } = tempHome();
  const repo = makeRepo();
  const dryRepo = makeRepo();
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-homedir-shim-'));
  const shim = path.join(shimDir, 'throw-homedir.cjs');
  // 预加载脚本让 os.homedir() 抛错，模拟 HOME/USERPROFILE 不可用；只影响子进程。
  fs.writeFileSync(
    shim,
    "const os = require('node:os');\nos.homedir = () => { throw new Error('simulated homedir failure'); };\n",
    'utf8',
  );
  try {
    // dry-run：不写索引、退出码 0，并说明拿不到索引路径。
    const dry = runNode(['--require', shim, INSTALLER, '--init', '--dsh', '--target', dryRepo, '--dry-run'], {
      cwd: dryRepo,
      env: homeEnv(home),
      allowFail: true,
    });
    assert.equal(dry.status, 0, `homedir 抛错时 dry-run 应退出 0：${dry.stdout}\n${dry.stderr}`);
    assert.match(dry.stdout, /无法确定索引路径/, 'dry-run 应说明拿不到索引路径');
    assert.match(dry.stdout, /simulated homedir failure/, 'dry-run 应给出原因');
    assert.equal(fs.existsSync(indexPath(home)), false, 'dry-run 不应创建索引');
    assert.equal(exists(dryRepo, '.trail/trail.mjs'), false, 'dry-run 不应安装');

    // 正式 init：安装仍完成、退出码 0、索引不写，stdout 给出未登记原因与修复命令。
    const r = runNode(['--require', shim, INSTALLER, '--init', '--dsh', '--target', repo], {
      cwd: repo,
      env: homeEnv(home),
      allowFail: true,
    });
    assert.equal(r.status, 0, `homedir 抛错时 init 应仍退出 0（登记失败只警告）：${r.stdout}\n${r.stderr}`);
    assert.equal(exists(repo, '.trail/trail.mjs'), true, '安装文件应已写入');
    assert.equal(fs.existsSync(indexPath(home)), false, '拿不到索引路径时不应创建索引');
    assert.match(r.stdout, /面板索引未自动登记/, 'init 应输出未自动登记警告');
    assert.match(r.stdout, /无法确定面板索引路径/, 'init 应给出未登记原因');
    assert.match(r.stdout, /simulated homedir failure/, 'init 应带出底层错误原因');
    assert.match(r.stdout, /修复：/, 'init 应给出修复指引');
    assert.match(r.stdout, /trail panel --add-repo/, 'init 应给出修复命令');
    assert.doesNotMatch(r.stdout, /面板索引：已登记仓库|仓库已在索引中/, '拿不到索引路径时不应报告已登记');
    assert.doesNotMatch(r.stderr, /面板索引/, '登记失败只警告，不应写 stderr 错误');
  } finally {
    cleanup(repo);
    cleanup(dryRepo);
    cleanup(shimDir);
    rmHome();
  }
});

test('文档与帮助：init 自动登记的说明出现在 README、两份帮助与项目内 --help', () => {
  const installHelp = runNode([INSTALLER, '--help']).stdout;
  const binHelp = runNode([BIN, '--help']).stdout;
  const readme = read(KIT, 'README.md');
  for (const [label, text] of [
    ['install --help', installHelp],
    ['bin --help', binHelp],
    ['README', readme],
  ]) {
    assert.match(text, /主工作树根/, `${label} 应说明登记主工作树根`);
    assert.match(text, /panel-repos\.json/, `${label} 应说明索引文件`);
    assert.match(text, /宿主的用户级配置/, `${label} 应把旧口径收窄`);
  }
  assert.match(installHelp, /trail init 安装成功[^\n]*登记/);
  assert.match(binHelp, /trail init 成功会自动登记|安装成功（退出码 0）后[^\n]*登记/);
  assert.match(readme, /trail init[^\n]*安装成功[^\n]*自动[^\n]*登记|trail init[^\n]*成功[^\n]*自动[^\n]*登记/);
});
