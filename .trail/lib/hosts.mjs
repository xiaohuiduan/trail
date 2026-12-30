/**
 * 宿主注册表：Trail 支持的全部宿主只在这里定义。
 *
 * 字段：
 * - id / name / aliases：规范 id、显示名、命令行别名（小写）
 * - skillDirs：宿主自己的技能目录（POSIX 相对路径）；共享层 .agents/skills 始终安装
 * - instructionKind：'agents' 读根 AGENTS.md；'claude-rule' 另需 .claude/rules/trail.md 引用
 * - sessionEnv：可按优先级识别的会话环境变量（空数组 = 只用显式 TRAIL_SESSION_ID）
 * - profile：'shared' | 'host-dir' | 'zcode'
 * - hook：kind=none|json|zcode|extension|plugin 的描述（事件、timeout、配置/插件文件）
 *
 * 所有路径必须是安全的仓库根相对 POSIX 路径；validateHostRegistry 自检重复 id/别名与非法路径。
 */
import { fail } from './util.mjs';

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ENV_RE = /^[A-Z][A-Z0-9_]*$/;
const SEG_RE = /^[A-Za-z0-9._-]+$/;

/** 安全的仓库根相对 POSIX 路径（非绝对、无 ..、无反斜杠/盘符/空段）。 */
export function isSafeRelativePosixPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes(':') || value.includes('\0')) return false;
  const parts = value.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || !SEG_RE.test(seg)) return false;
  }
  return true;
}

const JSON_SESSION_START = { name: 'SessionStart', matcher: 'startup|resume|clear|compact', timeout: 15 };
const JSON_PROMPT = { name: 'UserPromptSubmit', timeout: 10 };

function jsonHook(config, { events = [JSON_SESSION_START, JSON_PROMPT], version, handlerName, ...rest } = {}) {
  return {
    kind: 'json',
    config,
    events: events.map((e) => ({ ...e })),
    ...(version ? { version } : {}),
    ...(handlerName ? { handlerName } : {}),
    ...rest,
  };
}

export const HOSTS = Object.freeze([
  Object.freeze({
    id: 'dsh',
    name: 'DSH',
    aliases: Object.freeze(['deepseek-harness']),
    skillDirs: Object.freeze([]),
    instructionKind: 'agents',
    sessionEnv: Object.freeze(['DSH_SESSION_ID']),
    profile: 'shared',
    hook: Object.freeze({ kind: 'none', events: Object.freeze([]) }),
  }),
  Object.freeze({
    id: 'zcode',
    name: 'ZCode',
    aliases: Object.freeze(['z-code']),
    skillDirs: Object.freeze([]),
    instructionKind: 'agents',
    sessionEnv: Object.freeze(['ZCODE_SESSION_ID']),
    profile: 'zcode',
    hook: Object.freeze({
      kind: 'zcode',
      config: '.zcode/config.json',
      events: Object.freeze([{ ...JSON_SESSION_START }, { ...JSON_PROMPT }]),
    }),
  }),
  Object.freeze({
    id: 'claude-code',
    name: 'Claude Code',
    aliases: Object.freeze(['claude', 'claude_code', 'claudecode']),
    skillDirs: Object.freeze(['.claude/skills']),
    instructionKind: 'claude-rule',
    sessionEnv: Object.freeze(['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']),
    profile: 'host-dir',
    hook: Object.freeze(jsonHook('.claude/settings.json')),
  }),
  Object.freeze({
    id: 'codex',
    name: 'Codex',
    aliases: Object.freeze(['codex-cli']),
    skillDirs: Object.freeze([]),
    instructionKind: 'agents',
    sessionEnv: Object.freeze(['CODEX_THREAD_ID']),
    profile: 'shared',
    hook: Object.freeze(jsonHook('.codex/hooks.json')),
  }),
  Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    aliases: Object.freeze(['open-code']),
    skillDirs: Object.freeze(['.opencode/skills']),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'host-dir',
    hook: Object.freeze({
      kind: 'plugin',
      file: '.opencode/plugins/trail/index.js',
      package: '.opencode/package.json',
      template: 'opencode',
      events: Object.freeze(['context']),
    }),
  }),
  Object.freeze({
    id: 'trae',
    name: 'Trae',
    aliases: Object.freeze(['trae-ide']),
    skillDirs: Object.freeze(['.trae/skills']),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'host-dir',
    hook: Object.freeze(
      jsonHook('.trae/hooks.json', {
        version: 1,
        events: [{ name: 'SessionStart', timeout: 15 }, JSON_PROMPT],
      }),
    ),
  }),
  Object.freeze({
    id: 'codebuddy',
    name: 'CodeBuddy',
    aliases: Object.freeze(['code-buddy']),
    skillDirs: Object.freeze(['.codebuddy/skills']),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'host-dir',
    hook: Object.freeze(jsonHook('.codebuddy/settings.json')),
  }),
  Object.freeze({
    id: 'qoder',
    name: 'Qoder',
    aliases: Object.freeze([]),
    skillDirs: Object.freeze(['.qoder/skills']),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'host-dir',
    hook: Object.freeze(
      jsonHook('.qoder/settings.json', {
        events: [{ name: 'SessionStart', matcher: 'startup|clear|compact', timeout: 15 }, JSON_PROMPT],
      }),
    ),
  }),
  Object.freeze({
    id: 'minimax',
    name: 'MiniMax Code',
    aliases: Object.freeze(['mcode', 'minimax-code', 'minimaxcode']),
    skillDirs: Object.freeze(['.minimax/skills']),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'host-dir',
    hook: Object.freeze(
      jsonHook('.minimax/hooks.json', {
        events: [{ name: 'SessionStart', timeout: 10 }],
        handlerName: 'trail-session-start',
      }),
    ),
  }),
  Object.freeze({
    id: 'pi',
    name: 'Pi',
    aliases: Object.freeze(['pi-cli']),
    skillDirs: Object.freeze([]),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'shared',
    hook: Object.freeze({
      kind: 'extension',
      file: '.pi/extensions/trail/index.ts',
      settings: '.pi/settings.json',
      register: './extensions/trail/index.ts',
      template: 'pi',
      events: Object.freeze(['before_agent_start']),
      resets: Object.freeze(['session_start', 'session_compact', 'session_tree', 'session_switch', 'session_branch', 'session_clear']),
    }),
  }),
  Object.freeze({
    id: 'omp',
    name: 'Oh My Pi（OMP）',
    aliases: Object.freeze(['oh-my-pi', 'ohmy-pi']),
    skillDirs: Object.freeze(['.omp/skills']),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'host-dir',
    hook: Object.freeze({
      kind: 'extension',
      file: '.omp/extensions/trail/index.ts',
      template: 'omp',
      events: Object.freeze(['before_agent_start']),
      resets: Object.freeze(['session_start', 'session_compact', 'session_tree', 'session_switch', 'session_branch', 'session_clear']),
    }),
  }),
  Object.freeze({
    id: 'kimi',
    name: 'Kimi Code',
    aliases: Object.freeze(['kimi-code', 'kimicode']),
    skillDirs: Object.freeze([]),
    instructionKind: 'agents',
    sessionEnv: Object.freeze([]),
    profile: 'shared',
    hook: Object.freeze({ kind: 'none', events: Object.freeze([]) }),
  }),
]);

