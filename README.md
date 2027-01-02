# Trail

> 给三个月后的自己留交接条，而不是给流程交作业。

Trail 是一套仓库内、可续接的个人 AI 编码工作流：**一页 brief → 批准 → 实现 → 带证据的检查 → 蒸馏成 journal/知识 → 一个原子 commit**。它关心三件事——这次做了什么、为什么这样做、踩过什么坑——并且让下一次会话能把这些带回来。

- **过程有记录，但不靠模型自觉。** 决策/坑当场写进 `decisions.md` / `pitfalls.md`；验证由 `trail verify` 生成带 Run 编号、退出码、日志 SHA-256、尾部摘要、代码指纹与范围摘要的回执；`trail close` 用硬门校验批准、检查与评审是否仍对应当前这次任务，而不只是「文件里有记录」。
- **小事不烦你，大事不糊弄。** Quick 只写 journal；Standard 用 brief + 证据 + 检查报告；Deep 另加 design/plan、独立评审与回滚计划。
- **新会话接得上。** `trail resume` 只读生成续接卡：上次目标、机器建议、关键决策、已知坑、证据是否过期、上次提交；归档任务还带出 `journal-entry.md` 的「下一步」（标注归档时记录，可能已过期）；续接时由 `trail-continue` 按当轮面包屑或只读 `trail next` 的判定派发/执行下一步（有子代理时主 agent 只读 think/continue/finish）。有项目级输出 hook 的宿主可在 SessionStart / 每次启动自动注入续接卡与面包屑；没有输出 hook 或未启用时，用根 `AGENTS.md` 路由和技能/命令（如 `/trail-resume`、`/trail-continue`）复述与续接。
- **多会话并行。** 并发单位是一个 Git 工作区：一个工作区最多一个活跃任务，多个 worktree 可并行；已识别会话的归属匿名登记、不写进提交，收尾后按普通 Git 合并，再用 `trail cleanup` 安全清理已合并且无残留的 Trail worktree。
- **轻量、可搬、可退出。** 零运行时依赖的 Node CLI + Markdown + Git；10 个共享技能；旧 `.trellis/` 记录可共存，也可在 `trail init` 时备份后停用（不删除、可恢复）。

## 安装与首次使用

需要 **Node.js ≥ 18.17** 和 **Git**。

```bash
# 全局安装
npm install -g @trail-workflow/trail
trail --version

# 在目标 Git 仓库根目录初始化
cd <你的项目>
trail init --dsh                         # 用规范宿主开关选择宿主，可组合：--dsh --codex
# 或在交互终端里运行 trail init，用方向键 + 空格选择宿主（非交互必须给开关）
git add -A && git commit -m "chore: install trail"

# 自检
trail doctor
```

