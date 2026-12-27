import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fail, exists, listFiles } from './util.mjs';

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
  const res = git(root, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  return res.status === 0 && String(res.stdout).trim() === 'true';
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
  const gitDirRes = git(root, ['rev-parse', '--git-dir'], { allowFailure: true });
  if (gitDirRes.status !== 0) return null;
  const commonRes = git(root, ['rev-parse', '--git-common-dir'], { allowFailure: true });
  if (commonRes.status !== 0) return null;
  const gitDir = String(gitDirRes.stdout || '').trim();
  const commonDir = String(commonRes.stdout || '').trim();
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
  if (!isGitRepo(root)) {
    fail(`这里不是 git 仓库：${root}\nTrail 依赖 Git 记录证据与历史；请先 git init 或换到仓库根目录。`);
  }
  const top = git(root, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  const topPath = top.status === 0 ? path.resolve(String(top.stdout).trim()) : null;
  if (topPath && path.resolve(root).toLowerCase() !== topPath.toLowerCase()) {
    fail(`Trail 需要在 git 仓库根目录运行：当前 ${path.resolve(root)}，仓库根是 ${topPath}`);
  }
}

export function getHead(root) {
  const res = git(root, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  if (res.status !== 0) return null;
  return String(res.stdout).trim() || null;
}

export function getBranch(root) {
  const res = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
  if (res.status === 0 && String(res.stdout).trim() && String(res.stdout).trim() !== 'HEAD') return String(res.stdout).trim();
  // 尚无提交时 rev-parse 可能失败或返回 HEAD；用 symbolic-ref 取未出生分支名。
  const sym = git(root, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  return sym.status === 0 ? String(sym.stdout).trim() : '(unknown)';
}

/** 短状态行（用于展示未提交文件）。 */
export function changedFiles(root) {
  const res = git(root, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'], { allowFailure: true });
  if (res.status !== 0) return [];
  const files = [];
  for (const line of String(res.stdout).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let p = line.slice(3).trim();
    const arrow = p.indexOf(' -> ');
    if (arrow >= 0) p = p.slice(arrow + 4);
    files.push(p.replace(/^"|"$/g, ''));
  }
  return files;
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
  const args = head
    ? ['diff', 'HEAD', '--binary', '--', '.']
    : ['diff', '--cached', '--binary', '--', '.'];
  for (const ex of excludes) args.push(`:(exclude)${ex}`);
  const res = git(root, args, { allowFailure: true, maxBuffer: 128 * 1024 * 1024 });
  // 无 HEAD 且尚无 staged 内容时可能返回非 0（极少见），按空 diff 处理。
  if (res.status !== 0) return '';
  return res.stdout || '';
}

function untrackedDigest(root, excludes) {
  const res = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFailure: true });
  if (res.status !== 0) return { digest: '', files: [] };
  const files = String(res.stdout)
    .split('\0')
    .filter(Boolean)
    .map((p) => p.split(path.sep).join('/'))
    .filter((p) => !isExcluded(p, excludes))
    .sort();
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
  ensureGitRepo(root);
  const head = getHead(root);
  const knowledgePaths = Array.isArray(config.knowledgePaths) ? config.knowledgePaths : [];
  const fullExcludes = ['.trail'];
  const codeExcludes = ['.trail', ...knowledgePaths];
  const configHash = configDigest(root);
  const runtimeHash = runtimeDigest(root);

  const fullDiff = diffFor(root, head, fullExcludes);
  const fullUntracked = untrackedDigest(root, fullExcludes);
  const full = hashParts({ head, diff: fullDiff, untracked: fullUntracked.digest, config: configHash, runtime: runtimeHash });

  const codeDiff = diffFor(root, head, codeExcludes);
  const codeUntracked = untrackedDigest(root, codeExcludes);
  const code = hashParts({ head, diff: codeDiff, untracked: codeUntracked.digest, config: configHash, runtime: runtimeHash });

  const files = changedFiles(root);
  return {
    head,
    fingerprint: full.slice(0, 16),
    codeFingerprint: code.slice(0, 16),
    changedCount: files.length,
    changedFiles: files,
  };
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