const BY_ID = new Map(HOSTS.map((h) => [h.id, h]));
const BY_ALIAS = new Map();
for (const h of HOSTS) {
  for (const a of h.aliases) if (!BY_ALIAS.has(a)) BY_ALIAS.set(a, h);
}

/** 按 id 或别名取宿主（大小写不敏感）；未知返回 null。 */
export function getHost(idOrAlias) {
  const key = String(idOrAlias ?? '').trim().toLowerCase();
  if (!key) return null;
  return BY_ID.get(key) || BY_ALIAS.get(key) || null;
}

/** 规范 id 列表（注册表顺序）。 */
export function listHostIds() {
  return HOSTS.map((h) => h.id);
}

/** 已知宿主 id + 别名（给报错/文档用）。 */
export function listHostIdsAndAliases() {
  const out = [];
  for (const h of HOSTS) out.push(h.id, ...h.aliases);
  return out;
}

/**
 * 把 --host / 位置参数里的宿主写法归一为规范 id 数组（去重、保序）。
 * 支持数组、逗号分隔、中英文逗号；未知 id 抛出 TrailError 并列出可用 id。
 */
export function normalizeHostList(input) {
  const raw = Array.isArray(input) ? input : input === undefined || input === null ? [] : [input];
  const out = [];
  for (const item of raw) {
    if (item === undefined || item === null) continue;
    for (const piece of String(item).split(/[,，]/)) {
      const token = piece.trim();
      if (!token) continue;
      const host = getHost(token);
      if (!host) {
        fail(`未知宿主：${token}。可用宿主 id：${listHostIds().join('、')}（也可用别名，例如 claude → claude-code、mcode → minimax）。`);
      }
      if (!out.includes(host.id)) out.push(host.id);
    }
  }
  return out;
}

/**
 * 计算本次安装的宿主集合（追加式）。
 * - manifestHosts 为 null：尚无 manifest（首次安装），基础集合为空，不回落默认宿主
 * - manifestHosts 为 undefined：旧 manifest 没有 hosts 字段，按 [dsh, zcode] 兼容
 * - 否则为已记录的宿主数组
 * 首次安装只装显式指定的宿主（未显式指定由调用方报错）；已安装时显式宿主只追加不删除；
 * 未显式指定时保持已装集合（旧清单无 hosts 字段时保持 dsh + zcode 兼容）。
 */
