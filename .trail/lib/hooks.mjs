/**
 * 共享 hook 逻辑（宿主差异只在这里与 hosts.mjs）。
 *
 * - JSON 事件型宿主（Claude Code / Codex / Trae / CodeBuddy / Qoder / MiniMax Code，ZCode 沿用现有实现）
 *   的配置合并/剥离：保留用户所有键与其它 hooks，只增删 Trail 自己的条目。
 * - Pi settings 的 extensions 注册、OpenCode package.json 的 type 合并/恢复。
 * - runHook：只读计算上下文文本并按宿主约定格式化（不写任何文件）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { getHost } from './hosts.mjs';
import { buildResume, buildBreadcrumb, hasAnyTrailHistory } from './resume.mjs';

export const TRAIL_HOOK_REL = '.trail/hooks/trail-hook.mjs';
export const PI_EXTENSION_ENTRY = './extensions/trail/index.ts';
export const HOOK_EVENTS = Object.freeze(['SessionStart', 'UserPromptSubmit']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));

function hostOf(host) {
  return typeof host === 'string' ? getHost(host) : host;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** JSON 事件型宿主的统一命令（从仓库根执行；路径固定、不含空格/中文）。 */
export function hookCommand(hostOrId) {
  const host = hostOf(hostOrId);
  const id = host ? host.id : String(hostOrId ?? '');
  return `node ${TRAIL_HOOK_REL} --host ${id}`;
}

/** 把宿主/扩展传入的事件名归一为 SessionStart / UserPromptSubmit；未知返回 null。 */
export function normalizeHookEvent(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^session[-_]?start$/i.test(s)) return 'SessionStart';
  if (/^user[-_]?prompt[-_]?submit$/i.test(s)) return 'UserPromptSubmit';
  return null;
}

/** 从 stdin payload 中取事件名（不信任其它字段；不解析或读取会话历史）。 */
export function eventFromPayload(payload) {
  if (!isObj(payload)) return null;
  const raw = payload.hook_event_name ?? payload.hookEventName ?? payload.event;
  return typeof raw === 'string' ? raw : null;
}

/** 该宿主是否支持该事件（none 全不支持；扩展/插件支持两个合成事件；JSON 按注册表事件）。 */
export function hostSupportsEvent(hostOrId, event) {
  const host = hostOf(hostOrId);
  const ev = normalizeHookEvent(event);
  if (!host || !ev) return false;
  const hook = host.hook || {};
  if (hook.kind === 'none') return false;
  if (hook.kind === 'json' || hook.kind === 'zcode') {
    return Array.isArray(hook.events) && hook.events.some((e) => e.name === ev);
  }
  if (hook.kind === 'extension' || hook.kind === 'plugin') return true;
  return false;
}

/** 单个 hook handler 是否 Trail 在此宿主下注册的条目。 */
export function isTrailHookHandler(hostOrId, handler) {
  const host = hostOf(hostOrId);
  if (!host || !isObj(handler)) return false;
  const cmd = String(handler.command ?? '');
  if (!cmd.includes('trail-hook.mjs')) return false;
  const id = escapeRe(host.id);
  return new RegExp(`--host(?:=|\\s+)(?:["']?${id}["']?)(?=\\s|$)`).test(cmd);
}

/** 一个 hook group（含 hooks 数组）是否包含 Trail 在该宿主下的条目。 */
export function isTrailHookEntry(hostOrId, entry) {
  if (!isObj(entry) || !Array.isArray(entry.hooks)) return false;
  return entry.hooks.some((h) => isTrailHookHandler(hostOrId, h));
}

function hookHandler(host, eventDef) {
  const handler = { type: 'command' };
  if (host.hook.handlerName) handler.name = host.hook.handlerName;
  handler.command = hookCommand(host);
  handler.timeout = eventDef.timeout;
  return handler;
}

function hookGroup(host, eventDef) {
  const group = {};
  if (eventDef.matcher) group.matcher = eventDef.matcher;
  group.hooks = [hookHandler(host, eventDef)];
  return group;
}

/** 校验 JSON hook 配置结构（非法 JSON 由调用方处理；这里只校验已解析对象）。 */
export function validateJsonHookConfig(cfg, hostOrId) {
  const host = hostOf(hostOrId);
  if (!isObj(cfg)) return '顶层不是 JSON 对象';
  if (host && host.hook && host.hook.version !== undefined && cfg.version !== undefined && cfg.version !== host.hook.version) {
    return `version 不是 ${host.hook.version}`;
  }
  if (cfg.hooks !== undefined) {
    if (!isObj(cfg.hooks)) return 'hooks 不是对象';
    for (const [event, arr] of Object.entries(cfg.hooks)) {
      if (!Array.isArray(arr)) return `hooks.${event} 不是数组`;
      for (const group of arr) {
        if (!isObj(group)) return `hooks.${event} 的条目不是对象`;
        if (!Array.isArray(group.hooks)) return `hooks.${event} 的条目缺少 hooks 数组`;
        for (const h of group.hooks) {
          if (!isObj(h)) return `hooks.${event} 的 handler 不是对象`;
        }
      }
    }
  }
  return null;
}

