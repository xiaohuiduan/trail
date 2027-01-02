import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fail, exists, listFiles } from './util.mjs';

// 单次 CLI 命令内的只读缓存：只在 withGitReadCache 作用域内生效，作用域退出即丢弃，
// 不落盘、不跨进程、不跨命令复用。作用域必须只包住只读计算（门禁评估、状态展示等）；
// 写命令只在其校验阶段开启，检查运行、提交、worktree 增删等会改变工作区状态的步骤不在作用域内。
let readCache = null;

export function withGitReadCache(fn) {
  if (readCache) return fn();
  readCache = new Map();
  try {
    const result = fn();
    // 同步调用结束立即释放缓存；若返回 Promise，缓存不跨 await 保留（await 期间工作区可能被写）。
    if (result && typeof result.then === 'function') {
      releaseOwnedReadCache();
    }
    return result;
  } finally {
    releaseOwnedReadCache();
  }
}

/** 结束本函数拥有的顶层作用域：丢弃整个容器（不是仅 clear），避免后续顶层作用域被误判为嵌套。 */
function releaseOwnedReadCache() {
  readCache = null;
}

/** 写操作后显式失效：同一命令里发生写入/增删 Git 状态后，后续查询必须重新读取。 */
export function invalidateGitReadCache() {
  if (readCache) readCache.clear();
}

/**
 * 异步命令的显式作用域（如 trail merge）：命令开始建立缓存，finally 结束释放；
 * 期间每次写 Git 状态或运行外部检查前后都必须调用 invalidateGitReadCache()。
 * 与 withGitReadCache 共用同一缓存；已有缓存时不重复建立（返回 false 表示调用方不拥有）。
 */
export function beginGitReadCache() {
  if (readCache) return false;
  readCache = new Map();
  return true;
}

export function endGitReadCache() {
  readCache = null;
}

/** 作用域内缓存一条只读 git 查询（按 root + 完整参数数组为键）；作用域外直接执行。 */
export function cachedGitRead(root, args, opts = {}) {
  return cachedRead(`g:${rootKey(root)}\u0000${args.join('\u0000')}`, () => git(root, args, opts));
}

function rootKey(root) {
  return path.resolve(root);
}

function cachedRead(key, compute) {
  if (!readCache) return compute();
  if (readCache.has(key)) return readCache.get(key);
  const value = compute();
  readCache.set(key, value);
  return value;
}

/** 运行 git，失败时抛 TrailError（allowFailure 时返回结果）。 */
export function git(root, args, { allowFailure = false, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const res = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer,
    windowsHide: true,
  });
  if (res.error) {
    if (allowFailure) return { status: -1, stdout: '', stderr: String(res.error.message || res.error) };
    fail(`无法运行 git：${res.error.message || res.error}`);
  }
  if (!allowFailure && res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    fail(`git ${args.join(' ')} 失败${detail ? `：\n${detail}` : ''}`);
  }
  return res;
}

export function isGitRepo(root) {
  return repoInfo(root).inside;
}

// ---- 只读 Git 发现快路径 ----
// 常规仓库根（`.git` 是含完整元数据的普通目录，或 `.git` 文件指向有效的 linked
// worktree/submodule gitdir）无需 spawn `git rev-parse`：文件系统状态已足以判定
// 工作树与仓库根。任何可能改变 Git 判断的情形（相关 GIT_* 环境变量、非真实/非规范
// 路径、损坏或非标准 `.git`、config 覆盖 bare/worktree、include、linked worktree
// 元数据目录）一律回退到原 rev-parse 逻辑，保持与原实现一致。

const GIT_DISCOVERY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_NO_REPLACE_OBJECTS',
];

function gitDiscoveryEnvIsDefault() {
  for (const name of GIT_DISCOVERY_ENV) {
    if (process.env[name] !== undefined) return false;
  }
  return true;
}

