---
name: trail-finish
description: "有活跃 Trail 任务、检查通过并准备收尾时用：蒸馏可复用决策/坑，写 journal-entry，trail close 校验并原子提交归档。"
---

# Trail Finish：留下次能用的记录

前提：`trail next` 判定到 `trail-finish`（检查与证据已通过并绑定当前范围/代码，需要评审时也已通过），否则先补。读 voice 与任务记录。收尾由主 agent 执行，不派子代理。

## 1. 只蒸馏可复用的事

逐条问「下次同类事会改变做法吗？」会才晋升：规则/反例→规范/README；架构决定→`docs/adr/NNNN-*`；术语→`docs/glossary.md`；硬边界→`AGENTS.md`。没有写「无」；晋升后原条目补「晋升：路径」。

默认 `knowledgePaths` 不含 `AGENTS.md`，技能、`.trail` 运行时/模板、配置都在指纹内。只改任务记录和知识文档不重验；改了知识路径外文件（含 `AGENTS.md`、技能、模板、代码、配置或测试）后，先重新 `trail verify` 并更新 `check.md` 回执；评审过的再 `trail review --prepare` 后 scoped 复审。批准后改范围须重批，旧检查与评审不沿用。

## 2. journal-entry.md（5 行）

删 HTML 注释占位，写：做了什么（结果+关键改动）/ 为什么（取舍，无则「按 brief」）/ 坑（P 编号或「无」）/ 证据（AC 结果+verify Run/日志）/ 下一步（收尾后仍要做的遗留与交接，不写收尾前步骤；无则「无」）。按 voice 写，不复述 brief；字段名可加粗。

## 3. 收尾

确认用户已同意收尾/提交（`close` 默认提交整个工作区）；有无关 WIP 先问用户或 stash。运行 `node .trail/trail.mjs close <id> --type <类型>`（类型见 `--help`）。被硬门拒绝按提示补齐（旧批准重批、旧检查重验更新回执、旧评审重新 `--prepare` 后 scoped 复审），不绕过；仅用户明确同意且紧急才 `--force --reason "<用户同意...>"`（只留痕，跳过门，不证明身份）。读命令不代写回执、不自动签章。

成功后读回归档路径、journal、commit short hash、是否 forced 与残余风险；核对 `git log --grep <id>` 与工作区干净。

边界：不 amend/rebase/push；不手改 `NOW.md`/`evidence.md`；不删任务目录；不把过程全文复制进规范。worktree 收尾后合并分支，再在主工作树 `trail cleanup`（`--dry-run` 先看）清理已归档且已合入的 Trail worktree。
