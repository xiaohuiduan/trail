---
name: trail-recall
description: "用户问过去某事原因、做法或坑，或查历史决策/任务/旧 journal 时使用：trail recall 搜原文，给出路径:行号；找不到说找不到。"
---

# Trail Recall

1. 关键词拆 1–3 组短词（项目/文件/任务/ADR/命令）。
2. 运行 `node .trail/trail.mjs recall "<关键词>"`；`--scope trail|docs` 分范围，`--limit N` 限条数。
3. 读原文 `路径:行号` 附近再下结论；顶部 frontmatter 的 `status: superseded`、`superseded_by` 标替代链（最多 5 跳），异常看「已取代关系异常」，达 limit 可能还有更多。
4. 回答：结论 + 依据 + 为什么/放弃/坑；区分记录与推断，没写就说没写。
5. 找不到：说查了 `.trail/` 与 `knowledgePaths`，建议更短词或旧位置；不编历史。
边界：只读；旧记录不等于现行规则。
