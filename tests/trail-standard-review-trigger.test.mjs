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

test('Standard 评审触发：文件数阈值、riskPatterns、config.review.mode=off', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'std-threshold', '--title', '阈值评审']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    let r = runTrail(repo, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：不需要/);
    assert.ok(!exists(repo, `.trail/tasks/${id}/review-pack.md`), '不需要评审时 review 不应自动出包');
    assert.ok(!exists(repo, `.trail/tasks/${id}/review.md`), '不需要评审时 review 不应生成骨架');
    for (let i = 1; i <= 9; i += 1) write(repo, `src/unit/f${i}.js`, `export const v${i} = ${i};\n`);
    // 任务中途提交：评审触发必须仍能看见已提交的改动（start_head..工作区）
    git(repo, ['add', 'src/unit']);
    git(repo, ['commit', '-m', 'wip: nine unit files']);
    r = runTrail(repo, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：必须/);
    assert.match(r.stdout, /改动 9 个文件 > 阈值 8/);
    // 还没有通过证据与绑定的检查：首次出包只报原因，不写目标或骨架。
    assert.match(r.stdout, /暂不能出包/);
    assert.match(r.stdout, /没有验证证据|trail:placeholder/);
    assert.equal(exists(repo, `.trail/tasks/${id}/review-pack.md`), false, '前置条件不满足时不写 review-pack.md');
    assert.equal(exists(repo, `.trail/tasks/${id}/review.md`), false, '前置条件不满足时不写 review.md 骨架');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /改动 9 个文件 > 阈值 8/);

    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    cfg.review = { ...(cfg.review || {}), mode: 'off' };
    write(repo, '.trail/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    r = runTrail(repo, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：不需要/);
    assert.match(r.stdout, /config\.review\.mode=off/);

    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    runTrail(repo2, ['new', 'std-risk', '--title', '风险评审']);
    const id2 = activeTaskId(repo2);
    writeBrief(repo2, id2);
    runTrail(repo2, ['approve', id2, '--note', '可以，按这个做']);
    write(repo2, 'src/auth/login.js', 'export const login = () => true;\n');
    r = runTrail(repo2, ['review']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /评审要求：必须/);
    assert.match(r.stdout, /命中风险路径：src\/auth\/login\.js/);
    assert.match(r.stdout, /暂不能出包/);
    assert.equal(exists(repo2, `.trail/tasks/${id2}/review-pack.md`), false, '未验证未检查时不写 review-pack.md');
    assert.equal(exists(repo2, `.trail/tasks/${id2}/review.md`), false, '未验证未检查时不写 review.md 骨架');
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});
