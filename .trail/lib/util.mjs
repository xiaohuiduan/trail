import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PLACEHOLDER_MARK } from './constants.mjs';

export class TrailError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'TrailError';
    this.exitCode = exitCode;
  }
}

export function fail(message, exitCode = 1) {
  throw new TrailError(message, exitCode);
}

export function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

export function writeText(file, content) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, content, 'utf8');
}

/** 先写临时文件再 rename，避免半截文件；写/改名任一阶段失败都清理临时文件（点开头，便于识别为临时文件）。 */
export function writeTextAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
  let written = false;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    written = true;
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      if (written || exists(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export function backupFile(root, file, tag = 'trail') {
  if (!exists(file)) return null;
  const stamp = localDateTimeCompact().replace(/[: ]/g, '-');
  const rel = path.relative(root, file).split(path.sep).join('/') || path.basename(file);
  const safe = rel.replace(/[\\/]/g, '__');
  const dest = path.join(root, '.trail', '.backups', `${safe}.${tag}-${stamp}.bak`);
  ensureDir(path.dirname(dest));
  fs.copyFileSync(file, dest);
  return dest;
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 文本换行统一为 LF（CRLF 与单独的 CR 都归一）。 */
export function normalizeNewlinesLf(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/** 受管文本规范哈希：换行统一为 LF 后按 UTF-8 字节算 SHA-256。 */
export function sha256TextCanonical(text) {
  return crypto.createHash('sha256').update(normalizeNewlinesLf(text), 'utf8').digest('hex');
}

/** 读文件算受管文本规范哈希；日志等非文本完整性继续用 sha256File 的原始字节语义。 */
export function sha256FileCanonical(file) {
  return sha256TextCanonical(fs.readFileSync(file, 'utf8'));
}

/**
 * 文件内容是否匹配安装清单里的哈希。
 * 新清单保存规范哈希；旧清单可能保存原始 LF 或 CRLF 字节哈希。
 * 因此同时接受当前原始字节、LF 规范与 CRLF 三种写法，避免换行往返被误判为手改。
 */
export function matchesManagedHash(file, hash) {
  if (typeof hash !== 'string' || !hash) return false;
  const raw = fs.readFileSync(file);
  const rawHash = crypto.createHash('sha256').update(raw).digest('hex');
  if (rawHash === hash) return true;
  const text = raw.toString('utf8');
  const lf = normalizeNewlinesLf(text);
  if (crypto.createHash('sha256').update(lf, 'utf8').digest('hex') === hash) return true;
  const crlf = lf.replace(/\n/g, '\r\n');
  return crypto.createHash('sha256').update(crlf, 'utf8').digest('hex') === hash;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localMonth(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

export function localTime(d = new Date()) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function localDateTime(d = new Date()) {
  return `${localDate(d)} ${localTime(d)}`;
}

export function localDateTimeCompact(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 带本地时区偏移的 ISO 时间，例：2026-12-23T23:50:00+08:00 */
export function localIso(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

export function colorEnabled() {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

export function paint(color, text) {
  if (!colorEnabled()) return text;
  return `${C[color] || ''}${text}${C.reset}`;
}

export function ok(text) {
  return paint('green', `✓ ${text}`);
}

export function warn(text) {
  return paint('yellow', `! ${text}`);
}

export function bad(text) {
  return paint('red', `✗ ${text}`);
}

export function info(text) {
  return paint('cyan', `· ${text}`);
}

export function rel(root, p) {
  return path.relative(root, p).split(path.sep).join('/') || '.';
}

export function isPlaceholder(content) {
  return String(content ?? '').includes(PLACEHOLDER_MARK) || String(content ?? '').includes('<!-- trail:placeholder -->');
}

export function stripPlaceholderLines(content) {
  return String(content ?? '')
    .split(/\r?\n/)
    .filter((l) => !l.includes(PLACEHOLDER_MARK) && !l.includes('<!-- trail:placeholder -->'))
    .join('\n');
}

/** 截断到 max 个字符，保留完整开头。 */
export function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * 解析 CLI 参数。spec: { name: { type: 'string'|'boolean'|'multi' } }
 * 支持 --flag value、--flag=value、--、-h。
 */
export function parseArgs(argv, spec = {}) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-h') {
      flags.help = true;
      continue;
    }
    if (a.startsWith('--')) {
      let body = a.slice(2);
      let val;
      let hasVal = false;
      const eq = body.indexOf('=');
      if (eq >= 0) {
        val = body.slice(eq + 1);
        body = body.slice(0, eq);
        hasVal = true;
      }
      const def = spec[body];
      if (!def) fail(`未知参数 --${body}（用 --help 看可用参数）`);
      if (def.type === 'boolean') {
        flags[body] = hasVal ? !['false', '0', 'no'].includes(String(val).toLowerCase()) : true;
      } else {
        if (!hasVal) {
          i += 1;
          if (i >= argv.length) fail(`参数 --${body} 需要一个值`);
          val = argv[i];
        }
        if (def.type === 'multi') {
          if (!flags[body]) flags[body] = [];
          flags[body].push(val);
        } else {
          flags[body] = val;
        }
      }
    } else if (a.startsWith('-') && a.length > 1) {
      fail(`未知参数 ${a}（用 --help 看可用参数）`);
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

/** 极简 frontmatter 读写：仅支持本框架用到的标量 + 数组（JSON 编码）。 */
export function parseFrontmatter(content) {
  const text = String(content ?? '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: text };
  const data = {};
  for (const rawLine of m[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (val === '') {
      data[key] = '';
      continue;
    }
    if (val === 'null' || val === '~') {
      data[key] = null;
      continue;
    }
    if (val === 'true') {
      data[key] = true;
      continue;
    }
    if (val === 'false') {
      data[key] = false;
      continue;
    }
    if (/^-?\d+(\.\d+)?$/.test(val)) {
      data[key] = Number(val);
      continue;
    }
    if (val.startsWith('"') || val.startsWith('[') || val.startsWith('{')) {
      try {
        data[key] = JSON.parse(val);
        continue;
      } catch {
        /* fall through as raw string */
      }
    }
    if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      data[key] = val.slice(1, -1).replace(/''/g, "'");
      continue;
    }
    data[key] = val;
  }
  return { data, body: text.slice(m[0].length) };
}

function encodeScalar(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (Array.isArray(val) || (typeof val === 'object' && val !== null)) return JSON.stringify(val);
  const s = String(val);
  if (s === '') return '""';
  // 统一用 JSON 双引号：中文、冒号、井号、引号都安全。
  return JSON.stringify(s);
}

export function renderFrontmatter(data, body = '') {
  const lines = ['---'];
  for (const [k, v] of Object.entries(data)) {
    lines.push(`${k}: ${encodeScalar(v)}`);
  }
  lines.push('---');
  const head = `${lines.join('\n')}\n`;
  if (!body) return `${head}`;
  return `${head}\n${body.replace(/^\n+/, '')}`;
}

export function replaceFrontmatter(content, patch) {
  const { data, body } = parseFrontmatter(content);
  const merged = { ...data, ...patch };
  return renderFrontmatter(merged, body);
}

/** 删除模板里的 HTML 注释行，用于把模板内容作为干净正文。 */
export function stripHtmlComments(text) {
  return String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
}

/** 递归列出文件（不跟随符号链接），返回绝对路径。 */
export function listFiles(dir, { filter = null, skipDirs = [] } = {}) {
  const out = [];
  if (!exists(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (skipDirs.includes(ent.name)) continue;
        stack.push(p);
      } else if (ent.isFile()) {
        if (!filter || filter(p)) out.push(p);
      }
    }
  }
  return out.sort();
}

export function copyDirRecursive(src, dest, { filter = null } = {}) {
  ensureDir(dest);
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(s, d, { filter });
    } else if (ent.isFile()) {
      if (!filter || filter(s)) {
        ensureDir(path.dirname(d));
        fs.copyFileSync(s, d);
      }
    }
  }
}
