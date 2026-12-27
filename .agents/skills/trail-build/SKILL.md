---
name: trail-build
description: "开始或继续已批准的 Trail 任务时用：按 AC 做可验证切片，先定接缝和失败测试，边做边记录与 checkpoint。"
---

# Trail Build：按批准的范围实现（worker 入口）

主代理有子代理时按 `trail-continue` 派发，不自己执行；无子代理时主代理以同样角色执行；worker 不再派生。

开始前：确认活跃任务和 `approved_at`；读 voice、brief、decisions、pitfalls、state、progress（Deep 另读 design/plan）；`checkpoint --stage build --next "<当前下一步>"`。

## 先定接缝（seam）

- 改动落在可观察的行为边界。先全仓搜改动符号/入口的调用方和现有测试：`rg -n "<符号>"`（无 pathspec；按项目布局调整）。**每个命中的既有测试先打开、先跑**。共享语义变化不在批准范围就改调用方保留旧行为；确需改旧测试预期须记 decisions 并获用户批准，不弱化测试或改 oracle。
- 测试优先最小可观察接缝（纯函数/公共接口），不绑 DOM 或第三方组件内部；写失败测试锁住 AC（红）再改到绿。
- 循环只跑目标测试 + typecheck（安静：`vitest run <file> --reporter=dot`、ESLint 改动文件或 `--quiet`）；收口 verify 前先跑 typecheck。**全量配置检查统一走 `trail verify`**。

## 实现纪律

- 只做 brief 范围内；范围外写 pitfalls 或交用户。每个可验证切片完成就 `checkpoint --next` 并补 `progress.md`。
- 决策当场写 `decisions.md`（D1…：决定 / 为什么 / 放弃 / 代价）；可复用的坑写 `pitfalls.md`。
- 要改批准范围、契约、数据/权限或换方案：先停下报告主 agent，请用户确认；批准后更新 brief/design/plan 并记原话，由主 agent 重新 `trail approve --note` 写新 `approved_scope`（`next` 停在 `wait-approval`，build 不改批准文档、不绕过）。
- 修 bug 先 `trail verify --red --cmd "<复现命令>"` 留 RED（Deep fix 收尾必需）；最终 verify 留给 check。build 不写 `check.md`/`review.md` 回执；旧回执失效由 check/review 重做。
- 不 commit/push/amend/rebase；不手改 `evidence.md`、`NOW.md`、`voice.md`、`config.json` 绕门；不弱化测试或改 oracle。

## 卡住

卡住加载 `trail-debug`。同一测试/断言连续 3 次修不过就停，不再叠补丁；先查测试是否绑实现细节，简化测试或换最小可观察接缝，或交证据。

## 交接（停在 build）

更新 `progress.md`，`node .trail/trail.mjs checkpoint --stage check --next "跑完整验证并写检查报告"`。**到此为止**：不加载 `trail-check`、不写 `check.md`/`review.md`、不跑最终 `trail verify`、不提交；结论、改动路径、阻塞项与建议下一步交回主 agent。
