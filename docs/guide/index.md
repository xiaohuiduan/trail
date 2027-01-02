---
title: 上手指南：你说什么，Agent 做什么
description: 分清你主动触发的五个入口与 Agent 自动推进的流程，用一张流程图和一个完整对话看懂在 harness 里如何使用 Trail。
---

# 上手指南：你说什么，Agent 做什么

Trail 里，你不需要背 10 个 skill，也不用输入底层命令。日常只有两件事：**你开口**（提出需求、批准 brief、需要时说「继续」、明确同意收尾）和 **Agent 做事**（写 brief、实现、验证、评审、整理记录）。普通问答、实现和小修默认直接做；只有需要计划、任务、交接，或者改动跨多轮、高风险、需审批时，才进入 Trail 流程。

## 一张图看懂：你在哪里需要动作

<figure class="trail-flow-figure">
  <div class="trail-flow-legend" aria-hidden="true">
    <span class="trail-flow-key trail-flow-key--user">你（用户）的动作</span>
    <span class="trail-flow-key trail-flow-key--agent">Agent 的动作</span>
    <span class="trail-flow-legend-note">箭头表示先后与分支</span>
  </div>
  <svg class="trail-flow" viewBox="0 0 340 834" role="img" aria-labelledby="trail-flow-title trail-flow-desc" xmlns="http://www.w3.org/2000/svg">
    <title id="trail-flow-title">Trail 请求分流与人的动作流程图</title>
    <desc id="trail-flow-desc">你提出请求。Agent 判断：普通问答、实现或小修直接做并验证，不建任务；需要计划、任务、交接，或跨多轮、高风险、需审批时进入 Trail 流程。Agent 调研并写 brief，你明确批准后 Agent 自动推进实现、验证与检查，必要时独立评审；失败或证据过期会自动返工。Agent 汇报结论与证据，你在当轮明确同意收尾后，Agent 整理记录、归档并提交。</desc>
    <defs>
      <marker id="trail-flow-arrow" markerWidth="8" markerHeight="8" refX="6.4" refY="4" orient="auto" markerUnits="userSpaceOnUse">
        <path class="flow-arrow-head" d="M0 0 L8 4 L0 8 Z"></path>
      </marker>
    </defs>
    <rect class="flow-box flow-box--user" x="20" y="6" width="300" height="50" rx="10"></rect>
    <text class="flow-title" x="170" y="27" text-anchor="middle">你：提出请求</text>
    <text class="flow-sub" x="170" y="45" text-anchor="middle">自然语言，或手动调用 skill</text>
    <path class="flow-line" d="M170 56 V72" marker-end="url(#trail-flow-arrow)"></path>
    <rect class="flow-box flow-box--agent" x="10" y="74" width="320" height="48" rx="10"></rect>
    <text class="flow-title" x="170" y="102" text-anchor="middle">Agent：需要 Trail 流程吗？</text>
    <path class="flow-line" d="M170 122 V132 H87 V154" marker-end="url(#trail-flow-arrow)"></path>
    <path class="flow-line" d="M170 132 H253 V154" marker-end="url(#trail-flow-arrow)"></path>
    <text class="flow-label" x="96" y="147" text-anchor="start">直接做</text>
    <text class="flow-label" x="244" y="147" text-anchor="end">进入流程</text>
    <rect class="flow-box flow-box--agent" x="8" y="154" width="158" height="132" rx="10"></rect>
    <text class="flow-title" x="87" y="185" text-anchor="middle">普通请求</text>
    <text class="flow-sub" x="87" y="207" text-anchor="middle">问答 / 实现 / 小修</text>
    <text class="flow-sub" x="87" y="228" text-anchor="middle">Agent 直接做并验证</text>
    <text class="flow-sub" x="87" y="249" text-anchor="middle">不建任务、不写报告</text>
    <text class="flow-sub" x="87" y="270" text-anchor="middle">到此结束</text>
    <rect class="flow-box flow-box--agent" x="174" y="154" width="158" height="132" rx="10"></rect>
    <text class="flow-title" x="253" y="185" text-anchor="middle">需要 Trail 流程</text>
    <text class="flow-sub" x="253" y="207" text-anchor="middle">计划、任务或交接</text>
    <text class="flow-sub" x="253" y="228" text-anchor="middle">跨多轮、高风险</text>
    <text class="flow-sub" x="253" y="249" text-anchor="middle">或需审批</text>
    <text class="flow-sub" x="253" y="270" text-anchor="middle">接下来：写 brief</text>
    <path class="flow-line" d="M253 286 C253 306 170 296 170 316" marker-end="url(#trail-flow-arrow)"></path>
    <rect class="flow-box flow-box--agent" x="20" y="316" width="300" height="64" rx="10"></rect>
    <text class="flow-title" x="170" y="341" text-anchor="middle">Agent：调研并写 brief</text>
    <text class="flow-sub" x="170" y="362" text-anchor="middle">范围 · 验收 · 风险 · 关键决定</text>
    <path class="flow-line" d="M170 380 V398" marker-end="url(#trail-flow-arrow)"></path>
    <rect class="flow-box flow-box--user" x="10" y="398" width="320" height="76" rx="10"></rect>
    <text class="flow-title" x="170" y="423" text-anchor="middle">你：批准 brief</text>
    <text class="flow-sub" x="170" y="445" text-anchor="middle">明确说「可以，按这个做」</text>
    <text class="flow-sub" x="170" y="465" text-anchor="middle">批准前不改代码</text>
    <path class="flow-line" d="M170 474 V492" marker-end="url(#trail-flow-arrow)"></path>
    <rect class="flow-box flow-box--agent" x="10" y="492" width="320" height="92" rx="10"></rect>
    <text class="flow-title" x="170" y="520" text-anchor="middle">Agent 自动推进（不需要你点名）</text>
    <text class="flow-sub" x="170" y="542" text-anchor="middle">实现 → 验证与检查 → 需要时评审</text>
    <text class="flow-sub" x="170" y="563" text-anchor="middle">失败或证据过期：自动返工重验</text>
    <path class="flow-line" d="M170 584 V604" marker-end="url(#trail-flow-arrow)"></path>
    <rect class="flow-box flow-box--agent" x="30" y="604" width="280" height="62" rx="10"></rect>
    <text class="flow-title" x="170" y="628" text-anchor="middle">Agent：汇报结论与证据</text>
    <text class="flow-sub" x="170" y="649" text-anchor="middle">说明通过了什么、剩什么风险</text>
    <path class="flow-line" d="M170 666 V684" marker-end="url(#trail-flow-arrow)"></path>
    <rect class="flow-box flow-box--user" x="10" y="684" width="320" height="62" rx="10"></rect>
    <text class="flow-title" x="170" y="709" text-anchor="middle">你：明确同意收尾</text>
    <text class="flow-sub" x="170" y="731" text-anchor="middle">当轮说「收尾并提交」；「继续」不算授权</text>
    <path class="flow-line" d="M170 746 V764" marker-end="url(#trail-flow-arrow)"></path>
    <rect class="flow-box flow-box--agent" x="30" y="764" width="280" height="62" rx="10"></rect>
    <text class="flow-title" x="170" y="788" text-anchor="middle">Agent：整理记录并提交</text>
    <text class="flow-sub" x="170" y="809" text-anchor="middle">写 journal、归档，一次原子提交</text>
  </svg>
  <figcaption>图：请求分流与人的动作。普通请求由 Agent 直接做并验证；进入 Trail 流程后，只有批准 brief、需要时说的「继续」、以及收尾提交的明确同意需要你表态。流程中断后在原会话里说「继续」，Agent 会从当前阶段接着推进；换了新会话想接着做，要先确认由哪个会话持有任务。</figcaption>
