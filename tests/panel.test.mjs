import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  KIT,
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runNode,
  git,
  exists,
  read,
  write,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeReview,
  cleanEnv,
} from './helpers.mjs';

const BIN = path.join(KIT, 'bin', 'trail.mjs');
const REQUIRED_FIELDS = ['id', 'title', 'repo', 'repoPath', 'tier', 'stage', 'status', 'approved', 'next', 'check', 'review', 'evidence'];

function panelJson(repo, args = [], opts = {}) {
  const r = runTrail(repo, ['panel', '--json', ...args], { allowFail: Boolean(opts.allowFail), ...opts });
  let data = null;
  try {
    data = JSON.parse(r.stdout);
  } catch {
    data = null;
  }
  return { r, data };
}

function taskById(data, id) {
  return data.tasks.filter((t) => t.id === id);
}

function withReviewAlways(repo) {
  const file = path.join(repo, '.trail', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.review = { ...(cfg.review || {}), mode: 'always' };
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'chore: require review in fixture']);
}

function snapshotTree(root) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(root, ...relDir.split('/')) : root;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(root, ...relPath.split('/'));
      if (ent.isDirectory()) {
        out[relPath] = { type: 'dir' };
        stack.push(relPath);
      } else if (ent.isFile()) {
        out[relPath] = {
          type: 'file',
          size: fs.statSync(abs).size,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'),
        };
      }
    }
  }
  return out;
}

/**
 * 就绪重试的 HTTP 请求：仍保留超时与功能断言，但不再用过紧的 8 秒单次超时。
 * 面板进程在并行负载下可能稍晚接受连接，或第一次请求在连接建立前失败；
 * 对连接类/超时类错误按小退避重试，直到 timeoutMs 总预算耗尽才失败。
 * 明确的 HTTP 响应（2xx/4xx/5xx）不重试，直接返回。
 */
function httpRequest(url, { method = 'GET', timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      let settled = false;
      const remaining = Math.max(500, deadline - Date.now());
      const req = http.request(url, { method, timeout: remaining }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', onError);
      });
      const onError = (err) => {
        if (settled) return;
        const transient = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN'].includes(err && err.code) || /超时/.test(String(err && err.message));
        const left = deadline - Date.now();
        if (transient && left > 250 && n < 12) {
          setTimeout(() => attempt(n + 1), Math.min(200 + n * 150, 600));
          return;
        }
        settled = true;
        reject(err);
      };
      req.on('timeout', () => req.destroy(new Error('HTTP 请求超时')));
      req.on('error', onError);
      req.end();
    };
    attempt(1);
  });
}

