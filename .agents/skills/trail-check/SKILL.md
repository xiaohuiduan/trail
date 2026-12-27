---
name: trail-check
description: "有活跃 Trail 任务、实现完成时用：trail verify 取新鲜证据，逐条写 check.md；需要时独立评审；未验证不报通过。"
---

# Trail Check：证据先于结论（worker 入口）

主代理有子代理时按 `trail-continue` 派发，不自己执行；无子代理时主代理以同样角色执行；worker 不再派生。check 只读源码与测试，不改源码/测试/配置、不修代码，只写 `check.md`（`trail verify` 另写 `evidence.md`、`logs/`）。失败写进报告返回主 agent，由 build 修复后重检；评审门见第 4 节。

## 1. 收口验证

- 收口跑 `node .trail/trail.mjs verify`：某项失败即停（`--all` 看全部失败）。**写 check 复用已打印的摘要/日志路径；行号非必需，别为此再读证据或 grep。**
- 失败先读对应日志，写进 check.md 返回主 agent，不自己修；build 修完后再完整 `trail verify` 一次。
- `trail verify` 每次生成带代码指纹与范围摘要的新 Run；checker 在 `check.md` 写一条 `trail-check` 机器回执（HTML 注释内单个 JSON，`evidenceRun` 指向依据的最新通过 Run）。重验、改代码或范围后回执过期，须重验并更新到最新通过 Run。
- 局部只跑目标：目标测试用 `vitest run <file> --reporter=dot`，ESLint 只查改动文件或 `--quiet`。
- 修 bug 的 RED 由 build 修前 `trail verify --red --cmd "<复现命令>"` 留，修后正常 verify 留 GREEN；验证后别改代码，否则 `trail close` 判过期。

## 2. 逐条 AC

- 读 brief、design/plan、decisions、pitfalls、check.md、`.trail/INDEX.md` 相关规范与当前 diff。
- 每条查：用户可见/可调用路径、边界/错误/空态/回归、测试是否真覆盖行为；改了公共函数、数据形状或 CLI 就过一遍受影响的旧调用方/相邻入口，查了写进 check.md。
- 每条只能 `pass` / `waived` / `fail`；waived 写理由，没证据 fail 或写未验证。也查范围、debug 输出、TODO、弱化/删除断言或改 oracle。

## 3. 写 check.md

- 用模板，删除 HTML 注释占位与「待填写」，不预填 pass。`Verdict: pass` 只当：所有 AC pass/waived、最新证据 pass 且绑定当前范围/代码、回执指向最新 Run、无阻塞。
- 表格每行有具体证据（命令结果 / Run / 日志），不能只重复结果词；残余风险、未修项/后续不能空。
- 全过或未过都把结论、报告路径、阻塞项与建议下一步交回主 agent；check 不切阶段、不派单。

## 4. 评审门

- 跑 `node .trail/trail.mjs review [--task id]` 看是否必须（Deep 必做等规则见 CLI 输出）。
- 需要且批准、证据、本检查均有效时它会自动出包（写目标到 `review-pack.md`，只写 `review.md` 骨架；不满足只报原因）；把「需要评审」与路径交回主 agent，由主 agent 派 review 子代理写 `review.md`。check 不自己派 reviewer、不写 review.md，也不代写回执；评审未通过或回执过期只报告，不改 review.md、不派单。
