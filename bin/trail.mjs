#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { restoreTrellis } from '../.trail/lib/trellis-migrate.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = path.join(PKG_ROOT, 'install.mjs');
let pkgVersion = '0.1.0';
try {
  pkgVersion = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version || pkgVersion;
} catch {
  /* keep fallback */
}

function helpText() {
  return `Trail ${pkgVersion} — 仓库内、可续接的个人 AI 编码工作流

用法：trail <命令> [参数]

初始化（全局命令）：
  trail init [--host <id>[,<id>...]]... [dsh|zcode] [--dsh|--zcode] [--target <目录>]
             [--import-trellis | --no-import-trellis] [--keep-trellis] [--bak-dir <目录>]
             [--no-hooks] [--dry-run] [--force] [--with-zcode-hooks | --no-zcode-hooks]
      在目标项目安装 Trail；默认目标为当前 git 仓库根（或 --target）。
      --host 选择宿主（可重复或逗号分隔，支持别名；首次未指定 = dsh + zcode；已安装宿主追加不删除，
      完整宿主清单/自动 hook 信任步骤见 README 与 node install.mjs --help）。
      检测到 Trellis 时：终端会询问是否导入；非交互环境需显式给 --import-trellis / --no-import-trellis。
      迁移会把 .trellis 与 Trellis 的 skills/agents/commands/hooks 移到 bak/trellis-<时间戳>/，
      不删除、可恢复；导入会把 md/txt 原样复制，并把 task.json / check.jsonl / implement.jsonl
      转成 TASKS.md / CONTEXT.md（Trail recall 可搜）。
  trail restore-trellis [备份目录]
      从 bak/trellis-* 恢复 Trellis 资产、AGENTS/CLAUDE 块和 hooks（保留 Trail 安装）。

任务命令（在已安装 Trail 的项目内或子目录运行，会转交给项目的 .trail/trail.mjs）：
  new、approve、checkpoint、verify、review、close、next、resume、recall、status、doctor

其它：
  trail --version | -v      显示版本
  trail --help | -h | help  本帮助

示例：
  trail init --host claude --host codex
  trail init --dsh
  trail --init dsh --import-trellis
  trail new add-tag-filter --title "加标签筛选"
  trail next
  trail resume
`;
}

function findProjectRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.trail', 'trail.mjs'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function gitRoot(start) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: start, encoding: 'utf8', windowsHide: true });
  if (r.status === 0 && String(r.stdout || '').trim()) return path.resolve(String(r.stdout).trim());
  return null;
}

function runNode(script, args, opts = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: opts.cwd || process.cwd(),
    stdio: 'inherit',
    windowsHide: false,
    env: { ...process.env, ...(opts.env || {}) },
  });
  if (r.error) {
    console.error(`✗ 无法启动 ${script}：${r.error.message}`);
    return 1;
  }
  return typeof r.status === 'number' ? r.status : 1;
}

function cmdInit(rest) {
  let args = [...rest];
  if (args[0] && ['dsh', 'zcode'].includes(String(args[0]).toLowerCase())) {
    args[0] = `--${String(args[0]).toLowerCase()}`;
  }
  if (!args.includes('--help') && !args.includes('-h')) {
    const hasTarget = args.some((a) => a === '--target' || String(a).startsWith('--target='));
    if (!hasTarget) {
      const root = gitRoot(process.cwd());
      if (root) args = ['--target', root, ...args];
    }
  }
  return runNode(INSTALLER, ['--init', ...args], { cwd: process.cwd() });
}

function cmdRestore(rest) {
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log('用法：trail restore-trellis [备份目录]');
    console.log('按 bak/trellis-*/MANIFEST.json 把 Trellis 资产、AGENTS/CLAUDE 块和 hooks 恢复回原路径；缺省取最近备份。目标路径已存在时拒绝且不覆盖；保留 Trail 安装。');
    return 0;
  }
  const root = findProjectRoot(process.cwd());
  if (!root) {
    console.error('✗ 当前目录不在已安装 Trail 的项目里（找不到 .trail/trail.mjs）；先运行 trail init。');
    return 1;
  }
  const backupArg = rest.find((a) => !a.startsWith('-')) || null;
  try {
    const res = restoreTrellis(root, backupArg);
    console.log(`✓ 已恢复 Trellis：${res.moved} 项资产、${res.agentFiles} 个指令块、${res.hooksAdded} 个 hooks`);
    console.log(`  备份目录：${res.backupDir}（未删除；Trail 安装保留）`);
    return 0;
  } catch (err) {
    console.error(`✗ ${err && err.message ? err.message : err}`);
    return 1;
  }
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || ['--help', '-h', 'help'].includes(argv[0])) {
    console.log(helpText());
    return 0;
  }
  if (['--version', '-v', 'version'].includes(argv[0])) {
    console.log(pkgVersion);
    return 0;
  }
  let cmd = argv[0];
  let rest = argv.slice(1);
  if (cmd === '--init') cmd = 'init';
  if (cmd === 'init') return cmdInit(rest);
  if (cmd === 'restore-trellis') return cmdRestore(rest);

  const root = findProjectRoot(process.cwd());
  if (!root) {
    console.error('✗ 当前目录不在已安装 Trail 的项目里（找不到 .trail/trail.mjs）；先运行 trail init。');
    return 1;
  }
  return runNode(path.join(root, '.trail', 'trail.mjs'), argv, { cwd: root });
}

process.exitCode = main();