/**
 * 在已有配置上确保 Trail 的 JSON hook 注册：
 * - 保留全部用户键、其它事件/组/matcher/handler。
 * - 每个目标事件若已有 Trail 条目（任意 matcher）则不再追加 → 重装/--force 幂等。
 * - 不改动非法结构；返回 { ok:false, error } 由调用方跳过并提示。
 */
export function ensureJsonHostConfig(cfg, hostOrId) {
  const host = hostOf(hostOrId);
  if (!host || !host.hook || !['json', 'zcode'].includes(host.hook.kind)) {
    return {
      ok: false,
      error: '宿主不支持 JSON hook',
      cfg: null,
      changed: false,
      addedEvents: [],
      addedVersion: false,
      hadHooksKey: false,
    };
  }
  const error = validateJsonHookConfig(cfg, host);
  if (error) {
    return { ok: false, error, cfg: null, changed: false, addedEvents: [], addedVersion: false, hadHooksKey: false };
  }
  const hadHooksKey = isObj(cfg.hooks);
  let next = clone(cfg);
  let changed = false;
  let addedVersion = false;
  if (host.hook.version !== undefined && next.version === undefined) {
    next = { version: host.hook.version, ...next };
    changed = true;
    addedVersion = true;
  }
  const events = Array.isArray(host.hook.events) ? host.hook.events : [];
  const addedEvents = events
    .filter((def) => !(isObj(cfg.hooks) && Object.prototype.hasOwnProperty.call(cfg.hooks, def.name)))
    .map((def) => def.name);
  for (const def of events) {
    const existing = isObj(next.hooks) && Array.isArray(next.hooks[def.name]) ? next.hooks[def.name] : [];
    if (existing.some((entry) => isTrailHookEntry(host, entry))) continue;
    if (!isObj(next.hooks)) next.hooks = {};
    if (!Array.isArray(next.hooks[def.name])) next.hooks[def.name] = [];
    next.hooks[def.name].push(hookGroup(host, def));
    changed = true;
  }
  return { ok: true, cfg: next, changed, addedEvents, addedVersion, hadHooksKey };
}

/**
 * 从配置中只移除 Trail 在该宿主下的 hook handler：
 * - 混合组只删 Trail handler、保留其它 handler；组空了才删组；事件数组空了删事件；hooks 空了删 hooks。
 * - addedEvents：Trail 首次安装时新增的事件名（来自 manifest）；卸载时这些事件若被清空就删除键，
 *   而用户原本就有的空数组（未列入 addedEvents）保留为 []，便于还原用户配置。
 * - addedVersion：Trail 安装时补写的 version（如 Trae 的 version:1）是否由 Trail 添加（来自 manifest）；
 *   卸载时仅移除 Trail 添加且仍等于宿主约定值的 version，用户原有的 version 保留。
 * - hadHooksKey：安装前是否原本就有 hooks 键（来自 manifest，含空对象 {}）；
 *   卸载后 hooks 为空时：原本有就保留空对象，原本没有才删除键。null 表示旧清单未知，沿用旧行为。
 * - 不修改传入对象。
 */
