# AGENTS.md — Trail 工作流框架（开发仓）

本仓库是 **Trail** 的源码仓，同时自举使用 Trail 记录自己的开发过程。给在本仓库工作的 AI：

## 项目是什么

- Trail 是一套仓库内、可续接的个人 AI 编码工作流：`.trail/` 存过程记录，`.agents/skills/trail-*` 是 10 个共享技能（think / build / check / finish / continue / resume / recall / review / debug / gotchas），`.trail/trail.mjs` 是零依赖 Node CLI，`install.mjs` 负责装进其它项目。
- 公开仓库只保留运行所需的源码、技能、模板、安装器与测试；产品入口是 [README.md](README.md)。
- 面向用户的文档、技能、模板用中文，技术标识符保留英文。

## 怎么跑

- 测试：`npm test`（Node 内置测试运行器，无第三方依赖）。
- CLI 帮助：`node .trail/trail.mjs --help`。
- 自举安装 / 刷新 manifest：`node install.mjs --target .`（在仓库根执行；不会改旧 `.trellis/`）。
- 更新与升级（全局命令，只由全局 `trail` 提供，项目内 `.trail/trail.mjs` 不提供）：`trail upgrade --dry-run` 预览升级本机 npm 全局包（`--tag <tag|版本>` 指定发行标签或版本），`trail update --dry-run` 预览用当前 CLI 模板刷新已安装 Trail 的项目（受管文件自动升级、冲突按交互或 `--force` / `--skip-all` / `--create-new` 处理、`--allow-downgrade` 放行降级）；完整用法、退出码与冲突策略见 README「更新与升级」与 `--help`。
- 不要引入运行时 npm 依赖；要求 Node >= 18.17，Windows PowerShell 与类 Unix 均可。

## 改代码的边界

- 核心逻辑在 `.trail/lib/`，入口 `.trail/trail.mjs` 与 `.trail/zcode-hook.mjs`；安装器 `install.mjs`；测试 `tests/`。
- 技能在 `.agents/skills/trail-*/SKILL.md`；模板在 `.trail/templates/`。改技能后要保证 frontmatter 只有 `name` + `description`（+ 可选 `when_to_use`），目录名 == `name`，description 触发词前置。
- 任何面向用户的输出（CLI 提示、错误、journal、check 模板）都按 `.trail/voice.md` 写；写法拿不准时对照 `.trail/voice-examples.md` 改写。
- 用户可见行为以 README、`--help` 与测试为准；改动后同步更新它们。
- 未经用户明确授权，不执行 `git push`、`git reset --hard` 或改写历史；收尾默认一次原子提交（`trail close`）。
- 有子代理能力时主 agent 只读 think/continue/finish，按 `trail-continue` 派独立子代理执行 build / check / review（DSH `subagent`，不用 fork；ZCode 用 `trail-builder` / `trail-checker` / `trail-reviewer`），worker 不再派生；无该能力时主 agent 按同一技能直接执行，阶段边界不变，降级审查须在 `review.md` 注明「主 agent 降级审查（非独立）」。`checkpoint`/`verify`/`approve`/`review --prepare`/`close` 由主会话执行；worker 只改代码并写自己的报告，不改任务状态与证据、不写回执、不 `claim --takeover`、不设置父会话或他人的 `TRAIL_SESSION_ID`；同一任务同一时刻只允许一个写阶段 worker。
- 旧的 `.trellis/` 记录默认只读；只有用户明确运行 `trail init` 并选择迁移时，才把 Trellis 触发资产移到 `bak/trellis-<ts>/` 备份并停用（不删除、可 `trail restore-trellis` 恢复）。

## 已知坑

- Windows 路径含中文与空格：所有脚本用 `path.join` / `fileURLToPath`，不要拼 shell 路径；测试用 `os.tmpdir()`。
- Node 22+ 才有 `fs.globSync`；不要用。用自写递归或 `fs.readdirSync`。
- `git diff HEAD` 在尚无提交的仓库会失败；指纹计算需兼容无 HEAD（用 `git diff --cached` + 未跟踪文件）。
- 同一 commit 里不能写自己的 hash：journal 不写 commit hash，靠任务 ID + commit message 的 `[id]` 由 `trail resume` / `git log --grep` 解析。

<!-- TRAIL:START -->
## Trail 工作流（个人）

- 共享技能 10 个：think / build / check / finish / continue / resume / recall / review / debug / gotchas。需要上次任务上下文且本轮无续接卡（宿主无输出 hook 或卡片被截断）才运行 `node .trail/trail.mjs resume`（只读）；`trail-resume` 只复述，不自动推进。
- **续接**：显式 `/trail-continue`，或有活跃任务且用户说「继续/接着做/推进下一步」。当轮面包屑有机器建议且此后无新写盘/阶段操作就直接用；否则运行只读 `trail next`（不用 `state.next` 路由，它只是人读备注），按判定派发或加载阶段技能，每次交接后重新判定。停点：无活跃任务、未批准、阻塞或缺信息、需改批准范围/契约/数据/权限、收尾提交前、同一判定无新产出地重复。不自动批准、新建任务或提交；收尾提交须用户当轮明确同意，「继续」不算。
- **默认直接做**：普通请求直接改并验证；不加载整套流程、不建任务、不写多余报告，也不再调用其他 trail 命令或翻 Trail 源码。要计划/任务/交接或跨多轮、高风险、需审批时，才走 `trail-think` 写 brief → 批准 → 按 `trail-continue` 推进（含 trail-build/trail-check/trail-review/trail-finish）；批准前不改代码。
- **子代理**：有子代理能力时主 agent 按 `trail-continue` 派发独立子代理做 build/check/review，只读 think/continue/finish，不改写 worker 报告；worker 只改代码并写自己的报告，不改状态/证据、不写回执、不设会话变量或 takeover，同一任务同一时刻只允许一个写阶段 worker，worker 不再派生。无该能力时主 agent 按同一技能执行，阶段边界不变，降级审查须在 `review.md` 注明「主 agent 降级审查（非独立）」。
- **并行与归属**：一个工作区一次只允许一个活跃任务；要并行时用 `trail new <slug> --worktree`（目录/分支由 Trail 自己调 Git 创建，不依赖宿主工具的 worktree 能力；收尾合并后主工作树 `trail cleanup` 清理）。写命令（`checkpoint`/`verify`/`approve`/`review --prepare`/`close`）由主会话执行；worker 不改状态/证据、不 `claim --takeover`、不设父/他人 `TRAIL_SESSION_ID`；归属按 `TRAIL_SESSION_ID` 优先；真正换会话由主会话 `trail claim <id> --takeover`。
- 用户“定了/确认/更正/以后/默认”等长期规则：即使说先别写代码或只分析差距，也**先落盘再答复**。写进负责的现有文档；没有才在 `docs/` 建短笔记并加入 `.trail/INDEX.md`。只记确认的规则；临时决定留任务。
- 查旧事 `trail-recall`，卡住 `trail-debug`；手动总结已解决的坑用 `trail-gotchas`（只追加 journal，无需活跃任务或 check）。硬门绑定当前范围与证据，读命令不签章；不绕过 `trail close` 硬门。
- 本机已 `npm link` 时可用全局 `trail <命令>`。
<!-- TRAIL:END -->