/** 用户级/系统级 git 配置候选路径（只读文本检查；不 spawn git）。 */
function globalGitConfigPaths() {
  const out = [];
  const add = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    if (!out.includes(abs)) out.push(abs);
  };
  if (process.env.XDG_CONFIG_HOME) add(path.join(process.env.XDG_CONFIG_HOME, 'git', 'config'));
  const homes = [];
  const addHome = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    if (!homes.includes(abs)) homes.push(abs);
  };
  addHome(process.env.HOME);
  addHome(process.env.USERPROFILE);
  try {
    addHome(os.homedir());
  } catch {
    /* 家目录不可用：只检查已收集的候选 */
  }
  for (const home of homes) {
    add(path.join(home, '.gitconfig'));
    add(path.join(home, '.config', 'git', 'config'));
  }
  if (process.platform === 'win32') {
    if (process.env.ProgramData) add(path.join(process.env.ProgramData, 'Git', 'config'));
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) add(path.join(base, 'Git', 'etc', 'gitconfig'));
    }
  } else {
    add('/etc/gitconfig');
  }
  return out;
}

/**
 * 快路径是否可用：GIT_* 环境变量保持默认，且用户级/系统级 git 配置能确定不含
 * core.worktree / bare / include / 扩展等会改变发现结果或让 git 报错的写法。
 * 用户配置带 core.worktree（甚至未转义反斜杠导致 git 报 bad config）时回退原 git 逻辑，
 * 与旧实现一致；正常全局配置（user/safe/windows 等）不增加 git 子进程。
 */
function fastDiscoveryAllowed() {
  if (!gitDiscoveryEnvIsDefault()) return false;
  for (const file of globalGitConfigPaths()) {
    if (!entryExists(file)) continue;
    if (!gitConfigIsPlain(file)) return false;
  }
  return true;
}

/**
 * root 必须已经是真实路径（拒绝 symlink/junction/8.3 短名/大小写或盘符大小写不一致等），
 * 与 Git `--show-toplevel` 经 path.resolve 后的输出逐字符一致；否则返回 null 回退 Git。
 */
function canonicalWorktreePath(abs) {
  try {
    const real = fs.realpathSync.native(abs);
    return real === abs ? real : null;
  } catch {
    return null;
  }
}

/** 返回 root/.git 的条目类型；符号链接或非目录/普通文件视为非标准（调用方回退）。 */
function probeDotGit(root) {
  const dotgit = path.join(root, '.git');
  let st;
  try {
    st = fs.lstatSync(dotgit);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return null;
  if (st.isDirectory()) return { kind: 'dir', path: dotgit };
  if (st.isFile()) {
    try {
      return { kind: 'file', path: dotgit, raw: fs.readFileSync(dotgit, 'utf8') };
    } catch {
      return null;
    }
  }
  return null;
}

function entryIsFileOrDir(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() || st.isDirectory();
  } catch {
    return false;
  }
}

/** 条目本身存在（含损坏符号链接）；用于检测会改变 Git 语义的特殊标记文件。 */
function entryExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** HEAD 文件是普通文件且内容符合 Git 接受的形式（ref 或 40/64 位十六进制）。 */
function headFileLooksValid(headPath) {
  try {
    if (!fs.lstatSync(headPath).isFile()) return false;
    return headContentLooksValid(fs.readFileSync(headPath, 'utf8'));
  } catch {
    return false;
  }
}

function headContentLooksValid(raw) {
  let s = raw;
  if (s.endsWith('\r\n')) s = s.slice(0, -2);
  else if (s.endsWith('\n')) s = s.slice(0, -1);
  s = s.replace(/[ \t]+$/, '');
  if (/[\x00-\x1f\x7f\r\n]/.test(s)) return false;
  // 实测 Git：HEAD 只接受 `ref: refs/...` 或 40/64 位十六进制；`ref: garbage`、
  // `ref: HEAD`、`ref: <sha>`、前导空白、多行均为 not a git repository。
  if (/^ref:[ \t]*refs\/\S/.test(s)) return true;
  return /^[0-9a-fA-F]{40}$/.test(s) || /^[0-9a-fA-F]{64}$/.test(s);
}

/**
 * 保守解析 git config：仅当能确定没有 bare=true / core.worktree / include /
 * extensions.worktreeConfig 时返回 true；文件不存在视为默认配置；任何不确定或
 * 读取失败都返回 false（回退 git）。
 */
