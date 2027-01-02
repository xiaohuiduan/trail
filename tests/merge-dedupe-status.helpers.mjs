// merge-dedupe-status 测试共享夹具助手（读取与原测试文件逐字一致；不参与 runner）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, installRepo, runTrail, git, write, activeTaskId } from './helpers.mjs';

export const envFor = (slug) => ({ TRAIL_SESSION_ID: `merge-session-${slug}` });

export function makeBase() {
  const repo = makeRepo();
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  return repo;
}

export function commitAll(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', message]);
}

export function writeScripts(repo, scripts) {
  const pkgPath = path.join(repo, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.scripts = { ...(pkg.scripts || {}), ...scripts };
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

export function setChecks(repo, checks) {
  const file = path.join(repo, '.trail', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.checks = checks;
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

export function newSourceTask(repo, slug, opts = {}) {
  const env = envFor(slug);
  let r = runTrail(repo, ['new', slug, '--title', `${slug} merge test`, '--worktree'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = path.join(repo, '.trail', 'worktrees', slug);
  const id = activeTaskId(wt);
  write(wt, opts.file || `src/${slug}.txt`, opts.content !== undefined ? opts.content : `${slug} change\n`);
  r = runTrail(wt, ['close', id, '--force', '--reason', 'merge fixture', '--type', 'feat'], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const c of opts.extraCommits || []) {
    write(wt, c.path, c.content);
    commitAll(wt, c.message || `chore: source commit ${c.path}`);
  }
  return { slug, wt, id, rel: `.trail/worktrees/${slug}`, env };
}
