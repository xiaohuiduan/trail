import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeFingerprints } from '../.trail/lib/git.mjs';
import { readConfig, readEvidenceLog, scopeFingerprint } from '../.trail/lib/store.mjs';
import { HOSTS } from '../.trail/lib/hosts.mjs';

export const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 隔离 HOME：trail init 成功会自动登记面板索引（~/.trail/panel-repos.json），测试绝不能碰真实用户目录。
// Node 的 os.homedir()：Windows 读 USERPROFILE，类 Unix 读 HOME，因此两个变量都指向同一个临时目录。
export const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-test-home-'));
process.on('exit', () => {
  try {
    fs.rmSync(TEST_HOME, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch {
    /* Windows 偶发占用时留给系统临时目录清理 */
  }
});
const SESSION_ENV_KEYS = new Set([
  'TRAIL_SESSION_ID',
  'DSH_SESSION_ID',
  'ZCODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_SESSION_ID',
]);
// 宿主可能自带 DSH_SESSION_ID 等变量：测试默认全部剥离，需要会话归属时显式注入。
const ENV = Object.fromEntries(
  Object.entries({ ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }).filter(([key]) => !SESSION_ENV_KEYS.has(key)),
);
ENV.HOME = TEST_HOME;
ENV.USERPROFILE = TEST_HOME;

/** 生成一个独立临时 HOME（用于需要从空索引开始的测试），返回 { home, env }。 */
export function makeTestHome(prefix = 'trail-home-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { home, env: { HOME: home, USERPROFILE: home } };
}

/** 供 runNode/runInstall 的 env 选项使用：同时设置 HOME 与 USERPROFILE。 */
export function homeEnv(home, extra = {}) {
  return { HOME: home, USERPROFILE: home, ...extra };
}

export function cleanEnv(extra = {}) {
  return { ...ENV, ...extra };
}

export function runNode(args, { cwd = KIT, input, allowFail = false, timeout = 120000, env = {} } = {}) {
  const res = spawnSync(process.execPath, args, {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
    input,
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    throw new Error(`node ${args.join(' ')} 退出 ${res.status}\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}`);
  }
  return res;
}

export function git(repo, args, { allowFail = false } = {}) {
  const res = spawnSync('git', args, { cwd: repo, env: cleanEnv(), encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 退出 ${res.status}\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

export function runTrail(repo, args, opts = {}) {
  return runNode([path.join(repo, '.trail', 'trail.mjs'), ...args], { cwd: repo, ...opts });
}

export function runInstall(repo, args = [], opts = {}) {
  return runNode([path.join(KIT, 'install.mjs'), '--target', repo, ...args], { cwd: KIT, ...opts });
}

/**
 * 把宿主写法（规范 id 或别名，可逗号分隔）转成新的规范布尔开关：'claude,pi' → ['--claude-code', '--pi']。
 * 其余参数（--no-hooks 等）原样保留。只供既有测试夹具显式声明宿主用；新默认行为的测试直接写开关。
 */
export function hostFlags(hostSpec, ...rest) {
  const ids = [];
  for (const piece of String(hostSpec).split(/[,，]/)) {
    const token = piece.trim();
    if (!token) continue;
    const host = HOSTS.find((h) => h.id === token.toLowerCase() || h.aliases.includes(token.toLowerCase()));
    if (!host) throw new Error(`hostFlags 未知宿主：${token}`);
    ids.push(host.id);
  }
  return [...ids.map((id) => `--${id}`), ...rest.flatMap((part) => (Array.isArray(part) ? part : [part]))];
}

export function write(repo, relPath, content) {
  const abs = path.join(repo, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

export function append(repo, relPath, content) {
  const abs = path.join(repo, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.appendFileSync(abs, content, 'utf8');
  return abs;
}

export function read(repo, relPath) {
  return fs.readFileSync(path.join(repo, ...relPath.split('/')), 'utf8');
}

export function exists(repo, relPath) {
  return fs.existsSync(path.join(repo, ...relPath.split('/')));
}

export function makeRepo({ install = false } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-test-'));
  git(repo, ['init', '-b', 'main']);
  // 直接追加 .git/config 的三项配置，省掉 3 次 git 子进程；Git 读取结果与逐项 git config 相同。
  fs.appendFileSync(
    path.join(repo, '.git', 'config'),
    '\n[user]\n\tname = Trail Tester\n\temail = trail-tester@example.com\n[commit]\n\tgpgsign = false\n',
    'utf8',
  );
  write(
    repo,
    'package.json',
    `${JSON.stringify(
      {
        name: 'trail-fixture',
        private: true,
        scripts: {
          'type-check': 'node --check src/app.js',
          test: `node -e "console.log('tests ok')"`,
        },
      },
      null,
      2,
    )}\n`,
  );
  write(repo, 'src/app.js', 'const answer = 41;\n');
  write(repo, 'README.md', '# Fixture\n\nA tiny fixture project for Trail tests.\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'chore: init fixture']);
  if (install) installRepo(repo, { extra: ['--dsh', '--zcode'] });
  return repo;
}

/** 带 Trellis 资产的最小 git 仓库 fixture（用于 trail init 迁移测试）。 */
export function makeTrellisRepo() {
  const repo = makeRepo();
  const tdir = '.trellis/tasks/archive/2026-12/12-07-qa-ask-log';
  write(repo, '.trellis/spec/backend/java-conventions.md', '# Java 规范\n\nController 不直接调 Mapper；DO 显式写 @TableField。\n');
  write(repo, '.trellis/workspace/maintainer/journal-1.md', '# 工作日志\n\n2026-12-07 问答日志落库。\n');
  write(
    repo,
    `${tdir}/task.json`,
    `${JSON.stringify({ id: 'qa-ask-log', title: '问答日志落库', status: 'completed', priority: 'P1', branch: 'feature-x', commit: 'abc1234' }, null, 2)}\n`,
  );
  write(repo, `${tdir}/prd.md`, '# PRD\n\n问答日志落库验收：核对 AC1~AC8。\n');
  write(repo, `${tdir}/check.jsonl`, `${JSON.stringify({ file: '.trellis/tasks/archive/2026-12/12-07-qa-ask-log/prd.md', reason: '核对 AC' })}\n`);
  write(repo, `${tdir}/implement.jsonl`, `${JSON.stringify({ file: '.trellis/spec/backend/java-conventions.md', reason: '检查工程规范' })}\n`);
  write(repo, `${tdir}/models/m/config.json`, '{"model":"skip-too-big"}\n');
  write(repo, '.zcode/skills/trellis-check/SKILL.md', '---\nname: trellis-check\n---\nTrellis skill.\n');
  write(repo, '.zcode/agents/trellis-check.md', '# trellis-check agent\n');
  write(repo, '.zcode/commands/trellis/continue.md', '# continue\n');
  write(repo, '.zcode/hooks/session-start.py', '# trellis hook\nprint("hi")\n');
  write(repo, '.zcode/hooks/keep.py', '# unrelated hook\nprint("keep")\n');
  write(
    repo,
    '.zcode/config.json',
    `${JSON.stringify(
      {
        hooks: {
          enabled: true,
          events: {
            SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'python "${ZCODE_PROJECT_DIR}/.zcode/hooks/session-start.py"', timeout: 15 }] }],
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me', timeout: 5 }] }],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  write(
    repo,
    'AGENTS.md',
    '<!-- TRELLIS:START -->\n# Trellis Instructions\nManaged by Trellis.\n<!-- TRELLIS:END -->\n\nKeep outside text.\n\n<!-- TRELLIS:START -->\n# Trellis Second Block\n<!-- TRELLIS:END -->\n',
  );
  write(repo, 'CLAUDE.md', '<!-- TRELLIS:START -->\n# Claude Trellis\n<!-- TRELLIS:END -->\n\nClaude outside.\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'chore: trellis fixture']);
  return repo;
}

export const FIXTURE_CHECKS = [
  { name: 'type-check', cmd: 'node --check src/app.js' },
  { name: 'test', cmd: `node -e "console.log('tests ok')"` },
];

/** 首次 init 的 checks 是空数组；测试按需显式配置，不依赖自动识别。 */
export function configureChecks(repo, checks = FIXTURE_CHECKS) {
  const file = path.join(repo, '.trail', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.checks = checks;
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

export function installRepo(repo, { extra = [], commit = true } = {}) {
  const r = runInstall(repo, extra);
  if (r.status !== 0) throw new Error(`install failed (${r.status})\n${r.stdout}\n${r.stderr}`);
  configureChecks(repo);
  if (commit) {
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
  }
  return r;
}

export function cleanup(repo) {
  try {
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  } catch {
    /* Windows 上偶发占用时留给系统临时目录清理 */
  }
}

/** 从 .trail/tasks 或 archive 找任务目录（绝对路径）。 */
export function findTaskDir(repo, id) {
  const direct = path.join(repo, '.trail', 'tasks', id);
  if (fs.existsSync(direct)) return direct;
  const archive = path.join(repo, '.trail', 'archive');
  if (!fs.existsSync(archive)) return null;
  for (const month of fs.readdirSync(archive)) {
    const p = path.join(archive, month, id);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function activeTaskId(repo) {
  const dir = path.join(repo, '.trail', 'tasks');
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  if (names.length !== 1) throw new Error(`expected 1 active task, got ${names.length}: ${names.join(',')}`);
  return names[0];
}

export function latestEvidenceRun(repo, id) {
  const log = readEvidenceLog(repo, path.join(repo, '.trail', 'tasks', id));
  return log.latest ? log.latest.run : null;
}

/** 按当前任务范围、代码指纹与最新证据 Run 计算审阅目标（测试夹具用）。 */
export function currentReviewTarget(repo, id) {
  const dir = path.join(repo, '.trail', 'tasks', id);
  const statePath = path.join(dir, 'state.md');
  const stateText = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
  const tierMatch = stateText.match(/^tier:\s*"([^"]+)"/m);
  const task = { dir, tier: tierMatch ? tierMatch[1] : 'standard', active: true };
  const sf = scopeFingerprint(task);
  const log = readEvidenceLog(repo, dir);
  if (!sf.ok || !log.latest) return null;
  let fp;
  try {
    fp = computeFingerprints(repo, readConfig(repo));
  } catch {
    return null;
  }
  return { scopeFingerprint: sf.value, codeFingerprint: fp.codeFingerprint, evidenceRun: log.latest.run };
}

/** 给标准/深度任务填一份合格的 brief。 */
export function writeBrief(repo, id, { acs = ['answer 改为 42', 'type-check 与 test 通过'], why = '验证 Trail 标准流程', scope = '把 src/app.js 的 answer 从 41 改成 42', notDo = '不改测试框架，不改 README' } = {}) {
  const acLines = acs.map((a, i) => `- **AC-${i + 1}**：${a}`).join('\n');
  write(
    repo,
    `.trail/tasks/${id}/brief.md`,
    `# 简报：演示任务\n\n## 为什么做\n\n${why}。\n\n## 做什么\n\n- ${scope}\n\n## 不做什么\n\n- ${notDo}\n\n## 验收（AC）\n\n${acLines}\n\n## 约束与风险\n\n- 只改 src/app.js 与必要的测试；保持现有导出/行为不变\n\n## 开放问题\n\n- 无\n`,
  );
}

export function writeCheck(repo, id, { verdict = 'pass', rows = [['AC-1', 'pass', 'src/app.js 中 answer = 42'], ['AC-2', 'pass', 'type-check + test exit 0（evidence.md Run 1）']], residual = '无', unfixed = '无', evidenceRun, receipt = true } = {}) {
  const table = rows.map(([ac, result, note]) => `| ${ac} | ${result} | ${note} |`).join('\n');
  let run = evidenceRun;
  if (run === undefined) {
    const latest = latestEvidenceRun(repo, id);
    run = latest === null ? 1 : latest;
  }
  const receiptLine = receipt && Number.isInteger(run) ? `\n<!-- trail-check ${JSON.stringify({ evidenceRun: run })} -->\n` : '';
  write(
    repo,
    `.trail/tasks/${id}/check.md`,
    `# 检查报告：演示任务\n\n- 任务：\`${id}\`\n- 检查者：self\n\n## 结论\n\n- Verdict: ${verdict}\n- 摘要：逐条核对 AC 与证据。\n\n## AC 对照\n\n| AC | 结果 | 证据 / 说明 |\n|---|---|---|\n${table}\n\n## 残余风险\n\n${residual}\n\n## 未修项 / 后续\n\n${unfixed}\n${receiptLine}`,
  );
}

export function writeDecisions(repo, id, content = '无。') {
  write(repo, `.trail/tasks/${id}/decisions.md`, `# 决策记录\n\n${content}\n`);
}

export function writePitfalls(repo, id, content = '无。') {
  write(repo, `.trail/tasks/${id}/pitfalls.md`, `# 踩坑记录\n\n${content}\n`);
}

export function writeReview(repo, id, { verdict = 'pass', reviewer = '独立 reviewer', findings = '- 无。', unverified = '- 无。', target, receipt = true } = {}) {
  let receiptLine = '';
  if (receipt) {
    const t = target === undefined ? currentReviewTarget(repo, id) : target;
    if (t) {
      const packPath = path.join(repo, '.trail', 'tasks', id, 'review-pack.md');
      const packText = fs.existsSync(packPath) ? fs.readFileSync(packPath, 'utf8') : '';
      if (!/<!--\s*trail-review-pack(?![\w-])/.test(packText)) {
        const prefix = packText ? `${packText.trimEnd()}\n\n` : '# 评审包：fixture\n\n';
        write(repo, `.trail/tasks/${id}/review-pack.md`, `${prefix}<!-- trail-review-pack ${JSON.stringify(t)} -->\n`);
      }
      receiptLine = `\n<!-- trail-review ${JSON.stringify(t)} -->\n`;
    }
  }
  write(
    repo,
    `.trail/tasks/${id}/review.md`,
    `# 独立评审：演示任务\n\n- 任务：\`${id}\`\n- 审查者：${reviewer}\n- 审查时间：2026-12-24\n- 结论: ${verdict}\n\n## 发现\n\n${findings}\n\n## 未验证 / 残余风险\n\n${unverified}\n${receiptLine}`,
  );
}

export function writeDesignPlan(repo, id) {
  write(
    repo,
    `.trail/tasks/${id}/design.md`,
    '# 设计：演示任务\n\n## 目标与约束\n\n把 src/app.js 的 answer 从 41 改到 42，保持现有导出与行为兼容，零依赖。\n\n## 方案与备选\n\n采用直接修改常量的最小方案。\n\n## 边界与接口\n\n只改 src/app.js。\n\n## 验证与回滚\n\n验证用 type-check 与 test；回滚为还原 src/app.js。\n',
  );
  write(
    repo,
    `.trail/tasks/${id}/plan.md`,
    '# 计划：演示任务\n\n## 全局约束\n\n只改 src/app.js，保持现有导出不变。\n\n## 里程碑\n\n### M1 · 改 answer\n\n- 交付：src/app.js 的 answer 为 42\n- 验证：npm test 与 type-check 通过\n- 回滚：git checkout -- src/app.js\n',
  );
}

export function writeJournalEntry(repo, id, { what = '把 src/app.js 的 answer 从 41 改成 42。', why = '按 brief；无额外取舍。', pitfall = '无', evidence = 'AC-1 / AC-2 均 pass；trail verify（type-check + test）exit 0。', next = '无' } = {}) {
  write(repo, `.trail/tasks/${id}/journal-entry.md`, `- 做了什么：${what}\n- 为什么：${why}\n- 坑：${pitfall}\n- 证据：${evidence}\n- 下一步：${next}\n`);
}

export function prepareApprovedStandard(repo, opts = {}) {
  const r = runTrail(repo, ['new', 'demo-task', '--title', '演示任务']);
  const id = activeTaskId(repo);
  writeBrief(repo, id, opts.brief || {});
  runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
  runTrail(repo, ['checkpoint', id, '--stage', 'build', '--next', '实现并验证']);
  return id;
}