function gitConfigIsPlain(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // 真正不存在按默认配置；损坏的符号链接等 lstat 存在的条目回退 git（Git 会报错）。
      try {
        fs.lstatSync(configPath);
        return false;
      } catch {
        return true;
      }
    }
    return false;
  }
  let section = '';
  let version = '0';
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = lineRaw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const m = /^\[([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\]$/.exec(line);
      if (!m) return false;
      section = m[1].toLowerCase();
      if (section === 'include' || section === 'includeif') return false;
      // 实测 Git：v0 的未知扩展被忽略，但 v0+objectformat 或 v1 的未知扩展会报错；
      // 保守起见任何 [extensions] 段都回退 Git（worktreeConfig/objectformat 等）。
      if (section === 'extensions') return false;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) return false;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim().toLowerCase();
    if (section === 'core' && key === 'repositoryformatversion') {
      if (value !== '0' && value !== '1') return false;
      version = value;
    }
    if (section === 'core') {
      if (key === 'bare') {
        if (['true', 'yes', 'on', '1'].includes(value)) return false;
        if (!['false', 'no', 'off', '0', ''].includes(value)) return false;
      } else if (key === 'worktree') {
        return false;
      }
    }
  }
  if (version !== '0' && version !== '1') return false;
  return true;
}

/** root/.git 是普通目录（非 linked worktree 元数据目录）且元数据足以判定为工作树根。 */
function gitDirLooksUsableForWorktree(gitDir) {
  if (entryExists(path.join(gitDir, 'commondir')) || entryExists(path.join(gitDir, 'gitdir'))) return false;
  if (!headFileLooksValid(path.join(gitDir, 'HEAD'))) return false;
  if (!entryIsFileOrDir(path.join(gitDir, 'objects'))) return false;
  if (!entryIsFileOrDir(path.join(gitDir, 'refs'))) return false;
  if (!gitConfigIsPlain(path.join(gitDir, 'config'))) return false;
  if (entryExists(path.join(gitDir, 'config.worktree'))) return false;
  return true;
}

/** 解析 `.git` 文件内容；只接受 Git 的单行 `gitdir: <path>` 形式，异常返回 null。 */
function parseGitFile(raw) {
  let s = raw;
  if (s.endsWith('\r\n')) s = s.slice(0, -2);
  else if (s.endsWith('\n')) s = s.slice(0, -1);
  if (/[\r\n]/.test(s)) return null;
  const m = /^gitdir: (.+)$/.exec(s);
  if (!m) return null;
  const target = m[1];
  if (!target || target.startsWith(' ') || target !== target.replace(/\s+$/, '')) return null;
  return target;
}

/** `.git` 文件指向的 gitdir 是否具备有效元数据（linked worktree 的 commondir 或 submodule 的 objects/refs）。 */
function gitFileTargetIsUsable(root, rawTarget) {
  const target = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(root, rawTarget);
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    return false;
  }
  if (!st.isDirectory()) return false;
  if (!headFileLooksValid(path.join(target, 'HEAD'))) return false;
  const commondirFile = path.join(target, 'commondir');
  if (entryExists(commondirFile)) {
    // linked worktree：commondir 指向主工作树的 gitdir；该目录含对象库与 refs。
    let common;
    try {
      common = fs.readFileSync(commondirFile, 'utf8').trim();
    } catch {
      return false;
    }
    if (!common) return false;
    const commonDir = path.isAbsolute(common) ? common : path.resolve(target, common);
    if (!entryIsFileOrDir(path.join(commonDir, 'objects'))) return false;
    if (!entryIsFileOrDir(path.join(commonDir, 'refs'))) return false;
    if (!gitConfigIsPlain(path.join(commonDir, 'config'))) return false;
    if (entryExists(path.join(commonDir, 'config.worktree'))) return false;
    if (entryExists(path.join(target, 'config')) || entryExists(path.join(target, 'config.worktree'))) return false;
    return true;
  }
  // submodule / 普通独立 gitdir：自身应有 objects 与 refs。
  if (!entryIsFileOrDir(path.join(target, 'objects'))) return false;
  if (!entryIsFileOrDir(path.join(target, 'refs'))) return false;
  if (!gitConfigIsPlain(path.join(target, 'config'))) return false;
  if (entryExists(path.join(target, 'config.worktree'))) return false;
  return true;
}

/** 常规仓库根快路径结果；返回 null 表示需要回退到 git rev-parse。 */
function fastRepoInfo(root) {
  if (!fastDiscoveryAllowed()) return null;
  const abs = path.resolve(root);
  const canonical = canonicalWorktreePath(abs);
  if (!canonical) return null;
  const entry = probeDotGit(abs);
  if (!entry) return null;
  if (entry.kind === 'dir') {
    return gitDirLooksUsableForWorktree(entry.path) ? { inside: true, top: canonical } : null;
  }
  const target = parseGitFile(entry.raw);
  if (!target) return null;
  return gitFileTargetIsUsable(abs, target) ? { inside: true, top: canonical } : null;
}

