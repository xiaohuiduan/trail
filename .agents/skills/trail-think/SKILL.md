---
name: trail-think
description: "用户要计划/建 Trail 任务，或任务跨多轮、高风险、需审批交接时用：写 brief（AC、Review Focus），批准后才实现。"
---

# Trail Think：先批准，再动手

普通直接做（见 AGENTS）。Quick 小修 `close --quick`；纯规则讨论不建任务；用户确认/更正长期规则时按 AGENTS 立即写入文档/INDEX。

1. 读 `.trail/voice.md`、`.trail/INDEX.md`、根 `AGENTS.md`；需要上次上下文且本轮无续接卡时运行 `node .trail/trail.mjs resume`（只读）。有活跃任务先继续，别另开。
2. 定档并说明理由：Standard 默认；Deep 用于不可逆、跨层、数据/权限、对外契约或推翻架构。
3. `node .trail/trail.mjs new <slug> --title "<标题>" --tier <standard|deep>`。脏树先请用户 commit/stash 或显式 `--allow-dirty`；`--worktree` 是显式高级选项：从 HEAD 建独立工作树，之后在该目录工作，不自动合并或清理。工作区已有活跃任务或要并行时用 `--worktree`（Trail 自己调 Git 建目录/分支，不依赖宿主工具；合并后主工作树 `cleanup`）。`config.checks` 为空时 `new` 会警告：先配置检查命令或临时 `trail verify --cmd "..."`。
4. 先查代码、文档、`trail recall`；只问影响范围/验收/风险且仓库答不了的。用户说「你定/直接做」：brief 记推荐与原话；不可逆、数据/权限或对外契约仍确认。改范围/验收后更新 brief 并重请批准；批准写 `approved_scope`，改范围文档后 `next` 要重批，旧检查与评审作废。
5. 写 `.trail/tasks/<id>/brief.md`，删占位，固定段：为什么做 / 做什么 / 不做什么 / 验收 AC / Review Focus / 约束与风险 / 开放问题。AC 可观察、可验证；Review Focus 列 3–5 条易漏边界；不写实现步骤或代码。Deep 另写 `design.md`、`plan.md`。
6. 按 voice 自检；`checkpoint --stage think --next "等用户批准 brief"`；给用户一页摘要并停下。
7. 批准后运行 `node .trail/trail.mjs approve <id> --note "<用户原话>"`（`--note` 必填非空；写入当前范围摘要；原样重复批准被拒）。之后运行 `trail next` 或按 `trail-continue` 推进。批准前不改代码。
