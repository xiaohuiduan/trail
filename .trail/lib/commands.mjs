import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { VERSION } from './constants.mjs';
import {
  TrailError,
  fail,
  exists,
  readText,
  writeText,
  writeTextAtomic,
  ensureDir,
  sha256,
  sha256File,
  matchesManagedHash,
  localDate,
  localMonth,
  localTime,
  localDateTimeCompact,
  localIso,
  rel,
  clip,
  parseArgs,
  parseFrontmatter,
  isPlaceholder,
  stripHtmlComments,
  listFiles,
  colorEnabled,
  paint,
  ok,
  warn,
  bad,
  info,
} from './util.mjs';
import {
  trailPaths,
  readConfig,
  createTask,
  resolveActiveTask,
  listActiveTasks,
  listWorktreeActiveTasks,
  latestArchivedTask,
  readEvidenceRuns,
  parseBriefAcs,
  parseReview,
  renderTemplate,
  residualRisks,
  hasExplicitNoneOrEntries,
  parseJournalEntry,
  journalEntryBody,
  isFilledDoc,
  scopeFingerprint,
  appendJournal,
  readJournalEntries,
  writeNow,
  updateState,
  journalFiles,
} from './store.mjs';
import {
  ensureGitRepo,
  computeFingerprints,
  assertCommitReady,
  commitAll,
  findCommitForTask,
  getBranch,
  changedFiles,
  getHead,
  git,
} from './git.mjs';
import { buildResume, buildBreadcrumb, evidenceStatus } from './resume.mjs';
import {
  readTaskFile,
  normalizeCheck,
  reviewChangedFiles,
  reviewRequirement,
  approvalReadiness,
  approvalGate,
  checkGate,
  evidenceGate,
  reviewGate,
  reviewTargetState,
} from './gates.mjs';
import { evaluateNext, formatNext } from './next.mjs';

const COMMIT_TYPES = ['feat', 'fix', 'docs', 'refactor', 'test', 'chore', 'style', 'perf', 'build', 'ci', 'revert'];
const SKILL_NAMES = ['trail-think', 'trail-build', 'trail-check', 'trail-finish', 'trail-continue', 'trail-resume', 'trail-recall', 'trail-review', 'trail-debug', 'trail-gotchas'];
const AGENT_NAMES = ['trail-builder', 'trail-checker', 'trail-reviewer'];

