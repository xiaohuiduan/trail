import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  KIT,
  makeRepo,
  makeTrellisRepo,
  installRepo,
  cleanup,
  runTrail,
  runInstall,
  runNode,
  git,
  write,
  append,
  read,
  exists,
  findTaskDir,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  writeReview,
  writeDesignPlan,
  prepareApprovedStandard,
} from './helpers.mjs';
import { detectTrellis, migrateTrellis, restoreTrellis, movePath, parseImportAnswer } from '../.trail/lib/trellis-migrate.mjs';
import { computeFingerprints } from '../.trail/lib/git.mjs';
import { journalPath, latestEvidence, hook, BIN } from './trail.helpers.mjs';

test('Deep 档：design.md + plan.md 缺一不可；归档保留全部产物', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    let r = runTrail(repo, ['new', 'deep-demo', '--title', '深改演示', '--tier', 'deep']);
    assert.equal(r.status, 0, r.stderr);
    const id = activeTaskId(repo);
    for (const f of ['design.md', 'plan.md', 'brief.md', 'progress.md', 'check.md', 'decisions.md', 'pitfalls.md', 'journal-entry.md', 'state.md']) {
      assert.ok(exists(repo, `.trail/tasks/${id}/${f}`), `deep task missing ${f}`);
    }
    writeBrief(repo, id, { acs: ['answer 改为 42', '测试通过'] });
    r = runTrail(repo, ['approve', id, '--note', '设计可以'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /design\.md/);
    assert.match(r.stderr, /plan\.md/);

    write(
      repo,
      `.trail/tasks/${id}/design.md`,
      '# 设计：深改演示\n\n## 目标与约束\n\n只改 answer 常量，不引入新依赖，保持模块导出不变。\n\n## 方案与备选\n\n直接改常量；不采用重构配置层。\n\n## 验证与回滚\n\nnode --check 与 npm test；回滚即还原 src/app.js。\n',
    );
    write(
      repo,
      `.trail/tasks/${id}/plan.md`,
      '# 计划：深改演示\n\n## 全局约束\n\n不改公共接口。\n\n## 里程碑\n\n### M1 · 改常量\n\n- 交付：src/app.js answer = 42\n- 验证：`npm test`（期望 exit 0）\n- 回滚：还原 src/app.js\n\n### M2 · 复验\n\n- 交付：全部检查通过\n- 验证：`npm run type-check`（期望 exit 0）\n',
    );
    r = runTrail(repo, ['approve', id, '--note', '设计可以']);
    assert.equal(r.status, 0, r.stderr);

    write(repo, 'src/app.js', 'const answer = 42;\n');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id, '无。');
    writePitfalls(repo, id, '无。');
    writeJournalEntry(repo, id);
    writeReview(repo, id);
    r = runTrail(repo, ['close', id, '--type', 'refactor', '--message', 'refactor: 深改演示（自定义消息）']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const archived = findTaskDir(repo, id);
    assert.ok(archived.includes(`${path.sep}archive${path.sep}`));
    assert.ok(fs.existsSync(path.join(archived, 'design.md')));
    assert.ok(fs.existsSync(path.join(archived, 'plan.md')));
    assert.ok(fs.existsSync(path.join(archived, 'progress.md')));
    assert.ok(fs.existsSync(path.join(archived, 'review.md')));
    assert.match(git(repo, ['log', '-1', '--format=%s']).stdout.trim(), new RegExp(`^refactor: 深改演示（自定义消息） \\[${id}\\]$`));
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});
