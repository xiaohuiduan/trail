import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { makeRepo, cleanup, read, write, exists, runNode, git, KIT, cleanEnv } from './helpers.mjs';
import { HOSTS } from '../.trail/lib/hosts.mjs';
import {
  shouldPromptHostSelection,
  initialPickerState,
  applyPickerKey,
  buildPickerLines,
  runHostPicker,
} from '../.trail/lib/host-picker.mjs';
import { resolveInitHostSelection } from '../install.mjs';

const BIN = path.join(KIT, 'bin', 'trail.mjs');
const HOST_OPTIONS = HOSTS.map((h) => ({ id: h.id, name: h.name }));
const HOST_IDS = HOSTS.map((h) => h.id);

function fakeTTY() {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  const rawCalls = [];
  const unrefCalls = [];
  input.setRawMode = (value) => {
    rawCalls.push(Boolean(value));
    input.isRaw = Boolean(value);
  };
  input.unref = () => {
    unrefCalls.push(true);
  };
  const output = {
    chunks: [],
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    text() {
      return this.chunks.join('');
    },
  };
  return { input, output, rawCalls, unrefCalls };
}

async function press(input, seq) {
  input.write(seq);
  await new Promise((resolve) => setTimeout(resolve, 15));
}

// 真实 TypeScript 之外的最小伪 TTY：让 install.mjs 走 TTY 分支，stdin/stdout 仍是可驱动的管道。
// 这样 bug（选择器 cleanup unref stdin 后，后续 readline.question 未等作答进程就退出）能在普通 CI 复现。
const FAKE_TTY_PRELOAD = [
  "const process = require('node:process');",
  "for (const stream of [process.stdin, process.stdout]) {",
  "  Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });",
  '}',
  'process.stdin.isRaw = false;',
  'process.stdin.setRawMode = function (value) { this.isRaw = Boolean(value); return this; };',
  '',
].join('\n');

function makeFakeTTYPreload() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-fake-tty-'));
  const shim = path.join(dir, 'preload.cjs');
  fs.writeFileSync(shim, FAKE_TTY_PRELOAD, 'utf8');
  return { dir, shim };
}

function spawnTTYInstall(repo, args, shim) {
  const child = spawn(
    process.execPath,
    ['--require', shim, path.join(KIT, 'install.mjs'), '--init', ...args, '--target', repo],
    {
      cwd: repo,
      env: cleanEnv({ NO_COLOR: '1', FORCE_COLOR: '0' }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => {});
  let exit = null;
  const closed = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      exit = { code, signal };
      resolve(exit);
    });
  });
  return {
    child,
    closed,
    stdout: () => stdout,
    stderr: () => stderr,
    output: () => stdout + stderr,
    exit: () => exit,
    send: (text) => child.stdin.write(text),
    // 伪 TTY 的 stdin 仍是父进程持有的管道：最后一次作答后关掉它，模拟终端不再有后续输入。
    // 真实 TTY 下选择器退出只 pause() 就能让进程自然退出（PTY 实测）；管道需要 EOF 才会释放句柄。
    endInput: () => child.stdin.end(),
  };
}