</figure>

图中的琥珀色框是你的动作，绿色框是 Agent 的动作。你只需要在四个位置出现：**提出请求、批准 brief、需要时说「继续」、明确同意收尾**；其余由 Agent 自动推进。

## 用户主动触发的 skill

下面五个入口是你需要知道、可以自己开口或手动调用的 skill。大多数时候说自然语言就行，不必记 skill 名；宿主支持 `/trail-*` 时也可以手动调用（见[在 harness 里使用](./usage)）。

| skill 入口 | 什么时候用 | 怎么说（自然语言示例） | 会发生什么 |
|---|---|---|---|
| `trail-think`（可手动调用） | 要计划、任务或交接，或者改动跨多轮、高风险、需审批 | 「给这个功能先写一份计划，我确认后再开始做」 | Agent 先查代码和文档，只问影响范围、验收、风险的问题；写一页 brief 列出关键决定、假设、范围、AC 与风险，停下等你批准；批准前不改代码 |
| `trail-continue`（可手动调用，宿主支持时可用 `/trail-continue`） | 有活跃任务，想接着做下一步 | 「继续」「接着做」「推进下一步」 | Agent 按当前任务状态判定下一步，自动推进到下一个需要你拍板的地方；每次只推进到下一个门 |
| `trail-resume`（可手动调用） | 想回看上次做到哪、关键决定与下一步 | 「上次做到哪？」「把续接卡给我看一下」 | 只读复述目标、进展、决定、坑、证据是否过期与建议；不推进、不修改 |
| `trail-recall`（可手动调用） | 想查过去某件事的原因、做法或坑，审计历史决策或旧 journal | 「之前为什么把标签存成这样？」「查一下旧记录」 | 在项目记录与知识文档里按关键词检索，给出路径与依据；找不到就说找不到，不编历史 |
| `trail-gotchas`（可手动调用） | 想手动把当前对话里已解决且有依据的坑记下来 | 「把刚才这个坑总结一下」 | 只把已解决、有证据的坑追加到当月 journal；不建任务、不改状态、不提交；没有合格内容会说没有 |

