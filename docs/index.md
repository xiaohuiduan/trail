---
layout: home
title: Trail
titleTemplate: false
description: Trail 是一套仓库内、可续接的个人 AI 编码工作流。它把「做了什么、为什么这样做、踩过什么坑」写进仓库，让下一次会话接得回来；在 harness 里用自然语言就能开始。
hero:
  name: Trail
  text: 让 AI 编码过程留在仓库里
  tagline: 一套仓库内、可续接的个人 AI 编码工作流。把「做了什么、为什么这样做、踩过什么坑」写进仓库，让下一次会话接得回来。
  actions:
    - theme: brand
      text: 开始上手
      link: /guide/getting-started
    - theme: alt
      text: 先看该用哪个
      link: /guide/
    - theme: alt
      text: 在 GitHub 查看
      link: https://github.com/xiaohuiduan/trail

features:
  - title: 过程有记录
    details: 决策与坑当场写进任务记录。每次验证留下带 Run 编号、退出码、日志哈希、代码指纹与范围摘要的证据，不靠模型自觉。
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v5h4M9 12h7M9 16h7"/></svg>'
  - title: 大事不糊弄
    details: Quick 只留 journal；Standard 用 brief、验证证据与检查报告；Deep 再加 design、plan 和独立评审。流程多一档，要求就多一档。
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 3v6c0 4.5-3.2 7.4-8 9-4.8-1.6-8-4.5-8-9V6z"/><path d="M8.5 12l2.3 2.3 4.7-5"/></svg>'
  - title: 新会话接得上
    details: 续接卡只读给出上次目标、关键决策、已知坑、证据是否过期与下一步。宿主有项目级 hook 时会自动注入；没有的，Agent 需要时再取。
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.6"/><path d="M4 4v4h4"/><path d="M12 8v4l3 2"/></svg>'
  - title: 多会话并行
    details: 并发单位是 Git 工作区：一个工作区最多一个活跃任务，多个 worktree 可以并行。收尾后按普通 Git 合并，已归档且已合入的工作区可以安全清理。
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.4"/><circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="9" r="2.4"/><path d="M6 8.4v7.2M8.2 7.1c3.2-.6 7.4-.4 7.4 1.9v7.6"/><path d="M15.6 16.6L13 19l2.6 2.4" transform="translate(0 -2.5)"/></svg>'
  - title: 小事不烦你
    details: 普通问答、实现和小修直接做，不加载整套流程，也不用你挑 skill。要计划、任务或交接，或者改动跨多轮、高风险、需审批时，才进入 brief 与批准。
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2L4 14h7l-1 8 10-13h-7z"/></svg>'
  - title: 轻量、可搬、可退出
    details: 零运行时依赖的 Node CLI、Markdown 与 Git；共享 skill 跟着项目走。旧 .trellis/ 记录可以共存，也可以在初始化时备份后停用，不删除、可恢复。
    icon: '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7l8-4 8 4-8 4z"/><path d="M4 7v10l8 4 8-4V7"/><path d="M12 11v10"/></svg>'
---

## 按需要读，不从头背

Trail 不需要你每次替 Agent 挑 skill，也不需要你输入底层命令。先记住一条边界：

- **普通问答、实现和小修**：直接说问题或要改什么。Agent 读相关代码和文档后直接做、跑验证，不建任务、不用挑 skill。
- **要计划、任务、交接，或者改动跨多轮、高风险、需审批**：说清目标就行。Agent 先写一页 brief，等你明确批准后才动代码；之后由 Agent 自动推进到检查、评审与收尾。
- **要接着上次做、回看旧事或总结坑**：用自然语言说「继续」「上次做到哪」「之前为什么」「把刚才的坑记下来」，对应入口按需触发。

第一次接触，先读[安装与首次使用](./guide/getting-started)。想先弄清「我现在该用哪个、哪些不用我管」，看[上手指南总览](./guide/)。

## 从哪里开始

| 你想知道 | 去哪里 |
|---|---|
| 一次性安装，以及第一次在 harness 里开口 | [安装与首次使用](./guide/getting-started) |
| 你主动触发哪些入口、Agent 自动推进什么、完整例子 | [上手指南：你说什么，Agent 做什么](./guide/) |
| 日常怎么说、`/trail-*` 与宿主自动注入的差异 | [在 harness 里使用](./guide/usage) |
| 在本机用只读网页看任务状态与门禁 | [任务面板 Panel](./guide/panel) |
| Quick、Standard、Deep 的区别 | [三档工作流](./guide/tiers) |
| 多个会话或 worktree 如何并行 | [多会话与多工作区](./guide/parallel-sessions) |
| 哪些事 Trail 不保证、边界在哪 | [已知限制与边界](./guide/limitations) |

## 内容从哪里来

本站点只整理仓库已有的说明与实践，不额外承诺功能。细节以 [README](https://github.com/xiaohuiduan/trail#readme)、`.agents/skills/trail-*` 与 `.trail/config.json` 为准；需要开发或构建命令时看[站点与仓库开发说明](./development)。
