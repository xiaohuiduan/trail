#!/usr/bin/env node
/**
 * ZCode 工作区钩子入口（SessionStart / UserPromptSubmit）。
 * 只读：读取 stdin 的 hook JSON，输出 hookSpecificOutput.additionalContext；任何错误静默退出 0。
 * DSH 不调用此脚本（DSH 没有文件式 hooks，走 AGENTS.md 路由 + trail-resume 技能）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildResume, buildBreadcrumb, hasAnyTrailHistory } from './lib/resume.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function emit(eventName, text) {
  if (!text) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: text,
      },
    }),
  );
}

async function main() {
  let input = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    input = {};
  }
  const event =
    input.hook_event_name ||
    input.hookEventName ||
    input.event ||
    (process.env.ZCODE_HOOK_EVENT || 'SessionStart');
  try {
    const isPrompt = /UserPromptSubmit/i.test(String(event));
    const isStart = /SessionStart/i.test(String(event));
    if (isPrompt) {
      emit(event, buildBreadcrumb(ROOT));
    } else if (isStart) {
      if (!hasAnyTrailHistory(ROOT)) return;
      emit(event, buildResume(ROOT, { hook: true, maxChars: 2000 }));
    }
  } catch {
    /* 钩子失败不能阻塞会话；静默降级为手动 trail resume */
  }
}

main().catch(() => {});
