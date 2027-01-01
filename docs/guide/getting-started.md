---
title: 安装与首次使用
description: 从全局安装到第一次在 harness 里开口：trail init 初始化、选择宿主并信任 hooks 或扩展、配置检查命令。
---

# 安装与首次使用

Trail 需要 **Node.js ≥ 18.17** 和 **Git**。安装、初始化只做一次；之后日常都在 harness 输入框里用自然语言或 skill 完成。

## 一、全局安装

```bash
npm install -g @trail-workflow/trail
trail --version
```

装好后 `trail` 命令在任意目录可用。如果暂时不想全局安装，也可以在 Trail 仓库里直接运行 `node install.mjs --target <目录>`，或在开发仓库里 `npm link`。升级全局命令用 `trail upgrade`，刷新已安装项目的模板用 `trail update`（见 [README 的「更新与升级」](https://github.com/xiaohuiduan/trail#更新与升级)）。

> 本文的交互式宿主选择与 `trail uninstall` 来自本仓库当前源码；发布到 npm 的新版本可能稍晚一些。若你从 npm 装到的版本还没有这些功能，先用仓库里的 `npm link`（或等包含改动的版本发布后再 `trail upgrade`）。

## 二、在目标 Git 仓库里初始化

先进入你要使用 Trail 的 Git 仓库根目录：

```bash
cd <你的项目>
trail init --dsh
```

`trail init` 会写入 `.trail/`（运行时、模板、配置、任务与 journal 目录）和共享的 10 个 skill（`.agents/skills/trail-*`），再按所选宿主写入宿主界面里的技能目录、规则、项目级 hooks、扩展或插件。安装成功（退出码 0）后，它还会把目标仓库的主工作树根登记到面板索引 `~/.trail/panel-repos.json`，这样 `trail panel` 和 DSH 的 Trail 面板马上就能看到这个项目；已登记不重复写，索引损坏不覆盖，失败只警告不改退出码。

### 交互式选择宿主

在真实终端里运行、且没有给任何宿主开关时，`trail init` 会先弹出多选选择框，列出全部 12 个宿主：

- 上下方向键移动，空格勾选或取消，回车确认。
- 首次安装全部不勾选、没有「默认」标记，必须用空格勾选至少一个宿主再回车；重新初始化时已安装宿主会预选并保留，空格不会取消它（要移除宿主，先在项目目录运行 `trail uninstall` 卸载，再重新 `trail init`；卸载保留 `.trail/` 下的任务记录与配置）。
- 一个都不选时按回车会提示，留在选择框里等你改。
- `Ctrl+C`（或 Esc）取消；取消和输入结束（EOF）都不写任何文件，取消的退出码是 130。

### 用参数指定宿主

脚本、CI 或已经想好宿主时，跳过选择框直接写参数：

```bash
trail init --dsh
trail init --codex
trail init --dsh --codex
```

宿主只能通过 12 个规范开关选择，可任意组合：`--dsh`、`--zcode`、`--claude-code`、`--codex`、`--opencode`、`--trae`、`--codebuddy`、`--qoder`、`--minimax`、`--pi`、`--omp`、`--kimi`。没有默认宿主：首次安装只装所选宿主的专属文件；之后再用 `--<宿主>` 追加，只添加新宿主，不删除已有 skill、规则或 hook。不接受 `--host <id>`、宿主别名开关（如 `--claude`、`--mcode`）、位置参数或 `trail --init`。非交互环境（管道、CI、Agent 调用）或 `--dry-run` 没有给宿主开关时不会等待选择框，而是报错并以退出码 2 结束（提示至少选择一个宿主并给出示例），不写任何文件。`--dry-run`、`--check`、`--help` 也不会进入选择框；`--check` 只读检查，不能与 `--uninstall` 同时用（互斥，退出 2、不写文件）；`--uninstall` / `--update` 不属于 `trail init`（卸载用 `trail uninstall`，刷新受管文件用 `trail update`；与 init 同用退出 2 且不写任何文件）。`--keep-trellis` 只控制不迁移旧 Trellis，仍会弹出选择框（除非给了宿主开关）。`--zcode`（含 `--dsh --zcode`）仍自动合并目标已有的非 Trail ZCode hooks，只给 `--dsh` 而不给 `--zcode` 时跳过 ZCode hooks。

`--no-hooks` 跳过全部自动 hook 安装，`--no-zcode-hooks` 只跳过 ZCode。`--target <目录>` 可以在别处指定仓库根，也可以指向仓库的子目录或 linked worktree（安装会落到所在工作树根）。安装成功后，`trail init` 会把目标仓库的主工作树根自动登记到面板索引 `~/.trail/panel-repos.json`（与 `trail panel --add-repo` 同格式；已登记不重复写；索引损坏不覆盖，只警告并给修复命令；登记失败不改安装退出码）。所以装完就能直接 `trail panel --all-repos --port 0` 或让 DSH 的 Trail 面板看到这个项目。`--dry-run`、`--check`、参数错误、Trellis 迁移中止、受管冲突退出 1、`trail uninstall`、`trail update` 都不写索引。首次安装完成后提交一次（安装器只在首次安装或存在未提交安装改动时提示这条命令；非首次且已提交的 `trail update`/重跑不再提示）：

```bash
git add -A && git commit -m "chore: install trail"
trail doctor
```

以后想撤掉 Trail 在项目和宿主里的接入，在项目目录（或子目录）运行 `trail uninstall`。它移除受管文件、`AGENTS.md` 里的 Trail 块和各宿主的 Trail hooks/扩展/插件注册，保留 `.trail/` 里的任务记录、journal、`voice.md` 和 `config.json`。加 `--dry-run` 可以先看会移除哪些文件；加 `--force` 会连被改过的受管文件一起删除（默认保留并提示）。项目不在当前目录时可用 `trail uninstall --target <目录>`。

## 三、在宿主里信任或启用 hooks / 扩展

12 个宿主得到的入口不同。安装器不改宿主的用户级配置（`~/.claude`、`~/.codex`、`~/.kimi-code` 等），也不会替你点下信任开关；除了项目里的文件，唯一会写的是 Trail 自己的面板索引 `~/.trail/panel-repos.json`（只在 `trail init` 成功时登记目标仓库的主工作树根，见上文与[任务面板](./panel)）。

| 宿主（规范开关 / id） | 安装后得到 | 需要你在宿主里完成 |
|---|---|---|
| DSH（`--dsh`） | 共享 `.agents/skills` 与根 `AGENTS.md`；无项目级 hook | 无。新开会话即可；自动续接由 Agent 按 `AGENTS.md` 按需取 |
| Kimi Code（`--kimi`） | 共享 `.agents/skills` 与根 `AGENTS.md`；无项目级 hook | 无。想要自动 hook 时在 Kimi 用户级配置自行设置，安装器不写宿主的用户级配置 |
| ZCode（`--zcode`） | 共享 skill、`.zcode/commands/trail-*.md`、三个子 Agent 角色定义（`.zcode/agents/trail-*.md`）、`.zcode/config.json` 的 SessionStart 与 UserPromptSubmit hooks | 打开设置 → 钩子，信任本工作区 hooks；配置变化后需要重新信任 |
| Claude Code（`--claude-code`） | `.claude/skills/trail-*`、`.claude/rules/trail.md`、共享 skill、`.claude/settings.json` 的 SessionStart 与 UserPromptSubmit hooks | 在 Claude Code 里用 `/hooks` 或设置审阅并信任本工作区 hooks；未信任前不会自动执行 |
| Codex（`--codex`） | 共享 skill、根 `AGENTS.md`、`.codex/hooks.json` 的 SessionStart 与 UserPromptSubmit hooks | 在 Codex 中启用 hooks 功能，再信任本工作区 hooks；未启用时按 `AGENTS.md` 与 skill 手动续接 |
| Trae（`--trae`） | `.trae/skills/trail-*`、共享 skill、`.trae/hooks.json`（`version: 1`） | 在 Trae 中启用并信任本工作区 hooks；不同 Trae 版本可能只在新会话触发或需要版本支持 |
| CodeBuddy（`--codebuddy`） | `.codebuddy/skills/trail-*`、共享 skill、`.codebuddy/settings.json` | 在 CodeBuddy 中审阅并信任本工作区 hooks |
| Qoder（`--qoder`） | `.qoder/skills/trail-*`、共享 skill、`.qoder/settings.json` | 在 Qoder 中审阅并信任本工作区 hooks |
| MiniMax Code（`--minimax`） | `.minimax/skills/trail-*`、共享 skill、`.minimax/hooks.json`（仅 SessionStart，handler 名 `trail-session-start`） | 在项目的 hook 设置中审阅并启用 `trail-session-start`；从项目根启动 `mcode` |
| Pi（`--pi`） | 共享 skill、根 `AGENTS.md`、扩展 `.pi/extensions/trail/index.ts`，并在 `.pi/settings.json` 注册 | 按 Pi 的扩展加载或信任提示确认该扩展 |
| Oh My Pi（`--omp`） | `.omp/skills/trail-*`、共享 skill、扩展 `.omp/extensions/trail/index.ts`（自动发现） | 按 OMP 的扩展发现与确认提示确认扩展 |
| OpenCode（`--opencode`） | `.opencode/skills/trail-*`、共享 skill、V2 插件 `.opencode/plugins/trail/index.js`（并确保 `.opencode/package.json` 的 `"type"` 为 `module`） | OpenCode 自动加载 V2 插件；它只支持 V2 协议，不支持 V1 旧插件 |

几点边界：

- **自动注入只是只读上下文。** SessionStart 注入续接卡（只在有 Trail 历史时，≤2000 字），每次输入注入面包屑；扩展与插件按会话首次、后续切分。它们不写任务、证据、归属或 journal，不批准、不提交。
- **未实测的宿主范围要如实看。** 除 DSH 与 ZCode 外，其余 10 个宿主没有在真实宿主进程内执行验收：仓库验证了配置安装与合并、卸载还原、用合成 payload 运行共享 hook 入口，以及扩展/插件生成代码的静态结构与 mock 调用检查。真实宿主是否加载、事件名与信任开关是否在该版本生效，需要你在对应宿主里实际确认，见[已知限制与边界](./limitations)。
- **没有项目级 hook 也能用。** DSH 与 Kimi Code 只装共享 skill 与根 `AGENTS.md` 路由；核心流程不依赖 hooks，没有自动注入时由 Agent 按需取续接卡或运行只读判定。

## 四、配置检查命令

初始化会生成 `.trail/config.json`，里面的 `checks` 初始是空数组，不会从 `package.json` 自动识别：

```json
{
  "checks": []
}
```

按项目实际情况填写检查命令，例如：

```json
{
  "checks": [
    { "name": "test", "cmd": "npm test" },
    { "name": "lint", "cmd": "npm run lint" }
  ]
}
```

也可以直接让 Agent 按项目情况填写。`checks` 为空时，`trail new` 会再警告一次（不阻止创建），验证时也不会跑项目检查。配置完成后，验证证据会带上每次运行的命令结果。

## 五、在 harness 里开始使用

打开初始化好的项目，在 harness 输入框里说：

- **普通问答、实现或小修**：直接说问题或要改什么。Agent 读相关代码与文档后直接做、跑验证，不建任务，也不用你挑 skill。
- **要计划、任务或交接**：说「先给我一份计划，我确认后再改」。Agent 查代码和文档，问清影响范围和验收，写一页 brief，停下等你明确批准；批准前不改代码。
- **接着上次做或看进度**：有活跃任务时说「继续」，Agent 推进到下一个需要你的门；说「上次做到哪」只读续接卡，不会自动开工。

宿主支持 `/trail-*` 时也可以手动调用 skill；没有快捷入口时直接说自然语言即可。更完整的入口、流程图与完整对话见[上手指南](./)和[在 harness 里使用](./usage)。

想在浏览器里只读查看任务状态与门禁，在终端运行 `trail panel --port 0`，打开它打印的 `127.0.0.1` 地址；用法和边界见[任务面板 Panel](./panel)。

## 初始化之后项目里有什么

- `.trail/`：任务记录、决策与坑、证据与日志、journal、配置；需要并行时才用到的 worktree 也在其中。
- `.agents/skills/trail-*`：10 个共享 skill，所有宿主共用。不需要逐个记住；上手指南只列你需要主动触发的五个入口。
- 宿主适配：按初始化时选择的宿主写入对应文件（技能目录、规则、hooks、扩展或插件）。自动注入的续接卡与面包屑见[在 harness 里使用](./usage)。
- `.trail/config.json`：`checks` 决定验证要跑哪些命令，初始为空，需要按项目配置一次。

## 本页依据

- `README.md`：「安装与首次使用」「支持的宿主与自动 hook」「命令速查」
- `install.mjs --help`、`bin/trail.mjs --help`、`.trail/lib/hosts.mjs`、`.trail/lib/hooks.mjs`