function sanitizeCommitTitle(title) {
  return String(title || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function commitMessage(type, title, id) {
  const t = COMMIT_TYPES.includes(type) ? type : 'chore';
  return `${t}: ${sanitizeCommitTitle(title)} [${id}]`;
}

function resolveCommitMessage(flags, type, title, id) {
  if (flags.message && String(flags.message).trim()) {
    const base = String(flags.message).trim();
    return base.includes(`[${id}]`) ? base : `${base} [${id}]`;
  }
  return commitMessage(type, title, id);
}

function shouldCommit(flags, config) {
  if (flags.commit && flags['no-commit']) fail('--commit 与 --no-commit 不能同时使用。');
  if (flags.commit) return true;
  if (flags['no-commit']) return false;
  return config.commit !== false;
}

function now() {
  return new Date();
}

// ---------------------------------------------------------------------------
// help
// ---------------------------------------------------------------------------

export function helpText() {
  return `Trail ${VERSION} — 仓库内、可续接的个人 AI 编码工作流

用法：node .trail/trail.mjs <命令> [参数]

日常：
  new <slug> --title "标题" [--tier standard|deep] [--worktree] [--allow-dirty]
      新建任务（一次只允许一个活跃任务；Quick 小修不建任务；config.checks 为空时警告但不阻止）
      工作区有未提交改动时默认拒绝：先 commit/stash，或显式 --allow-dirty 记 dirty_at_start 并在 close 警告；
      --worktree 是显式高级选项：从 HEAD 在 .trail/worktrees/<slug> 建独立分支/worktree，之后要在该目录工作，不自动合并或清理
  approve [id] --note "用户原话"
      用户明确批准简报后写入批准时间与范围摘要（approved_scope）；--note 必填且去空白后非空（照录原话，只是协作记录，不证明身份）；standard/deep 收尾硬门之一
      批准后改了 brief（Deep 还含 design/plan）须请用户重新确认，再带新 --note 重新批准；原样重复批准被拒
  checkpoint [id] [--next "下一步"] [--stage think|build|check|finish] [--blockers "阻塞/未决"]
      更新任务状态（每完成一个里程碑 / 遇到阻塞时）
  verify [--name 检查名 | --cmd "命令"] [--task id] [--all] [--red]
      运行 .trail/config.json 里的检查命令；失败默认快停，--all 一次跑完全部；追加证据回执（Run 编号、代码指纹、brief/design/plan 范围摘要、每项 logSha256/tail）
      --red：修 bug 前记录预期失败的基线（exit 0=有失败；全过反而 exit 1）
  review [--prepare] [--task id]
      已有 review.md 时只读查看独立评审要求/状态，不签章；需要评审且尚无 review.md、且批准/证据/检查均有效时，仍会自动生成带审阅目标的 review-pack.md 与 review.md 骨架（不代写 reviewer 回执）
      --prepare：在批准/证据/检查有效时重出包并写入新目标（范围摘要+代码指纹+最新通过证据 Run）；条件不满足只报原因、不写目标；不覆盖已有 review.md
  close [id] [--type feat|fix|...] [--message "..."] [--no-commit] [--commit]
      收尾：校验绑定当前状态的硬门 → 写 journal → 归档 → 默认一个原子 commit
  close --quick --title "..." --why "..." --what "..." --verify "命令 + 结果" [--pitfall "..."] [--type ...] [--message "..."] [--no-commit]
      Quick 小修通道：不建任务卷宗；写一条 journal +（默认）提交；有本根或 worktree 活跃任务时拒绝（一次只允许一个活跃任务）
  next              只读判定当前活跃任务的下一步：动作、原因、是否需要人、收尾提交是否需用户同意
      按批准范围绑定、阻塞、阶段、check 结论/AC 覆盖与回执、证据新鲜完整与范围、评审目标/回执/结论判定；
      主根会只读扫描 .trail/worktrees/* 的活跃任务：本地没有而 worktree 有、或多处同时有活跃任务时返回 blocked 并列出任务与目录，要求切过去或请人确认，不自动选
      不读聊天历史，不用 state.next 路由（它只是人读备注），不改任务记录或工作区
  resume            只读生成续接卡：复述上次目标/进展/决策/坑/证据与 trail next 的机器建议；--hook 为紧凑版（无活跃任务时只给短空闲摘要），不自动推进
  recall <词...>    在 .trail/ 与项目知识/文档中按关键词找原文（路径:行号）；顶部 frontmatter 的 status: superseded / superseded_by 会标出替代链（最多 5 跳）
  status            一屏看本根与 worktree 活跃任务 / 最近归档 / journal / 未提交改动
  doctor            自检安装、技能、AGENTS 块、配置、hook 与本根/worktree 活跃任务

续接（共享技能 10 个：think / build / check / finish / continue / resume / recall / review / debug / gotchas）：
  trail-continue（DSH /trail-continue，ZCode 同名命令）是主 agent 的编排入口：显式续接，或用户说「继续 / 接着做 / 推进下一步」且有活跃任务时加载。
    入口：当轮面包屑已带机器建议（动作 + 截断原因 + 是否需要人与人读备注）且期间没有新的写盘/阶段操作就直接用；没有当轮面包屑（DSH 没有文件式 hook）、被截断或每次阶段交接后，运行只读 trail next。
    有子代理能力时，主 agent 只读 trail-think / trail-continue / trail-finish，按 next 派发独立 builder / checker / reviewer（DSH subagent，不用 fork；ZCode trail-builder / trail-checker / trail-reviewer），只传任务 id、角色、技能路径、阶段/返工类型与任务文件路径，收回结论、改动/报告路径、阻塞项与建议下一步；trail-think / trail-finish 由主 agent 自己执行。无子代理能力时主 agent 加载并执行对应阶段技能。
    停点：无活跃任务、未批准、阻塞或缺信息、需改批准范围/契约/数据/权限、收尾提交前、同一判定无新产出地重复。
    不自动批准 brief、不自动新建任务、不自动提交；「继续」不等于批准或授权提交，收尾提交前须用户当轮明确同意。builder 报告完成而 next 仍是 trail-build 时，主 agent 核对 progress/磁盘成果齐全后才补 checkpoint --stage check 并重判。
  trail next 只读，不用 state.next 路由（它只是人读备注）；trail-resume 只读复述，不自动推进。需要上次任务上下文且本轮没有续接卡（DSH 无文本钩子，或卡片被截断）时才运行 trail resume；没有东西可读时不重复读。

通用：
  --help            本帮助；<命令> --help 可看单命令参数（若支持）
  --version         版本

硬门（standard/deep 的 close；可用 --force --reason 留痕越过）：
  1. 已运行 trail approve 记录用户批准，且 approved_scope == 当前范围摘要（brief；Deep 含 design/plan；仅改换行或任务记录不失效）
  2. 最新一次 verify 为 pass、覆盖全部配置检查、codeFingerprint == 当前代码指纹、范围摘要 == 当前范围（代码/配置/测试或范围变过即过期）
  3. check.md 的 Verdict=pass，brief 的每个 AC-n 有 pass/waived 结果与非空证据，且带一条 trail-check 回执指向最新通过证据 Run
  4. decisions.md / pitfalls.md 显式（无则写「无」「没有决策」或「无（…）」；仅以「无」开头的模糊句不算）、journal-entry.md 合格（字段名可加粗）；Deep 还需 design.md + plan.md
  5. 需要评审的任务（Deep 必做；Standard 改动 >8 个文件或命中 riskPatterns；config.review.mode）有 review.md：
     review-pack.md 的审阅目标 == review.md 的 trail-review 回执 == 当前范围摘要+代码指纹+最新通过证据 Run；
     结论 pass/pass-with-notes 且无 [未关闭] Blocker/Major
  6. Deep 的 --type fix 需先有 trail verify --red 的 RED 证据（Standard fix 只警告）

绑定与职责（硬门只证明记录与当前任务状态关联，不证明真实身份；模型仍可伪造报告，或显式 --force --reason 留痕越过）：
  - 批准绑定范围：approved_scope == 当前范围摘要（brief；Deep 含 design/plan）；范围变了停在 wait-approval。
  - 检查绑定最新证据：check.md 的 trail-check 回执指向最新通过证据 Run，且该 Run 覆盖全部配置检查、代码指纹与范围摘要匹配当前值。
  - 评审绑定明确目标：review-pack.md 目标 = review.md 的 trail-review 回执 = 当前范围摘要+代码指纹+最新通过证据 Run。
  - verify 写 evidence.md（Run/范围/指纹）；checker 写 check.md 与 trail-check 回执；主 agent 在批准/证据/检查有效后运行
    trail review --prepare 出包写目标；reviewer 写 review.md 结论与同目标 trail-review 回执；读命令不代写回执、不自动签章。
  - 旧活动任务缺 approved_scope 或旧报告缺回执按未确认：提示重新 trail approve --note、重验并更新检查、重新 --prepare 后 scoped 复审；归档旧任务不重拦。

文件：
  .trail/tasks/<YYYY-MM-DD-slug>/     活跃任务卷宗
  .trail/archive/YYYY-MM/<id>/        已归档任务（永不删除）
  .trail/journal/YYYY-MM.md           追加式短记录
  .trail/NOW.md                       自动生成，不要手改
  .trail/voice.md                     语气契约；写 brief/journal/ADR 前必读
  .trail/INDEX.md                     项目知识目录（去哪儿找什么）

示例：
  node .trail/trail.mjs new add-tag-filter --title "给随手记加按标签筛选" --tier standard
  node .trail/trail.mjs approve 2026-12-23-add-tag-filter --note "可以，按这个做"
  node .trail/trail.mjs checkpoint --next "实现筛选接口 + 测试" --stage build
  node .trail/trail.mjs verify
  node .trail/trail.mjs review
  node .trail/trail.mjs verify --red --cmd "npm test -- --grep 复现"
  node .trail/trail.mjs close --type feat
  node .trail/trail.mjs close --quick --title "按钮文案改为保存" --why "与设计稿一致" --what "改 src/App.vue 按钮文案" --verify "npm test — 12 passed"
  node .trail/trail.mjs resume
  node .trail/trail.mjs next
  node .trail/trail.mjs recall 按标签筛选
`;
}

// ---------------------------------------------------------------------------
// new / approve / checkpoint
// ---------------------------------------------------------------------------

export function cmdNew(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    title: { type: 'string' },
    tier: { type: 'string' },
    why: { type: 'string' },
    worktree: { type: 'boolean' },
    'allow-dirty': { type: 'boolean' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail new <slug> --title "标题" [--tier standard|deep] [--why "为什么"] [--worktree] [--allow-dirty]');
    console.log('工作区有未提交改动时默认拒绝；--worktree 在 .trail/worktrees/<slug> 建独立 worktree/分支；--allow-dirty 记录 dirty_at_start。');
    return 0;
  }
  const slug = positionals[0];
  if (!slug) fail('缺少 slug：trail new <slug> --title "..."（slug 用小写英文/数字/连字符，如 add-tag-filter）');
  if (flags.worktree && flags['allow-dirty']) fail('--worktree 与 --allow-dirty 不能同时使用。');
  if (!flags.title || !String(flags.title).trim()) fail('需要 --title "一句话标题"。');
  ensureGitRepo(root);
  const active = listActiveTasks(root);
  if (active.length > 0) {
    fail(`已有活跃任务 ${active[0].id}。v1 一次只允许一个活跃任务；先收尾它（trail close），再开新任务。`);
  }
  const worktreeActive = listWorktreeActiveTasks(root);
  if (worktreeActive.length > 0) {
    const refs = worktreeActive.map((w) => `${w.task.id}（目录 ${w.path}）`).join('、');
    fail(`worktree 里已有活跃任务：${refs}。v1 一次只允许一个活跃任务；请切换到该 worktree 目录继续或先收尾它，再开新任务。`);
  }
  const config = readConfig(root);
  const tier = flags.tier || (config.defaultTier === 'deep' ? 'deep' : 'standard');
  if (!['standard', 'deep'].includes(tier)) fail('任务档位只能是 standard 或 deep；Quick 小修直接改完用 `trail close --quick ...`，不建任务。');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug || '') || slug.length > 48) {
    fail('slug 只能是小写字母、数字和连字符（例：add-tag-filter），长度 ≤ 48。');
  }
  const dirty = changedFiles(root);
  if (dirty.length > 0 && !flags['allow-dirty'] && !flags.worktree) {
    fail(
      `工作区有 ${dirty.length} 个未提交改动（${dirty.slice(0, 4).join('、')}${dirty.length > 4 ? '…' : ''}）；` +
        'Trail close 默认提交整个工作区，会把它们一起卷进去。\n' +
        '  处理：先 commit/stash；或用 --worktree 在独立 worktree/分支里做任务（主工作区不动）；确认要包含它们再加 --allow-dirty（会记录 dirty_at_start 并在 close 警告）。',
    );
  }
  let taskRoot = root;
  let worktreeBranch = null;
  let worktreeDir = null;
  if (flags.worktree) {
    const wtDir = path.join(root, '.trail', 'worktrees', slug);
    if (exists(wtDir)) fail(`worktree 路径已存在：${rel(root, wtDir)}（换一个 slug 或先清理 git worktree）`);
    if (!exists(path.join(root, '.trail', 'templates'))) fail('当前仓库缺少 .trail/templates；先把 Trail 安装提交（node install.mjs --target .），再用 --worktree。');
    const ignoreCheck = git(root, ['check-ignore', '-q', '.trail/worktrees/'], { allowFailure: true });
    if (ignoreCheck.status !== 0) {
      fail('当前 .trail/.gitignore 没有忽略 worktrees/（可能是升级时保留了你改过的旧文件）：先把 worktrees/ 加到 .trail/.gitignore 并提交，再用 --worktree。');
    }
    const headTemplates = git(root, ['cat-file', '-e', 'HEAD:.trail/templates'], { allowFailure: true });
    if (headTemplates.status !== 0) {
      fail('当前 HEAD 不含 .trail/templates；请先把 Trail 安装文件提交（git add -A && git commit -m "chore: install trail"），再用 --worktree。');
    }
    worktreeBranch = `trail/${slug}`;
    const r = git(root, ['worktree', 'add', '-b', worktreeBranch, wtDir, 'HEAD'], { allowFailure: true });
    if (r.status !== 0) fail(`git worktree add 失败（分支 ${worktreeBranch} 可能已存在）：${String(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`);
    worktreeDir = wtDir;
    taskRoot = wtDir;
    if (!exists(path.join(taskRoot, '.trail', 'templates'))) {
      git(root, ['worktree', 'remove', '--force', wtDir], { allowFailure: true });
      git(root, ['branch', '-D', worktreeBranch], { allowFailure: true });
      fail('worktree 里没有 .trail 模板；请先把 Trail 安装文件提交到 HEAD（当前 HEAD 不含 .trail），再 --worktree。本次创建的 worktree/分支已清理。');
    }
  }
  let task;
  try {
    task = createTask(taskRoot, { slug, title: flags.title, tier, why: flags.why || '' });
  } catch (err) {
    if (worktreeDir && taskRoot !== root) {
      git(root, ['worktree', 'remove', '--force', worktreeDir], { allowFailure: true });
      if (worktreeBranch) git(root, ['branch', '-D', worktreeBranch], { allowFailure: true });
    }
    throw err;
  }
  const statePatch = { start_head: getHead(taskRoot) || '' };
  if (flags['allow-dirty'] && dirty.length > 0) statePatch.dirty_at_start = dirty.join(', ');
  updateState(taskRoot, task.dir, statePatch);
  if (taskRoot !== root) writeNow(root);
  console.log(ok(`已创建任务 ${task.id}（${task.tier}）`));
  if (flags.worktree) {
    console.log(`  worktree：${rel(root, taskRoot)} · 分支 ${worktreeBranch}（主工作区未动）`);
    console.log(`  目录：${rel(root, path.join(taskRoot, '.trail', 'tasks', task.id))}/`);
    console.log(`  之后请在该 worktree 里工作：cd "${taskRoot}"，再运行 node .trail/trail.mjs ...`);
  } else {
    console.log(`  目录：.trail/tasks/${task.id}/`);
  }
  console.log('  下一步：先按 trail-think 写 brief.md（替换所有 trail:placeholder），按 .trail/voice.md 自检后给用户看；用户批准后运行 trail approve。');
  if (task.tier === 'deep') console.log('  Deep 档需同时完成 design.md 与 plan.md，再请求批准。');
  if (readConfig(taskRoot).checks.length === 0) {
    console.log(warn('.trail/config.json 的 checks 为空：trail verify 前先在里面配置检查命令，或临时用 trail verify --cmd "..."。'));
  }
  return 0;
}

