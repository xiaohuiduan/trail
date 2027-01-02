import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { localVersion, localVersionLabel } from './version.mjs';
import { killProcessTree, checkSpawnOptions } from './process-tree.mjs';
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
  listActiveTaskLocations,
  listArchivedTasks,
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
  resolveSession,
  sessionLabel,
  ownerLabel,
  ownerStoredLabel,
  makeOwner,
  readOwner,
  ownersDir,
  ownerFileRel,
  createOwnerExclusive,
  writeOwner,
  removeOwner,
  ensureTaskWritable,
  claimOwner,
  ownerBelongsTo,
} from './session.mjs';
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
  mainWorktreeRoot,
  withGitReadCache,
  invalidateGitReadCache,
} from './git.mjs';
import { cleanupTrailWorktrees, scanCleanup } from './cleanup.mjs';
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
import { cmdPanel, panelHelpText } from './panel.mjs';
export { cmdPanel };
import { cmdMerge, mergeHelpText } from './merge.mjs';
export { cmdMerge };
import { getHost, listHostIds } from './hosts.mjs';
import { inspectHostHook, hookTrustHint } from './hooks.mjs';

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
  return `Trail ${localVersion()} — 仓库内、可续接的个人 AI 编码工作流

用法：node .trail/trail.mjs <命令> [参数]

日常：
  new <slug> --title "标题" [--tier standard|deep] [--worktree] [--allow-dirty]
      新建任务（一个工作区一次只允许一个活跃任务；Quick 小修不建任务；config.checks 为空时警告但不阻止）
      普通 new：工作区有未提交改动时默认拒绝，先 commit/stash，或显式 --allow-dirty 记 dirty_at_start 并在 close 警告；
      --worktree：从 HEAD 在 .trail/worktrees/<slug> 建独立分支/worktree（目录和分支由 Trail 调用 Git 创建，不需要当前 agent 工具内置的 worktree 功能），不读取也不要求主工作区干净（脏改动保留在主工作区、不带入新 worktree；--allow-dirty 只适用于普通 new，与 --worktree 不能同用），之后要在该目录工作；其他工作区有任务时可以并行，不自动合并或清理（收尾合并后用 trail cleanup）；从 linked worktree 再 --worktree 会被拒绝，请到主工作树创建
      当前工作区已有其他任务时拒绝并给出可照抄的 --worktree 命令；已识别会话最多持有一个未归档任务（会话变量优先级见下方「宿主与自动 hook」）
  claim [id] [--takeover]
      把当前工作区的活跃任务认领给当前会话（写入 .trail/.runtime/owners/<id>.json，不提交）；不传 id 时要求当前工作区恰好一个活跃任务
      未识别会话失败并提示设置 TRAIL_SESSION_ID；已被其他会话持有需 --takeover 才能接管；不修改任务记录、证据或 journal
  cleanup [--dry-run] [slug...]
      只在主工作树运行：清理 .trail/worktrees/<slug> 下由 Trail 创建、任务已归档、worktree 干净、分支 trail/<slug> 已合入主工作树当前分支且未 locked 的 linked worktree
      删除前先把该 worktree 本地保存的 .trail/archive 归档与 .trail/journal 条目安全合并到主工作树（已有其它记录不改动；同名内容一致不重复写；同名归档内容不同或同任务 journal 条目正文不同视为冲突）
      保留后先 git worktree remove（不带 --force）再 git branch -d trail/<slug>；冲突或写入失败时保留 worktree 与分支并说明原因，不删主工作树已有记录
      不满足条件跳过并给出原因，--dry-run 只列出将迁移的记录、冲突与将清理项（不写不删），不提供强制删除
  merge <slug> [--continue | --abort | --status [--json]]
               [--allow-test-changes --user-confirmed "<用户明确确认的原话>"]
      安全合并已收尾的 Trail worktree 任务（来源分支 trail/<slug>）到主工作树当前分支；只在主工作树运行；先查任务归档/来源与主工作树干净/分支与提交关系/非空检查配置
      在 Git 公共目录 trail-merge/worktree 建隔离 detached worktree：先对主分支当前提交跑冻结的基线检查，再试合并（--no-ff --no-edit）；冲突不自动选择/提交，停在隔离区
      候选阶段把冻结基线清单与合并后配置检查按名字合并：同名检查只执行一次（同时覆盖基线与合并后配置，超时取更短者），新增检查只覆盖合并后配置；不得删除/放宽基线检查；全部通过、覆盖完整且主分支/来源分支未移动、主工作树干净、隔离区干净才 git merge --ff-only
      既有测试文件与检查入口（tests/、*.test.*、*.spec.*、package.json、lockfile、Makefile、运行器配置、CI workflow、scripts/*test* 等）按主分支/来源内容哈希冻结（--status --json 的 testState 可查）：候选修改、删除或改名默认拒绝并列出文件；新增测试与普通业务源码变更允许
      修改既有测试/检查入口只有用户明确确认原话后，才用 --allow-test-changes --user-confirmed "<原话>"（两参数必须成对，单给 --allow-test-changes 拒绝）留痕放行；确认只绑定当前列出的路径与哈希，新增改动需重新确认
      冲突或回归时在隔离 worktree 修复并提交后 --continue 重验；--abort 丢弃隔离区与状态（含过期锁）；--status [--json] 只读查看；锁被占用/重复发起/已合并均拒绝；成功后运行 trail cleanup
      修改测试或检查配置前先取得用户确认并重新批准；不自动解决冲突、不删除或跳过既有检查/测试，不把 --allow-test-changes 当默认选项；详见 trail merge --help
  approve [id] --note "用户原话"
      用户明确批准简报后写入批准时间与范围摘要（approved_scope）；--note 必填且去空白后非空（照录原话，只是协作记录，不证明身份）；standard/deep 收尾硬门之一
      批准后改了 brief（Deep 还含 design/plan）须请用户重新确认，再带新 --note 重新批准；原样重复批准被拒
  checkpoint [id] [--next "下一步"] [--stage think|build|check|finish] [--blockers "阻塞/未决"]
      更新任务状态（每完成一个里程碑 / 遇到阻塞时）
  verify [--name 检查名 | --cmd "命令"] [--task id] [--all] [--red]
      运行 .trail/config.json 里的检查命令；失败默认快停，--all 一次跑完全部；追加证据回执（Run 编号、代码指纹、brief/design/plan 范围摘要、每项 logSha256/tail）
      每项检查在 evidence.md 同时记录实际 cmd 与生效 timeoutMs（--timeout 覆盖后的值）；超时会终止整个子进程树（Windows taskkill /T，类 Unix 进程组），仍按超时记失败
      --red：修 bug 前记录预期失败的基线（exit 0=有失败；全过反而 exit 1）
  review [--prepare] [--task id]
      默认只读：显示评审要求/结论/绑定状态，不写 review-pack.md 或 review.md，也不因任务归属拒绝（任何会话可查询）
      --prepare：唯一写入口；在批准/证据/检查有效时重出包并写入新目标（范围摘要+代码指纹+最新通过证据 Run）与 review.md 骨架（不代写 reviewer 回执），仍检查任务归属；条件不满足只报原因、不写目标；不覆盖已有 review.md
      评审双轴：Spec（需求符合度）与 Standards（项目规范与质量）各自独立给结论与发现、互不改写，写明规范来源（AGENTS.md、.trail/INDEX.md 指向规范、README/docs、既有测试约定；无成文规范写「无成文规范，按现有代码约定检查」）；总体「结论」取两轴最严（两轴均 pass 才 pass；有 changes-required 则总体 changes-required；有未关闭 Blocker/Major 时不得为 pass/pass-with-notes，可注明由哪轴决定）；旧单列表 review.md 仍兼容
  close [id] [--type feat|fix|...] [--message "..."] [--no-commit] [--commit]
      收尾：校验绑定当前状态的硬门 → 写 journal → 归档 → 默认一个原子 commit（不提交 .trail/.runtime/ 与 .trail/NOW.md）；在 linked worktree 收尾后提示合并后运行 trail cleanup
  close --quick --title "..." --why "..." --what "..." --verify "命令 + 结果" [--pitfall "..."] [--type ...] [--message "..."] [--no-commit]
      Quick 小修通道：不建任务卷宗；写一条 journal +（默认）提交；当前工作区已有活跃任务时拒绝（其他 worktree 的任务不影响本工作区 Quick）
  next              只读判定当前活跃任务的下一步：动作、原因、是否需要人、收尾提交是否需用户同意
      按批准范围绑定、阻塞、阶段、check 结论/AC 覆盖与回执、证据新鲜完整与范围、评审目标/回执/结论判定；
      发现所有已注册 worktree（git worktree list；不可用时回退 .trail/worktrees/*）：一个工作区最多一个活跃任务，多工作区各有任务是正常并行
      本会话任务在别的 worktree 时给切换指针（blocked）；本工作区任务由其他会话持有或归属未知时返回 blocked 并给出 claim --takeover 或 --worktree 的具体提示（目录/分支由 Trail 调用 Git 创建，不依赖宿主工具）；主根不代其他工作区判定或计算证据指纹
      不读聊天历史，不用 state.next 路由（它只是人读备注），不改任务记录或工作区
  resume            只读生成续接卡：复述上次目标/进展/决策/坑/证据与 trail next 的机器建议；--hook 为紧凑版（无活跃任务时只给短空闲摘要），不自动推进；按当前会话归属选当前任务，其他活跃任务只列目录与归属
      归档任务完整续接卡在「上次完成」带出 journal-entry.md 的「下一步（归档时记录，可能已过期）」（值为「无」、空或旧归档缺字段时不显示；--hook 不展开，不把 check.md 未修项灌进卡）
  recall <词...>    在 .trail/ 与项目知识/文档中按关键词找原文（路径:行号）；顶部 frontmatter 的 status: superseded / superseded_by 会标出替代链（最多 5 跳）
  status            一屏看所有已发现工作区的活跃任务（本会话 / 其他会话标签 / 未认领 / 归属未知 + 目录）、可清理 worktree、最近归档/journal、当前仓库状态
  doctor            自检安装、技能、AGENTS 块、配置、hook、归属文件、NOW.md 跟踪与 Git 忽略/合并属性，以及各工作区活跃任务（多工作区各有任务是正常状态）
  panel             只读任务面板：一屏查看任务状态与门禁；--json 输出数据，--port 启动本机网页服务
      用法：trail panel [--json] [--repos <目录>...] [--all-repos] [--add-repo <目录>...] [--remove-repo <目录>...] [--list-repos] [--port <端口>] [--index <文件>]
      只读：不修改任务记录、证据、journal、NOW.md 或 owner；只有 --add-repo / --remove-repo 写索引文件（默认 ~/.trail/panel-repos.json）；
      另有 trail init 安装成功时自动登记目标仓库的主工作树根（同一索引；--dry-run / --check / 失败 / uninstall / update 不写）
      --json：stdout 只输出一份 JSON（tasks/repos/summary/skipped/warnings/index）；--repos 可重复或逗号分隔（默认只读当前仓库的主工作树与已注册 worktree）
      --all-repos：读取索引内全部仓库（索引缺失/损坏时返回空任务并在 warnings 说明，不崩）
      --add-repo <目录>：登记仓库到索引（绝对路径、去重）；--remove-repo <目录>：从索引移除（幂等）；损坏索引拒绝覆盖并退出 1
      --list-repos：列出索引仓库与是否存在（--json 机器可读）
      --port <端口>：启动只读网页服务，仅绑定 127.0.0.1（默认 0=自动分配）；页面无外部依赖，自包含 HTML/CSS/JS；Ctrl+C 停止
      数据口径同 trail next：复用 approvalGate / checkGate / evidenceGate / reviewGate；仅当前仓库主工作树计算一次当前代码指纹并复用，
      其他仓库/worktree 不代算当前代码指纹（freshness 标 unchecked）；归档任务按存档快照展示最终结果，缺文件/旧任务缺回执显示「未记录」；
      损坏或无法读取的任务条目跳过并计入 skipped（含路径与原因）。
      示例：trail panel --json  /  trail panel --port 0  /  trail panel --all-repos  /  trail panel --add-repo "../其他仓库"

续接（共享技能 10 个：think / build / check / finish / continue / resume / recall / review / debug / gotchas）：
  trail-continue（各宿主的同名技能入口，支持 /trail-continue）是主 agent 的编排入口：显式续接，或用户说「继续 / 接着做 / 推进下一步」且有活跃任务时加载。
    入口：当轮面包屑已带机器建议（动作 + 截断原因 + 是否需要人与人读备注）且期间没有新的写盘/阶段操作就直接用；没有当轮面包屑（当前宿主未输出 hook 或被禁用）、被截断或每次阶段交接后，运行只读 trail next。
    有子代理能力时，主 agent 只读 trail-think / trail-continue / trail-finish，按 next 派发独立 builder / checker / reviewer（使用宿主提供的子代理能力，例如 DSH subagent 不用 fork，或 ZCode trail-builder / trail-checker / trail-reviewer），只传任务 id、角色、技能路径、阶段/返工类型与任务文件路径，收回结论、改动/报告路径、阻塞项与建议下一步；trail-think / trail-finish 由主 agent 自己执行。无子代理能力时主 agent 加载并执行对应阶段技能。
    停点：无活跃任务、未批准、阻塞或缺信息、需改批准范围/契约/数据/权限、收尾提交前、同一判定无新产出地重复。
    不自动批准 brief、不自动新建任务、不自动提交；「继续」不等于批准或授权提交，收尾提交前须用户当轮明确同意。builder 报告完成而 next 仍是 trail-build 时，主 agent 核对 progress/磁盘成果齐全后才补 checkpoint --stage check 并重判。
  trail next 只读，不用 state.next 路由（它只是人读备注）；trail-resume 只读复述，不自动推进。需要上次任务上下文且本轮没有续接卡（当前宿主无输出 hook，或卡片被截断）时才运行 trail resume；没有东西可读时不重复读。

宿主与自动 hook（12 个：${listHostIds().join(' / ')}）：
  trail init --<宿主> 用规范开关选择一个或多个宿主（可任意组合）：${listHostIds().map((id) => `--${id}`).join(' / ')}；
  没有默认宿主：首次安装必须给至少一个开关（交互终端可弹选择框，首次全部不勾选），非交互或 --dry-run 没给会报错退出 2；
  已安装宿主追加不删除；不接受 --host <id>、宿主别名开关或位置参数；--no-hooks 跳过全部自动 hook；
  --zcode（含 --dsh --zcode）仍自动合并目标已有的非 Trail ZCode hooks，只给 --dsh 而不给 --zcode 时跳过 ZCode hooks；
  --check 只读检查、不要求宿主开关；--uninstall / --update 不属于 trail init（分别用 trail uninstall / trail update，与 init 同用退出 2 且不写文件）。
  JSON 事件型：Claude Code / Codex / Trae / CodeBuddy / Qoder（SessionStart + UserPromptSubmit）、MiniMax Code（仅 SessionStart）；
  扩展/插件型：Pi / OMP（before_agent_start）、OpenCode V2（context）；DSH / Kimi Code 无项目级 hook；ZCode 保持现有 .zcode hooks。
  信任/启用步骤与各宿主未实测范围见 README；安装器不改宿主的用户级配置（~/.claude、~/.codex 等），
  只在 trail init 成功时写 Trail 自己的面板索引 ~/.trail/panel-repos.json（已登记不重复；损坏不覆盖，只警告并提示修复命令）。
  会话身份：TRAIL_SESSION_ID（显式）> DSH_SESSION_ID > ZCODE_SESSION_ID > CODEX_THREAD_ID > CLAUDE_CODE_SESSION_ID > CLAUDE_SESSION_ID；其它宿主只用显式 TRAIL_SESSION_ID。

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
  - 主会话是唯一写状态与证据的会话：checkpoint、verify、approve、review --prepare、close 由主会话执行；
    worker 只改代码并写自己的报告（progress.md/check.md/review.md），不改任务状态与证据、不写回执、
    不 claim --takeover、不设父会话或他人 TRAIL_SESSION_ID；同一任务同一时刻只允许一个写阶段 worker；
    批准只由与用户对话的持有会话记录；修 bug 的 RED 由主会话在修复前记录；checker 读最新通过 Run 与日志、
    不重复全量 verify；没有子代理或主会话自评时在 review.md 注明「主 agent 降级审查（非独立）」。
  - 旧活动任务缺 approved_scope 或旧报告缺回执按未确认：提示重新 trail approve --note、重验并更新检查、重新 --prepare 后 scoped 复审；归档旧任务不重拦。

文件：
  .trail/tasks/<YYYY-MM-DD-slug>/     活跃任务卷宗
  .trail/archive/YYYY-MM/<id>/        已归档任务（永不删除）
  .trail/journal/YYYY-MM.md           追加式短记录
  .trail/.gitattributes               journal/*.md merge=union（受管）
  .trail/.runtime/owners/<id>.json    本机会话归属（不提交）
  <git common dir>/trail-merge/       trail merge 的锁、状态、检查日志与隔离 worktree（不提交，成功或 --abort 后回收隔离区）
  .trail/NOW.md                       本机自动生成的派生缓存，不提交；不要手改
  .trail/voice.md                     语气契约；写 brief/journal/ADR 前必读
  .trail/INDEX.md                     项目知识目录（去哪儿找什么）

示例：
  node .trail/trail.mjs new add-tag-filter --title "给随手记加按标签筛选" --tier standard
  node .trail/trail.mjs approve 2026-12-23-add-tag-filter --note "可以，按这个做"
  node .trail/trail.mjs checkpoint --next "实现筛选接口 + 测试" --stage build
  node .trail/trail.mjs verify
  node .trail/trail.mjs review
  node .trail/trail.mjs panel --json
  node .trail/trail.mjs panel --port 0
  node .trail/trail.mjs verify --red --cmd "npm test -- --grep 复现"
  node .trail/trail.mjs close --type feat
  node .trail/trail.mjs close --quick --title "按钮文案改为保存" --why "与设计稿一致" --what "改 src/App.vue 按钮文案" --verify "npm test — 12 passed"
  node .trail/trail.mjs claim 2026-12-23-add-tag-filter
  node .trail/trail.mjs cleanup --dry-run
  node .trail/trail.mjs merge add-tag-filter
  node .trail/trail.mjs merge add-tag-filter --continue
  node .trail/trail.mjs merge add-tag-filter --status --json
  node .trail/trail.mjs merge add-tag-filter --abort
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
    console.log('一个工作区一次只允许一个活跃任务；--worktree 在 .trail/worktrees/<slug> 建独立 worktree/分支（目录和分支由 Trail 调用 Git 创建，不依赖宿主工具有 worktree 功能；其他工作区有任务时可并行）。');
    console.log('工作区有未提交改动时默认拒绝；--allow-dirty 记录 dirty_at_start。');
    return 0;
  }
  return withGitReadCache(() => runNew(root, flags, positionals));
}

function runNew(root, flags, positionals) {
  const slug = positionals[0];
  if (!slug) fail('缺少 slug：trail new <slug> --title "..."（slug 用小写英文/数字/连字符，如 add-tag-filter）');
  if (flags.worktree && flags['allow-dirty']) fail('--worktree 与 --allow-dirty 不能同时使用。');
  if (!flags.title || !String(flags.title).trim()) fail('需要 --title "一句话标题"。');
  ensureGitRepo(root);
  const config = readConfig(root);
  const tier = flags.tier || (config.defaultTier === 'deep' ? 'deep' : 'standard');
  if (!['standard', 'deep'].includes(tier)) fail('任务档位只能是 standard 或 deep；Quick 小修直接改完用 `trail close --quick ...`，不建任务。');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug || '') || slug.length > 48) {
    fail('slug 只能是小写字母、数字和连字符（例：add-tag-filter），长度 ≤ 48。');
  }
  const session = resolveSession();
  const title = String(flags.title).trim();
  const tierArg = flags.tier ? ` --tier ${tier}` : '';
  const copyableWorktree = `node .trail/trail.mjs new ${slug} --title "${title.replace(/"/g, '\\"')}"${tierArg} --worktree`;
  const worktreeNote =
    '目录和分支由 Trail 调用 Git 创建，不需要当前 agent 工具内置 worktree 功能（--worktree 是 Trail 的选项，不依赖宿主工具）。';
  if (session) {
    const locs = listActiveTaskLocations(root);
    const mine = locs.all.filter((l) => ownerBelongsTo(l.ownerInfo, session));
    if (mine.length > 0) {
      const refs = mine
        .map((l) => `${l.task.id}（${l.task.title}，目录 ${l.path}${l.path === '.' ? `（${l.root}）` : ''}）`)
        .join('、');
      fail(
        `当前会话 ${sessionLabel(session)} 已有未归档任务：${refs}。一个已识别会话最多持有一个活跃任务；先切到对应目录收尾它（trail close ${mine[0].task.id}），或用其他会话 / 设置不同的 TRAIL_SESSION_ID 再新建。`,
      );
    }
  }
  const localActive = listActiveTasks(root);
  if (!flags.worktree && localActive.length > 0) {
    const holder = ownerLabel(readOwner(root, localActive[0].id), session);
    fail(
      `当前工作区已有活跃任务 ${localActive[0].id}（归属：${holder}）。一个工作区一次只允许一个活跃任务；先收尾它（trail close），或改用独立工作树：\n` +
        `  ${copyableWorktree}\n  ` +
        worktreeNote,
    );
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
    // 从 linked worktree 再 --worktree 会建出嵌套二层目录（.trail/worktrees/<old>/.trail/worktrees/<new>），
    // cleanup/merge 只识别主工作树直属的 .trail/worktrees/<slug>，嵌套目录永远管不到。直接拒绝并指路。
    const mainRoot = mainWorktreeRoot(root);
    if (mainRoot) {
      fail(
        `不能在 linked worktree 里再创建 worktree（当前位于 ${root}，主工作树是 ${mainRoot}）；嵌套的 .trail/worktrees/<old>/.trail/worktrees/<slug> 不会被 cleanup/merge 识别。\n` +
          `  请切到主工作树后运行：cd "${mainRoot}" && node .trail/trail.mjs new ${slug} --title "${title.replace(/"/g, '\\"')}"${tierArg} --worktree`,
      );
    }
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
    // 新 worktree/分支已写入 Git：后续查询（状态、NOW、head）必须重新读取。
    invalidateGitReadCache();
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
  if (session) {
    const owner = makeOwner(session);
    if (!createOwnerExclusive(taskRoot, task.id, owner)) writeOwner(taskRoot, task.id, owner);
  }
  // 任务文件与 owner 文件不是 Git 状态：只读 Git 缓存仍有效（worktree 创建处已失效）；
  // writeNow 会重新扫描任务目录，不受 Git 缓存影响。
  writeNow(taskRoot);
  console.log(ok(`已创建任务 ${task.id}（${task.tier}）`));
  if (session) console.log(`  会话归属：${sessionLabel(session)}（.trail/.runtime/owners/${task.id}.json，不提交）`);
  if (flags.worktree) {
    console.log(`  worktree：${rel(root, taskRoot)} · 分支 ${worktreeBranch}（主工作区未动）`);
    console.log(`  目录：${rel(root, path.join(taskRoot, '.trail', 'tasks', task.id))}/`);
    console.log(`  之后请在该 worktree 里工作：cd "${taskRoot}"，再运行 node .trail/trail.mjs ...`);
    console.log(`  收尾合并：在该 worktree 内 trail close 后，到主工作树运行 node .trail/trail.mjs merge ${slug}（隔离 worktree 里做基线/合并后检查，全部通过才快进主分支），成功后再运行 node .trail/trail.mjs cleanup ${slug} 清理该 worktree 与已合入分支。`);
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

export function cmdClaim(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    takeover: { type: 'boolean' },
    task: { type: 'string' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail claim [id] [--takeover]');
    console.log('把当前工作区的活跃任务认领给当前会话：写入 .trail/.runtime/owners/<id>.json（不提交、不改 state.md、不写 journal）。');
    console.log('不传 id 时要求当前工作区恰好一个活跃任务；未识别会话失败并提示设置 TRAIL_SESSION_ID。');
    console.log('已被其他会话持有或归属文件损坏时默认拒绝；带 --takeover 覆盖归属（用于换会话继续旧任务）。');
    return 0;
  }
  return withGitReadCache(() => ctxClaim(root, flags, positionals));
}

function ctxClaim(root, flags, positionals) {
  ensureGitRepo(root);
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  const session = resolveSession();
  const result = claimOwner(root, task.id, session, { takeover: Boolean(flags.takeover) });
  if (result.action === 'already') {
    console.log(ok(`任务 ${task.id} 已由当前会话 ${sessionLabel(session)} 持有（无需重复认领）。`));
    return 0;
  }
  if (result.action === 'claimed') {
    console.log(ok(`已认领任务 ${task.id}：归属当前会话 ${sessionLabel(session)}（${ownerFileRel(task.id)}，不提交）。`));
  } else if (result.action === 'taken') {
    const prev = result.previous ? `${result.previous.host}:${result.previous.session.slice(0, 8)}` : '原会话';
    console.log(ok(`已接管任务 ${task.id}：归属从 ${prev} 转给当前会话 ${sessionLabel(session)}（${ownerFileRel(task.id)}，不提交）。`));
    console.log('  原会话之后的写命令会被拒绝；任务记录、证据与 journal 未被改动。');
  } else {
    console.log(ok(`已修复归属文件并认领任务 ${task.id}：归属当前会话 ${sessionLabel(session)}（${ownerFileRel(task.id)}，不提交）。`));
  }
  console.log('  下一步：运行 trail next 或按 trail-continue 推进。');
  return 0;
}

export function cmdMergeHelp() {
  console.log(mergeHelpText());
  return 0;
}

export function cmdCleanup(root, argv) {
  const { flags, positionals } = parseArgs(argv, {
    'dry-run': { type: 'boolean' },
    help: { type: 'boolean' },
  });
  if (flags.help) {
    console.log('用法：trail cleanup [--dry-run] [slug...]');
    console.log('只在主工作树运行；只处理 .trail/worktrees/<slug> 下由 Trail 调用 Git 创建且已注册的 linked worktree。');
    console.log('条件：任务已归档且无活跃任务、工作区干净、分支 trail/<slug> 已合入主工作树当前分支、未 locked、目录存在。');
    console.log('删除前先把该 worktree 本地保存的 .trail/archive 归档目录与 .trail/journal 条目安全合并到主工作树（不覆盖已有记录；内容一致不重复写；同任务已有不同内容视为冲突）。');
    console.log('先保留归档/journal，再 git worktree remove（不带 --force）确认成功后 git branch -d trail/<slug>；记录冲突或写入失败时保留 worktree 与分支并说明原因，不删主工作树已有记录。');
    console.log('不满足条件跳过并说明原因；--dry-run 只列出将迁移的记录、冲突与将清理项，不写任何文件；不提供强制删除。');
    console.log('合并已收尾的 worktree 任务优先用 trail merge <slug>（隔离 worktree 里先跑基线检查与合并后检查，全部通过才快进主分支）。');
    return 0;
  }
  ensureGitRepo(root);
  const dryRun = Boolean(flags['dry-run']);
  const result = cleanupTrailWorktrees(root, { dryRun, slugs: positionals });
  if (!result.ok) {
    console.error(bad(result.error));
    return 1;
  }
  console.log(
    info(
      `清理 Trail worktree（主工作树 ${result.mainRoot} · 当前分支 ${result.mainBranch || '—'}）${dryRun ? ' · dry-run（只列出，不删除）' : ''}`,
    ),
  );
  if (result.items.length === 0) {
    console.log('  没有已注册的 `.trail/worktrees/<slug>` Trail worktree 可处理。');
    return 0;
  }
  let failed = 0;
  let planned = 0;
  for (const item of result.items) {
    if (item.status === 'planned') {
      planned += 1;
      const r = item.records || { archives: [], journals: [] };
      const copies = r.archives.filter((a) => a.action === 'copy');
      const appends = r.journals.filter((j) => j.action === 'append');
      const same = r.archives.filter((a) => a.action === 'same').length + r.journals.filter((j) => j.action === 'same').length;
      console.log(`${ok('将清理')} ${item.path} 与分支 trail/${item.slug}（已归档、干净、已合入 ${result.mainBranch}）`);
      for (const a of copies) {
        console.log(`  将保留归档：.trail/archive/${a.month}/${a.id}（来源 ${item.path}/.trail/archive/${a.month}/${a.id}）`);
      }
      for (const j of appends) {
        console.log(`  将保留 journal：.trail/journal/${j.month}.md（追加 ${j.newEntries.length} 条：${j.newEntries.map((e) => e.id || '条目').join('、')}）`);
      }
      if (copies.length === 0 && appends.length === 0) {
        console.log(same > 0 ? '  记录已在主工作树且内容一致，无需写入。' : '  没有需要迁移的本地归档或 journal 条目。');
      }
    } else if (item.status === 'removed') {
      console.log(`${ok('已清理')} ${item.reason}`);
    } else if (item.status === 'failed') {
      failed += 1;
      console.log(`${bad('失败')} ${item.path}（${item.slug}）：${item.reason}`);
    } else {
      console.log(`${warn('跳过')} ${item.path}（${item.slug}）：${item.reason}`);
    }
  }
  if (dryRun && planned > 0) {
    console.log(`  下一步：确认后运行 node .trail/trail.mjs cleanup${positionals.length ? ` ${positionals.join(' ')}` : ''} 删除以上 worktree 与已合并分支；不提供强制删除。`);
  }
  if (failed > 0) {
    console.error(bad(`有 ${failed} 项清理失败（详见上）；其余项照常处理，失败项未强制删除。`));
    return 1;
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
  return withGitReadCache(() => ctxApprove(root, flags, positionals));
}

function ctxApprove(root, flags, positionals) {
  const note = typeof flags.note === 'string' ? flags.note.trim() : '';
  if (!note) {
    fail('approve 缺少 --note "<用户明确批准的原话>"（不能为空或只有空白）：请照录用户明确批准本次简报的话；它只是协作记录，不证明身份。');
  }
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  ensureTaskWritable(root, task);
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
  return withGitReadCache(() => ctxCheckpoint(root, flags, positionals));
}

function ctxCheckpoint(root, flags, positionals) {
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  ensureTaskWritable(root, task);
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
        ...checkSpawnOptions(),
      });
    } catch (err) {
      fs.closeSync(outFd);
      resolve({ name: check.name, cmd: check.cmd, timeoutMs: check.timeoutMs, exitCode: -1, signal: null, timedOut: false, durationMs: 0, passed: false, logRel: '', tail: String(err.message || err) });
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // 超时终止整棵子进程树（Windows taskkill /T，类 Unix 进程组），只停外层 shell 会让
      // 子进程继续跑完并留下“日志已完成却标超时”的假失败；仍按超时记失败。
      killProcessTree(child);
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
        timeoutMs: check.timeoutMs,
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
  ensureTaskWritable(root, task);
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
  // 验证前快照单独成域；检查命令运行期间工作区可能变化，验证后必须重新计算指纹。
  const before = withGitReadCache(() => computeFingerprints(root, config));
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
  const after = withGitReadCache(() => computeFingerprints(root, config));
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
    block.push(`  - ${r.name}：${r.passed ? 'pass' : 'fail'} · exit ${r.exitCode}${r.signal ? ` · signal ${r.signal}` : ''}${r.timedOut ? ' · 超时' : ''} · ${(r.durationMs / 1000).toFixed(1)}s · cmd \`${r.cmd}\` · timeoutMs ${r.timeoutMs} · log \`${r.logRel}\` · sha256 ${r.logSha256 || 'n/a'}`);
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
    checks: results.map((r) => ({ name: r.name, cmd: r.cmd, timeoutMs: r.timeoutMs, exitCode: r.exitCode, passed: r.passed, timedOut: r.timedOut, durationMs: r.durationMs, log: r.logRel, logSha256: r.logSha256, tail: clip(String(r.tail || '').trim(), 600) })),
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
    console.log('默认只读：显示评审要求、结论与绑定状态；不创建或改写 review-pack.md / review.md，也不因任务归属拒绝（任何会话可查询）。');
    console.log('--prepare：唯一写入口；仅在批准范围有效、最新证据通过且对应现有检查时重出包并写入新目标（范围摘要+代码指纹+最新通过证据 Run）与 review.md 骨架（不代写 reviewer 回执），且仍要求任务归属；条件不满足只报原因、不写目标；已有 review.md 不覆盖。');
    console.log('评审双轴：Spec（需求符合度）与 Standards（项目规范与质量）各自独立给结论与发现、互不改写，写明规范来源（AGENTS.md、.trail/INDEX.md 指向规范、README/docs、既有测试约定；无成文规范写「无成文规范，按现有代码约定检查」）；总体「结论」取两轴最严（两轴均 pass 才 pass；有 changes-required 则总体 changes-required；有未关闭 Blocker/Major 时不得为 pass/pass-with-notes，可注明由哪轴决定）；旧单列表 review.md 仍兼容。');
    return 0;
  }
  return withGitReadCache(() => ctxReview(root, flags, positionals));
}

