# /trail-review

加载 `.agents/skills/trail-review/SKILL.md` 并按其执行：`trail review`（只读看要求/状态；首次需要且批准、证据、检查均有效时自动出包）→ 范围/代码/证据 Run 变化后由主 agent `trail review --prepare` 重出包并写新目标 → 派 review 子代理（无子代理能力时主 agent 降级并注明「主 agent 降级审查（非独立）」）写 `review.md` 结论与同目标 `trail-review` 回执 → 修复/复审 → `trail review` 确认绑定。