export function cmdApprove(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    note: { type: 'string' },
    task: { type: 'string' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail approve [id] --note "用户原话"');
    console.log('只在用户明确说「可以 / 开始 / 按这个做」之后运行；--note 必填且去空白后非空，照录用户明确批准的原话（只是协作记录，不证明身份）。');
    console.log('写入批准时间与当前范围摘要（approved_scope）；批准后范围改了，要请用户重新确认再带新 --note 重新批准；原样重复批准被拒。');
    return 0;
  }
  const note = typeof flags.note === 'string' ? flags.note.trim() : '';
  if (!note) {
    fail('approve 缺少 --note "<用户明确批准的原话>"（不能为空或只有空白）：请照录用户明确批准本次简报的话；它只是协作记录，不证明身份。');
  }
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  const { errors } = approvalReadiness(task);
  if (errors.length > 0) {
    console.error(bad(`不能批准任务 ${task.id}：`));
    for (const e of errors) console.error(`  - ${e}`);
    return 1;
  }
  const scope = scopeFingerprint(task);
  if (!scope.ok) {
    console.error(bad(`不能批准任务 ${task.id}：无法计算批准范围摘要`));
    for (const e of scope.errors) console.error(`  - ${e}`);
    return 1;
  }
  if (task.approvedAt && task.approvedScope === scope.value) {
    fail(`任务 ${task.id} 已在 ${task.approvedAt} 批准过当前范围（approved_scope 一致）；不要重复盖章。要调整范围请先改 brief${task.tier === 'deep' ? '/design/plan' : ''} 并请用户确认后再重新批准。`);
  }
  const reapprove = Boolean(task.approvedAt || task.approvedScope);
  const at = localIso();
  updateState(root, task.dir, {
    approved_at: at,
    approved_note: note,
    approved_scope: scope.value,
    stage: 'build',
    next: '按 brief 实现；完成里程碑后 trail checkpoint；完成后走 trail-check',
  });
  writeNow(root);
  console.log(ok(`已记录用户批准：${task.id} · ${at} · 原话：${note}${reapprove ? ' · 重新批准当前范围（旧检查与评审不能沿用）' : ''}`));
  console.log(`  批准范围摘要：${scope.value}`);
  console.log('  下一步：运行 trail next 或按 trail-continue 推进；完成后重跑 trail verify 并更新 check.md 回执（需要评审批重新 review --prepare）。');
  return 0;
}