export function stripJsonHostConfig(cfg, hostOrId, { addedEvents = null, addedVersion = false, hadHooksKey = null } = {}) {
  const host = hostOf(hostOrId);
  if (!host) return { ok: false, error: '未知宿主', cfg: null, changed: false, empty: false };
  const error = validateJsonHookConfig(cfg, host);
  if (error) return { ok: false, error, cfg: null, changed: false, empty: false };
  const next = clone(cfg);
  let changed = false;
  const hooksWasEmpty = isObj(cfg.hooks) && Object.keys(cfg.hooks).length === 0;
  const keepEmptyHooks = hadHooksKey === true ? true : hadHooksKey === false ? false : hooksWasEmpty;
  const addedSet = Array.isArray(addedEvents) ? new Set(addedEvents) : null;
  if (isObj(next.hooks)) {
    for (const event of Object.keys(next.hooks)) {
      const arr = next.hooks[event];
      if (!Array.isArray(arr)) continue;
      let removedHere = false;
      const keptGroups = [];
      for (const group of arr) {
        const keptHooks = group.hooks.filter((h) => !isTrailHookHandler(host, h));
        if (keptHooks.length !== group.hooks.length) {
          changed = true;
          removedHere = true;
        }
        // 只丢弃原本有 handler、且全是 Trail handler 的组；用户原有的空组保留。
        if (group.hooks.length > 0 && keptHooks.length === 0) continue;
        if (keptHooks.length !== group.hooks.length) group.hooks = keptHooks;
        keptGroups.push(group);
      }
      if (removedHere && keptGroups.length === 0) {
        const dropEvent = addedSet ? addedSet.has(event) : true;
        if (dropEvent) delete next.hooks[event];
        else next.hooks[event] = [];
      } else {
        next.hooks[event] = keptGroups;
      }
    }
    if (Object.keys(next.hooks).length === 0) {
      if (keepEmptyHooks) next.hooks = {};
      else delete next.hooks;
    }
  }
  if (addedVersion && host.hook.version !== undefined && next.version === host.hook.version) {
    delete next.version;
    changed = true;
  }
  return { ok: true, cfg: next, changed, empty: Object.keys(next).length === 0 };
}

function isPiTrailEntry(entry) {
  if (typeof entry !== 'string') return false;
  const s = entry.trim().replace(/\\/g, '/');
  return s === PI_EXTENSION_ENTRY || s === '.pi/extensions/trail/index.ts' || s === './extensions/trail' || s === 'extensions/trail/index.ts';
}

/** 校验 Pi settings 结构：顶层对象；extensions 若存在必须是数组。 */
export function validatePiSettings(cfg) {
  if (!isObj(cfg)) return '顶层不是 JSON 对象';
  if (cfg.extensions !== undefined && !Array.isArray(cfg.extensions)) return 'extensions 不是数组';
  return null;
}

/** Pi：向 .pi/settings.json 的 extensions 追加 Trail 扩展（去重、保留 prompts 等键）。 */
export function ensurePiSettings(cfg) {
  const error = validatePiSettings(cfg);
  if (error) return { ok: false, error, cfg: null, changed: false, extensionsExisted: false };
  const next = clone(cfg);
  const arr = Array.isArray(next.extensions) ? next.extensions : [];
  const extensionsExisted = Array.isArray(cfg.extensions);
  if (arr.some(isPiTrailEntry)) return { ok: true, cfg: next, changed: false, extensionsExisted };
  next.extensions = [...arr, PI_EXTENSION_ENTRY];
  return { ok: true, cfg: next, changed: true, extensionsExisted };
}

/**
 * Pi：只移除 Trail 扩展注册，保留其它 extensions/prompts/用户键。
 * keepEmptyExtensions=true 时还原用户原有的空 extensions 数组；否则删除变空的 extensions 键。
 */
export function stripPiSettings(cfg, { keepEmptyExtensions = false } = {}) {
  const error = validatePiSettings(cfg);
  if (error) return { ok: false, error, cfg: null, changed: false, empty: false };
  const next = clone(cfg);
  let changed = false;
  if (Array.isArray(next.extensions)) {
    const kept = next.extensions.filter((e) => !isPiTrailEntry(e));
    if (kept.length !== next.extensions.length) changed = true;
    if (changed) {
      if (kept.length === 0) {
        if (keepEmptyExtensions) next.extensions = [];
        else delete next.extensions;
      } else next.extensions = kept;
    }
  }
  return { ok: true, cfg: next, changed, empty: Object.keys(next).length === 0 || (!keepEmptyExtensions && Array.isArray(next.extensions) && next.extensions.length === 0) };
}

/**
 * OpenCode V2：.opencode/package.json 必须是对象，type 为空/缺省则补 "module"（记录 addedType），
 * 已是 module 则不变；commonjs 或非字符串 type 视为冲突（跳过插件并提示，不修改文件）。
 */
export function ensureOpenCodePackage(cfg) {
  if (!isObj(cfg)) return { ok: false, error: '顶层不是 JSON 对象', cfg: null, changed: false, addedType: false, typeBaseline: null };
  const next = clone(cfg);
  const type = next.type;
  if (type === undefined || type === '') {
    const typeBaseline = type === '' ? 'empty' : 'absent';
    next.type = 'module';
    return { ok: true, cfg: next, changed: true, addedType: true, typeBaseline };
  }
  if (type === 'module') return { ok: true, cfg: next, changed: false, addedType: false, typeBaseline: null };
  return {
    ok: false,
    error: `type 为 ${JSON.stringify(type)}，需要 "module" 或留空`,
    cfg: null,
    changed: false,
    addedType: false,
    typeBaseline: null,
  };
}

