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

test('四道硬门：未批准 / 缺 AC / 证据过期 / 记录占位 都会被拒绝；--force 留痕', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'gate-demo', '--title', '硬门演示']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 只跑单项检查不构成收尾证据：最新证据必须覆盖 config.checks 的全部检查
    r = runTrail(repo, ['verify', '--name', 'test']);
    assert.equal(r.status, 0, r.stderr);
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /尚未记录用户批准/);
    assert.match(r.stderr, /没有覆盖全部配置的检查（缺少 type-check）/);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);

    // 1) 未批准
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /收尾被拒绝/);
    assert.match(r.stderr, /尚未记录用户批准/);
    assert.ok(findTaskDir(repo, id) && !findTaskDir(repo, id).includes(`${path.sep}archive${path.sep}`));

    // 有活跃任务时 Quick 必须拒绝，避免把任务改动混进 Quick 提交
    r = runTrail(repo, ['close', '--quick', '--title', 'x', '--why', 'y', '--what', 'z', '--verify', 'ok'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /有活跃任务/);
    assert.equal(exists(repo, '.trail/journal'), true);
    assert.equal(fs.readdirSync(path.join(repo, '.trail', 'journal')).length, 0);

    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);

    // 2) check 缺少 AC-2
    writeCheck(repo, id, { rows: [['AC-1', 'pass', 'answer = 42']] });
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /缺少 AC-2 的逐条结果/);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'tasks', id)), '被拒绝时不应归档');

    // 3) verify 后改代码 → 证据过期
    writeCheck(repo, id);
    write(repo, 'src/app.js', 'const answer = 43;\n');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /证据已过期/);
    // 重验后恢复；顺便验证「最近一次验证」是判定依据
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stderr);
    // 新证据 Run 4：检查回执必须同步更新，后续只剩 decisions 占位这一项缺口。
    writeCheck(repo, id);
    // 3b) 改 .trail/config.json（检查命令）→ 配置纳入指纹，旧证据立即过期
    const cfgFile = path.join(repo, '.trail', 'config.json');
    const originalCfg = fs.readFileSync(cfgFile, 'utf8');
    const modifiedCfg = JSON.parse(originalCfg);
    modifiedCfg.checks[0].cmd = `${modifiedCfg.checks[0].cmd} && true`;
    fs.writeFileSync(cfgFile, `${JSON.stringify(modifiedCfg, null, 2)}\n`);
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1, 'changing .trail/config.json checks must expire evidence');
    assert.match(r.stderr, /证据已过期/);
    fs.writeFileSync(cfgFile, originalCfg);
    writeDecisions(repo, id, '<!-- trail:placeholder -->\n（待填写：没有就写「无」，有就写 D1…）\n');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /decisions\.md 仍未填写/);

    // 4) decisions 仍有占位 → 被拒；--force 不给 reason 仍被拒
    r = runTrail(repo, ['close', id, '--force'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--force 必须同时给 --reason/);
    assert.ok(fs.existsSync(path.join(repo, '.trail', 'tasks', id)));

    // --force --reason：收尾成功并留痕
    r = runTrail(repo, ['close', id, '--force', '--reason', '用户同意先收尾，决策随后补']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /--force：将越过 1 项硬门/);
    assert.match(r.stdout, /本次收尾带 --force/);
    const archived = findTaskDir(repo, id);
    assert.ok(archived.includes(`${path.sep}archive${path.sep}`));
    const state = fs.readFileSync(path.join(archived, 'state.md'), 'utf8');
    assert.match(state, /forced: true/);
    assert.match(state, /forced_reason: "用户同意先收尾，决策随后补"/);
    assert.match(state, /forced_gaps: \[/);
    const journal = fs.readFileSync(journalPath(repo), 'utf8');
    assert.match(journal, /forced：是 — 用户同意先收尾，决策随后补/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');
  } finally {
    cleanup(repo);
  }
});