function startPanelProcess(repo, args) {
  const child = spawn(process.execPath, [path.join(repo, '.trail', 'trail.mjs'), 'panel', ...args], {
    cwd: repo,
    env: cleanEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const urlPromise = new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`panel 未在 20s 内打印访问地址\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 20000);
    const check = () => {
      if (settled) return;
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        settled = true;
        clearTimeout(timer);
        resolve({ url: m[0], port: Number(m[1]) });
      }
    };
    child.stdout.on('data', (d) => {
      stdout += d;
      check();
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`panel 提前退出 code=${code} signal=${signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
    check();
  });
  return { child, urlPromise, stdout: () => stdout, stderr: () => stderr };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
}

function embeddedData(html) {
  const m = html.match(/<script type="application\/json" id="panel-data">([\s\S]*?)<\/script>/);
  assert.ok(m, 'HTML 应包含可解析的 panel-data JSON');
  return JSON.parse(m[1]);
}

test('AC-1 panel --json：空仓库可解析；任务在 think/wait/build/check/review/finish 各阶段字段齐全', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });

    let { r, data } = panelJson(repo);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(data, `--json 应只输出一份可解析 JSON：${r.stdout}`);
    assert.deepEqual(data.tasks, []);
    assert.equal(data.summary.total, 0);
    assert.equal(data.summary.active, 0);
    assert.equal(data.summary.archived, 0);
    assert.ok(Array.isArray(data.repos) && data.repos.length === 1);
    assert.equal(data.repos[0].available, true);

    const title = '面板状态 <flow> & "quote"';
    let step = runTrail(repo, ['new', 'panel-state', '--title', title]);
    assert.equal(step.status, 0, step.stdout + step.stderr);
    const id = activeTaskId(repo);

    const expectTask = (label) => {
      const out = panelJson(repo);
      assert.equal(out.r.status, 0, out.r.stderr);
      assert.equal(out.r.stderr, '', `${label} 的 --json 不应向 stderr 追加内容`);
      assert.ok(out.data, `${label} 的 --json 只能输出一份可解析 JSON：${out.r.stdout}`);
      assert.equal(out.data.tasks.length, 1, label);
      const t = out.data.tasks[0];
      for (const field of REQUIRED_FIELDS) assert.ok(field in t, `${label} 缺少字段 ${field}`);
      assert.equal(t.id, id, label);
      assert.equal(t.title, title, label);
      assert.equal(t.repo, path.basename(repo), label);
      assert.equal(t.repoPath, path.resolve(repo), label);
      assert.equal(t.tier, 'standard', label);
      assert.equal(t.status, 'active', label);
      for (const g of ['approved', 'next', 'check', 'review', 'evidence']) {
        assert.ok(t[g] && typeof t[g] === 'object', `${label} 的 ${g} 应是对象`);
      }
      assert.equal(out.data.summary.total, 1, label);
      assert.equal(out.data.summary.active, 1, label);
      assert.equal(out.data.summary.archived, 0, label);
      return t;
    };

    // think：新任务、材料未就绪
    let t = expectTask('new');
    assert.equal(t.stage, 'think');
    assert.equal(t.next.action, 'trail-think');
    assert.equal(t.state, 'think');
    assert.equal(t.approved.ok, false);
    assert.equal(t.approved.at, null);
    assert.equal(t.check.ok, false);
    assert.equal(t.evidence.ok, false);
    assert.equal(t.review.required, false);
    assert.equal(t.stale, false);

    // wait-approval：brief 就绪但未批准
    writeBrief(repo, id);
    t = expectTask('brief');
    assert.equal(t.next.action, 'wait-approval');
    assert.equal(t.state, 'wait');
    assert.equal(t.approved.ok, false);
    assert.equal(t.approved.at, null);

    // build：批准后进入实现
    step = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    assert.equal(step.status, 0, step.stdout + step.stderr);
    t = expectTask('approved');
    assert.equal(t.stage, 'build');
    assert.equal(t.next.action, 'trail-build');
    assert.equal(t.state, 'running');
    assert.equal(t.approved.ok, true);
    assert.ok(t.approved.at);
    assert.ok(t.staleReasons.length === 0);

    // check：代码改动 + 验证后，检查报告未写
    write(repo, 'src/app.js', 'const answer = 42;\n');
    withReviewAlways(repo);
    step = runTrail(repo, ['verify']);
    assert.equal(step.status, 0, step.stdout + step.stderr);
    step = runTrail(repo, ['checkpoint', id, '--stage', 'check', '--next', '等待检查']);
    assert.equal(step.status, 0, step.stdout + step.stderr);
    t = expectTask('verify');
    assert.equal(t.next.action, 'trail-check');
    assert.equal(t.state, 'check');
    assert.equal(t.check.ok, false);
    assert.equal(t.evidence.ok, true);
    assert.equal(t.evidence.run, 1);
    assert.equal(t.evidence.result, 'pass');
    assert.equal(t.review.required, true);
    assert.equal(t.review.ok, false);
    assert.equal(t.review.text, '待评审');

    // review：检查通过并绑定证据，评审尚未完成
    writeCheck(repo, id);
    t = expectTask('checked');
    assert.equal(t.next.action, 'trail-review');
    assert.equal(t.state, 'review');
    assert.equal(t.check.ok, true);
    assert.match(t.check.text, /AC 2\/2/);
    assert.match(t.check.text, /Run 1/);
    assert.equal(t.review.ok, false);
    assert.equal(t.review.state, 'needed');

    // finish：评审通过并绑定当前目标
    writeReview(repo, id);
    t = expectTask('reviewed');
    assert.equal(t.next.action, 'trail-finish');
    assert.equal(t.state, 'finish');
    assert.equal(t.review.ok, true);
    assert.equal(t.review.verdict, 'pass');
    assert.equal(t.stale, false);
    assert.equal(t.review.stale, false);

    // 证据在检查后过期：面板应标出过期，而不是继续报通过。
    write(repo, 'src/app.js', 'const answer = 43;\n');
    t = expectTask('edited-after-verify');
    assert.equal(t.evidence.ok, false);
    assert.equal(t.evidence.stale, true);
    assert.equal(t.check.stale, true);
    assert.equal(t.stale, true);
    assert.ok(t.staleReasons.some((x) => /证据|检查/.test(x)));
  } finally {
    cleanup(repo);
  }
});

