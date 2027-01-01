# 检查报告：{{title}}

> 由 `trail-check` 子代理（无子代理能力时主 agent 按 trail-check 直接执行）在实现完成后填写；checker 只读源码与测试、只写本报告，不改源码；不运行 `trail verify`/`trail review`/`checkpoint`/`approve`/`close`，不改任务状态与证据；`verify` 由主会话在派发前执行并提供最新通过 Run 与日志。写完后删除本文件里所有 HTML 注释占位（包括本说明）。不要预填 pass。
> `trail close` 校验：无占位符、Verdict 为 pass、简报里的每个 AC 在下方表格都有结果且**证据格非空**（pass 写 Run/log/file:line/命令结果；waived 必须在同格写理由）。需要评审的任务还要有绑定当前目标的 `review.md`（`trail review --prepare` 出包）。
> 回执由 checker 写：报告里必须恰好一条 trail-check 机器回执（HTML 注释内的单个 JSON），`evidenceRun` 指向依据的最新通过证据 Run。代码、配置、运行时或批准范围变化后，或主会话重新跑了 `trail verify`，旧回执立即作废：由主会话重验，checker 更新本报告并把回执改到最新通过 Run。
> 硬门只证明本报告与当前批准范围、代码指纹及证据 Run 的状态关联，不证明结论一定正确，也不证明检查者是谁；模型仍可伪造报告，紧急情况继续走 `--force --reason` 留痕。

- 任务：`{{id}}`
- 检查时间：{{created}}
- 检查者：trail-checker 子代理（新上下文；无子代理能力时主 agent 按 trail-check 直接执行）

## 结论

- Verdict: fail
- 摘要：（待填写）

## AC 对照

| AC | 结果 | 证据 / 说明 |
|---|---|---|
| AC-1 | fail | （证据：Run N / log / file:line / 命令结果；waived 写理由） |

## 残余风险

<!-- trail:placeholder -->
（待填写；没有就写「无」）

## 未修项 / 后续

<!-- trail:placeholder -->
（待填写；没有就写「无」）

## 独立审查（需要评审的任务填；见 `trail review`）

- 审查者：主会话派出的干净上下文评审子代理（按宿主子代理能力派发，如 DSH subagent / ZCode trail-reviewer；主会话不代写）；无子代理能力或主会话自评时写「主 agent 降级审查（非独立）」
- 发现与处理：指到 `review.md`

## 机器回执（checker 填写，报告里只保留一条）

<!-- trail:placeholder -->
（待填写：删掉本行与占位，改写成 HTML 注释形式的 trail-check 机器回执，内容为单个 JSON 对象，例如 evidenceRun 指向你依据的最新通过证据 Run 编号；不要写多条，不要用自由文本或猜测的编号）
