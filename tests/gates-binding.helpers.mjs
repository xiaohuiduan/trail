import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  read,
  write,
  append,
  exists,
  activeTaskId,
  writeBrief,
  writeDesignPlan,
  writeCheck,
  writeReview,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  findTaskDir,
  currentReviewTarget,
} from './helpers.mjs';
import { parseFrontmatter } from '../.trail/lib/util.mjs';
import { computeFingerprints } from '../.trail/lib/git.mjs';
import { readConfig, parseEvidenceLog } from '../.trail/lib/store.mjs';

export function parseNext(stdout) {
  const pick = (re, label) => {
    const m = stdout.match(re);
    assert.ok(m, `trail next 输出缺少${label}：\n${stdout}`);
    return m[1].trim();
  };
  return {
    action: pick(/^下一步：([a-z-]+)\s*$/m, '“下一步”'),
    reason: pick(/^原因：(.+)$/m, '“原因”'),
    human: pick(/^需要人：(是|否)\s*$/m, '“需要人”'),
    consent: pick(/^收尾提交需用户同意：(是|否)\s*$/m, '“收尾提交需用户同意”'),
    stdout,
  };
}

export function getNext(repo) {
  const r = runTrail(repo, ['next']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return parseNext(r.stdout);
}

export function expectNext(repo, action, patterns = []) {
  const next = getNext(repo);
  assert.equal(next.action, action, `下一步应为 ${action}；输出：\n${next.stdout}`);
  for (const p of patterns) assert.match(next.reason, p, `原因不符（期望 ${p}）：${next.reason}`);
  return next;
}

export function stateData(repo, id) {
  return parseFrontmatter(read(repo, `.trail/tasks/${id}/state.md`)).data;
}

export function lastEvidenceJson(repo, id) {
  const text = read(repo, `.trail/tasks/${id}/evidence.md`);
  const all = [...text.matchAll(/<!--\s*trail-evidence\s+(\{[\s\S]*?\})\s*-->/g)];
  assert.ok(all.length > 0, 'evidence.md 应有机器行');
  return JSON.parse(all[all.length - 1][1]);
}

export function machineObjects(text, tag) {
  return [...text.matchAll(new RegExp(`<!--\\s*${tag}\\s+(\\{[\\s\\S]*?\\})\\s*-->`, 'g'))].map((m) => JSON.parse(m[1]));
}

export function snapshotTree(root) {
  const out = {};
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(root, ...relDir.split('/')) : root;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (!relDir && ent.name === '.git') continue;
      const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(root, ...relPath.split('/'));
      const stat = fs.statSync(abs);
      if (ent.isDirectory()) {
        out[relPath] = { type: 'dir', mtimeMs: stat.mtimeMs };
        stack.push(relPath);
      } else if (ent.isFile()) {
        out[relPath] = {
          type: 'file',
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'),
        };
      }
    }
  }
  return out;
}

export function assertReadOnly(repo, fn, label) {
  const before = snapshotTree(repo);
  fn();
  assert.deepEqual(snapshotTree(repo), before, `${label} 不应改动工作区任何文件`);
}

/** Standard：已批准、已实现、Run 1 已通过、check 已写好回执、进入可判定阶段。 */
export function buildGreenStandard(repo) {
  installRepo(repo, { extra: ['--dsh', '--zcode'] });
  let r = runTrail(repo, ['new', 'scope-demo', '--title', '范围与检查绑定演示']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = activeTaskId(repo);
  writeBrief(repo, id);
  writeDecisions(repo, id, '无。');
  writePitfalls(repo, id, '无。');
  writeJournalEntry(repo, id);
  r = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  write(repo, 'src/app.js', 'const answer = 42;\n');
  r = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '实现完成，等待验证与检查']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return id;
}
