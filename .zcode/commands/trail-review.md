# /trail-review

加载 `.agents/skills/trail-review/SKILL.md` 并按其执行：主会话先用只读 `trail review` 查看评审要求/状态（不出包），需要且批准、证据、检查均有效时运行 `trail review --prepare` 出包写新目标 → 把任务目录与 `review-pack.md` 派给干净上下文的 review 子代理，由它只读检查并写 `review.md` 结论与同目标 `trail-review` 回执（主会话不代写报告；无子代理或主会话自评时主 agent 降级审查，必须在审查者与结论注明「主 agent 降级审查（非独立）」）→ 修复/复审 → `trail review --prepare` 重新出包后 scoped 复审。绑定只证明状态关联，不证明身份或已独立。