几个边界：

- **「继续」不是批准，也不是提交授权。** 批准 brief 要你在看到摘要后明确说「可以，按这个做」；收尾提交要你在当轮明确说「收尾」或「提交」。Agent 不会自动批准 brief、自动新建任务或自动提交。
- **`trail-resume` 只给信息，`trail-continue` 才推进。** 看续接卡不会开工；要往下走，说「继续」。`trail-resume` 不自动推进，也不负责路由。
- **`trail-recall` 按需才用，不是日常流程。** 它不会每轮运行，也不是每次续接都要先查；只在你要回看旧事时用。
- **宿主自动注入不是 skill 自动运行。** 部分宿主会自动注入只读续接卡或面包屑，这不是 `trail-resume` 被自动调用；DSH、Kimi Code 没有项目级 hook，由 Agent 按需取卡。详见[在 harness 里使用](./usage)。

## Agent 自动推进的流程（不需要你点名）

brief 经你批准后，剩下的阶段由 Agent 按流程推进。它们属于 Agent 的内部阶段，不需要你手动点名，也不必记住 skill 名：

- **实现**：按 brief 的验收标准（AC）做可验证的小步，边做边记录决定与坑。中途若要改批准范围、契约、数据或权限，Agent 会停下来先问你。
- **验证与检查**：实现完成后由主会话跑项目配置的检查，留下带命令结果、退出码、日志哈希与代码指纹等信息的证据；检查者只读源码、测试与主会话提供的最新通过证据与日志，逐条对照 AC 给结论，不重复跑全量验证。代码或范围一变，旧证据与旧检查就会失效，需要重新验证。
- **评审**：按规则需要评审时（如 Deep 档，或 Standard 改动超过阈值），主会话用 `trail review --prepare` 出包后派干净上下文的只读评审子代理检查 diff 与证据，由它写 `review.md`；主会话不代写 reviewer 报告。报告按 Spec（需求符合度）与 Standards（项目规范与质量）两轴分别给结论与发现，并写明规范来源；没有成文规范时按现有代码约定检查，不编造标准。没有子代理或主会话自己评审时，会在 `review.md` 注明「主 agent 降级审查（非独立）」。未通过就回到实现，修完重新验证、检查并复审。你不需要手动发起，看结论即可；总体结论仍是单一值，门禁只绑定状态，不把评审说成身份认证或已证明独立。
- **收尾**：检查（以及需要的评审）通过后，Agent 整理决策、坑与 journal，归档并提交。**这一步必须等你在当轮明确同意**；「继续」不算授权。
- **卡住时调试**：测试变红、构建失败或任务卡住时，Agent 按「复现 → 最小假设 → 一次只改一个变量」定位根因；同一处连续三次修不过会停手交证据，不叠补丁。你只需要提供报错、复现步骤或现象。

这些步骤会自动返工：检查或评审未通过就回到实现，修完重新验证。你看到的应当是「结论、证据，以及还剩什么风险」，而不是被要求逐步点名每个阶段。

## 完整例子：给随手记加按标签筛选