function ctxReview(root, flags, positionals) {
  const task = resolveActiveTask(root, flags.task || positionals[0]);
  const config = readConfig(root);
  const req = reviewRequirement(root, task, config);
  const reviewPath = path.join(task.dir, 'review.md');
  const packPath = path.join(task.dir, 'review-pack.md');

  if (flags.prepare) {
    ensureTaskWritable(root, task);
    const ts = reviewTargetState(root, task, config);
    if (!ts.ok) {
      console.error(bad(`无法生成评审包：${task.id} 的前置条件未满足，未写入 review-pack.md 或 review.md`));
      for (const e of ts.errors) console.error(`  - ${e}`);
      console.error('  先补齐批准、trail verify 与绑定最新证据的检查（含 trail-check 回执）后，再运行 trail review --prepare。');
      return 1;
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
      '先读 `.agents/skills/trail-check/references/reviewer.md`，再读本任务目录的 brief/check/evidence/decisions/pitfalls/progress（存在则读）、`git diff HEAD`、未跟踪文件，以及 `AGENTS.md`、`.trail/INDEX.md` 指向的规范、README/docs 与相关既有测试。',
      `把报告写入 \`.trail/tasks/${task.id}/review.md\`：按 Spec（需求符合度）与 Standards（项目规范与质量）两轴各自独立给结论（\`pass\`/\`pass-with-notes\`/\`changes-required\`）与发现，不互相改写，并写明规范来源；没有成文规范时写「无成文规范，按现有代码约定检查」，不得自造标准；一条发现只归一个轴（需求→Spec，规范或质量→Standards，跨轴写「见 Spec/Standards」不重复计罪）。总体 \`结论\` 只写一个，取两轴中最严重的一轴：\`pass\` 仅当两轴均 \`pass\`；存在 \`changes-required\` 则总体 \`changes-required\`；有未关闭 Blocker/Major 时总体不得为 \`pass\`/\`pass-with-notes\`；可注明由哪轴决定（如 Spec \`pass\` + Standards \`changes-required\` → 总体 \`changes-required\`）。未关闭阻塞写 \`[未关闭] Blocker:\` / \`[未关闭] Major:\`，不阻塞写 \`[未关闭] Minor:\` 并写归属；已修写 \`[已修复]\`。`,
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
    console.log('  下一步：主 agent 按宿主子代理能力派 review 子代理（如 DSH subagent / ZCode trail-reviewer）读 review-pack.md 并写 review.md（结论 + 同目标 trail-review 回执）；无子代理能力时主 agent 降级执行并注明「主 agent 降级审查（非独立）」；完成后运行 trail review 查看状态。');
    return 0;
  }

  console.log(`评审要求：${req.required ? '必须' : '不需要'} · ${req.reason}`);
  if (!exists(reviewPath)) {
    if (req.required) {
      const ts = reviewTargetState(root, task, config);
      console.log(`review.md：未生成，暂不能出包${ts.ok ? '' : `：${ts.errors.join('；')}`}。`);
      if (ts.ok) {
        console.log(`  下一步：运行 trail review --prepare 生成 review-pack.md 与 review.md 骨架（审阅目标：范围 ${ts.target.scopeFingerprint.slice(0, 12)}… · 代码 ${ts.target.codeFingerprint} · 证据 Run ${ts.target.evidenceRun}）；本命令只读，不写文件。`);
      } else {
        console.log('  先补齐批准、trail verify 与绑定最新证据的检查（含 trail-check 回执）后，再运行 trail review --prepare；本命令只读，不写文件。');
      }
    } else {
      console.log('review.md：未生成（可选；需要可选评审包用 trail review --prepare）');
    }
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
    const holder = ownerLabel(readOwner(root, active[0].id), resolveSession());
    fail(
      `当前工作区有活跃任务 ${active[0].id}（归属：${holder}）：先收尾它（trail close），或等它完成后再走 Quick（close --quick 提交整个当前工作区，避免把任务改动混进 Quick）。其他 worktree 里的任务不影响本工作区 Quick。`,
    );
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
  ensureTaskWritable(root, task);
  const type = flags.type || 'chore';
  if (!COMMIT_TYPES.includes(type)) fail(`--type 只能是：${COMMIT_TYPES.join(' / ')}`);
  const force = Boolean(flags.force);
  const reason = flags.reason ? String(flags.reason).trim() : '';
  if (flags.force && !reason) fail('--force 必须同时给 --reason "为什么越过硬门"，会在 state 与 journal 留痕。');
  if (force && flags.commit && flags['no-commit']) fail('--commit 与 --no-commit 不能同时使用。');
  const wantCommit = shouldCommit(flags, config);
  // 校验阶段只读：同一命令内共享一次指纹与只读 Git 查询；写出 journal/归档/提交在作用域之外。
  const validation = withGitReadCache(() => validateFinish(root, task, config, type));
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
  ensureDir(path.dirname(archiveDir));
  // 先归档重命名，成功后再把 state 写成 archived/done（M4）：
  // 旧顺序先写 state 再 rename，Windows 上 rename 失败（EPERM/EBUSY）会留下「状态已归档、
  // 目录仍在 tasks/」的半归档，重试又被当已归档或硬门拒绝。这里 rename 失败时 state 仍保持
  // 活跃状态、目录仍在 tasks/，可直接重试；短暂重试只针对 Windows 文件占用类错误。
  let moved = false;
  let renameError = null;
  for (let attempt = 0; attempt < 4 && !moved; attempt += 1) {
    try {
      fs.renameSync(task.dir, archiveDir);
      moved = true;
    } catch (err) {
      renameError = err;
      const code = err && err.code ? err.code : '';
      if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(code) || attempt === 3) break;
      // 短暂等待后重试（Windows 上文件句柄/杀毒/索引器占用通常片刻后释放）。
      const until = Date.now() + 120 * (attempt + 1);
      while (Date.now() < until) {
        /* busy wait 很短，避免引入依赖 */
      }
    }
  }
  if (!moved) {
    const why = renameError && renameError.message ? renameError.message : String(renameError || '未知错误');
    console.error(bad(`归档失败：无法把任务目录移动到 ${rel(root, archiveDir)}（${why}）；state.md 未改写，任务仍在活跃目录 ${rel(root, task.dir)}，可重试。`));
    console.error('  常见原因：目标目录被其他程序/终端占用，或 .trail/archive 下同名目录已存在。关闭占用后重新运行 trail close；本次未写 journal、未提交、未移除 owner。');
    return 1;
  }
  // 目录已移动到归档位置；把归档后的 state 写成 archived/done。若这一步失败，任务目录已在归档位置，
  // 但不算成功收尾：提示人工检查，避免半归档重试时重复写 journal/commit。
  try {
    updateState(root, archiveDir, statePatch);
  } catch (err) {
    console.error(bad(`任务目录已移动到 ${rel(root, archiveDir)}，但写入归档状态失败：${err && err.message ? err.message : err}。未写 journal、未提交；请修复后手动把 state.md 的 status/stage/finished_at 改为 archived/done，或回滚该目录后重试。`));
    return 1;
  }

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
  removeOwner(root, task.id);

  console.log(ok(`已收尾并归档：${task.id}`));
  console.log(`  归档：${rel(root, archiveDir)}/`);
  console.log(`  journal：${rel(root, journalFile)}`);
  console.log(`  检查：${validation.verdict} · AC ${validation.passedAcs}/${validation.acs.length}${validation.residual ? ` · 残余风险：${validation.residual}` : ''}`);
  if (commit) console.log(`  提交：${commit.short} · ${commit.message}`);
  else console.log(warn('未提交（--no-commit 或配置 commit=false）；代码与记录留在工作区，记得自己提交并带上任务 ID。'));
  if (force) console.log(warn(`本次收尾带 --force（原因：${reason}），已在 state 与 journal 留痕。`));
  console.log('  下一步：新会话运行 `node .trail/trail.mjs resume` 可看到这次交接；或继续下一个任务。');
  const mainRoot = mainWorktreeRoot(root);
  if (mainRoot) {
    let branch = '';
    try {
      branch = getBranch(root);
    } catch {
      /* ignore */
    }
    console.log(
      `  你在 linked worktree 中收尾${branch && branch !== '(unknown)' ? `（分支 ${branch}）` : ''}：先到主工作树运行 \`node .trail/trail.mjs merge <slug>\` 安全合并（隔离 worktree 里跑基线检查与合并后检查，全部通过才快进主分支），成功后运行 \`node .trail/trail.mjs cleanup --dry-run\` 查看，再运行 \`node .trail/trail.mjs cleanup\` 删除这个 worktree 和已合并分支。`,
    );
  }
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
    console.log('归档任务完整续接卡在「上次完成」带出 journal-entry.md 的「下一步（归档时记录，可能已过期）」；值为「无」、空或旧归档缺字段时不显示；--hook 不展开，不把 check.md 未修项灌进卡。');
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
  return withGitReadCache(() => ctxStatus(root));
}

function ctxStatus(root) {
  const config = readConfig(root);
  const session = resolveSession();
  const locs = listActiveTaskLocations(root);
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
  console.log(`Trail ${localVersion()} · ${localIso()} · 会话：${session ? sessionLabel(session) : '未识别（设置 TRAIL_SESSION_ID 可启用会话归属）'}`);
  console.log('');
  console.log('活跃任务：');
  if (locs.all.length === 0) {
    console.log('  （无）');
  } else {
    for (const loc of locs.all) {
      const t = loc.task;
      const where = loc.isCurrent ? '当前工作区' : '其他工作区';
      console.log(`  - [${where}] ${t.id} · ${t.title}（${t.tier} · ${t.stage}）`);
      console.log(`    归属：${ownerLabel(loc.ownerInfo, session)} · 目录：\`${loc.path}\``);
      console.log(`    下一步：${t.next || '—'}${t.blockers ? ` · 阻塞：${t.blockers}` : ''}`);
      if (loc.isCurrent) {
        if (t.approvedAt) {
          const ag = approvalGate(t);
          const scopeNote = ag.ok ? '' : ag.state === 'changed' ? '（批准范围已变化，需重新批准）' : ag.state === 'unconfirmed' ? '（缺 approved_scope，需重新批准确认）' : '（批准范围未确认）';
          console.log(`    批准：${t.approvedAt}${scopeNote}`);
        }
        const es = evidenceStatus(root, t, config);
        console.log(`    验证：${es.label}`);
      } else {
        console.log(`    请切到该目录（\`cd "${loc.root}"\`）运行命令；主根不代它推进，也不代它计算范围或代码指纹。`);
      }
    }
    console.log('');
    console.log('提示：并行新任务用 node .trail/trail.mjs new <slug> --title "<标题>" --worktree（目录和分支由 Trail 调用 Git 创建，不依赖宿主工具）；新会话继续旧任务用 trail claim <id>（必要时 --takeover）。');
  }
  const clean = scanCleanup(root);
  if (clean.ok) {
    const ready = clean.items.filter((it) => it.cleanable);
    if (ready.length > 0) {
      console.log('');
      console.log('可清理 worktree：');
      for (const it of ready) {
        console.log(`  - ${it.path} · 分支 trail/${it.slug}（已归档、干净、已合入主工作树当前分支 ${clean.mainBranch}）`);
      }
      console.log('    运行 `node .trail/trail.mjs cleanup --dry-run` 查看，`node .trail/trail.mjs cleanup` 清理（不提供强制删除）。');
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
  return withGitReadCache(() => ctxDoctor(root));
}

function ctxDoctor(root) {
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
  let manifest = null;
  if (exists(p.manifest)) {
    try {
      const m = JSON.parse(readText(p.manifest));
      manifest = m;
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
  const hasManifestHosts = Boolean(manifest && Array.isArray(manifest.hosts));
  const installedHostIds = hasManifestHosts ? manifest.hosts : manifest ? ['dsh', 'zcode'] : [];
  const zcodeInstalled = installedHostIds.includes('zcode');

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
  if (zcodeInstalled) {
    const cmdMissing = SKILL_NAMES.filter((n) => !exists(path.join(root, '.zcode', 'commands', `${n}.md`)));
    if (cmdMissing.length === SKILL_NAMES.length) add('warn', 'ZCode 命令', '未安装 .zcode/commands/trail-*.md（ZCode 需要；重装可补齐）');
    else if (cmdMissing.length) add('warn', 'ZCode 命令', `缺少 ${cmdMissing.join('、')}`);
    else add('pass', 'ZCode 命令', `${SKILL_NAMES.length} 个薄命令存在（/trail-* 或 $trail-*）`);
    const agentMissing = AGENT_NAMES.filter((n) => !exists(path.join(root, '.zcode', 'agents', `${n}.md`)));
    const badAgents = AGENT_NAMES.filter((n) => {
      const f = path.join(root, '.zcode', 'agents', `${n}.md`);
      if (!exists(f)) return false;
      const fm = parseFrontmatter(readText(f)).data;
      return fm.name !== n || !fm.description;
    });
    if (agentMissing.length === AGENT_NAMES.length) add('warn', 'ZCode 子代理', '未安装 .zcode/agents/trail-*.md（ZCode 需要；重装可补齐）');
    else if (agentMissing.length) add('warn', 'ZCode 子代理', `缺少 ${agentMissing.join('、')}`);
    else if (badAgents.length) add('warn', 'ZCode 子代理', `name/description 不合规：${badAgents.join('、')}`);
    else add('pass', 'ZCode 子代理', `${AGENT_NAMES.length} 个定义存在（trail-builder / trail-checker / trail-reviewer）`);
  }

  // AGENTS block
  const agents = exists(path.join(root, 'AGENTS.md')) ? readText(path.join(root, 'AGENTS.md')) : '';
  if (agents.includes('<!-- TRAIL:START -->') && agents.includes('<!-- TRAIL:END -->')) add('pass', 'AGENTS.md', 'Trail 路由块存在（各宿主读取根 AGENTS.md）');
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
  if (zcodeInstalled) {
    const zc = path.join(root, '.zcode', 'config.json');
    if (exists(zc)) {
      try {
        const txt = readText(zc);
        const cfg = JSON.parse(txt);
        const events = cfg?.hooks?.events || {};
        const hasTrail = /zcode-hook\.mjs/.test(txt);
        if (!hasTrail) add('warn', 'ZCode hooks', '未配置 Trail hook（ZCode 重装并允许合并 hooks 可补齐）');
        else if (cfg?.hooks?.enabled !== true) add('warn', 'ZCode hooks', '已写 Trail hook 但 hooks.enabled 不是 true');
        else {
          const eventsFound = Object.entries(events).filter(([, arr]) => JSON.stringify(arr).includes('zcode-hook.mjs')).map(([k]) => k);
          add('pass', 'ZCode hooks', `${eventsFound.join(' + ')} 已配置；工作区 hooks 需在 ZCode 设置→钩子手动信任后才生效（doctor 无法检测是否已信任）`);
        }
      } catch (err) {
        add('warn', 'ZCode hooks', `.zcode/config.json 解析失败：${err.message}`);
      }
    } else {
      add('warn', 'ZCode hooks', '没有 .zcode/config.json：ZCode 不会自动注入续接卡');
    }
  }

  // installed hosts: skills dirs / Claude rule / JSON hooks / extensions / V2 plugin
  if (hasManifestHosts) {
    const hostNames = [];
    for (const id of installedHostIds) {
      const h = getHost(id);
      if (h) hostNames.push(h.name);
      else add('warn', '已安装宿主', `清单含未知宿主 id：${id}`);
    }
    add('pass', '已安装宿主', `${hostNames.join('、')}（${installedHostIds.length} 个；自动 hook 只对已启用宿主生效）`);
    const expectedHookHosts = new Set(Array.isArray(manifest.hookHosts) ? manifest.hookHosts : []);
    for (const id of installedHostIds) {
      const host = getHost(id);
      if (!host) continue;
      const missingHostSkills = [];
      for (const dir of host.skillDirs || []) {
        for (const name of SKILL_NAMES) {
          if (!exists(path.join(root, ...`${dir}/${name}/SKILL.md`.split('/')))) missingHostSkills.push(`${dir}/${name}`);
        }
      }
      if (missingHostSkills.length) {
        add('warn', `${host.name} 技能`, `缺少：${missingHostSkills.slice(0, 4).join('、')}${missingHostSkills.length > 4 ? '…' : ''}（重装可补齐）`);
      } else if (host.skillDirs && host.skillDirs.length) {
        add('pass', `${host.name} 技能`, `${host.skillDirs.join('、')} 下 ${SKILL_NAMES.length} 个技能存在`);
      }
      if (host.instructionKind === 'claude-rule') {
        const rule = path.join(root, '.claude', 'rules', 'trail.md');
        if (!exists(rule) || !readText(rule).includes('@../../AGENTS.md')) {
          add('warn', 'Claude Code 指令', '缺少 .claude/rules/trail.md 或未引用 @../../AGENTS.md；重装可补齐');
        } else {
          add('pass', 'Claude Code 指令', '.claude/rules/trail.md 引用 @../../AGENTS.md');
        }
      }
      if (host.hook.kind === 'none') {
        add('pass', `${host.name} hooks`, '无项目级 hook：基础支持（共享技能 + AGENTS.md 路由）');
      } else if (id !== 'zcode' && ['json', 'extension', 'plugin'].includes(host.hook.kind)) {
        const ins = inspectHostHook(root, host);
        const expected = expectedHookHosts.has(id);
        if (ins.state === 'ok') {
          add('pass', `${host.name} hooks`, `${ins.detail}；${hookTrustHint(host)}`);
        } else if (expected) {
          add('warn', `${host.name} hooks`, `${ins.detail}；应已注册，重装可补齐`);
        } else if (ins.state === 'invalid') {
          add('warn', `${host.name} hooks`, `${ins.detail}（未自动修复）`);
        } else {
          add('pass', `${host.name} hooks`, '未启用自动 hook（--no-hooks 或安装时跳过）；基础支持仍可用，需要时重装');
        }
      }
    }
  } else if (manifest) {
    add('pass', '已安装宿主', '旧清单无 hosts 字段：按 dsh、zcode 兼容');
  } else {
    add('warn', '已安装宿主', '没有安装清单，无法判断已装宿主（先运行 trail init）');
  }

  // Git 合并与本地缓存规则
  let trackedNow = false;
  try {
    const r = git(root, ['ls-files', '--', '.trail/NOW.md'], { allowFailure: true });
    trackedNow = r.status === 0 && String(r.stdout || '').trim().length > 0;
  } catch {
    trackedNow = false;
  }
  if (trackedNow) {
    add('warn', 'NOW.md 跟踪', '.trail/NOW.md 仍被 Git 跟踪；它是本地派生缓存，不应提交。运行 `git rm --cached -- .trail/NOW.md`（文件保留），或重装 `node install.mjs --target .`');
  } else {
    add('pass', 'NOW.md 跟踪', '.trail/NOW.md 未被 Git 跟踪（本地派生缓存）');
  }
  const ignoreMissing = [];
  try {
    if (git(root, ['check-ignore', '-q', '.trail/NOW.md'], { allowFailure: true }).status !== 0) ignoreMissing.push('NOW.md');
    if (git(root, ['check-ignore', '-q', '.trail/.runtime/owners/probe.json'], { allowFailure: true }).status !== 0) ignoreMissing.push('.runtime/');
  } catch {
    ignoreMissing.push('NOW.md', '.runtime/');
  }
  if (ignoreMissing.length) {
    add('warn', 'Git 忽略规则', `.trail/.gitignore 未忽略 ${ignoreMissing.join('、')}（旧项目可能未升级或被改过）；把条目加进 .trail/.gitignore，或重装 \`node install.mjs --target .\`（不覆盖你改过的受管文件）`);
  } else {
    add('pass', 'Git 忽略规则', '.trail/.gitignore 已忽略 NOW.md 与 .runtime/');
  }
  const attrFile = path.join(root, '.trail', '.gitattributes');
  if (!exists(attrFile)) {
    add('warn', '合并属性', '缺少 .trail/.gitattributes（journal/*.md merge=union）；重装 `node install.mjs --target .` 或创建该文件并提交');
  } else if (!/^\s*journal\/\*\.md\s+merge=union\s*$/m.test(readText(attrFile))) {
    add('warn', '合并属性', '.trail/.gitattributes 缺少 journal/*.md merge=union 规则；重装 `node install.mjs --target .`');
  } else {
    let attrTracked = false;
    try {
      const r = git(root, ['ls-files', '--', '.trail/.gitattributes'], { allowFailure: true });
      attrTracked = r.status === 0 && String(r.stdout || '').trim().length > 0;
    } catch {
      attrTracked = false;
    }
    add('pass', '合并属性', `.trail/.gitattributes 含 journal/*.md merge=union（两边 journal 追加自动合并${attrTracked ? '' : '；尚未提交，合并前先提交'}）`);
  }

  // active tasks / owner files
  const locs = listActiveTaskLocations(root);
  const session = resolveSession();
  const groups = new Map();
  for (const loc of locs.all) {
    const key = loc.workspace.key || loc.root.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(loc);
  }
  const multiGroups = [...groups.values()].filter((g) => g.length > 1);
  const activeTotal = locs.all.length;
  const describeLoc = (l) => `${l.task.id} · ${l.task.tier}/${l.task.stage} · 目录 ${l.path} · 归属：${ownerLabel(l.ownerInfo, session)}`;
  if (activeTotal === 0) add('pass', '活跃任务', '无（可开新任务，或 Quick 小修）');
  else if (multiGroups.length > 0) {
    add('warn', '活跃任务', `同一工作区有多个活跃任务（记录矛盾，一个工作区只允许一个）：${multiGroups.map((g) => `${g[0].path}：${g.map((l) => l.task.id).join('、')}`).join('；')}`);
  } else if (activeTotal === 1 && locs.current.length === 1) {
    const t = locs.current[0].task;
    const ag = approvalGate(t);
    const es = evidenceStatus(root, t, config);
    if (t.approvedAt && !ag.ok) add('warn', '活跃任务', `${describeLoc(locs.current[0])} · ${ag.errors.join('；')}`);
    else if (t.approvedAt && es.state === 'stale') add('warn', '活跃任务', `${describeLoc(locs.current[0])} · 已批准但证据过期或未绑定：重新 trail verify`);
    else add('pass', '活跃任务', `${describeLoc(locs.current[0])} · ${es.label}`);
  } else {
    add('pass', '活跃任务', `${activeTotal} 个活跃任务分布在 ${groups.size} 个工作区（多工作区各有 1 个是正常并行；主根不代其他工作区判定）：${locs.all.map(describeLoc).join('；')}`);
  }
  const ownerProblems = [];
  for (const ws of locs.workspaces) {
    let files = [];
    try {
      files = fs.readdirSync(ownersDir(ws.root)).filter((f) => f.endsWith('.json'));
    } catch {
      files = [];
    }
    for (const f of files) {
      const id = f.slice(0, -5);
      const info = readOwner(ws.root, id);
      if (info.state === 'invalid') {
        ownerProblems.push(`${ws.path}/.trail/.runtime/owners/${f} 损坏或字段非法（归属未知）`);
        continue;
      }
      if (info.state !== 'owned') continue;
      const activeHere = locs.all.some((l) => l.root === ws.root && l.task.id === id);
      if (!activeHere) {
        let archived = false;
        try {
          archived = listArchivedTasks(ws.root).some((t) => t.id === id);
        } catch {
          archived = false;
        }
        ownerProblems.push(`${ws.path}/.trail/.runtime/owners/${f} 指向${archived ? '已归档' : '不存在'}的任务 ${id}（可删除残留文件）`);
      }
    }
  }
  const ownerCounts = new Map();
  for (const loc of locs.all) {
    if (loc.ownerInfo.state !== 'owned') continue;
    const k = `${loc.ownerInfo.owner.host}:${loc.ownerInfo.owner.session.slice(0, 8)}`;
    ownerCounts.set(k, (ownerCounts.get(k) || 0) + 1);
  }
  for (const [k, c] of ownerCounts) {
    if (c > 1) ownerProblems.push(`会话 ${k} 同时拥有 ${c} 个活跃任务（一个会话最多一个）`);
  }
  if (ownerProblems.length) {
    add('warn', '会话归属', `发现 ${ownerProblems.length} 个异常：${ownerProblems.slice(0, 4).join('；')}${ownerProblems.length > 4 ? '…' : ''}`);
  } else {
    add('pass', '会话归属', `无异常${locs.all.some((l) => l.ownerInfo.state === 'none') ? '；未认领的旧任务会在首次写命令自动登记' : ''}（原始会话 ID 不落盘）`);
  }
  const clean = scanCleanup(root);
  if (clean.ok) {
    const ready = clean.items.filter((i) => i.cleanable);
    if (ready.length > 0) {
      add('pass', '可清理 worktree', `${ready.map((i) => `${i.path}（分支 trail/${i.slug}，已归档、干净、已合入 ${clean.mainBranch}）`).join('；')}；运行 \`node .trail/trail.mjs cleanup --dry-run\` 查看，\`trail cleanup\` 删除`);
    }
  }

  console.log(`Trail doctor · ${localVersion()} · ${root}`);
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
