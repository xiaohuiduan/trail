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

test('指纹覆盖 .trail 运行时与模板；任务记录与知识文档不使 codeFingerprint 过期', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'fingerprint-demo', '--title', '指纹边界']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    const fp = () => computeFingerprints(repo, cfg);
    const base = fp();

    // 验证后写任务记录与知识文档：codeFingerprint 不变，完整 fingerprint 应看到知识文档变化。
    append(repo, `.trail/tasks/${id}/progress.md`, '\n- [x] 指纹回归 — 已验证\n');
    write(repo, 'docs/knowledge-after-verify.md', '# 知识\n\n验证后补充的知识文档。\n');
    const baseline = fp();
    assert.equal(baseline.codeFingerprint, base.codeFingerprint);
    assert.notEqual(baseline.fingerprint, base.fingerprint, 'full fingerprint 应看到知识文档变化');

    // 运行时、模板、两个入口任一修改都必须改变两个指纹；恢复后回到原值。
    const probes = [
      ['.trail/lib/util.mjs', '\n// fingerprint probe\n'],
      ['.trail/templates/check.md', '\n<!-- fingerprint probe -->\n'],
      ['.trail/trail.mjs', '\n// fingerprint probe\n'],
      ['.trail/zcode-hook.mjs', '\n// fingerprint probe\n'],
    ];
    for (const [file, suffix] of probes) {
      const original = read(repo, file);
      append(repo, file, suffix);
      const changed = fp();
      assert.notEqual(changed.codeFingerprint, baseline.codeFingerprint, `${file} 改动应使 codeFingerprint 过期`);
      assert.notEqual(changed.fingerprint, baseline.fingerprint, `${file} 改动应使 fingerprint 过期`);
      const fr = runTrail(repo, ['close', id], { allowFail: true });
      assert.equal(fr.status, 1, `${file} 改动后 close 应被拒绝`);
      assert.match(fr.stderr, /证据已过期/, `${file} 改动后应提示证据过期`);
      write(repo, file, original);
      assert.equal(fp().codeFingerprint, baseline.codeFingerprint, `${file} 恢复后指纹应回到原值`);
    }

    // 运行时/模板新增与删除都改变指纹；.DS_Store 不参与摘要。
    write(repo, '.trail/templates/fp-probe.md', '# 临时运行时模板\n');
    assert.notEqual(fp().codeFingerprint, baseline.codeFingerprint, '新增运行时文件应改变指纹');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', 'fp-probe.md'));
    assert.equal(fp().codeFingerprint, baseline.codeFingerprint, '删除新增的运行时文件后指纹应恢复');
    const decisionsTemplate = read(repo, '.trail/templates/decisions.md');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', 'decisions.md'));
    assert.notEqual(fp().codeFingerprint, baseline.codeFingerprint, '删除既有运行时模板应改变指纹');
    write(repo, '.trail/templates/decisions.md', decisionsTemplate);
    write(repo, '.trail/templates/.DS_Store', 'noise');
    assert.equal(fp().codeFingerprint, baseline.codeFingerprint, '.DS_Store 不应影响指纹');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', '.DS_Store'));

    // close 必须拒绝验证后被改过的运行时文件；在运行时仍改动时重验，新证据可收尾（该路径会触发 Standard 评审）。
    append(repo, '.trail/lib/util.mjs', '\n// runtime edit after verify\n');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /证据已过期/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '被拒后任务不应归档');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeReview(repo, id);
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(read(repo, '.trail/lib/util.mjs'), /runtime edit after verify/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});
