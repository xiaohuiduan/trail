---
name: trail-check
description: "有活跃 Trail 任务、实现完成时用：读主会话给的最新通过证据 Run 与日志，逐条写 check.md；未验证不报通过。"
---

# Trail Check：证据先于结论（worker 入口）

主代理有子代理时按 `trail-continue` 派发，不自己执行；无子代理时主代理以同样角色执行；worker 不再派生。check 只读源码与测试，不改源码/测试/配置、不修代码，只写 `check.md`；不运行 `trail verify`/`trail review`/`checkpoint`/`approve`/`close`，不 `claim --takeover`，不设父会话或他人 `TRAIL_SESSION_ID`；失败写进报告返回主 agent，由 build 修复后重检。

## 1. 收口验证

- `trail verify` 由主会话派发前执行：某项失败即停（`--all` 看全部失败）；每 Run 带代码/范围指纹。读 `evidence.md` 最新通过 Run（`evidenceRun`）与 `logs/`，核对覆盖全部配置检查、指纹一致；**不重复全量 verify**。
- 证据缺失/失败/过期或日志不符：先读对应日志，写进 check.md 交回主会话重验，不自己修、不沿用旧结论；主会话修复后完整 `trail verify` 一次；改代码会让 `trail close` 判过期。
- 写一条 `trail-check` 机器回执（HTML 注释内单个 JSON，`evidenceRun` 指向依据的最新通过 Run）；重验、改代码或范围后更新到最新通过 Run。
- 只读源码/测试，必要时只跑目标测试（`--quiet`）；**写 check 复用已打印的摘要/日志路径**；行号非必需。
- RED 由主会话在 build 修复前 `trail verify --red --cmd "<复现命令>"` 记录；checker 不重做 RED/GREEN，也不运行 verify。

## 2. 逐条 AC

- 读 brief/design/plan/decisions/pitfalls/check.md、`.trail/INDEX.md` 规范与当前 diff。
- 每条查用户路径、边界/错误/空态/回归、测试是否真覆盖；改公共函数/数据形状/CLI 过一遍旧调用方/相邻入口并写进 check.md。
- 每条只能 `pass`/`waived`/`fail`；waived 写理由，没证据 fail 或写未验证；也查范围、debug、TODO、弱化断言或改 oracle。

## 3. 写 check.md

- 用模板，删 HTML 注释占位与「待填写」，不预填 pass。`Verdict: pass` 只当：所有 AC pass/waived、最新证据 pass 且绑定当前范围/代码、回执指向最新 Run、无阻塞。
- 表格每行有具体证据（命令结果 / Run / 日志），不能只重复结果词；残余风险、未修项/后续不能空。
- 全过或未过都把结论、报告路径、阻塞项与建议下一步交回主 agent；check 不切阶段、不派单。

## 4. 评审门

- 评审由主会话 `trail review` 查询、`--prepare` 出包并派 reviewer；checker 不运行 review，不写 `review.md`/`review-pack.md`，只把路径交回主 agent。
- check 不自己派 reviewer、不写 `review.md`，也不代写回执；评审未通过或回执过期只报告，不改 `review.md`、不派单。
