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
  runNode,
  runInstall,
  read,
  write,
  exists,
  cleanEnv,
  hostFlags,
} from './helpers.mjs';
import { sha256FileCanonical, sha256TextCanonical } from '../.trail/lib/util.mjs';
import { resolveConflictsInteractive, doUpdate } from '../install.mjs';

const BIN = path.join(KIT, 'bin', 'trail.mjs');
const MANIFEST = '.trail/.install-manifest.json';
const UPGRADE_REL = '.zcode/commands/trail-debug.md';
const UPGRADE_REL_2 = '.agents/skills/trail-check/SKILL.md';
const CONFLICT_REL = '.agents/skills/trail-think/SKILL.md';
const CONFLICT_REL_A = '.agents/skills/trail-check/SKILL.md';
const CONFLICT_REL_B = '.agents/skills/trail-think/SKILL.md';
const MISSING_REL = '.agents/skills/trail-gotchas/SKILL.md';
const KEEP_REL = '.zcode/commands/trail-continue.md';
const CLI_VERSION = JSON.parse(fs.readFileSync(path.join(KIT, 'package.json'), 'utf8')).version;

function readManifest(repo) {
  return JSON.parse(read(repo, MANIFEST));
}

function writeManifest(repo, manifest) {
  write(repo, MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** 模拟旧版安装：调用方模板是当前 KIT，项目里的受管文件是旧内容且清单记录旧哈希。 */
function markOld(repo, rels) {
  const m = readManifest(repo);
  const olds = {};
  for (const rel of rels) {
    const tpl = read(KIT, rel);
    const old = `${tpl.trimEnd()}\n\n<!-- old installed version -->\n`;
    write(repo, rel, old);
    m.files[rel] = sha256TextCanonical(old);
    olds[rel] = old;
  }
  writeManifest(repo, m);
  return olds;
}

function userEdit(repo, rel, suffix = '\n<!-- local user edit -->\n') {
  const content = `${read(repo, rel).trimEnd()}${suffix}`;
  write(repo, rel, content);
  return content;
}

function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) {
        out[`${rel}/`] = '<dir>';
        walk(abs);
      } else {
        out[rel] = fs.readFileSync(abs).toString('base64');
      }
    }
  };
  walk(root);
  return out;
}

function runUpdate(repo, args = [], opts = {}) {
  return runNode([BIN, 'update', ...args], { cwd: repo, timeout: 30000, allowFail: true, ...opts });
}

function runUpgrade(args = [], opts = {}) {
  return runNode([BIN, 'upgrade', ...args], { cwd: opts.cwd || KIT, timeout: 30000, allowFail: true, ...opts });
}

