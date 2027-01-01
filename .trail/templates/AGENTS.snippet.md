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
