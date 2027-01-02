#!/usr/bin/env node
/**
 * 全量测试调度器：重文件优先 + 固定并发（默认 16），零第三方依赖。
 *
 * 背景：Node 内置测试运行器对显式传入的测试文件按「路径字典序」排队调度，不认传入顺序；
 * 按字母序跑 tests/*.test.mjs 时几个最重的多用例文件排在后面形成长尾。这里按上一轮实测的
 * 单文件耗时降序排列，在 os.tmpdir() 生成临时包装文件（内容只 import 真实测试文件，文件名
 * 前缀 001-…决定调度顺序），再用 node --test --test-concurrency=16 运行；不改任何测试文件、
 * 断言与标题。
 *
 * 用法：
 *   node scripts/run-tests.mjs [--concurrency N] [--list] [--keep-temp] [-- extra node --test args]
 *
 * - 未在耗时表里的测试文件（新增/改名）排在最后（按文件名），保证仍会被运行。
 * - 退出码与 node --test 一致；stdout/stderr 原样透传（不改测试输出）。
 * - 临时目录建在 os.tmpdir() 下，退出（含异常/信号）时清理；不写仓库任何文件。
 * - Node 18.19+/20.10+/21+ 传 `--test-concurrency=N`；更早的 Node（engines 允许的
 *   18.17/18.18、19.x、20.0–20.9）的 node --test 还没有该参数，此时不传、用 Node
 *   默认并发，仍按重文件优先包装运行。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = path.join(KIT, 'tests');
const DEFAULT_CONCURRENCY = 16;

/**
 * 当前 Node 的 node --test 是否支持 --test-concurrency：官方加入版本为
 * v18.19.0 / v20.10.0 / v21.0.0（19.x 与 20.0–20.9 没有）。本仓 engines 允许 >=18.17，
 * 旧版本传该参数会以 unknown option 失败；用 process.versions.node 判断、不额外 spawn。
 * 返回 null 表示不传该参数（仍按重文件优先包装顺序运行，用 Node 默认并发）。
 */
function supportedConcurrencyFlag() {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(process.versions.node || '');
  if (!m) return null;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major >= 21) return '--test-concurrency';
  if (major === 20 && minor >= 10) return '--test-concurrency';
  if (major === 18 && minor >= 19) return '--test-concurrency';
  return null;
}

