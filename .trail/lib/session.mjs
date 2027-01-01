import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  fail,
  exists,
  readText,
  ensureDir,
  localIso,
  writeTextAtomic,
} from './util.mjs';

/**
 * 会话身份与任务归属（本地协作状态，不提交）。
 *
 * 契约：
 * - 优先级：TRAIL_SESSION_ID（显式，host=explicit）> DSH_SESSION_ID（dsh）> ZCODE_SESSION_ID（zcode）
 *   > CODEX_THREAD_ID（codex）> CLAUDE_CODE_SESSION_ID > CLAUDE_SESSION_ID（claude）。
 * - host 标签只用于显示与 owner.host；判断是否同一会话仍只比较 session 哈希。
 * - 其他新增宿主没有已确认的 CLI 会话变量，只用显式 TRAIL_SESSION_ID 自动归属。
 * - 去首尾空白后非空才算识别到；原始值不落盘、不打印，只保存 SHA-256 前 16 位十六进制。
 * - 归属文件：<工作区>/.trail/.runtime/owners/<task-id>.json，不进入 Git，也不参与合并。
 * - 无会话身份时保持旧规则：不写归属、不启用会话级检查；但已有 owner 文件的旧任务仍拒绝未识别会话写入。
 */

export const OWNER_VERSION = 1;
export const SESSION_ENV_KEYS = [
  'TRAIL_SESSION_ID',
  'DSH_SESSION_ID',
  'ZCODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_SESSION_ID',
];
export const SESSION_KEY_RE = /^[0-9a-f]{16}$/;

function envValue(env, name) {
  if (!env) return '';
  const v = env[name];
  return typeof v === 'string' ? v.trim() : '';
}

