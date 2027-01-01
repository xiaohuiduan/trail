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

test('git commit 失败：记录已归档/journal 已写、HEAD 未变，移除 hook 后手动提交成功', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const id = prepareApprovedStandard(repo);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    const headBefore = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    const hookFile = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.writeFileSync(hookFile, '#!/bin/sh\necho "blocked by trail test hook" >&2\nexit 1\n', 'utf8');
    try {
      fs.chmodSync(hookFile, 0o755);
    } catch {
      /* Windows 上由 Git 自带 sh 执行 hook，chmod 不是必需 */
    }

    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /git commit 失败（记录已写入，但尚未提交）/);
    assert.match(r.stderr, /blocked by trail test hook/);
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, '提交失败不应改变 HEAD');

    const hintMatch = r.stderr.match(/可修正后手动执行 ([^\r\n]+)/);
    assert.ok(hintMatch, `错误应给出手动提交命令：${r.stderr}`);
    const hint = hintMatch[1].trim();
    assert.match(
      hint,
      /^git add -A && git rm -r --cached --ignore-unmatch -q -- \.trail\/\.runtime \.trail\/NOW\.md && git commit -F \.trail\/\.tmp\/trail-commit-msg-\d+-\d+\.txt$/,
    );
    const messageFile = hint.replace(/^.* -F /, '');
    const messageAbs = path.join(repo, ...messageFile.split('/'));
    assert.equal(fs.existsSync(messageAbs), true, '提示里的消息文件应存在');
    assert.match(fs.readFileSync(messageAbs, 'utf8'), new RegExp(`\\[${id}\\]`));

    const archived = findTaskDir(repo, id);
    assert.ok(archived && archived.includes(`${path.sep}archive${path.sep}`), '任务在 commit 前已归档');
    assert.equal(exists(repo, `.trail/tasks/${id}`), false);
    assert.match(fs.readFileSync(path.join(archived, 'state.md'), 'utf8'), /status: "archived"/);
    assert.match(fs.readFileSync(journalPath(repo), 'utf8'), new RegExp(id));
    assert.match(git(repo, ['status', '--porcelain']).stdout, /src\/app\.js/);

    fs.unlinkSync(hookFile);
    // 直接执行错误提示给出的命令，验证它真实可用；-F 消息文件避免在 shell 双引号里展开消息内容。
    const exec = spawnSync(hint, { cwd: repo, shell: true, encoding: 'utf8', windowsHide: true });
    assert.equal(exec.status, 0, `${hint}\n${exec.stdout}\n${exec.stderr}`);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
    assert.equal(git(repo, ['log', '-1', '--format=%s']).stdout.trim(), `chore: 演示任务 [${id}]`);
  } finally {
    cleanup(repo);
  }
});