test('AC-2 多仓库 + worktree + 归档旧任务 + 损坏条目 + 索引管理', async () => {
  const repoA = makeRepo();
  const repoBRaw = makeRepo();
  const repoB = path.join(os.tmpdir(), `trail-panel 仓库 ${process.pid}-${Date.now()}`);
  fs.renameSync(repoBRaw, repoB);
  const idxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-panel-index-'));
  const idx = path.join(idxDir, 'panel-repos.json');
  let child = null;
  try {
    installRepo(repoA, { extra: ['--dsh', '--zcode'] });
    installRepo(repoB, { extra: ['--dsh', '--zcode'] });

    // 两个仓库里同名任务 ID（同一天同一 slug）。
    let r = runTrail(repoA, ['new', 'dup-task', '--title', '仓库A 同名任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idA = activeTaskId(repoA);
    writeBrief(repoA, idA);
    r = runTrail(repoB, ['new', 'dup-task', '--title', '仓库B 同名任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idB = activeTaskId(repoB);
    writeBrief(repoB, idB);
    assert.equal(idA, idB, '夹具应制造跨仓库同名任务 ID');

    // 已注册 linked worktree（主工作树之外的工作区）里的活跃任务。
    const wtDir = path.join(repoA, '.trail', 'worktrees', 'panel-wt');
    git(repoA, ['worktree', 'add', '-b', 'panel-wt-branch', wtDir, 'HEAD']);
    write(
      repoA,
      '.trail/worktrees/panel-wt/.trail/tasks/wt-task/state.md',
      '---\nid: "wt-task"\ntitle: "工作树任务"\ntier: "standard"\nstage: "think"\nstatus: "active"\ncreated: "2026-12-28T11:00:00+08:00"\nupdated: "2026-12-28T11:00:00+08:00"\napproved_at: null\napproved_note: ""\nnext: "补简报"\nblockers: ""\nfinished_at: null\n---\n\n# 状态：工作树任务\n',
    );

    // 旧归档任务：缺 approved_at，没有任何 gate 文件。
    write(
      repoA,
      '.trail/archive/2026-12/2026-12-01-old-task/state.md',
      '---\nid: "2026-12-01-old-task"\ntitle: "旧归档任务"\ntier: "standard"\nstage: "done"\nstatus: "archived"\ncreated: "2026-12-01T09:00:00+08:00"\nupdated: "2026-12-01T10:00:00+08:00"\nfinished_at: "2026-12-01T10:00:00+08:00"\n---\n\n# 状态：旧归档任务\n',
    );
    write(
      repoB,
      '.trail/archive/2026-11/2026-11-02-old-b/state.md',
      '---\nid: "2026-11-02-old-b"\ntitle: "仓库B 旧归档"\ntier: "deep"\nstage: "done"\nstatus: "archived"\ncreated: "2026-11-02T09:00:00+08:00"\nupdated: "2026-11-02T10:00:00+08:00"\nfinished_at: "2026-11-02T10:00:00+08:00"\n---\n\n# 状态：仓库B 旧归档\n',
    );

    // 损坏/不可读条目：缺 state.md、state.md 是目录。
    fs.mkdirSync(path.join(repoA, '.trail', 'tasks', 'no-state-file'), { recursive: true });
    fs.mkdirSync(path.join(repoA, '.trail', 'tasks', 'broken-state', 'state.md'), { recursive: true });
    fs.mkdirSync(path.join(repoA, '.trail', 'archive', '2026-12', 'broken-archive', 'state.md'), { recursive: true });
    fs.mkdirSync(path.join(repoB, '.trail', 'tasks', 'broken-b', 'state.md'), { recursive: true });

    // 默认（当前仓库）应包含主工作树任务、worktree 任务和归档任务，并跳过损坏条目。
    let out = panelJson(repoA);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.ok(out.data, out.r.stdout);
    assert.equal(taskById(out.data, idA).length, 1);
    assert.equal(taskById(out.data, 'wt-task').length, 1);
    const wtTask = taskById(out.data, 'wt-task')[0];
    assert.equal(wtTask.status, 'active');
    assert.equal(wtTask.state, 'think');
    assert.match(wtTask.workspace, /panel-wt/);
    assert.equal(wtTask.workspacePath, path.resolve(wtDir));
    const oldTask = taskById(out.data, '2026-12-01-old-task')[0];
    assert.ok(oldTask, '应包含旧归档任务');
    assert.equal(oldTask.status, 'archived');
    assert.equal(oldTask.stage, 'done');
    assert.equal(oldTask.state, 'done');
    assert.equal(oldTask.stateLabel, '已完成');
    assert.equal(oldTask.next.action, 'done');
    assert.equal(oldTask.next.label, '已完成');
    assert.equal(oldTask.nextText, '已完成');
    assert.equal(oldTask.approved.at, null);
    assert.equal(oldTask.check.ok, null, '旧归档缺检查文件不应崩或报失败');
    assert.equal(oldTask.review.ok, null);
    assert.equal(oldTask.evidence.ok, null);
    assert.equal(oldTask.stale, false);
    assert.equal(out.data.summary.active, 2, '活跃：主工作树 + worktree');
    assert.equal(out.data.summary.archived, 1);
    assert.equal(out.data.summary.total, out.data.tasks.length);
    assert.ok(out.data.skippedCount >= 3, `应记录跳过数量，实际 ${out.data.skippedCount}`);
    assert.ok(out.data.skipped.every((s) => s.path && s.reason && s.kind === 'task'));
    assert.ok(out.data.skipped.some((s) => /broken-state/.test(s.path)));
    assert.ok(out.data.skipped.some((s) => /no-state-file/.test(s.path)));
    assert.ok(out.data.skipped.some((s) => /broken-archive/.test(s.path)));
    assert.equal(typeof out.data.repos[0].taskCount, 'number');

    // 多仓库：--repos 可一次多个目录、可逗号分隔、可重复；重名仓库路径都能区分。
    out = panelJson(repoA, ['--repos', repoA, repoB]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.ok(out.data, out.r.stdout);
    const dupTasks = taskById(out.data, idA);
    assert.equal(dupTasks.length, 2, '两个仓库的同名任务都应保留');
    assert.deepEqual(dupTasks.map((t) => t.repoPath).sort(), [path.resolve(repoA), path.resolve(repoB)].sort());
    assert.ok(dupTasks.some((t) => t.repoPath === path.resolve(repoB) && t.title === '仓库B 同名任务'));
    assert.ok(dupTasks.some((t) => t.repoPath === path.resolve(repoA) && t.title === '仓库A 同名任务'));
    assert.ok(taskById(out.data, '2026-11-02-old-b').length === 1);
    assert.ok(taskById(out.data, 'wt-task').length === 1, '跨仓库汇总仍读取已注册 worktree');
    assert.ok(out.data.skipped.some((s) => /broken-b/.test(s.path)), '跨仓库损坏条目也应跳过并记录');
    assert.equal(out.data.summary.archived, 2);
    assert.equal(out.data.summary.active, 3);
    assert.equal(out.data.repos.length, 2);
    assert.ok(out.data.repos.every((x) => x.available && x.sources.includes('repos')));

    out = panelJson(repoA, ['--repos', `${repoA},${repoB}`, '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.equal(out.data.repos.length, 2);
    assert.equal(taskById(out.data, idA).length, 2);
    out = panelJson(repoA, ['--repos', repoA, '--repos', repoB, '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.equal(out.data.repos.length, 2);

    // 不可用仓库逐个报告，其余继续。
    const missing = path.join(repoA, '不存在的仓库 目录');
    out = panelJson(repoA, ['--repos', missing, repoB]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.equal(out.data.repos[0].available, false);
    assert.ok(out.data.repos[0].error);
    assert.equal(out.data.repos[1].available, true);
    assert.ok(taskById(out.data, idB).length === 1);
    assert.ok(out.data.warnings.length > 0);

    // 索引文件缺失：--all-repos 返回空任务 + 提示，不崩。
    out = panelJson(repoA, ['--all-repos', '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.deepEqual(out.data.tasks, []);
    assert.equal(out.data.index.state, 'missing');
    assert.ok(out.data.warnings.length > 0);

    // --add-repo：相对路径按当前目录解析并存绝对路径；重复登记不重复。
    const relB = path.relative(repoA, repoB);
    r = runTrail(repoA, ['panel', '--add-repo', relB, '--index', idx]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(exists(idxDir, 'panel-repos.json'));
    let indexJson = JSON.parse(fs.readFileSync(idx, 'utf8'));
    assert.deepEqual(indexJson.repos, [path.resolve(repoB)]);
    r = runTrail(repoA, ['panel', '--add-repo', repoB, '--index', idx]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    indexJson = JSON.parse(fs.readFileSync(idx, 'utf8'));
    assert.equal(indexJson.repos.length, 1, '重复登记不应写入两份');
    r = runTrail(repoA, ['panel', '--add-repo', repoA, '--index', idx]);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    r = runTrail(repoA, ['panel', '--list-repos', '--json', '--index', idx]);
    assert.equal(r.status, 0, r.stderr);
    const listed = JSON.parse(r.stdout);
    assert.equal(listed.repos.length, 2);
    assert.deepEqual(listed.repos.map((x) => x.path).sort(), [path.resolve(repoA), path.resolve(repoB)].sort());
    assert.ok(listed.repos.every((x) => x.exists === true));

    // --all-repos 汇总索引全部仓库。
    out = panelJson(repoA, ['--all-repos', '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.ok(out.data, out.r.stdout);
    assert.equal(out.data.repos.length, 2);
    assert.equal(taskById(out.data, idA).length, 2);
    assert.ok(taskById(out.data, '2026-11-02-old-b').length === 1);
    assert.equal(out.data.index.state, 'ok');
    assert.ok(out.data.repos.every((x) => x.sources.includes('index')));
    assert.equal(out.data.summary.total, out.data.tasks.length);

    // 手工写索引：相对路径、重复登记、非法条目都按当前目录解析/去重/跳过。
    fs.writeFileSync(
      idx,
      `${JSON.stringify({ version: 1, repos: [relB, relB, 123, repoB] }, null, 2)}\n`,
      'utf8',
    );
    out = panelJson(repoA, ['--all-repos', '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.ok(out.data, out.r.stdout);
    assert.equal(out.data.repos.length, 1, '相对/绝对指向同一仓库时只算一次');
    assert.equal(out.data.repos[0].path, path.resolve(repoB));
    assert.equal(taskById(out.data, idB).length, 1, '同一仓库重复登记不应重复任务');
    assert.ok(taskById(out.data, '2026-11-02-old-b').length === 1);
    assert.equal(out.data.index.repoCount, 1);

    // 索引损坏：--all-repos 报告提示并继续（exit 0）；写操作拒绝覆盖损坏文件。
    fs.writeFileSync(idx, '{ broken json', 'utf8');
    out = panelJson(repoA, ['--all-repos', '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.deepEqual(out.data.tasks, []);
    assert.equal(out.data.index.state, 'corrupt');
    assert.ok(out.data.index.error);
    assert.ok(out.data.warnings.some((w) => /索引/.test(w)));
    r = runTrail(repoA, ['panel', '--add-repo', repoB, '--index', idx], { allowFail: true });
    assert.equal(r.status, 1, '损坏索引不应被静默覆盖');
    assert.match(r.stderr, /索引/);
    assert.equal(fs.readFileSync(idx, 'utf8'), '{ broken json', '损坏索引内容应保持原样');
    r = runTrail(repoA, ['panel', '--list-repos', '--index', idx], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /索引/);

    // 正常移除：只改索引文件，不碰业务仓库。
    // 先模拟用户修复损坏索引（删除后重建）；损坏时拒绝覆盖的行为已在上方断言。
    fs.rmSync(idx, { force: true });
    r = runTrail(repoA, ['panel', '--add-repo', repoA, '--index', idx]);
    assert.equal(r.status, 0, r.stderr);
    r = runTrail(repoA, ['panel', '--add-repo', repoB, '--index', idx]);
    assert.equal(r.status, 0, r.stderr);
    const snapA = snapshotTree(path.join(repoA, '.trail'));
    const snapB = snapshotTree(path.join(repoB, '.trail'));
    r = runTrail(repoA, ['panel', '--remove-repo', repoB, '--index', idx]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    indexJson = JSON.parse(fs.readFileSync(idx, 'utf8'));
    assert.deepEqual(indexJson.repos, [path.resolve(repoA)]);
    out = panelJson(repoA, ['--all-repos', '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.equal(out.data.repos.length, 1);
    assert.equal(out.data.repos[0].path, path.resolve(repoA));
    // 两个仓库的 dup-task ID 相同；移除 repoB 后 repoA 的同名任务仍保留，只应剩 repoA 那一条。
    assert.equal(taskById(out.data, idB).filter((t) => t.repoPath === path.resolve(repoB)).length, 0, '--remove-repo 后 repoB 的任务不再出现');
    assert.equal(taskById(out.data, '2026-11-02-old-b').length, 0, '--remove-repo 后 repoB 的归档任务不再出现');
    assert.ok(taskById(out.data, idA).length === 1);
    assert.equal(taskById(out.data, idA)[0].repoPath, path.resolve(repoA));
    assert.deepEqual(snapshotTree(path.join(repoA, '.trail')), snapA, '索引操作不应修改仓库 A 的 .trail');
    assert.deepEqual(snapshotTree(path.join(repoB, '.trail')), snapB, '索引操作不应修改仓库 B 的 .trail');
  } finally {
    await stopChild(child);
    cleanup(repoA);
    cleanup(repoB);
    cleanup(idxDir);
  }
});

test('AC-3 panel --port 0：只绑 127.0.0.1、返回可访问 HTML（转义、计数）、只读且不残留进程', async () => {
  const repo = makeRepo();
  let child = null;
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    assert.ok(exists(repo, '.trail/lib/panel.mjs'), '安装器应把新增的 .trail/lib/panel.mjs 一起装上');
    const manifest = JSON.parse(read(repo, '.trail/.install-manifest.json'));
    assert.ok(manifest.files['.trail/lib/panel.mjs'], '安装清单应登记 .trail/lib/panel.mjs');

    // 标题里含 HTML/引号，验证服务端与前端都转义；再加一个旧归档任务让汇总不是 1。
    const title = '注入 <script>window.__pwned=1</script> & "引号" 标题';
    let r = runTrail(repo, ['new', 'xss-state', '--title', title]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    write(
      repo,
      '.trail/archive/2026-12/2026-12-01-old-task/state.md',
      '---\nid: "2026-12-01-old-task"\ntitle: "旧归档"\ntier: "standard"\nstage: "done"\nstatus: "archived"\nfinished_at: "2026-12-01T10:00:00+08:00"\n---\n\n# 状态：旧归档\n',
    );

    const before = snapshotTree(path.join(repo, '.trail'));
    const proc = startPanelProcess(repo, ['--port', '0']);
    child = proc.child;
    const { url, port } = await proc.urlPromise;
    assert.ok(port > 0, `--port 0 应打印实际端口：${url}`);
    assert.equal(new URL(url).hostname, '127.0.0.1');
    assert.match(proc.stdout(), /127\.0\.0\.1:\d+/);
    assert.doesNotMatch(proc.stdout(), /0\.0\.0\.0/);

    const page = await httpRequest(url);
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-type']), /text\/html/i);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.ok(page.body.includes(id), 'HTML 应包含任务 ID');
    assert.ok(page.body.includes('旧归档'), 'HTML 应包含归档任务标题');
    assert.ok(page.body.includes('&lt;script&gt;window.__pwned=1&lt;/script&gt;'), '标题应做 HTML 转义');
    assert.ok(!page.body.includes('<script>window.__pwned=1</script>'), 'HTML 不得原样包含恶意标签');
    assert.ok(!page.body.includes('注入 <script>'), '标题不得原样进入 SSR HTML');

    const embedded = embeddedData(page.body);
    assert.equal(embedded.tasks.length, 2);
    assert.equal(embedded.summary.total, 2);
    assert.equal(embedded.summary.active, 1);
    assert.equal(embedded.summary.archived, 1);
    assert.equal(embedded.tasks.find((t) => t.id === id).title, title, '嵌入 JSON 应保留原文，由前端渲染时转义');
    assert.ok(page.body.includes('1 活跃 · 1 已完成'), 'HTML 应包含汇总计数');

    const again = await httpRequest(url);
    assert.equal(again.status, 200, '页面可刷新（再次 GET 仍返回 200）');
    assert.ok(again.body.includes('panel-data'));

    const post = await httpRequest(url, { method: 'POST' });
    assert.equal(post.status, 405, '不应提供写入接口');
    assert.match(String(post.headers.allow), /GET/);
    const notFound = await httpRequest(new URL('/no-such-path', url).toString());
    assert.equal(notFound.status, 404);

    // HEAD 也走只读。
    const head = await httpRequest(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');

    // 结束服务后进程退出、端口不再可连。
    await stopChild(child);
    child = null;
    await assert.rejects(httpRequest(url, { timeoutMs: 2000 }), '命令结束后不应残留监听进程');

    // 只读快照：整个 .trail/ 内容（任务记录、证据、journal、NOW、owner）不得变化，也不生成 owner。
    assert.deepEqual(snapshotTree(path.join(repo, '.trail')), before, 'panel 不得修改 .trail/ 下任何文件');
    assert.equal(exists(repo, '.trail/.runtime/owners'), false, 'panel 不得生成 owner 文件');

    // 端口参数校验。
    r = runTrail(repo, ['panel', '--port', '70000'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--port/);
    r = runTrail(repo, ['panel', '--port', 'abc'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--port/);
  } finally {
    await stopChild(child);
    cleanup(repo);
  }
});

test('AC-4 帮助、全局 CLI 帮助与 README 都能查到 panel 用法与关键参数', () => {
  const trailHelp = runTrail(KIT, ['--help']).stdout;
  const binHelp = runNode([BIN, '--help'], { cwd: KIT }).stdout;
  const panelHelp = runTrail(KIT, ['panel', '--help']).stdout;
  const readme = read(KIT, 'README.md');
  for (const [label, text] of [
    ['.trail/trail.mjs --help', trailHelp],
    ['bin/trail.mjs --help', binHelp],
    ['panel --help', panelHelp],
    ['README', readme],
  ]) {
    assert.match(text, /\bpanel\b/, `${label} 应提到 panel`);
    for (const flag of ['--json', '--repos', '--all-repos', '--add-repo']) {
      assert.ok(text.includes(flag), `${label} 缺少 ${flag}`);
    }
  }
  for (const flag of ['--remove-repo', '--list-repos', '--port', '--index']) {
    assert.ok(trailHelp.includes(flag), `.trail/trail.mjs --help 缺少 ${flag}`);
    assert.ok(panelHelp.includes(flag), `panel --help 缺少 ${flag}`);
    assert.ok(readme.includes(flag), `README 缺少 ${flag}`);
  }
  assert.match(trailHelp, /127\.0\.0\.1/);
  assert.match(readme, /任务面板/);
  assert.match(readme, /panel\s+--json|`panel[^`]*--json/);
});

test('修复 Minor-1：把自己的 linked worktree 当 --repos 传入时归一到主仓，不重复、不误判当前工作区/过期', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    // 主仓建一个任务并走完验证 Run，确保“主仓当前工作树”有有效证据。
    let r = runTrail(repo, ['new', 'main-task', '--title', '主仓任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    r = runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 已注册 linked worktree 里放一个任务（结构上是一个独立工作区）。
    const wtDir = path.join(repo, '.trail', 'worktrees', 'panel-wt');
    git(repo, ['worktree', 'add', '-b', 'panel-wt-branch', wtDir, 'HEAD']);
    write(
      repo,
      '.trail/worktrees/panel-wt/.trail/tasks/wt-task/state.md',
      '---\nid: "wt-task"\ntitle: "工作树任务"\ntier: "standard"\nstage: "think"\nstatus: "active"\ncreated: "2026-12-28T11:00:00+08:00"\nupdated: "2026-12-28T11:00:00+08:00"\napproved_at: null\napproved_note: ""\nnext: "补简报"\nblockers: ""\nfinished_at: null\n---\n\n# 状态：工作树任务\n',
    );

    // 把 worktree 路径当作独立仓库传入：应归一到主仓（只出现一个仓库、不重复任务）。
    let out = panelJson(repo, ['--repos', wtDir]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.ok(out.data, out.r.stdout);
    assert.equal(out.data.repos.length, 1, 'worktree 应归一到主仓，不新增仓库');
    assert.equal(out.data.repos[0].path, path.resolve(repo));
    assert.equal(taskById(out.data, id).length, 1, '主仓任务不应重复');
    assert.equal(taskById(out.data, 'wt-task').length, 1, 'worktree 任务只出现一次');
    const mainTask = taskById(out.data, id)[0];
    assert.equal(mainTask.isCurrentWorkspace, true, '传入 worktree 时主仓任务仍应是当前工作区');
    assert.equal(mainTask.stale, false, '主仓任务不应被 worktree 代码指纹误判为过期');
    assert.equal(taskById(out.data, 'wt-task')[0].check.freshness, 'unchecked', 'worktree 任务不代算当前代码指纹');

    // 同时传主仓与自己的 worktree：只算一个仓库，不重复。
    out = panelJson(repo, ['--repos', repo, wtDir]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.equal(out.data.repos.length, 1);
    assert.equal(taskById(out.data, id).length, 1);
    assert.equal(taskById(out.data, 'wt-task').length, 1);

    // 索引里若登记了该 worktree，--all-repos 也同样归一。
    const idx = path.join(repo, '.trail', 'panel-index.json');
    r = runTrail(repo, ['panel', '--add-repo', wtDir, '--index', idx]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    out = panelJson(repo, ['--all-repos', '--index', idx]);
    assert.equal(out.r.status, 0, out.r.stderr);
    assert.equal(out.data.repos.length, 1);
    assert.equal(out.data.repos[0].path, path.resolve(repo));
    assert.equal(taskById(out.data, 'wt-task').length, 1);
  } finally {
    cleanup(repo);
  }
});

test('修复 Minor-3：多值选项后的 -h 不被吞作值，显示帮助', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    for (const args of [
      ['panel', '--json', '--repos', '.', '-h'],
      ['panel', '--repos', '.', '--all-repos', '-h'],
      ['panel', '--json', '--add-repo', '.', '-h'],
      ['panel', '-h'],
    ]) {
      const r = runTrail(repo, args, { allowFail: true });
      assert.equal(r.status, 0, `${args.join(' ')} 应正常显示帮助：${r.stderr}`);
      assert.match(r.stdout, /用法：trail panel \[选项\]/, `${args.join(' ')} 应输出 panel 帮助`);
      assert.doesNotMatch(r.stdout, /^\s*\{/, `${args.join(' ')} 不应输出 JSON`);
    }
    // 正常的 --repos + --json 仍工作。
    const ok = runTrail(repo, ['panel', '--json', '--repos', '.']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(JSON.parse(ok.stdout).tasks.length >= 0);
  } finally {
    cleanup(repo);
  }
});

test('修复 Minor-2：全局 bin 在项目子目录运行时，panel 相对路径按用户当前目录解析', () => {
  const repo = makeRepo();
  const otherRaw = makeRepo();
  const other = path.join(os.tmpdir(), `trail-panel-bin-other ${process.pid}-${Date.now()}`);
  fs.renameSync(otherRaw, other);
  const idxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-panel-bin-idx-'));
  const idx = path.join(idxDir, 'index.json');
  try {
    // 先安装项目，再把测试仓库自身作为“另一个仓库”装好（两个仓库都有 panel 命令与 .trail）。
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    installRepo(other, { extra: ['--dsh', '--zcode'] });
    const sub = path.join(repo, 'tests');
    fs.mkdirSync(sub, { recursive: true });

    // 在 repo/tests 下用全局入口：--repos .. 应按 tests 的父目录（repo 本身）解析。
    let r = runNode([BIN, 'panel', '--json', '--repos', '..'], { cwd: sub, allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let data = JSON.parse(r.stdout);
    assert.equal(data.repos.length, 1, `应解析出 1 个仓库：${r.stdout.slice(0, 300)}`);
    assert.equal(data.repos[0].available, true);
    assert.equal(path.resolve(data.repos[0].path).toLowerCase(), path.resolve(repo).toLowerCase());

    // 相对路径含两级：--add-repo ../test-rel 在子目录下按用户当前目录解析。
    const relDir = path.join(repo, 'rel-repo');
    fs.mkdirSync(path.join(relDir, '.trail'), { recursive: true });
    r = runNode([BIN, 'panel', '--add-repo', '../rel-repo', '--index', idx], { cwd: sub, allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const listed = JSON.parse(fs.readFileSync(idx, 'utf8'));
    assert.equal(path.resolve(listed.repos[0]).toLowerCase(), path.resolve(relDir).toLowerCase());

    // --index 相对路径也按用户当前目录解析。
    r = runNode([BIN, 'panel', '--json', '--repos', '..', '--index', '../rel-index.json'], { cwd: sub, allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    data = JSON.parse(r.stdout);
    assert.equal(path.resolve(data.index.path).toLowerCase(), path.resolve(repo, 'rel-index.json').toLowerCase());
  } finally {
    cleanup(repo);
    cleanup(other);
    cleanup(idxDir);
  }
});
