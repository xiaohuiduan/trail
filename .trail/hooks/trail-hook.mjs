#!/usr/bin/env node
/**
 * Trail 共享 hook 入口（SessionStart / UserPromptSubmit，JSON 宿主与扩展/插件共用）。
 *
 *   node .trail/hooks/trail-hook.mjs --host <id> [--event <SessionStart|UserPromptSubmit>] [--plain]
 *
 * - 只读：不写任务/证据/owner/NOW/journal，不写任何项目文件。
 * - 从脚本位置解析仓库根，不依赖 cwd；从子目录、中文/空格路径启动都一样。
 * - 任何错误（参数、stdin 非 JSON、构建失败、输出异常）都静默退出 0，不向 stdout 写诊断。
 * - JSON 宿主（Claude Code / Codex / Trae / CodeBuddy / Qoder / MiniMax Code）默认输出
 *   { hookSpecificOutput: { hookEventName, additionalContext } }；--plain 输出纯文本给扩展/插件。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHook } from '../lib/hooks.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseArgs(argv) {
  const out = { host: '', event: '', plain: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--plain') {
      out.plain = true;
      continue;
    }
    let key = '';
    let value;
    if (a.startsWith('--host=')) {
      key = 'host';
      value = a.slice('--host='.length);
    } else if (a.startsWith('--event=')) {
      key = 'event';
      value = a.slice('--event='.length);
    } else if (a === '--host' || a === '--event') {
      key = a.slice(2);
      value = argv[i + 1];
      i += 1;
    } else {
      continue;
    }
    if (key && typeof value === 'string') out[key] = value;
  }
  return out;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (!flags.host) return;
  let payload = null;
  try {
    const raw = await readStdin();
    if (raw.trim()) {
      try {
        payload = JSON.parse(raw);
      } catch {
        if (!flags.event) return; // stdin 非 JSON 且没有显式事件：静默不输出
        payload = null;
      }
    }
  } catch {
    payload = null;
  }
  const res = runHook({ root: ROOT, host: flags.host, event: flags.event || undefined, payload });
  if (!res || !res.stdout) return;
  const out = flags.plain ? res.text || '' : res.stdout;
  if (out) process.stdout.write(out);
}

try {
  process.stdout.on('error', () => {});
} catch {
  /* ignore */
}
main().catch(() => {});
