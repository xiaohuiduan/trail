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

test('EXDEV 回退：movePath 逐文件复制保留空目录；中途失败清理目标且源完整', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-move-'));
  try {
    const src = path.join(root, 'src');
    fs.mkdirSync(path.join(src, 'nested', 'empty'), { recursive: true });
    fs.writeFileSync(path.join(src, 'a.txt'), 'A', 'utf8');
    fs.writeFileSync(path.join(src, 'nested', 'b.txt'), 'B', 'utf8');
    const dest = path.join(root, 'dest');
    const exdev = () => {
      const err = new Error('simulated EXDEV');
      err.code = 'EXDEV';
      throw err;
    };
    let copies = 0;
    movePath(src, dest, {
      renameSync: exdev,
      copyFileSync: (s, d, flags) => {
        copies += 1;
        fs.copyFileSync(s, d, flags);
      },
    });
    assert.equal(copies, 2, '两个普通文件都应逐文件复制');
    assert.equal(fs.existsSync(src), false, '复制完成后源应移除');
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'A');
    assert.equal(fs.readFileSync(path.join(dest, 'nested', 'b.txt'), 'utf8'), 'B');
    assert.equal(fs.statSync(path.join(dest, 'nested', 'empty')).isDirectory(), true, '空目录应保留');

    // 中途复制失败：目标与已复制的半成品应清理，源完整保留。
    const src2 = path.join(root, 'src2');
    fs.mkdirSync(path.join(src2, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(src2, 'a.txt'), 'A2', 'utf8');
    fs.writeFileSync(path.join(src2, 'nested', 'b.txt'), 'B2', 'utf8');
    const dest2 = path.join(root, 'dest2');
    let calls = 0;
    assert.throws(
      () =>
        movePath(src2, dest2, {
          renameSync: exdev,
          copyFileSync: (s, d, flags) => {
            calls += 1;
            if (calls === 2) {
              const err = new Error('simulated EIO');
              err.code = 'EIO';
              throw err;
            }
            fs.copyFileSync(s, d, flags);
          },
        }),
      /simulated EIO/,
    );
    assert.equal(calls, 2);
    assert.equal(fs.existsSync(dest2), false, '失败后应清理整个目标');
    assert.equal(fs.readFileSync(path.join(src2, 'a.txt'), 'utf8'), 'A2');
    assert.equal(fs.readFileSync(path.join(src2, 'nested', 'b.txt'), 'utf8'), 'B2');

    // 顶层普通文件也可走回退；目标已存在时拒绝且不删除已有目标。
    const src3 = path.join(root, 'single.txt');
    const dest3 = path.join(root, 'single-moved.txt');
    fs.writeFileSync(src3, 'S', 'utf8');
    movePath(src3, dest3, { renameSync: exdev });
    assert.equal(fs.readFileSync(dest3, 'utf8'), 'S');
    assert.equal(fs.existsSync(src3), false);
    const occupied = path.join(root, 'occupied');
    fs.mkdirSync(occupied);
    fs.writeFileSync(path.join(occupied, 'keep.txt'), 'KEEP', 'utf8');
    assert.throws(() => movePath(src2, occupied, { renameSync: exdev }), /目标已存在/);
    assert.equal(fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8'), 'KEEP', '已有目标不应被清理');
    assert.ok(fs.existsSync(path.join(src2, 'a.txt')), '被拒后源应保持完整');

    // 源删除失败：EXDEV 副本已完整落盘并先登记 MANIFEST；迁移失败后 restore 遇到仍在的源会冲突拒绝。
    const repo = makeTrellisRepo();
    try {
      const detection = detectTrellis(repo);
      const simExdev = () => {
        const err = new Error('simulated EXDEV');
        err.code = 'EXDEV';
        throw err;
      };
      let migErr = null;
      try {
        migrateTrellis(repo, detection, {
          moveOptions: {
            renameSync: simExdev,
            removeSync: () => {
              const err = new Error('simulated remove failure');
              err.code = 'EACCES';
              throw err;
            },
          },
        });
      } catch (err) {
        migErr = err;
      }
      assert.ok(migErr && /simulated remove failure/.test(migErr.message), '应抛出源删除失败');
      assert.ok(migErr.backupDir, '错误应携带备份目录');
      const mf = JSON.parse(fs.readFileSync(path.join(migErr.backupDir, 'MANIFEST.json'), 'utf8'));
      assert.equal(mf.status, 'failed');
      assert.ok(mf.moved.some((m) => m.from === '.trellis'), '副本落盘后、删源前应先登记 MANIFEST');
      assert.ok(fs.existsSync(path.join(migErr.backupDir, '.trellis', 'spec', 'backend', 'java-conventions.md')), '备份副本应完整');
      let restoreErr = null;
      try {
        restoreTrellis(repo, migErr.backupDir);
      } catch (err) {
        restoreErr = err;
      }
      assert.ok(restoreErr && /恢复被拒绝/.test(restoreErr.message), '源仍在时 restore 应冲突拒绝');
      assert.ok(fs.existsSync(path.join(repo, '.trellis', 'spec', 'backend', 'java-conventions.md')), '源文件不应被覆盖或删除');
    } finally {
      cleanup(repo);
    }

    // 迁移模块的运行时路径不再调用 fs.cpSync。
    const migrateSrc = fs.readFileSync(path.join(KIT, '.trail', 'lib', 'trellis-migrate.mjs'), 'utf8');
    assert.doesNotMatch(migrateSrc, /fs\.cpSync\s*\(/, '迁移模块不应再调用 fs.cpSync');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