function backups(repo) {
  const dir = path.join(repo, '.trail', '.backups');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map((name) => ({ name, content: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

/** 两个冲突（A/B 按受管清单顺序）+ 一个可自动升级的旧文件 + 旧 kitVersion。 */
function setupConflicts(repo) {
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  markOld(repo, [UPGRADE_REL]);
  const editA = userEdit(repo, CONFLICT_REL_A);
  const editB = userEdit(repo, CONFLICT_REL_B);
  const m = readManifest(repo);
  m.kitVersion = '0.1.0';
  writeManifest(repo, m);
  return { editA, editB, m };
}

function hasBackupFor(repo, rel) {
  return backups(repo).some((b) => b.name.startsWith(`${rel.split('/').join('__')}.update-`));
}

/** 走 doUpdate 上层路径，注入交互回答与日志，覆盖「决策 -> 落盘 -> 清单 -> 退出码」。 */
async function runUpdateInteractive(repo, answers) {
  const logs = [];
  const errors = [];
  const queue = [...answers];
  let asks = 0;
  const code = await doUpdate(repo, {}, {
    isTTY: true,
    ask: async () => {
      asks += 1;
      return queue.length ? queue.shift() : null;
    },
    log: (line) => logs.push(String(line)),
    error: (line) => errors.push(String(line)),
  });
  return { code, stdout: logs.join('\n'), stderr: errors.join('\n'), asks };
}

/** 在 PATH 前置一个临时 bin 目录；保留原有 Path/PATH 键名大小写，避免 Windows 上双 PATH。
 *  replace=true 时只用该目录作为 PATH（用于确认找不到 npm，避免误调用真实 npm）。 */
function envWithPath(binDir, extra = {}, { replace = false } = {}) {
  const base = cleanEnv();
  const env = {};
  let hasPath = false;
  for (const [k, v] of Object.entries(base)) {
    if (k.toLowerCase() === 'path') {
      env[k] = replace ? binDir : `${binDir}${path.delimiter}${v}`;
      hasPath = true;
    } else {
      env[k] = v;
    }
  }
  if (!hasPath) env.PATH = binDir;
  return { ...env, ...extra };
}

/** 伪造 npm：POSIX 写可执行 sh 包装，Windows 写 npm.cmd 批处理，统一由 Node 脚本记录参数。
 *  npm 目录带空格、模拟全局目录带中文和空格，用来锁住路径传递。
 *  install -g 成功时把包写进模拟全局目录；root -g 输出该目录，可用 FAKE_NPM_ROOT_FAIL 模拟查询失败。 */
function makeFakeNpm() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-fake-npm-'));
  const dir = path.join(baseDir, 'npm dir');
  fs.mkdirSync(dir);
  const globalRoot = path.join(baseDir, '全局 包目录');
  const logFile = path.join(baseDir, 'calls.ndjson');
  const script = path.join(dir, 'fake-npm.cjs');
  fs.writeFileSync(
    script,
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const args = process.argv.slice(2);',
      "if (process.env.FAKE_NPM_LOG) fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(args) + '\\n');",
      "if (args[0] === 'root') {",
      "  if (process.env.FAKE_NPM_ROOT_FAIL === '1') {",
      "    process.stderr.write('FAKE-NPM-ROOT-FAILED\\n');",
      '    process.exit(5);',
      '  }',
      "  process.stdout.write(process.env.FAKE_NPM_GLOBAL_ROOT + '\\n');",
      '  process.exit(0);',
      '}',
      "process.stdout.write('FAKE-NPM-ARGS ' + args.join(' ') + '\\n');",
      "if (process.env.FAKE_NPM_STDERR) process.stderr.write(process.env.FAKE_NPM_STDERR);",
      "const exitCode = Number(process.env.FAKE_NPM_EXIT || 0);",
      "if (args[0] === 'install' && exitCode === 0) {",
      "  const mode = process.env.FAKE_NPM_PACKAGE_MODE || 'normal';",
      "  if (mode !== 'missing') {",
      '    const pkgDir = path.join(process.env.FAKE_NPM_GLOBAL_ROOT, "@trail-workflow", "trail");',
      '    fs.mkdirSync(pkgDir, { recursive: true });',
      "    const version = mode === 'empty' ? '' : (process.env.FAKE_NPM_INSTALL_VERSION || '9.8.7');",
      "    const content = mode === 'bad-json' ? '{not json' : JSON.stringify({ name: '@trail-workflow/trail', version });",
      "    fs.writeFileSync(path.join(pkgDir, 'package.json'), content, 'utf8');",
      '  }',
      '}',
      'process.exit(exitCode);',
      '',
    ].join('\n'),
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'npm.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\nexit /b %errorlevel%\r\n`, 'ascii');
  } else {
    const sh = path.join(dir, 'npm');
    fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
    fs.chmodSync(sh, 0o755);
  }
  const fake = {
    dir,
    globalRoot,
    logFile,
    env(extra = {}) {
      return envWithPath(dir, { FAKE_NPM_LOG: logFile, FAKE_NPM_GLOBAL_ROOT: globalRoot, ...extra });
    },
    calls() {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    installCalls() {
      return fake.calls().filter((args) => args[0] === 'install');
    },
    rootCalls() {
      return fake.calls().filter((args) => args[0] === 'root');
    },
    reset() {
      fs.rmSync(logFile, { force: true });
    },
    cleanup() {
      cleanup(baseDir);
    },
  };
  return fake;
}

function makeEmptyDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trail-empty-bin-'));
}

test('AC-1/AC-2/AC-3 trail upgrade --dry-run/--tag 打印命令且不调用 npm，非法 tag 被拒', () => {
  const fake = makeFakeNpm();
  const outside = makeEmptyDir();
  try {
    let r = runUpgrade(['--help'], { cwd: outside });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /trail upgrade \[--tag <tag\|版本>\] \[--dry-run\]/);
    assert.match(r.stdout, /npm/);
    assert.match(r.stdout, /--dry-run/);

    // 项目外即可使用；dry-run 不调用 npm、不写任何文件、退出 0。
    const outsideBefore = snapshot(outside);
    for (const args of [
      ['--dry-run'],
      ['--dry-run', '--tag', 'beta'],
      ['--tag', '1.2.3', '--dry-run'],
    ]) {
      r = runUpgrade(args, { cwd: outside, env: fake.env({ FAKE_NPM_EXIT: '9' }) });
      assert.equal(r.status, 0, `${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
    }
    const dryOutputs = [
      runUpgrade(['--dry-run'], { cwd: outside, env: fake.env() }).stdout,
      runUpgrade(['--dry-run', '--tag', 'beta'], { cwd: outside, env: fake.env() }).stdout,
      runUpgrade(['--tag', '1.2.3', '--dry-run'], { cwd: outside, env: fake.env() }).stdout,
    ];
    assert.ok(dryOutputs[0].includes('npm install -g @trail-workflow/trail@latest'), dryOutputs[0]);
    assert.ok(dryOutputs[1].includes('npm install -g @trail-workflow/trail@beta'), dryOutputs[1]);
    assert.ok(dryOutputs[2].includes('npm install -g @trail-workflow/trail@1.2.3'), dryOutputs[2]);
    for (const out of dryOutputs) {
      assert.ok(!out.includes('（版本'), `dry-run 不应打印版本号：\n${out}`);
      assert.ok(!out.includes('未能读取当前安装版本'), `dry-run 不应读取版本：\n${out}`);
    }
    assert.deepEqual(snapshot(outside), outsideBefore, 'dry-run 不应修改任何文件');
    assert.equal(fs.existsSync(fake.globalRoot), false, 'dry-run 不应调用 npm 写入模拟全局包');
    assert.equal(fake.calls().length, 0, 'dry-run 不应调用 npm');
    assert.equal(fake.rootCalls().length, 0, 'dry-run 不应查询 npm 全局目录');

    // 非法 tag 拒绝且不调用 npm，退出 2。
    for (const args of [
      ['--tag', 'bad tag'],
      ['--tag', 'evil@1.0.0'],
      ['--tag', 'a/b'],
      ['--tag', 'x;y'],
      ['--tag', '--dry-run'],
      ['--tag='],
      ['--tag'],
      ['extra-positional'],
    ]) {
      r = runUpgrade(args, { cwd: outside, env: fake.env() });
      assert.equal(r.status, 2, `${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.trim().length > 0, `应输出错误原因：${args.join(' ')}`);
    }
    assert.equal(fake.calls().length, 0, '非法参数不应调用 npm');

    // 缺 npm：找不到失败原因与下一步，退出 1，不改项目文件。
    const empty = makeEmptyDir();
    try {
      const before = fs.readdirSync(outside).sort();
      r = runUpgrade([], { cwd: outside, env: envWithPath(empty, {}, { replace: true }) });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /找不到 npm|无法运行 npm/);
      assert.match(r.stderr, /PATH|下一步/);
      assert.deepEqual(fs.readdirSync(outside).sort(), before);
    } finally {
      cleanup(empty);
    }
  } finally {
    fake.cleanup();
    cleanup(outside);
  }
});

test('AC-1/AC-2/AC-3 trail upgrade 实际执行：传参、打印实际版本、透传 npm 退出码、失败提示', () => {
  const fake = makeFakeNpm();
  const outside = makeEmptyDir();
  try {
    for (const [args, expectedTag] of [
      [[], 'latest'],
      [['--tag', 'beta'], 'beta'],
      [['--tag', '1.2.3'], '1.2.3'],
    ]) {
      const r = runUpgrade(args, { cwd: outside, env: fake.env() });
      assert.equal(r.status, 0, `${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
      assert.ok(
        r.stdout.includes(`✓ 已更新全局 CLI：@trail-workflow/trail@${expectedTag}（版本 9.8.7）`),
        `应打印对应的安装目标与实际版本号：\n${r.stdout}`,
      );
      assert.ok(r.stdout.includes('这是 npm 全局安装'), `应保留第二行 npm 全局安装说明：\n${r.stdout}`);
      assert.ok(!r.stdout.includes(`（版本 ${expectedTag}）`), `不能把 tag 当作版本号：\n${r.stdout}`);
      assert.ok(!r.stdout.includes(`（版本 @${expectedTag}）`), `不能把发行标签当作版本号：\n${r.stdout}`);
      assert.ok(!r.stdout.includes('未能读取当前安装版本'), `读取成功时不应出现读取失败提示：\n${r.stdout}`);
      assert.match(r.stdout, /npm 全局安装/);
    }
    assert.deepEqual(fake.installCalls(), [
      ['install', '-g', '@trail-workflow/trail@latest'],
      ['install', '-g', '@trail-workflow/trail@beta'],
      ['install', '-g', '@trail-workflow/trail@1.2.3'],
    ]);
    assert.deepEqual(fake.rootCalls(), [
      ['root', '-g'],
      ['root', '-g'],
      ['root', '-g'],
    ]);

    // 按 npm 退出码返回，并给出失败原因与下一步；不改项目文件。
    fake.reset();
    const before = fs.readdirSync(outside).sort();
    let r = runUpgrade([], { cwd: outside, env: fake.env({ FAKE_NPM_EXIT: '7', FAKE_NPM_STDERR: 'npm ERR! denied\n' }) });
    assert.equal(r.status, 7, r.stdout + r.stderr);
    assert.match(r.stderr, /npm 全局安装失败/);
    assert.match(r.stderr, /退出码 7/);
    assert.match(r.stderr, /检查 npm、PATH、全局安装权限与网络/);
    assert.ok(!r.stdout.includes('（版本'), `升级失败不应打印版本号：\n${r.stdout}`);
    assert.ok(!r.stdout.includes('未能读取当前安装版本'), `升级失败不应读取版本：\n${r.stdout}`);
    assert.deepEqual(fake.calls(), [['install', '-g', '@trail-workflow/trail@latest']], '安装失败后不应再查询 npm 全局目录');
    assert.deepEqual(fs.readdirSync(outside).sort(), before);

    // 模拟全局目录里已有旧版本；升级失败不读取它冒充新版本，也不留下任何新文件。
    fake.reset();
    const pkgFile = path.join(fake.globalRoot, '@trail-workflow', 'trail', 'package.json');
    const beforePackage = fs.readFileSync(pkgFile, 'utf8');
    r = runUpgrade(['--tag', 'beta'], { cwd: outside, env: fake.env({ FAKE_NPM_EXIT: '3' }) });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /npm 全局安装失败/);
    assert.ok(!r.stdout.includes('（版本'), `升级失败不应打印版本号：\n${r.stdout}`);
    assert.ok(!r.stdout.includes('9.8.7'), `升级失败不应显示旧版本：\n${r.stdout}`);
    assert.deepEqual(fake.calls(), [['install', '-g', '@trail-workflow/trail@beta']]);
    assert.equal(fake.rootCalls().length, 0, '升级失败不应调用 npm root -g');
    assert.equal(fs.readFileSync(pkgFile, 'utf8'), beforePackage, '升级失败不应改动已有全局包');
  } finally {
    fake.cleanup();
    cleanup(outside);
  }
});

test('AC-2 升级成功但版本读取失败：退出 0、保留成功提示并提示 trail --version 确认，不打印猜测版本', () => {
  const fake = makeFakeNpm();
  const outside = makeEmptyDir();
  const hint = '未能读取当前安装版本，可运行 trail --version 确认';
  try {
    const cases = [
      { name: '缺少 package.json', env: { FAKE_NPM_PACKAGE_MODE: 'missing' } },
      { name: '版本号为空', env: { FAKE_NPM_PACKAGE_MODE: 'empty' } },
      { name: 'package.json 损坏', env: { FAKE_NPM_PACKAGE_MODE: 'bad-json' } },
      { name: 'npm root -g 查询失败', env: { FAKE_NPM_ROOT_FAIL: '1' } },
    ];
    for (const [i, c] of cases.entries()) {
      fake.reset();
      const root = path.join(fake.dir, `失败 场景 ${i}`);
      const before = snapshot(outside);
      const r = runUpgrade(['--tag', 'beta'], {
        cwd: outside,
        env: fake.env({ ...c.env, FAKE_NPM_GLOBAL_ROOT: root }),
      });
      assert.equal(r.status, 0, `${c.name}\n${r.stdout}\n${r.stderr}`);
      assert.match(
        r.stdout,
        /^✓ 已更新全局 CLI：@trail-workflow\/trail@beta$/m,
        `${c.name} 应保留不带猜测版本号的成功提示：\n${r.stdout}`,
      );
      assert.ok(r.stdout.includes('这是 npm 全局安装'), `${c.name} 应保留第二行 npm 全局安装说明：\n${r.stdout}`);
      assert.ok(r.stdout.includes(hint), `${c.name} 应提示无法读取版本：\n${r.stdout}`);
      assert.ok(!r.stdout.includes('（版本'), `${c.name} 不应打印任何猜测版本号：\n${r.stdout}`);
      assert.ok(!r.stdout.includes('9.8.7'), `${c.name} 不应打印模拟全局包里的版本：\n${r.stdout}`);
      assert.equal(r.stderr, '', `${c.name} 读取失败不应把升级成功改写成错误输出：\n${r.stderr}`);
      assert.deepEqual(fake.installCalls(), [['install', '-g', '@trail-workflow/trail@beta']], `${c.name} 应仍只安装一次`);
      assert.deepEqual(fake.rootCalls(), [['root', '-g']], `${c.name} 应查询 npm 全局目录一次`);
      assert.deepEqual(snapshot(outside), before, `${c.name} 不应修改项目外目录`);
    }
  } finally {
    fake.cleanup();
    cleanup(outside);
  }
});

test('AC-3 未改过的受管文件升级、改过的保留并报告冲突、用户数据不变；解决后重跑幂等', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const olds = markOld(repo, [UPGRADE_REL]);
    const userEditContent = userEdit(repo, CONFLICT_REL);
    const userVoice = userEdit(repo, '.trail/voice.md', '\n我的语气。\n');
    const userIndex = userEdit(repo, '.trail/INDEX.md', '\n- 我的笔记\n');
    write(repo, '.trail/tasks/demo/brief.md', '# 我的任务\n\n不要动任务记录。\n');
    write(repo, '.trail/journal/2026-12.md', '- 我的 journal\n');
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    cfg.myKey = 'keep-me';
    write(repo, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);

    const m0 = readManifest(repo);
    m0.kitVersion = '0.1.0';
    writeManifest(repo, m0);

    let r = runUpdate(repo, [], { input: 'y\n' });
    assert.equal(r.status, 1, `非交互无标志应退出 1：\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes(CONFLICT_REL), '应列出冲突路径');
    assert.match(r.stdout, /--force/);
    assert.match(r.stdout, /--skip-all/);
    assert.match(r.stdout, /--create-new/);
    assert.match(r.stdout, /非交互/);
    assert.equal(read(repo, UPGRADE_REL), read(KIT, UPGRADE_REL), '未改过的受管文件应升级到调用方模板');
    assert.equal(read(repo, CONFLICT_REL), userEditContent, '改过的受管文件必须保留原样');
    assert.equal(read(repo, '.trail/voice.md'), userVoice);
    assert.equal(read(repo, '.trail/INDEX.md'), userIndex);
    assert.equal(read(repo, '.trail/tasks/demo/brief.md'), '# 我的任务\n\n不要动任务记录。\n');
    assert.equal(read(repo, '.trail/journal/2026-12.md'), '- 我的 journal\n');
    assert.equal(JSON.parse(read(repo, '.trail/config.json')).myKey, 'keep-me');
    const m1 = readManifest(repo);
    assert.equal(m1.kitVersion, CLI_VERSION, '成功写入后应记录调用方版本');
    assert.equal(m1.files[UPGRADE_REL], sha256FileCanonical(path.join(KIT, ...UPGRADE_REL.split('/'))));
    assert.equal(m1.files[CONFLICT_REL], m0.files[CONFLICT_REL], '被跳过的冲突不能推进清单哈希');

    // 非交互默认跳过冲突，再跑一次仍提示同一冲突且不改任何文件。
    const snap1 = snapshot(repo);
    r = runUpdate(repo, []);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.deepEqual(snapshot(repo), snap1, '仍有未解决冲突时重跑不应写文件（幂等）');
    assert.ok(r.stdout.includes(CONFLICT_REL));
    assert.equal(read(repo, CONFLICT_REL), userEditContent);

    // --skip-all 仍退出 1 且不改原文件/哈希；也不产生 .new。
    r = runUpdate(repo, ['--skip-all']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(read(repo, CONFLICT_REL), userEditContent);
    assert.equal(readManifest(repo).files[CONFLICT_REL], m0.files[CONFLICT_REL]);
    assert.equal(exists(repo, `${CONFLICT_REL}.new`), false);
    assert.deepEqual(snapshot(repo), snap1);

    // 解决冲突（覆盖）后，再次运行立即成功且不写任何文件。
    r = runUpdate(repo, ['--force']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(read(repo, CONFLICT_REL), read(KIT, CONFLICT_REL));
    assert.equal(readManifest(repo).files[CONFLICT_REL], sha256FileCanonical(path.join(KIT, ...CONFLICT_REL.split('/'))));
    const snap2 = snapshot(repo);
    r = runUpdate(repo, []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已是最新/);
    assert.match(r.stdout, /未写任何文件/);
    assert.deepEqual(snapshot(repo), snap2, '已是最新时再运行不应写任何文件');
    assert.equal(olds[UPGRADE_REL], `${read(KIT, UPGRADE_REL).trimEnd()}\n\n<!-- old installed version -->\n`);
  } finally {
    cleanup(repo);
  }
});

test('AC-3/AC-8 缺失的受管文件补装；CRLF 工作区不算冲突；self 文件不冲突', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    markOld(repo, [UPGRADE_REL_2]);
    const m = readManifest(repo);
    m.kitVersion = '0.1.0';
    writeManifest(repo, m);

    // missing：目标不存在 → 补装并登记新哈希。
    assert.equal(exists(repo, MISSING_REL), true);
    fs.rmSync(path.join(repo, ...MISSING_REL.split('/')));
    // CRLF：未改过的受管文件换成 CRLF 仍按「相同」处理，不报冲突。
    const crlfRel = KEEP_REL;
    const lfContent = read(KIT, crlfRel);
    write(repo, crlfRel, lfContent.replace(/\r?\n/g, '\r\n'));
    // 旧版本文件也用 CRLF 存放，清单记录 LF 规范哈希：应识别为可升级而不是冲突。
    const oldTpl = read(KIT, UPGRADE_REL_2);
    const oldContent = `${oldTpl.trimEnd()}\n\n<!-- old installed version -->\n`;
    write(repo, UPGRADE_REL_2, oldContent.replace(/\r?\n/g, '\r\n'));

    let r = runUpdate(repo, []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(read(repo, MISSING_REL), read(KIT, MISSING_REL));
    assert.equal(read(repo, UPGRADE_REL_2), read(KIT, UPGRADE_REL_2));
    assert.equal(read(repo, crlfRel), lfContent.replace(/\r?\n/g, '\r\n'), 'CRLF 相同文件不应被重写');
    assert.doesNotMatch(r.stdout, /冲突（/);
    assert.match(r.stdout, /补装 1/);
    assert.match(r.stdout, /升级 1/);
    const mm = readManifest(repo);
    assert.equal(mm.files[MISSING_REL], sha256FileCanonical(path.join(KIT, ...MISSING_REL.split('/'))));
    assert.equal(mm.files[UPGRADE_REL_2], sha256FileCanonical(path.join(KIT, ...UPGRADE_REL_2.split('/'))));
    assert.equal(mm.kitVersion, CLI_VERSION);
    r = runUpdate(repo, []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已是最新/);

    // 本仓库自举（src == dest）：dry-run 只读，不应有冲突。
    const self = runUpdate(KIT, ['--dry-run']);
    assert.equal(self.status, 0, self.stdout + self.stderr);
    assert.match(self.stdout, /自身 \d+/);
    assert.doesNotMatch(self.stdout, /冲突（/);
  } finally {
    cleanup(repo);
  }
});

test('AC-5 --dry-run 只预览、不写文件、不询问、不推进版本；冲突也退出 0', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    markOld(repo, [UPGRADE_REL]);
    userEdit(repo, CONFLICT_REL);
    const m = readManifest(repo);
    m.kitVersion = '0.1.0';
    writeManifest(repo, m);
    const before = snapshot(repo);

    // stdin 管道（非 TTY）且带冲突：不得等待输入，超时由 runNode 兜底；dry-run 退出 0。
    let r = runUpdate(repo, ['--dry-run'], { input: '' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /dry-run/);
    assert.ok(r.stdout.includes(CONFLICT_REL));
    assert.ok(r.stdout.includes(UPGRADE_REL));
    assert.match(r.stdout, /未写任何文件/);
    assert.match(r.stdout, /冲突策略/);
    assert.match(r.stdout, /--force/);
    assert.match(r.stdout, /--skip-all/);
    assert.match(r.stdout, /--create-new/);
    assert.match(r.stdout, /升级 1/);
    assert.match(r.stdout, /冲突 1/);
    assert.deepEqual(snapshot(repo), before, 'dry-run 不应写任何文件（含备份与 manifest）');
    assert.equal(readManifest(repo).kitVersion, '0.1.0', 'dry-run 不推进版本');

  // dry-run 不询问：交互策略提示为预览，不出现读取 stdin 的阻塞。
    r = runUpdate(repo, ['--dry-run']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(snapshot(repo), before);

    // Minor 1：--dry-run 只在计划成功时恒退出 0；参数错误（互斥/未知/多余参数）仍退出 2，且不写文件。
    for (const badArgs of [
      ['--dry-run', '--force', '--skip-all'],
      ['--dry-run', '--bogus'],
      ['--dry-run', 'extra'],
    ]) {
      r = runUpdate(repo, badArgs, { allowFail: true });
      assert.equal(r.status, 2, `${badArgs.join(' ')}\n${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.trim().length > 0, `参数错误应输出原因：${badArgs.join(' ')}`);
    }
    assert.deepEqual(snapshot(repo), before, '参数错误不应写文件');
  } finally {
    cleanup(repo);
  }
});

test('AC-4/AC-5 非交互冲突策略：--force 备份后覆盖；--create-new 写 .new 且保留旧副本；互斥标志退出 2', () => {
  // --force：覆盖前留备份。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      const olds = markOld(repo, [UPGRADE_REL]);
      const edit = userEdit(repo, CONFLICT_REL);
      const m = readManifest(repo);
      m.kitVersion = '0.1.0';
      writeManifest(repo, m);
      const r = runUpdate(repo, ['--force']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(read(repo, CONFLICT_REL), read(KIT, CONFLICT_REL));
      const baks = backups(repo);
      const conflictBak = baks.find((b) => b.name.includes('trail-think__SKILL.md') && b.name.includes('.update-'));
      assert.ok(conflictBak, `覆盖冲突前应有备份：${baks.map((b) => b.name).join(', ')}`);
      assert.equal(conflictBak.content, edit, '备份内容应是覆盖前的用户文件');
      const upgradeBak = baks.find((b) => b.name.includes('trail-debug.md') && b.name.includes('.update-'));
      assert.ok(upgradeBak, `自动升级前也应有备份：${baks.map((b) => b.name).join(', ')}`);
      assert.equal(upgradeBak.content, olds[UPGRADE_REL]);
      assert.equal(read(repo, UPGRADE_REL), read(KIT, UPGRADE_REL));
      const mf = readManifest(repo);
      assert.equal(mf.files[CONFLICT_REL], sha256FileCanonical(path.join(KIT, ...CONFLICT_REL.split('/'))));
      assert.equal(mf.kitVersion, CLI_VERSION);
    } finally {
      cleanup(repo);
    }
  }

  // --skip-all / --create-new / 互斥。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      markOld(repo, [UPGRADE_REL]);
      const edit = userEdit(repo, CONFLICT_REL);
      const m = readManifest(repo);
      m.kitVersion = '0.1.0';
      writeManifest(repo, m);
      const mHash = m.files[CONFLICT_REL];

      // 互斥标志：退出 2，参数错误，不写任何文件。
      for (const flags of [
        ['--force', '--skip-all'],
        ['--force', '--create-new'],
        ['--skip-all', '--create-new'],
        ['--force', '--skip-all', '--create-new'],
      ]) {
        const snap = snapshot(repo);
        const r = runUpdate(repo, flags);
        assert.equal(r.status, 2, `${flags.join(' ')}\n${r.stdout}\n${r.stderr}`);
        assert.ok(r.stderr.trim().length > 0);
        assert.deepEqual(snapshot(repo), snap, '参数错误不应写任何文件');
      }

      // --create-new：原文件不变、.new 等于模板、哈希不推进、退出 1。
      let r = runUpdate(repo, ['--create-new']);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(read(repo, CONFLICT_REL), edit);
      assert.equal(read(repo, `${CONFLICT_REL}.new`), read(KIT, CONFLICT_REL), '.new 内容应等于调用方模板');
      assert.equal(readManifest(repo).files[CONFLICT_REL], mHash, '.new 不更新 manifest 哈希');
      assert.equal(read(repo, UPGRADE_REL), read(KIT, UPGRADE_REL), '不冲突的升级照常完成');
      assert.equal(backups(repo).some((b) => b.name.includes('trail-think__SKILL.md')), false, '.new 不备份原文件');

      // 已有 .new：保留上次对比副本，不覆盖，仍退出 1 并提示。
      write(repo, `${CONFLICT_REL}.new`, 'previous comparison copy\n');
      r = runUpdate(repo, ['--create-new']);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(read(repo, `${CONFLICT_REL}.new`), 'previous comparison copy\n');
      assert.match(r.stdout, /已存在/);
      assert.match(r.stdout, /保留/);
      assert.equal(read(repo, CONFLICT_REL), edit);
      assert.equal(readManifest(repo).files[CONFLICT_REL], mHash);

      // --skip-all：不改原文件、不写 .new、不改哈希、退出 1。
      const other = makeRepo();
      try {
        installRepo(other, { extra: ['--dsh', '--zcode'] });
        markOld(other, [UPGRADE_REL]);
        const edit2 = userEdit(other, CONFLICT_REL);
        const m2 = readManifest(other);
        m2.kitVersion = '0.1.0';
        writeManifest(other, m2);
        const snapBefore = snapshot(other);
        r = runUpdate(other, ['--skip-all']);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.equal(read(other, CONFLICT_REL), edit2);
        assert.equal(readManifest(other).files[CONFLICT_REL], m2.files[CONFLICT_REL]);
        assert.equal(exists(other, `${CONFLICT_REL}.new`), false);
        assert.equal(read(other, UPGRADE_REL), read(KIT, UPGRADE_REL));
        // 唯一变化是自动升级文件及其备份/manifest。
        const snapAfter = snapshot(other);
        assert.notDeepEqual(snapBefore, snapAfter);
        assert.equal(backups(other).some((b) => b.name.includes('trail-think__SKILL.md')), false, '跳过的冲突不应备份');
      } finally {
        cleanup(other);
      }
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-6 版本防降级：项目更新时拒绝且不写；--allow-downgrade 刷新并更新版本', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    markOld(repo, [UPGRADE_REL]);
    const m = readManifest(repo);
    m.kitVersion = '9.9.9';
    writeManifest(repo, m);
    const before = snapshot(repo);

    let r = runUpdate(repo, []);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /项目由更新的 Trail 安装|清单 9\.9\.9/);
    assert.match(r.stderr, /trail upgrade/);
    assert.match(r.stderr, /--allow-downgrade/);
    assert.deepEqual(snapshot(repo), before, '拒绝降级时不应写任何文件');

    // dry-run 只预览，始终退出 0；提示正式运行会拒绝。
    r = runUpdate(repo, ['--dry-run']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /trail upgrade/);
    assert.match(r.stdout, /--allow-downgrade/);
    assert.deepEqual(snapshot(repo), before, 'dry-run 在降级场景也不写文件');

    r = runUpdate(repo, ['--allow-downgrade']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(read(repo, UPGRADE_REL), read(KIT, UPGRADE_REL), '--allow-downgrade 后按调用方模板刷新');
    const mf = readManifest(repo);
    assert.equal(mf.kitVersion, CLI_VERSION, '降级后清单记录调用方版本');
    assert.equal(mf.files[UPGRADE_REL], sha256FileCanonical(path.join(KIT, ...UPGRADE_REL.split('/'))));
    const snapAfter = snapshot(repo);
    r = runUpdate(repo, []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已是最新/);
    assert.deepEqual(snapshot(repo), snapAfter);
  } finally {
    cleanup(repo);
  }
});

test('AC-6 同版本无变化不写文件；旧清单缺 kitVersion/无法解析版本放行并写入新版本', () => {
  // 同版本无变化：一个字节都不写。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      const before = snapshot(repo);
      let r = runUpdate(repo, []);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /已是最新/);
      assert.match(r.stdout, /未写任何文件/);
      assert.deepEqual(snapshot(repo), before);
      // --dry-run 同样不写。
      r = runUpdate(repo, ['--dry-run']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(snapshot(repo), before);
    } finally {
      cleanup(repo);
    }
  }

  // 缺 kitVersion 与无法解析（预发布）的版本：不阻止更新也不误判降级，提示并写入调用方版本。
  for (const variant of ['missing', 'prerelease', 'garbage']) {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      markOld(repo, [UPGRADE_REL]);
      const m = readManifest(repo);
      if (variant === 'missing') delete m.kitVersion;
      else if (variant === 'prerelease') m.kitVersion = '9.9.9-beta.1';
      else m.kitVersion = 'not-a-version';
      writeManifest(repo, m);
      const r = runUpdate(repo, []);
      assert.equal(r.status, 0, `${variant}\n${r.stdout}\n${r.stderr}`);
      assert.equal(read(repo, UPGRADE_REL), read(KIT, UPGRADE_REL), `${variant} 应放行更新`);
      const mf = readManifest(repo);
      assert.equal(mf.kitVersion, CLI_VERSION, `${variant} 应写入调用方版本`);
      if (variant !== 'missing') assert.match(r.stdout, /无法解析|未知版本|按调用方模板/);
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-6/AC-7 旧清单没有 hosts 字段：沿用 dsh + zcode 兼容且不改变宿主集合', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    markOld(repo, [UPGRADE_REL]);
    const m = readManifest(repo);
    delete m.hosts;
    m.kitVersion = '0.1.0';
    writeManifest(repo, m);
    const r = runUpdate(repo, []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(read(repo, UPGRADE_REL), read(KIT, UPGRADE_REL), '应按 dsh + zcode 兼容集合找到 zcode 旧受管文件');
    assert.match(r.stdout, /旧清单|兼容|dsh/);
    const mf = readManifest(repo);
    assert.equal(mf.hosts, undefined, 'update 不因缺 hosts 而写入或改变宿主集合');
    assert.equal(mf.kitVersion, CLI_VERSION);
    assert.equal(mf.files[UPGRADE_REL], sha256FileCanonical(path.join(KIT, ...UPGRADE_REL.split('/'))));
  } finally {
    cleanup(repo);
  }
});

test('AC-7 未安装/非 Git/清单缺失或损坏：清晰错误、非零退出、不写文件', () => {
  // 未安装 Trail 的 Git 仓库。
  {
    const repo = makeRepo();
    try {
      const before = snapshot(repo);
      let r = runUpdate(repo, []);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /尚未安装 Trail|找不到 \.trail\/trail\.mjs/);
      assert.match(r.stderr, /trail init/);
      assert.deepEqual(snapshot(repo), before);

      // 已放入项目脚本但没有安装清单：提示缺少安装记录/先 init，退出 1，不写文件。
      write(repo, '.trail/trail.mjs', read(KIT, '.trail/trail.mjs'));
      r = runUpdate(repo, []);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /安装记录|安装清单/);
      assert.match(r.stderr, /trail init/);
      assert.equal(exists(repo, MANIFEST), false, '不应自行补出安装清单');
    } finally {
      cleanup(repo);
    }
  }

  // 非 Git 目录。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-not-git-'));
    try {
      const r = runUpdate(dir, []);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /Git 仓库/);
      assert.match(r.stderr, /trail init/);
    } finally {
      cleanup(dir);
    }
  }

  // 清单损坏（非法 JSON / files 非对象）：不改任何文件。
  for (const kind of ['bad-json', 'files-null', 'files-array', 'files-string']) {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      markOld(repo, [UPGRADE_REL]);
      if (kind === 'bad-json') write(repo, MANIFEST, '{ not json');
      else {
        const m = readManifest(repo);
        if (kind === 'files-null') m.files = null;
        if (kind === 'files-array') m.files = [];
        if (kind === 'files-string') m.files = 'broken';
        m.kitVersion = '0.1.0';
        writeManifest(repo, m);
      }
      const before = snapshot(repo);
      const r = runUpdate(repo, []);
      assert.equal(r.status, 1, `${kind}\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /安装记录损坏|无法解析|无法更新/);
      assert.deepEqual(snapshot(repo), before, `${kind} 不应写任何文件`);
    } finally {
      cleanup(repo);
    }
  }

  // 项目内 .trail/trail.mjs 不提供 update 子命令（仍是未知命令，退出 2）。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      const r = runNode([path.join(repo, '.trail', 'trail.mjs'), 'update'], { cwd: repo, allowFail: true });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /未知命令：update/);
      // 底层安装器单独接收 update 专属标志（未带 --update）时明确报参数错误，不静默忽略。
      for (const flag of ['--allow-downgrade', '--skip-all', '--create-new']) {
        const before = snapshot(repo);
        const bad = runInstall(repo, [flag], { allowFail: true });
        assert.equal(bad.status, 2, `${flag}\n${bad.stdout}\n${bad.stderr}`);
        assert.match(bad.stderr, /只配合 --update 使用/);
        assert.deepEqual(snapshot(repo), before);
      }
    } finally {
      cleanup(repo);
    }
  }

  // 子目录也可运行；--help 在项目外也可用。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      let r = runUpdate(path.join(repo, 'src'), []);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /已是最新/);
      const outside = makeEmptyDir();
      try {
        r = runUpdate(outside, ['--help']);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /trail update \[--dry-run\]/);
        assert.match(r.stdout, /--force/);
        assert.match(r.stdout, /--skip-all/);
        assert.match(r.stdout, /--create-new/);
        assert.match(r.stdout, /--allow-downgrade/);
      } finally {
        cleanup(outside);
      }
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-4 交互冲突决策函数（可注入 IO）：y/s/n/a、非法重问、EOF 跳过', async () => {
  // 逐项 y / s / n。
  {
    const asks = [];
    const logs = [];
    const answers = ['y', 's', 'n'];
    const decisions = await resolveConflictsInteractive(['.a', '.b', '.c'], {
      ask: async (prompt) => {
        asks.push(prompt);
        return answers.shift();
      },
      log: (line) => logs.push(line),
    });
    assert.equal(decisions.get('.a'), 'overwrite');
    assert.equal(decisions.get('.b'), 'skip');
    assert.equal(decisions.get('.c'), 'create-new');
    assert.equal(asks.length, 3);
    assert.ok(asks[0].includes('覆盖') && asks[0].includes('跳过') && asks[0].includes('.new') && asks[0].includes('应用到剩余全部'));
    assert.ok(logs.some((l) => l.includes('.a')) && logs.some((l) => l.includes('.c')));
  }

  // 非法输入与空回车重问，大小写/空白容忍。
  {
    const answers = ['x', '', '  Y  '];
    let calls = 0;
    const logs = [];
    const decisions = await resolveConflictsInteractive(['.only'], {
      ask: async () => {
        calls += 1;
        return answers.shift();
      },
      log: (line) => logs.push(line),
    });
    assert.equal(decisions.get('.only'), 'overwrite');
    assert.equal(calls, 3);
    assert.ok(logs.some((l) => l.includes('无法识别') || l.includes('请输入')));
  }

  // a：再问一次 y/s/n，并应用到剩余全部（不再逐项问）。
  for (const [applyAnswer, expected] of [
    ['y', 'overwrite'],
    ['s', 'skip'],
    ['n', 'create-new'],
  ]) {
    const asks = [];
    const answers = ['a', applyAnswer];
    const decisions = await resolveConflictsInteractive(['.a', '.b', '.c'], {
      ask: async (prompt) => {
        asks.push(prompt);
        return answers.shift();
      },
      log: () => {},
    });
    assert.equal(asks.length, 2, `a + ${applyAnswer} 只应问两次`);
    assert.ok(asks[0].includes('应用到剩余全部'));
    assert.ok(!asks[1].includes('[a]'), 'a 的第二次询问只接受 y/s/n');
    for (const key of ['.a', '.b', '.c']) assert.equal(decisions.get(key), expected, `${key} 应应用 a 的选择 ${applyAnswer}`);
  }

  // a 的第二次询问非法（含再答 a）重问，不能死循环。
  {
    const answers = ['a', 'z', 'a', 'n'];
    let calls = 0;
    const decisions = await resolveConflictsInteractive(['.a', '.b'], {
      ask: async () => {
        calls += 1;
        return answers.shift();
      },
      log: () => {},
    });
    assert.equal(calls, 4);
    assert.equal(decisions.get('.a'), 'create-new');
    assert.equal(decisions.get('.b'), 'create-new');
  }

  // EOF（ask 返回 null）：按跳过处理，剩余全部不再询问。
  {
    let calls = 0;
    const logs = [];
    const decisions = await resolveConflictsInteractive(['.a', '.b', '.c'], {
      ask: async () => {
        calls += 1;
        return null;
      },
      log: (line) => logs.push(line),
    });
    assert.equal(calls, 1, 'EOF 后不应继续询问剩余冲突');
    for (const key of ['.a', '.b', '.c']) assert.equal(decisions.get(key), 'skip');
    assert.ok(logs.some((l) => l.includes('EOF') || l.includes('输入结束')));
  }

  // 在 a 的第二次询问处 EOF：全部按跳过处理。
  {
    const answers = ['a', null];
    const decisions = await resolveConflictsInteractive(['.a', '.b'], {
      ask: async () => answers.shift(),
      log: () => {},
    });
    assert.equal(decisions.get('.a'), 'skip');
    assert.equal(decisions.get('.b'), 'skip');
  }

  // ask 抛错（如输入流关闭）按 EOF 处理，不挂起、不崩溃。
  {
    const decisions = await resolveConflictsInteractive(['.a', '.b'], {
      ask: async () => {
        throw new Error('stream closed');
      },
      log: () => {},
    });
    assert.equal(decisions.get('.a'), 'skip');
    assert.equal(decisions.get('.b'), 'skip');
  }
});

