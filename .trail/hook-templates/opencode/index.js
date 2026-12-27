/**
 * Trail OpenCode V2 插件（由 Trail 安装器生成，受管文件；放在 .opencode/plugins/trail/index.js）。
 *
 * - 默认导出 { id, setup(ctx) }，用 ctx.session.hook('context', handler) 挂到每次模型请求。
 * - 每个会话首次取续接卡（SessionStart），后续取面包屑（UserPromptSubmit）；按 event.sessionID 区分会话。
 * - 只调用本仓库的 .trail/hooks/trail-hook.mjs（只读、失败静默）；把结果作为独立 text 块放进
 *   event.system，并替换旧 Trail 块；不写聊天历史或任何项目文件。
 * - 不依赖 @opencode-ai/plugin 或其它 npm 包；只覆盖当前 V2 插件协议（不支持 V1）。
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = 'opencode';
const HOOK_REL = ['.trail', 'hooks', 'trail-hook.mjs'];
const seen = new Set();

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

function isTrailPart(part) {
  return Boolean(
    part &&
      typeof part === 'object' &&
      typeof part.text === 'string' &&
      part.text.trim().startsWith('<trail-context>') &&
      part.text.trim().endsWith('</trail-context>'),
  );
}

export default {
  id: 'trail',
  async setup(ctx) {
    await ctx.session.hook('context', async (event) => {
      try {
        const sessionID = event && event.sessionID;
        const session = await ctx.session.get({ sessionID });
        const directory = session && session.location && session.location.directory;
        const root = findRoot(directory) || SCRIPT_ROOT;
        if (!root) return;
        const key = String(sessionID ?? '');
        const first = !seen.has(key);
        seen.add(key);
        const text = runTrail(root, first ? 'SessionStart' : 'UserPromptSubmit');
        const blockText = text ? `<trail-context>\n${text}\n</trail-context>` : '';
        const cur = Array.isArray(event.system) ? event.system : [];
        const kept = cur.filter((part) => !isTrailPart(part));
        const removed = kept.length !== cur.length;
        if (!blockText) {
          if (removed) event.system = kept;
          return;
        }
        const next = [...kept, { type: 'text', text: blockText }];
        try {
          event.system = next;
        } catch {
          if (Array.isArray(event.system)) {
            event.system.length = 0;
            event.system.push(...next);
          }
        }
      } catch {
        /* 钩子失败静默降级，不影响模型请求 */
      }
    });
  },
};
