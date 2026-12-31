import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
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
} from './helpers.mjs';

const SA = { TRAIL_SESSION_ID: 'raw-session-A' };
const SB = { TRAIL_SESSION_ID: 'raw-session-B' };
const SC = { TRAIL_SESSION_ID: 'raw-session-C' };
const hash = (raw) => crypto.createHash('sha256').update(String(raw), 'utf8').digest('hex').slice(0, 16);
const short = (raw) => hash(raw).slice(0, 8);

function parseNext(stdout) {
  const pick = (re, label) => {
    const match = stdout.match(re);
    assert.ok(match, `trail next 输出缺少${label}：\n${stdout}`);
    return match[1].trim();
  };
  return {
    action: pick(/^下一步：([a-z-]+)\s*$/m, '“下一步”'),
    reason: pick(/^原因：(.+)$/m, '“原因”'),
    human: pick(/^需要人：(是|否)\s*$/m, '“需要人”'),
    consent: pick(/^收尾提交需用户同意：(是|否)\s*$/m, '“收尾提交需用户同意”'),
    stdout,
  };
}

function getNext(repo, env = {}) {
  const r = runTrail(repo, ['next'], { env });
  assert.equal(r.status, 0, r.stderr);
  return parseNext(r.stdout);
}

function hook(repo, event, env = {}) {
  const r = runNode([path.join(repo, '.trail', 'zcode-hook.mjs')], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: event, cwd: repo, session_id: 'payload-session-ignored' }),
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function hookText(repo, event, env = {}) {
  const raw = hook(repo, event, env);
  assert.ok(raw.trim(), 'hook 应有输出');
  const parsed = JSON.parse(raw);
  const text = parsed.hookSpecificOutput.additionalContext;
  assert.ok(text.length <= 2000, `hook 注入必须 ≤2000 字，实际 ${text.length}`);
  return text;
}