export function resolveInstalledHosts(manifestHosts, explicitHosts = []) {
  const explicit = normalizeHostList(explicitHosts || []);
  let base;
  if (manifestHosts === null) base = [];
  else if (manifestHosts === undefined) base = ['dsh', 'zcode'];
  else if (Array.isArray(manifestHosts)) base = normalizeHostList(manifestHosts);
  else fail('安装清单的 hosts 字段不是数组；请修复 .trail/.install-manifest.json 或删除后重装。');
  if (explicit.length === 0) return base;
  const out = [...base];
  for (const id of explicit) if (!out.includes(id)) out.push(id);
  return out;
}

/** 注册表自检：重复 id/别名、非法路径、缺字段等。返回 { ok, errors }。 */
export function validateHostRegistry(hosts = HOSTS) {
  const errors = [];
  if (!Array.isArray(hosts) || hosts.length === 0) return { ok: false, errors: ['宿主注册表必须是非空数组'] };
  const ids = new Set();
  const names = new Set();
  const checkPath = (where, value) => {
    if (!isSafeRelativePosixPath(value)) errors.push(`${where} 不是安全的仓库根相对 POSIX 路径：${JSON.stringify(value)}`);
  };
  for (const [i, h] of hosts.entries()) {
    const label = h && typeof h === 'object' ? h.id || `#${i}` : `#${i}`;
    if (!h || typeof h !== 'object' || Array.isArray(h)) {
      errors.push(`${label} 不是宿主对象`);
      continue;
    }
    if (typeof h.id !== 'string' || !ID_RE.test(h.id)) errors.push(`${label} id 非法（需小写字母/数字/连字符）`);
    else if (ids.has(h.id)) errors.push(`重复宿主 id：${h.id}`);
    else ids.add(h.id);
    if (typeof h.name !== 'string' || !h.name.trim()) errors.push(`${label} 缺显示名 name`);
    if (!Array.isArray(h.aliases)) errors.push(`${label} aliases 必须是数组`);
    else {
      const local = new Set();
      for (const a of h.aliases) {
        if (typeof a !== 'string' || !a.trim() || a !== a.trim().toLowerCase()) errors.push(`${label} 别名非法：${JSON.stringify(a)}`);
        else if (local.has(a)) errors.push(`${label} 别名重复：${a}`);
        local.add(a);
      }
    }
    if (!Array.isArray(h.skillDirs)) errors.push(`${label} skillDirs 必须是数组`);
    else {
      const seen = new Set();
      for (const d of h.skillDirs) {
        checkPath(`${label}.skillDirs`, d);
        if (seen.has(d)) errors.push(`${label} skillDirs 重复：${d}`);
        seen.add(d);
      }
    }
    if (!['agents', 'claude-rule'].includes(h.instructionKind)) errors.push(`${label} instructionKind 非法：${h.instructionKind}`);
    if (!Array.isArray(h.sessionEnv) || h.sessionEnv.some((v) => typeof v !== 'string' || !ENV_RE.test(v))) {
      errors.push(`${label} sessionEnv 必须是环境变量名数组`);
    }
    if (!['shared', 'host-dir', 'zcode'].includes(h.profile)) errors.push(`${label} profile 非法：${h.profile}`);
    if (!h.hook || typeof h.hook !== 'object' || !['none', 'json', 'zcode', 'extension', 'plugin'].includes(h.hook.kind)) {
      errors.push(`${label} hook.kind 非法`);
    } else {
      for (const key of ['config', 'file', 'settings', 'package']) {
        if (h.hook[key] !== undefined) checkPath(`${label}.hook.${key}`, h.hook[key]);
      }
      if (h.hook.kind === 'json' || h.hook.kind === 'zcode') {
        if (!h.hook.config) errors.push(`${label} 缺少 hook.config`);
        if (!Array.isArray(h.hook.events) || h.hook.events.length === 0) errors.push(`${label} 缺少 hook.events`);
      }
      if (['extension', 'plugin'].includes(h.hook.kind) && !h.hook.file) errors.push(`${label} 缺少 hook.file`);
      if (h.hook.kind === 'extension' && !h.hook.template) errors.push(`${label} 缺少 hook.template`);
    }
  }
  const aliasOwner = new Map();
  for (const h of hosts) {
    if (!h || !Array.isArray(h.aliases)) continue;
    for (const a of h.aliases) {
      if (typeof a !== 'string') continue;
      if (ids.has(a) && a !== h.id) errors.push(`别名与宿主 id 冲突：${a}`);
      if (aliasOwner.has(a) && aliasOwner.get(a) !== h.id) errors.push(`别名重复：${a}（${aliasOwner.get(a)} 与 ${h.id}）`);
      aliasOwner.set(a, h.id);
    }
  }
  return { ok: errors.length === 0, errors };
}