// 干净基线（522.1s 无并发全量，node --test tests/*.test.mjs，188 测试）的 94 个测试文件耗时，
// 单位秒（四舍五入），仅用于重文件优先排序。新增/改名的测试文件自动落到末尾（按文件名）。
const FILE_SECONDS = {
  'cleanup.test.mjs': 202,
  'merge-precondition-moves.test.mjs': 198,
  'hosts-json-empty-hooks.test.mjs': 195,
  'cleanup-records-minors.test.mjs': 194,
  'init-register.test.mjs': 186,
  'merge-existing-test-gate.test.mjs': 179,
  'init-picker.test.mjs': 175,
  'merge-test-confirm-scoped-hash.test.mjs': 175,
  'hooks.test.mjs': 170,
  'panel.test.mjs': 166,
  'multi-session.test.mjs': 165,
  'next.test.mjs': 160,
  'merge-check-entry-gate.test.mjs': 157,
  'update-upgrade.test.mjs': 142,
  'hosts-json-events.test.mjs': 123,
  'merge-repair-main-moved.test.mjs': 115,
  'merge-test-change-confirm.test.mjs': 109,
  'multi-workspace-next.test.mjs': 105,
  'merge-records.test.mjs': 93,
  'hosts-rework-trae-opencode-zcode.test.mjs': 91,
  'merge-regression-recheck.test.mjs': 89,
  'eol.test.mjs': 87,
  'gates-deep-binding.test.mjs': 87,
  'trail-code-fingerprint.test.mjs': 87,
  'flow.test.mjs': 86,
  'merge-config-checks-gate.test.mjs': 86,
  'merge-dedupe-status-05.test.mjs': 83,
  'gates-corrupt-receipts.test.mjs': 77,
  'merge-conflict-continue.test.mjs': 77,
  'hosts-switch-matrix.test.mjs': 76,
  'gates-legacy-task-binding.test.mjs': 74,
  'merge-baseline-failure-abort.test.mjs': 71,
  'workflow-fixes.test.mjs': 70,
  'hosts-multi-host-install.test.mjs': 66,
  'hosts-unselected-nohooks.test.mjs': 65,
  'merge-success-dedupe.test.mjs': 65,
  'merge-dedupe-status-04.test.mjs': 63,
  'gates-standard-binding.test.mjs': 62,
  'trail-deep-review-gate.test.mjs': 61,
  'merge-dedupe-status-03.test.mjs': 61,
  'trail-hard-gates.test.mjs': 59,
  'trail-hooks-resume.test.mjs': 58,
  'merge-lock-concurrency.test.mjs': 57,
  'gates-changes-required-rework.test.mjs': 56,
  'gates-reapprove-stale-review.test.mjs': 55,
  'gates-deep-bad-receipts-force.test.mjs': 52,
  'hosts-pi-omp-opencode.test.mjs': 52,
  'cleanup-records-06.test.mjs': 51,
  'merge-dedupe-status-01.test.mjs': 50,
  'gates-duplicate-run-recovery.test.mjs': 45,
  'trail-commit-switch.test.mjs': 44,
  'cleanup-records-01.test.mjs': 41,
  'merge-dedupe-status-02.test.mjs': 41,
  'gates-review-readonly.test.mjs': 40,
  'trail-hook-breadcrumb.test.mjs': 39,
  'trail-dirty-worktree.test.mjs': 39,
  'hosts-pi-extensions.test.mjs': 39,
  'trail-installer-boundary.test.mjs': 38,
  'trail-verify-red.test.mjs': 36,
  'trail-standard-flow.test.mjs': 36,
  'cleanup-records-04.test.mjs': 35,
  'cleanup-records-05.test.mjs': 34,
  'trail-standard-review-trigger.test.mjs': 33,
  'trail-verify-failfast.test.mjs': 32,
  'merge-cli-usage.test.mjs': 32,
  'cleanup-records-03.test.mjs': 31,
  'cleanup-records-08.test.mjs': 30,
  'cleanup-records-02.test.mjs': 30,
  'trail-commit-failure.test.mjs': 28,
  'trail-check-empty-ac.test.mjs': 28,
  'trail-deep-tier.test.mjs': 27,
  'cleanup-records-07.test.mjs': 26,
  'trail-install-doctor-reinstall.test.mjs': 22,
  'trail-renamed-commands.test.mjs': 22,
  'trail-trellis-detect.test.mjs': 19,
  'trail-global-bin.test.mjs': 18,
  'trail-quick-channel.test.mjs': 17,
  'trail-trellis-migrate.test.mjs': 16,
  'trail-recall-superseded.test.mjs': 16,
  'trail-zcode-agents.test.mjs': 15,
  'trail-doctor-now.test.mjs': 13,
  'trail-doctor-skills.test.mjs': 12,
  'trail-voice-examples.test.mjs': 12,
  'trail-init-zcode-no-import.test.mjs': 10,
  'trail-restore-trellis.test.mjs': 10,
  'trail-init-checks.test.mjs': 9,
  'hosts-pi-conflict.test.mjs': 9,
  'trail-recall-limit.test.mjs': 9,
  'trail-exdev-move-fallback.test.mjs': 5,
  'trail-trellis-migrate-failure.test.mjs': 5,
  'session.test.mjs': 1,
  'docs.test.mjs': 1,
  'hosts-registry.test.mjs': 1,
  'trail-trellis-import-answer.test.mjs': 1,
};

