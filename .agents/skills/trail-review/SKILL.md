---
name: trail-review
description: "用户要求评审或任务需要独立评审时用：按 review-pack.md 写两轴 review.md 并复审。"
---

# Trail Review：干净上下文的只读评审（worker 入口）

主代理有子代理时按 `trail-continue` 派发，不自己执行；无子代理时主代理以同样角色执行；worker 不再派生。主会话 `trail review --prepare` 出包后交干净 reviewer，不代写报告；无子代理或自评时，必须在 `review.md` 审查者与结论注明「主 agent 降级审查（非独立）」，不得伪称独立。

1. 只读、不改代码、不 commit/push、不跑重型构建；只写任务目录 `review.md`，不改 `review-pack.md` 目标字段；不运行 `trail verify`/`checkpoint`/`approve`/`close`/`claim --takeover`，不设会话变量。读 reviewer.md 与 `review-pack.md`。
2. 看 `review-pack.md` 的 `trail-review-pack`（`scopeFingerprint`/`codeFingerprint`/`evidenceRun`）；不符即报评审过期，交回主 agent 重新 `--prepare`。
3. 按 reviewer.md 两轴写 `review.md`：`结论: pass | pass-with-notes | changes-required`；两轴独立下结论、发现、规范来源，不互改写；总体 `结论` 取两轴最严：两轴均 `pass` 才 `pass`；有 `changes-required` 则总体 `changes-required`；有未关闭 Blocker/Major 时不得为 `pass`/`pass-with-notes`；可注明由哪轴决定；AC 逐条+发现（`[未关闭] Blocker:`/`[未关闭] Major:` 阻塞，`[未关闭] Minor:` 写归属，已修写 `[已修复]`），每条给 file:line/命令，未验证标「未验证」；写一条同目标 `trail-review` 机器回执（照抄 `scopeFingerprint`/`codeFingerprint`/`evidenceRun`）。
4. 范围、代码或证据 Run 变化后旧目标与回执失效，主 agent 重出包后 scoped 复审并替换回执。绑定只证明状态关联，不证明身份或已独立；门禁只校验格式、结论、未关闭项与状态绑定，不校验作者。