function snapshotTree(root) {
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

test('AC-1/AC-3 多工作区与会话：切换指针、归属标签、status/doctor/NOW/Hook 只读且不混淆任务', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    // 会话 A 在主根建任务 A；会话 B 用 --worktree 并行建任务 B。
    let r = runTrail(repo, ['new', 'local-a', '--title', '主根任务 A'], { env: SA });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idA = activeTaskId(repo);
    r = runTrail(repo, ['new', 'wt-b', '--title', '工作树任务 B', '--worktree'], { env: SB });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const wt = path.join(repo, '.trail', 'worktrees', 'wt-b');
    const wtRel = '.trail/worktrees/wt-b';
    const idB = activeTaskId(wt);
    const mainTaskDirs = fs
      .readdirSync(path.join(repo, '.trail', 'tasks'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    assert.deepEqual(mainTaskDirs, [idA], '主根仍只有任务 A');
    assert.ok(idB.endsWith('-wt-b'));

    // 一条更旧的归档任务：其他工作区的当前任务卡不展示它。
    write(
      repo,
      '.trail/archive/2026-12/2026-12-01-old/state.md',
      '---\nid: "2026-12-01-old"\ntitle: "旧任务"\ntier: "standard"\nstage: "done"\nstatus: "archived"\ncreated: "2026-12-01T09:00:00+08:00"\nupdated: "2026-12-01T10:00:00+08:00"\nfinished_at: "2026-12-01T10:00:00+08:00"\n---\n\n# 状态：旧任务\n',
    );
    write(repo, '.trail/archive/2026-12/2026-12-01-old/decisions.md', '# 决策\n\n- D1（2026-12-01）：旧任务的决策标记-OLD-DECISION\n');

    const beforeMain = snapshotTree(repo);
    const beforeWt = snapshotTree(wt);

    // 主根 NOW.md 由 worktree 写入命令刷新，列出全部活跃任务、目录与归属；不再跟踪。
    const now = read(repo, '.trail/NOW.md');
    assert.ok(now.includes(idA) && now.includes(idB), 'NOW 应列出 A 与 B');
    assert.ok(now.includes(wtRel), 'NOW 应包含 worktree 目录');
    assert.ok(now.includes(`会话 explicit:${short('raw-session-A')}`), 'NOW 应包含归属标签');
    assert.ok(now.includes(`会话 explicit:${short('raw-session-B')}`));
    assert.match(now, /不提交/);
    assert.equal(git(repo, ['ls-files', '--', '.trail/NOW.md']).stdout.trim(), '', 'NOW.md 不被跟踪');

    // status：同时列出 A、B、各自会话与目录（当前/其他工作区标记）。
    let status = runTrail(repo, ['status'], { env: SA });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /会话：explicit:[0-9a-f]{8}/);
    assert.match(status.stdout, /\[当前工作区\]/);
    assert.match(status.stdout, /\[其他工作区\]/);
    assert.ok(status.stdout.includes(idA) && status.stdout.includes(idB));
    assert.ok(status.stdout.includes(wtRel), 'status 应列出 worktree 目录');
    assert.match(status.stdout, /归属：本会话/);
    assert.ok(status.stdout.includes(`归属：其他会话 explicit:${short('raw-session-B')}`));
    assert.match(status.stdout, /提示：并行新任务用 node \.trail\/trail\.mjs new <slug> --title "<标题>" --worktree（目录和分支由 Trail 调用 Git 创建，不依赖宿主工具）/);
    status = runTrail(repo, ['status']);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /会话：未识别/);
    assert.ok(status.stdout.includes(`归属：其他会话 explicit:${short('raw-session-A')}`));
    assert.ok(status.stdout.includes(`归属：其他会话 explicit:${short('raw-session-B')}`));

    // doctor：多个工作区各有任务 = 正常，不当作问题。
    const doctor = runTrail(repo, ['doctor'], { env: SA });
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /活跃任务 — 2 个活跃任务分布在 2 个工作区（多工作区各有 1 个是正常并行/);
    assert.ok(doctor.stdout.includes(idA) && doctor.stdout.includes(idB) && doctor.stdout.includes(wtRel));
    assert.match(doctor.stdout, /doctor 通过/);
    assert.doesNotMatch(doctor.stdout, /同一工作区有多个活跃任务/);

    // next：两个工作区各自推进自己的任务；不把其他会话任务当作当前任务。
    let next = getNext(repo, SA);
    assert.equal(next.action, 'trail-think');
    assert.equal(next.taskId, undefined, 'formatNext 不含 taskId');
    next = getNext(wt, SB);
    assert.equal(next.action, 'trail-think');

    // 会话 B 在主根：本会话任务在别的工作区 → blocked 切换指针，带目录与 cd 命令。
    next = getNext(repo, SB);
    assert.equal(next.action, 'blocked', next.stdout);
    assert.equal(next.human, '是');
    assert.match(next.reason, new RegExp(`本会话在别的工作区拥有 1 个活跃任务：${idB}`));
    assert.ok(next.reason.includes(wtRel));
    assert.ok(next.reason.includes(`cd "${wt}"`));
    assert.match(next.reason, /主根不代它判定/);
    assert.ok(!next.reason.includes(`本会话在别的工作区拥有 1 个活跃任务：${idA}`));

    // 会话 A 在 worktree：指向主根任务 A。
    next = getNext(wt, SA);
    assert.equal(next.action, 'blocked');
    assert.ok(next.reason.includes(idA));
    assert.ok(next.reason.includes(`cd "${repo}"`));

    // 会话 C（不拥有任何任务）在主根：本地任务 A 属于 A → blocked，给出 claim 与 --worktree 具体提示。
    next = getNext(repo, SC);
    assert.equal(next.action, 'blocked');
    assert.ok(next.reason.includes(idA));
    assert.ok(next.reason.includes(`其他会话 explicit:${short('raw-session-A')}`));
    assert.ok(next.reason.includes(`claim ${idA} --takeover`));
    assert.ok(next.reason.includes(`node .trail/trail.mjs new <slug> --title "<标题>" --worktree`));
    assert.match(next.reason, /目录和分支由 Trail 调用 Git 创建/);
    assert.match(next.reason, /不需要当前 agent 工具内置的 worktree 功能/);

    // 未识别会话在主根同理被拒并提示设置 TRAIL_SESSION_ID / claim / --worktree。
    next = getNext(repo);
    assert.equal(next.action, 'blocked');
    assert.match(next.reason, /未识别会话/);
    assert.match(next.reason, /TRAIL_SESSION_ID/);
    assert.ok(next.reason.includes(`claim ${idA} --takeover`));
    assert.ok(next.reason.includes('--worktree'));

    // resume：主根会话 A 显示 A 为当前任务，B 只列在其他工作区，不作为当前任务。
    let resume = runTrail(repo, ['resume'], { env: SA });
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /会话：explicit:[0-9a-f]{8}/);
    assert.match(resume.stdout, /## 当前任务\n/);
    assert.ok(resume.stdout.includes(idA));
    assert.match(resume.stdout, /## 其他工作区活跃任务/);
    assert.ok(resume.stdout.includes(idB) && resume.stdout.includes(wtRel));
    assert.ok(resume.stdout.includes(`归属：其他会话 explicit:${short('raw-session-B')}`));
    assert.doesNotMatch(resume.stdout, /OLD-DECISION|## 上次完成|## 当前任务（其他工作区）/);

    // resume：主根会话 B 的当前任务是别的 worktree 的 B；只给标题/阶段/归属/目录/入口，不算指纹。
    resume = runTrail(repo, ['resume'], { env: SB });
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /## 当前任务（其他工作区）/);
    assert.match(resume.stdout, new RegExp(`- ${idB} · 工作树任务 B`));
    assert.ok(resume.stdout.includes(wtRel));
    assert.match(resume.stdout, /归属：本会话（explicit:[0-9a-f]{8}）/);
    assert.doesNotMatch(resume.stdout, /最近验证：/);
    assert.match(resume.stdout, /## 其他活跃任务/);
    assert.ok(resume.stdout.includes(idA));
    assert.doesNotMatch(resume.stdout, /OLD-DECISION|## 上次完成/);

    // resume：未识别会话不任选当前任务。
    resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.doesNotMatch(resume.stdout, /## 当前任务/);
    assert.match(resume.stdout, /未识别会话：设置 TRAIL_SESSION_ID/);
    assert.match(resume.stdout, /## 其他活跃任务/);
    assert.ok(resume.stdout.includes(idA) && resume.stdout.includes(idB));

    // resume：worktree 内会话 B 当前任务是本工作区的 B，A 只作为其他工作区任务列出。
    resume = runTrail(wt, ['resume'], { env: SB });
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /## 当前任务\n/);
    assert.ok(resume.stdout.includes(idB));
    assert.match(resume.stdout, /## 其他工作区活跃任务/);
    assert.ok(resume.stdout.includes(idA));
    assert.ok(resume.stdout.includes('目录 `.`'), '主根任务对其他工作区显示 `.`');

    // ZCode hooks：SessionStart 紧凑卡按会话归属；UserPromptSubmit 面包屑带动作、原因与提示；均 ≤2000 字。
    const startA = hookText(repo, 'SessionStart', SA);
    assert.match(startA, new RegExp(`会话：explicit:${short('raw-session-A')}`));
    assert.match(startA, /## 当前任务\n/);
    assert.ok(startA.includes(idA) && startA.includes(idB) && startA.includes(wtRel));
    assert.doesNotMatch(startA, /OLD-DECISION|## 上次完成/);
    const startB = hookText(repo, 'SessionStart', SB);
    assert.match(startB, /## 当前任务（其他工作区）/);
    assert.ok(startB.includes(idB) && startB.includes(wtRel));
    assert.match(startB, /其他活跃任务/);
    assert.ok(startB.includes(idA));
    const startAnon = hookText(repo, 'SessionStart');
    assert.match(startAnon, /未识别会话：设置 TRAIL_SESSION_ID/);
    assert.doesNotMatch(startAnon, /## 当前任务/);
    assert.match(startAnon, /其他活跃任务/);
    assert.ok(startAnon.includes(idA) && startAnon.includes(idB));
    // 本地任务被其他会话持有时，紧凑卡也要带 claim 与 --worktree 简短提示（不因 160 字截断丢失）。
    const startOccupied = hookText(repo, 'SessionStart', SC);
    assert.match(startOccupied, /提示：接管用 trail claim <id> --takeover；并行新任务用 --worktree（Trail 调 Git 建目录\/分支，不依赖宿主工具）/);
    assert.ok(startOccupied.includes(idA) && startOccupied.includes(idB));

    const crumbB = hookText(repo, 'UserPromptSubmit', SB);
    assert.ok(crumbB.startsWith(`[trail] 本会话任务 ${idB}`), crumbB);
    assert.match(crumbB, /建议：blocked（需要人）/);
    assert.ok(crumbB.includes(`cd "${wt}"`));
    const crumbC = hookText(repo, 'UserPromptSubmit', SC);
    assert.match(crumbC, /^\[trail\] 有 2 个活跃任务（不自动选）/);
    assert.match(crumbC, /建议：blocked（需要人）/);
    assert.match(crumbC, /--worktree/);
    assert.match(crumbC, /claim/);
    assert.ok(crumbC.includes(idA) && crumbC.includes(idB));
    const crumbAnon = hookText(repo, 'UserPromptSubmit');
    assert.match(crumbAnon, /^\[trail\] 有 2 个活跃任务（不自动选）/);
    assert.match(crumbAnon, /--worktree/);
    assert.match(crumbAnon, /Trail 调用 Git 建目录\/分支/);

    // 读命令与钩子均不修改主根、worktree 的任何文件。
    status = runTrail(repo, ['status'], { env: SB });
    assert.equal(status.status, 0);
    assert.deepEqual(snapshotTree(repo), beforeMain, '读命令/钩子不应改主根文件');
    assert.deepEqual(snapshotTree(wt), beforeWt, '读命令/钩子不应改 worktree 文件');
  } finally {
    cleanup(repo);
  }
});

test('AC-1/AC-3/AC-4 无会话身份的 worktree 多任务：next/resume/钩子列出不任选；同工作区双活跃仍 blocked', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    // 两个 worktree 各自建一个任务（未识别会话：不写 owner），主根没有本地活跃任务。
    const wtA = path.join(repo, '.trail', 'worktrees', 'alpha');
    const wtB = path.join(repo, '.trail', 'worktrees', 'beta');
    git(repo, ['worktree', 'add', '-b', 'trail/alpha', wtA, 'HEAD']);
    git(repo, ['worktree', 'add', '-b', 'trail/beta', wtB, 'HEAD']);
    let r = runTrail(wtA, ['new', 'alpha-task', '--title', 'A 任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(wtB, ['new', 'beta-task', '--title', 'B 任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idA = activeTaskId(wtA);
    const idB = activeTaskId(wtB);
    assert.equal(exists(repo, `.trail/.runtime/owners/${idA}.json`), false);
    assert.equal(exists(wtA, `.trail/.runtime/owners/${idA}.json`), false, '无会话身份不写 owner');

    // 主根未识别会话 next：blocked 列出两个任务与目录，提示设置 TRAIL_SESSION_ID 和 --worktree。
    let next = getNext(repo);
    assert.equal(next.action, 'blocked');
    assert.equal(next.human, '是');
    assert.ok(next.reason.includes(idA) && next.reason.includes(idB), next.reason);
    assert.ok(next.reason.includes('.trail/worktrees/alpha') && next.reason.includes('.trail/worktrees/beta'));
    assert.match(next.reason, /不自动选/);
    assert.match(next.reason, /TRAIL_SESSION_ID/);
    assert.ok(next.reason.includes('--worktree'));
    assert.match(next.reason, /目录和分支由 Trail 调用 Git 创建/);

    // 主根 resume：不任选当前任务，只列任务清单与目录。
    let resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.doesNotMatch(resume.stdout, /## 当前任务/);
    assert.match(resume.stdout, /## 其他工作区活跃任务/);
    assert.match(resume.stdout, /未识别会话：设置 TRAIL_SESSION_ID/);
    assert.ok(resume.stdout.includes(idA) && resume.stdout.includes(idB));
    assert.ok(resume.stdout.includes('.trail/worktrees/alpha') && resume.stdout.includes('.trail/worktrees/beta'));
    assert.doesNotMatch(resume.stdout, /## 上次完成/);

    // ZCode SessionStart：无身份时列清单、不任选；面包屑列出全部且不自动选。
    const startAnon = hookText(repo, 'SessionStart');
    assert.doesNotMatch(startAnon, /## 当前任务/);
    assert.match(startAnon, /其他工作区活跃任务/);
    assert.ok(startAnon.includes(idA) && startAnon.includes(idB));
    assert.ok(startAnon.includes('.trail/worktrees/alpha') && startAnon.includes('.trail/worktrees/beta'));
    assert.match(startAnon, /下一步：blocked · 需要人/);
    const crumbAnon = hookText(repo, 'UserPromptSubmit');
    assert.match(crumbAnon, /^\[trail\] 有 2 个活跃任务（不自动选）/);
    assert.ok(crumbAnon.includes(idA) && crumbAnon.includes(idB));
    assert.ok(crumbAnon.includes('.trail/worktrees/alpha') && crumbAnon.includes('.trail/worktrees/beta'));
    assert.match(crumbAnon, /建议：blocked（需要人）/);
    assert.match(crumbAnon, /--worktree/);

    // 已识别会话 C（不拥有任何任务）在主根：无本地任务、无自有任务 → idle，并说明其他活跃任务。
    next = getNext(repo, SC);
    assert.equal(next.action, 'idle');
    assert.equal(next.human, '否');
    assert.match(next.reason, /当前会话 explicit:[0-9a-f]{8} 未持有活跃任务/);
    assert.match(next.reason, /其他工作区另有 2 个活跃任务/);
    assert.ok(next.reason.includes(idA) && next.reason.includes(idB));
    resume = runTrail(repo, ['resume'], { env: SC });
    assert.equal(resume.status, 0, resume.stderr);
    assert.doesNotMatch(resume.stdout, /## 当前任务/);
    assert.match(resume.stdout, /^- 下一步：idle$/m);
    assert.match(resume.stdout, /其他工作区活跃任务/);
    assert.ok(resume.stdout.includes(idA) && resume.stdout.includes(idB));
    const startC = hookText(repo, 'SessionStart', SC);
    assert.doesNotMatch(startC, /## 当前任务/);
    assert.match(startC, /下一步：idle/);
    assert.match(startC, /其他工作区活跃任务/);
    assert.match(startC, /提示：进入对应目录用 cd；并行新任务用 --worktree（Trail 调 Git 建目录\/分支，不依赖宿主工具），接管用 trail claim <id> --takeover/);
    const crumbC = hookText(repo, 'UserPromptSubmit', SC);
    assert.match(crumbC, /建议：idle（无需人）/);

    // 主根没有本地任务：其他 worktree 有任务不拦主根 new（未识别会话也可）→ 主根现在有唯一本地任务。
    r = runTrail(repo, ['new', 'main-task', '--title', '主根任务']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const idM = activeTaskId(repo);
    assert.ok(idM.endsWith('-main-task'));

    // 同一工作区再塞一个活跃任务：next blocked 记录矛盾，resume 标出额外任务，doctor 警告。
    // dup-task 的 created 固定为远晚于任何真实任务的值（9999 年），保证 resume 按 created 排序时
    // 永远把真实任务 main-task 当主任务、dup-task 作为「另有」；不依赖测试运行日期（曾写死 2027-01-01 导致跨年失败）。
    write(
      repo,
      '.trail/tasks/dup-task/state.md',
      '---\nid: "dup-task"\ntitle: "重复活跃任务"\ntier: "standard"\nstage: "think"\nstatus: "active"\ncreated: "9999-12-31T23:59:59+08:00"\nupdated: "9999-12-31T23:59:59+08:00"\nnext: "重复"\nblockers: ""\n---\n',
    );
    next = getNext(repo);
    assert.equal(next.action, 'blocked');
    assert.match(next.reason, /记录矛盾：当前工作区有 2 个活跃任务/);
    assert.ok(next.reason.includes(idM) && next.reason.includes('dup-task'));
    assert.match(next.reason, /一个工作区一次只允许一个活跃任务/);
    resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /## 当前任务\n/);
    assert.match(resume.stdout, /另有 1 个可写活跃任务：dup-task/);
    const doctor = runTrail(repo, ['doctor']);
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /同一工作区有多个活跃任务/);
    assert.ok(doctor.stdout.includes(idM) && doctor.stdout.includes('dup-task'));

    // 去掉重复任务后恢复；损坏/半截状态的已注册工作区跳过，不拦住主根。
    fs.rmSync(path.join(repo, '.trail', 'tasks', 'dup-task'), { recursive: true, force: true });
    const half = path.join(repo, '.trail', 'worktrees', 'half');
    git(repo, ['worktree', 'add', '-b', 'host/half', half, 'HEAD']);
    write(half, '.trail/tasks/bad/state.md', 'this is not frontmatter\n');
    write(half, '.trail/tasks/id-only/state.md', '---\nid: "id-only"\ntitle: "半截状态"\n---\n\n# 半截状态\n');
    // 非注册目录（不是真实 git worktree）也不应被发现。
    write(repo, '.trail/worktrees/broken/README.txt', 'not a worktree\n');
    next = getNext(repo);
    assert.equal(next.action, 'trail-think', next.stdout);
    resume = runTrail(repo, ['resume']);
    assert.equal(resume.status, 0, resume.stderr);
    assert.doesNotMatch(resume.stdout, /id-only|bad|broken|half/);
    assert.ok(!read(repo, '.trail/NOW.md').includes('id-only'));
    const doctor2 = runTrail(repo, ['doctor']);
    assert.equal(doctor2.status, 0, doctor2.stdout + doctor2.stderr);
    assert.match(doctor2.stdout, /doctor 通过/);
    assert.doesNotMatch(doctor2.stdout, /同一工作区有多个活跃任务/);
  } finally {
    cleanup(repo);
  }
});