function parseArgs(argv) {
  const opts = { concurrency: DEFAULT_CONCURRENCY, list: false, keepTemp: false, extra: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      opts.extra = argv.slice(i + 1);
      break;
    }
    if (a === '--concurrency' || a === '-c') {
      const n = Number(argv[i + 1]);
      if (!Number.isInteger(n) || n < 1) {
        console.error('run-tests: --concurrency 需要正整数');
        process.exit(2);
      }
      opts.concurrency = n;
      i += 1;
      continue;
    }
    if (a === '--list') {
      opts.list = true;
      continue;
    }
    if (a === '--keep-temp') {
      opts.keepTemp = true;
      continue;
    }
    console.error(`run-tests: 未知参数 ${a}（支持 --concurrency N / --list / --keep-temp / -- <额外 node --test 参数>）`);
    process.exit(2);
  }
  return opts;
}

function listTestFiles() {
  return fs
    .readdirSync(TESTS_DIR)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort();
}

/** 排序：已知文件按实测耗时降序（重文件优先）；未登记的新文件排在最后（按文件名）。 */
function planOrder(files) {
  const known = [];
  const unknown = [];
  for (const f of files) {
    if (Object.prototype.hasOwnProperty.call(FILE_SECONDS, f)) known.push(f);
    else unknown.push(f);
  }
  known.sort((a, b) => FILE_SECONDS[b] - FILE_SECONDS[a] || a.localeCompare(b));
  const order = [...known, ...unknown.sort()];
  return order.map((f) => ({
    file: f,
    seconds: Object.prototype.hasOwnProperty.call(FILE_SECONDS, f) ? FILE_SECONDS[f] : null,
  }));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const files = listTestFiles();
  const plan = planOrder(files);
  if (opts.list) {
    for (let i = 0; i < plan.length; i += 1) {
      const p = plan[i];
      console.log(`${String(i + 1).padStart(3, '0')} ${String(p.seconds === null ? '?' : p.seconds).padStart(4)}s  ${p.file}`);
    }
    return Promise.resolve(0);
  }
  if (plan.length === 0) {
    console.error('run-tests: tests/ 下没有 *.test.mjs');
    return Promise.resolve(1);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-test-sched-'));
  const cleanup = () => {
    if (opts.keepTemp) return;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      /* Windows 偶发占用：临时目录在系统临时区，下次清理 */
    }
  };
  const onSignal = (sig) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  try {
    // 包装文件名前缀决定 Node 的调度顺序（Node 按路径字典序排序显式参数）。
    const wrappers = plan.map((p, i) => {
      const w = path.join(tmpDir, `${String(i + 1).padStart(3, '0')}-${p.file}`);
      fs.writeFileSync(w, `import ${JSON.stringify(pathToFileURL(path.join(TESTS_DIR, p.file)).href)};\n`, 'utf8');
      return w;
    });
    // Node 18.17/18.18 的 node --test 尚无 --test-concurrency，直接传会 unknown option 失败；
    // 这些版本自动退回 Node 默认并发（仍按重文件优先的包装顺序运行）。
    const concurrencyFlag = supportedConcurrencyFlag();
    const nodeArgs = concurrencyFlag
      ? ['--test', `${concurrencyFlag}=${opts.concurrency}`, ...opts.extra, ...wrappers]
      : ['--test', ...opts.extra, ...wrappers];
    return new Promise((resolve) => {
      const child = spawn(process.execPath, nodeArgs, { cwd: KIT, stdio: 'inherit', windowsHide: false });
      child.on('error', (err) => {
        console.error(`run-tests: 无法启动 node --test：${err && err.message ? err.message : err}`);
        cleanup();
        resolve(1);
      });
      child.on('close', (code, signal) => {
        cleanup();
        if (signal) resolve(1);
        else resolve(typeof code === 'number' ? code : 1);
      });
    });
  } catch (err) {
    cleanup();
    throw err;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`run-tests: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  },
);