下面是 Standard 档的一次完整过程。你全程只在 harness 输入框里说自然语言；skill 入口由 Agent 内部按需加载，没有底层命令。中途原会话可以关掉：在新会话里接着做要先确认任务归属，而且不会替你直接往下推进。

**你**：给随手记加按标签筛选：在笔记列表上方按标签过滤，只保留带选中标签的笔记。先给我计划，我确认后再改。

**Agent**（读了笔记列表与标签相关代码后）：有两点会影响范围和验收，需要你定：

1. 标签单选还是多选？我建议多选，选中多个标签时命中任意一个就显示。
2. 一个标签都没选时怎么显示？我建议显示全部笔记。

**你**：多选，命中任意一个就行；没选标签时显示全部。按你的建议来。

**Agent**：我把计划整理成了一页 brief，请确认：

- **关键决定**：标签多选，命中任意一个即显示（你确认）；未选标签时显示全部（你接受建议）。
- **关键假设**：沿用现有标签字段，不改数据结构；筛选只作用于当前笔记列表，不影响搜索与置顶。
- **范围**：笔记列表页、筛选组件与相关测试。
- **验收标准（AC）**：选了标签只显示命中的笔记；多选按「任一命中」；清空选择恢复全部；无匹配时显示空状态；原有搜索与置顶行为不变。
- **风险**：筛选状态与搜索条件同时生效的组合，需要在测试里覆盖。

**你**：可以，按这个做。

**Agent**：已记录你的批准，开始实现。

（实现与验证完成后，本次会话关闭；第二天你新开了一个会话。）

**你**：继续刚才的标签筛选任务。

**Agent**（DSH 没有项目级 hook，先按需取回只读续接卡）：上次的目标是给随手记加按标签筛选，brief 已批准；实现与验证已通过，检查报告已写好，还需要独立评审。不过这个任务现在由你原来的会话持有，新会话不能直接改动它。你可以切回原会话继续；如果就在这个新会话接着做，需要你明确同意由当前会话接管任务。

**你**：就在这个新会话接管吧。

**Agent**：好，已把任务认领到这个会话。我接着做评审，有结论再向你汇报。

**Agent**（评审后）：改动共 9 个文件，按规则做了独立评审。评审发现一个问题：清空标签后空状态文案仍会残留；已修复，并重新验证、更新检查、完成复审。现在项目配置的检查全部通过，AC 都有对应证据，原有搜索与置顶测试也通过；剩下的风险只是筛选与搜索同时使用时的组合样式，建议你留意一下。

**你**：收尾并提交。

**Agent**：已把这次的关键决定、坑与 journal 写入仓库，归档任务，并提交了一个带任务编号的原子 commit；工作区干净。

这段对话里，你只做了五件事：提出需求、回答澄清并批准 brief、在新会话里说「继续」并同意由当前会话接管任务、明确同意收尾并提交。实现、验证、检查和评审都是 Agent 自动推进的；「继续」只让流程往前走，没有被当成提交授权，也不等于同意在新会话接管任务。

## 三个常见误区

1. **把阶段用的 skill 当手动步骤。** 实现、验证与检查、独立评审、收尾与卡住时调试都是流程内环节，由 Agent 按流程推进；你不需要每次手动输入这些名字。
2. **把续接卡当成自动推进。** 续接卡只读复述（宿主自动注入的也是只读内容），不会替你批准、改状态或提交；要推进是你说「继续」。
3. **以为没有 `/trail-*` 就用不了。** 快捷入口取决于宿主和安装的适配；没有时用自然语言即可，Agent 按 `AGENTS.md` 与共享 skill 路由。

## 继续读

- [在 harness 里使用：常见说法与宿主差异](./usage)
- [任务面板 Panel：在本机只读查看任务](./panel)
- [三档工作流：Quick、Standard、Deep 的区别](./tiers)
- [安装与首次使用](./getting-started)

## 本页依据

- `.agents/skills/trail-*/SKILL.md`：用户主动触发入口与 Agent 内部阶段的各自口径
- `README.md`：「默认直接做，重流程按需」「续接：主 agent 先判定，再派发或执行」「三档」「硬门绑定当前任务状态」「主 agent 编排与子代理分工」
- `AGENTS.md`：「Trail 工作流（个人）」中的默认直接做、续接与收尾提交规则