test('AC-4/AC-5 返工 Major 1：trail update 入口级交互决策到落盘汇总的退出码与最终文件/清单', async () => {
  const cases = [
    { name: 'a→y 全部覆盖', answers: ['a', 'y'], code: 0, expect: { A: 'tpl', B: 'tpl' }, newA: false, newB: false, backups: true },
    { name: '逐个 y 全部覆盖', answers: ['y', 'y'], code: 0, expect: { A: 'tpl', B: 'tpl' }, newA: false, newB: false, backups: true },
    { name: 'y + s 混合', answers: ['y', 's'], code: 1, expect: { A: 'tpl', B: 'user' }, newA: false, newB: false, backups: true },
    { name: 'y + n 混合', answers: ['y', 'n'], code: 1, expect: { A: 'tpl', B: 'user' }, newA: false, newB: true, backups: true },
    { name: 'a→n 全部写 .new', answers: ['a', 'n'], code: 1, expect: { A: 'user', B: 'user' }, newA: true, newB: true, backups: false },
    { name: 'a→s 全部跳过', answers: ['a', 's'], code: 1, expect: { A: 'user', B: 'user' }, newA: false, newB: false, backups: false },
    { name: 'EOF 剩余跳过', answers: [null], code: 1, expect: { A: 'user', B: 'user' }, newA: false, newB: false, backups: false },
  ];
  for (const c of cases) {
    const repo = makeRepo();
    try {
      const { editA, editB, m } = setupConflicts(repo);
      const r = await runUpdateInteractive(repo, c.answers);
      assert.equal(r.code, c.code, `${c.name} 退出码\n${r.stdout}\n${r.stderr}`);
      assert.equal(r.asks >= 1, true, `${c.name} 应走交互询问`);
      const mf = readManifest(repo);
      const wantA = c.expect.A === 'tpl' ? read(KIT, CONFLICT_REL_A) : editA;
      const wantB = c.expect.B === 'tpl' ? read(KIT, CONFLICT_REL_B) : editB;
      assert.equal(read(repo, CONFLICT_REL_A), wantA, `${c.name} A 最终内容`);
      assert.equal(read(repo, CONFLICT_REL_B), wantB, `${c.name} B 最终内容`);
      assert.equal(exists(repo, `${CONFLICT_REL_A}.new`), c.newA, `${c.name} A .new`);
      assert.equal(exists(repo, `${CONFLICT_REL_B}.new`), c.newB, `${c.name} B .new`);
      if (c.newB) assert.equal(read(repo, `${CONFLICT_REL_B}.new`), read(KIT, CONFLICT_REL_B), '`.new` 应等于调用方模板');
      assert.equal(mf.files[UPGRADE_REL], sha256FileCanonical(path.join(KIT, ...UPGRADE_REL.split('/'))), `${c.name} 自动升级写入清单`);
      assert.equal(mf.kitVersion, CLI_VERSION, `${c.name} 清单记录调用方版本`);
      for (const [key, rel, edit] of [['A', CONFLICT_REL_A, editA], ['B', CONFLICT_REL_B, editB]]) {
        const expectedHash = c.expect[key] === 'tpl'
          ? sha256FileCanonical(path.join(KIT, ...rel.split('/')))
          : m.files[rel];
        assert.equal(mf.files[rel], expectedHash, `${c.name} ${key} 清单哈希`);
        if (c.expect[key] === 'user') {
          assert.equal(read(repo, rel), edit, `${c.name} ${key} 用户原文保留`);
          assert.equal(mf.files[rel], m.files[rel], `${c.name} ${key} 未解决冲突不得改写清单原哈希`);
        }
      }
      if (c.code === 0) {
        assert.doesNotMatch(r.stdout, /仍有 \d+ 个冲突未解决/, `${c.name} 不应输出未解决冲突`);
      } else {
        assert.match(r.stdout, /仍有 \d+ 个冲突未解决/, `${c.name} 应提示未解决冲突`);
      }
      if (c.backups) {
        assert.equal(hasBackupFor(repo, CONFLICT_REL_A) || hasBackupFor(repo, CONFLICT_REL_B), true, `${c.name} 覆盖前应备份`);
      }
    } finally {
      cleanup(repo);
    }
  }

  // 逐个 y 之后的真实文件夹快照：重跑入口（非交互）应退出 0、不写文件；失败/跳过混合后再 --force 收敛。
  {
    const repo = makeRepo();
    try {
      setupConflicts(repo);
      let r = await runUpdateInteractive(repo, ['y', 'y']);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const stable = snapshot(repo);
      r = runUpdate(repo, []);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /已是最新/);
      assert.deepEqual(snapshot(repo), stable, '全部覆盖后重跑不应再写文件');
      const chk = runInstall(repo, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, `全部覆盖后 --check 应通过：\n${chk.stdout}\n${chk.stderr}`);
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-5 返工 Major 1：--force / --create-new / --skip-all 的入口级退出码与落盘', () => {
  for (const [flag, expectedCode, expectTpl] of [
    ['--force', 0, true],
    ['--create-new', 1, false],
    ['--skip-all', 1, false],
  ]) {
    const repo = makeRepo();
    try {
      const { editA, editB, m } = setupConflicts(repo);
      const r = runUpdate(repo, [flag]);
      assert.equal(r.status, expectedCode, `${flag}\n${r.stdout}\n${r.stderr}`);
      const mf = readManifest(repo);
      for (const [rel, edit] of [[CONFLICT_REL_A, editA], [CONFLICT_REL_B, editB]]) {
        assert.equal(read(repo, rel), expectTpl ? read(KIT, rel) : edit, `${flag} ${rel} 内容`);
        assert.equal(
          mf.files[rel],
          expectTpl ? sha256FileCanonical(path.join(KIT, ...rel.split('/'))) : m.files[rel],
          `${flag} ${rel} 清单哈希`,
        );
        assert.equal(exists(repo, `${rel}.new`), flag === '--create-new', `${flag} ${rel}.new 是否存在`);
        if (flag === '--create-new') assert.equal(read(repo, `${rel}.new`), read(KIT, rel), '.new 应等于模板');
      }
      assert.equal(mf.kitVersion, CLI_VERSION);
      assert.equal(hasBackupFor(repo, CONFLICT_REL_A) || hasBackupFor(repo, CONFLICT_REL_B), flag === '--force', `${flag} 备份行为`);
      if (flag === '--force') {
        assert.doesNotMatch(r.stdout, /仍有 \d+ 个冲突未解决/, '--force 不应报未解决冲突');
      } else {
        assert.match(r.stdout, /仍有 2 个冲突未解决/, `${flag} 应报告 2 个未解决冲突`);
      }
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-3 返工 Major 2：备份/写入失败后重试收敛到 --check 0，且不覆盖真实用户冲突', () => {
  // 失败 1：备份阻断（.trail/.backups 是普通文件）发生在写文件之前；重试应照常升级并写清单。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      const olds = markOld(repo, ['.zcode/commands/trail-debug.md', '.agents/skills/trail-check/SKILL.md']);
      const m = readManifest(repo);
      m.kitVersion = '0.1.0';
      writeManifest(repo, m);
      fs.rmSync(path.join(repo, ...UPGRADE_REL_2.split('/')));
      fs.writeFileSync(path.join(repo, '.trail', '.backups'), 'blocker\n');
      let r = runUpdate(repo, []);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /备份 .* 失败|写入 .* 失败/);
      // 失败后重试：恢复备份路径，再次运行应成功；--check 必须通过。
      fs.rmSync(path.join(repo, '.trail', '.backups'), { recursive: true, force: true });
      r = runUpdate(repo, []);
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(read(repo, UPGRADE_REL), read(KIT, UPGRADE_REL));
      assert.equal(read(repo, UPGRADE_REL_2), read(KIT, UPGRADE_REL_2));
      const chk = runInstall(repo, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, `${chk.stdout}\n${chk.stderr}`);
      assert.match(chk.stdout, /受管文件与安装清单一致/);
      const again = runUpdate(repo, []);
      assert.equal(again.status, 0, again.stdout + again.stderr);
      assert.match(again.stdout, /已是最新/);
      assert.equal(olds[UPGRADE_REL].includes('old installed version'), true);
    } finally {
      cleanup(repo);
    }
  }

  // 失败 2：清单哈希已是模板但磁盘仍是旧内容（模拟上次写入中断），重试应先修复真实内容。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      markOld(repo, [UPGRADE_REL]);
      const m = readManifest(repo);
      m.kitVersion = '0.1.0';
      m.files[UPGRADE_REL] = sha256FileCanonical(path.join(KIT, ...UPGRADE_REL.split('/')));
      writeManifest(repo, m);
      // 用户真实冲突：文件内容被改过且不在清单旧哈希上。
      userEdit(repo, CONFLICT_REL);
      const r = runUpdate(repo, []);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(
        read(repo, UPGRADE_REL).includes('old installed version'),
        true,
        '磁盘内容与清单新哈希不符时应按冲突处理，不静默覆盖为模板',
      );
      assert.match(r.stdout, /冲突/, '应报告该文件为冲突');
      assert.equal(read(repo, CONFLICT_REL).includes('local user edit'), true, '真实用户冲突必须保留');
      assert.equal(readManifest(repo).files[CONFLICT_REL], m.files[CONFLICT_REL], '冲突哈希不变');
    } finally {
      cleanup(repo);
    }
  }

  // 失败 3：重试自修复「磁盘内容已等于模板但 manifest 哈希旧」，同时真实冲突仍需 --force。
  {
    const repo = makeRepo();
    try {
      installRepo(repo, { extra: ['--dsh', '--zcode'] });
      const oldHash = readManifest(repo).files[UPGRADE_REL];
      const m = readManifest(repo);
      m.kitVersion = '0.1.0';
      m.files[UPGRADE_REL] = oldHash;
      writeManifest(repo, m);
      userEdit(repo, CONFLICT_REL);
      // 直接让目标文件已升级为模板（题型：写入已落盘但清单未落盘）。
      write(repo, UPGRADE_REL, read(KIT, UPGRADE_REL));
      let r = runUpdate(repo, ['--skip-all']);
      assert.equal(r.status, 1, `真实冲突仍应让退出码为 1：\n${r.stdout}\n${r.stderr}`);
      const mf = readManifest(repo);
      assert.equal(mf.files[UPGRADE_REL], sha256FileCanonical(path.join(KIT, ...UPGRADE_REL.split('/'))), '已等于模板的文件应自动修复清单哈希');
      assert.equal(read(repo, CONFLICT_REL).includes('local user edit'), true, '真实冲突保留');
      // 解决真实冲突后再 --check 通过。
      r = runUpdate(repo, ['--force']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const chk = runInstall(repo, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, `${chk.stdout}\n${chk.stderr}`);
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-4/AC-5 返工 Major 3：--no-hooks 项目不补装被跳过的扩展/插件；真实安装过的 hook 资产仍随 update 升级', () => {
  for (const host of ['omp', 'pi', 'opencode']) {
    const repo = makeRepo();
    try {
      const r0 = runInstall(repo, hostFlags(host, '--no-hooks'));
      assert.equal(r0.status, 0, r0.stdout + r0.stderr);
      const hookFile = host === 'omp'
        ? '.omp/extensions/trail/index.ts'
        : host === 'pi'
          ? '.pi/extensions/trail/index.ts'
          : '.opencode/plugins/trail/index.js';
      const m0 = readManifest(repo);
      assert.equal(exists(repo, hookFile), false, `${host} --no-hooks 不应安装 ${hookFile}`);
      assert.equal(m0.hookFiles.includes(hookFile), false, `${host} hookFiles 不应包含 ${hookFile}`);
      const before = snapshot(repo);
      const r = runUpdate(repo, ['--skip-all']);
      assert.equal(r.status, 0, `${host}\n${r.stdout}\n${r.stderr}`);
      assert.equal(exists(repo, hookFile), false, `${host} update 不得补装 --no-hooks 跳过的 ${hookFile}`);
      assert.deepEqual(snapshot(repo), before, `${host} update --skip-all 不应新增任何文件`);
      assert.doesNotMatch(r.stdout, /补装 [1-9]/, `${host} 不应报告补装`);
      const chk = runInstall(repo, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, `${host} --check 应通过：\n${chk.stdout}\n${chk.stderr}`);
      const doctor = runNode([path.join(repo, '.trail', 'trail.mjs'), 'doctor'], { cwd: repo, allowFail: true });
      assert.equal(doctor.status, 0, `${host} doctor 应通过：\n${doctor.stdout}\n${doctor.stderr}`);
    } finally {
      cleanup(repo);
    }
  }

  // 正常安装过扩展后：旧版 hook 文件应被 update 升级并保持 hookFiles 记录。
  {
    const repo = makeRepo();
    try {
      const r0 = runInstall(repo, hostFlags('pi'));
      assert.equal(r0.status, 0, r0.stdout + r0.stderr);
      const hookFile = '.pi/extensions/trail/index.ts';
      const tpl = read(KIT, '.trail/hook-templates/pi/index.ts');
      const old = `${tpl.trimEnd()}\n// old installed hook\n`;
      write(repo, hookFile, old);
      const m = readManifest(repo);
      m.files[hookFile] = sha256TextCanonical(old);
      m.kitVersion = '0.1.0';
      writeManifest(repo, m);
      const r = runUpdate(repo, []);
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(read(repo, hookFile), tpl, '已安装的 hook 文件应升级到调用方模板');
      assert.equal(readManifest(repo).hookFiles.includes(hookFile), true, 'hookFiles 记录保留');
      const chk = runInstall(repo, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, `${chk.stdout}\n${chk.stderr}`);
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-7 帮助、README 与 AGENTS 说明一致', () => {
  const binHelp = runNode([BIN, '--help']).stdout;
  for (const phrase of [
    'trail upgrade',
    'trail update',
    '--tag',
    '--dry-run',
    '--allow-downgrade',
    '--force',
    '--skip-all',
    '--create-new',
    'npm 全局安装',
    '实际版本号',
    '未能读取当前安装版本',
    'trail --version',
  ]) {
    assert.ok(binHelp.includes(phrase), `bin --help 缺少：${phrase}`);
  }
  const upHelp = runUpgrade(['--help']).stdout;
  assert.match(upHelp, /trail upgrade \[--tag <tag\|版本>\] \[--dry-run\]/);
  assert.match(upHelp, /@trail-workflow\/trail@latest/);
  assert.match(upHelp, /只允许字母、数字、点、连字符和下划线|\[A-Za-z0-9\._-\]/);
  assert.match(upHelp, /不调用 npm|不实际调用 npm/);
  assert.match(upHelp, /实际版本号/);
  assert.match(upHelp, /未能读取当前安装版本，可运行 trail --version 确认/);
  assert.match(upHelp, /--dry-run[^\n]*不读取版本号/);
  assert.match(upHelp, /真实升级成功后执行 npm root -g/);
  assert.match(upHelp, /打印实际版本号；--dry-run 和升级失败不读取版本号/);
  assert.match(upHelp, /升级成功但版本号读取失败时仍退出 0/);
  const upHelp2 = runUpgrade(['-h']).stdout;
  assert.equal(upHelp2, upHelp);

  assert.match(binHelp, /trail update \[--dry-run\]/);
  assert.match(binHelp, /\[y\]|覆盖/);
  assert.match(binHelp, /非交互/);

  const installHelp = runNode([path.join(KIT, 'install.mjs'), '--help']).stdout;
  assert.match(installHelp, /--update/);
  assert.match(installHelp, /trail update/);
  assert.match(installHelp, /计划成功退出码 0；参数错误退出 2/);
  assert.match(installHelp, /--allow-downgrade/);
  assert.match(installHelp, /--skip-all/);
  assert.match(installHelp, /--create-new/);
  const instUpdHelp = runNode([path.join(KIT, 'install.mjs'), '--update', '--help'], { allowFail: true });
  assert.equal(instUpdHelp.status, 0, instUpdHelp.stdout + instUpdHelp.stderr);

  const readme = read(KIT, 'README.md');
  for (const phrase of [
    'trail upgrade',
    'trail update',
    '--tag',
    '--dry-run',
    '--allow-downgrade',
    '--force',
    '--skip-all',
    '--create-new',
    'npm install -g',
    'kitVersion',
    '退出码',
    '.trail/.backups',
    '.new',
    '非交互',
    '交互',
    'trail init',
    'npm 全局安装',
    '实际版本号',
    '未能读取当前安装版本',
    'trail --version',
    '不读取版本号',
  ]) {
    assert.ok(readme.includes(phrase), `README 缺少更新说明：${phrase}`);
  }
  // Markdown 表格里的 `|` 需写成 `\|`；断言同时接受字面与转义写法。
  assert.match(readme, /\| `trail upgrade \[--tag <tag\\?\|版本>\] \[--dry-run\]` \|/);
  assert.match(readme, /\| `trail update \[--dry-run\]/);
  assert.match(readme, /计划成功[^\n]*退出码 0|计划成功的 `--dry-run`/);
  assert.match(readme, /参数错误仍退出 2/);
  assert.match(readme, /✓ 已更新全局 CLI：@trail-workflow\/trail@latest（版本 1\.2\.3）/);

  const agents = read(KIT, 'AGENTS.md');
  assert.ok(agents.includes('trail upgrade'), 'AGENTS.md 应说明 trail upgrade');
  assert.ok(agents.includes('trail update'), 'AGENTS.md 应说明 trail update');
});
