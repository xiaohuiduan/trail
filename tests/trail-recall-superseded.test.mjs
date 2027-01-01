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

test('recall 标注 superseded_by 替代链与异常，达到 limit 时提示可能还有更多', () => {
  const repo = makeRepo();
  let outsideDir = null;
  const symlinks = [];
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });

    write(repo, 'docs/old.md', '---\nstatus: superseded\nsuperseded_by: docs/mid.md\n---\n\n# Old rule\nOLD-LINEAGE-NEEDLE\n');
    write(repo, 'docs/mid.md', '---\nsuperseded_by: docs/current.md\n---\nMID-LINEAGE-NEEDLE\n');
    write(repo, 'docs/current.md', '# Current\nCURRENT-LINEAGE-NEEDLE\n');
    let r = runTrail(repo, ['recall', 'OLD-LINEAGE-NEEDLE']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /docs\/old\.md:\d+: OLD-LINEAGE-NEEDLE/);
    assert.match(r.stdout, /已取代：docs\/old\.md → docs\/mid\.md → docs\/current\.md/);

    write(repo, 'docs/flagged.md', '---\nstatus: superseded\n---\n\nFLAGGED-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'FLAGGED-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/flagged\.md（标记为 superseded 但缺 superseded_by）/);

    write(repo, 'docs/missing-ref.md', '---\nsuperseded_by: docs/nope.md\n---\n\nMISSING-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'MISSING-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/missing-ref\.md → docs\/nope\.md（目标缺失）/);

    write(repo, 'docs/outside.md', '---\nsuperseded_by: ../outside.md\n---\n\nOUTSIDE-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'OUTSIDE-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/outside\.md → \.\.\/outside\.md（目标在仓库外）/);

    fs.mkdirSync(path.join(repo, 'docs', 'a-dir'), { recursive: true });
    write(repo, 'docs/to-dir.md', '---\nsuperseded_by: docs/a-dir\n---\n\nDIR-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'DIR-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/to-dir\.md → docs\/a-dir（目标不是文件）/);

    write(repo, 'docs/cycle-a.md', '---\nsuperseded_by: docs/cycle-b.md\n---\n\nCYCLE-LINEAGE-NEEDLE\n');
    write(repo, 'docs/cycle-b.md', '---\nsuperseded_by: docs/cycle-a.md\n---\n\nCYCLE-B-LINEAGE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'CYCLE-LINEAGE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/cycle-a\.md → docs\/cycle-b\.md → docs\/cycle-a\.md（循环）/);

    for (let i = 1; i <= 7; i += 1) {
      const next = i < 7 ? `---\nsuperseded_by: docs/l${i + 1}.md\n---\n` : '---\n';
      write(repo, `docs/l${i}.md`, `${next}\nLONG-CHAIN-NEEDLE-${i}\n`);
    }
    r = runTrail(repo, ['recall', 'LONG-CHAIN-NEEDLE-1']);
    assert.match(r.stdout, /已取代关系异常：docs\/l1\.md → docs\/l2\.md → docs\/l3\.md → docs\/l4\.md → docs\/l5\.md → docs\/l6\.md（超过 5 跳）/);

    for (let i = 1; i <= 6; i += 1) {
      const next = i < 6 ? `---\nsuperseded_by: docs/h${i + 1}.md\n---\n` : '---\n';
      write(repo, `docs/h${i}.md`, `${next}\nFIVE-HOP-${i}-NEEDLE\n`);
    }
    r = runTrail(repo, ['recall', 'FIVE-HOP-1-NEEDLE']);
    assert.match(r.stdout, /已取代：docs\/h1\.md → docs\/h2\.md → docs\/h3\.md → docs\/h4\.md → docs\/h5\.md → docs\/h6\.md/);
    assert.doesNotMatch(r.stdout, /已取代关系异常/);

    write(repo, 'docs/root-ref.md', '---\nsuperseded_by: .\n---\n\nROOT-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'ROOT-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/root-ref\.md → \.（目标不是文件）/);

    write(repo, 'docs/array-ref.md', '---\nsuperseded_by: ["docs/current.md"]\n---\n\nARRAY-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'ARRAY-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/array-ref\.md（superseded_by 不是字符串）/);
    write(repo, 'docs/object-ref.md', '---\nsuperseded_by: {"toString": null}\n---\n\nOBJECT-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'OBJECT-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/object-ref\.md（superseded_by 不是字符串）/);
    write(repo, 'docs/number-ref.md', '---\nsuperseded_by: 123\n---\n\nNUMBER-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'NUMBER-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/number-ref\.md（superseded_by 不是字符串）/);
    write(repo, 'docs/null-status-ref.md', '---\nstatus: superseded\nsuperseded_by:\n---\n\nNULL-STATUS-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'NULL-STATUS-REF-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/null-status-ref\.md（标记为 superseded 但缺 superseded_by）/);
    write(repo, 'docs/null-ref.md', '---\nsuperseded_by: null\n---\n\nNULL-REF-NEEDLE\n');
    r = runTrail(repo, ['recall', 'NULL-REF-NEEDLE']);
    assert.doesNotMatch(r.stdout, /已取代/);
    const deepArray = `${'['.repeat(6000)}"docs/current.md"${']'.repeat(6000)}`;
    write(repo, 'docs/deep-ref.md', `---\nsuperseded_by: ${deepArray}\n---\n\nDEEP-REF-NEEDLE\n`);
    r = runTrail(repo, ['recall', 'DEEP-REF-NEEDLE']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已取代关系异常：docs\/deep-ref\.md/);

    write(repo, 'docs/multi-old.md', '---\nsuperseded_by: docs/current.md\n---\nMULTI-LINEAGE-NEEDLE one\nMULTI-LINEAGE-NEEDLE two\n');
    r = runTrail(repo, ['recall', 'MULTI-LINEAGE-NEEDLE']);
    assert.equal((r.stdout.match(/^已取代：/gm) || []).length, 1);
    assert.equal((r.stdout.match(/^docs\/multi-old\.md:/gm) || []).length, 2);

    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-recall-outside-'));
    const outsideFile = path.join(outsideDir, 'outside.md');
    fs.writeFileSync(outsideFile, 'OUTSIDE-SYMLINK-CONTENT\n');
    const fileAlias = path.join(repo, 'docs', 'alias-current.md');
    fs.symlinkSync(outsideFile, fileAlias, 'file');
    symlinks.push(fileAlias);
    write(repo, 'docs/escape-to-outside-current.md', '---\nsuperseded_by: docs/alias-current.md\n---\n\nLINK-ESCAPE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'LINK-ESCAPE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/escape-to-outside-current\.md → docs\/alias-current\.md（目标在仓库外）/);
    const dirAlias = path.join(repo, 'docs', 'alias-dir');
    fs.symlinkSync(outsideDir, dirAlias, process.platform === 'win32' ? 'junction' : 'dir');
    symlinks.push(dirAlias);
    write(repo, 'docs/escape-to-outside-dir.md', '---\nsuperseded_by: docs/alias-dir\n---\n\nDIR-ESCAPE-NEEDLE\n');
    r = runTrail(repo, ['recall', 'DIR-ESCAPE-NEEDLE']);
    assert.match(r.stdout, /已取代关系异常：docs\/escape-to-outside-dir\.md → docs\/alias-dir（目标在仓库外）/);

    write(repo, 'docs/body-mention.md', '# Body\nsuperseded_by: docs/current.md\n\nBODY-MENTION-NEEDLE\n');
    r = runTrail(repo, ['recall', 'BODY-MENTION-NEEDLE']);
    assert.doesNotMatch(r.stdout, /已取代/);

    const needle = 'LIMIT-RECALL-NEEDLE';
    write(repo, 'docs/many.md', Array.from({ length: 6 }, (_, i) => `line ${i} ${needle}`).join('\n'));
    r = runTrail(repo, ['recall', needle, '--limit', '2']);
    assert.match(r.stdout, /找到 2 条/);
    assert.match(r.stdout, /达到 --limit 上限，可能还有更多/);
    r = runTrail(repo, ['recall', needle]);
    assert.match(r.stdout, /找到 3 条/);
    assert.doesNotMatch(r.stdout, /达到 --limit 上限/);
    r = runTrail(repo, ['recall', '--help']);
    assert.match(r.stdout, /status: superseded/);
    assert.match(r.stdout, /最多 5 跳/);
    assert.match(r.stdout, /已取代关系异常/);
    assert.match(r.stdout, /可能还有更多/);
    r = runTrail(repo, ['--help']);
    assert.match(r.stdout, /status: superseded \/ superseded_by/);
    assert.match(r.stdout, /最多 5 跳/);
  } finally {
    for (const link of symlinks) {
      try {
        fs.unlinkSync(link);
      } catch {
        try {
          fs.rmdirSync(link);
        } catch {
          /* cleanup(repo) 兜底 */
        }
      }
    }
    if (outsideDir) fs.rmSync(outsideDir, { recursive: true, force: true });
    cleanup(repo);
  }
});
