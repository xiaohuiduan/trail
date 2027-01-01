---
name: trail-continue
description: "用户说继续、接着做、推进下一步，或用 /trail-continue 显式续接时用：主 agent 按当轮面包屑或只读 trail next 判定并派发/执行下一步。"
---

# Trail Continue：主 agent 按判定编排下一步

触发：显式 `/trail-continue`（或宿主入口），或有活跃任务且用户说「继续 / 接着做 / 推进下一步」。无活跃任务按 `idle` 停下，不接管普通请求、不新建任务；要开任务走 `trail-think`。

## 入口

- 本轮面包屑有「建议：动作（是否需要人）：原因」且此后没有新的写盘/阶段操作 → 直接用，不重复运行 `next`。
- 没有当轮面包屑（宿主无输出 hook）、被截断，或刚完成写盘/交接 → 运行 `node .trail/trail.mjs next`（只读）；不凭聊天/备注路由。
- 每次 worker 返回或阶段交接后重新运行 `next`；一次调用推进到下一个需要人的门。

## 派发与执行

有子代理能力时，主 agent 只读 `trail-think`/`trail-continue`/`trail-finish`；build/check/review 由 worker 读技能执行，主 agent 不加载、不实现、不改写报告、不把自述当已验证；worker 不再派生。按宿主：DSH 用 `subagent`（不用 `subagent_fork`）；ZCode 用 `trail-builder`/`trail-checker`/`trail-reviewer`。

**主会话是唯一写状态与证据的会话**：`checkpoint`/`verify`/`approve`/`review --prepare`/`close` 由主会话执行；worker 只改代码并写报告（`progress.md`/`check.md`/`review.md`），不改任务状态与证据、不写回执、不 `claim --takeover`、不设父会话或他人 `TRAIL_SESSION_ID`。**同一任务同一时刻只允许一个写阶段 worker**，前一 worker 交回并落盘后再派下一阶段。派发前主会话按需记 RED（修 bug 前 `trail verify --red`）或 fresh verify；批准只由与用户对话的持有会话记录；主会话不代写 reviewer 报告；真正换会话时由主会话 `claim --takeover`。

| next 动作 | 派给谁 | 只传 | 收回 |
|---|---|---|---|
| `trail-build` | 独立 builder | 任务 id、角色 builder、技能路径 `.agents/skills/trail-build/SKILL.md`、阶段/返工类型、任务目录 `.trail/tasks/<id>/`；不传主会话推理 | 结论、改动路径、阻塞项、建议下一步 |
| `trail-check` | 独立 checker | 任务 id、角色 checker、技能路径 `.agents/skills/trail-check/SKILL.md`、阶段/返工类型、任务目录、主会话给的最新通过 Run 与日志 | 结论、报告路径、阻塞项、建议下一步 |
| `trail-review` | 独立 reviewer；主 agent 先 `trail review --prepare` | 任务 id、角色 reviewer、技能路径 `.agents/skills/trail-review/SKILL.md`、阶段/返工类型、任务目录与 `review-pack.md` | 结论、报告路径、阻塞项、建议下一步 |
| `trail-think` / `trail-finish` / `wait-approval` / `blocked` / `idle` | 主 agent 自己加载执行或停下处理 | — | — |

无子代理能力时，主 agent 加载并执行对应阶段技能，阶段边界不变：check 不改源码、只写 `check.md`；review 只读、只写 `review.md`，降级审查须注明「主 agent 降级审查（非独立）」，不得伪称独立。

失败由 `next` 判定：未通过就按 `next` 回 build，修复后重验、重检；评审过的由主 agent 重新 `trail review --prepare` 后 scoped 复审换回执。变化后旧证据、check 回执与评审目标失效。批准范围变化或旧任务缺 `approved_scope`：`next` 回 `wait-approval`，确认后 `trail approve --note "<原话>"` 重批，旧检查与评审不沿用。

## 漏 checkpoint 的恢复

builder 明确报告完成而 `next` 仍是 `trail-build`：主 agent 核对 `progress.md` 与磁盘成果齐全后，补 `node .trail/trail.mjs checkpoint --stage check --next "跑完整验证并写检查报告"` 再 `next`，不要把已完成的 build 原样重派。没成果/未报告按原判重派；不得凭一句自述改阶段。

## 停点

无活跃任务、未批准、阻塞或缺信息、需改批准范围/契约/数据/权限、收尾提交前、同一判定无新产出地重复。遇到就停：

- `wait-approval`：请用户批准后再 `trail approve`；「继续」不等于批准；范围变了或缺 `approved_scope` 也在此停，确认后 `trail approve --note` 重批，旧检查与评审不沿用。
- `blocked`：请人解除阻塞或补齐信息；任务在别的 worktree 或由其他会话持有时，按提示切目录、`claim --takeover` 或 `--worktree`（Trail 自建，不依赖宿主工具），不代它推进。需改范围/契约/数据/权限时停下请用户确认。
- 收尾提交前：`trail-finish` 可整理记录；`trail close` 前须用户当轮明确说收尾或提交，`/trail-continue`、「继续」不等于授权提交。重复同一判定：停手报告已试与仍缺什么。

不自动批准 brief、不自动新建任务、不自动提交。`--force` 仅限用户明确同意的紧急留痕，非捷径；以 `trail next` 为准。
