---
name: trail-think
description: "用户要计划/建 Trail 任务，或跨多轮/高风险/需审批：写 brief，批准后做"
---

# Trail Think

普通直接做（见 AGENTS）和 Quick 不问（小修 `close --quick`）；纯规则讨论不建任务；用户确认/更正长期规则时按 AGENTS 立即写入文档/INDEX。

1. 读 voice/INDEX/AGENTS；有活跃任务先继续；需要上次上下文且本轮无续接卡时运行 `node .trail/trail.mjs resume`（只读）。
2. Standard 默认；Deep：不可逆/跨层/数据权限/对外契约/改架构。
3. `trail new <slug> --title "<标题>" --tier <standard|deep>`；脏树先 commit/stash 或 `--allow-dirty`；`--worktree` 是显式高级选项：从 HEAD 建独立工作树，之后在该目录工作，不自动合并或清理。工作区已有活跃任务或要并行时用 `--worktree`（Trail 自己调 Git 建目录/分支，不依赖宿主工具；合并后主工作树 `cleanup`）。`config.checks` 为空时 `new` 会警告：先配置检查命令或临时 `trail verify --cmd "..."`。
4. 查代码/文档/recall，列决策清单；仓库事实自己查（难查派只读子代理查、worker 不派生，不等它先问其余）；只问影响范围/验收/风险的用户决定，不制造问题。前沿＝前提已定的独立问题：一轮问完，每题编号、推荐答案、代价，让「是」＝接受推荐；依赖未决的下一轮；答后重算，前沿为空且无默默假设才写 brief。Standard 只对影响范围/AC/风险/UX 用户决定跑 1–2 轮前沿；Deep 做完整决策树＋「所有 AC 通过，用户仍可能拒绝吗」压力测试。「你定/直接做」：保留授权，摘要/brief 显式列替你定的关键假设；不可逆、数据/权限、对外契约仍确认。改范围重批。
5. 写 `brief.md`：固定段、删占位、AC 可验证、不写实现；按 voice 自检；「验证接缝」写明观察层与理由，随 brief 请批；Deep 加 design/plan。
6. `checkpoint` 到 think 待批；一页摘要必含：关键决定（用户定的/推荐被接受的）、关键假设、范围、AC、风险；停等用户下轮批准，不自动批准。
7. 批准后 `trail approve <id> --note "<用户原话>"`（`--note` 必填非空，记 `approved_scope`）；之后运行 `trail next` 或按 `trail-continue` 推进；批准前不改代码。
