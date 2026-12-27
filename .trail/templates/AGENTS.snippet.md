<!-- TRAIL:START -->
## Trail 工作流（个人）

- 共享技能 10 个：think / build / check / finish / continue / resume / recall / review / debug / gotchas。需要上次任务上下文且本轮无续接卡（DSH 无文本钩子或卡片被截断）才运行 `node .trail/trail.mjs resume`（只读）；`trail-resume` 只复述，不自动推进。
- **续接**：显式 `/trail-continue`；有活跃任务且用户说「继续 / 接着做 / 推进下一步」时加载。当轮面包屑有机器建议且此后没有新的写盘/阶段操作就直接用；否则运行只读 `trail next`（不用 `state.next` 路由，它只是人读备注），按判定派发或加载阶段技能，每次阶段交接后重新判定，到下一个需要人的门。停点：无活跃任务、未批准、阻塞或缺信息、需改批准范围/契约/数据/权限、收尾提交前、同一判定无新产出地重复。不自动批准、新建任务或提交；收尾提交须用户当轮明确同意，「继续」不算。
- **默认直接做**：普通请求（问答、实现和小修）读代码/文档后直接改、跑验证；不加载整套流程、不建任务、不写多余报告，也不再调用其他 trail 命令或翻 Trail 源码。只有要计划/任务/交接或跨多轮、高风险、需审批时，才走 `trail-think` 写 brief → 批准 → 按 `trail-continue` 推进（含 trail-build/trail-check/trail-review/trail-finish）；批准前不改代码。
- **子代理**：有子代理能力时主 agent 按 `trail-continue` 派发独立子代理做 build/check/review，只读 think/continue/finish，不改写 worker 报告；worker 不再派生。无该能力时主 agent 按同一技能执行，阶段边界不变，降级审查须在 `review.md` 注明「主 agent 降级审查（非独立）」。
- **并行与归属**：一个工作区一次只允许一个活跃任务；已有活跃任务或要并行时用 `trail new <slug> --title "<标题>" --worktree`（目录/分支由 Trail 自己调 Git 创建，不依赖宿主工具的 worktree 能力；收尾合并后主工作树 `trail cleanup` 清理）。会话归属按 `TRAIL_SESSION_ID` > `DSH_SESSION_ID` > `ZCODE_SESSION_ID` > Claude 兼容变量识别；写命令被其他会话或归属未知拒绝时按提示 `trail claim <id> --takeover`，本会话任务在别的 worktree 时切到提示目录，不代其他会话推进。
- 用户“定了/确认/更正/以后/默认”等长期规则：即使说先别写代码或只分析差距，也**先落盘再答复**。写进负责的现有文档；没有才在 `docs/` 建短笔记并加入 `.trail/INDEX.md`。只记确认的规则；临时决定留任务。
- 查旧事 `trail-recall`，卡住 `trail-debug`；手动总结已解决的坑用 `trail-gotchas`（只追加 journal，无需活跃任务或 check）。未验证不称完成；硬门绑定当前范围与证据，读命令不签章；不绕过 `trail close` 硬门。
- 本机已 `npm link` 时可用全局 `trail <命令>`。
<!-- TRAIL:END -->
