---
title: 安装与首次使用
description: 第一次把 Trail 装进项目，然后打开 harness 用自然语言开始：普通请求直接做，需要流程时由代理写 brief 并等你批准。
---

# 安装与首次使用

Trail 需要 **Node.js ≥ 18.17** 和 **Git**。第一次把 Trail 装进项目只需做一次；装好后，日常使用都在 harness 输入框里完成。

## 第一次：把 Trail 装进项目

安装全局包：

```bash
npm install -g @trail-workflow/trail
```

然后在目标 Git 仓库里完成一次 Trail 初始化。初始化会写入 `.trail/` 运行时与模板、共享技能 `.agents/skills/trail-*`，并按所选宿主写入技能目录、规则、项目级 hooks、扩展或插件。宿主选择、参数与信任步骤以仓库 [README 的「安装与首次使用」](https://github.com/xiaohuiduan/trail#安装与首次使用) 为准；正在使用 harness 时，也可以让代理按 README 完成这一步。

> 初始化是一次性设置。完成之后，不需要在每次使用时输入底层命令；本页其余内容都是装好之后在 harness 里的用法。

## 装好之后：第一次在 harness 里开口

打开初始化好的项目，在 harness 输入框里直接说：

- **普通问答、实现或小修**：直接说问题或要改什么。代理读相关代码与文档后直接做、跑相关验证；不建任务，也不用你挑技能。
- **要计划、任务或交接**：说「先给我一份计划，我确认后再改」。代理先查代码和文档，只问影响范围和验收的问题，写一页 brief 并停下等你明确批准；批准前不改代码。
- **想接着上次做或看上次做到哪**：有活跃任务时说「继续」，代理会推进到下一个需要你的门；说「上次做到哪」只看只读续接卡，不会自动开工。

更完整的入口、流程图和一段完整对话见[上手指南](./)。

## 初始化之后项目里有什么

- `.trail/`：任务记录、决策与坑、证据与日志、journal、配置；需要并行时才用到的 worktree 也在其中。
- `.agents/skills/trail-*`：10 个共享技能，所有宿主共用。你不需要逐个记住；上手指南只列你需要主动触发的五个入口。
- 宿主适配：按初始化时选择的宿主写入对应文件（技能目录、规则、hooks、扩展或插件）。自动注入的续接卡与面包屑见[在 harness 里使用](./usage)。
- `.trail/config.json`：`checks` 决定验证要跑哪些命令，初始为空。初始化不会从 `package.json` 自动识别；需要按项目配置一次，可以交给代理按项目情况填写。

## 宿主怎么选

当前共 12 个宿主。初始化时选择一个或多个宿主（可重复或逗号分隔，支持别名；首次不指定时默认 DSH + ZCode）；后续追加只添加新文件，不删除已有技能、规则或 hook。各宿主得到的入口不同：

| 类型 | 宿主 | 你会得到的入口 | 需要你在宿主里做什么 |
|---|---|---|---|
| 基础支持 | DSH、Kimi Code | 共享 `.agents/skills` + 根 `AGENTS.md`；无项目级 hook | 无；Kimi 想要自动 hook 时需在用户级配置自行设置，安装器不改用户主目录 |
| 命令入口与子代理 | ZCode | 共享技能 + `.zcode/commands/trail-*.md` + 三个子代理定义 + 项目级 hooks | 在设置 → 钩子信任本工作区 hooks |
| 技能目录与 hooks | Claude Code | `.claude/skills/trail-*`、`.claude/rules/trail.md`、共享技能与会话开始/每次输入的项目级 hooks | 审阅并信任 hooks；未信任时按 `AGENTS.md` 与技能手动续接 |
| 项目级 hooks | Codex | 共享技能 + 根 `AGENTS.md` + 会话开始/每次输入的项目级 hooks | 在 Codex 中启用 hooks 并信任本工作区 hooks；未启用时按 `AGENTS.md` 与技能手动续接 |
| 技能目录与 hooks | Trae、CodeBuddy、Qoder | 各自技能目录 + 共享技能 + 项目级 hooks（Trae 不同版本可能只在新会话触发） | 启用并信任本工作区 hooks |
| 仅会话开始 hook | MiniMax Code | 技能目录 + 共享技能 + 仅会话开始的 hook（不注入后续请求的面包屑） | 在项目的 hook 设置中审阅并启用 `trail-session-start`；从项目根启动 `mcode` |
| 扩展 / 插件 | Pi、OMP、OpenCode V2 | 共享技能（OMP、OpenCode 另写各自技能目录）+ 扩展或 V2 插件；首次续接卡、后续面包屑 | 按提示加载/确认扩展；OpenCode 只覆盖 V2 插件协议，不支持旧 V1 插件 |

完整的安装选择、配置合并、卸载与验证边界见仓库 README 的「支持的宿主与自动 hook」与 `.trail/lib/hosts.mjs`。

> **未验证边界：** 除 DSH 与 ZCode 外，其余 10 个宿主没有在真实宿主进程内执行验收；仓库验证了配置安装与合并、卸载还原、用合成 payload 运行共享 hook 入口，以及扩展/插件生成代码的静态结构与 mock 调用检查。真实宿主是否加载、事件名与信任开关是否在该版本生效，需要你在对应宿主里确认。

## 本页依据

- `README.md`：「安装与首次使用」「支持的宿主与自动 hook」「默认直接做，重流程按需」
- `.trail/lib/hosts.mjs`、`.trail/config.json`