/**
 * OpenCode V2 卸载：仅当 type 是本项目由 Trail 添加的 module 时还原它：
 * 原本没有 type 键就删除键；原本是空串 type:"" 就还原空串（typeBaseline='empty'）；
 * 用户后来改过（不是 module）就保留不动。
 */
export function stripOpenCodePackage(cfg, { addedType = false, typeBaseline = 'absent' } = {}) {
  if (!isObj(cfg)) return { ok: false, error: '顶层不是 JSON 对象', cfg: null, changed: false, empty: false };
  const next = clone(cfg);
  let changed = false;
  if (addedType && next.type === 'module') {
    if (typeBaseline === 'empty') next.type = '';
    else delete next.type;
    changed = true;
  }
  return { ok: true, cfg: next, changed, empty: Object.keys(next).length === 0 };
}

/** 按宿主约定格式化上下文：JSON 宿主输出 hookSpecificOutput，扩展/插件输出纯文本。 */
export function formatContext(hostOrId, event, text) {
  const host = hostOf(hostOrId);
  const ev = normalizeHookEvent(event);
  if (!host || !ev || !hostSupportsEvent(host, ev)) return '';
  const body = String(text ?? '');
  if (!body.trim()) return '';
  if (host.hook.kind === 'json' || host.hook.kind === 'zcode') {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: ev, additionalContext: body } });
  }
  if (host.hook.kind === 'extension' || host.hook.kind === 'plugin') return body;
  return '';
}

/**
 * 计算一次 hook 调用的输出（纯读；不写任何文件）。
 * @param {{root:string, host:string|object, event?:string, payload?:object}} args
 * @returns {{stdout:string, text:string, event:string|null, exitCode:number}}
 */
export function runHook({ root, host: hostArg, event, payload } = {}) {
  const empty = { stdout: '', text: '', event: null, exitCode: 0 };
  try {
    const host = hostOf(hostArg);
    if (!host || host.hook.kind === 'none') return empty;
    const rawEvent = event !== undefined && event !== null && String(event).trim() !== '' ? event : eventFromPayload(payload);
    const ev = normalizeHookEvent(rawEvent);
    if (!ev || !hostSupportsEvent(host, ev)) return empty;
    let text = '';
    if (ev === 'SessionStart') {
      if (!hasAnyTrailHistory(root)) return { ...empty, event: ev };
      text = buildResume(root, { hook: true, maxChars: 2000 });
    } else if (ev === 'UserPromptSubmit') {
      text = buildBreadcrumb(root);
    }
    const stdout = formatContext(host, ev, text);
    return { stdout, text: stdout ? text : '', event: ev, exitCode: 0 };
  } catch {
    return empty;
  }
}

/** 已安装宿主 hook 事件的人类可读摘要（doctor / 安装输出）。 */
export function hookEventsLabel(hostOrId) {
  const host = hostOf(hostOrId);
  if (!host) return '';
  const hook = host.hook;
  if (hook.kind === 'none') return '无项目级 hook（技能 + AGENTS.md 基础支持）';
  if (hook.kind === 'json' || hook.kind === 'zcode') {
    return hook.events.map((e) => `${e.name}${e.matcher ? `[${e.matcher}]` : ''}(${e.timeout}s)`).join(' + ');
  }
  if (hook.kind === 'extension') return 'before_agent_start 扩展（首次续接卡、后续面包屑；会话切换/压缩/清空重置）';
  if (hook.kind === 'plugin') return 'V2 context 插件（每会话首次续接卡、后续面包屑）';
  return '';
}

function readJsonFile(file) {
  if (!fs.existsSync(file)) return { exists: false, ok: false, data: null, error: 'missing' };
  try {
    return { exists: true, ok: true, data: JSON.parse(fs.readFileSync(file, 'utf8')), error: '' };
  } catch (err) {
    return { exists: true, ok: false, data: null, error: String(err && err.message ? err.message : err) };
  }
}

/**
 * 只读检查某个宿主的自动 hook 安装状态（供 doctor / --check 用）。
 * 返回 state: 'ok' | 'missing' | 'invalid' | 'unregistered' | 'none' 与 detail。
 */