async function waitForOutput(runtime, pattern, timeout = 30000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (pattern.test(runtime.output())) return;
    if (runtime.exit()) {
      throw new Error(
        `进程提前退出（${JSON.stringify(runtime.exit())}），没等到 ${pattern}\n--- stdout ---\n${runtime.stdout()}\n--- stderr ---\n${runtime.stderr()}`,
      );
    }
    if (Date.now() > end) {
      throw new Error(
        `等待超时：${pattern}\n--- stdout ---\n${runtime.stdout()}\n--- stderr ---\n${runtime.stderr()}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForExit(runtime, timeout = 30000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `进程未在 ${timeout}ms 内退出（没有后续 readline 时，选择框结束后进程仍应自然退出）\n--- stdout ---\n${runtime.stdout()}\n--- stderr ---\n${runtime.stderr()}`,
        ),
      );
    }, timeout);
  });
  try {
    return await Promise.race([runtime.closed, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

function killRuntime(runtime) {
  if (runtime && !runtime.exit()) {
    try {
      runtime.child.kill();
    } catch {
      /* ignore */
    }
  }
}

test('宿主选择入口判定：仅交互 TTY、未显式指定宿主、且不是 dry-run/help 等路径时询问', () => {
  assert.equal(shouldPromptHostSelection({ isTTY: true, hasExplicitHosts: false, flags: {} }), true);
  assert.equal(
    shouldPromptHostSelection({ isTTY: true, hasExplicitHosts: false, flags: { 'keep-trellis': true } }),
    true,
    '--keep-trellis 只控制 Trellis 共存，仍应弹出宿主选择框',
  );
  assert.equal(
    shouldPromptHostSelection({ isTTY: true, hasExplicitHosts: true, flags: { 'keep-trellis': true } }),
    false,
    '--keep-trellis 与 --host/--dsh/--zcode 同用时由显式宿主跳过选择框',
  );
  assert.equal(shouldPromptHostSelection({ isTTY: false, hasExplicitHosts: false, flags: {} }), false, '非 TTY 不询问');
  assert.equal(shouldPromptHostSelection({ isTTY: true, hasExplicitHosts: true, flags: {} }), false, '--host/--dsh/--zcode 不询问');
  for (const flag of ['dry-run', 'check', 'uninstall', 'update', 'help']) {
    assert.equal(
      shouldPromptHostSelection({ isTTY: true, hasExplicitHosts: false, flags: { [flag]: true } }),
      false,
      `--${flag} 不进入选择框`,
    );
  }
});

test('选择状态机：默认勾选、上下循环移动、空格切换、空选留在原地、回车提交与取消', () => {
  let state = initialPickerState(HOST_IDS);
  assert.deepEqual(state.selected, ['dsh', 'zcode'], '首次默认预选 dsh + zcode');
  assert.equal(state.index, 0);

  state = applyPickerKey(state, HOST_IDS, { name: 'down' });
  assert.equal(state.index, 1);
  state = applyPickerKey(state, HOST_IDS, { name: 'down' });
  state = applyPickerKey(state, HOST_IDS, { name: 'down' });
  assert.equal(state.index, 3, 'codex（dsh → zcode → claude-code → codex）');
  assert.equal(HOST_IDS[state.index], 'codex');
  state = applyPickerKey(state, HOST_IDS, { name: 'space', str: ' ' });
  assert.ok(state.selected.includes('codex'));
  state = applyPickerKey(state, HOST_IDS, { name: 'space', str: ' ' });
  assert.ok(!state.selected.includes('codex'), '再按空格取消');
  state = applyPickerKey(state, HOST_IDS, { name: 'space', str: ' ' });
  state = applyPickerKey(state, HOST_IDS, { name: 'up' });
  state = applyPickerKey(state, HOST_IDS, { name: 'up' });
  state = applyPickerKey(state, HOST_IDS, { name: 'up' });
  state = applyPickerKey(state, HOST_IDS, { name: 'up' });
  assert.equal(state.index, HOST_IDS.length - 1, '向上越过第一项回到最后一项');

  state = { ...state, selected: [] };
  state = applyPickerKey(state, HOST_IDS, { name: 'return' });
  assert.equal(state.status, 'active', '空选不提交');
  assert.match(state.message, /至少选择一个宿主/);

  state = applyPickerKey(initialPickerState(HOST_IDS), HOST_IDS, { name: 'return' });
  assert.equal(state.status, 'submitted');
  assert.deepEqual(state.selected, ['dsh', 'zcode']);

  assert.equal(applyPickerKey(initialPickerState(HOST_IDS), HOST_IDS, { name: 'c', ctrl: true }).status, 'cancelled');
  assert.equal(applyPickerKey(initialPickerState(HOST_IDS), HOST_IDS, { name: 'd', ctrl: true }).reason, 'eof');
  assert.equal(applyPickerKey(initialPickerState(HOST_IDS), HOST_IDS, { name: 'escape' }).status, 'cancelled');
});

test('选择框渲染：12 个宿主的 id 与名称、已安装/默认标记和当前勾选状态', () => {
  const firstLines = buildPickerLines(HOST_OPTIONS, initialPickerState(HOST_IDS), { installed: null }).join('\n');
  for (const host of HOSTS) {
    assert.ok(firstLines.includes(host.id), `应列出 ${host.id}`);
    assert.ok(firstLines.includes(host.name), `应列出 ${host.name}`);
  }
  const dshLine = firstLines.split('\n').find((l) => l.includes('dsh') && l.includes('DSH'));
  const zcodeLine = firstLines.split('\n').find((l) => l.includes('zcode') && l.includes('ZCode'));
  const claudeLine = firstLines.split('\n').find((l) => l.includes('claude-code'));
  assert.match(dshLine, /\[x\]/);
  assert.match(dshLine, /默认/);
  assert.match(zcodeLine, /\[x\]/);
  assert.match(claudeLine, /\[ \]/);
  assert.match(firstLines, /空格/);

  const installed = ['pi', 'claude-code'];
  const lines = buildPickerLines(HOST_OPTIONS, initialPickerState(HOST_IDS, { installed }), { installed }).join('\n');
  const piLine = lines.split('\n').find((l) => l.includes(' pi ') || l.includes('pi-cli') || l.trimStart().startsWith('>'));
  assert.ok(lines.includes('[x] pi'), '已安装宿主应预选');
  assert.match(lines, /已安装/);
  assert.ok(lines.match(/\[x\]/g).length === 2, '只勾选已安装宿主');
  assert.ok(piLine && typeof piLine === 'string');
});

test('交互驱动：方向键 + 空格 + 回车提交，退出后恢复终端原始模式并移除监听', async () => {
  const { input, output, rawCalls, unrefCalls } = fakeTTY();
  const pending = runHostPicker({ hosts: HOST_OPTIONS, installed: null, input, output });
  assert.ok(output.text().includes('共 12 个'));
  await press(input, '\x1b[B'); // dsh → zcode
  await press(input, '\u001b[B'); // zcode → claude-code
  await press(input, ' '); // 勾选 claude-code
  await press(input, '\r'); // 提交
  const result = await pending;
  assert.equal(result.status, 'submitted');
  assert.deepEqual(result.selected, ['dsh', 'zcode', 'claude-code']);
  assert.deepEqual(rawCalls, [true, false], '进入时开启原始模式，退出时关闭');
  assert.equal(input.listenerCount('keypress'), 0);
  assert.equal(input.listenerCount('end'), 0);
  assert.equal(input.readableFlowing, false, '选择结束后暂停 stdin，避免安装完成后进程被输入流挂住');
  assert.deepEqual(unrefCalls, [], '选择器不能 unref stdin：unref 是粘性的，会让后续 Trellis 询问拿不到输入');
  assert.match(output.text(), /claude-code[\s\S]*Claude Code/);
});

test('交互驱动：空选提示后可继续选择；取消与 EOF 恢复终端且 Promise 正常结束', async () => {
  const { input, output, rawCalls } = fakeTTY();
  const pending = runHostPicker({ hosts: HOST_OPTIONS, installed: null, input, output });
  await press(input, ' '); // 取消 dsh（当前在第 0 项）
  await press(input, '\u001b[B'); // 移到 zcode
  await press(input, ' '); // 取消 zcode → 空选
  await press(input, '\r');
  assert.match(output.text(), /至少选择一个宿主/);
  await press(input, ' '); // 重新勾选 zcode
  await press(input, '\r');
  const ok = await pending;
  assert.deepEqual(ok.selected, ['zcode']);
  assert.deepEqual(rawCalls, [true, false]);

  // 已安装宿主保留：空格不会取消已安装项，并给出清楚提示。
  const installedTty = fakeTTY();
  const installedPending = runHostPicker({ hosts: HOST_OPTIONS, installed: ['pi'], input: installedTty.input, output: installedTty.output });
  await press(installedTty.input, ' '); // pi 已安装，不可取消
  await press(installedTty.input, '\x03');
  const kept = await installedPending;
  assert.equal(kept.status, 'cancelled');
  assert.match(installedTty.output.text(), /已安装，会在重新初始化时保留/);
  assert.deepEqual(installedTty.rawCalls, [true, false]);

  // 已安装宿主预选后直接回车，只返回已安装宿主。
  const keptTty = fakeTTY();
  const keptPending = runHostPicker({ hosts: HOST_OPTIONS, installed: ['pi'], input: keptTty.input, output: keptTty.output });
  await press(keptTty.input, '\r');
  assert.deepEqual((await keptPending).selected, ['pi'], '重新初始化保留已安装宿主');

  const cancelTty = fakeTTY();
  const cancelPending = runHostPicker({ hosts: HOST_OPTIONS, installed: null, input: cancelTty.input, output: cancelTty.output });
  await press(cancelTty.input, '\x03');
  const cancelled = await cancelPending;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.reason, 'sigint');
  assert.deepEqual(cancelTty.rawCalls, [true, false], 'Ctrl+C 后同样关闭原始模式');
  assert.equal(cancelTty.input.listenerCount('keypress'), 0);

  const eofTty = fakeTTY();
  const eofPending = runHostPicker({ hosts: HOST_OPTIONS, installed: null, input: eofTty.input, output: eofTty.output });
  eofTty.input.end();
  const eof = await eofPending;
  assert.equal(eof.status, 'cancelled');
  assert.equal(eof.reason, 'eof');
  assert.deepEqual(eofTty.rawCalls, [true, false], 'EOF 后同样关闭原始模式');
});

test('init 选择衔接：Ctrl+C / EOF 返回取消且不改目标仓库；非 TTY 与显式宿主不触发选择框', async () => {
  const repo = makeRepo();
  try {
    const snapshot = () => {
      const out = [];
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (ent.name === '.git') continue;
          const abs = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(abs);
          else out.push(`${path.relative(repo, abs)}:${fs.statSync(abs).size}`);
        }
      };
      walk(repo);
      return out.sort();
    };
    const before = snapshot();
    for (const trigger of ['\x03', null]) {
      const { input, output } = fakeTTY();
      const pending = resolveInitHostSelection({
        target: repo,
        flags: {},
        explicitHosts: [],
        interactive: true,
        input,
        output,
        log: () => {},
      });
      if (trigger) await press(input, trigger);
      else input.end();
      const res = await pending;
      assert.equal(res.cancelled, true, trigger ? 'Ctrl+C 应取消' : 'EOF 应取消');
      assert.equal(res.prompted, true);
      assert.equal(output.text().includes('共 12 个'), true);
      assert.deepEqual(snapshot(), before, '取消后仓库文件应保持原样');
    }

    // 非 TTY：不询问，交回原有显式列表（此时为空，后续由既有默认规则处理）。
    const nonTty = await resolveInitHostSelection({
      target: repo,
      flags: {},
      explicitHosts: [],
      interactive: false,
      log: () => {},
    });
    assert.deepEqual(nonTty, { prompted: false, cancelled: false, selected: [] });

    // 显式 --host：即使 TTY 也不询问。
    const explicit = await resolveInitHostSelection({
      target: repo,
      flags: { host: ['claude'] },
      explicitHosts: ['claude-code'],
      interactive: true,
      log: () => {},
    });
    assert.deepEqual(explicit, { prompted: false, cancelled: false, selected: ['claude-code'] });

    // 交互选择提交后返回所选宿主，且预选已安装宿主。
    const tty = fakeTTY();
    const pending = resolveInitHostSelection({
      target: repo,
      flags: {},
      explicitHosts: [],
      interactive: true,
      input: tty.input,
      output: tty.output,
      log: () => {},
    });
    await press(tty.input, '\u001b[B'); // zcode
    await press(tty.input, '\u001b[B'); // claude-code
    await press(tty.input, ' ');
    await press(tty.input, '\r');
    const picked = await pending;
    assert.equal(picked.prompted, true);
    assert.equal(picked.cancelled, false);
    assert.deepEqual(picked.selected, ['dsh', 'zcode', 'claude-code']);
  } finally {
    cleanup(repo);
  }
});

test('CLI 兼容：非 TTY 无参数 init 不等待选择框，保持默认 dsh + zcode；--host 仍只装所选宿主', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    // 管道输入几个按键也不应触发选择框或卡住。
    const r = runNode([BIN, 'init', '--target', repo], { cwd: repo, input: '\u001b[B \r', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /上下方向键|空格.*勾选|Ctrl\+C.*取消/, '非 TTY 不应显示选择框或提示');
    const manifest = JSON.parse(read(repo, '.trail/.install-manifest.json'));
    assert.deepEqual(manifest.hosts, ['dsh', 'zcode']);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'config.json')));
    assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'trail-think', 'SKILL.md')));

    const r2 = runNode([BIN, 'init', '--host', 'claude', '--target', repo2], { cwd: repo2, timeout: 60000 });
    assert.equal(r2.status, 0, r2.stderr);
    assert.doesNotMatch(r2.stdout, /上下方向键|空格.*勾选|Ctrl\+C.*取消/);
    const manifest2 = JSON.parse(read(repo2, '.trail/.install-manifest.json'));
    assert.deepEqual(manifest2.hosts, ['claude-code'], '--host claude 不追加默认 dsh/zcode');
    assert.ok(!fs.existsSync(path.join(repo2, '.zcode')), '显式宿主不写 ZCode 专属文件');
    assert.ok(fs.existsSync(path.join(repo2, '.claude', 'skills', 'trail-think', 'SKILL.md')));
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});

test('CLI 兼容：--dsh / --zcode 旧别名保持原行为；--dry-run 不写文件也不显示选择框', () => {
  const repo = makeRepo();
  const repoDsh = makeRepo();
  const repoZcode = makeRepo();
  try {
    const dry = runNode([BIN, 'init', '--target', repo, '--dry-run'], { cwd: repo, timeout: 60000 });
    assert.equal(dry.status, 0, dry.stderr);
    assert.doesNotMatch(dry.stdout, /上下方向键|空格.*勾选|Ctrl\+C.*取消/);
    assert.ok(!fs.existsSync(path.join(repo, '.trail')), '--dry-run 不应写入文件');

    const dsh = runNode([BIN, 'init', '--dsh', '--target', repoDsh], { cwd: repoDsh, timeout: 60000 });
    assert.equal(dsh.status, 0, dsh.stderr);
    assert.deepEqual(JSON.parse(read(repoDsh, '.trail/.install-manifest.json')).hosts, ['dsh']);
    assert.ok(!fs.existsSync(path.join(repoDsh, '.zcode', 'config.json')));

    const zcode = runNode([BIN, 'init', '--zcode', '--target', repoZcode], { cwd: repoZcode, timeout: 60000 });
    assert.equal(zcode.status, 0, zcode.stderr);
    assert.deepEqual(JSON.parse(read(repoZcode, '.trail/.install-manifest.json')).hosts, ['zcode']);
    const zc = JSON.parse(read(repoZcode, '.zcode/config.json'));
    assert.ok(JSON.stringify(zc.hooks).includes('zcode-hook.mjs'));
  } finally {
    cleanup(repo);
    cleanup(repoDsh);
    cleanup(repoZcode);
  }
});

test('帮助与 README：说明交互式选择与参数两种用法', () => {
  const installHelp = runNode([path.join(KIT, 'install.mjs'), '--help']).stdout;
  assert.match(installHelp, /交互|选择框/);
  assert.match(installHelp, /空格/);
  assert.match(installHelp, /回车/);
  assert.match(installHelp, /Ctrl\+C/);
  const binHelp = runNode([BIN, '--help']).stdout;
  assert.match(binHelp, /空格.*勾选|空格选中/);
  assert.match(binHelp, /回车确认/);
  assert.match(binHelp, /Ctrl\+C/);
  const readme = read(KIT, 'README.md');
  assert.match(readme, /选择框/);
  assert.match(readme, /空格/);
});

test('交互式 init 的 --dry-run / --check / --uninstall / --update / --help 不显示选择框', async () => {
  const repo = makeRepo();
  try {
    const dryTty = fakeTTY();
    const dry = await resolveInitHostSelection({
      target: repo,
      flags: { 'dry-run': true },
      explicitHosts: [],
      interactive: true,
      input: dryTty.input,
      output: dryTty.output,
    });
    assert.deepEqual(dry, { prompted: false, cancelled: false, selected: [] });
    assert.equal(dryTty.rawCalls.length, 0, 'dry-run 不进入原始模式');

    const check = runNode([BIN, 'init', '--check', '--target', repo], { cwd: repo, timeout: 60000, allowFail: true });
    assert.doesNotMatch(check.stdout + check.stderr, /上下方向键|空格.*勾选|Ctrl\+C.*取消/);
    const update = runNode([BIN, 'update', '--dry-run', '--target', repo], { cwd: repo, timeout: 60000, allowFail: true });
    assert.doesNotMatch(update.stdout + update.stderr, /上下方向键|空格.*勾选|Ctrl\+C.*取消/);
    for (const args of [['--help'], ['init', '--help'], ['update', '--help']]) {
      const r = runNode([BIN, ...args], { cwd: repo, timeout: 60000 });
      assert.match(r.stdout, /=|用法|选项|帮助/);
      assert.doesNotMatch(r.stdout, /已选择宿主：|至少选择一个宿主/);
    }
  } finally {
    cleanup(repo);
  }
});

function makeTrellisTarget() {
  const repo = makeRepo();
  write(repo, '.trellis/spec/a.md', '# Trellis spec\n\nKeep me.\n');
  write(repo, '.trellis/tasks/archive/2026-12/demo/task.json', '{"id":"demo","title":"旧任务"}\n');
  write(repo, 'AGENTS.md', '<!-- TRELLIS:START -->\n# Trellis\n<!-- TRELLIS:END -->\n\n保留块外文字。\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'chore: add trellis fixture']);
  return repo;
}

test('回归（高）：TTY 选择框确认后，Trellis 询问仍等待输入；输入 n 后完成安装并备份迁移', async () => {
  const repo = makeTrellisTarget();
  const shimDir = makeFakeTTYPreload();
  let runtime;
  try {
    runtime = spawnTTYInstall(repo, [], shimDir.shim);
    await waitForOutput(runtime, /已选 2 个：dsh、zcode/);
    runtime.send('\r');
    await waitForOutput(runtime, /是否导入 Trellis/);
    // 旧实现（cleanup 里 unref stdin）在这一步拿不到输入，进程会直接以 0 退出且不安装。
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(runtime.exit(), null, '应停在 Trellis 询问等待作答，不能提前退出');
    runtime.send('n\r');
    runtime.endInput();
    const exit = await waitForExit(runtime);
    assert.equal(exit.code, 0, `${runtime.stdout()}\n${runtime.stderr()}`);
    assert.match(runtime.output(), /只备份|备份：bak\/trellis-/);
    assert.match(runtime.output(), /Trellis 迁移摘要/);
    const manifest = JSON.parse(read(repo, '.trail/.install-manifest.json'));
    assert.deepEqual(manifest.hosts, ['dsh', 'zcode']);
    assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'trail-think', 'SKILL.md')));
    // Trellis 资产已移入备份，不是原地消失；导入为否。
    assert.equal(fs.existsSync(path.join(repo, '.trellis')), false, 'Trellis 资产应已移入备份');
    const backups = fs.readdirSync(path.join(repo, 'bak')).filter((n) => /^trellis-/.test(n));
    assert.equal(backups.length, 1, `应生成一个 Trellis 备份目录：${backups.join(',')}`);
    assert.ok(fs.existsSync(path.join(repo, 'bak', backups[0], '.trellis', 'spec', 'a.md')));
    assert.equal(fs.existsSync(path.join(repo, '.trail/imported/trellis')), false, '回答 n 不应导入');
  } finally {
    killRuntime(runtime);
    cleanup(repo);
    cleanup(shimDir.dir);
  }
});

test('回归（高）：TTY 选择框确认后，Trellis 询问默认回车（Y）完成导入；取消回答则不改文件', async () => {
  const repo = makeTrellisTarget();
  const shimDir = makeFakeTTYPreload();
  let runtime;
  try {
    runtime = spawnTTYInstall(repo, [], shimDir.shim);
    await waitForOutput(runtime, /已选 2 个：dsh、zcode/);
    runtime.send('\r');
    await waitForOutput(runtime, /是否导入 Trellis/);
    await new Promise((resolve) => setTimeout(resolve, 150));
    runtime.send('\r'); // 默认 Y
    runtime.endInput();
    const exit = await waitForExit(runtime);
    assert.equal(exit.code, 0, `${runtime.stdout()}\n${runtime.stderr()}`);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'imported', 'trellis', 'spec', 'a.md')), '回车接受默认导入');
    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    assert.ok(cfg.knowledgePaths.includes('.trail/imported/trellis'));
  } finally {
    killRuntime(runtime);
    cleanup(repo);
    cleanup(shimDir.dir);
  }
});

test('回归（中）：TTY 下 --keep-trellis 仍弹选择框并按所选宿主安装；显式 --host 时跳过选择框', async () => {
  const repo = makeTrellisTarget();
  const shimDir = makeFakeTTYPreload();
  let runtime;
  try {
    runtime = spawnTTYInstall(repo, ['--keep-trellis'], shimDir.shim);
    await waitForOutput(runtime, /选择要在哪些宿主里安装 Trail（共 12 个）/);
    await waitForOutput(runtime, /已选 2 个：dsh、zcode/);
    await new Promise((resolve) => setTimeout(resolve, 120));
    runtime.send('\u001b[B'); // dsh → zcode
    await new Promise((resolve) => setTimeout(resolve, 60));
    runtime.send('\u001b[B'); // zcode → claude-code
    await new Promise((resolve) => setTimeout(resolve, 60));
    runtime.send(' ');
    await new Promise((resolve) => setTimeout(resolve, 60));
    runtime.send('\r');
    runtime.endInput();
    const exit = await waitForExit(runtime);
    assert.equal(exit.code, 0, `${runtime.stdout()}\n${runtime.stderr()}`);
    assert.match(runtime.output(), /保留 Trellis 共存（--keep-trellis）/);
    assert.doesNotMatch(runtime.output(), /是否导入 Trellis/);
    const manifest = JSON.parse(read(repo, '.trail/.install-manifest.json'));
    assert.deepEqual(manifest.hosts, ['dsh', 'zcode', 'claude-code'], '应按选择框里勾选的宿主安装，而非默认');
    assert.ok(fs.existsSync(path.join(repo, '.claude', 'skills', 'trail-think', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(repo, '.trellis', 'spec', 'a.md')), '--keep-trellis 不移动 .trellis');
    assert.equal(fs.existsSync(path.join(repo, 'bak')), false, '--keep-trellis 不生成备份');
    assert.equal(fs.existsSync(path.join(repo, '.trail/imported/trellis')), false);
  } finally {
    killRuntime(runtime);
    cleanup(repo);
    cleanup(shimDir.dir);
  }

  const repo2 = makeTrellisTarget();
  const shimDir2 = makeFakeTTYPreload();
  let runtime2;
  try {
    runtime2 = spawnTTYInstall(repo2, ['--keep-trellis', '--host', 'claude'], shimDir2.shim);
    const exit = await waitForExit(runtime2);
    assert.equal(exit.code, 0, `${runtime2.stdout()}\n${runtime2.stderr()}`);
    assert.doesNotMatch(runtime2.output(), /选择要在哪些宿主里安装 Trail/, '--keep-trellis 与 --host 同用不进入选择框');
    assert.deepEqual(JSON.parse(read(repo2, '.trail/.install-manifest.json')).hosts, ['claude-code']);
    assert.ok(fs.existsSync(path.join(repo2, '.trellis', 'spec', 'a.md')));
  } finally {
    killRuntime(runtime2);
    cleanup(repo2);
    cleanup(shimDir2.dir);
  }
});

test('回归：无 Trellis 时选择框提交后进程自然退出，不会被暂停的 stdin 挂住', async () => {
  const repo = makeRepo();
  const shimDir = makeFakeTTYPreload();
  let runtime;
  try {
    runtime = spawnTTYInstall(repo, [], shimDir.shim);
    await waitForOutput(runtime, /已选 2 个：dsh、zcode/);
    runtime.send('\r');
    runtime.endInput();
    const exit = await waitForExit(runtime, 15000);
    assert.equal(exit.code, 0, `${runtime.stdout()}\n${runtime.stderr()}`);
    assert.deepEqual(JSON.parse(read(repo, '.trail/.install-manifest.json')).hosts, ['dsh', 'zcode']);
  } finally {
    killRuntime(runtime);
    cleanup(repo);
    cleanup(shimDir.dir);
  }
});

test('卸载（中）：全局 trail uninstall 在项目目录/子目录可用，--dry-run 不写、--force 删改过的受管文件，并保留任务记录', () => {
  const repo = makeRepo();
  try {
    // 项目里先装好 Trail（项目本身没有 install.mjs）；全局入口调用包内安装器完成卸载。
    let r = runNode([BIN, 'init', '--host', 'claude', '--target', repo], { cwd: repo, timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(path.join(repo, 'install.mjs')), false, '项目里本来就没有 install.mjs');
    write(repo, '.trail/tasks/keep-me.txt', 'user task data\n');
    write(repo, '.trail/tasks/demo/brief.md', '# 保留的任务\n');
    write(repo, 'AGENTS.md', '我的前置说明。\n\n<!-- TRAIL:START -->\n旧的受管块\n<!-- TRAIL:END -->\n\n我的后置说明。\n');
    // 手改一个受管文件：默认保留并提示，--force 才删。
    write(repo, '.agents/skills/trail-think/SKILL.md', '我改过的受管文件\n');

    // 帮助（全局入口）可独立运行，不要求当前目录是项目。
    const help = runNode([BIN, 'uninstall', '--help'], { cwd: repo });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /trail uninstall \[--target <目录>\] \[--force\] \[--dry-run\]/);
    assert.match(help.stdout, /保留 \.trail\/ 任务记录/);

    // 在项目子目录运行默认目标 = git 根。
    const sub = path.join(repo, 'src');
    r = runNode([BIN, 'uninstall', '--dry-run'], { cwd: sub });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Trail uninstall · .*（dry-run）/);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'trail.mjs')), '--dry-run 不删文件');
    assert.ok(fs.existsSync(path.join(repo, '.claude', 'skills', 'trail-think', 'SKILL.md')), '--dry-run 不删宿主技能');
    assert.ok(fs.existsSync(path.join(repo, '.trail', '.install-manifest.json')), '--dry-run 保留清单');

    // 默认卸载：删受管文件与 hooks，保留手改文件、任务记录、AGENTS 块外内容。
    r = runNode([BIN, 'uninstall'], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Trail uninstall/);
    assert.match(r.stdout, /keep\s+\.agents\/skills\/trail-think\/SKILL\.md/);
    assert.equal(fs.existsSync(path.join(repo, '.trail', 'trail.mjs')), false);
    assert.equal(fs.existsSync(path.join(repo, '.trail', '.install-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(repo, '.claude', 'skills', 'trail-think', 'SKILL.md')), false);
    assert.equal(fs.existsSync(path.join(repo, '.claude', 'rules', 'trail.md')), false);
    assert.equal(fs.existsSync(path.join(repo, '.agents', 'skills', 'trail-think', 'SKILL.md')), true, '被改过的受管文件默认保留');
    const agents = read(repo, 'AGENTS.md');
    assert.doesNotMatch(agents, /TRAIL:START/);
    assert.match(agents, /我的前置说明。/);
    assert.match(agents, /我的后置说明。/);
    assert.equal(exists(repo, '.trail/tasks/keep-me.txt'), true);
    assert.equal(exists(repo, '.trail/tasks/demo/brief.md'), true);
    assert.equal(exists(repo, '.trail/config.json'), true);
    assert.equal(exists(repo, '.trail/voice.md'), true);
    assert.equal(exists(repo, '.trail/INDEX.md'), true);
    assert.equal(exists(repo, '.trail/NOW.md'), true);
    // claude 的纯 Trail hook 配置由安装器创建，卸载后移除 Trail 条目（配置仅剩空结构时可能删除）。
    const claudeSettings = path.join(repo, '.claude', 'settings.json');
    if (fs.existsSync(claudeSettings)) {
      assert.doesNotMatch(fs.readFileSync(claudeSettings, 'utf8'), /trail-hook\.mjs/);
    }

    // 再次运行卸载：幂等，不报错。
    r = runNode([BIN, 'uninstall'], { cwd: repo });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // --force 删除被改过的受管文件（在另一个新安装的项目上，清单还在）。
    const repoForce = makeRepo();
    try {
      r = runNode([BIN, 'init', '--host', 'claude', '--target', repoForce], { cwd: repoForce, timeout: 60000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      write(repoForce, '.agents/skills/trail-think/SKILL.md', '我改过的受管文件\n');
      write(repoForce, '.trail/tasks/keep-force.txt', '保留数据\n');
      r = runNode([BIN, 'uninstall', '--force', '--target', repoForce], { cwd: KIT });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /（被改过，--force）/);
      assert.equal(fs.existsSync(path.join(repoForce, '.agents', 'skills', 'trail-think', 'SKILL.md')), false);
      assert.equal(exists(repoForce, '.trail/tasks/keep-force.txt'), true, '--force 也不删任务记录');
      assert.equal(exists(repoForce, '.trail/config.json'), true);
    } finally {
      cleanup(repoForce);
    }
  } finally {
    cleanup(repo);
  }
});

test('卸载（中）：trail uninstall 的边界与控制台入口报错：非 git 目录、未安装项目、多余参数、未知参数', () => {
  const noGit = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-nogit-'));
  const bare = makeRepo();
  const repo = makeRepo();
  try {
    // 不在 git 仓库里且不给 --target。
    let r = runNode([BIN, 'uninstall'], { cwd: noGit, timeout: 30000, allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /不在 Git 仓库里|请进入项目根目录|--target/);

    // 未安装 Trail 的仓库：不删任何东西，提示无需卸载。
    r = runNode([BIN, 'uninstall'], { cwd: bare, timeout: 30000, allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /没有找到 \.trail\/|还没有安装 Trail/);
    assert.ok(fs.existsSync(path.join(bare, 'README.md')));

    // 参数错误退出 2。
    r = runNode([BIN, 'uninstall', '--bogus'], { cwd: repo, timeout: 30000, allowFail: true });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /未知参数 --bogus/);
    r = runNode([BIN, 'uninstall', 'a', 'b'], { cwd: repo, timeout: 30000, allowFail: true });
    assert.equal(r.status, 2);
    r = runNode([BIN, 'uninstall', '--target', repo, 'extra'], { cwd: repo, timeout: 30000, allowFail: true });
    assert.equal(r.status, 2);

    // --target 指定到非 git 根的目录：由安装器报错。
    const notRoot = path.join(repo, 'src');
    r = runNode([BIN, 'uninstall', '--target', notRoot], { cwd: KIT, timeout: 30000, allowFail: true });
    assert.equal(r.status, 1);

    // 项目内 CLI 不提供 uninstall（卸载是全局命令）。
    const installed = makeRepo();
    try {
      runNode([BIN, 'init', '--host', 'claude', '--target', installed], { cwd: installed, timeout: 60000 });
      const local = runNode([path.join(installed, '.trail', 'trail.mjs'), 'uninstall'], { cwd: installed, timeout: 30000, allowFail: true });
      assert.notEqual(local.status, 0, '项目内 CLI 不提供 uninstall 子命令');
    } finally {
      cleanup(installed);
    }
  } finally {
    cleanup(noGit);
    cleanup(bare);
    cleanup(repo);
  }
});

test('帮助与文档（卸载）：README、安装页、两份 --help 都给出真实可用的 trail uninstall 并说明 --keep-trellis 仍弹选择框', () => {
  const installHelp = runNode([path.join(KIT, 'install.mjs'), '--help']).stdout;
  const binHelp = runNode([BIN, '--help']).stdout;
  const readme = read(KIT, 'README.md');
  const gettingStarted = read(KIT, 'docs/guide/getting-started.md');
  for (const [label, text] of [
    ['bin --help', binHelp],
    ['install --help', installHelp],
    ['README', readme],
    ['getting-started', gettingStarted],
  ]) {
    assert.ok(text.includes('trail uninstall'), `${label} 应给出 trail uninstall`);
    assert.match(text, /--dry-run/, `${label} 应说明 --dry-run`);
    assert.match(text, /--force/, `${label} 应说明 --force`);
    assert.match(text, /--keep-trellis/, `${label} 应说明 --keep-trellis 与选择框的关系`);
    assert.ok(text.includes('trail init'), `${label} 保留 trail init 用法`);
  }
  // 用户项目里不可直接照抄的旧卸载命令，不应再出现在安装说明中。
  assert.ok(!readme.includes('先用 `node install.mjs --target <项目> --uninstall` 卸载再重装'));
  assert.ok(!gettingStarted.includes('先用安装器 `node install.mjs --target <项目> --uninstall` 卸载'));
  // README 的底层安装器段仍记录源码仓库里的 node install.mjs 用法。
  assert.match(readme, /node install\.mjs --target <项目> --uninstall/);
});