/**
 * 主工作树快路径：root/.git 是普通目录（含 HEAD 文件）即为当前工作树的主根，
 * 无需 spawn `git rev-parse --git-dir --git-common-dir`。返回 { hit, value }；
 * hit=false 表示需回退；linked worktree 的 `.git` 文件始终回退。
 */
function fastMainWorktreeRoot(root) {
  if (!fastDiscoveryAllowed()) return { hit: false };
  const abs = path.resolve(root);
  if (!canonicalWorktreePath(abs)) return { hit: false };
  const entry = probeDotGit(abs);
  if (!entry || entry.kind !== 'dir') return { hit: false };
  // 只对元数据完整、Git 确实视为独立仓库根的 .git 目录走快路径；损坏/嵌套的
  // .git（如仅含 HEAD 的目录）必须回退 Git，因为 Git 会向上找到外层 worktree。
  if (!gitDirLooksUsableForWorktree(entry.path)) return { hit: false };
  return { hit: true, value: null };
}

/**
 * 一次探测工作区是否在 Git 工作树内及所在仓库根；同一次命令的只读作用域内缓存。
 * 等价于原来的 isGitRepo（rev-parse --is-inside-work-tree）+ show-toplevel 两次查询。
 * 供安装器等需要复用同一探测结果的调用方使用（返回 { inside, top }）。
 */
export function repoInfo(root) {
  return cachedRead(`repo:${rootKey(root)}`, () => {
    const fast = fastRepoInfo(root);
    if (fast) return fast;
    const res = git(root, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], { allowFailure: true });
    const out = String(res.stdout || '');
    const lines = out.split(/\r?\n/);
    const first = lines[0] === undefined ? '' : lines[0].trim();
    let inside = false;
    if (res.status === 0) {
      inside = first === 'true';
    } else if (first === 'true') {
      // 罕见：在工作树内但 show-toplevel 失败。旧实现只按 --is-inside-work-tree 判真。
      inside = true;
    } else if (first !== 'false') {
      const one = git(root, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
      inside = one.status === 0 && String(one.stdout).trim() === 'true';
    }
    let top = null;
    if (res.status === 0 && lines.length >= 2) {
      const raw = lines.slice(1).join('\n').trim();
      if (raw) top = path.resolve(raw);
    }
    return { inside, top };
  });
}

function sameRealPath(a, b) {
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}

/**
 * 当前 root 是链接 worktree（无论是否由 Trail 创建）时返回主工作树根目录；主工作树本身返回 null。
 * 只读 Git 元数据，不修改任何 worktree。
 */
export function mainWorktreeRoot(root) {
  return cachedRead(`mainRoot:${rootKey(root)}`, () => {
    const fast = fastMainWorktreeRoot(root);
    if (fast.hit) return fast.value;
    const res = git(root, ['rev-parse', '--git-dir', '--git-common-dir'], { allowFailure: true });
    if (res.status !== 0) return null;
    const lines = String(res.stdout || '').split(/\r?\n/);
    const gitDir = (lines[0] || '').trim();
    const commonDir = (lines[1] || '').trim();
    if (!gitDir || !commonDir) return null;
    const gitDirAbs = path.resolve(root, gitDir);
    const commonAbs = path.resolve(root, commonDir);
    if (sameRealPath(gitDirAbs, commonAbs)) return null; // 主工作树：git-dir == git-common-dir
    let realCommon;
    try {
      realCommon = fs.realpathSync(commonAbs);
    } catch {
      return null;
    }
    // common dir 是主工作树的 .git 目录，其父目录就是主工作树根。
    return path.dirname(realCommon);
  });
}

/** 兼容旧调用：当前工作区是否位于本仓 `.trail/worktrees/<name>` 下。 */
export function isTrailManagedWorktree(root) {
  const main = mainWorktreeRoot(root);
  if (!main) return false;
  try {
    const relPath = path.relative(fs.realpathSync(main), fs.realpathSync(root)).split(path.sep).join('/');
    return /^\.trail\/worktrees\/[^/]+$/.test(relPath);
  } catch {
    return false;
  }
}

