---
name: trail-build
description: "开始或继续已批准的 Trail 任务时用：按 AC 做切片，先定接缝和失败测试，只改代码并写 progress.md。"
---

# Trail Build：按批准范围实现（worker 入口）

主代理有子代理时按 `trail-continue` 派发，不自己执行；无子代理时主代理以同样角色执行；worker 不再派生。读 brief/state/progress/voice（Deep 另读 design/plan）。**只改代码/测试并写 `progress.md`**；`checkpoint`/`verify`/`approve`/`close`/`review --prepare` 由主会话执行，worker 不运行、不改任务状态/证据、不写回执、不 `claim --takeover`、不设父会话或他人 `TRAIL_SESSION_ID`。

## 先定接缝（seam）

- 落在可观察边界。**先全仓搜符号/入口的调用方和现有测试**：`rg -n "<符号>"`（按项目布局调整）。**每个命中的既有测试先打开、先跑**；不在批准范围的共享语义变化改调用方保留旧行为；确需改旧测试预期须记 decisions 并获用户批准。
- 优先最小可观察接缝（纯函数/公共接口），不绑 DOM 或第三方组件内部；写失败测试锁 AC（红）再改到绿。
- 只跑目标测试 + typecheck（`vitest run <file> --reporter=dot`、ESLint 改文件或 `--quiet`）；收口 verify 前先 typecheck；全量配置检查走 `trail verify`。

## 实现纪律

- 只做 brief 范围内；范围外写 progress 或交用户；每切片补 `progress.md`（决策/坑/阻塞记此）。
- 改范围/契约/数据权限或换方案：停下交主 agent 请用户确认；批准后由主 agent 更新文档并 `trail approve --note` 写 `approved_scope`（`next` 停 `wait-approval`，build 不改批准文档、不绕过）。
- 修 bug 的 RED 由主会话修复前执行 `trail verify --red --cmd "<复现命令>"`（Deep fix 收尾必需）；build 不运行 verify，最终 verify 留给主会话/check；不写 `check.md`/`review.md` 回执。
- 不 commit/push/amend/rebase；不手改 state/evidence/NOW/voice/config 绕门；不弱化测试或改 oracle。

## 卡住

卡住加载 `trail-debug`。同一测试/断言连续 3 次修不过就停，不再叠补丁；先查测试是否绑实现细节，简化测试或换最小可观察接缝，或交证据。

## 交接（停在 build）

更新 `progress.md`，把结论、改动路径、阻塞项与建议下一步交回主 agent；主会话 `node .trail/trail.mjs checkpoint --stage check --next "跑完整验证并写检查报告"`。到此为止：不加载 `trail-check`、不写 `check.md`/`review.md`、不跑最终 `trail verify`、不提交。
