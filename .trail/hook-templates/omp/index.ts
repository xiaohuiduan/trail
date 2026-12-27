/**
 * Trail OMP（Oh My Pi）扩展（由 Trail 安装器生成，受管文件；OMP 自动发现 .omp/extensions/）。
 *
 * - before_agent_start：每个会话首次取续接卡（SessionStart），后续取面包屑（UserPromptSubmit）。
 * - session_start / session_compact / session_tree / session_switch / session_branch / session_clear：重置首次状态。
 * - 只调用本仓库的 .trail/hooks/trail-hook.mjs（只读、失败静默）；注入到系统提示的独立 <trail-context> 块，
 *   替换上一个 Trail 块；不写聊天历史或任何项目文件。
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = 'omp';
const HOOK_REL = ['.trail', 'hooks', 'trail-hook.mjs'];
const TRAIL_BLOCK = /(?:\r?\n)*<trail-context>[\s\S]*?<\/trail-context>(?:\r?\n)*/g;
const SECTION = 'trail';

function findRoot(start) {
  try {
    if (typeof start !== 'string' || !start) return '';
    let dir = path.resolve(start);
    for (let i = 0; i < 10; i += 1) {
      if (existsSync(path.join(dir, ...HOOK_REL))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* ignore */
  }
  return '';
}

const SCRIPT_ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));

function resolveRoot(ctx, event) {
  const candidates = [
    SCRIPT_ROOT,
    ctx && typeof ctx.cwd === 'string' ? ctx.cwd : '',
    event && event.systemPromptOptions && typeof event.systemPromptOptions.cwd === 'string'
      ? event.systemPromptOptions.cwd
      : '',
    process.cwd(),
  ];
  for (const c of candidates) {
    const root = findRoot(c);
    if (root) return root;
  }
  return '';
}

function runTrail(root, eventName) {
  try {
    const res = spawnSync(
      process.execPath,
      [path.join(root, ...HOOK_REL), '--host', HOST, '--event', eventName, '--plain'],
      { cwd: root, encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return '';
    return res.stdout.trim();
  } catch {
    return '';
  }
}

function isTrailBlock(value) {
  return typeof value === 'string' && value.trim().startsWith('<trail-context>') && value.trim().endsWith('</trail-context>');
}

export default function trailExtension(pi) {
  let first = true;
  const resetFirst = () => {
    first = true;
  };
  pi.on?.('session_start', resetFirst);
  pi.on?.('session_compact', resetFirst);
  pi.on?.('session_tree', resetFirst);
  pi.on?.('session_switch', resetFirst);
  pi.on?.('session_branch', resetFirst);
  pi.on?.('session_clear', resetFirst);

  pi.on?.('before_agent_start', (event, ctx) => {
    try {
      const eventName = first ? 'SessionStart' : 'UserPromptSubmit';
      first = false;
      const root = resolveRoot(ctx, event);
      const text = root ? runTrail(root, eventName) : '';
      const block = text ? `<trail-context>\n${text}\n</trail-context>` : '';
      const options = event && event.systemPromptOptions;
      if (
        options &&
        typeof options.sections === 'object' &&
        options.sections !== null &&
        !Array.isArray(options.sections) &&
        options.forceSystemPrompt === undefined
      ) {
        if (block) options.sections[SECTION] = block;
        else delete options.sections[SECTION];
        return undefined;
      }
      const cur = event && event.systemPrompt;
      if (Array.isArray(cur)) {
        const kept = cur.filter((part) => !isTrailBlock(part));
        const changed = kept.length !== cur.length;
        if (!block) return changed ? { systemPrompt: kept } : undefined;
        return { systemPrompt: [...kept, block] };
      }
      const prev = typeof cur === 'string' ? cur : '';
      const cleaned = prev.replace(TRAIL_BLOCK, '').trimEnd();
      if (!block) return cleaned !== prev ? { systemPrompt: cleaned } : undefined;
      return { systemPrompt: [cleaned, block].filter(Boolean).join('\n\n') };
    } catch {
      return undefined;
    }
  });
}
