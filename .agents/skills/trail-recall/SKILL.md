---
name: trail-recall
description: "用户问过去某事原因、做法或坑，或查历史决策/任务/旧 journal 时使用：trail recall 搜原文，给出路径:行号；找不到说找不到。"
---

# Trail Recall

1. 关键词拆成 1–3 组短词：项目/文件/任务名、ADR 编号、命令。
2. 运行 `node .trail/trail.mjs recall "<关键词>"`；`--scope trail|docs` 分范围，`--limit N` 限条数。
3. 打开原文 `路径:行号` 附近再下结论。文件**顶部 frontmatter** 的 `status: superseded`、`superseded_by: <仓库根相对路径>` 会标替代链（最多 5 跳）；`已取代关系异常` 核对路径/frontmatter；达到 limit 上限时可能还有更多。
4. 回答：结论 + 依据（路径:行号）+ 为什么/放弃什么/坑；区分记录与推断，未写要说没写。
5. 找不到：说查了 `.trail/` 与 `knowledgePaths`，建议更短词或旧位置；不要编历史。
边界：只读；旧记录不等于现行规则。