/** 原始会话 ID → 匿名键（SHA-256 前 16 位十六进制）。 */
export function sessionKey(raw) {
  return crypto.createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/** 解析当前会话身份；没有可用环境变量时返回 null。 */
export function resolveSession(env = process.env) {
  const explicit = envValue(env, 'TRAIL_SESSION_ID');
  if (explicit) return { key: sessionKey(explicit), host: 'explicit' };
  const dsh = envValue(env, 'DSH_SESSION_ID');
  if (dsh) return { key: sessionKey(dsh), host: 'dsh' };
  const zcode = envValue(env, 'ZCODE_SESSION_ID');
  if (zcode) return { key: sessionKey(zcode), host: 'zcode' };
  const codex = envValue(env, 'CODEX_THREAD_ID');
  if (codex) return { key: sessionKey(codex), host: 'codex' };
  // Claude Code 会话变量（CLAUDE_SESSION_ID 为兼容回落）；不再标成 zcode。
  const claudeCode = envValue(env, 'CLAUDE_CODE_SESSION_ID');
  if (claudeCode) return { key: sessionKey(claudeCode), host: 'claude' };
  const claude = envValue(env, 'CLAUDE_SESSION_ID');
  if (claude) return { key: sessionKey(claude), host: 'claude' };
  return null;
}

/** 会话标签：host:短哈希（8 位），用于输出与 owner 标签；不暴露原始 ID。 */
export function sessionLabel(session) {
  return session ? `${session.host}:${session.key.slice(0, 8)}` : '未识别会话';
}

export function ownersDir(root) {
  return path.join(root, '.trail', '.runtime', 'owners');
}

export function ownerFilePath(root, taskId) {
  const id = String(taskId ?? '');
  if (!id || id === '.' || id === '..' || /[\\/\0]/.test(id)) return null;
  return path.join(ownersDir(root), `${id}.json`);
}

export function ownerFileRel(taskId) {
  return `.trail/.runtime/owners/${taskId}.json`;
}

function isValidOwner(owner) {
  return Boolean(
    owner &&
      typeof owner === 'object' &&
      !Array.isArray(owner) &&
      owner.version === OWNER_VERSION &&
      typeof owner.session === 'string' &&
      SESSION_KEY_RE.test(owner.session) &&
      typeof owner.host === 'string' &&
      /^[a-z][a-z0-9-]{0,31}$/.test(owner.host) &&
      typeof owner.claimedAt === 'string' &&
      owner.claimedAt.trim().length > 0,
  );
}

/**
 * 读取任务归属文件。返回：
 * - { state: 'none', owner: null }
 * - { state: 'owned', owner: {version, session, host, claimedAt} }
 * - { state: 'invalid', owner: null, error }（损坏/字段非法；视为归属未知，不信任其中任何字段）
 * 只读，不修改文件。
 */
export function readOwner(root, taskId) {
  const file = ownerFilePath(root, taskId);
  if (!file) return { state: 'invalid', owner: null, error: '任务 id 非法，无法定位归属文件' };
  if (!exists(file)) return { state: 'none', owner: null, error: null };
  let parsed;
  try {
    parsed = JSON.parse(readText(file));
  } catch {
    return { state: 'invalid', owner: null, error: '归属文件不是合法 JSON' };
  }
  if (!isValidOwner(parsed)) {
    return { state: 'invalid', owner: null, error: '归属文件字段缺失或非法（需要 version=1、16 位 session、host、claimedAt）' };
  }
  return {
    state: 'owned',
    owner: { version: parsed.version, session: parsed.session, host: parsed.host, claimedAt: parsed.claimedAt },
    error: null,
  };
}

export function makeOwner(session, claimedAt = localIso()) {
  return {
    version: OWNER_VERSION,
    session: session.key,
    host: session.host,
    claimedAt,
  };
}

function ownerJson(owner) {
  return `${JSON.stringify({
    version: OWNER_VERSION,
    session: owner.session,
    host: owner.host,
    claimedAt: owner.claimedAt,
  })}\n`;
}

/** 覆盖写入归属（用于新任务登记或 claim --takeover）。 */
export function writeOwner(root, taskId, owner) {
  const file = ownerFilePath(root, taskId);
  if (!file) fail(`任务 id 非法，无法写归属：${taskId}`);
  writeTextAtomic(file, ownerJson(owner));
  return file;
}

/**
 * 独占创建归属文件（wx）：只在不存在时成功；已存在或并发创建冲突返回 false。
 * 写入失败（例如目录不可写）返回 false，由调用方重新读取再判定。
 */
export function createOwnerExclusive(root, taskId, owner) {
  const file = ownerFilePath(root, taskId);
  if (!file) return false;
  try {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, ownerJson(owner), { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function removeOwner(root, taskId) {
  const file = ownerFilePath(root, taskId);
  if (!file) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 归属的存储视图（不依赖当前会话）：未认领 / 归属未知 / 会话 host:xxxxxxxx。 */
export function ownerStoredLabel(info) {
  if (!info || info.state === 'none') return '未认领';
  if (info.state !== 'owned' || !info.owner) return '归属未知';
  return `会话 ${info.owner.host}:${info.owner.session.slice(0, 8)}`;
}

/**
 * 展示归属：本会话 / 其他会话 host:xxxxxxxx / 未认领 / 归属未知。
 * session 为空时所有已登记归属都显示为其他会话（未识别会话视角）。
 */
export function ownerLabel(info, session = null) {
  if (!info || info.state === 'none') return '未认领';
  if (info.state !== 'owned' || !info.owner) return '归属未知';
  if (session && info.owner.session === session.key) return '本会话';
  return `其他会话 ${info.owner.host}:${info.owner.session.slice(0, 8)}`;
}

/** 当前会话是否拥有该归属。 */
export function ownerBelongsTo(info, session) {
  return Boolean(session && info && info.state === 'owned' && info.owner && info.owner.session === session.key);
}

/**
 * 当前会话能否写该任务：
 * - 没有 owner 文件：可以（已识别会话写时自动认领；未识别会话按旧流程不写 owner）。
 * - 合法 owner 且 session 匹配：可以。
 * - 其他会话持有、未识别会话面对已登记归属、或文件损坏：不可以。
 */
export function ownerAllowsWrite(info, session) {
  if (!info || info.state === 'none') return true;
  if (info.state === 'owned') return Boolean(session && info.owner.session === session.key);
  return false;
}

function notWritableMessage(taskId, info, session) {
  if (info.state === 'invalid') {
    return (
      `任务 ${taskId} 的归属文件 ${ownerFileRel(taskId)} 损坏或字段非法（归属未知），默认拒绝写操作（读命令不受影响）。\n` +
      `  若你是执行该任务的 worker：不要改归属、不要设置或伪造会话变量；把结论交回持有任务的主会话，由它在归属文件修复后用 \`node .trail/trail.mjs claim ${taskId} --takeover\` 重新登记归属。\n` +
      `  若你确实换了主会话：修复该文件后运行 \`node .trail/trail.mjs claim ${taskId} --takeover\` 重新登记归属。`
    );
  }
  const holder = ownerLabel(info, session);
  if (!session) {
    return (
      `任务 ${taskId} 当前由${holder}持有；当前未识别会话，不能写它（未设置 TRAIL_SESSION_ID 或宿主会话变量）。\n` +
      `  若你是 worker：不要设置父会话或他人的 TRAIL_SESSION_ID 来绕过；把结论交回持有任务的主会话，由它写状态与证据。\n` +
      `  若你是真正换会话的主会话：先设置本会话的 TRAIL_SESSION_ID（或使用带宿主会话变量的环境），再运行 \`node .trail/trail.mjs claim ${taskId} --takeover\` 登记归属。`
    );
  }
  return (
    `任务 ${taskId} 当前由${holder}持有，不是当前会话（${sessionLabel(session)}）。\n` +
    `  若你是 worker：不要用 claim --takeover 抢归属，也不要改 TRAIL_SESSION_ID；把结论交回持有任务的主会话，由它执行 checkpoint / verify / approve / review --prepare / close。\n` +
    `  若你是真正换会话的主会话：运行 \`node .trail/trail.mjs claim ${taskId} --takeover\` 接管；或切回持有它的会话。任务记录与证据本次均未改动。`
  );
}

/**
 * 写命令入口的所有者检查与自动认领：
 * - 没有 owner 文件且当前会话已识别：用独占创建写 owner；并发冲突或写入失败则重新读取再判定。
 * - 没有 owner 文件且未识别会话：不写 owner，放行（旧流程）。
 * - 其他情况：不满足可写条件即抛出 TrailError（不修改任务记录）。
 * 注意：自动认领发生在写命令后续校验之前，即使随后校验失败归属也已登记。
 */
export function ensureTaskWritable(root, task, session = resolveSession()) {
  const id = task && task.id ? task.id : '';
  if (!id) fail('无法确认任务 id，拒绝写入。');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const info = readOwner(root, id);
    if (info.state === 'owned') {
      if (session && info.owner.session === session.key) {
        return { owner: info.owner, claimed: false, info };
      }
      fail(notWritableMessage(id, info, session));
    }
    if (info.state === 'invalid') fail(notWritableMessage(id, info, session));
    if (!session) return { owner: null, claimed: false, info };
    const owner = makeOwner(session);
    if (createOwnerExclusive(root, id, owner)) {
      return { owner, claimed: true, info: { state: 'owned', owner, error: null } };
    }
    // 并发创建冲突或写入失败：重新读取再判定。
  }
  const final = readOwner(root, id);
  if (final.state === 'owned' && session && final.owner.session === session.key) {
    return { owner: final.owner, claimed: false, info: final };
  }
  if (final.state !== 'none') fail(notWritableMessage(id, final, session));
  fail(
    `无法登记任务 ${id} 的会话归属（${ownerFileRel(id)} 写入失败）；请检查 .trail/.runtime/owners/ 目录权限后重试，或修复/删除该文件。`,
  );
}

/**
 * 显式认领（trail claim）：
 * - 未识别会话：失败并提示设置 TRAIL_SESSION_ID。
 * - 已由当前会话持有：幂等返回 already。
 * - 未认领：独占写入；并发冲突后重新判定（被其他会话抢先则按持有者处理）。
 * - 其他会话持有 / 归属未知：无 --takeover 拒绝；带 --takeover 覆盖。
 */
export function claimOwner(root, taskId, session, { takeover = false } = {}) {
  if (!session) {
    fail(
      '未识别会话：不能执行 claim。请设置 TRAIL_SESSION_ID（例：`$env:TRAIL_SESSION_ID="<会话标识>"`，类 Unix 用 `TRAIL_SESSION_ID=<会话标识>`）或使用带宿主会话变量的环境后重试。',
    );
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const info = readOwner(root, taskId);
    if (info.state === 'owned') {
      if (info.owner.session === session.key) {
        return { action: 'already', previous: info.owner, owner: info.owner, info };
      }
      if (!takeover) {
        fail(
          `任务 ${taskId} 由${ownerLabel(info, session)}持有，不能直接认领。\n` +
            `  要接管请运行 \`node .trail/trail.mjs claim ${taskId} --takeover\`；或切回持有它的会话。`,
        );
      }
      const owner = makeOwner(session);
      writeOwner(root, taskId, owner);
      return { action: 'taken', previous: info.owner, owner, info: { state: 'owned', owner, error: null } };
    }
    if (info.state === 'invalid') {
      if (!takeover) {
        fail(
          `任务 ${taskId} 的归属文件 ${ownerFileRel(taskId)} 损坏或字段非法（归属未知），不能直接认领。\n` +
            `  确认要覆盖请运行 \`node .trail/trail.mjs claim ${taskId} --takeover\`，或先修复该文件。`,
        );
      }
      const owner = makeOwner(session);
      writeOwner(root, taskId, owner);
      return { action: 'repaired', previous: null, owner, info: { state: 'owned', owner, error: null } };
    }
    const owner = makeOwner(session);
    if (createOwnerExclusive(root, taskId, owner)) {
      return { action: 'claimed', previous: null, owner, info: { state: 'owned', owner, error: null } };
    }
    // 并发冲突或写入失败：重新读取。
  }
  const info = readOwner(root, taskId);
  if (info.state === 'owned' && info.owner.session === session.key) {
    return { action: 'already', previous: info.owner, owner: info.owner, info };
  }
  if (info.state !== 'none') {
    if (info.state === 'owned' && !takeover) {
      fail(
        `任务 ${taskId} 由${ownerLabel(info, session)}持有，不能直接认领。\n` +
          `  要接管请运行 \`node .trail/trail.mjs claim ${taskId} --takeover\`；或切回持有它的会话。`,
      );
    }
    if (info.state === 'invalid' && !takeover) {
      fail(
        `任务 ${taskId} 的归属文件 ${ownerFileRel(taskId)} 损坏或字段非法（归属未知），不能直接认领。\n` +
          `  确认要覆盖请运行 \`node .trail/trail.mjs claim ${taskId} --takeover\`，或先修复该文件。`,
      );
    }
    if (takeover) {
      const owner = makeOwner(session);
      writeOwner(root, taskId, owner);
      return { action: info.state === 'invalid' ? 'repaired' : 'taken', previous: info.owner || null, owner, info: { state: 'owned', owner, error: null } };
    }
  }
  fail(`无法登记任务 ${taskId} 的会话归属（${ownerFileRel(taskId)} 写入失败）；请检查 .trail/.runtime/owners/ 目录权限后重试。`);
}