export function inspectHostHook(root, hostOrId) {
  const host = hostOf(hostOrId);
  if (!host || !host.hook || ['none', 'zcode'].includes(host.hook.kind)) return { state: 'none', detail: '' };
  const hook = host.hook;
  const abs = (relPath) => path.join(root, ...relPath.split('/'));
  if (hook.kind === 'json') {
    const file = abs(hook.config);
    if (!fs.existsSync(file)) return { state: 'missing', detail: `缺少 ${hook.config}` };
    const r = readJsonFile(file);
    if (!r.ok) return { state: 'invalid', detail: `${hook.config} 不是合法 JSON` };
    const error = validateJsonHookConfig(r.data, host);
    if (error) return { state: 'invalid', detail: `${hook.config} 结构不符：${error}` };
    const missingEvents = [];
    for (const def of hook.events) {
      const arr = r.data && r.data.hooks ? r.data.hooks[def.name] : undefined;
      if (!Array.isArray(arr) || !arr.some((entry) => isTrailHookEntry(host, entry))) missingEvents.push(def.name);
    }
    if (missingEvents.length) {
      return { state: 'unregistered', detail: `${hook.config} 缺 Trail 注册：${missingEvents.join('、')}`, missingEvents };
    }
    return { state: 'ok', detail: `${hookEventsLabel(host)} 已注册在 ${hook.config}` };
  }
  if (hook.kind === 'extension') {
    if (!fs.existsSync(abs(hook.file))) return { state: 'missing', detail: `缺少 ${hook.file}` };
    if (hook.settings) {
      const sf = abs(hook.settings);
      if (!fs.existsSync(sf)) return { state: 'unregistered', detail: `缺少 ${hook.settings} 中的扩展注册` };
      const r = readJsonFile(sf);
      if (!r.ok) return { state: 'invalid', detail: `${hook.settings} 不是合法 JSON` };
      const error = validatePiSettings(r.data);
      if (error) return { state: 'invalid', detail: `${hook.settings} 结构不符：${error}` };
      const arr = Array.isArray(r.data.extensions) ? r.data.extensions : [];
      if (!arr.some(isPiTrailEntry)) return { state: 'unregistered', detail: `${hook.settings} 的 extensions 未注册 ${PI_EXTENSION_ENTRY}` };
      return { state: 'ok', detail: `扩展 ${hook.file} 与 ${hook.settings} 注册存在` };
    }
    return { state: 'ok', detail: `扩展 ${hook.file} 存在（宿主自动发现）` };
  }
  if (hook.kind === 'plugin') {
    if (!fs.existsSync(abs(hook.file))) return { state: 'missing', detail: `缺少 ${hook.file}` };
    if (hook.package) {
      const pf = abs(hook.package);
      if (!fs.existsSync(pf)) return { state: 'unregistered', detail: `缺少 ${hook.package}（type 应为 module）` };
      const r = readJsonFile(pf);
      if (!r.ok) return { state: 'invalid', detail: `${hook.package} 不是合法 JSON` };
      if (!isObj(r.data) || r.data.type !== 'module') return { state: 'unregistered', detail: `${hook.package} 的 type 不是 module` };
      return { state: 'ok', detail: `V2 插件 ${hook.file} 存在，${hook.package} type=module` };
    }
    return { state: 'ok', detail: `V2 插件 ${hook.file} 存在` };
  }
  return { state: 'none', detail: '' };
}

/** 宿主信任/启用提示（安装器不能代做；README 有完整步骤）。 */
export function hookTrustHint(hostOrId) {
  const host = hostOf(hostOrId);
  if (!host) return '';
  switch (host.id) {
    case 'zcode':
      return '在 ZCode 设置 → 钩子 信任本工作区 hooks（配置变了要重新信任）';
    case 'claude-code':
      return '在 Claude Code 中审阅并信任本工作区 hooks（/hooks 或设置）';
    case 'codex':
      return '在 Codex 启用 hooks 功能并信任本工作区 hooks（见 README）';
    case 'trae':
      return '在 Trae 中启用并信任本工作区 hooks（版本差异见 README）';
    case 'codebuddy':
      return '在 CodeBuddy 中审阅并信任本工作区 hooks';
    case 'qoder':
      return '在 Qoder 中审阅并信任本工作区 hooks';
    case 'minimax':
      return '在 MiniMax Code 项目 hook 设置中审阅并启用 trail-session-start';
    case 'pi':
      return '按 Pi 的扩展加载提示确认 .pi/extensions/trail/index.ts';
    case 'omp':
      return 'OMP 自动发现 .omp/extensions/trail/index.ts；按宿主提示确认扩展';
    case 'opencode':
      return 'OpenCode V2 自动加载 .opencode/plugins/trail/index.js（V1 不支持）';
    case 'dsh':
    case 'kimi':
      return '无项目级 hook；不写入宿主的用户级配置';
    default:
      return '';
  }
}