function unquoteGitPath(raw) {
  const s = String(raw ?? '');
  if (!(s.startsWith('"') && s.endsWith('"') && s.length >= 2)) return s;
  const inner = s.slice(1, -1);
  let out = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const nxt = inner[i + 1];
    if (nxt === undefined) break;
    i += 1;
    if (nxt === 'n') out += '\n';
    else if (nxt === 't') out += '\t';
    else if (nxt === 'r') out += '\r';
    else if (nxt === '\\') out += '\\';
    else if (nxt === '"') out += '"';
    else if (/[0-7]/.test(nxt)) {
      let oct = nxt;
      while (oct.length < 3 && i + 1 < inner.length && /[0-7]/.test(inner[i + 1])) {
        i += 1;
        oct += inner[i];
      }
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += nxt;
    }
  }
  return out;
}

/**
 * 解析 `git worktree list --porcelain`：第一项是主工作树，其余是 linked worktree。
 * 返回 [{ path, head, branch, bare, detached, locked, lockedReason, prunable, prunableReason }]；
 * Git 查询失败时返回 null（调用方回退扫描）。路径含空格/中文时原样返回；必要时解 Git C 转义。
 */
export function listWorktrees(root) {
  return cachedRead(`worktrees:${rootKey(root)}`, () => listWorktreesNow(root));
}

function listWorktreesNow(root) {
  const res = git(root, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'], { allowFailure: true });
  if (res.status !== 0) return null;
  const entries = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.path) entries.push(cur);
    cur = null;
  };
  for (const rawLine of String(res.stdout ?? '').split(/\r?\n/)) {
    if (!rawLine.trim()) {
      flush();
      continue;
    }
    if (rawLine.startsWith('worktree ')) {
      flush();
      cur = {
        path: unquoteGitPath(rawLine.slice('worktree '.length)),
        head: null,
        branch: null,
        bare: false,
        detached: false,
        locked: false,
        lockedReason: '',
        prunable: false,
        prunableReason: '',
      };
      continue;
    }
    if (!cur) continue;
    if (rawLine.startsWith('HEAD ')) cur.head = rawLine.slice(5).trim() || null;
    else if (rawLine.startsWith('branch ')) {
      const ref = rawLine.slice(7).trim();
      cur.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (rawLine === 'bare') cur.bare = true;
    else if (rawLine === 'detached') cur.detached = true;
    else if (rawLine === 'locked' || rawLine.startsWith('locked ')) {
      cur.locked = true;
      cur.lockedReason = rawLine.slice(6).trim();
    } else if (rawLine === 'prunable' || rawLine.startsWith('prunable ')) {
      cur.prunable = true;
      cur.prunableReason = rawLine.slice(8).trim();
    }
  }
  flush();
  return entries;
}

export function ensureGitRepo(root) {
  const info = repoInfo(root);
  if (!info.inside) {
    fail(`这里不是 git 仓库：${root}\nTrail 依赖 Git 记录证据与历史；请先 git init 或换到仓库根目录。`);
  }
  const topPath = info.top;
  if (topPath && path.resolve(root).toLowerCase() !== topPath.toLowerCase()) {
    fail(`Trail 需要在 git 仓库根目录运行：当前 ${path.resolve(root)}，仓库根是 ${topPath}`);
  }
}

