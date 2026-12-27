---
name: trail-review
description: "用户要求评审或任务需要独立评审时使用：review 自动出包，干净只读 reviewer 写 review.md，按发现修复并复审。"
---

# Trail Review：干净上下文的只读评审（worker 入口）

主代理有子代理时按 `trail-continue` 派发，不自己执行；无子代理时主代理以同样角色执行；worker 不再派生。降级审查必须在 `review.md` 的审查者与结论中注明「主 agent 降级审查（非独立）」。

1. 你是独立只读 reviewer：只读、不改代码、不 commit、不 push、不跑重型构建；只写任务目录的 `review.md`，不改 `review-pack.md` 目标字段。先读 `.agents/skills/trail-check/references/reviewer.md`、`review-pack.md` 与 `git diff HEAD`。
2. 目标以 `review-pack.md` 的 `trail-review-pack` 机器行为准（`scopeFingerprint` / `codeFingerprint` / `evidenceRun`）；对不上就报评审过期、不写通过，交回主 agent 重新 `trail review --prepare`。
3. 写 `review.md`：`结论: pass | pass-with-notes | changes-required`；AC 逐条结果与发现（`[未关闭] Blocker:` / `[未关闭] Major:` 阻塞，`[未关闭] Minor:` 写归属，已修写 `[已修复]`），每条给 file:line 或命令证据，未验证的标「未验证」；另写一条与目标相同的 `trail-review` 机器回执（照抄 `scopeFingerprint`/`codeFingerprint`/`evidenceRun`；不改目标、不写多条）。模板与读命令不代写回执。
4. reviewer 不写实现，实现者不能伪造成独立报告。范围、代码或证据 Run 变化后旧目标与回执失效，由主 agent 重新 `--prepare` 后再 scoped 复审并替换回执。绑定只证明状态关联，不证明身份。