export function cmdCheckpoint(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    next: { type: 'string' },
    stage: { type: 'string' },
    blockers: { type: 'string' },
    task: { type: 'string' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail checkpoint [id] [--next "..."] [--stage think|build|check|finish] [--blockers "..."|--blockers ""]');
    return 0;
  }
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  if (flags.stage && !['think', 'build', 'check', 'finish'].includes(flags.stage)) fail('--stage 只能是 think / build / check / finish');
  if (flags.next === undefined && flags.stage === undefined && flags.blockers === undefined) {
    fail('至少给一个：--next "..." / --stage ... / --blockers "..."');
  }
  const patch = {};
  if (flags.next !== undefined) patch.next = flags.next;
  if (flags.stage !== undefined) patch.stage = flags.stage;
  if (flags.blockers !== undefined) patch.blockers = flags.blockers;
  updateState(root, task.dir, patch);
  writeNow(root);
  const fresh = resolveActiveTask(root, task.id);
  console.log(ok(`已更新 ${task.id}`));
  console.log(`  阶段：${fresh.stage} · 下一步：${fresh.next || '—'}${fresh.blockers ? ` · 阻塞/未决：${fresh.blockers}` : ''}`);
  return 0;
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

function safeName(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'check';
}

function runCheck(root, check, logPath, taskId) {
  return new Promise((resolve) => {
    const started = Date.now();
    let tail = '';
    let settled = false;
    const outFd = fs.openSync(logPath, 'w');
    let child;
    try {
      child = spawn(check.cmd, {
        cwd: root,
        shell: true,
        env: { ...process.env, TRAIL_TASK_ID: taskId, TRAIL_ROOT: root },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      fs.closeSync(outFd);
      resolve({ name: check.name, cmd: check.cmd, exitCode: -1, signal: null, timedOut: false, durationMs: 0, passed: false, logRel: '', tail: String(err.message || err) });
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 1500).unref?.();
    }, check.timeoutMs);
    const onData = (chunk) => {
      try {
        fs.writeSync(outFd, chunk);
      } catch {
        /* ignore */
      }
      if (process.stdout.isTTY) process.stdout.write(chunk);
      tail += chunk.toString('utf8');
      if (tail.length > 6000) tail = tail.slice(-6000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const finish = (code, signal, errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        fs.closeSync(outFd);
      } catch {
        /* ignore */
      }
      const exitCode = typeof code === 'number' ? code : -1;
      resolve({
        name: check.name,
        cmd: check.cmd,
        exitCode,
        signal: signal || null,
        timedOut,
        durationMs: Date.now() - started,
        passed: exitCode === 0 && !timedOut && !errMsg,
        tail: errMsg ? `${tail}\n${errMsg}` : tail,
      });
    };
    child.on('error', (err) => finish(-1, null, String(err.message || err)));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

function runFilePath(task, stamp, index, name) {
  const logsDir = path.join(task.dir, 'logs');
  ensureDir(logsDir);
  return path.join(logsDir, `${stamp}-${index + 1}-${safeName(name)}.log`);
}

export async function cmdVerify(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    task: { type: 'string' },
    name: { type: 'string' },
    cmd: { type: 'string' },
    timeout: { type: 'string' },
    all: { type: 'boolean' },
    red: { type: 'boolean' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail verify [--task id] [--name 检查名] [--cmd "任意命令"] [--timeout 毫秒] [--all] [--red]');
    console.log('不指定 --name/--cmd 时，按 .trail/config.json 的 checks 顺序运行；某项失败后默认快停，--all 一次运行全部。');
    console.log('--red：记录修 bug 前的预期失败基线（exit 0=至少一项失败；全部通过 exit 1 并标 unexpected-pass），之后正常 verify 记 GREEN。');
    return 0;
  }
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  ensureGitRepo(root);
  const config = readConfig(root);
  let checks;
  if (flags.cmd) {
    checks = [{ name: flags.name || 'custom', cmd: flags.cmd, timeoutMs: Number(flags.timeout) || 600000 }];
  } else {
    if (!config.checks || config.checks.length === 0) {
      fail('没有配置检查命令。在 .trail/config.json 的 checks 里加（例：{"name":"test","cmd":"npm test"}），或临时用 trail verify --cmd "npm test"。');
    }
    checks = config.checks.map(normalizeCheck);
    if (flags.name) {
      checks = checks.filter((c) => c.name === flags.name);
      if (checks.length === 0) fail(`config.checks 里没有名为「${flags.name}」的检查。可用：${config.checks.map((c, i) => normalizeCheck(c, i).name).join('、')}`);
    }
    if (flags.timeout) checks = checks.map((c) => ({ ...c, timeoutMs: Number(flags.timeout) || c.timeoutMs }));
  }
  const before = computeFingerprints(root, config);
  const stamp = localDateTimeCompact();
  console.log(info(`验证任务 ${task.id}：${checks.length} 项检查`));
  const results = [];
  const skipped = [];
  for (let i = 0; i < checks.length; i += 1) {
    const check = checks[i];
    console.log(`→ ${check.name}：${check.cmd}`);
    const logPath = runFilePath(task, stamp, i, check.name);
    const r = await runCheck(root, check, logPath, task.id);
    r.logRel = rel(root, logPath);
    try {
      r.logSha256 = sha256File(logPath);
    } catch {
      r.logSha256 = null;
    }
    results.push(r);
    console.log(`${r.passed ? ok('通过') : bad('失败')} ${r.name} · exit ${r.exitCode}${r.signal ? ` · signal ${r.signal}` : ''}${r.timedOut ? ' · 超时' : ''} · ${(r.durationMs / 1000).toFixed(1)}s · log ${r.logRel}`);
    if (!r.passed && r.tail.trim()) {
      const tailLines = r.tail.trim().split(/\r?\n/).slice(-15);
      console.log(paint('dim', tailLines.map((l) => `  | ${l}`).join('\n')));
    }
    if (!r.passed && !flags.all) {
      for (let j = i + 1; j < checks.length; j += 1) skipped.push(checks[j].name);
      if (skipped.length) console.log(warn(`失败快停：未运行 ${skipped.join('、')}；一次看全部失败请运行 trail verify --all。`));
      break;
    }
  }
  const after = computeFingerprints(root, config);
  const allPass = results.length === checks.length && results.every((r) => r.passed);
  const expectRed = Boolean(flags.red);
  const evidenceResult = expectRed ? (allPass ? 'unexpected-pass' : 'red') : allPass ? 'pass' : 'fail';
  const at = localIso();
  const changedDuringRun = before.fingerprint !== after.fingerprint;

  const evidenceFile = path.join(task.dir, 'evidence.md');
  if (!exists(evidenceFile)) {
    writeText(evidenceFile, `# 验证证据：${task.id}\n\n> 由 \`trail verify\` 生成：每次运行追加一段；机器行是 HTML 注释，不要手改。新鲜度以 codeFingerprint 为准（排除 .trail/ 与知识文档）。\n\n`);
  }
  const prev = readText(evidenceFile);
  let runNo = 1;
  for (const m of prev.matchAll(/^## Run (\d+)/gm)) runNo = Math.max(runNo, Number(m[1]) + 1);

  const scope = scopeFingerprint(task);
  const block = [];
  block.push(`## Run ${runNo} · ${at}`);
  block.push('');
  block.push(`- 结果：${evidenceResult}${expectRed ? '（RED 预期失败基线）' : ''}`);
  block.push(`- 任务：${task.id}`);
  block.push(`- head：${before.head || '（尚无提交）'}`);
  block.push(`- codeFingerprint：${before.codeFingerprint}`);
  block.push(`- fingerprint：${before.fingerprint}`);
  block.push(`- scopeFingerprint：${scope.ok ? scope.value : '（未确认：brief/design/plan 未就绪，不能用于已批准检查）'}`);
  if (changedDuringRun) block.push(`- 注意：验证期间工作区发生变化（${before.codeFingerprint === after.codeFingerprint ? '仅知识文档' : '代码/配置/测试'}）；本回执按运行前指纹记账，收尾前请重跑一次。`);
  block.push('- 检查：');
  for (const r of results) {
    block.push(`  - ${r.name}：${r.passed ? 'pass' : 'fail'} · exit ${r.exitCode}${r.signal ? ` · signal ${r.signal}` : ''}${r.timedOut ? ' · 超时' : ''} · ${(r.durationMs / 1000).toFixed(1)}s · log \`${r.logRel}\` · sha256 ${r.logSha256 || 'n/a'}`);
  }
  if (skipped.length) block.push(`- 失败快停：未运行 ${skipped.join('、')}（加 --all 可一次运行全部）。`);
  const machine = {
    run: runNo,
    at,
    mode: expectRed ? 'red' : 'green',
    red: expectRed && !allPass,
    result: evidenceResult,
    task: task.id,
    head: before.head,
    codeFingerprint: before.codeFingerprint,
    fingerprint: before.fingerprint,
    scopeFingerprint: scope.ok ? scope.value : null,
    afterCodeFingerprint: after.codeFingerprint,
    afterFingerprint: after.fingerprint,
    changedDuringRun,
    ...(skipped.length ? { skippedChecks: skipped } : {}),
    checks: results.map((r) => ({ name: r.name, exitCode: r.exitCode, passed: r.passed, timedOut: r.timedOut, durationMs: r.durationMs, log: r.logRel, logSha256: r.logSha256, tail: clip(String(r.tail || '').trim(), 600) })),
  };
  block.push(`<!-- trail-evidence ${JSON.stringify(machine)} -->`);
  block.push('');
  writeTextAtomic(evidenceFile, `${prev.trimEnd()}\n\n${block.join('\n')}\n`);
  console.log('');
  if (changedDuringRun) console.log(warn('验证期间工作区发生变化；该回执按运行前指纹记账，收尾前请再跑一次。'));
  if (expectRed) {
    if (allPass) {
      console.log(bad('RED 记录失败：所有检查都通过了（unexpected-pass），没有复现出基线失败。') + ` · 已写入 .trail/tasks/${task.id}/evidence.md（Run ${runNo}）`);
      return 1;
    }
    console.log(ok('已记录 RED 基线（预期失败）') + ` · 证据已写入 .trail/tasks/${task.id}/evidence.md（Run ${runNo}）`);
    console.log('  修完后跑正常 trail verify 记录 GREEN；收尾需要最新一次结果 pass。');
    return 0;
  }
  console.log(`${allPass ? ok('全部通过') : bad('存在失败')} · 证据已写入 .trail/tasks/${task.id}/evidence.md（Run ${runNo}）`);
  if (!allPass) console.log('  修完再跑 trail verify；收尾需要最新一次结果 pass。');
  return allPass ? 0 : 1;
}

// ---------------------------------------------------------------------------
// review
// ---------------------------------------------------------------------------

export function cmdReview(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    prepare: { type: 'boolean' },
    task: { type: 'string' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail review [--prepare] [--task id]');
    console.log('已有 review.md 时只读：显示评审要求/结论/绑定状态；必须评审且尚无 review.md、批准/最新证据/检查均有效时，仍会自动生成带审阅目标的 review-pack.md 与 review.md 骨架；不代写 reviewer 回执。');
    console.log('--prepare：仅在批准范围有效、最新证据通过且对应现有检查时重出包并写入新目标（范围摘要+代码指纹+最新通过证据 Run）；条件不满足只报原因、不写目标；已有 review.md 不覆盖。');
    return 0;
  }
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  const config = readConfig(root);
  const req = reviewRequirement(root, task, config);
  const reviewPath = path.join(task.dir, 'review.md');
  const packPath = path.join(task.dir, 'review-pack.md');

  const autoPrepare = !flags.prepare && req.required && !exists(reviewPath);
  if (flags.prepare || autoPrepare) {
    const ts = reviewTargetState(root, task, config);
    if (!ts.ok) {
      if (flags.prepare) {
        console.error(bad(`无法生成评审包：${task.id} 的前置条件未满足，未写入 review-pack.md 或 review.md`));
        for (const e of ts.errors) console.error(`  - ${e}`);
        console.error('  先补齐批准、trail verify 与绑定最新证据的检查（含 trail-check 回执）后，再运行 trail review --prepare。');
        return 1;
      }
      console.log(`评审要求：${req.required ? '必须' : '不需要'} · ${req.reason}`);
      console.log(`review.md：未生成，暂不能出包：${ts.errors.join('；')}。先补齐批准、trail verify 与检查后再运行 trail review。`);
      return 0;
    }
    const target = ts.target;
    const targetJson = JSON.stringify(target);
    const brief = readTaskFile(task, 'brief.md');
    const acs = parseBriefAcs(brief);
    const files = reviewChangedFiles(root, task);
    const head = getHead(root) || '（尚无提交）';
    const pack = [
      `# 评审包：${task.title}`,
      '',
      `- 任务：\`${task.id}\` · 档位 ${task.tier}`,
      `- 评审要求：${req.required ? '必须' : '可选'} · ${req.reason}`,
      `- 仓库：${root}`,
      `- HEAD：${head}`,
      `- 生成时间：${localIso()}`,
      '',
      '## 审阅目标（正式目标，机器回执）',
      '',
      `<!-- trail-review-pack ${targetJson} -->`,
      '',
      `- 范围摘要（scopeFingerprint）：\`${target.scopeFingerprint}\``,
      `- 代码指纹（codeFingerprint）：\`${target.codeFingerprint}\``,
      `- 证据 Run（evidenceRun）：${target.evidenceRun}（最新通过且覆盖全部配置检查的 trail verify 证据）`,
      '',
      '## Reviewer 指令',
      '',
      '你是主 agent 派发的独立只读 review 子代理：只写 review.md，不改实现、不 commit、不 push、不跑重型构建。无子代理能力时由主 agent 降级执行，必须在 review.md 的审查者与结论中注明「主 agent 降级审查（非独立）」。',
      '先读 `.agents/skills/trail-check/references/reviewer.md`，再读本任务目录的 brief/check/evidence/decisions/pitfalls/progress（存在则读）、`git diff HEAD` 与未跟踪文件。',
      `把报告写入 \`.trail/tasks/${task.id}/review.md\`：结论写 \`结论: pass | pass-with-notes | changes-required\`；未关闭阻塞写 \`[未关闭] Blocker:\` / \`[未关闭] Major:\`，不阻塞写 \`[未关闭] Minor:\` 并写归属；已修写 \`[已修复]\`。`,
      '并在 review.md 写入一条与上方目标完全相同的评审回执（HTML 注释里的单个 JSON 对象，scopeFingerprint、codeFingerprint、evidenceRun 三个字段原样采用上方值，不要改写）。范围、代码或证据 Run 变化后旧回执作废：主 agent 重新运行 trail review --prepare，reviewer 做 scoped 复审并替换旧回执。',
      '逐条对照 AC，不只信 check.md 的 pass；每条发现给 file:line 或命令证据；没验证的标「未验证」。',
      '',
      '## 改动文件（相对 HEAD，不含任务记录）',
      '',
      ...(files.length ? files.map((f) => `- ${f}`) : ['- （无）']),
      '',
      '## 验收项',
      '',
      ...(acs.length ? acs.map((n) => `- AC-${n}`) : ['- （未解析到 AC）']),
      '',
      '## brief',
      '',
      '读 `.trail/tasks/' + task.id + '/brief.md`：含 AC 全文、不做什么、约束与 Review Focus。不要只凭本包的 AC 编号下结论。',
      '',
    ].join('\n');
    writeTextAtomic(packPath, pack);
    if (!exists(reviewPath)) writeText(reviewPath, renderTemplate(root, 'review.md', { id: task.id, title: task.title }));
    console.log(ok(`已生成评审包：${rel(root, packPath)}`));
    console.log(`  评审要求：${req.required ? '必须' : '可选'} · ${req.reason}`);
    console.log(`  审阅目标：范围 ${target.scopeFingerprint.slice(0, 12)}… · 代码 ${target.codeFingerprint} · 证据 Run ${target.evidenceRun}`);
    console.log(`  review.md：${exists(reviewPath) ? rel(root, reviewPath) : '未生成'}`);
    console.log('  下一步：主 agent 派 review 子代理（DSH subagent / ZCode trail-reviewer）读 review-pack.md 并写 review.md（结论 + 同目标 trail-review 回执）；无子代理能力时主 agent 降级执行并注明「主 agent 降级审查（非独立）」；完成后运行 trail review 查看状态。');
    return 0;
  }

  console.log(`评审要求：${req.required ? '必须' : '不需要'} · ${req.reason}`);
  if (!exists(reviewPath)) {
    console.log(`review.md：未生成${req.required ? '（批准、最新证据与检查都有效后，运行 trail review 会自动生成骨架）' : '（可选；需要可选评审包用 trail review --prepare）'}`);
    return 0;
  }
  const text = readText(reviewPath);
  const pr = parseReview(text);
  const badDoc = isPlaceholder(text) || text.includes('待填写');
  console.log(`review.md：${rel(root, reviewPath)}${badDoc ? '（仍有占位/未填）' : ''}`);
  console.log(`  结论：${pr.verdict || '未填写'}`);
  console.log(`  未关闭 Blocker/Major：${pr.openBlocking.length ? pr.openBlocking.length : '无'}`);
  if (pr.openUnparsed && pr.openUnparsed.length) console.log(`  未解析的未关闭项：${pr.openUnparsed.length}（需写成 [未关闭] Blocker/Major/Minor）`);
  if (pr.openMinor.length) console.log(`  未关闭 Minor：${pr.openMinor.length}（写进 progress.md Deferred minors 或 check.md 未修项）`);
  if (pr.openBlocking.length) for (const line of pr.openBlocking.slice(0, 5)) console.log(`  - ${clip(line, 160)}`);
  if (req.required || exists(packPath)) {
    const rg = reviewGate(root, task, config);
    if (rg.state === 'passed') console.log('  绑定：评审包目标、review.md 回执与当前范围/代码指纹/最新证据 Run 一致');
    else if (rg.state === 'stale' || rg.state === 'needed') {
      const msg = rg.errors.filter((e) => /回执|目标|评审包|评审已过期/.test(e)).join('；') || rg.errors.join('；');
      console.log(`  绑定：未确认或已过期${msg ? `（${clip(msg, 240)}）` : ''}`);
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// close
// ---------------------------------------------------------------------------

function uniqueQuickId(root) {
  let id = `q-${localDateTimeCompact()}`;
  const existing = new Set();
  for (const f of journalFiles(root)) {
    for (const m of readText(f).matchAll(/\bq-\d{8}-\d{6}(?:-\d+)?\b/g)) existing.add(m[0]);
  }
  if (!existing.has(id)) return id;
  for (let i = 2; i < 1000; i += 1) {
    if (!existing.has(`${id}-${i}`)) return `${id}-${i}`;
  }
  return `${id}-${Math.floor(Math.random() * 1e6)}`;
}

function closeQuick(root, flags) {
  ensureGitRepo(root);
  const config = readConfig(root);
  const active = listActiveTasks(root);
  if (active.length > 0) {
    fail(`有活跃任务 ${active[0].id}：先收尾它，或等它完成后再走 Quick（v1 收尾提交整个工作区，避免把任务改动混进 Quick）。`);
  }
  const worktreeActive = listWorktreeActiveTasks(root);
  if (worktreeActive.length > 0) {
    const refs = worktreeActive.map((w) => `${w.task.id}（目录 ${w.path}）`).join('、');
    fail(`worktree 里已有活跃任务：${refs}。v1 一次只允许一个活跃任务；请切换到对应 worktree 目录先收尾它，再走 Quick。`);
  }
  for (const k of ['title', 'why', 'what', 'verify']) {
    if (!flags[k] || !String(flags[k]).trim()) fail(`Quick 需要 --${k} "..."（title / why / what / verify 都必填）`);
  }
  const type = flags.type || 'chore';
  if (!COMMIT_TYPES.includes(type)) fail(`--type 只能是：${COMMIT_TYPES.join(' / ')}`);
  const wantCommit = shouldCommit(flags, config);
  if (wantCommit) assertCommitReady(root);
  const id = uniqueQuickId(root);
  const title = String(flags.title).trim();
  const at = localIso();
  const lines = [];
  lines.push(`## ${localDate()} ${localTime()} · quick · ${title}`);
  lines.push('');
  lines.push(`- 编号：\`${id}\``);
  lines.push(`- 做了什么：${String(flags.what).trim()}`);
  lines.push(`- 为什么：${String(flags.why).trim()}`);
  lines.push(`- 验证：${String(flags.verify).trim()}`);
  lines.push(`- 坑：${flags.pitfall && String(flags.pitfall).trim() ? String(flags.pitfall).trim() : '无'}`);
  lines.push(`- 提交：${wantCommit ? `本次提交（消息含 [${id}]，git log --grep ${id} 可查）` : '未提交（--no-commit 或配置关闭）'}`);
  const journalFile = appendJournal(root, lines.join('\n'));
  writeNow(root);
  let commit = null;
  if (wantCommit) {
    commit = commitAll(root, resolveCommitMessage(flags, type, title, id));
  }
  console.log(ok(`Quick 已收尾：${title}`));
  console.log(`  编号：${id}`);
  console.log(`  journal：${rel(root, journalFile)}`);
  if (commit) console.log(`  提交：${commit.short} · ${commit.message}`);
  else console.log(warn('未提交（--no-commit 或配置 commit=false）；代码与 journal 仍在工作区。'));
  return 0;
}

function validateFinish(root, task, config, type) {
  const errors = [];
  const warnings = [];
  const pushUnique = (items) => {
    for (const e of items) if (e && !errors.includes(e)) errors.push(e);
  };
  const brief = readTaskFile(task, 'brief.md');
  const acs = parseBriefAcs(brief);
  if (!brief || isPlaceholder(brief)) errors.push('brief.md 缺失或仍有 trail:placeholder 占位符');
  else if (brief.includes('待填写')) errors.push('brief.md 里还有「待填写」提示未替换');
  if (acs.length === 0) errors.push('brief.md 的「验收（AC）」里没有 AC-n 验收项');

  if (task.tier === 'deep') {
    const design = readTaskFile(task, 'design.md');
    const plan = readTaskFile(task, 'plan.md');
    if (!isFilledDoc(design, 40)) errors.push('Deep 档缺少合格的 design.md（不能是占位符）');
    if (!isFilledDoc(plan, 40)) errors.push('Deep 档缺少合格的 plan.md（不能是占位符）');
  }

  // 批准绑定当前范围：未批准、旧任务缺 approved_scope、或批准后范围变了都拒绝。
  const ag = approvalGate(task);
  if (!task.approvedAt || ag.state === 'changed' || ag.state === 'unconfirmed') pushUnique(ag.errors);

  const cg = checkGate(root, task, config);
  const { check, verdict } = cg;
  pushUnique(cg.errors);

  const decisions = readTaskFile(task, 'decisions.md');
  if (!hasExplicitNoneOrEntries(decisions, 'D')) errors.push('decisions.md 仍未填写（没有决策就写一行「无。」，有就写 D1…；去掉占位符）');
  const pitfalls = readTaskFile(task, 'pitfalls.md');
  if (!hasExplicitNoneOrEntries(pitfalls, 'P')) errors.push('pitfalls.md 仍未填写（没有坑就写一行「无。」，有就写 P1…；去掉占位符）');
  const journal = readTaskFile(task, 'journal-entry.md');
  const jr = parseJournalEntry(journal);
  if (!jr.ok) errors.push(...jr.problems);

  // 评审门：Deep 必做；Standard 超阈值/命中风险路径；Quick 跳过；config.review.mode 可调
  const rg = reviewGate(root, task, config);
  const reviewReq = rg.req;
  pushUnique(rg.errors);
  if (task.state && task.state.dirty_at_start) {
    warnings.push(`任务开始时工作区已有未提交改动（${clip(String(task.state.dirty_at_start), 120)}）；close 的 git add -A 会把它们一起提交`);
  }

  const eg = evidenceGate(root, task, config);
  const ev = eg.ev;
  const current = eg.current;
  pushUnique(eg.errors);
  const runs = readEvidenceRuns(root, task.dir);
  const hasRed = runs.some((r) => r && (r.result === 'red' || r.red === true));
  if (type === 'fix' && ev && ev.result === 'pass' && !hasRed) {
    const msg = '没有 RED 证据：修前先运行 trail verify --red --cmd "<复现命令>" 记录预期失败，修后正常 verify 记 GREEN';
    if (task.tier === 'deep') errors.push(`Deep 的 --type fix 收尾需要${msg}`);
    else warnings.push(`提示：--type fix ${msg}`);
  }

  const residual = check ? residualRisks(check) : null;
  let passedAcs = 0;
  if (cg.parsed) {
    passedAcs = acs.filter((n) => cg.parsed.acs.get(n) && ['pass', 'waived'].includes(cg.parsed.acs.get(n).result)).length;
  }
  return { errors, warnings, acs, verdict, residual, passedAcs, evidence: ev, current, journal, reviewReq };
}

function closeTask(root, flags, idArg) {
  ensureGitRepo(root);
  const config = readConfig(root);
  const task = resolveActiveTask(root, flags.task || idArg);
  if (task.tier === 'quick') fail(`任务 ${task.id} 不是任务卷宗档位；Quick 直接走 close --quick。`);
  const type = flags.type || 'chore';
  if (!COMMIT_TYPES.includes(type)) fail(`--type 只能是：${COMMIT_TYPES.join(' / ')}`);
  const force = Boolean(flags.force);
  const reason = flags.reason ? String(flags.reason).trim() : '';
  if (flags.force && !reason) fail('--force 必须同时给 --reason "为什么越过硬门"，会在 state 与 journal 留痕。');
  if (force && flags.commit && flags['no-commit']) fail('--commit 与 --no-commit 不能同时使用。');
  const wantCommit = shouldCommit(flags, config);
  const validation = validateFinish(root, task, config, type);
  let forcedGaps = [];
  if (validation.errors.length > 0) {
    if (!force) {
      console.error(bad(`收尾被拒绝：${task.id}（${validation.errors.length} 项硬门未过）`));
      for (const e of validation.errors) console.error(`  ✗ ${e}`);
      console.error('');
      console.error('修完缺口后重跑 trail close。若确有紧急情况，可用 --force --reason "原因" 越过，但会在 state 与 journal 留痕。');
      return 1;
    }
    forcedGaps = [...validation.errors];
    console.log(warn(`--force：将越过 ${forcedGaps.length} 项硬门（原因：${reason}）`));
    for (const e of forcedGaps) console.log(`  ! ${e}`);
  }
  if (validation.warnings && validation.warnings.length > 0) {
    console.log(warn('收尾提醒（不阻塞）：'));
    for (const w of validation.warnings) console.log(`  ! ${w}`);
  }
  if (wantCommit) assertCommitReady(root);

  const archiveMonth = localMonth();
  const archiveDir = path.join(trailPaths(root).archive, archiveMonth, task.id);
  if (exists(archiveDir)) fail(`归档目录已存在：${rel(root, archiveDir)}（任务可能已归档；不要重复收尾）`);

  const journalBody = journalEntryBody(validation.journal);
  const finishedAt = localIso();
  const statePatch = {
    status: 'archived',
    stage: 'done',
    finished_at: finishedAt,
    next: '',
  };
  if (force) {
    statePatch.forced = true;
    statePatch.forced_reason = reason;
    statePatch.forced_gaps = forcedGaps;
  }
  updateState(root, task.dir, statePatch);
  ensureDir(path.dirname(archiveDir));
  fs.renameSync(task.dir, archiveDir);

  const lines = [];
  lines.push(`## ${localDate()} · ${task.id} · ${task.title}`);
  lines.push('');
  lines.push(`- 档位：${task.tier} · 归档：\`${rel(root, archiveDir)}/\``);
  lines.push(`- 检查：${validation.verdict || '未知'}（AC ${validation.passedAcs}/${validation.acs.length}）${validation.residual ? ` · 残余风险：${validation.residual}` : ''}`);
  if (force) lines.push(`- forced：是 — ${reason}（越过：${forcedGaps.map((g) => clip(g, 70)).join('；')}）`);
  lines.push(`- 提交：${wantCommit ? `本次提交（消息含 [${task.id}]，git log --grep ${task.id} 可查）` : '未提交（--no-commit 或配置关闭）'}`);
  lines.push('');
  if (journalBody) lines.push(journalBody);
  const journalFile = appendJournal(root, lines.join('\n'));
  writeNow(root);

  let commit = null;
  if (wantCommit) {
    commit = commitAll(root, resolveCommitMessage(flags, type, task.title, task.id));
  }

  console.log(ok(`已收尾并归档：${task.id}`));
  console.log(`  归档：${rel(root, archiveDir)}/`);
  console.log(`  journal：${rel(root, journalFile)}`);
  console.log(`  检查：${validation.verdict} · AC ${validation.passedAcs}/${validation.acs.length}${validation.residual ? ` · 残余风险：${validation.residual}` : ''}`);
  if (commit) console.log(`  提交：${commit.short} · ${commit.message}`);
  else console.log(warn('未提交（--no-commit 或配置 commit=false）；代码与记录留在工作区，记得自己提交并带上任务 ID。'));
  if (force) console.log(warn(`本次收尾带 --force（原因：${reason}），已在 state 与 journal 留痕。`));
  console.log('  下一步：新会话运行 `node .trail/trail.mjs resume` 可看到这次交接；或继续下一个任务。');
  return 0;
}

export function cmdClose(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    quick: { type: 'boolean' },
    title: { type: 'string' },
    why: { type: 'string' },
    what: { type: 'string' },
    verify: { type: 'string' },
    pitfall: { type: 'string' },
    type: { type: 'string' },
    message: { type: 'string' },
    task: { type: 'string' },
    force: { type: 'boolean' },
    reason: { type: 'string' },
    commit: { type: 'boolean' },
    'no-commit': { type: 'boolean' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log(helpText());
    return 0;
  }
  if (flags.quick) return closeQuick(root, flags);
  return closeTask(root, flags, positionals[0]);
}

// ---------------------------------------------------------------------------
// resume / status / recall / doctor
// ---------------------------------------------------------------------------

export function cmdResume(root, argv) {
  const { flags } = parseArgs(argv, { hook: { type: 'boolean' }, help: { type: 'boolean' } });
  if (flags.help) {
    console.log('用法：trail resume [--hook]');
    console.log('只读打印续接卡：当前/上次任务、为什么、trail next 的机器建议、state.next 人读备注、关键决策、已知坑、证据是否过期、最近 journal、仓库状态。不路由、不自动推进。');
    return 0;
  }
  console.log(buildResume(root, { hook: Boolean(flags.hook) }));
  return 0;
}

export function cmdNext(root, argv) {
  const { flags, positionals } = parseArgs(argv, { help: { type: 'boolean' } });
  if (flags.help) {
    console.log('用法：trail next');
    console.log('只读判定当前活跃任务的下一步：输出动作、原因、是否需要人、收尾提交是否需用户同意；不改任务记录、NOW、evidence、日志或工作区。');
    console.log('动作：idle / blocked / wait-approval / trail-think / trail-build / trail-check / trail-review / trail-finish。');
    return 0;
  }
  if (positionals.length > 0) fail('trail next 不接受参数；它只读判定当前活跃任务。');
  console.log(formatNext(evaluateNext(root)));
  return 0;
}

export function cmdStatus(root, argv) {
  const { flags } = parseArgs(argv, { help: { type: 'boolean' } });
  if (flags.help) {
    console.log('用法：trail status');
    return 0;
  }
  const config = readConfig(root);
  const active = listActiveTasks(root);
  const worktrees = listWorktreeActiveTasks(root);
  const last = latestArchivedTask(root);
  const entries = readJournalEntries(root, 1);
  let branch = '(unknown)';
  let files = [];
  try {
    branch = getBranch(root);
    files = changedFiles(root);
  } catch {
    /* ignore */
  }
  console.log(`Trail ${VERSION} · ${localIso()}`);
  console.log('');
  console.log('活跃任务：');
  if (active.length === 0) console.log(worktrees.length > 0 ? '  （本根无）' : '  （无）');
  for (const t of active) {
    console.log(`  - ${t.id} · ${t.title}（${t.tier} · ${t.stage}）`);
    console.log(`    下一步：${t.next || '—'}${t.blockers ? ` · 阻塞：${t.blockers}` : ''}`);
    if (t.approvedAt) {
      const ag = approvalGate(t);
      const scopeNote = ag.ok ? '' : ag.state === 'changed' ? '（批准范围已变化，需重新批准）' : ag.state === 'unconfirmed' ? '（缺 approved_scope，需重新批准确认）' : '（批准范围未确认）';
      console.log(`    批准：${t.approvedAt}${scopeNote}`);
    }
    const es = evidenceStatus(root, t, config);
    console.log(`    验证：${es.label}`);
  }
  if (worktrees.length > 0) {
    console.log('');
    console.log('worktree 活跃任务：');
    for (const w of worktrees) {
      const t = w.task;
      console.log(`  - ${t.id} · ${t.title}（${t.tier} · ${t.stage}）· 目录 \`${w.path}/\``);
      console.log(`    下一步：${t.next || '—'}${t.blockers ? ` · 阻塞：${t.blockers}` : ''}`);
      console.log('    请切到该目录运行命令；主根不代它推进，也不代它计算范围或代码指纹。');
    }
  }
  console.log('');
  console.log(`最近归档：${last ? `${last.id} · ${last.title}（${last.finishedAt || '—'}）` : '（无）'}`);
  console.log(`最近 journal：${entries[0] ? entries[0].heading : '（无）'}`);
  console.log(`仓库：${branch} · 未提交改动 ${files.length} 个文件`);
  console.log(`检查配置：${config.checks.length ? config.checks.map((c, i) => normalizeCheck(c, i).name + ' → ' + normalizeCheck(c, i).cmd).join('；') : '（空：先配置 .trail/config.json 或 trail verify --cmd "..."）'}`);
  return 0;
}

export function cmdRecall(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    limit: { type: 'string' },
    scope: { type: 'string' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail recall <词...> [--limit 30] [--scope all|trail|docs]');
    console.log('在 .trail/ 的任务、归档、journal，以及 config.knowledgePaths 指定的文档里按行检索（多个词 AND）。输出 路径:行号: 摘录。');
    console.log('文档顶部 frontmatter 可写 status: superseded 与 superseded_by: <仓库根相对路径>（只认文档顶部）；命中旧文仍展示，并标出最多 5 跳的现行替代链。目标缺失、仓库外、非文件、循环等会提示已取代关系异常；达到 --limit 上限时提示可能还有更多。');
    return 0;
  }
  const query = positionals.join(' ').trim();
  if (!query) fail('缺少要查的词：trail recall "按标签筛选"');
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const limit = Math.max(1, Math.min(100, Number(flags.limit) || 30));
  const scope = flags.scope || 'all';
  if (!['all', 'trail', 'docs'].includes(scope)) fail('--scope 只能是 all / trail / docs');
  const config = readConfig(root);
  const p = trailPaths(root);
  const files = [];
  const addFile = (f) => {
    if (exists(f)) files.push(f);
  };
  if (scope !== 'docs') {
    for (const dir of [p.tasks, p.archive, p.journal]) {
      for (const f of listFiles(dir, { filter: (x) => /\.(md|jsonl|txt|json)$/i.test(x) })) files.push(f);
    }
    for (const f of [p.now, p.voice, p.index]) addFile(f);
  }
  if (scope !== 'trail') {
    for (const k of config.knowledgePaths || []) {
      const target = path.join(root, k);
      if (!exists(target)) continue;
      const st = fs.statSync(target);
      if (st.isDirectory()) {
        for (const f of listFiles(target, { filter: (x) => /\.(md|txt)$/i.test(x), skipDirs: ['node_modules', '.git'] })) files.push(f);
      } else if (st.isFile() && /\.(md|txt)$/i.test(target)) {
        files.push(target);
      }
    }
    const agents = path.join(root, 'AGENTS.md');
    if (exists(agents)) files.push(agents);
  }
  const seen = new Set();
  const results = [];
  const metaCache = new Map();
  const frontmatterOf = (abs) => {
    if (metaCache.has(abs)) return metaCache.get(abs);
    let data = null;
    try {
      data = parseFrontmatter(fs.readFileSync(abs, 'utf8')).data;
    } catch {
      data = null;
    }
    metaCache.set(abs, data);
    return data;
  };
  const isSuperseded = (data) => typeof data?.status === 'string' && data.status.trim().toLowerCase() === 'superseded';
  const supersessionLink = (data) => {
    const value = data ? data.superseded_by : undefined;
    if (value === undefined || value === null) return { kind: 'none', raw: '' };
    if (typeof value !== 'string') return { kind: 'invalid', raw: '' };
    const raw = value.trim();
    return raw ? { kind: 'ok', raw } : { kind: 'none', raw: '' };
  };
  const supersessionNotice = (startAbs) => {
    const start = frontmatterOf(startAbs);
    if (!start) return null;
    const startStatus = isSuperseded(start);
    const first = supersessionLink(start);
    if (first.kind === 'invalid') return `已取代关系异常：${rel(root, startAbs)}（superseded_by 不是字符串）`;
    if (first.kind === 'none') return startStatus ? `已取代关系异常：${rel(root, startAbs)}（标记为 superseded 但缺 superseded_by）` : null;
    const chain = [rel(root, startAbs)];
    let realRoot = path.resolve(root);
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      /* 使用解析后的 root */
    }
    let seenStart = path.resolve(startAbs);
    try {
      seenStart = fs.realpathSync(startAbs);
    } catch {
      /* 使用解析后的 startAbs */
    }
    const seenFiles = new Set([seenStart]);
    let hops = 0;
    let raw = first.raw;
    let fault = '';
    while (true) {
      if (hops >= 5) {
        fault = '超过 5 跳';
        break;
      }
      if (path.isAbsolute(raw)) {
        chain.push(raw.split(path.sep).join('/'));
        fault = '目标在仓库外';
        break;
      }
      const nextAbs = path.resolve(root, raw);
      const nextRel = path.relative(root, nextAbs);
      if (!nextRel) {
        chain.push('.');
        fault = '目标不是文件';
        break;
      }
      if (nextRel === '..' || nextRel.startsWith(`..${path.sep}`) || path.isAbsolute(nextRel)) {
        chain.push(nextRel.split(path.sep).join('/'));
        fault = '目标在仓库外';
        break;
      }
      chain.push(nextRel.split(path.sep).join('/'));
      let realNext;
      try {
        realNext = fs.realpathSync(nextAbs);
      } catch {
        fault = '目标缺失';
        break;
      }
      const realRel = path.relative(realRoot, realNext);
      if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        fault = '目标在仓库外';
        break;
      }
      let stat;
      try {
        stat = fs.statSync(nextAbs);
      } catch {
        fault = '目标缺失';
        break;
      }
      if (!stat.isFile()) {
        fault = '目标不是文件';
        break;
      }
      if (seenFiles.has(realNext)) {
        fault = '循环';
        break;
      }
      seenFiles.add(realNext);
      hops += 1;
      const next = frontmatterOf(nextAbs);
      const link = supersessionLink(next);
      if (link.kind === 'invalid') {
        fault = 'superseded_by 不是字符串';
        break;
      }
      if (link.kind === 'none') {
        if (isSuperseded(next)) fault = '标记为 superseded 但缺 superseded_by';
        break;
      }
      raw = link.raw;
    }
    if (fault) return `已取代关系异常：${chain.join(' → ')}（${fault}）`;
    return chain.length > 1 ? `已取代：${chain.join(' → ')}` : null;
  };
  for (const file of files) {
    const abs = path.resolve(file);
    if (seen.has(abs)) continue;
    seen.add(abs);
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\u0000')) continue;
    const lines = text.split(/\r?\n/);
    let perFile = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const lower = lines[i].toLowerCase();
      if (terms.every((t) => lower.includes(t))) {
        results.push({ file: rel(root, abs), abs, line: i + 1, snippet: clip(lines[i].trim(), 240) });
        perFile += 1;
        if (perFile >= 3 || results.length >= limit) break;
      }
    }
    if (results.length >= limit) break;
  }
  if (results.length === 0) {
    console.log(`未找到包含「${query}」的记录。可以换更短的词、近义词，或检查 .trail/config.json 的 knowledgePaths。`);
    return 0;
  }
  const notices = [];
  const noticedFiles = new Set();
  for (const r of results) {
    if (noticedFiles.has(r.abs)) continue;
    noticedFiles.add(r.abs);
    const notice = supersessionNotice(r.abs);
    if (notice) notices.push(notice);
  }
  const atLimit = results.length >= limit ? '（达到 --limit 上限，可能还有更多；换更窄的词或加 --limit）' : '';
  console.log(`找到 ${results.length} 条（词：${query}）${atLimit}：`);
  for (const notice of notices) console.log(notice);
  for (const r of results) console.log(`${r.file}:${r.line}: ${r.snippet}`);
  console.log('');
  console.log('要继续读原文，用编辑器/read 工具打开对应路径；本命令只读，不改文件。');
  return 0;
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

export function cmdDoctor(root, argv) {
  const { flags } = parseArgs(argv, { help: { type: 'boolean' } });
  if (flags.help) {
    console.log('用法：trail doctor');
    return 0;
  }
  const p = trailPaths(root);
  const config = readConfig(root);
  const rows = [];
  const add = (level, label, detail = '') => rows.push({ level, label, detail });
  const mask = (s) => (colorEnabled() ? s : s.replace(/[✓!✗·]/g, '').trim());

  // git
  try {
    ensureGitRepo(root);
    const head = getHead(root);
    add('pass', 'Git 仓库', `${getBranch(root)} · HEAD ${head ? head.slice(0, 7) : '（尚无提交）'}`);
  } catch (err) {
    add('fail', 'Git 仓库', err.message.split('\n')[0]);
  }

  // manifest / installed files
  if (exists(p.manifest)) {
    try {
      const m = JSON.parse(readText(p.manifest));
      const entries = Object.entries(m.files || {});
      const missing = [];
      const changed = [];
      for (const [relPath, hash] of entries) {
        const abs = path.join(root, ...relPath.split('/'));
        if (!exists(abs)) missing.push(relPath);
        else if (!matchesManagedHash(abs, hash)) changed.push(relPath);
      }
      if (missing.length) add('fail', '受管文件', `缺失 ${missing.length} 个：${missing.slice(0, 5).join('、')}${missing.length > 5 ? '…' : ''}`);
      else if (changed.length) add('warn', '受管文件', `${changed.length} 个与 manifest 不一致（手动改过？重装可刷新 manifest）：${changed.slice(0, 5).join('、')}${changed.length > 5 ? '…' : ''}`);
      else add('pass', '受管文件', `${entries.length} 个与 manifest 一致（Trail ${m.kitVersion || '?'}）`);
    } catch (err) {
      add('warn', '受管文件', `.install-manifest.json 解析失败：${err.message}`);
    }
  } else {
    add('warn', '受管文件', '没有 .install-manifest.json（首次安装/自举后运行 node install.mjs --target .）');
  }

  // skills
  const missingSkills = [];
  const badSkills = [];
  for (const name of SKILL_NAMES) {
    const dir = path.join(root, '.agents', 'skills', name);
    const f = path.join(dir, 'SKILL.md');
    if (!exists(f)) {
      missingSkills.push(name);
      continue;
    }
    const fm = parseFrontmatter(readText(f)).data;
    const desc = String(fm.description || '');
    if (fm.name !== name) badSkills.push(`${name}: name=${fm.name || '缺失'}`);
    if (!desc) badSkills.push(`${name}: 缺 description`);
    else if (desc.length > 240) badSkills.push(`${name}: description ${desc.length} 字（建议 ≤240）`);
  }
  if (missingSkills.length) add('fail', '共享技能', `缺少：${missingSkills.join('、')}`);
  else if (badSkills.length) add('fail', '共享技能', badSkills.join('；'));
  else add('pass', '共享技能', `${SKILL_NAMES.length} 个目录包在 .agents/skills/，name 与目录一致、description 合规`);

  // zcode commands / agents
  const cmdMissing = SKILL_NAMES.filter((n) => !exists(path.join(root, '.zcode', 'commands', `${n}.md`)));
  if (cmdMissing.length === SKILL_NAMES.length) add('warn', 'ZCode 命令', '未安装 .zcode/commands/trail-*.md（DSH 不需要；ZCode 可重装）');
  else if (cmdMissing.length) add('warn', 'ZCode 命令', `缺少 ${cmdMissing.join('、')}`);
  else add('pass', 'ZCode 命令', `${SKILL_NAMES.length} 个薄命令存在（/trail-* 或 $trail-*）`);
  const agentMissing = AGENT_NAMES.filter((n) => !exists(path.join(root, '.zcode', 'agents', `${n}.md`)));
  const badAgents = AGENT_NAMES.filter((n) => {
    const f = path.join(root, '.zcode', 'agents', `${n}.md`);
    if (!exists(f)) return false;
    const fm = parseFrontmatter(readText(f)).data;
    return fm.name !== n || !fm.description;
  });
  if (agentMissing.length === AGENT_NAMES.length) add('warn', 'ZCode 子代理', '未安装 .zcode/agents/trail-*.md（DSH 不需要；ZCode 可重装）');
  else if (agentMissing.length) add('warn', 'ZCode 子代理', `缺少 ${agentMissing.join('、')}`);
  else if (badAgents.length) add('warn', 'ZCode 子代理', `name/description 不合规：${badAgents.join('、')}`);
  else add('pass', 'ZCode 子代理', `${AGENT_NAMES.length} 个定义存在（trail-builder / trail-checker / trail-reviewer）`);

  // AGENTS block
  const agents = exists(path.join(root, 'AGENTS.md')) ? readText(path.join(root, 'AGENTS.md')) : '';
  if (agents.includes('<!-- TRAIL:START -->') && agents.includes('<!-- TRAIL:END -->')) add('pass', 'AGENTS.md', 'Trail 路由块存在（两宿主都会读根 AGENTS.md）');
  else add('fail', 'AGENTS.md', '缺少 <!-- TRAIL:START --> … <!-- TRAIL:END --> 路由块；重装 install.mjs 可写入');

  // config / voice / templates
  if (config.checks.length === 0) add('warn', '检查配置', '.trail/config.json 的 checks 为空；trail verify 前请配置或用 --cmd');
  else add('pass', '检查配置', config.checks.map((c, i) => `${normalizeCheck(c, i).name} → ${normalizeCheck(c, i).cmd}`).join('；'));
  if (exists(p.voice)) add('pass', '语气契约', '.trail/voice.md 存在');
  else add('fail', '语气契约', '.trail/voice.md 缺失（重装可写入模板）');
  if (exists(path.join(p.templates, 'voice.md')) && exists(p.config) && exists(p.index)) {
    add('pass', '记录骨架', `.trail/{templates,config.json,INDEX.md} 齐全${exists(p.now) ? '；NOW.md 已生成' : '；NOW.md 是本地生成记录，尚未生成（首次写入时自动创建）'}`);
  } else add('fail', '记录骨架', '.trail/ 下 templates / config.json / INDEX.md 有缺失；重装 install.mjs');

  // zcode hooks
  const zc = path.join(root, '.zcode', 'config.json');
  if (exists(zc)) {
    try {
      const txt = readText(zc);
      const cfg = JSON.parse(txt);
      const events = cfg?.hooks?.events || {};
      const hasTrail = /zcode-hook\.mjs/.test(txt);
      if (!hasTrail) add('warn', 'ZCode hooks', '未配置 Trail hook（DSH 不需要；ZCode 重装并允许合并 hooks）');
      else if (cfg?.hooks?.enabled !== true) add('warn', 'ZCode hooks', '已写 Trail hook 但 hooks.enabled 不是 true');
      else {
        const eventsFound = Object.entries(events).filter(([, arr]) => JSON.stringify(arr).includes('zcode-hook.mjs')).map(([k]) => k);
        add('pass', 'ZCode hooks', `${eventsFound.join(' + ')} 已配置；工作区 hooks 需在 ZCode 设置→钩子手动信任后才生效（doctor 无法检测是否已信任）`);
      }
    } catch (err) {
      add('warn', 'ZCode hooks', `.zcode/config.json 解析失败：${err.message}`);
    }
  } else {
    add('warn', 'ZCode hooks', '没有 .zcode/config.json：ZCode 不会自动注入续接卡；DSH 不受影响');
  }

  // active tasks
  const active = listActiveTasks(root);
  const worktrees = listWorktreeActiveTasks(root);
  const activeTotal = active.length + worktrees.length;
  if (activeTotal === 0) add('pass', '活跃任务', '无（可开新任务，或 Quick 小修）');
  else if (activeTotal > 1) {
    const where = [];
    if (active.length > 0) where.push(`本根：${active.map((t) => t.id).join('、')}`);
    if (worktrees.length > 0) where.push(`worktree：${worktrees.map((w) => `${w.task.id}（${w.path}）`).join('、')}`);
    add('warn', '活跃任务', `有 ${activeTotal} 个：${where.join('；')}（v1 一次只允许一个，请确认保留哪个）`);
  } else if (worktrees.length === 1) {
    const w = worktrees[0];
    add('pass', '活跃任务', `${w.task.id} · ${w.task.tier}/${w.task.stage} · worktree ${w.path}（主根不代推进，请切到该目录）`);
  } else {
    const t = active[0];
    const ag = approvalGate(t);
    const es = evidenceStatus(root, t, config);
    if (t.approvedAt && !ag.ok) add('warn', '活跃任务', `${t.id} · ${ag.errors.join('；')}`);
    else if (t.approvedAt && es.state === 'stale') add('warn', '活跃任务', `${t.id} · 已批准但证据过期或未绑定：重新 trail verify`);
    else add('pass', '活跃任务', `${t.id} · ${t.tier}/${t.stage} · ${es.label}`);
  }

  console.log(`Trail doctor · ${VERSION} · ${root}`);
  console.log('');
  let failed = 0;
  let warned = 0;
  for (const r of rows) {
    const icon = r.level === 'pass' ? ok('PASS') : r.level === 'warn' ? warn('WARN') : bad('FAIL');
    console.log(`${icon} ${r.label}${r.detail ? ` — ${r.detail}` : ''}`);
    if (r.level === 'fail') failed += 1;
    if (r.level === 'warn') warned += 1;
  }
  console.log('');
  console.log(failed === 0 ? ok(`doctor 通过${warned ? `（${warned} 条警告）` : ''}`) : bad(`doctor 发现 ${failed} 项失败${warned ? `、${warned} 条警告` : ''}`));
  return failed === 0 ? 0 : 1;
}
