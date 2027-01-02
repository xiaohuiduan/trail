# 评审：{{title}}

> 由主会话运行 `trail review --prepare` 生成骨架（普通 `trail review` 只读、不出包）；由主会话派出的干净上下文 review 子代理依据 `review-pack.md` 与 `.agents/skills/trail-check/references/reviewer.md` 填写（只读、不改代码、不 commit、不 push，只写本文件）；主会话不代写 reviewer 报告。无子代理能力或主会话自评时按 trail-review 降级审查，必须在审查者与结论中注明「主 agent 降级审查（非独立）」。主 agent 据此修复后做一次 scoped 复审。
> 评审回执由 reviewer 写：`review.md` 里必须恰好一条 trail-review 机器回执（HTML 注释内的单个 JSON），其中 scopeFingerprint、codeFingerprint、evidenceRun 原样采用 `review-pack.md`「审阅目标」一节的目标值。模板不代写回执；只查看状态的 `trail review`、`trail next`、`trail resume` 也不补写。范围、代码或证据 Run 变化后旧回执作废：主 agent 重新 `trail review --prepare`，reviewer 做 scoped 复审并替换旧回执。
> 绑定只证明报告对应当前任务状态，不证明审查者身份、不证明评审已独立，也不证明结论真实正确；`trail review` / `next` / `close` 只校验格式、结论、未关闭项与状态绑定，不校验作者身份；硬门是流程约束，不能阻止伪造或用户同意后的 `--force --reason` 留痕越门。

- 任务：`{{id}}`
- 审查者：评审子代理（新上下文、未改实现） / 主 agent 降级审查（非独立）
- 审查时间：
- 结论: pending（总体取两轴最严：两轴均 `pass` 才 `pass`；有 `changes-required` 则总体 `changes-required`；有未关闭 Blocker/Major 时总体不得为 `pass`/`pass-with-notes`；可注明由哪轴决定）
- 规范来源：`AGENTS.md`、`.trail/INDEX.md` 及指向的规范、README 与 docs、相关既有测试约定；没有成文规范时写「无成文规范，按现有代码约定检查」
- 评审对象：以 `review-pack.md` 的「审阅目标」为准（范围摘要 + 代码指纹 + 证据 Run），正文对照 `git diff HEAD` / 未跟踪文件 + `brief.md` / `check.md` / `evidence.md` / `decisions.md` / `pitfalls.md` / `progress.md`

## Spec（需求符合度）

- Spec 结论：pending（`pass` / `pass-with-notes` / `changes-required`；两轴各自独立，不互相改写）
- AC 对照：
  - AC-1：pass / waived / fail — 依据（file:line 或命令结果）

## Standards（项目规范与质量）

- Standards 结论：pending（`pass` / `pass-with-notes` / `changes-required`；两轴各自独立，不互相改写）
- 对照上面「规范来源」逐项检查；无成文规范时写清「无成文规范，按现有代码约定检查」，不要自造标准。

## 发现

> 分轴写：`### Spec 发现` 与 `### Standards 发现`。每条发现只归一个轴；需求没做到归 Spec，规范或质量归 Standards，跨轴时在另一轴写「见 Spec/Standards」不重复计罪。每条带严重度与 file:line。未修且阻塞的写 `[未关闭] Blocker:` 或 `[未关闭] Major:`；已修复写 `[已修复] ...`；不阻塞的写 `[未关闭] Minor:` 并说明归属（修 / Deferred / 交用户）。

### Spec 发现

- 无。

### Standards 发现

- 无。

## 未验证 / 残余风险

- 无。

## 评审回执（reviewer 填写，报告里只保留一条）

> 删掉本说明，在报告末尾写一条 trail-review 机器回执（HTML 注释内的单个 JSON 对象），照抄 `review-pack.md`「审阅目标」一节的 scopeFingerprint、codeFingerprint、evidenceRun；不要改写目标字段，不要写多条，不要沿用旧目标的回执。
