---
name: trail-continue
description: "用户说继续、接着做、推进下一步，或用 /trail-continue 显式续接时用：主 agent 按当轮面包屑或只读 trail next 判定并派发/执行下一步。"
---

# Trail Continue：主 agent 按判定编排下一步

触发：显式 `/trail-continue`（ZCode 同名命令），或有活跃任务且用户说「继续 / 接着做 / 推进下一步」。无活跃任务按 `idle` 停下，不接管普通请求、不新建任务；要开任务走 `trail-think`。

## 入口

- 本轮面包屑有「建议：动作（是否需要人）：原因」且此后没有新的写盘/阶段操作 → 直接用，不重复运行 `next`。
- 没有当轮面包屑（DSH 无文件式 hook）、被截断，或刚完成写盘/交接 → 运行 `node .trail/trail.mjs next`（只读）取动作、原因、是否需要人；不凭聊天、`state.next` 或手写备注路由。
- 每次 worker 返回或阶段交接后重新运行 `next`；一次调用推进到下一个需要人的门。

## 派发与执行

有子代理能力时，主 agent 只读 `trail-think`/`trail-continue`/`trail-finish`；build/check/review 由 worker 读技能执行，主 agent 不加载、不实现、不改写报告，也不把自述当已验证；worker 不再派生。DSH 用 `subagent`（不用 `subagent_fork`）；ZCode 用 `trail-builder`/`trail-checker`/`trail-reviewer`。

| next 动作 | 派给谁 | 只传 | 收回 |
|---|---|---|---|
| `trail-build` | 独立 builder | 任务 id、角色 builder、技能路径 `.agents/skills/trail-build/SKILL.md`、阶段/返工类型（首次/check 失败/评审返工）、任务目录 `.trail/tasks/<id>/`（worktree 用其根下路径）；不传主会话推理 | 结论、改动路径、阻塞项、建议下一步 |
| `trail-check` | 独立 checker | 任务 id、角色 checker、技能路径 `.agents/skills/trail-check/SKILL.md`、阶段/返工类型（检查/复检）、任务目录 | 结论、报告路径、阻塞项、建议下一步 |
| `trail-review` | 独立 reviewer；主 agent 先 `trail review --prepare`（目标已最新则跳过） | 任务 id、角色 reviewer、技能路径 `.agents/skills/trail-review/SKILL.md`、阶段/返工类型（首次/scoped 复审）、任务目录与 `review-pack.md` | 结论、报告路径、阻塞项、建议下一步 |
| `trail-think` / `trail-finish` / `wait-approval` / `blocked` / `idle` | 主 agent 自己加载执行或停下处理 | — | — |

无子代理能力时，主 agent 加载并执行对应阶段技能，阶段边界不变：check 不改源码、只写 `check.md`；review 只读、只写 `review.md`，降级审查须在 `review.md` 注明「主 agent 降级审查（非独立）」，不得伪称独立。

失败由 `next` 判定：未通过就按 `next` 回 build，修复后重验、重检；评审过的由主 agent 重新 `trail review --prepare` 后 scoped 复审换回执。代码、配置、运行时或证据 Run 变化后旧证据、check 回执与评审目标失效，按 `next` 重验、重检或重出包。批准范围变化或旧任务缺 `approved_scope`：`next` 回 `wait-approval`，用户确认后 `trail approve --note "<原话>"` 重批，旧检查与评审不沿用。

## 漏 checkpoint 的恢复

builder 明确报告完成而 `next` 仍是 `trail-build`：主 agent 核对 `progress.md` 与磁盘成果（改动、测试/验证记录）齐全后，补 `node .trail/trail.mjs checkpoint --stage check --next "跑完整验证并写检查报告"` 再 `next`（进入 `trail-check`），不要把已完成的 build 原样重派。没成果或未报告完成，按原判重派 build；不得凭一句自述改阶段。

## 停点

停点总表：无活跃任务、未批准、阻塞或缺信息、需改批准范围/契约/数据/权限、收尾提交前、同一判定无新产出地重复。遇到就停并报告机器判定与还缺什么：

- `idle`：不接管普通请求，不新建任务。
- `wait-approval`：请用户批准后再 `trail approve`；「继续」不等于批准。范围变了或旧任务缺 `approved_scope` 也在此停：确认后 `trail approve --note` 重批，旧检查与评审不沿用。
- `blocked`：请人解除阻塞或补齐信息（批准后记录不一致也算）；主根指向 worktree 时切到该目录，不代它推进。
- 需改批准范围、契约、数据或权限：先停下说明影响请用户确认，不自行改边界。
- 收尾提交前：`trail-finish` 可整理记录；`trail close` 前须用户当轮明确说收尾或提交，`/trail-continue`、「继续」不等于授权提交。
- 同一判定无新产出地重复：停止循环，报告已尝试什么和仍缺什么。

不自动批准 brief、不自动新建任务、不自动提交。`--force` 只是用户明确同意的紧急留痕豁免，不是续接捷径。判定细节以 `trail next` 为准。
