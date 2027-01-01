#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localVersion } from './lib/version.mjs';
import { TrailError } from './lib/util.mjs';
import {
  helpText,
  cmdNew,
  cmdClaim,
  cmdCleanup,
  cmdMerge,
  cmdApprove,
  cmdCheckpoint,
  cmdVerify,
  cmdReview,
  cmdClose,
  cmdNext,
  cmdResume,
  cmdStatus,
  cmdRecall,
  cmdDoctor,
  cmdPanel,
} from './lib/commands.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const USAGE_HINT = [
  ['new', 'new <slug> --title "..." [--tier standard|deep]'],
  ['claim', 'claim [id] [--takeover]'],
  ['cleanup', 'cleanup [--dry-run] [slug...]'],
  ['merge', 'merge <slug> [--continue | --abort | --status [--json]]'],
  ['approve', 'approve [id] [--note "用户原话"]'],
  ['checkpoint', 'checkpoint [id] --next "..." [--stage think|build|check|finish] [--blockers "..."]'],
  ['verify', 'verify [--name 检查名 | --cmd "命令"]'],
  ['review', 'review [--prepare] [--task id]'],
  ['close', 'close [id] [--type feat|fix|...] [--no-commit]  |  close --quick ...'],
  ['next', 'next'],
  ['resume', 'resume [--hook]'],
  ['recall', 'recall <词...> [--limit 10]'],
  ['status', 'status'],
  ['doctor', 'doctor'],
  ['panel', 'panel [--json] [--repos <目录>...] [--all-repos] [--add-repo <目录>...] [--remove-repo <目录>...] [--list-repos] [--port <端口>] [--index <文件>]'],
];

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === 'help' || argv[0] === '-h') {
    console.log(helpText());
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === '-v' || argv[0] === 'version') {
    console.log(`trail ${localVersion()}`);
    return 0;
  }
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'new':
      return cmdNew(ROOT, rest);
    case 'claim':
      return cmdClaim(ROOT, rest);
    case 'cleanup':
      return cmdCleanup(ROOT, rest);
    case 'merge':
      return await cmdMerge(ROOT, rest);
    case 'approve':
      return cmdApprove(ROOT, rest);
    case 'checkpoint':
      return cmdCheckpoint(ROOT, rest);
    case 'verify':
      return await cmdVerify(ROOT, rest);
    case 'review':
      return cmdReview(ROOT, rest);
    case 'close':
      return cmdClose(ROOT, rest);
    case 'next':
      return cmdNext(ROOT, rest);
    case 'resume':
      return cmdResume(ROOT, rest);
    case 'status':
      return cmdStatus(ROOT, rest);
    case 'recall':
      return cmdRecall(ROOT, rest);
    case 'doctor':
      return cmdDoctor(ROOT, rest);
    case 'panel':
      return await cmdPanel(ROOT, rest);
    default: {
      console.error(`未知命令：${cmd}`);
      console.error('');
      console.error('可用命令：');
      for (const [name, usage] of USAGE_HINT) console.error(`  ${usage.padEnd(78)} ${name}`);
      console.error('');
      console.error('运行 `node .trail/trail.mjs --help` 看完整说明。');
      return 2;
    }
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  if (err instanceof TrailError) {
    console.error(`✗ ${err.message}`);
    process.exitCode = err.exitCode || 1;
  } else {
    console.error(`✗ 意外错误：${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  }
}
