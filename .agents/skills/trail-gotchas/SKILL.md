---
name: trail-gotchas
description: "用户手动总结当前对话已解决且有依据的坑时用：写入 journal gotcha 条目；无需活跃任务或 check。"
---

# Trail Gotchas

**手动调用**：用户明确要求时回顾当前对话。无需活跃 Trail 任务、brief 或 check；不自动触发/不监听对话/不新增 CLI 命令。不替代 `pitfalls.md`/`trail-debug`/`trail-finish` 或 Quick，不改 `trail verify`/`trail close` 硬门。

1. **筛选**：
   - 已解决：根因已定位，修复/绕过已验证；未解决或猜测的不写。
   - 有依据：证据取自当前对话的命令、测试、日志、文件:行号或用户确认；推断必须标「未验证」，不能写成已确认根因。
   - 先查重：`node .trail/trail.mjs recall "<关键词>"` 搜标题与根因；已有同一条不重复贴。
   - 无合格内容：说「没有可沉淀的坑」，不写 journal，不凑条目。
2. **只追加**到 `.trail/journal/YYYY-MM.md`（按条目日期取月；缺就创建，新文件带 `# Trail Journal · YYYY-MM` 标题）。不改不删旧条目；与前文空一行，结尾留换行。每条六项：标题、现象/触发、根因、解决、下次避免、证据：
```markdown
## YYYY-MM-DD · gotcha · <标题>

- 现象/触发：<触发>
- 根因：<原因；推断标「未验证：…」>
- 解决：<改了什么、怎么验证>
- 下次避免：<下次怎么做>
- 证据：<命令/测试/日志/文件:行号；未验证标明>
```
3. **脱敏**：不抄对话原文或整段日志；不写密钥/token/cookie/密码/隐私。证据只留最短脱敏摘录，不能脱敏就不写。
4. **边界**：只写新增 journal；不改任务状态，不手改 `NOW.md`，不运行 `trail close`，不 `git commit`、不自动提交，不自动晋升到 README/AGENTS/规范。报告写入路径、每条标题与未验证点；提交/晋升由用户决定。
