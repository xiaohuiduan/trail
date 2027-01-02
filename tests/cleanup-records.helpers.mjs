// cleanup-records 测试共享的只读夹具助手（不包含任何断言改变；不参与 runner）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  KIT,
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  git,
  write,
  read,
  exists,
  activeTaskId,
} from './helpers.mjs';

export const envFor = (slug) => ({ TRAIL_SESSION_ID: `cleanup-records-session-${slug}` });

// 模拟真实仓库：Trail 的本地记录目录被根 .gitignore 排除，不随分支进入 Git。
export const IGNORE_RULES = ['.trail/journal/', '.trail/archive/', '.trail/tasks/', '.trail/imported/', '.trail/NOW.md', ''].join('\n');

export function initRepo() {
  const repo = makeRepo();
  write(repo, '.gitignore', IGNORE_RULES);
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  const st = git(repo, ['status', '--porcelain']);
  assert.equal(st.stdout.trim(), '', `夹具安装后应干净：\n${st.stdout}`);
  return repo;
}

/** 建一个 Trail worktree 任务；close=true 时用 --force 收尾并提交（worktree 干净），merge=true 再合入主分支。 */
export function newWorktreeTask(repo, slug, { close = true, merge = false } = {}) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} 记录清理测试`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  if (!close) return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
  write(wt, `files/${slug}.txt`, `${slug} payload\n`);
  r = runTrail(wt, ['close', id, '--force', '--reason', 'cleanup records fixture', '--type', 'chore'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  if (merge) {
    const m = git(repo, ['merge', '--no-edit', `trail/${slug}`]);
    assert.equal(m.status, 0, `合并 trail/${slug} 失败：\n${m.stdout}\n${m.stderr}`);
  }
  return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
}

export function wtArchive(wt, id) {
  const root = path.join(wt, '.trail', 'archive');
  for (const m of fs.readdirSync(root, { withFileTypes: true })) {
    if (!m.isDirectory()) continue;
    const dir = path.join(root, m.name, id);
    if (fs.existsSync(dir)) return { month: m.name, dir };
  }
  throw new Error(`worktree 中找不到任务 ${id} 的归档`);
}

export function wtJournal(wt) {
  const dir = path.join(wt, '.trail', 'journal');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.md$/.test(f));
  assert.equal(files.length, 1, `worktree journal 应只有一个月份文件：${files.join(', ')}`);
  return { file: files[0], month: files[0].slice(0, 7), abs: path.join(dir, files[0]) };
}

/** 目录快照：相对路径（/ 分隔）到原始字节。符号链接/非常规文件直接断言失败。 */
export function snapshotDir(dir) {
  const out = new Map();
  const walk = (d, prefix) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(d, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) out.set(rel, fs.readFileSync(abs));
      else assert.fail(`快照遇到非常规文件：${abs}`);
    }
  };
  walk(dir, '');
  return out;
}

export function snapshotIfExists(dir) {
  return fs.existsSync(dir) ? snapshotDir(dir) : null;
}

export function journalEntries(text) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .split(/\n(?=## )/)
    .map((p) => p.trim())
    .filter((p) => p.startsWith('## '));
}