export function getHead(root) {
  return cachedRead(`head:${rootKey(root)}`, () => {
    const res = git(root, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    if (res.status !== 0) return null;
    return String(res.stdout).trim() || null;
  });
}

export function getBranch(root) {
  return cachedRead(`branch:${rootKey(root)}`, () => {
    const res = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    if (res.status === 0 && String(res.stdout).trim() && String(res.stdout).trim() !== 'HEAD') return String(res.stdout).trim();
    // 尚无提交时 rev-parse 可能失败或返回 HEAD；用 symbolic-ref 取未出生分支名。
    const sym = git(root, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
    return sym.status === 0 ? String(sym.stdout).trim() : '(unknown)';
  });
}

/** 短状态行（用于展示未提交文件）。 */
export function changedFiles(root) {
  return cachedRead(`changed:${rootKey(root)}`, () => parseChangedFiles(statusRaw(root)));
}

function statusRaw(root) {
  return cachedRead(`status:${rootKey(root)}`, () => {
    const res = git(root, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'], { allowFailure: true });
    if (res.status !== 0) return null;
    return String(res.stdout || '');
  });
}

function parseChangedFiles(raw) {
  if (raw === null) return [];
  const files = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let p = line.slice(3).trim();
    const arrow = p.indexOf(' -> ');
    if (arrow >= 0) p = p.slice(arrow + 4);
    files.push(p.replace(/^"|"$/g, ''));
  }
  return files;
}

/** status 原始行里出现过的所有路径（含改名箭头左侧旧路径），用于判断知识路径是否参与改动。 */
function statusTouchedPaths(raw) {
  if (raw === null) return [];
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const body = line.slice(3).trim();
    const parts = body.includes(' -> ') ? body.split(' -> ') : [body];
    for (const part of parts) out.push(part.trim().replace(/^"|"$/g, ''));
  }
  return out;
}

/**
 * 判断本次改动是否可能落在知识路径下，从而让完整 diff 与代码 diff 不同。
 * 只在能证明「两份 diff 必然一致」时才返回 false；路径带通配/前导斜杠/`..`/反斜杠等
 * 无法用前缀规则复现的写法一律返回 true（宁可多算一次 diff，也不改变指纹）。
 */
function touchesKnowledgePaths(statusText, files, knowledgePaths) {
  if (knowledgePaths.length === 0) return false;
  if (statusText === null) return true;
  // status 输出对异常字符（引号、控制字符等）会加引号或转义；解析可能失真时保守重算。
  if (/"|\\/.test(statusText)) return true;
  const paths = [...files, ...statusTouchedPaths(statusText)];
  for (const raw of knowledgePaths) {
    const e = String(raw).split(path.sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!e) continue; // 空项在原实现里不排除任何东西
    // 通配、前导斜杠、冒号魔法、`!`/`^` 否定或排除、`..`、`.` 分量、空分量（如 `docs/.`、`docs//`）等写法
    // 无法用前缀规则精确复现 Git pathspec，保守重算两次 diff。`!`/`^` 是 Git 的排除前缀
    // （如 `:(exclude)!docs`、`!:(top)docs` 会改变 diff 甚至让旧实现调用 git 失败），必须回退。
    if (
      e === '.' ||
      e.startsWith('/') ||
      e.startsWith(':') ||
      e.includes('..') ||
      e.includes('!') ||
      e.includes('^') ||
      /[*?[\]\\]/.test(e)
    ) {
      return true;
    }
    const segments = e.split('/');
    if (segments.some((s) => s === '.' || s === '')) return true;
    if (e.includes('/')) {
      // 含斜杠：root 相对路径，等价于原实现的 e 本身及其子路径。
      if (paths.some((p) => p === e || p.startsWith(`${e}/`))) return true;
    } else {
      // 不含斜杠：Git 还会按路径分量在任意深度匹配同名文件/目录（如 exclude README.md 也排除 sub/README.md），
      // 比原实现的前缀规则更宽；任一路径含该分量时保守重算。
      if (paths.some((p) => p.split('/').includes(e))) return true;
    }
  }
  return false;
}

/** 相对某提交的改动文件名（与 reviewChangedFiles 共用；只读作用域内缓存）。 */
export function diffNameOnly(root, base) {
  return cachedRead(`diffNames:${rootKey(root)}\u0000${base}`, () => {
    const r = git(root, ['-c', 'core.quotePath=false', 'diff', '--name-only', base], { allowFailure: true });
    if (r.status !== 0) return null;
    return String(r.stdout || '')
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter(Boolean);
  });
}

function isExcluded(relPath, excludes) {
  const p = relPath.split(path.sep).join('/').replace(/^\.\//, '');
  for (const ex of excludes) {
    const e = String(ex).split(path.sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!e) continue;
    if (p === e || p.startsWith(`${e}/`)) return true;
  }
  return false;
}

function diffFor(root, head, excludes) {
  return cachedRead(`diff:${rootKey(root)}\u0000${head || ''}\u0000${excludes.join('\u0000')}`, () => {
    const args = head
      ? ['diff', 'HEAD', '--binary', '--', '.']
      : ['diff', '--cached', '--binary', '--', '.'];
    for (const ex of excludes) args.push(`:(exclude)${ex}`);
    const res = git(root, args, { allowFailure: true, maxBuffer: 128 * 1024 * 1024 });
    // 无 HEAD 且尚无 staged 内容时可能返回非 0（极少见），按空 diff 处理。
    if (res.status !== 0) return '';
    return res.stdout || '';
  });
}

function untrackedList(root) {
  return cachedRead(`untracked:${rootKey(root)}`, () => {
    const res = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFailure: true });
    if (res.status !== 0) return null;
    return String(res.stdout)
      .split('\0')
      .filter(Boolean)
      .map((p) => p.split(path.sep).join('/'))
      .sort();
  });
}

function untrackedDigest(root, allFiles, excludes) {
  if (allFiles === null) return { digest: '', files: [] };
  const files = allFiles.filter((p) => !isExcluded(p, excludes));
  const h = crypto.createHash('sha256');
  for (const relPath of files) {
    const abs = path.join(root, ...relPath.split('/'));
    h.update(relPath);
    h.update('\0');
    if (exists(abs)) {
      const stat = fs.statSync(abs);
      if (stat.size > 50 * 1024 * 1024) {
        h.update(`large:${stat.size}:${stat.mtimeMs}`);
      } else {
        h.update(fs.readFileSync(abs));
      }
    }
    h.update('\0');
  }
  return { digest: h.digest('hex'), files };
}

/** `.trail/config.json` 是配置而非任务记录：内容纳入指纹，改检查命令/知识路径会让旧证据过期。 */
function configDigest(root) {
  const file = path.join(root, '.trail', 'config.json');
  if (!exists(file)) return '(no-config)';
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** `.trail` 里的运行时与模板是代码/工具，不是任务记录：单独取工作区内容摘要并纳入指纹。 */
function runtimeDigest(root) {
  const files = [];
  const addFile = (relPath, abs) => {
    try {
      if (fs.statSync(abs).isFile() && path.basename(abs) !== '.DS_Store') files.push({ relPath, abs });
    } catch {
      /* 缺失的运行时文件不加入；其消失本身会通过摘要变化体现 */
    }
  };
  for (const relPath of ['.trail/trail.mjs', '.trail/zcode-hook.mjs']) {
    addFile(relPath, path.join(root, ...relPath.split('/')));
  }
  for (const dirRel of ['.trail/lib', '.trail/templates']) {
    const absDir = path.join(root, ...dirRel.split('/'));
    for (const abs of listFiles(absDir, { filter: (p) => path.basename(p) !== '.DS_Store' })) {
      const relPath = path.relative(root, abs).split(path.sep).join('/');
      files.push({ relPath, abs });
    }
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const h = crypto.createHash('sha256');
  for (const { relPath, abs } of files) {
    h.update(relPath);
    h.update('\0');
    h.update(fs.readFileSync(abs));
    h.update('\0');
  }
  return h.digest('hex');
}

function hashParts({ head, diff, untracked, config = '', runtime = '' }) {
  return crypto
    .createHash('sha256')
    .update('trail-fp-v2\n')
    .update(head || '(no-head)')
    .update('\n')
    .update(diff || '')
    .update('\n')
    .update(untracked || '')
    .update('\n')
    .update(`config:${config}`)
    .update('\n')
    .update(`runtime:${runtime}`)
    .digest('hex');
}

/**
 * 计算两个指纹：
 * - fingerprint：排除 .trail/ 的任务记录与其余内容，但纳入运行时/模板摘要与 .trail/config.json 的内容摘要，再加 HEAD 与非 .trail 的工作区内容；
 * - codeFingerprint：再排除 config.knowledgePaths（知识文档）。证据新鲜度以它为准。
 */
export function computeFingerprints(root, config = {}) {
  const knowledgePaths = Array.isArray(config.knowledgePaths) ? config.knowledgePaths : [];
  return cachedRead(`fp:${rootKey(root)}\u0000${knowledgePaths.join('\u0000')}`, () => {
    ensureGitRepo(root);
    const head = getHead(root);
    const fullExcludes = ['.trail'];
    const codeExcludes = ['.trail', ...knowledgePaths];
    const configHash = configDigest(root);
    const runtimeHash = runtimeDigest(root);
    const files = changedFiles(root);

    // 两个指纹的未跟踪文件列表来自同一条 git 命令，只在 JS 里按不同排除集过滤。
    const rawUntracked = untrackedList(root);
    const fullDiff = diffFor(root, head, fullExcludes);
    const fullUntracked = untrackedDigest(root, rawUntracked, fullExcludes);
    const full = hashParts({ head, diff: fullDiff, untracked: fullUntracked.digest, config: configHash, runtime: runtimeHash });

    // 代码指纹的 diff 只排除 knowledgePaths；没有任何改动落在知识路径下时，
    // 完整 diff 与代码 diff 的 pathspec 输出相同（无跨边界重命名可发生），直接复用。
    // 既要看 status 里的新路径，也要看改名前的旧路径：跨知识路径边界的改名会让两份 diff 不同。
    const touchesKnowledge = touchesKnowledgePaths(statusRaw(root), files, knowledgePaths);
    const codeDiff = touchesKnowledge ? diffFor(root, head, codeExcludes) : fullDiff;
    const codeUntracked = untrackedDigest(root, rawUntracked, codeExcludes);
    const code = hashParts({ head, diff: codeDiff, untracked: codeUntracked.digest, config: configHash, runtime: runtimeHash });

    return {
      head,
      fingerprint: full.slice(0, 16),
      codeFingerprint: code.slice(0, 16),
      changedCount: files.length,
      changedFiles: files,
    };
  });
}

export function assertCommitReady(root) {
  ensureGitRepo(root);
  const ident = git(root, ['var', 'GIT_AUTHOR_IDENT'], { allowFailure: true });
  if (ident.status !== 0) {
    fail('Git 还不能提交：未配置 user.name / user.email（或提交身份不可用）。请先配置，或加 --no-commit 只写记录。');
  }
  const merging = git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFailure: true });
  if (merging.status === 0) {
    fail('当前仓库正在合并中（MERGE_HEAD 存在）；先完成或中止合并，再运行 Trail 收尾。');
  }
}

/** 暂存并提交当前工作区全部改动（除 .gitignore）。返回 commit 信息。 */
export function commitAll(root, message) {
  assertCommitReady(root);
  // 运行时归属与本地 NOW 缓存永不进入提交：即使旧项目 .gitignore 没更新，也在 add 后立即把它们移出索引。
  // 先清掉可能已暂存或旧版仍跟踪的索引项，避免 add 的 ignored 报错；其余已暂存内容保持原样，保留整工作区提交语义。
  const unstageExcluded = () =>
    git(root, ['rm', '-r', '--cached', '-f', '-q', '--ignore-unmatch', '--', '.trail/.runtime', '.trail/NOW.md'], { allowFailure: true });
  unstageExcluded();
  git(root, ['add', '-A']);
  unstageExcluded();
  const res = git(root, ['commit', '-m', message], { allowFailure: true });
  if (res.status !== 0) {
    const detail = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const msgRel = `.trail/.tmp/trail-commit-msg-${process.pid}-${Date.now()}.txt`;
    const cleanStep = 'git rm -r --cached --ignore-unmatch -q -- .trail/.runtime .trail/NOW.md';
    let hint = `git add -A && ${cleanStep} && git commit -m "${message.replace(/"/g, '\\"')}"`;
    try {
      const msgAbs = path.join(root, ...msgRel.split('/'));
      fs.mkdirSync(path.dirname(msgAbs), { recursive: true });
      fs.writeFileSync(msgAbs, `${message}\n`, 'utf8');
      hint = `git add -A && ${cleanStep} && git commit -F ${msgRel}`;
    } catch {
      /* 消息文件写不了时退回内联提示 */
    }
    fail(`git commit 失败（记录已写入，但尚未提交）：\n${detail}\n可修正后手动执行 ${hint}`);
  }
  const hash = String(git(root, ['rev-parse', 'HEAD']).stdout).trim();
  return { hash, short: hash.slice(0, 7), message };
}

/** 找 commit message 里带 [<id>] 的提交。 */
export function findCommitForTask(root, id) {
  if (!isGitRepo(root)) return null;
  const res = git(
    root,
    ['log', '--all', '-F', `--grep=[${id}]`, '--format=%h%x09%s', '-n', '3'],
    { allowFailure: true },
  );
  if (res.status !== 0) return null;
  const first = String(res.stdout).trim().split(/\r?\n/)[0];
  if (!first) return null;
  const [short, ...rest] = first.split('\t');
  return { short: short.trim(), subject: rest.join('\t').trim() };
}