- `trail init` 会安装 `.trail/` 运行时与模板、共享的 10 个技能（`.agents/skills/trail-*`）；再按所选宿主安装：宿主技能目录（Claude Code / OpenCode / Trae / CodeBuddy / Qoder / MiniMax Code / OMP）、Claude 规则 `.claude/rules/trail.md`、自动 hook/插件/扩展，以及仅在选择 ZCode 时的 `.zcode/commands/trail-*.md` 与三个子代理定义（`trail-builder` / `trail-checker` / `trail-reviewer`）。安装成功（退出码 0）后，还会把目标仓库的主工作树根登记到面板索引 `~/.trail/panel-repos.json`（`trail panel` 读取它）；已登记不重复写，索引损坏不覆盖只警告，失败不改退出码。`--target` 可以是子目录或 linked worktree，安装会落到所在工作树根，登记的是主工作树根。详见[任务面板](#任务面板)。
- **本地 CLI 版本从安装来源读取。** 项目内 `node .trail/trail.mjs --version`、`--help` 首行与 `doctor` 首行显示当前安装的 Trail 版本：自举仓库（存在 `package.json` 且 `.trail` 在包内）取 `package.json` 的 `version`；安装到别的项目后取 `.trail/.install-manifest.json` 的 `kitVersion`；两者都读不到时显示「版本未知」，不编造旧版本号。全局 `trail --version` 仍取全局包自身版本。
- 宿主只能通过规范开关选择，可任意组合：`--dsh`、`--zcode`、`--claude-code`、`--codex`、`--opencode`、`--trae`、`--codebuddy`、`--qoder`、`--minimax`、`--pi`、`--omp`、`--kimi`（例如 `trail init --dsh`、`trail init --codex`、`trail init --dsh --codex`）。没有默认宿主：首次安装只装所选宿主的专属文件，已安装宿主追加不删除；不接受 `--host <id>`、宿主别名开关（如 `--claude`、`--mcode`）、位置参数或 `trail --init`。`--no-hooks` 跳过全部自动 hook，`--no-zcode-hooks` 只跳过 ZCode；规范 `--zcode`（含 `--dsh --zcode`）仍自动合并目标已有的非 Trail ZCode hooks，只给 `--dsh` 而不给 `--zcode` 时跳过 ZCode hooks；宿主清单、hook 事件与信任步骤见下方「支持的宿主与自动 hook」。
- **交互式选择：** 在真实终端（stdin 与 stdout 都是 TTY）里运行 `trail init` 且没有给任何宿主开关时，会列出全部 12 个宿主：上下方向键移动，空格勾选/取消，回车确认，`Ctrl+C`（或 Esc）取消。首次安装全部不勾选、没有「默认」标记，必须用空格勾选至少一个再回车；重新初始化时已安装宿主会预选并保留（空格不会取消，要移除先在项目目录运行 `trail uninstall` 卸载再重装）。空选会提示并留在选择框；取消或输入结束（EOF）不写入任何文件，取消退出码 130。非交互环境（管道、CI、Agent 调用）或 `--dry-run` 没有给宿主开关时直接报错并以退出码 2 结束（提示至少选择一个宿主并给出 `--dsh` / `--codex` 示例），不写任何文件；`--dry-run`、`--check`、`--help` 不进入选择框。`--check` 只读检查，不能与 `--uninstall` 同时用（互斥，退出 2、不写文件）。`--uninstall` / `--update` 不属于 `trail init`（卸载用 `trail uninstall`，刷新受管文件用 `trail update`；与 init 同用会退出 2 且不写任何文件）。`--keep-trellis` 只控制不迁移旧 Trellis，仍会弹出选择框（除非给了宿主开关）。旧安装清单没有 `hosts` 字段时继续按 `dsh + zcode` 兼容处理，不改变已有项目；选择框不引入任何 npm 依赖，Windows PowerShell 与类 Unix 终端都使用同一套方向键 / 空格 / 回车实现；退出时恢复终端原始模式。
- 安装器保留你的 `.trail/voice.md`、`.trail/voice-examples.md`、`.trail/INDEX.md`、`.trail/config.json` 与 `AGENTS.md` 块外内容；升级时只覆盖未被你改动过的受管文件。
- 首次生成的 `.trail/config.json` 里 `checks` 是空数组：检查命令需手动配置，`trail init` 不会从 `package.json` 自动识别；已有配置保持原样。`trail new` 创建成功后会再警告一次空的 `checks`（不阻止创建），可先配置或临时用 `trail verify --cmd "..."`。
- `--worktree` 是显式高级选项：由 Trail 自己调用 Git 从 HEAD 在 `.trail/worktrees/<slug>/` 建独立 worktree/分支（不依赖宿主工具的 worktree 能力），不读取也不要求主工作区干净（主工作区的未提交改动保留在原处、不带入新 worktree；`--allow-dirty` 只适用于普通 `new`，与 `--worktree` 不能同用），之后要在该目录里工作，不会自动合并或清理。从 linked worktree 再 `--worktree` 会被拒绝并提示到主工作树创建，避免建出 cleanup/merge 管不到的嵌套目录。一个工作区一次只允许一个活跃任务；其他工作区有任务是正常并行状态。主根运行 `next` / `resume`、自动 hook 与 `NOW.md` 会发现所有已注册工作区（主工作树、`.trail/worktrees/*` 与 Git 已注册的其他 worktree）里的活跃任务并标出会话归属与目录。同一工作区已有活跃任务时 `new` 与 `close --quick` 被拒绝，`new` 会给出可直接照抄的 `--worktree` 命令；合并后主工作树用 `trail cleanup` 安全清理已归档、干净、已合入的 Trail worktree。
- 开发本仓库时可在仓库根运行 `npm link`，随后用全局 `trail`；撤销用 `npm unlink -g @trail-workflow/trail`。也可以直接运行 `node .trail/trail.mjs <命令>`。

### 支持的宿主与自动 hook

共 12 个宿主。用规范宿主开关 `--<id>` 选择一个或多个宿主（如 `--claude-code --codex`），开关里的 id 就是下表括号里的规范 id；共享 `.agents/skills/trail-*` 始终安装，再按所选宿主写专属文件。未选中的宿主不写专属文件或 hook。

| 宿主（id / 别名） | 支持层级与技能 | 自动 hook（项目级） | 事件 | 需要你在宿主里完成 |
|---|---|---|---|---|
| DSH（`dsh`） | 基础：共享 `.agents/skills` + 根 `AGENTS.md` | 无项目级 hook | — | 无；新开会话 |
| Kimi Code（`kimi`；别名 `kimi-code`、`kimicode`） | 基础：共享 `.agents/skills` + 根 `AGENTS.md`（hook 只在用户级配置，安装器不写宿主的用户级配置） | 无项目级 hook | — | 无；需要自动 hook 时在 Kimi 用户级配置自行设置 |
| ZCode（`zcode`；别名 `z-code`） | 共享技能 + `.zcode/commands/trail-*.md` + `.zcode/agents/trail-*.md`（`trail-builder` / `trail-checker` / `trail-reviewer`） | `.zcode/config.json`（现有实现不变） | SessionStart + UserPromptSubmit | 设置 → 钩子，信任本工作区 hooks |
| Claude Code（`claude-code`；别名 `claude`、`claude_code`、`claudecode`） | `.claude/skills/trail-*` + `.claude/rules/trail.md`（`@../../AGENTS.md`）+ 共享技能 | `.claude/settings.json` | SessionStart（`startup\|resume\|clear\|compact`）+ UserPromptSubmit | 在 Claude Code 中审阅并信任本工作区 hooks（`/hooks` 或设置）；未信任前不会自动执行 |
| Codex（`codex`；别名 `codex-cli`） | 基础：共享 `.agents/skills` + 根 `AGENTS.md` | `.codex/hooks.json` | SessionStart（`startup\|resume\|clear\|compact`）+ UserPromptSubmit | 在 Codex 中启用 hooks 功能并信任本工作区 hooks；未启用时按 `AGENTS.md` 与技能手动续接 |
| Trae（`trae`；别名 `trae-ide`） | `.trae/skills/trail-*` + 共享技能 | `.trae/hooks.json`（写入 `version: 1`） | SessionStart + UserPromptSubmit（按 Trellis 约定；不同 Trae 版本可能只在新会话触发或需要版本支持） | 在 Trae 中启用并信任本工作区 hooks；未信任或版本不支持时按技能手动续接 |
| CodeBuddy（`codebuddy`；别名 `code-buddy`） | `.codebuddy/skills/trail-*` + 共享技能 | `.codebuddy/settings.json` | SessionStart（`startup\|resume\|clear\|compact`）+ UserPromptSubmit | 在 CodeBuddy 中审阅并信任本工作区 hooks |
| Qoder（`qoder`） | `.qoder/skills/trail-*` + 共享技能 | `.qoder/settings.json` | SessionStart（`startup\|clear\|compact`）+ UserPromptSubmit | 在 Qoder 中审阅并信任本工作区 hooks |
| MiniMax Code（`minimax`；别名 `mcode`、`minimax-code`、`minimaxcode`） | `.minimax/skills/trail-*` + 共享技能 | `.minimax/hooks.json`（handler 名 `trail-session-start`，timeout 10 秒） | 仅 SessionStart | 在 MiniMax Code 的项目 hook 设置中审阅并启用 `trail-session-start`；从项目根启动 `mcode` |
| Pi（`pi`；别名 `pi-cli`） | 基础：共享 `.agents/skills` + 根 `AGENTS.md` | 扩展 `.pi/extensions/trail/index.ts`，在 `.pi/settings.json` 的 `extensions` 注册 `./extensions/trail/index.ts` | `before_agent_start`：首次续接卡，后续面包屑；`session_start` / `session_compact` / `session_tree` / `session_switch` / `session_branch` / `session_clear` 重置首次状态 | 按 Pi 的扩展加载/信任提示确认该扩展 |
| Oh My Pi（`omp`；别名 `oh-my-pi`、`ohmy-pi`） | `.omp/skills/trail-*` + 共享技能 | 扩展 `.omp/extensions/trail/index.ts`（宿主自动发现，无设置文件） | 同 Pi（`before_agent_start` + 上述重置事件） | 按 OMP 的扩展发现/确认提示确认扩展 |
| OpenCode（`opencode`；别名 `open-code`） | `.opencode/skills/trail-*` + 共享技能 | V2 插件 `.opencode/plugins/trail/index.js`；`.opencode/package.json` 确保 `"type":"module"`（不添加 `@opencode-ai/plugin` 依赖） | 每个模型请求的 `context`：每个会话首次续接卡，后续面包屑 | OpenCode 自动加载 V2 插件；**只覆盖 V2 插件协议，不支持 V1 旧插件** |

- **安装选择：** `trail init --claude-code --codex` 首次只装所选宿主；没有默认宿主，非交互或 `--dry-run` 未给宿主开关会报错退出 2，交互终端不给开关则首次全部不勾选、必须勾选至少一个。已安装宿主可追加：再运行 `trail init --<宿主>` 只追加新宿主，不删除已有技能/规则/hook；移除宿主用 `trail uninstall` 卸载后重装。`--no-hooks` 跳过全部自动 hook 安装（ZCode、6 个 JSON 宿主、Pi/OMP/OpenCode 扩展与插件、OpenCode package 修改都跳过；已有 Trail 注册不删除）；`--no-zcode-hooks` 只跳过 ZCode；`--with-zcode-hooks` 仍只控制是否合并已有非 Trail 的 ZCode hooks，规范 `--zcode`（含 `--dsh --zcode`）按既有行为自动合并，只给 `--dsh` 而不给 `--zcode` 时跳过 ZCode hooks。宿主注册表在 `.trail/lib/hosts.mjs`；别名只保留在注册表里供 hook 脚本识别，`trail init` 不接受别名开关。安装器不写宿主的用户级配置（`~/.claude`、`~/.codex`、`~/.kimi-code` 等），也不替你授予 hook 信任或启用开关；唯一会写的是 Trail 自己的面板索引 `~/.trail/panel-repos.json`，只在安装成功（退出码 0）时自动登记目标仓库的主工作树根，见[任务面板](#任务面板)。
- **hook 行为：** `SessionStart` 仅在存在 Trail 历史时输出紧凑续接卡（≤2000 字；无活跃任务但有历史时给短空闲卡；无历史静默）；`UserPromptSubmit` / 后续请求输出面包屑；扩展/插件按会话首次/后续切分，并在会话切换/压缩/清空后重置。所有 hook 只读、异常静默退出 0、不写任务/证据/owner/NOW/journal，不解析子代理或聊天历史，也不把其他会话的任务当本会话当前任务。JSON 宿主统一输出 `{ "hookSpecificOutput": { "hookEventName", "additionalContext" } }`；Pi/OMP/OpenCode 注入纯文本 `<trail-context>…</trail-context>` 并替换旧 Trail 块。
- **配置合并与卸载：** JSON 宿主（Claude Code / Codex / Trae / CodeBuddy / Qoder / MiniMax Code）只向目标事件追加 Trail 条目，保留用户其它键、hooks、matcher、权限与空数组；重复安装不重复注册；非法 JSON/结构不符/版本冲突时跳过该宿主 hook 并在安装输出警告，不破坏原文件（基础安装继续）。Pi `.pi/settings.json` 保留 `prompts` 等键；OpenCode `.opencode/package.json` 仅在 `type` 为空/缺省时补 `module`，`commonjs` 或非法 JSON 时跳过 V2 插件并提示。`trail uninstall`（等价于安装器的 `--uninstall`）移除受管文件、AGENTS 块、各宿主 Trail hook 条目、Pi 注册、OpenCode 插件与由 Trail 添加的 `type`，删除仅含 Trail 条目的配置文件（含 Trail 创建的 `.zcode/config.json`），保留用户设置、任务记录与 `.trail/` 数据。
- **会话身份自动识别**（优先级从高到低；原始值不落盘、不输出，只存 SHA-256 前 16 位；旧 owner 文件只按会话哈希匹配）：

| 优先级 | 环境变量 | 标签（`host`） | 适用 |
|---|---|---|---|
| 1 | `TRAIL_SESSION_ID` | `explicit` | 所有宿主显式覆盖 |
| 2 | `DSH_SESSION_ID` | `dsh` | DSH |
| 3 | `ZCODE_SESSION_ID` | `zcode` | ZCode（同时带 Claude 兼容变量仍为 ZCode） |
| 4 | `CODEX_THREAD_ID` | `codex` | Codex |
| 5 | `CLAUDE_CODE_SESSION_ID` | `claude` | Claude Code |
| 6 | `CLAUDE_SESSION_ID` | `claude` | Claude Code 兼容回落 |

  OpenCode、Trae、CodeBuddy、Qoder、Pi、OMP、MiniMax Code、Kimi Code 没有已确认的 CLI 会话变量，不启用自动归属，可用 `TRAIL_SESSION_ID` 显式指定；嵌套宿主可能继承外层变量时也请用显式覆盖。无会话身份时保持旧规则（不写 owner）。`doctor` 报告已安装宿主并检查宿主技能目录、`.claude/rules/trail.md`、hook 配置/扩展/插件文件与注册；旧清单没有 `hosts` 时按 `dsh` + `zcode` 兼容，新宿主检查只给 pass/warn，不新增 fail。

**验证边界（如实说明）：** 除 DSH/ZCode 外，其余 10 个宿主没有在真实宿主进程内执行验收。其中 9 个有自动 hook 的新增宿主（Claude Code、Codex、Trae、CodeBuddy、Qoder、MiniMax Code、Pi、OMP、OpenCode V2）只验证了配置/插件/扩展安装与合并、卸载还原、用合成 payload 运行共享 hook 入口、对生成扩展/插件代码的静态结构与 mock 宿主调用检查；真实宿主是否加载、事件名/信任/启用开关是否在该版本生效，需要你在对应宿主里实际确认。DSH 与 Kimi Code 没有可用的项目级 hook，只做技能 + `AGENTS.md` 基础支持；Kimi 的用户级 hook 配置不写入。OpenCode 只覆盖当前 V2 插件协议（不支持 V1）。Trellis 迁移不扩展到新宿主的旧资产。

### 旧 Trellis 项目

`.trail/` 与旧的 `.trellis/` 可以共存。`trail init` 能检测旧 Trellis 的 hooks、技能、命令与 `AGENTS.md` 指令块：

- 默认只做备份与迁移，不删除旧资产；需要时用 `trail restore-trellis`。
- `--import-trellis` 会把旧的 Markdown 笔记与任务元数据只读导入 `.trail/imported/trellis/`，不把旧任务伪造成新的 Trail 任务。
- 建议先在分支或副本中执行 `trail init --dsh --dry-run`。

## 更新与升级

全局 CLI 和项目模板是两个独立版本，用两条命令分别处理，互不替代：

```bash
# 升级本机 npm 全局安装的 @trail-workflow/trail（默认 @latest）；不改任何项目文件
trail upgrade
trail upgrade --tag beta        # 指定发行标签或版本，按 npm 规则
trail upgrade --dry-run         # 只打印将执行的 npm 命令，不调用 npm

# 用调用它的全局 CLI 自带模板刷新当前已安装 Trail 的 Git 项目（子目录也可运行）
trail update
trail update --dry-run          # 只打印计划，不写文件、不询问、不推进版本，计划成功退出码 0
trail update --force            # 覆盖全部冲突文件（覆盖前备份）
trail update --skip-all         # 跳过全部冲突文件
trail update --create-new       # 为冲突文件写 <文件>.new 副本
trail update --allow-downgrade  # 项目 kitVersion 高于调用方时仍按调用方模板刷新
```

- **`trail upgrade`** 只升级本机 npm 全局安装的 `@trail-workflow/trail`，在项目外也可用。`--tag <tag|版本>` 默认 `latest`，只允许字母、数字、点、连字符和下划线（`[A-Za-z0-9._-]`），非法值直接报错并以退出码 2 结束，不调用 npm；`--dry-run` 只打印 `npm install -g @trail-workflow/trail@<tag>`，不实际调用 npm、不读取版本号、退出码 0。真实升级成功后读取 npm 全局安装的包版本并显示实际版本号，例如 `✓ 已更新全局 CLI：@trail-workflow/trail@latest（版本 1.2.3）`，保留第二行 npm 全局安装说明。升级成功但版本号读取失败时仍以退出码 0 结束，追加提示「未能读取当前安装版本，可运行 trail --version 确认」，不猜测版本号。真实执行时按 npm 退出码返回（npm 不在 PATH 或失败时退出 1，并打印原因与下一步；升级失败不读取版本号），不修改任何项目文件。这是 npm 全局安装；若你用 pnpm/yarn/bun 全局安装，可能升级到另一份 npm 全局副本。升级失败不影响现有 CLI。
- **`trail update`** 只由全局 CLI 提供，项目内 `.trail/trail.mjs` 没有 `update` 子命令。它从当前目录（子目录也行）找到 Git 仓库根，确认存在 `.trail/trail.mjs` 与 `.trail/.install-manifest.json`，否则以退出码 1 报错并提示先 `trail init`。当前目录不在 Git 仓库里同样报错退出 1。`trail update --help` 在项目外也可用。
- **刷新规则**：只处理 `install.mjs` 的受管文件清单（`collectManaged`），沿用清单 `hosts`（旧清单缺 `hosts` 时按 `dsh` + `zcode` 兼容，不改写宿主集合）；不刷新宿主 hook 配置/注册，不装/卸宿主。自动扩展/插件型 hook 资产（如 OMP/Pi 扩展、OpenCode 插件）只在清单的 `hookFiles` 已记录该文件（旧清单没有 `hookFiles` 时看 `files` 是否登记过）时才升级，安装时被 `--no-hooks` 或因冲突跳过、从未安装的资产不会被补装。未改过的受管文件自动升级到调用方模板；清单中缺失的受管文件补装（不区分是否用户主动删除）；模板源与目标同一文件的 self 情形（本仓库自举）不改动也不报冲突；LF 规范哈希保证 CRLF 工作区不误报冲突。用户文件（`voice.md`、`INDEX.md`、`config.json`、任务记录、journal、archive 等）始终保留。清单里已有但当前模板不再包含的旧文件不删除，只在输出中提示。
- **冲突与备份**：用户改过的受管文件算冲突。交互终端（stdin 与 stdout 都是 TTY 且未给冲突标志）逐个询问 `[y]` 覆盖 / `[s]` 跳过 / `[n]` 写 `.new` 副本 / `[a]` 应用到剩余全部；输入不合法重新询问，EOF 按跳过处理。非交互且未给冲突标志时跳过全部冲突、不阻塞等待输入，并以退出码 1 结束，提示可用标志。`--force` / `--skip-all` / `--create-new` 互斥，同时传入多个是参数错误，退出码 2。覆盖（含自动升级写入前）把原文件备份到 `.trail/.backups/`（文件名带 `.update-`）；`.new` 内容等于调用方模板，原文件与清单哈希不变；若 `<文件>.new` 已存在则不覆盖、保留上次的对比副本并提示；`.new` 与跳过的冲突都会让退出码为 1（仍有未解决冲突）。被跳过或写 `.new` 的冲突不会把新哈希写进 manifest，下次运行仍会提示。
- **版本**：项目清单 `kitVersion` 高于调用方 CLI 版本时默认拒绝执行（退出 1，不写任何文件），提示先 `trail upgrade` 或确认降级时加 `--allow-downgrade`；加 `--allow-downgrade` 后按调用方模板刷新并把 `kitVersion` 写成调用方版本。清单缺 `kitVersion` 或版本无法解析（只支持 `x.y.z`，预发布等按未知处理）不阻止更新，提示后按调用方模板继续。同版本无变化时不写任何文件并报告已是最新（幂等）。`--dry-run` 在参数合法、计划成功时恒退出 0（有冲突或降级预览也是 0），在降级场景只提示正式运行会拒绝；参数解析错误仍退出 2。
- **退出码**：`0` = 全部冲突已解决（覆盖或交互逐个回答覆盖）或无冲突且处理完成/无变化，以及参数合法、计划成功的 `--dry-run`；`1` = 仍有未解决冲突（跳过、写 `.new`、`.new` 已存在、非交互默认跳过、交互 EOF）、版本拒绝、安装缺失或执行错误；`2` = 参数错误（互斥策略标志、未知参数、多余位置参数），参数错误仍退出 2（`--dry-run` 也一样，不会掩盖参数错误）。写入/备份失败会保留目标文件并保持清单不变；重试 `trail update` 时，磁盘内容已等于模板但清单哈希还是旧值的文件会自动修复清单哈希，不会覆盖真实冲突。
- `trail update` 不自动执行 `trail upgrade`，不自动提交 Git，不修改宿主的用户级配置，也不写面板索引（索引只由 `trail init` 成功时或 `trail panel --add-repo` 写入），也不读取远端版本做强制升级提示。`install.mjs --update --target <项目>` 是 `trail update` 使用的内部入口，一般直接用 `trail update` 即可。

## 默认直接做，重流程按需

普通问答、实现和小修，读相关代码/文档后直接改、跑相关验证：**不加载整套流程、不建任务、不写多余报告，也不调用其他 trail 命令或翻 Trail 源码**。只有用户要计划/任务/交接，或改动跨多轮、高风险、需审批时，才走 `trail-think` 写 brief → 批准 → `trail-build` → `trail-check` → `trail-finish`。一个工作区一次只允许一个活跃任务（多个 worktree 可并行），批准前不改代码。

走 `trail-think` 时，先查代码、文档和 `trail recall` 取证：仓库事实由 agent 自己查（难查的可派只读子代理，不等它、先问其余），只把影响范围、验收、风险且仓库答不了的用户决定交给你，不制造问题。问题按「前沿」（前提已定、彼此独立的问题）分轮：一轮问完成组的全部问题，每题带编号、推荐答案和代价，措辞让「是」就是接受推荐；答案依赖本轮未决问题的留到下一轮；每轮答完重算，前沿为空且没有默默假设才写 brief。Quick 不问；Standard 只对影响范围 / AC / 风险 / UX 的用户决定跑 1–2 轮前沿；Deep 才做完整决策树，以及「所有 AC 通过，用户仍可能拒绝吗」的压力测试。普通问答、实现和小修仍走上面的直接做路径，不进入提问流程。

用户说「你定 / 直接做」时保留授权，但摘要和 brief 要显式列出替你定的关键假设；不可逆、数据 / 权限或对外契约仍要确认。请你批准时，一页摘要固定露出关键决定（用户定的 / 推荐被接受的）、关键假设、范围、AC、风险；brief 的开放问题只写明确延后且不影响验收的项，阻塞问题为零。批准仍要你下一轮明确给出并记入 `trail approve --note`，不会自动批准。

用户确认一条长期规则时（“定了/确认/更正/以后/默认”等），即使当轮说“先别写代码”或“只分析差距”，也要先写进负责的现有文档，再答复。只记已确认的长期规则；任务范围内的临时决定留在任务里。

普通对话里解决了一串坑后，可以手动用 `trail-gotchas`（有命令入口的宿主可用 `/trail-gotchas`）回顾当前对话，把已解决且有依据的坑追加到 `.trail/journal/YYYY-MM.md`。它不要求活跃任务或 check，不改任务状态，不自动提交或晋升到规范；未解决或未验证的推断不写成经验。

### 续接：主 agent 先判定，再派发或执行

`trail next` 只读判定当前活跃任务（命令：`node .trail/trail.mjs next`）：读取批准、阻塞、阶段、brief（Deep 含 design/plan）、检查报告与 AC 覆盖、最新证据和评审结论，输出一个下一步动作（`idle`、`blocked`、`wait-approval`、`trail-think`、`trail-build`、`trail-check`、`trail-review`、`trail-finish`）、原因、是否需要人、收尾提交是否需用户同意。它不读聊天历史，不用 `state.next` 路由（`state.next` 只是人读备注），不改任务记录或工作区。

`trail-continue` 是主 agent 的续接编排入口：按宿主提供的技能/命令入口（如 `/trail-continue`）；有活跃任务且用户说「继续 / 接着做 / 推进下一步」时也加载。入口：当轮面包屑已带机器建议（动作 + 截断原因 + 是否需要人与人读备注）且期间没有新的写盘/阶段操作就直接用，不重复运行 `next`；没有当轮面包屑（当前宿主没有输出 hook 或被禁用）、被截断，或每次阶段交接后再运行只读 `trail next`，一次调用推进到下一个需要人的门。有子代理能力时，主 agent 只读 `trail-think`、`trail-continue`、`trail-finish`，按 `next` 派发独立 builder / checker / reviewer，派发只传任务 id、角色、技能路径、阶段/返工类型与任务文件路径，不传主会话推理；只收回结论、改动或报告路径、阻塞项与建议下一步。`trail-think` 与 `trail-finish` 由主 agent 自己执行。builder 已报告完成而 `next` 仍是 `trail-build` 时，主 agent 要先核对 `progress.md` 与磁盘成果齐全，才补 `checkpoint --stage check` 并重判，不能凭一句自述改阶段。停点：无活跃任务、未批准、阻塞或缺信息、需改批准范围/契约/数据/权限、收尾提交前、同一判定无新产出地重复。它不自动批准 brief、不新建任务，也不把「继续」当收尾/提交授权；`trail close` 前要有用户当轮明确同意。

`trail-resume` 与 `/trail-resume` 只读复述续接卡，不再以「继续」为触发词，不负责路由或自动推进。没有活跃任务时，`trail-continue` 不接管普通请求，也不新建任务。

归档任务的续接：`journal-entry.md` 的「下一步」写收尾后仍要做的遗留与交接（不写「等用户同意后 close」这类收尾前步骤）。完整 `trail resume` 的「上次完成」会显示该字段并标注「归档时记录，可能已过期」；值为「无」、空或旧归档缺字段时不显示；`resume --hook` 不展开该行；`check.md` 的「残余风险 / 未修项 / 后续」不灌进续接卡。

### 多会话与多工作区并行

并发单位是“一个工作区（一个 Git worktree）”，不是整个仓库：一个工作区最多一个活跃任务，不同工作区可以同时推进各自的任务。

- **会话身份与归属。** 会话键由环境变量匿名计算（SHA-256 前 16 位，原始会话 ID 不落盘）：`TRAIL_SESSION_ID`（显式覆盖）> `DSH_SESSION_ID` > `ZCODE_SESSION_ID` > `CODEX_THREAD_ID` > `CLAUDE_CODE_SESSION_ID` > `CLAUDE_SESSION_ID`（Claude Code 兼容回落）。已识别会话第一次写任务时自动在 `.trail/.runtime/owners/<任务 id>.json` 登记归属（不提交）；每个已识别会话最多持有一个未归档任务。只有持有者能写（`approve` / `checkpoint` / `verify` / `review --prepare` / `close`），其他会话与未识别会话的写命令被拒绝且任务记录、证据不变；读命令不受限（普通 `trail review` 也只读、不检查归属）。新会话继续旧任务运行 `trail claim <id>`（不传 id 时要求当前工作区恰好一个活跃任务）；抢占别人的任务要 `trail claim <id> --takeover`。**worker（builder / checker / reviewer 子代理）不写任务状态与证据**：`checkpoint`、`verify`、`approve`、`review --prepare`、`close` 由与用户对话、持有任务的主会话执行；worker 不设置或伪造父会话/他人的 `TRAIL_SESSION_ID`，也不 `claim --takeover`，被拒时把结论交回主会话（真正换会话的主会话仍可 `claim --takeover`）。归属文件损坏按“归属未知”拒绝写，`doctor` 给出警告；没有 owner 文件的旧任务由已识别会话首次写时自动认领。没有会话身份时保持旧规则：一工作区一活跃任务、不启用会话归属、不写 owner 文件。
- **`--worktree` 与提示。** `--worktree` 是显式高级选项：**由 Trail 自己调用 Git** 从 HEAD 在 `.trail/worktrees/<slug>` 创建独立 worktree 与 `trail/<slug>` 分支，不依赖当前 agent 工具内置的 worktree 能力；它从 HEAD 开始、不要求工作区干净，也不会把主工作区的未提交改动带进新 worktree（`--allow-dirty` 只用于普通 `new`，与 `--worktree` 互斥）。从 linked worktree 里再执行 `trail new ... --worktree` 会被明确拒绝并提示到主工作树创建（嵌套二级目录不会被 `cleanup`/`merge` 识别）。同一工作区已有活跃任务时 `new` 与 `close --quick` 仍被拒绝，`new` 的错误会给出可直接照抄的 `trail new <slug> --title "..." --worktree` 命令；其他工作区有任务是正常并行状态，不拦主根 `new` 与新工作区的 `--worktree`。`next` / `resume` / `status` / 自动 hook（含 ZCode）会列出全部工作区的活跃任务、会话标签（`本会话` / `其他会话 host:短哈希` / `未认领` / `归属未知`）与目录；本会话任务在别的 worktree 时给 `blocked` 切换指针（`cd` 到目录后运行 `next` / `resume`），不把别的会话任务当作本会话当前任务。无本会话任务且当前工作区空闲时 `next` 返回 `idle` 并说明其他活跃任务；未识别会话面对其他工作区唯一的活跃任务时沿用旧切换指针，多个时 `blocked` 列出并提示进入对应目录或设置 `TRAIL_SESSION_ID`。主根不代其他工作区判定、也不计算其证据指纹。发现范围是 `git worktree list --porcelain` 的全部已注册工作区（主工作树、`.trail/worktrees/*` 与宿主自建并注册到 Git 的 worktree），只纳入存在可读 `.trail/tasks/` 的；Git 查询不可用时回退扫描 `.trail/worktrees/*`，损坏/半截目录跳过。`--worktree` 不从主工作区未提交改动开始，也不会把主工作区的未提交改动带进新 worktree。
- **合并与清理。** 任务先在各自 worktree 里 `close` 收尾归档，再在主工作树运行 `trail merge <slug>` 安全合并（见「安全合并与清理」）；也可继续用普通 Git `git merge` / PR 合并分支，但那样不受合并门禁保护。`.trail/.gitattributes` 让 `journal/*.md` 走 `merge=union`（两边追加条目自动保留）；`NOW.md` 改为本地派生缓存、不再由 Git 跟踪（升级时从索引移除、文件保留），合并时不再产生冲突；`.trail/.runtime/` 永不进入提交；代码与知识文档冲突仍按普通 Git 手工解决（`trail merge` 只在隔离 worktree 保留冲突，不会在主工作树留下冲突）。合并后在主工作树运行 `trail cleanup`（`--dry-run` 只列出）安全清理 Trail 自建 worktree：只处理 `.trail/worktrees/<slug>` 下、任务已归档且无活跃任务、工作区干净、`trail/<slug>` 分支已合入主工作树当前分支、已注册且未 locked 的项；删除前先把该 worktree 本地保存的 `.trail/archive/` 归档与 `.trail/journal/` 条目安全合并到主工作树（`--dry-run` 只列出将迁移的记录与冲突，不写文件）：归档按任务目录完整保留，journal 按同月份文件追加缺失条目；主工作树原有其它记录不改动、同名归档内容一致不重复写、journal 已存在的同一条目或正文一致的同任务条目不重复追加，同名归档内容不同或同任务 journal 条目正文不同视为冲突；任何冲突或写入失败都不删除该项的 worktree 与分支，并保留主工作树已有记录、报告原因。合并完成后顺序是先 `git worktree remove`（不带 `--force`）确认成功后 `git branch -d trail/<slug>`，任一步失败就停止该项并报告剩余内容；不删主工作树已有记录或宿主自建 worktree，不提供强制删除。`status` / `doctor` 只读标出可清理项并提示先 `--dry-run`；`close` 在 worktree 中收尾后提示用 `trail merge` 合并、合并后运行 `cleanup`。未先 `close` 就把分支合入主根，可能让主根出现第二个活跃任务，此时仍会被同工作区守卫拦住并提示先收尾。
- **边界。** 同一工作区里两个会话直接编辑同一批文件不受 Trail 保护（没有文件锁或操作系统级互斥）；`close` 仍提交整个当前工作区。不同 worktree 的批准、证据指纹、检查回执、评审目标与提交仍按各自工作区独立计算。

### 硬门绑定当前任务状态

硬门只承认与当前范围、当前代码和最新证据对得上的记录；读命令不代写回执，也不自动签章。

- **批准绑定范围。** `trail approve` 的 `--note` 必填且去除首尾空白后非空，用来照录用户明确批准的原话（只是协作记录，不证明身份）；它把范围摘要写进 `state.md` 的 `approved_scope`：Standard 取 `brief.md`，Deep 取 `brief.md`、`design.md`、`plan.md`（换行统一为 LF 后按文件名、字节长度与内容算 SHA-256；仅 CRLF/LF 差异、任务记录或 journal 变化不影响）。批准后改了范围文档，`trail next` 回到 `wait-approval`，`trail close` 拒绝并提示「批准范围已变化」；请用户看过新范围后带新 `--note` 再运行 `trail approve` 重新批准，原样重复批准会被拒。
- **检查绑定最新证据。** `trail verify` 每次通过/失败都追加一个 Run，机器行记录 `run`、`codeFingerprint` 与 `scopeFingerprint`。检查者在 `check.md` 写一条 `<!-- trail-check {"evidenceRun": N} -->`，指向它依据的通过证据；门要求这是最新一条证据、覆盖全部配置检查、代码指纹与范围摘要都等于当前值。检查后改代码或只重跑 `trail verify`，旧回执立即过期：`trail next` 回 `trail-check`，必须更新报告并把回执改到新 Run。
- **评审绑定明确目标。** 只有批准有效、最新证据通过且已有检查已绑定该 Run 时，主 agent 才能用 `trail review --prepare` 生成 `review-pack.md`，机器行写入审阅目标：`scopeFingerprint` + `codeFingerprint` + `evidenceRun`。reviewer 在 `review.md` 写结论，并写一条同目标的 `<!-- trail-review {"scopeFingerprint":"…","codeFingerprint":"…","evidenceRun":N} -->` 回执。范围、代码或证据 Run 变化后旧目标与旧回执都失效：`trail next` 判 `trail-review`、`trail close` 拒绝；主 agent 重新 `--prepare` 得到新目标，reviewer 做 scoped 复审并替换回执。普通 `trail review`、`trail next`、`trail resume` 一律只读：不出新目标、不补回执、不写 `review-pack.md` 或 `review.md`，也不因任务归属拒绝；只有显式 `trail review --prepare` 才写入（仍检查任务归属），且不代写 reviewer 回执。
- **旧任务与降级。** 缺 `approved_scope` 的旧活动任务按「尚未确认当前范围」处理：请用户确认后重新 `trail approve --note "<原话>"`，旧证据/检查要重新 `trail verify` 并写 `trail-check` 回执，旧评审要 `--prepare` 后 scoped 复审。缺少、坏 JSON、多条或指向非最新 Run 的机器行都按「未确认」处理，不猜测、不回退到更早的通过记录。已归档旧任务不被重新拦截。
- **能证明什么。** 绑定只说明报告、检查与批准对应当前任务状态，不证明是谁批准或评审：模型仍可伪造报告，紧急时仍可用 `trail close --force --reason "<原因>"` 留痕越过（缺口写进 state 与 journal），它不是身份认证。
- **评审独立性的边界。** 评审由主会话派出的干净上下文子代理（新会话、未改实现）填写 `review.md` 的审查者与结论；主会话不代写 reviewer 报告。没有子代理或主会话自己评审时，必须在 `review.md` 的审查者与结论中注明「主 agent 降级审查（非独立）」，不得伪称独立。`trail review` / `next` / `close` 只校验格式、结论、未关闭项与状态绑定，不验证作者身份，也不把状态绑定当作身份认证或已证明独立。
- **评审双轴。** 评审报告把发现分 Spec（需求符合度）与 Standards（项目规范与质量）两轴，两轴各自独立给结论（`pass` / `pass-with-notes` / `changes-required`）与发现，不互相改写，并写明规范来源（`AGENTS.md`、`.trail/INDEX.md` 指向的规范、README 与 docs、改动区域既有测试约定）；没有成文规范时写「无成文规范，按现有代码约定检查」，不得自造标准。总体 `结论` 取两轴中最严重的一轴：`pass` 仅当两轴均 `pass`；存在 `changes-required` 则总体 `changes-required`；有未关闭 Blocker/Major 时总体不得为 `pass`/`pass-with-notes`；可注明由哪轴决定（例如 Spec `pass` + Standards `changes-required` → 总体 `changes-required`）。一条发现只归一个轴：需求没做到归 Spec，规范或质量问题归 Standards；跨轴在另一轴写「见 Spec/Standards」不重复计罪。仍只派一个 reviewer，总体 `结论` 保持单一值，`trail-review` 回执与门禁解析不变；旧 `review.md` 只有单列表发现也能通过匹配的评审门。

### 三档

| 档位 | 什么时候用 | 需要什么 |
|---|---|---|
| **Quick** | 小修、文案、单点明确改动、易回退 | 改完验证，一条 journal + 单个 commit；不需要 brief 与批准 |
| **Standard**（默认） | 普通 feature / bugfix、跨几个文件、风险可控 | brief（含可验证的 AC）→ 用户批准 → 实现 → `trail verify` 证据 → 逐条 `check.md` → journal → 归档 + 单个 commit |
| **Deep** | 不可逆、跨系统/权限/数据、推翻既有架构 | Standard 全部 + `design.md` + `plan.md` + 独立评审；`fix` 还要先留下 RED 证据 |

brief 要定下「验证接缝」：在哪一层观察结果（接口响应、CLI 输出、页面、日志等）和为什么选它，随 brief 一起批准；Deep 的 `design.md` 在「验证与回滚」写清接缝；`plan.md` 的每个里程碑可独立验证、可独立回滚，提交由收尾统一完成，不按里程碑单独提交。旧任务缺「验证接缝」不拦截。

`trail close` 会检查：批准记录是否绑定当前范围、`check.md` 的 AC 覆盖/非空证据/`trail-check` 回执是否指向最新通过证据、最新验证的代码指纹与范围摘要是否匹配当前值、decisions/pitfalls/journal 是否齐全、需要时的 `review.md` 结论与 `trail-review` 回执是否绑定当前审阅目标；不满足就拒绝。decisions/pitfalls 没有内容时可以写一行明确的「无」「没有决策。」「无（本次没有需要记录的决策）」等，仅以「无」开头但不是明确否定的句子（如「无法验证这些决策」）仍被拒；journal-entry 的字段名允许用 `**加粗**`。紧急情况可用 `--force --reason "原因"` 留痕越过。

收尾整理时：只改任务记录和 `knowledgePaths` 内的知识文档不影响代码指纹；默认 `knowledgePaths` 不含 `AGENTS.md`，改了知识路径外的文件（含 `AGENTS.md`、技能、模板、代码、配置或测试）后要先重新 `trail verify` 并更新 `check.md` 回执，评审过的再重新 `trail review --prepare` 后 scoped 复审。

### 主 agent 编排与子代理分工

有子代理能力时，主 agent 负责需求/批准、阶段编排、用户沟通与收尾，按 `trail-continue` 派发动作，只读 `trail-think`、`trail-continue`、`trail-finish`；`trail-build` / `trail-check` / `trail-review` 由 worker 读各自技能执行。按宿主子代理能力派发（例如 DSH 用 `subagent`，不用继承会话的 `subagent_fork`；ZCode 用 `trail-builder` / `trail-checker` / `trail-reviewer`；其它宿主用自身子代理机制）；worker 不再向下派子代理。主 agent 不自己实现、不改写 worker 报告，也不把 worker 自述当已验证；每次交接后重新运行 `trail next`，失败或返工按 `next` 判定：check 或 review 未通过回 build，修复后重验、重检，评审过的由主 agent 重新 `trail review --prepare` 后 scoped 复审。旧批准、旧回执与旧评审目标随范围、代码或证据 Run 变化失效，按 `next` 重批、重验、重检或重审。

宿主没有子代理能力时，主 agent 加载并执行对应阶段技能（build / check / review），阶段边界不变：check 不改源码、只写 `check.md`；review 只读、只写 `review.md`，主 agent 自己 review 时必须在 `review.md` 的审查者与结论中注明「主 agent 降级审查（非独立）」，不得伪称独立评审。

**worker 边界与单写者。** `checkpoint`、`verify`、`approve`、`review --prepare`、`close` 由主会话（与用户对话、持有任务的会话）执行；worker 只改代码并写自己的报告（`progress.md`、`check.md`、`review.md`），不改任务状态与证据、不写回执、不 `claim --takeover`、不设置父会话或他人的 `TRAIL_SESSION_ID`。需要 RED 时由主会话在 build 修复前执行 `trail verify --red`；checker 读取主会话提供的最新通过 Run 与日志，不重复全量 `verify`。**同一任务同一时刻只允许一个写阶段 worker**，前一 worker 交回并落盘后再派下一阶段；批准只由与用户对话的持有会话记录，主会话不代写 reviewer 报告。真正换会话时由主会话 `claim --takeover`。

### 一次 Standard 的流程

```bash
node .trail/trail.mjs new add-tag-filter --title "给随手记加按标签筛选"
# 写 brief.md 并自检，请用户批准
node .trail/trail.mjs approve <id> --note "可以，按这个做"
# 实现、更新进度
node .trail/trail.mjs checkpoint --next "补边界测试" --stage build
node .trail/trail.mjs verify
# 写 check.md（含指向本次通过 Run 的 trail-check 回执）、decisions.md、pitfalls.md、journal-entry.md
node .trail/trail.mjs close <id> --type feat
```

需要评审时，在验证与检查都通过且已绑定最新 Run 后运行 `trail review --prepare`（普通 `trail review` 只读，不会出包），由 reviewer 在 `review.md` 按 Spec / Standards 两轴写结论、发现与规范来源，并写总体 `结论` 和同目标 `trail-review` 回执；之后再 `trail close`。

`close` 默认把代码、归档、journal 与晋升文档打进一个原子 commit，提交消息带任务 id。若 commit 失败，记录已归档，修正 Git 后可执行提示里的手动提交命令；不要重复 `close`。归档重命名失败（例如目标被占用）时，任务目录留在 `.trail/tasks/`、`state.md` 不写成 archived/done、不写 journal 也不提交，修复占用后可直接重试 `trail close`。

### 安全合并与清理

`trail merge <slug>` 属于 Trail 核心（不依赖 DSH，也没有新增运行时依赖）。它只把已收尾的 Trail worktree 任务（来源分支 `trail/<slug>`）合并到主工作树当前分支；**所有检查通过、主分支和来源分支都未移动之前，不改主分支**。只能在主工作树运行。

- **前置检查**：来源 worktree 必须存在于 `.trail/worktrees/<slug>`、已注册、未 locked、当前分支严格为 `trail/<slug>`、HEAD 与分支一致、干净且没有活跃任务、有已归档任务；主工作树必须在具名主分支上、干净（含未跟踪文件）、没有进行中的 Git 操作（`MERGE_HEAD` / rebase / cherry-pick / revert / index.lock 等）；主分支当前提交的 `.trail/config.json` 必须有非空 `checks`（名字唯一、`cmd` 非空、超时有效）；来源分支尚未合入主分支；同一仓库没有进行中或未完成的合并尝试。任一不满足就拒绝并说明原因，不创建候选。**既有测试改动的只读预检在基线检查与创建隔离区之前**：来源会修改/删除既有测试文件而尚未取得用户确认时，立刻以同一套提示（列出文件与 `--allow-test-changes --user-confirmed` 用法）停止，不跑主分支基线、不建隔离区、不改主分支；带上用户确认原话后照旧进入基线与全部门禁，确认范围仍按文件哈希绑定。
- **隔离验证**：在 Git 公共目录（通常是主工作树 `.git/`）的 `trail-merge/worktree` 建隔离的 detached HEAD worktree；不切主工作树、不切来源 worktree，也不碰其它任务 worktree。先把主分支原配置的检查清单冻结为基线，在尚未混入来源分支的隔离 worktree 里完整运行；基线失败或检查在隔离区留下未提交改动就停（`baseline-failed`），不能 `--continue` 掩盖，主分支不变。基线通过后试合并来源分支（`git merge --no-ff --no-edit`）；有文本冲突就停在隔离区并列出冲突文件（`conflict`），不自动选择 ours/theirs，不自动提交。
- **既有测试与检查入口冻结**：开始时按 Git blob 内容哈希记录主分支起点与来源分支中已有的测试文件与检查入口集合：`tests/`、`test/`、`__tests__/`、`__snapshots__/`、`e2e/` 下的文件；`*.test.*`、`*.spec.*`、`*_test.go`、`test_*.py`、`*Test.java` 等常见测试文件与 `*.snap` 快照；测试运行器/静态检查配置（jest/vitest/playwright/cypress/ava/mocha、`eslint.config.*`、`.eslintrc*`、`tsconfig.*`、`.mocharc.*`、`pytest.ini`、`conftest.py` 等）；`package.json`（`scripts.test` 等测试/检查脚本与依赖入口，整文件冻结）；lockfile（`package-lock.json`、`yarn.lock`、`pnpm-lock.yaml` 等）；根/子项目 `Makefile`/`Makefile.*`/`Justfile`（测试目标入口）；`.github/workflows/` 与 `.gitlab-ci.yml`、`azure-pipelines.yml`、`Jenkinsfile` 等 CI 入口；`scripts/`、`tools/`、`ci/`、`hack/`、`bin/` 下带 test/lint/check/verify/ci 的入口脚本，以及任意位置 basename 带 `test` 的脚本（如 `scripts/run-tests.sh`、`scripts/test-all.mjs`）。`.trail/` 记录与模板不算项目测试；普通业务源码（如 `src/app.js`、`src/shared.js`）不冻结。新增测试文件允许。候选必须保留这些路径与内容哈希；删除、改名、改弱断言、删快照、改 `package.json` 的 `scripts.test`、改 Makefile/运行器配置或 CI 入口等都会在合并后与 `--continue` 时被发现，停在隔离区并列出文件与原因，主分支不变。不能用“删掉旧测试再加一个空测试替代”或“保留测试文件但把测试脚本改空”绕过。
- **合并后重验（同一候选只执行一次）**：无冲突（或冲突已在隔离区解决并提交）后，把冻结的基线检查清单与合并后配置的 `checks` 按名字合并成一份候选清单：同名检查只执行一次，结果同时记为覆盖基线与合并后配置（同名项超时取两者中更短者）；合并后配置新增的检查也会执行一次，只记为覆盖合并后配置。合并后的配置**不得删除基线检查、修改其命令或缩短超时**（可新增检查，新增项也会运行）；覆盖集合与每项实际 `cmd`/`timeoutMs` 写入状态与 `--status` 输出。缺少/损坏 `.trail/config.json`、空 `checks`、失败检查、漏跑任一集合或检查命令改动工作区都停在隔离区（`regression`），不改主分支。
- **修复与继续**：冲突或回归时，进入隔离 worktree 解决冲突、修复回归并提交；不要在隔离区删除或放宽既有测试/检查。改完运行 `trail merge <slug> --continue`：要求隔离 worktree 干净、没有 `MERGE_HEAD`、候选包含主分支起点与来源分支提交、基线检查配置未被删除或放宽、既有测试文件未被修改或删除；只重验候选这一轮（不重复已通过的合并前基线）。进入检查前先把 `state.candidateSha` 同步为当前候选并清掉上一阶段的 `error` 与冲突残留，检查期间 `--status` 显示的候选与原因对应当前候选。需要修改测试、检查配置或批准范围时停下取得用户确认并重新批准。正常路径下 `--continue` 会在“合并后回归失败”状态后重验，而不是拿旧结果放行。
- **用户确认修改既有测试/检查入口**：默认为拒绝，`--allow-test-changes` 不能单独使用，也不是 Agent 可自行决定的修复开关。只有用户明确确认要改既有测试或测试入口（如 `package.json`、Makefile、lockfile、运行器配置）并给出原话后，才同时传 `--allow-test-changes --user-confirmed "<用户确认原话>"`（可用于初次 `trail merge <slug>` 或 `--continue`）。确认会写入状态的 `testChangeApprovals` 并打印文件、基线/来源/候选哈希与原话；只对当时列出的路径与哈希生效，之后新增的改动需重新确认。即使确认，`.trail/config.json` 的冻结基线检查仍不得删除、改弱或缩短超时。`trail merge <slug> --status [--json]` 的 `testState` 会给出基线/来源/候选测试文件哈希、当前差异和确认留痕。
- **最后一步**：全部通过，且隔离 worktree 干净、候选包含主分支起点与来源分支提交、主分支与来源分支 HEAD 仍等于开始时记录的提交、主工作树仍干净且在原分支，Trail 才用 `git merge --ff-only` 快进主分支并确认主分支包含来源提交。成功后删除隔离 worktree、保留完成记录；来源 worktree 与已合并分支留给 `trail cleanup <slug>`（`--dry-run` 先看）。不使用 `git reset --hard`、强制推送或历史改写；不自动运行 `cleanup`，清理失败会报告。
- **放弃**：`trail merge <slug> --abort` 只丢弃本次隔离 worktree 与状态、清理过期锁；主分支、来源分支、来源 worktree 与其它任务 worktree 都不动。已合并成功（`merged`）的尝试不能 `--abort` 撤销。
- **状态与锁**：运行时状态（`state.json`）、原子独占锁（`lock.json`，`O_EXCL`）、检查日志与隔离 worktree 都在 Git 公共目录的 `trail-merge/`；不进入任何提交，也不依赖 `.trail/.gitignore`。另一个合并进程持有锁时拒绝；进程异常退出留下的过期锁（PID 已退出）也不会被自动抢占，需要先 `--abort` 显式清理；损坏的锁不自动覆盖。重复发起、已有未完成尝试、已合并的 slug 再次合并或继续都会被拒绝。`trail merge <slug> --status [--json]` 只读查看状态、阶段、候选、候选检查覆盖（覆盖的集合与每项命令/超时）、冲突文件、失败检查与下一步；最近一条记录已完成（`merged`）且属于别的 slug 时，查询未完成 slug 不报错：文本说明该 slug 没有进行中尝试并给出最近已完成记录，`--json` 返回 `active:false`、`state:null` 与 `latest`，仍只读、不清理、不 abort。
- **不自动做的事**：不解决冲突、不提交修复、不删除或跳过检查、不把未提交的隔离区修改带入主分支、不修改主分支或来源分支以外的任务 worktree、不推送。测试只证明被检查命令覆盖的行为，不代表对所有未覆盖功能没有影响。

### 命令速查

所有任务命令在已安装 Trail 的项目内运行（子目录也可以）；全局 `trail` 会找到项目并转交给项目自己的 `.trail/trail.mjs`。`--help` 有完整说明。

| 命令 | 作用 |
|---|---|
| `trail init` | 在目标 Git 仓库安装 Trail；用规范宿主开关 `--dsh`、`--codex` 等选择一个或多个宿主（可任意组合，没有默认宿主）；交互终端且未给宿主开关时显示 12 个宿主的多选选择框（首次全部不勾选，方向键 + 空格 + 回车，`Ctrl+C` / Esc 取消不写文件）；非交互或 `--dry-run` 没给宿主开关时报错退出 2 且不写文件；支持旧 Trellis 检测与迁移；安装成功（退出码 0）后自动把目标仓库主工作树根登记到面板索引 `~/.trail/panel-repos.json`（`--target` 为 linked worktree 或子目录时登记主工作树根；已登记不重复写；索引损坏不覆盖，只警告并给修复命令；登记失败不改退出码；`--dry-run`、`--check`、参数错误、Trellis 迁移中止、冲突退出 1、`trail uninstall`、`trail update` 不写） |
| `trail upgrade [--tag <tag\|版本>] [--dry-run]` | 只升级本机 npm 全局安装的 `@trail-workflow/trail`（默认 `@latest`），不改项目文件；升级成功后打印实际版本号，读取失败时提示运行 `trail --version` 确认；`--tag` 只允许 `[A-Za-z0-9._-]`，`--dry-run` 只打印将执行的 npm 命令且不调用 npm、不读取版本号 |
| `trail update [--dry-run] [--force \| --skip-all \| --create-new] [--allow-downgrade]` | 全局 CLI 提供：用调用方 CLI 自带模板刷新当前已安装 Trail 的 Git 项目；受管文件自动升级、冲突按交互（覆盖/跳过/写 `.new`/应用到全部）或非交互标志处理；`--dry-run` 只预览；不降级（除非 `--allow-downgrade`）；详见「更新与升级」 |
| `trail uninstall [--target <目录>] [--force] [--dry-run]` | 全局 CLI 提供：从当前 Git 项目（或 `--target` 指定的项目根）卸载 Trail 的受管文件、AGENTS 块与各宿主 Trail hooks/扩展/插件注册；默认目标为当前 Git 仓库根（子目录也可以）；保留 `.trail/` 任务记录、journal 与配置；`--force` 连被改过的受管文件一起删，`--dry-run` 只预览不写文件；详见「安装器与升级」 |
| `new <slug> --title "…"` | 建任务并生成简报与检查骨架；支持 `--tier standard\|deep`、`--allow-dirty`，以及显式高级选项 `--worktree`（**由 Trail 自己调用 Git** 从 HEAD 建独立 worktree/分支，不依赖宿主工具，之后在该目录工作，不自动合并/清理）；其他工作区有任务时可并行，同一工作区已有活跃任务时拒绝并给出可照抄的 `--worktree` 命令；已识别会话最多一个未归档任务；`checks` 为空时警告但不阻止 |
| `claim [id] [--takeover]` | 把当前工作区的活跃任务认领给当前会话（写 `.trail/.runtime/owners/<id>.json`，不提交、不改任务记录）；不传 id 时要求当前工作区恰好一个活跃任务；未识别会话失败并提示设置 `TRAIL_SESSION_ID`；被其他会话持有或归属未知时需 `--takeover` |
| `approve [id] --note "…"` | 记录用户批准与当前范围摘要 `approved_scope`，进入实现阶段；`--note` 必填且非空；范围变化后由用户重新确认再重批 |
| `checkpoint [id] --next "…"` | 更新当前阶段、下一步、阻塞与 `NOW.md` |
| `verify` | 运行配置的检查，把 Run 编号、退出码、日志哈希、尾部摘要、代码指纹与范围摘要写入 `evidence.md`，每项检查同时记录实际 `cmd` 与生效 `timeoutMs`（含 `--timeout` 覆盖）；`--all` 跑完、`--red` 记预期失败；超时终止整个子进程树（Windows `taskkill /T`，类 Unix 进程组）并仍按超时记失败 |
| `review [--prepare]` | 默认只读：查看评审要求、结论与绑定状态，不写 `review-pack.md` / `review.md`，也不因任务归属拒绝；`--prepare` 是唯一写入口，在批准/证据/检查有效且任务归属允许时重出包并写审阅目标与骨架，不代写 reviewer 回执 |
| `close [id] --type …` | 过绑定硬门、归档、写 journal，并原子提交（不提交 `.trail/.runtime/` 与 `.trail/NOW.md`）；先归档重命名再写 archived/done 状态，重命名失败时状态不变、可重试；`--quick` 用于小改，当前工作区有活跃任务时拒绝（其他 worktree 的任务不影响）；`--force --reason` 留痕越过；在 linked worktree 收尾后提示合并后运行 `cleanup` |
| `next` | 只读判定当前活跃任务：下一步动作、原因、是否需要人、收尾提交是否需用户同意；一个工作区最多一个活跃任务、多工作区各有任务是正常并行；本会话任务在别的 worktree 时返回 `blocked` 切换指针，本工作区任务由其他会话持有或归属未知时返回 `blocked` 并给出 `claim --takeover` / `--worktree` 的具体提示；无本会话任务时 `idle` 并说明其他活跃任务；不改任何文件 |
| `resume [--hook]` | 只读生成当前/上次任务的续接卡，按会话归属选当前任务，包含 `trail next` 的机器建议与 `state.next` 人读备注；归档任务另带出 `journal-entry.md` 的「下一步」并标注「归档时记录，可能已过期」（值为「无」、空或缺字段时不显示，`--hook` 不展开）；本会话任务在别的 worktree 时给切换指针，其他活跃任务只列目录与归属、不当作当前任务；`--hook` 为 ≤2000 字紧凑版，无活跃任务时只给短空闲摘要 |
| `recall <词…>` | 在 `.trail/` 与知识文档中做本地按行检索，输出 `路径:行号: 摘录` |
| `status` | 一屏看所有已发现工作区的活跃任务（`本会话` / `其他会话 host:短哈希` / `未认领` / `归属未知` 与目录）、可清理 worktree、最近归档/ journal、未提交改动与检查配置 |
| `doctor` | 自检 Git、受管文件、技能、命令、hooks、记录骨架、`NOW.md` 跟踪、Git 忽略与合并属性、归属文件与各工作区活跃任务（多工作区各有任务是正常状态） |
| `panel [--json] [--repos <目录>…] [--all-repos] [--add-repo <目录>…] [--remove-repo <目录>…] [--list-repos] [--port <端口>] [--index <文件>]` | 只读任务面板：一屏查看活跃/归档任务、状态汇总与门禁明细；可启动仅绑定 `127.0.0.1` 的本机网页（`--port 0` 自动分配端口）；详见「任务面板」 |
| `cleanup [--dry-run] [slug…]` | 只在主工作树运行：清理 `.trail/worktrees/<slug>` 下由 Trail 创建、已归档且无活跃任务、干净、分支 `trail/<slug>` 已合入主工作树当前分支、已注册且未 locked 的 worktree；删除前先把该 worktree 的本地归档与 journal 安全合并到主工作树（原有记录不覆盖、已有同一条目不重复追加、同名归档内容一致不重复写；冲突或写入失败时保留 worktree 与分支并说明原因）；不满足条件跳过并说明原因，`--dry-run` 只列出将迁移的记录、冲突与将清理项，不写不删，不提供强制删除 |
| `merge <slug> [--continue \| --abort \| --status [--json]] [--allow-test-changes --user-confirmed "<用户确认原话>"]` | 只在主工作树运行：安全合并已收尾的 Trail worktree 任务（来源分支 `trail/<slug>`）。先查来源归档/干净/分支归属、主工作树干净/未处于合并中、主分支非空检查配置、来源未合入，并在跑基线前预检既有测试改动（未确认立即停）；在 Git 公共目录的隔离 worktree 对主分支当前提交跑冻结基线检查，再试合并并只在候选上执行一次去重后的检查清单（覆盖冻结基线与合并后配置）；既有测试文件、测试运行器配置与检查入口（`package.json`、lockfile、Makefile、CI workflow、`scripts/*test*` 等）按基线/来源内容哈希冻结，默认拒绝修改/删除/改名，普通源码变更与新增测试允许，用户明确确认原话后可用 `--allow-test-changes --user-confirmed` 留痕放行。冲突或回归时停在隔离区（不自动解决、不提交），在隔离区修复并提交后 `--continue` 重验（只重验候选）；全部通过且主分支/来源分支未移动、主工作树与隔离区干净、候选完整，才 `git merge --ff-only`；`--abort` 丢弃隔离区与状态，成功后运行 `cleanup`；详见「安全合并与清理」 |

`recall` 的多个词是 AND，纯本地词法匹配，不建向量库，也不读取宿主会话历史。知识文档顶部可写 frontmatter：

```yaml
---
status: superseded
superseded_by: docs/current.md
---
```

命中旧文档时会在原文前提示 `已取代：旧 → … → 现行`（最多跟 5 跳）；目标缺失、越出仓库、非文件、循环或链损坏会提示 `已取代关系异常`，不会自动改写旧文。结果达到 `--limit` 上限时会提示可能还有更多。

## 任务面板

`trail panel` 是只读的任务面板：默认汇总当前仓库（主工作树与已注册 worktree）的活跃任务和 `.trail/archive/` 下的归档任务，一屏显示状态汇总、任务表与门禁明细；状态与门禁口径同 `trail next`（复用批准、检查、证据、评审判定，不复制状态机），不读聊天历史，也不用 `state.next` 路由。

`trail init` 安装成功（退出码 0）时会自动把目标仓库的主工作树根绝对路径登记到面板索引 `~/.trail/panel-repos.json`，所以初始化之后直接用 `trail panel --all-repos --port 0`（或 DSH 的 Trail 面板）就能看到这个项目，不用再手动 `--add-repo`。索引格式与 `--add-repo` 完全一致（`{ "version": 1, "repos": [...] }`，绝对路径、去重）；`--target` 指向 linked worktree 或子目录时登记的是主工作树根；已登记不重复写，并保留索引里的其它仓库。`--dry-run`、`--check`、参数错误、Trellis 迁移中止、受管文件冲突退出 1、`trail uninstall`、`trail update` 都不写索引。索引损坏（非法 JSON 或结构不符）时不覆盖，安装仍照常成功，输出会给出索引路径、原因和 `trail panel --add-repo <目录>` 修复命令；登记失败只警告，不改安装退出码。

```bash
node .trail/trail.mjs panel --port 0                  # 启动本机只读网页（终端打印访问地址后保持运行）
node .trail/trail.mjs panel --json                    # 只输出一份 JSON 数据（字段 tasks/repos/summary/skipped/warnings/index）
node .trail/trail.mjs panel --repos ../项目A ../项目B  # 汇总多个指定仓库（可重复或用逗号分隔）
node .trail/trail.mjs panel --add-repo ../项目B        # 把仓库登记到索引（只写索引文件）
node .trail/trail.mjs panel --all-repos               # 读取索引里的全部仓库
node .trail/trail.mjs panel --list-repos --json       # 查看索引里的仓库与目录是否存在
node .trail/trail.mjs panel --remove-repo ../项目B     # 从索引移除（幂等）
```

选项：

- `--json`：stdout 只输出一份可解析 JSON，不启动网页服务；告警与跳过条目放在 `warnings` / `skipped` 字段。
- `--repos <目录>…`：显式给出要读取的仓库（可重复，或用逗号分隔多个目录）；默认只读当前仓库。`--repos` 与 `--all-repos` 同用时合并去重。
- `--all-repos`：读取索引里登记的全部仓库（仓库内仍按主工作树 + 已注册 worktree + 归档读取）。索引文件缺失或损坏时任务为空，`index.state` 为 `missing` / `corrupt`，原因写入 `warnings`，退出码仍为 0，不自动创建或修改索引。
- `--add-repo <目录>` / `--remove-repo <目录>`：只修改索引文件（默认 `~/.trail/panel-repos.json`，不进入任何仓库）；写入去重后的绝对路径，重复登记不重复写入，移除幂等；不读取任务、不启动服务、不碰被登记仓库的 `.trail/`。索引损坏（非法 JSON 或结构不符）时写操作拒绝覆盖并退出 1，原文件保持不变。`--add-repo` 存你给出的仓库绝对路径；linked worktree 在面板读取时会归一到主工作树（与 `--all-repos` 的归一口径一致）。`trail init` 自动登记走同一套读取、去重与原子写逻辑。
- `--list-repos`：列出索引里的仓库路径与目录是否存在；`--json` 输出机器可读列表。索引损坏时退出 1，缺失时视为空列表退出 0。
- `--index <文件>`：指定索引文件路径（默认 `~/.trail/panel-repos.json`）；相对路径按当前目录解析。
- `--port <端口>`：启动只读 HTTP 服务，**仅绑定 `127.0.0.1`**；默认 `0` 表示自动分配空闲端口，启动后终端打印实际地址。端口非法或不可用时退出 1 并在 stderr 说明原因。网页只提供 `GET`/`HEAD` 的 `/` 页面，其它方法返回 405，不提供写入接口；按 `Ctrl+C` 停止后端口释放，不残留进程。

页面与只读保证：

- 页面是自包含 HTML（内联 CSS/JS，无 CDN、无外部字体或脚本），中文界面：顶部仓库连接数、五张汇总卡（全部任务 / 运行中 / 等待批准 / 阻塞 / 已完成）、状态标签、仓库/档位/搜索筛选、任务表与右侧详情抽屉；点「刷新」重新 `GET` 页面读取最新数据，页面不自动轮询。
- 所有来自任务记录的文本都先转义再进入 HTML；嵌入页面的 JSON 也转义 `<` `>` `&`，标题里的 `<script>` 或引号不会被执行或注入。
- **只读**：读取不修改任务记录、证据、`journal`、`NOW.md`，也不创建 `.trail/.runtime/owners/` 或任何归属、锁文件；面板不会 claim 任务。面板命令里唯一会写文件的是显式的 `--add-repo` / `--remove-repo`（只写索引）；此外 `trail init` 成功时会自动登记同一个索引（见上），`trail init --dry-run` / `--check`、安装失败、`trail uninstall` 与 `trail update` 都不会写它。
- 数据口径与 `trail next` 一致，但每行只按任务自身状态判定，不套用「当前工作区/会话归属」门禁：同一仓库的多个 worktree 各列自己的任务并标出工作区路径，不同仓库的同名任务 ID 以仓库路径与 `dirKey` 区分。
- **当前代码指纹**：只有面板所在仓库的主工作树会计算一次当前代码指纹并在该次读取内复用（用于标出证据/检查/评审是否过期）；其他仓库、已注册 worktree 与归档任务不计算当前工作树指纹，`freshness` 标 `unchecked` / `archived`，只展示已存记录，不把别人仓库正在变化的文件误报成错误，也不代其他工作区重算。只读操作不会写 `NOW.md` 或任何运行时文件。
- **归档任务的最终门禁**：按存档快照展示收尾时的结果，不重算当前工作树指纹、不按当前配置的检查项/评审规则反推旧任务。存档没有 `check.md` / `review.md` / `evidence.md`（或仍是占位模板）时对应 `ok` 为 `null`（显示「未记录」），不伪装成通过或失败；旧任务缺 `trail-check` / `trail-review` 回执或 `review-pack.md` 时按存档结论展示并在 `notes` 说明；回执损坏、多条或互相矛盾仍标为需复核。归档任务状态为 `已完成`，下一步动作 `done`，`approved.at` 沿用存档记录（旧任务没有 `approved_at` 时为 `null`，不报成活跃任务或待批准）。
- **损坏条目**：缺少 `state.md`、`state.md` 不是文件/无法解析、缺少 frontmatter、目录不可读，或某条任务评估失败时，跳过该条并写入 `skipped`（含 `path`、`reason`，`kind: 'task'`）与 `skippedCount`，其余任务照常展示，整个命令不因单条损坏而失败。仓库目录不存在或未安装 Trail（缺 `.trail`）时该仓库标为 `available: false` 并在 `repos[].error` 与 `warnings` 说明，其它仓库继续。
- 配置 `.trail/config.json` 无法读取时按默认配置展示该仓库门禁并写入 `warnings`；仓库不是 Git 仓库时工作区发现回退为只读主目录。

## 记录在哪，怎么续接

| 内容 | 位置 |
|---|---|
| 活跃任务 | `.trail/tasks/<id>/`（brief、check、decisions、pitfalls、evidence、logs…） |
| 已完成任务 | `.trail/archive/YYYY-MM/<id>/`（不自动删除） |
| 编年记录 | `.trail/journal/YYYY-MM.md` |
| 当前状态 | `.trail/NOW.md`（本机派生缓存，自动生成、不提交；包含所有工作区活跃任务、归属与目录，主根和各 worktree 的写命令都会刷新） |
| 会话归属 | `.trail/.runtime/owners/<id>.json`（本机运行时文件，不提交；只保存匿名会话哈希与宿主标签） |
| 合并规则 | `.trail/.gitattributes`（受管，`journal/*.md merge=union`）；`.trail/.gitignore` 忽略 `NOW.md`、`.runtime/`、`worktrees/` 等本地路径 |
| 合并运行态 | `<git common dir>/trail-merge/` 存合并锁、状态、检查日志与候选隔离 worktree；不提交，成功或 `--abort` 后删隔离区 |
| 语气与规则 | `.trail/voice.md`（原则与自检三问） |
| 写法对照 | `.trail/voice-examples.md`（好例、反例与改写对照） |
| 知识入口 | `.trail/INDEX.md` |
| 配置 | `.trail/config.json`（`checks`、`knowledgePaths`、`defaultTier`、`commit`） |

新会话按需续接：需要上次任务上下文（目标、进展、决策、坑、证据）且本轮还没有续接卡（当前宿主没有输出 hook 或被禁用，或卡片被截断）时，才运行 `node .trail/trail.mjs resume`（只读）；`trail-resume` 只复述，不自动推进。要按下一步推进时用 `trail-continue`：有当轮面包屑建议就直接用，否则运行只读 `trail next`，再按判定派发或加载阶段技能；没有东西可读时不重复运行。有活跃任务就读 state/brief 与相关检查记录；没有就回看最近归档与 journal，更早的用 `recall`。不凭印象编历史。

有项目级 hook 的宿主（ZCode、Claude Code、Codex、Trae、CodeBuddy、Qoder、MiniMax Code、Pi、OMP、OpenCode V2）的 `SessionStart`（或首次启动）在有活跃任务时注入按会话归属的紧凑续接卡（本会话任务在别的 worktree 时给切换指针，其他活跃任务只列目录与归属，不混淆）；没有活跃任务但有历史时只注入短空闲卡（无活跃任务、上次归档任务与提交、`trail resume` 入口），不输出决策、坑、journal、仓库或项目知识；无记录时静默。`UserPromptSubmit` / 后续请求在有活跃任务时输出面包屑，含机器建议 `action`、截断的 `reason`、是否需要人与人读备注与可操作提示（切目录 / `claim --takeover` / `--worktree`），不再要求先运行 `next`；没有会话身份时仍列任务清单、不任选一个当作当前任务。所有 hook 只读、不改状态、异常静默，输出 ≤2000 字；`TRAIL_SESSION_ID` > `DSH_SESSION_ID` > `ZCODE_SESSION_ID` > `CODEX_THREAD_ID` > `CLAUDE_CODE_SESSION_ID` > `CLAUDE_SESSION_ID` 由 hook 执行环境继承，不解析 payload 的 session 字段。Pi/OMP/OpenCode 用扩展/插件调用同一只读入口并替换旧 Trail 块。DSH 与 Kimi Code 没有项目级 hooks，用根 `AGENTS.md` 路由和技能：当轮面包屑有建议就直接用，否则运行只读 `trail next`；`trail-resume` 只复述，`trail-continue` 按判定续接。

## 安装器与升级

```bash
trail uninstall [--target <项目>] [--dry-run]   # 移除受管文件、AGENTS 块、Trail hooks（保留任务记录）
node install.mjs --target <项目> --check        # 核对受管文件与 manifest
node install.mjs --target <项目> --dry-run      # 只看计划
node install.mjs --target <项目> --force        # 覆盖被改过的受管文件
node install.mjs --target <项目> --uninstall    # 移除受管文件、AGENTS 块、Trail hooks
```

日常更新请用全局 `trail upgrade`（升级全局 CLI）与 `trail update`（刷新项目受管文件），见上方「更新与升级」。在已安装 Trail 的项目目录（或子目录）直接运行 `trail uninstall` 即可卸载，`--dry-run` 只列出将移除的内容，`--force` 连被改过的受管文件一起删除；它调用本包自带的安装器。其余 `node install.mjs` 是源码仓库里的底层安装器命令，适合自举、排查或脚本使用。

`trail init` 成功时会把目标仓库的主工作树根登记到面板索引 `~/.trail/panel-repos.json`（格式 `{ "version": 1, "repos": [...] }`，与 `trail panel --add-repo` 相同，绝对路径、去重、原子写）；其它安装器命令（`--dry-run`、`--check`、`--uninstall`、`--update`）不写索引，`trail uninstall` 也不会移除索引里的条目（要移除用 `trail panel --remove-repo <目录>`）。非 init 的 `node install.mjs --target .`（自举刷新清单）不做登记；要登记用 `trail init --dsh --target .`（或 `node install.mjs --init --dsh --target .`）；不想动真实索引时用 `--dry-run` 或临时 `HOME` / `USERPROFILE` 隔离。

`trail uninstall`（以及安装器的 `--uninstall`）会保留 `.trail/tasks`、`archive`、`journal`、`.runtime`、`voice.md`、`voice-examples.md`、`INDEX.md`、`config.json` 与 `NOW.md`。用户文件不会在升级时被覆盖；`--force` 要谨慎使用。

升级旧项目时，受管的 `.trail/.gitignore` 会加入 `NOW.md` 与 `.runtime/`，并安装受管的 `.trail/.gitattributes`（`journal/*.md merge=union`）。若 `.trail/NOW.md` 仍在 Git 索引中，安装器会执行 `git rm --cached -- .trail/NOW.md`（只移出索引、保留工作区文件、不改写历史）并在输出中说明；`--dry-run` 只报告计划。用户改过的受管文件（例如 `.trail/.gitignore`）仍按“不覆盖、报冲突”处理，`doctor` 会提示缺失的忽略规则或合并属性。`commitAll` 也会在提交前把 `.trail/.runtime/` 与 `.trail/NOW.md` 移出索引，即使旧项目的忽略文件没更新，它们也不会进入任何提交。

安装器只在**首次安装**（目标没有安装清单）或检测到未提交的安装改动（受管文件、`AGENTS.md`、生成/合并的 hook 配置或新建用户文件）时，才在结尾提示 `0) 首次安装：先 git add -A && git commit -m "chore: install trail"`；非首次且安装改动已提交时重跑安装器或 `trail update` 不再打印这条提示。退出码不变。

安装清单与 `doctor` 对受管文本使用同一「LF 规范哈希」（CRLF/CR 归一为 LF 后按 UTF-8 字节算 SHA-256）；旧清单里的原始 LF/CRLF 字节哈希仍被识别。仓库根的 `.gitattributes` 让新克隆（即使 `core.autocrlf=true`）保持 LF；已有 Trail 项目经 Git 往返变成 CRLF 后，`install --check`、`doctor` 仍判一致，正常重装是升级而不是冲突。证据日志等非文本哈希仍按原始字节，不被归一化。

`voice.md` 只放短原则与自检，好例/反例单独放 `voice-examples.md`，避免主契约越写越长。两份都在缺失时生成，之后归你改：不像你就改，例子也按你的说话方式改。

## 已知限制

- 并发单位是一个 Git 工作区（主工作树或 linked worktree）：一个工作区一次只允许一个活跃任务；同一工作区里两个会话直接编辑同一批文件不受 Trail 保护（没有文件锁或操作系统级互斥），`close` 仍提交整个当前工作区。想并行用独立 worktree：`--worktree` 由 Trail 自己调用 Git 创建目录和分支，不依赖宿主工具的 worktree 能力；任务在 worktree 里 `close` 后再在主工作树运行 `trail merge <slug>` 安全合并（隔离 worktree 里先跑基线检查与合并后检查，全部通过且主分支/来源分支未移动才快进；journal 走 `merge=union`，`NOW.md` 不跟踪，`.runtime` 不提交），也可用普通 Git 合并但不受这些门禁保护。合并后主工作树运行 `trail cleanup` 只会安全清理已归档、干净、已合入主工作树当前分支的 Trail worktree；删除前会先保留其中被 `.gitignore` 排除的本地归档与 journal 到主工作树（不覆盖已有记录，冲突或写入失败则保留 worktree 与分支），不满足条件的保留并说明原因，不提供强制删除。`trail merge` 不自动解决代码或知识文档冲突，也不自动提交修复；同一仓库同时只允许一个合并尝试（由 Git 公共目录的合并锁保护），会话归属只保存匿名哈希（默认读 `TRAIL_SESSION_ID` > `DSH_SESSION_ID` > `ZCODE_SESSION_ID` > `CODEX_THREAD_ID` > `CLAUDE_CODE_SESSION_ID` > `CLAUDE_SESSION_ID`），是协作约定而非文件锁；其他宿主或嵌套宿主有歧义时用 `TRAIL_SESSION_ID` 显式指定。
- `check.md`/`review.md` 是结构化记录，不能替代人的判断；硬门校验格式、覆盖、证据新鲜度、必需文件与「记录是否对应当前范围/代码/Run」，只证明状态关联，不证明结论一定正确、也不能证明是谁批准或评审。模型仍可伪造报告或用 `--force --reason` 留痕越过。
- 各宿主工作区/项目级 hooks 与扩展/插件都需要宿主自己的信任或启用步骤（见「支持的宿主与自动 hook」）；DSH 与 Kimi Code 没有项目级 hooks，新会话是否自动先跑 `resume` 取决于模型对 `AGENTS.md` 的遵循。核心流程不依赖 hooks。除 DSH/ZCode 外新增宿主的 hook 未在真实宿主进程内实测；OpenCode 只覆盖 V2 插件协议。
- 仅支持 Node.js ≥18.17 与 Git；不读取宿主原始会话历史，不做旧 Trellis 任务自动转成 Trail 任务。
- 公开仓库只包含运行所需的源码、技能、模板、安装器与测试；个人开发记录与调研资料不随仓库发布。

## 开发

```bash
npm test                         # Node 内置测试（无第三方依赖；scripts/run-tests.mjs 按重文件优先 + 16 并发跑全部 tests/*.test.mjs）
npm run test:one                 # 只跑一个按用例拆分的测试文件（spec 报告器，便于定位）
npm run test:order               # 查看重文件优先的调度顺序（只列出，不运行）
# Node 18.19+/20.10+/21+ 才支持 --test-concurrency；更早版本会自动省略该参数、用默认并发
node .trail/trail.mjs doctor     # 自检受管文件与运行环境
node .trail/trail.mjs --help     # CLI 帮助
node install.mjs --target .      # 在仓库根刷新自举 manifest
```

目录：

```text
.agents/skills/trail-*   10 个共享技能
.trail/hooks/            共享只读 hook 入口（trail-hook.mjs，JSON 宿主与扩展/插件共用）
.trail/hook-templates/   宿主扩展/插件与 Claude 规则模板（kit 源；安装到各宿主目录）
.trail/lib/              零依赖 CLI 核心逻辑
.trail/templates/        任务卷宗、检查、journal、voice 模板与 voice 对照例
.zcode/                  ZCode 命令、三个子代理定义与 hooks 配置（仅选择 ZCode 时安装）
bin/trail.mjs            全局 CLI 入口
install.mjs              安装、升级、卸载与 Trellis 迁移
scripts/run-tests.mjs    全量测试调度器（重文件优先 + 16 并发；临时包装文件在 os.tmpdir()，运行后清理）
tests/                   Node 内置测试运行器端到端测试（重文件按用例拆分；*.helpers.mjs 为只读测试助手，不参与 runner）
```
