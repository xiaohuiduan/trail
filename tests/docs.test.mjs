import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT, runNode } from './helpers.mjs';
import { parseFrontmatter } from '../.trail/lib/util.mjs';
import { helpText } from '../.trail/lib/commands.mjs';

const SKILL_NAMES = [
  'trail-think',
  'trail-build',
  'trail-check',
  'trail-finish',
  'trail-continue',
  'trail-resume',
  'trail-recall',
  'trail-review',
  'trail-debug',
  'trail-gotchas',
];

const read = (...parts) => fs.readFileSync(path.join(KIT, ...parts), 'utf8');
// 以 LF 规范化后的字节计；Windows autocrlf checkout 不应让文档预算测试变红。
const bytesOf = (text) => Buffer.byteLength(text.replace(/\r\n/g, '\n'));
// B6：预算 = 十份技能加 reviewer 参考的实测字节 + 不超过 150 字节余量，且低于 25,400。
const SKILL_DOCS_BUDGET = 25399;
// AC-5：有子代理时主 agent 只读 think + continue + finish；旧六技能路径为 9,422 字符。
const MAIN_PATH_BUDGET = 6500;
const AGENTS_SNIPPET_BUDGET = 3050;

test('agent-facing 文档保持精简，但不能丢用户流程与关键纪律', () => {
  let total = 0;
  const skillText = {};
  for (const name of SKILL_NAMES) {
    const content = read('.agents', 'skills', name, 'SKILL.md');
    skillText[name] = content;
    const { data } = parseFrontmatter(content);
    assert.equal(data.name, name);
    assert.ok(data.description && data.description.length > 0);
    assert.ok(data.description.length <= 240, `${name} description 太长`);
    total += bytesOf(content);
  }
  total += bytesOf(read('.agents', 'skills', 'trail-check', 'references', 'reviewer.md'));
  assert.ok(SKILL_DOCS_BUDGET < 25400, `SKILL_DOCS_BUDGET 必须低于 25400：${SKILL_DOCS_BUDGET}`);
  assert.ok(total <= SKILL_DOCS_BUDGET, `skill docs 回涨：${total} bytes > ${SKILL_DOCS_BUDGET}`);
  assert.ok(SKILL_DOCS_BUDGET - total <= 150, `SKILL_DOCS_BUDGET 余量超过 150 字节：${SKILL_DOCS_BUDGET - total}`);

  // AC-5 主路径字符预算：think + continue + finish ≤ 6,500 字符。
  let mainChars = 0;
  for (const name of ['trail-think', 'trail-continue', 'trail-finish']) mainChars += [...skillText[name]].length;
  assert.ok(mainChars <= MAIN_PATH_BUDGET, `主路径字符数回涨：${mainChars} > ${MAIN_PATH_BUDGET}`);

  const snippet = read('.trail', 'templates', 'AGENTS.snippet.md');
  assert.ok(bytesOf(snippet) <= AGENTS_SNIPPET_BUDGET, `AGENTS.snippet 回涨：${bytesOf(snippet)} bytes > ${AGENTS_SNIPPET_BUDGET}`);
  // B7：resume 只在需要上次上下文且本轮没有续接卡时才运行；续接优先用当轮面包屑，否则 trail next。
  assert.match(snippet, /需要上次任务上下文且本轮无续接卡（宿主无输出 hook 或卡片被截断）才运行 `node \.trail\/trail\.mjs resume`（只读）/);
  assert.doesNotMatch(snippet, /DSH 无文本钩子|Claude 兼容变量/, 'AGENTS 模板不应把无 hook/会话变量说成只有 DSH/Claude');
  assert.doesNotMatch(snippet, /先运行 `node \.trail\/trail\.mjs resume`/);
  assert.match(snippet, /共享技能 10 个/);
  assert.match(snippet, /批准前不改代码/);
  assert.match(snippet, /已 `npm link` 时可用全局 `trail <命令>`/);
  assert.match(snippet, /默认直接做/);
  assert.match(snippet, /不加载整套流程、不建任务、不写多余报告/);
  assert.match(snippet, /不再调用其他 trail 命令或翻 Trail 源码/);
  assert.match(snippet, /用户“定了\/确认\/更正\/以后\/默认”等长期规则/);
  assert.match(snippet, /即使说先别写代码或只分析差距，也\*\*先落盘再答复\*\*/);
  assert.match(snippet, /负责的现有文档/);
  assert.match(snippet, /只记确认的规则/);
  assert.match(snippet, /临时决定留任务/);
  assert.match(snippet, /\.trail\/INDEX\.md/);
  assert.match(snippet, /有子代理能力时主 agent 按 `trail-continue` 派发独立子代理/);
  assert.match(snippet, /只读 think\/continue\/finish/);
  assert.match(snippet, /不改写 worker 报告/);
  assert.match(snippet, /worker 不再派生/);
  assert.match(snippet, /主 agent 降级审查（非独立）/);
  assert.match(snippet, /worker 只改代码并写自己的报告，不改状态\/证据、不写回执、不设会话变量或 takeover/);
  assert.match(snippet, /同一任务同一时刻只允许一个写阶段 worker/);
  assert.match(snippet, /写命令（`checkpoint`\/`verify`\/`approve`\/`review --prepare`\/`close`）由主会话执行/);
  assert.match(snippet, /worker 不改状态\/证据、不 `claim --takeover`、不设父\/他人 `TRAIL_SESSION_ID`/);
  assert.match(snippet, /真正换会话由主会话 `trail claim <id> --takeover`/);
  assert.doesNotMatch(snippet, /新需求\/改行为：加载/);
  assert.match(snippet, /手动总结已解决的坑用 `trail-gotchas`/);
  assert.match(snippet, /无需活跃任务或 check/);
  for (const name of SKILL_NAMES) {
    assert.ok(snippet.includes(name), `AGENTS.snippet 缺少 ${name} 路由`);
  }
  assert.match(snippet, /\/trail-continue/);
  for (const trigger of ['继续', '接着做', '推进下一步']) assert.ok(snippet.includes(trigger), `AGENTS.snippet 缺少续接触发词：${trigger}`);
  assert.match(snippet, /当轮面包屑有机器建议且此后无新写盘\/阶段操作就直接用/);
  assert.match(snippet, /运行只读 `trail next`/);
  assert.match(snippet, /不用 `state\.next` 路由，它只是人读备注/);
  assert.match(snippet, /每次交接后重新判定/);
  assert.match(snippet, /无活跃任务、未批准、阻塞或缺信息、需改批准范围\/契约\/数据\/权限、收尾提交前、同一判定无新产出地重复/);
  assert.match(snippet, /`trail-resume` 只复述，不自动推进/);
  assert.match(snippet, /不自动批准、新建任务或提交/);
  assert.match(snippet, /收尾提交须用户当轮明确同意，「继续」不算/);
  assert.match(snippet, /并行与归属/);
  assert.match(snippet, /一个工作区一次只允许一个活跃任务/);
  assert.match(snippet, /--worktree`（目录\/分支由 Trail 自己调 Git 创建，不依赖宿主工具的 worktree 能力；收尾合并后主工作树 `trail cleanup` 清理）/);
  assert.match(snippet, /`trail claim <id> --takeover`/);

  // B1：trail-continue 是主 agent 唯一的编排入口，带派发表、停点、返工、无子代理降级与 A5 恢复。
  const continueSkill = skillText['trail-continue'];
  const continueFm = parseFrontmatter(continueSkill).data;
  assert.deepEqual(Object.keys(continueFm).sort(), ['description', 'name'], 'trail-continue frontmatter 只能有 name + description');
  assert.equal(continueFm.name, 'trail-continue');
  assert.ok(continueFm.description.length <= 240, 'trail-continue description 太长');
  for (const trigger of ['继续', '接着做', '推进下一步', '/trail-continue']) {
    assert.ok(continueFm.description.includes(trigger), `trail-continue description 缺触发词：${trigger}`);
  }
  // B2：当轮面包屑新鲜时直接用；没有/截断/交接之后才运行 next。
  assert.match(continueSkill, /本轮面包屑有「建议：动作（是否需要人）：原因」且此后没有新的写盘\/阶段操作 → 直接用，不重复运行 `next`/);
  assert.match(continueSkill, /没有当轮面包屑（宿主无输出 hook）、被截断，或刚完成写盘\/交接 → 运行 `node \.trail\/trail\.mjs next`（只读）/);
  assert.doesNotMatch(continueSkill, /DSH 无文件式 hook|ZCode 同名命令/, 'trail-continue 不应把无 hook 或命令说成 DSH/ZCode 专属');
  assert.match(continueSkill, /每次 worker 返回或阶段交接后重新运行 `next`/);
  assert.match(continueSkill, /一次调用推进到下一个需要人的门/);
  assert.match(continueSkill, /无活跃任务、未批准、阻塞或缺信息、需改批准范围\/契约\/数据\/权限、收尾提交前、同一判定无新产出地重复/);
  assert.match(continueSkill, /主 agent 只读 `trail-think`\/`trail-continue`\/`trail-finish`/);
  assert.match(continueSkill, /不加载、不实现、不改写报告/);
  assert.match(continueSkill, /worker 不再派生/);
  assert.match(continueSkill, /DSH 用 `subagent`（不用 `subagent_fork`）/);
  assert.match(continueSkill, /ZCode 用 `trail-builder`\/`trail-checker`\/`trail-reviewer`/);
  // 派发表每一行都要写清传给谁、只传什么、收回什么。
  const dispatchRows = continueSkill.split(/\r?\n/).filter((l) => /^\| `trail-(?:build|check|review)` \|/.test(l));
  assert.equal(dispatchRows.length, 3, '派发表应有 build/check/review 三行');
  const [buildRow, checkRow, reviewRow] = dispatchRows;
  assert.match(buildRow, /独立 builder/);
  assert.match(buildRow, /任务 id、角色 builder、技能路径 `\.agents\/skills\/trail-build\/SKILL\.md`、阶段\/返工类型[^|]*任务目录 `\.trail\/tasks\/<id>\/`/);
  assert.match(buildRow, /不传主会话推理/);
  assert.match(buildRow, /结论、改动路径、阻塞项、建议下一步/);
  assert.match(checkRow, /独立 checker/);
  assert.match(checkRow, /任务 id、角色 checker、技能路径 `\.agents\/skills\/trail-check\/SKILL\.md`、阶段\/返工类型[^|]*任务目录/);
  assert.match(checkRow, /结论、报告路径、阻塞项、建议下一步/);
  assert.match(reviewRow, /独立 reviewer/);
  assert.match(reviewRow, /主 agent 先 `trail review --prepare`/);
  assert.match(reviewRow, /任务 id、角色 reviewer、技能路径 `\.agents\/skills\/trail-review\/SKILL\.md`、阶段\/返工类型[^|]*任务目录与 `review-pack\.md`/);
  assert.match(reviewRow, /结论、报告路径、阻塞项、建议下一步/);
  assert.match(continueSkill, /`trail-think` \/ `trail-finish` \/ `wait-approval` \/ `blocked` \/ `idle` \| 主 agent 自己加载执行或停下处理/);
  // 无子代理时仍给完整降级路径和阶段边界。
  assert.match(continueSkill, /无子代理能力时，主 agent 加载并执行对应阶段技能，阶段边界不变/);
  assert.match(continueSkill, /check 不改源码、只写 `check\.md`；review 只读、只写 `review\.md`/);
  assert.match(continueSkill, /主 agent 降级审查（非独立）/);
  assert.match(continueSkill, /不得伪称独立/);
  // 失败返工、旧批准/回执失效与 A5 恢复。
  assert.match(continueSkill, /失败由 `next` 判定/);
  assert.match(continueSkill, /未通过就按 `next` 回 build，修复后重验、重检/);
  assert.match(continueSkill, /主 agent 重新 `trail review --prepare` 后 scoped 复审换回执/);
  assert.match(continueSkill, /旧证据、check 回执与评审目标失效/);
  assert.match(continueSkill, /批准范围变化或旧任务缺 `approved_scope`/);
  assert.match(continueSkill, /旧检查与评审不沿用/);
  assert.match(continueSkill, /漏 checkpoint 的恢复/);
  assert.match(continueSkill, /builder 明确报告完成而 `next` 仍是 `trail-build`/);
  assert.match(continueSkill, /核对 `progress\.md` 与磁盘成果/);
  assert.match(continueSkill, /checkpoint --stage check --next "跑完整验证并写检查报告"/);
  assert.match(continueSkill, /不要把已完成的 build 原样重派/);
  assert.match(continueSkill, /不得凭一句自述改阶段/);
  // 停点与边界。
  assert.match(continueSkill, /无活跃任务按 `idle` 停下，不接管普通请求、不新建任务/);
  assert.match(continueSkill, /「继续」不等于批准/);
  assert.match(continueSkill, /`\/trail-continue`、「继续」不等于授权提交/);
  assert.match(continueSkill, /不自动批准 brief、不自动新建任务、不自动提交/);
  assert.match(continueSkill, /任务在别的 worktree 或由其他会话持有时，按提示切目录、`claim --takeover` 或 `--worktree`（Trail 自建，不依赖宿主工具），不代它推进/);
  // AC-12：主会话唯一写状态/证据；worker 边界与单写者；主会话记录批准；真正换会话的 takeover 仍保留。
  assert.match(continueSkill, /主会话是唯一写状态与证据的会话/);
  assert.match(continueSkill, /`checkpoint`\/`verify`\/`approve`\/`review --prepare`\/`close` 由主会话执行/);
  assert.match(continueSkill, /worker 只改代码并写报告（`progress\.md`\/`check\.md`\/`review\.md`）/);
  assert.match(continueSkill, /不改任务状态与证据、不写回执、不 `claim --takeover`、不设父会话或他人 `TRAIL_SESSION_ID`/);
  assert.match(continueSkill, /同一任务同一时刻只允许一个写阶段 worker/);
  assert.match(continueSkill, /前一 worker 交回并落盘后再派下一阶段/);
  assert.match(continueSkill, /派发前主会话按需记 RED（修 bug 前 `trail verify --red`）或 fresh verify/);
  assert.match(continueSkill, /批准只由与用户对话的持有会话记录/);
  assert.match(continueSkill, /主会话不代写 reviewer 报告/);
  assert.match(continueSkill, /真正换会话时由主会话 `claim --takeover`/);
  // continue 不复制 check/review 的详细判定条件。
  assert.doesNotMatch(continueSkill, /Verdict|changes-required|未关闭 Blocker|AC 覆盖|openBlocking/);
  const continueCommand = read('.zcode', 'commands', 'trail-continue.md');
  const continueCmdFm = parseFrontmatter(continueCommand).data;
  assert.match(String(continueCmdFm.description || ''), /trail-continue/);
  assert.match(String(continueCmdFm.description || ''), /主 agent/);
  assert.ok(continueCmdFm['argument-hint'], 'trail-continue 命令缺 argument-hint');
  assert.match(continueCommand, /加载并执行技能 `trail-continue`，然后处理下面的请求：/);
  assert.match(continueCommand, /\$ARGUMENTS/);
  assert.ok(bytesOf(continueCommand) < 500, `trail-continue 命令应保持薄入口：${bytesOf(continueCommand)} bytes`);
  assert.doesNotMatch(continueCommand, /Verdict|changes-required|未关闭 Blocker/);

  // 第 9 个共享技能：只在用户明确要求时回顾当前对话，只把已解决且有依据的坑追加进 journal。
  const gotchasSkill = skillText['trail-gotchas'];
  assert.deepEqual(Object.keys(parseFrontmatter(gotchasSkill).data).sort(), ['description', 'name'], 'trail-gotchas frontmatter 只能有 name + description');
  assert.match(gotchasSkill, /description: "用户手动总结当前对话已解决且有依据的坑时用/);
  assert.match(gotchasSkill, /用户明确要求时回顾当前对话/);
  assert.match(gotchasSkill, /无需活跃 Trail 任务、brief 或 check/);
  assert.match(gotchasSkill, /不自动触发\/不监听对话\/不新增 CLI 命令/);
  assert.match(gotchasSkill, /不替代 `pitfalls\.md`\/`trail-debug`\/`trail-finish` 或 Quick/);
  assert.match(gotchasSkill, /不改 `trail verify`\/`trail close` 硬门/);
  assert.match(gotchasSkill, /已解决：根因已定位，修复\/绕过已验证；未解决或猜测的不写/);
  assert.match(gotchasSkill, /有依据：证据取自当前对话的命令、测试、日志、文件:行号或用户确认；推断必须标「未验证」，不能写成已确认根因/);
  assert.match(gotchasSkill, /无合格内容：说「没有可沉淀的坑」，不写 journal，不凑条目/);
  assert.match(gotchasSkill, /`node \.trail\/trail\.mjs recall "<关键词>"` 搜标题与根因；已有同一条不重复贴/);
  assert.match(gotchasSkill, /只追加\*\*到 `\.trail\/journal\/YYYY-MM\.md`/);
  assert.match(gotchasSkill, /按条目日期取月；缺就创建，新文件带 `# Trail Journal · YYYY-MM` 标题/);
  assert.match(gotchasSkill, /不改不删旧条目；与前文空一行，结尾留换行/);
  assert.match(gotchasSkill, /每条六项：标题、现象\/触发、根因、解决、下次避免、证据/);
  assert.match(gotchasSkill, /## YYYY-MM-DD · gotcha · <标题>/);
  for (const field of ['现象/触发', '根因', '解决', '下次避免', '证据']) {
    assert.match(gotchasSkill, new RegExp(`^- ${field}：`, 'm'), `trail-gotchas 缺固定字段：${field}`);
  }
  assert.match(gotchasSkill, /不抄对话原文或整段日志；不写密钥\/token\/cookie\/密码\/隐私/);
  assert.match(gotchasSkill, /证据只留最短脱敏摘录，不能脱敏就不写/);
  assert.match(gotchasSkill, /不改任务状态，不手改 `NOW\.md`，不运行 `trail close`/);
  assert.match(gotchasSkill, /不 `git commit`、不自动提交/);
  assert.match(gotchasSkill, /不自动晋升到 README\/AGENTS\/规范/);
  assert.match(gotchasSkill, /报告写入路径、每条标题与未验证点；提交\/晋升由用户决定/);
  const gotchasCommand = read('.zcode', 'commands', 'trail-gotchas.md');
  const gotchasCmdFm = parseFrontmatter(gotchasCommand).data;
  assert.match(String(gotchasCmdFm.description || ''), /trail-gotchas/);
  assert.ok(gotchasCmdFm['argument-hint'], 'trail-gotchas 命令缺 argument-hint');
  assert.match(gotchasCommand, /加载并执行技能 `trail-gotchas`，然后处理下面的请求：/);
  assert.match(gotchasCommand, /\$ARGUMENTS/);
  assert.ok(bytesOf(gotchasCommand) < 500, `trail-gotchas 命令应保持薄入口：${bytesOf(gotchasCommand)} bytes`);
  assert.doesNotMatch(gotchasCommand, /## YYYY-MM-DD · gotcha/);

  const build = skillText['trail-build'];
  const check = skillText['trail-check'];
  const think = skillText['trail-think'];
  const finishSkill = skillText['trail-finish'];
  const reviewSkill = skillText['trail-review'];
  const reviewer = read('.agents', 'skills', 'trail-check', 'references', 'reviewer.md');
  const resume = skillText['trail-resume'];
  const debug = skillText['trail-debug'];
  assert.match(think, /纯规则讨论不建任务/);
  assert.match(think, /普通直接做（见 AGENTS）/);
  assert.match(think, /用户确认\/更正长期规则时按 AGENTS 立即写入文档\/INDEX/);
  assert.match(think, /description: "用户要计划\/建 Trail 任务/);
  assert.doesNotMatch(think, /description: "要加功能、改行为/);
  // A4/A8：不再推荐脏树优先 worktree；显式高级选项与空 checks 提醒。
  assert.doesNotMatch(think, /脏树优先/);
  assert.match(think, /`--worktree` 是显式高级选项/);
  assert.match(think, /从 HEAD 建独立工作树/);
  assert.match(think, /之后在该目录工作，不自动合并或清理/);
  assert.match(think, /工作区已有活跃任务或要并行时用 `--worktree`（Trail 自己调 Git 建目录\/分支，不依赖宿主工具；合并后主工作树 `cleanup`）/);
  assert.match(think, /`config\.checks` 为空时 `new` 会警告/);
  assert.match(think, /先配置检查命令或临时 `trail verify --cmd "\.\.\."`/);
  // B7：think 也不无条件先跑 resume。
  assert.match(think, /需要上次上下文且本轮无续接卡时运行 `node \.trail\/trail\.mjs resume`（只读）/);
  assert.match(think, /之后运行 `trail next` 或按 `trail-continue` 推进/);
  assert.match(think, /`--note` 必填非空/);

  assert.match(build, /description: "开始或继续已批准的 Trail 任务时用/);
  assert.match(check, /description: "有活跃 Trail 任务、实现完成时用/);
  assert.match(finishSkill, /description: "有活跃 Trail 任务、检查通过并准备收尾时用/);
  const resumeFm = parseFrontmatter(resume).data;
  assert.deepEqual(Object.keys(resumeFm).sort(), ['description', 'name'], 'trail-resume frontmatter 只能有 name + description');
  assert.match(String(resumeFm.description || ''), /上次做到哪/);
  assert.doesNotMatch(String(resumeFm.description || ''), /继续|接着做|推进下一步/, 'trail-resume description 不应再以续接为触发词');
  assert.match(resume, /只读复述/);
  assert.match(resume, /不自动推进/);
  assert.match(resume, /只读运行|只读、只复述/);
  assert.match(resume, /不加载阶段技能/);
  assert.match(resume, /把 `state\.next` 只当人读备注/);
  assert.match(resume, /其他活跃任务只列清单位置/);
  assert.doesNotMatch(resume, /继续|接着做|推进下一步/, 'trail-resume 正文不再承接续接触发');
  assert.doesNotMatch(resume, /trail-(?:build|check|finish|review|continue)/, 'trail-resume 正文不再分派阶段技能');
  assert.doesNotMatch(resume, /按状态走|派 build 子代理|派 check 子代理|确认后按状态/);
  assert.doesNotMatch(resume, /description: "新会话或/);
  assert.match(resume, /普通请求默认直接做（见 AGENTS）/);
  assert.doesNotMatch(resume, /触发：新会话开始/);
  assert.match(resume, /项目规则先看 `\.trail\/INDEX\.md` 的入口/);
  assert.match(resume, /无活跃任务看最近归档摘要与 journal/);
  const resumeCommand = read('.zcode', 'commands', 'trail-resume.md');
  assert.match(resumeCommand, /加载并执行技能 `trail-resume`/);
  assert.doesNotMatch(parseFrontmatter(resumeCommand).data.description, /继续|接着做|推进下一步/, 'ZCode trail-resume 薄命令不应再以续接为触发词');

  // B1：build/check/review 是 worker 入口；主代理派发与循环规则回到 trail-continue。
  for (const [name, text] of [['build', build], ['check', check], ['review', reviewSkill]]) {
    assert.match(text, /^主代理有子代理时按 `trail-continue` 派发，不自己执行；无子代理时主代理以同样角色执行；worker 不再派生/m, `${name} 缺 worker 入口声明`);
    assert.doesNotMatch(text, /必须派发独立|主 agent 必须派|派 build 子代理|重新派 check|主 agent 派 build/, `${name} 不应保留主 agent 派发规则`);
  }
  // worker 执行纪律留在 build。
  assert.match(build, /先全仓搜[^\n]*调用方和现有测试/);
  assert.match(build, /rg -n "<符号>"/);
  assert.doesNotMatch(build, /-- src tests/);
  assert.match(build, /每个命中的既有测试先打开、先跑/);
  assert.match(build, /不在批准范围[^\n]*改调用方保留旧行为/);
  assert.match(build, /确需改旧测试预期须记 decisions 并获用户批准/);
  assert.match(build, /失败测试[^\n]*（红）[^\n]*再改到绿/);
  assert.match(build, /全量配置检查走 `trail verify`/);
  assert.match(build, /收口 verify 前先 typecheck/);
  assert.match(build, /--quiet/);
  assert.match(build, /最小可观察接缝（纯函数\/公共接口）/);
  assert.match(build, /不绑 DOM 或第三方组件内部/);
  assert.match(build, /同一测试\/断言连续 3 次修不过就停，不再叠补丁；先查测试是否绑实现细节，简化测试或换最小可观察接缝，或交证据/);
  assert.match(build, /按项目布局调整/);
  assert.match(build, /approved_scope/);
  assert.match(build, /check\.md`\/`review\.md` 回执/);
  assert.match(build, /不加载 `trail-check`、不写 `check\.md`\/`review\.md`、不跑最终 `trail verify`、不提交/);
  assert.match(build, /结论、改动路径、阻塞项与建议下一步交回主 agent/);
  // AC-4/AC-12：build 只改代码 + 写 progress；不运行主会话命令、不设会话变量。
  assert.match(build, /只改代码\/测试并写 `progress\.md`/);
  assert.match(build, /`checkpoint`\/`verify`\/`approve`\/`close`\/`review --prepare` 由主会话执行/);
  assert.match(build, /worker 不运行、不改任务状态\/证据、不写回执、不 `claim --takeover`、不设父会话或他人 `TRAIL_SESSION_ID`/);
  assert.match(build, /修 bug 的 RED 由主会话修复前执行 `trail verify --red --cmd "<复现命令>"`/);
  assert.match(build, /build 不改批准文档、不绕过/);
  assert.match(debug, /同一测试\/断言连续 3 次修不过就停\*\*：先查是否绑实现细节，简化测试\/换接缝，或交已确认证据、排除的假设、怀疑的架构问题，不叠补丁/);
  assert.match(debug, /最小可观察接缝/);
  assert.match(debug, /不绑 DOM 内部/);
  // check 的验证、AC 与回执纪律。
  assert.match(check, /只读源码与测试，不改源码\/测试\/配置、不修代码，只写 `check\.md`/);
  assert.match(check, /失败写进报告返回主 agent，由 build 修复后重检/);
  assert.match(check, /某项失败即停（`--all` 看全部失败）/);
  assert.match(check, /先读对应日志[^\n]*完整 `trail verify` 一次/);
  assert.match(check, /trail-check` 机器回执/);
  assert.match(check, /更新到最新通过 Run/);
  assert.match(check, /目标测试（`--quiet`）/);
  assert.match(check, /旧调用方\/相邻入口/);
  assert.match(check, /写 check 复用已打印的摘要\/日志路径/);
  assert.match(check, /行号非必需/);
  assert.match(check, /`Verdict: pass` 只当：所有 AC pass\/waived、最新证据 pass 且绑定当前范围\/代码、回执指向最新 Run、无阻塞/);
  assert.match(check, /表格每行有具体证据（命令结果 \/ Run \/ 日志）/);
  assert.match(check, /残余风险、未修项\/后续不能空/);
  assert.match(check, /全过或未过都把结论、报告路径、阻塞项与建议下一步交回主 agent/);
  assert.match(check, /check 不切阶段、不派单/);
  // AC-4/AC-12：checker 不运行 review/verify 等命令；读主会话提供的证据；评审由主会话出包并派单。
  assert.match(check, /不运行 `trail verify`\/`trail review`\/`checkpoint`\/`approve`\/`close`，不 `claim --takeover`，不设父会话或他人 `TRAIL_SESSION_ID`/);
  assert.match(check, /`trail verify` 由主会话派发前执行/);
  assert.match(check, /读 `evidence\.md` 最新通过 Run（`evidenceRun`）与 `logs\/`/);
  assert.match(check, /\*\*不重复全量 verify\*\*/);
  assert.match(check, /RED 由主会话在 build 修复前 `trail verify --red --cmd "<复现命令>"` 记录；checker 不重做 RED\/GREEN，也不运行 verify/);
  assert.match(check, /评审由主会话 `trail review` 查询、`--prepare` 出包并派 reviewer；checker 不运行 review，不写 `review\.md`\/`review-pack\.md`/);
  assert.match(check, /评审由主会话 `trail review` 查询、`--prepare` 出包并派 reviewer/);
  assert.match(check, /check 不自己派 reviewer、不写 `review\.md`，也不代写回执/);
  assert.match(check, /评审未通过或回执过期只报告/);
  // reviewer 与 review worker：只写 review.md、回执格式与边界。
  assert.match(reviewSkill, /只读、不改代码、不 commit\/push、不跑重型构建；只写任务目录 `review\.md`/);
  assert.match(reviewSkill, /不改 `review-pack\.md` 目标字段/);
  assert.match(reviewSkill, /必须在 `review\.md` 审查者与结论注明「主 agent 降级审查（非独立）」/);
  assert.match(reviewSkill, /`结论: pass \| pass-with-notes \| changes-required`/);
  assert.match(reviewSkill, /\[未关闭\] Blocker:`\/`\[未关闭\] Major:/);
  assert.match(reviewSkill, /trail-review` 机器回执/);
  assert.match(reviewSkill, /scopeFingerprint`\/`codeFingerprint`\/`evidenceRun`/);
  assert.match(reviewSkill, /旧目标与回执失效/);
  assert.match(reviewSkill, /scoped 复审并替换回执/);
  assert.match(reviewSkill, /绑定只证明状态关联，不证明身份或已独立/);
  assert.match(reviewSkill, /主会话 `trail review --prepare` 出包后交干净 reviewer，不代写报告/);
  assert.match(reviewSkill, /门禁只校验格式、结论、未关闭项与状态绑定，不校验作者/);
  assert.match(reviewSkill, /不运行 `trail verify`\/`checkpoint`\/`approve`\/`close`\/`claim --takeover`，不设会话变量/);
  assert.doesNotMatch(reviewSkill, /派干净上下文|派 build 修|重跑 `trail verify`/);
  assert.match(reviewer, /只写任务目录 `review\.md`/);
  assert.match(reviewer, /主 agent 降级审查（非独立）/);
  assert.match(reviewer, /结论: pass \| pass-with-notes \| changes-required/);
  assert.match(reviewer, /\[未关闭\] Blocker:/);
  assert.match(reviewer, /\[未关闭\] Major:/);
  assert.match(reviewer, /\[未关闭\] Minor:/);
  assert.match(reviewer, /trail-review/);
  assert.match(reviewer, /scopeFingerprint/);
  assert.match(reviewer, /绑定只证明状态关联，不代表身份认证/);
  assert.match(reviewer, /评审包由主会话 `trail review --prepare` 生成，不代写本报告/);
  assert.match(reviewer, /不运行 `trail verify`\/`checkpoint`\/`approve`\/`close`\/`claim --takeover`，不设父会话或他人 `TRAIL_SESSION_ID`/);
  assert.match(reviewer, /也不证明已独立/);

  // A2/A5：finish 明确知识路径外文件重验；continue 的漏 checkpoint 恢复见上。
  assert.match(finishSkill, /默认 `knowledgePaths` 不含 `AGENTS\.md`/);
  assert.match(finishSkill, /知识路径外文件（含 `AGENTS\.md`、技能、模板、代码、配置或测试）后，先重新 `trail verify` 并更新 `check\.md` 回执/);
  assert.match(finishSkill, /评审过的再 `trail review --prepare` 后 scoped 复审/);
  assert.match(finishSkill, /旧批准重批/);
  assert.match(finishSkill, /--force --reason/);
  assert.match(finishSkill, /不证明身份/);
  assert.match(finishSkill, /字段名可加粗/);
  assert.match(finishSkill, /worktree 收尾后合并分支，再在主工作树 `trail cleanup`（`--dry-run` 先看）清理已归档且已合入的 Trail worktree/);

  const readme = read('README.md');
  assert.match(readme, /status: superseded/);
  assert.match(readme, /superseded_by: docs\/current\.md/);
  assert.match(readme, /最多跟 5 跳/);
  assert.match(readme, /已取代关系异常/);
  assert.match(readme, /达到 `--limit` 上限/);
  assert.match(readme, /默认直接做，重流程按需/);
  assert.match(readme, /即使当轮说“先别写代码”或“只分析差距”/);
  assert.match(readme, /trail close/);
  assert.match(readme, /trail-finish/);
  assert.match(readme, /不会从 `package\.json` 自动识别/);
  assert.match(readme, /主 agent 降级审查（非独立）/);
  assert.match(readme, /10 个共享技能/);
  assert.match(readme, /10 个技能/);
  assert.doesNotMatch(readme, /9 个(?:共享)?技能/, 'README 仍有 9 个技能计数残留');
  assert.match(readme, /`trail-continue`/);
  assert.match(readme, /\/trail-continue/);
  assert.match(readme, /继续 \/ 接着做 \/ 推进下一步/);
  assert.match(readme, /`trail next` 只读|只读[^\n]*`trail next`/);
  assert.match(readme, /不用 `state\.next` 路由（`state\.next` 只是人读备注）/);
  assert.match(readme, /每次阶段交接后再运行只读 `trail next`/);
  assert.match(readme, /无活跃任务、未批准、阻塞或缺信息、需改批准范围\/契约\/数据\/权限、收尾提交前、同一判定无新产出地重复/);
  assert.match(readme, /`trail-resume`[^\n]*只读复述续接卡/);
  assert.match(readme, /不负责路由或自动推进/);
  assert.match(readme, /没有活跃任务时，`trail-continue` 不接管普通请求，也不新建任务/);
  assert.match(readme, /手动用 `trail-gotchas`[^\n]*回顾当前对话/);
  assert.match(readme, /不要求活跃任务或 check/);
  assert.match(readme, /不自动提交或晋升/);
  // B1/B2/B3/B7 + A1/A2/A4/A7 的 README 同步。
  assert.match(readme, /主 agent 只读 `trail-think`、`trail-continue`、`trail-finish`/);
  assert.match(readme, /只传任务 id、角色、技能路径、阶段\/返工类型与任务文件路径/);
  assert.match(readme, /不传主会话推理/);
  assert.match(readme, /只收回结论、改动或报告路径、阻塞项与建议下一步/);
  assert.match(readme, /当轮面包屑已带机器建议/);
  assert.match(readme, /没有当轮面包屑（当前宿主没有输出 hook 或被禁用）/);
  assert.match(readme, /不输出决策、坑、journal、仓库或项目知识/);
  assert.match(readme, /短空闲卡/);
  assert.match(readme, /含机器建议 `action`、截断的 `reason`、是否需要人与人读备注/);
  assert.match(readme, /不再要求先运行 `next`/);
  assert.match(readme, /需要上次任务上下文[^\n]*且本轮还没有续接卡[^\n]*才运行 `node \.trail\/trail\.mjs resume`/);
  assert.match(readme, /LF 规范哈希/);
  assert.match(readme, /旧清单里的原始 LF\/CRLF 字节哈希仍被识别/);
  assert.match(readme, /正常重装是升级而不是冲突/);
  assert.match(readme, /不被归一化/);
  assert.match(readme, /`\.gitattributes`/);
  assert.match(readme, /收尾整理时：只改任务记录和 `knowledgePaths` 内的知识文档不影响代码指纹/);
  assert.match(readme, /改了知识路径外的文件（含 `AGENTS\.md`、技能、模板、代码、配置或测试）后要先重新 `trail verify`/);
  assert.match(readme, /`--note` 必填且去除首尾空白后非空/);
  assert.match(readme, /仅以「无」开头但不是明确否定的句子（如「无法验证这些决策」）仍被拒/);
  assert.match(readme, /journal-entry 的字段名允许用 `\*\*加粗\*\*`/);
  assert.match(readme, /`trail new` 创建成功后会再警告一次空的 `checks`/);
  assert.match(readme, /`--worktree` 是显式高级选项/);
  assert.match(readme, /主根运行 `next` \/ `resume`、自动 hook 与 `NOW\.md` 会发现所有已注册工作区（主工作树、`\.trail\/worktrees\/\*` 与 Git 已注册的其他 worktree）里的活跃任务并标出会话归属与目录/);
  assert.match(readme, /同一工作区已有活跃任务时 `new` 与 `close --quick` 被拒绝，`new` 会给出可直接照抄的 `--worktree` 命令/);
  assert.match(readme, /本会话任务在别的 worktree 时给切换指针/);
  assert.match(readme, /不把别的会话任务当作本会话当前任务/);
  assert.match(readme, /无本会话任务且当前工作区空闲时 `next` 返回 `idle` 并说明其他活跃任务/);
  assert.match(readme, /`TRAIL_SESSION_ID`（显式覆盖）> `DSH_SESSION_ID` > `ZCODE_SESSION_ID` > `CODEX_THREAD_ID` > `CLAUDE_CODE_SESSION_ID` > `CLAUDE_SESSION_ID`/);
  assert.match(readme, /\*\*由 Trail 自己调用 Git\*\* 从 HEAD 在 `\.trail\/worktrees\/<slug>` 创建独立 worktree 与 `trail\/<slug>` 分支，不依赖当前 agent 工具内置的 worktree 能力/);
  assert.match(readme, /`trail claim <id> --takeover`/);
  assert.match(readme, /`\.trail\/\.gitattributes` 让 `journal\/\*\.md` 走 `merge=union`/);
  assert.match(readme, /`trail cleanup`（`--dry-run` 只列出）安全清理 Trail 自建 worktree/);
  assert.match(readme, /不提供强制删除/);
  assert.match(readme, /没有文件锁或操作系统级互斥/);
  // AC-4/AC-12：README 写清主会话唯一写状态/证据、worker 边界、单写者与真正换会话 takeover。
  assert.match(readme, /worker（builder \/ checker \/ reviewer 子代理）不写任务状态与证据/);
  assert.match(readme, /`checkpoint`、`verify`、`approve`、`review --prepare`、`close` 由与用户对话、持有任务的主会话执行/);
  assert.match(readme, /worker 不设置或伪造父会话\/他人的 `TRAIL_SESSION_ID`，也不 `claim --takeover`/);
  assert.match(readme, /真正换会话的主会话仍可 `claim --takeover`/);
  assert.match(readme, /同一任务同一时刻只允许一个写阶段 worker/);

  // AC-7：README 写清 12 个宿主、安装选择、每宿主 hook 方式/事件/信任步骤、会话表与未实测边界。
  for (const phrase of [
    '12 个宿主',
    '`--dsh`',
    '`--codex`',
    '`--claude-code`',
    '`--kimi`',
    '没有默认宿主',
    '`--no-hooks`',
    '`--no-zcode-hooks`',
    'Claude Code',
    'Codex',
    'OpenCode',
    'Trae',
    'CodeBuddy',
    'Qoder',
    'MiniMax Code',
    'Pi',
    'Oh My Pi',
    'Kimi Code',
    'DSH',
    'ZCode',
    '`.claude/rules/trail.md`',
    '`.claude/settings.json`',
    '`.codex/hooks.json`',
    '`.trae/hooks.json`',
    '`.codebuddy/settings.json`',
    '`.qoder/settings.json`',
    '`.minimax/hooks.json`',
    '`.pi/extensions/trail/index.ts`',
    '`.omp/extensions/trail/index.ts`',
    '`.opencode/plugins/trail/index.js`',
    'SessionStart',
    'UserPromptSubmit',
    'before_agent_start',
    '`context`',
    '`CODEX_THREAD_ID`',
    '`CLAUDE_CODE_SESSION_ID`',
    '不写宿主的用户级配置',
    '未在真实宿主进程内实测',
    '不支持 V1',
    'DSH 与 Kimi Code 没有项目级 hook',
  ]) {
    assert.ok(readme.includes(phrase), `README 缺宿主/自动 hook 文档：${phrase}`);
  }
  assert.doesNotMatch(readme, /DSH 没有文件式 hook|DSH 没有文本钩子|ZCode 钩子与/, 'README 不应保留 DSH/ZCode 排他措辞');

  const agentsDoc = read('AGENTS.md');
  assert.match(agentsDoc, /10 个共享技能（think \/ build \/ check \/ finish \/ continue \/ resume \/ recall \/ review \/ debug \/ gotchas）/);
  assert.match(agentsDoc, /有子代理能力时主 agent 只读 think\/continue\/finish/);
  assert.doesNotMatch(agentsDoc, /DSH 无文本钩子|Claude 兼容变量/, '根 AGENTS.md 的 Trail 路由块应为宿主无关措辞');
  for (const doc of [agentsDoc, readme, snippet]) {
    for (const route of ['trail-continue', '/trail-continue', 'trail next', 'trail-resume']) assert.ok(doc.includes(route), `用户入口文档缺少 ${route}`);
    for (const trigger of ['继续', '接着做', '推进下一步']) assert.ok(doc.includes(trigger), `用户入口文档缺少触发词 ${trigger}`);
    assert.match(doc, /无活跃任务、未批准、阻塞或缺信息、需改批准范围\/契约\/数据\/权限、收尾提交前、同一判定无新产出地重复/, '用户入口文档缺少完整的续接停点');
  }
  const installSource = read('install.mjs');
  assert.match(installSource, /共享的 10 个技能/);
  assert.match(installSource, /'trail-continue'/);
  assert.match(installSource, /'trail-gotchas'/);
  for (const [name, doc] of [['README.md', readme], ['AGENTS.md', agentsDoc], ['install.mjs', installSource], ['.trail/templates/AGENTS.snippet.md', snippet]]) {
    assert.doesNotMatch(doc, /[89]\s*个(?:共享)?技能|[89]\s*个目录包/, `${name} 还有旧技能计数残留`);
  }

  const help = helpText();
  assert.match(help, /共享技能 10 个：think \/ build \/ check \/ finish \/ continue \/ resume \/ recall \/ review \/ debug \/ gotchas/);
  assert.match(help, /trail-continue（各宿主的同名技能入口，支持 \/trail-continue）/);
  assert.match(help, /继续 \/ 接着做 \/ 推进下一步/);
  assert.match(help, /当轮面包屑已带机器建议/);
  assert.match(help, /运行只读 trail next/);
  assert.match(help, /有子代理能力时，主 agent 只读 trail-think \/ trail-continue \/ trail-finish/);
  assert.match(help, /按 next 派发独立 builder \/ checker \/ reviewer/);
  assert.match(help, /只传任务 id、角色、技能路径、阶段\/返工类型与任务文件路径/);
  assert.match(help, /收回结论、改动\/报告路径、阻塞项与建议下一步/);
  assert.match(help, /无子代理能力时主 agent 加载并执行对应阶段技能/);
  assert.match(help, /每次阶段交接后/);
  assert.match(help, /无活跃任务、未批准、阻塞或缺信息、需改批准范围\/契约\/数据\/权限、收尾提交前、同一判定无新产出地重复/);
  assert.match(help, /trail next 只读，不用 state\.next 路由（它只是人读备注）/);
  assert.match(help, /trail-resume 只读复述，不自动推进/);
  assert.match(help, /需要上次任务上下文且本轮没有续接卡（当前宿主无输出 hook，或卡片被截断）时才运行 trail resume；没有东西可读时不重复读/);
  assert.match(help, /宿主与自动 hook（12 个：/);
  assert.match(help, /TRAIL_SESSION_ID（显式）> DSH_SESSION_ID > ZCODE_SESSION_ID > CODEX_THREAD_ID > CLAUDE_CODE_SESSION_ID > CLAUDE_SESSION_ID/);
  assert.match(help, /--no-hooks 跳过全部自动 hook/);
  // AC-4/AC-12：--help 也写明主会话唯一写状态/证据、worker 边界与单写者。
  assert.match(help, /主会话是唯一写状态与证据的会话/);
  assert.match(help, /checkpoint、verify、approve、review --prepare、close 由主会话执行/);
  assert.match(help, /worker 只改代码并写自己的报告/);
  assert.match(help, /不改任务状态与证据、不写回执、\s*\n?\s*不 claim --takeover、不设父会话或他人 TRAIL_SESSION_ID/);
  assert.match(help, /同一任务同一时刻只允许一个写阶段 worker/);
  assert.match(help, /修 bug 的 RED 由主会话在修复前记录/);
  // 新的宿主开关：共享帮助、两份安装帮助与两份文档都说明规范开关与无默认行为，不再推荐 --host。
  assert.match(help, /trail init --<宿主> 用规范开关选择一个或多个宿主/);
  assert.match(help, /没有默认宿主/);
  assert.match(help, /--dsh \/ --zcode \/ --claude-code \/ --codex \/ --opencode \/ --trae \/ --codebuddy \/ --qoder \/ --minimax \/ --pi \/ --omp \/ --kimi/);
  assert.match(help, /不接受 --host <id>、宿主别名开关或位置参数/);
  assert.doesNotMatch(help, /--host <id> 可重复/, '共享帮助不应再推荐 --host');
  assert.doesNotMatch(help, /首次安装未指定 = dsh \+ zcode/, '共享帮助不应再宣称默认 dsh + zcode');
  const installHelp = runNode([path.join(KIT, 'install.mjs'), '--help']).stdout;
  assert.match(installHelp, /trail init --dsh\b/);
  assert.match(installHelp, /trail init --codex\b/);
  assert.match(installHelp, /trail init --dsh --codex/);
  assert.match(installHelp, /宿主开关（12 个规范 id，可任意组合）/);
  assert.match(installHelp, /--dsh \/ --zcode \/ --claude-code \/ --codex \/ --opencode \/ --trae \/ --codebuddy \/ --qoder \/ --minimax \/ --pi \/ --omp \/ --kimi/);
  assert.match(installHelp, /没有默认宿主|宿主开关；可重复\/组合/);
  assert.match(installHelp, /首次全部不勾选/);
  assert.match(installHelp, /退出码 2/);
  assert.match(installHelp, /不接受 --host <id>、宿主别名开关或位置参数/);
  assert.doesNotMatch(installHelp, /默认 dsh \+ zcode|默认勾选 dsh|--host <id>\[,<id>\.\.\.\]|支持别名）：/);
  assert.match(installHelp, /--no-hooks/);
  assert.match(installHelp, /--dsh \/ --zcode \/ --claude-code \/ --codex \/ --opencode \/ --trae \/ --codebuddy \/ --qoder \/ --minimax \/ --pi \/ --omp \/ --kimi/);
  assert.match(installHelp, /DSH 与 Kimi Code 无项目级 hook/);
  assert.doesNotMatch(installHelp, /两宿主共享/);
  const binHelp = runNode([path.join(KIT, 'bin', 'trail.mjs'), '--help']).stdout;
  assert.match(binHelp, /trail init --<宿主>/);
  assert.match(binHelp, /trail init --dsh\b/);
  assert.match(binHelp, /trail init --codex\b/);
  assert.match(binHelp, /--dsh --zcode --claude-code --codex --opencode --trae/);
  assert.match(binHelp, /--codebuddy --qoder --minimax --pi --omp --kimi/);
  assert.match(binHelp, /没有默认宿主/);
  assert.match(binHelp, /首次全部不勾选/);
  assert.match(binHelp, /退出码 2/);
  assert.match(binHelp, /不接受 --host <id>、宿主别名开关/);
  assert.doesNotMatch(binHelp, /默认 dsh \+ zcode|默认勾选 dsh|(?:用|或) --host|--host <id> 选择宿主/);
  assert.match(binHelp, /--no-hooks/);
  // init 成功自动登记面板索引：README、两份 --help、项目内帮助与安装页口径一致，旧「不写用户主目录」收窄为不改宿主的用户级配置。
  for (const [label, text] of [
    ['README', readme],
    ['install --help', installHelp],
    ['bin --help', binHelp],
    ['helpText', help],
  ]) {
    assert.match(text, /panel-repos\.json/, `${label} 应说明面板索引文件`);
    assert.match(text, /主工作树根/, `${label} 应说明登记的是主工作树根`);
    assert.match(text, /宿主的用户级配置/, `${label} 应把「不写用户主目录」收窄为不改宿主的用户级配置`);
  }
  const gettingStarted = read('docs', 'guide', 'getting-started.md');
  assert.doesNotMatch(readme, /安装器不会修改 `~\/\.claude`[^\n]*用户主目录配置/, 'README 不应保留安装器不写任何用户主目录的旧口径');
  assert.ok(!readme.includes('安装器不改任何用户主目录'), 'README 不应再宣称安装器不改任何用户主目录');
  assert.match(readme, /trail init[^\n]*自动[^\n]*登记[^\n]*面板索引|自动把目标仓库的主工作树根登记到面板索引/, 'README 应说明 init 成功后自动登记面板索引');
  assert.match(readme, /缺失|损坏[^\n]*不覆盖/, 'README 应说明索引损坏时不覆盖');
  assert.match(gettingStarted, /panel-repos\.json/, 'getting-started 应说明面板索引');
  assert.match(gettingStarted, /主工作树根/, 'getting-started 应说明登记主工作树根');
  assert.match(gettingStarted, /宿主的用户级配置/, 'getting-started 应把旧口径收窄');
  assert.match(gettingStarted, /子目录或 linked worktree|linked worktree 或子目录/, 'getting-started 应说明 --target 支持子目录/worktree');
  const guidePanel = read('docs', 'guide', 'panel.md');
  assert.match(guidePanel, /trail init[^\n]*自动[^\n]*登记/, 'panel.md 应说明 init 自动登记');
  assert.match(guidePanel, /主工作树根/, 'panel.md 应说明登记主工作树根');
  assert.match(guidePanel, /不覆盖/, 'panel.md 应说明损坏索引不覆盖');
  const guideLimitations = read('docs', 'guide', 'limitations.md');
  assert.match(guideLimitations, /panel-repos\.json/, 'limitations 应说明唯一写入的索引');
  assert.match(guideLimitations, /宿主的用户级配置/, 'limitations 应把旧口径收窄');
  assert.ok(!guideLimitations.includes('安装器不会修改 `~/.claude`、`~/.codex`、`~/.kimi-code` 等用户主目录配置'), 'limitations 不应保留旧口径');
  const guideUsage = read('docs', 'guide', 'usage.md');
  assert.match(guideUsage, /宿主的用户级配置/, 'usage 应把旧口径收窄');
  // 评审返工：--check 与 --uninstall 互斥，--uninstall / --update 不属于 init；规范 --zcode / --dsh 保留既有 hooks 语义。
  assert.ok(!helpText().includes('安装器不改用户主目录配置'), '项目内帮助不应保留旧「不改用户主目录」口径');
  assert.ok(!installHelp.includes('安装器不改任何用户主目录配置'), '安装帮助不应保留旧「不改任何用户主目录」口径');
  assert.match(help, /--uninstall \/ --update 不属于 trail init/);
  assert.match(help, /仍自动合并目标已有的非 Trail ZCode hooks/);
  assert.match(help, /只给 --dsh 而不给 --zcode 时跳过 ZCode hooks/);
  assert.match(installHelp, /不能与 --uninstall 同时用/);
  assert.match(installHelp, /--uninstall \/ --update 不在 --init 下使用/);
  assert.match(installHelp, /规范 --zcode（含 --dsh --zcode）会自动合并/);
  assert.match(installHelp, /只给 --dsh 而不给 --zcode 时也会跳过/);
  assert.match(binHelp, /--uninstall \/ --update 不属于 trail init/);
  assert.match(binHelp, /仍自动合并目标已有的非 Trail ZCode hooks/);
  assert.match(binHelp, /只给 --dsh/);
  for (const [label, doc] of [
    ['README', readme],
    ['getting-started', gettingStarted],
  ]) {
    assert.match(doc, /没有默认宿主|首次安装全部不勾选/, `${label} 应说明没有默认宿主`);
    assert.match(doc, /退出码 2/, `${label} 应说明非交互无宿主开关时退出 2`);
    assert.match(doc, /--dsh --codex/, `${label} 应给出组合开关示例`);
    assert.doesNotMatch(doc, /默认 dsh \+ zcode|默认勾选 `dsh`|仍默认 `dsh`|仍按默认|\|--host/, `${label} 不应再宣称默认 dsh + zcode 或推荐 --host 作为 init 参数`);
    assert.doesNotMatch(doc, /trail init --host/, `${label} 不应再给出 --host 安装示例`);
    assert.doesNotMatch(doc, /trail --init(?![`\w])/, `${label} 不应再推荐 --init 入口别名`);
    assert.match(doc, /仍自动合并目标已有的非 Trail ZCode hooks/, `${label} 应说明规范 --zcode 自动合并的既有语义`);
    assert.match(doc, /不属于 `trail init`/, `${label} 应说明 --uninstall / --update 不属于 init`);
    assert.match(doc, /`--check` 只读检查，不能与 `--uninstall` 同时用/, `${label} 应说明 --check 与 --uninstall 互斥`);
  }
  assert.match(help, /不自动批准 brief、不自动新建任务、不自动提交/);
  assert.match(help, /收尾提交前须用户当轮明确同意/);
  assert.match(help, /builder 报告完成而 next 仍是 trail-build 时，主 agent 核对 progress\/磁盘成果齐全后才补 checkpoint --stage check 并重判/);
  assert.match(help, /main agent|主 agent/);
  assert.match(help, /approve \[id\] --note "用户原话"/);
  assert.match(help, /--note 必填且去空白后非空/);
  assert.match(help, /config\.checks 为空时警告但不阻止/);
  assert.match(help, /发现所有已注册 worktree（git worktree list；不可用时回退 \.trail\/worktrees\/\*）/);
  assert.match(help, /本会话任务在别的 worktree 时给切换指针（blocked）；本工作区任务由其他会话持有或归属未知时返回 blocked 并给出 claim --takeover 或 --worktree 的具体提示（目录\/分支由 Trail 调用 Git 创建，不依赖宿主工具）/);
  assert.match(help, /claim \[id\] \[--takeover\]/);
  assert.match(help, /cleanup \[--dry-run\] \[slug\.\.\.\]/);
  assert.match(help, /先 git worktree remove（不带 --force）再 git branch -d trail\/<slug>/);
  assert.match(help, /--hook 为紧凑版（无活跃任务时只给短空闲摘要）/);

  // 绑定契约：批准/检查/评审对应当前范围、代码与最新通过证据 Run；读命令不签章；只证明状态关联。
  for (const phrase of ['approved_scope', '<!-- trail-check {"evidenceRun": N} -->', 'review-pack.md', 'trail-review', '旧任务与降级', '不证明是谁批准或评审']) {
    assert.ok(readme.includes(phrase), `README 缺绑定说明：${phrase}`);
  }
  for (const phrase of ['批准绑定范围', '检查绑定最新证据', '评审绑定明确目标', '旧活动任务缺 approved_scope', '读命令不代写回执', '不证明真实身份']) {
    assert.ok(helpText().includes(phrase), `--help 缺绑定说明：${phrase}`);
  }
  // M2：普通 review 一律只读（不再"首次需要评审自动出包"），只有 --prepare 写入且仍检查归属。
  assert.match(readme, /普通 `trail review`、`trail next`、`trail resume` 一律只读：不出新目标、不补回执、不写 `review-pack\.md` 或 `review\.md`，也不因任务归属拒绝；只有显式 `trail review --prepare` 才写入（仍检查任务归属）/, 'README 应说明普通 review 一律只读、只有 --prepare 写入并检查归属');
  assert.match(readme, /\| `review \[--prepare\]` \| 默认只读：查看评审要求、结论与绑定状态，不写 `review-pack\.md` \/ `review\.md`，也不因任务归属拒绝；`--prepare` 是唯一写入口/, 'README 命令表应说明 review 默认只读、--prepare 唯一写入口');
  assert.match(helpText(), /默认只读：显示评审要求\/结论\/绑定状态，不写 review-pack\.md 或 review\.md，也不因任务归属拒绝（任何会话可查询）/, '--help 应说明 review 默认只读且不检查归属');
  assert.match(helpText(), /--prepare：唯一写入口；[^\n]*仍检查任务归属/, '--help 应说明 --prepare 仍检查任务归属');
  assert.doesNotMatch(readme, /首次需要评审且尚无 `review\.md` 时自动出包|首次缺 `review\.md` 时普通 `trail review` 也会出包/, 'README 不应再声称普通 review 自动出包');
  // M4/M6/M1/M5 的 README 与 help 同步。
  assert.match(readme, /`--worktree` 是显式高级选项：由 Trail 自己调用 Git 从 HEAD 在 `\.trail\/worktrees\/<slug>\/` 建独立 worktree\/分支（不依赖宿主工具的 worktree 能力），不读取也不要求主工作区干净/, 'README 应说明 --worktree 从 HEAD 开始、不要求工作区干净');
  assert.match(readme, /`--allow-dirty` 只适用于普通 `new`，与 `--worktree` 不能同用/, 'README 应说明 --allow-dirty 只适用于普通 new');
  assert.match(readme, /从 linked worktree 再 `--worktree` 会被拒绝并提示到主工作树创建/, 'README 应说明嵌套 worktree 被拒');
  assert.match(helpText(), /--worktree：[^\n]*不读取也不要求主工作区干净/, '--help 应说明 --worktree 不要求工作区干净');
  assert.match(helpText(), /从 linked worktree 再 --worktree 会被拒绝，请到主工作树创建/, '--help 应说明嵌套 worktree 被拒');
  assert.match(readme, /本地 CLI 版本从安装来源读取/, 'README 应说明本地版本读取来源');
  assert.match(readme, /自举仓库（存在 `package\.json` 且 `\.trail` 在包内）取 `package\.json` 的 `version`；安装到别的项目后取 `\.trail\/\.install-manifest\.json` 的 `kitVersion`/, 'README 应说明版本来源两个布局');
  assert.match(readme, /两者都读不到时显示「版本未知」/, 'README 应说明读不到版本时显示未知');
  assert.match(readme, /归档重命名失败（例如目标被占用）时，任务目录留在 `\.trail\/tasks\/`、`state\.md` 不写成 archived\/done、不写 journal 也不提交，修复占用后可直接重试 `trail close`/, 'README 应说明 close 归档失败回滚');
  assert.match(readme, /`trail merge <slug> --status \[--json\]`[^\n]*最近一条记录已完成（`merged`）且属于别的 slug 时，查询未完成 slug 不报错/, 'README 应说明 status 对已完成别 slug 的只读查询');
  assert.match(readme, /把冻结的基线检查清单与合并后配置的 `checks` 按名字合并成一份候选清单：同名检查只执行一次/, 'README 应说明合并候选检查去重');
  // M1：主 --help 的合并说明与 README / merge --help 一致，写清候选阶段按名字合并、同名只执行一次，不再说「完整重跑」两套检查。
  assert.match(help, /按名字合并[^\n]*同名检查只执行一次/, '--help 应说明候选检查按名字合并、同名检查只执行一次');
  assert.match(help, /新增检查只覆盖合并后配置/, '--help 应说明新增检查只覆盖合并后配置');
  assert.doesNotMatch(help, /合并后完整重跑冻结基线清单与合并后配置检查/, '--help 不应再声称合并后完整重跑冻结基线清单与合并后配置检查');
  // M1：全局 bin --help 的 merge 段与主 --help 同口径，写清候选检查按名字合并、同名只执行一次，不再说「完整重跑」。
  assert.match(binHelp, /按名字合并[^\n]*同名检查只执行一次/, 'bin --help 应说明候选检查按名字合并、同名检查只执行一次');
  assert.match(binHelp, /新增检查只覆盖合并后配置/, 'bin --help 应说明新增检查只覆盖合并后配置');
  assert.doesNotMatch(binHelp, /完整重跑\s*冻结基线/, 'bin --help 不应再声称完整重跑冻结基线与合并后配置检查');
  assert.match(readme, /每项检查同时记录实际 `cmd` 与生效 `timeoutMs`/, 'README 应说明 evidence 记录 cmd/timeoutMs');
  assert.match(readme, /超时终止整个子进程树（Windows `taskkill \/T`，类 Unix 进程组）/, 'README 应说明超时终止进程树');
  assert.match(think, /approved_scope/);
  assert.match(continueSkill, /approved_scope/);
  assert.match(reviewer, /trail-review/);
  assert.match(reviewer, /scopeFingerprint/);
  const checkTpl = read('.trail', 'templates', 'check.md');
  assert.match(checkTpl, /trail-check 机器回执/);
  const reviewTpl = read('.trail', 'templates', 'review.md');
  assert.match(reviewTpl, /trail-review 机器回执/);
  assert.doesNotMatch(reviewTpl, /<!--\s*trail-review(?![-\w])/, 'review 模板不能代写 reviewer 回执');
  assert.match(snippet, /硬门绑定当前范围与证据，读命令不签章/);

  // ZCode 三个子代理定义：name 与文件名一致，reviewer 输出契约与 review.md 一致。
  for (const name of ['trail-builder', 'trail-checker', 'trail-reviewer']) {
    const text = read('.zcode', 'agents', `${name}.md`);
    const { data } = parseFrontmatter(text);
    assert.equal(data.name, name);
    assert.ok(data.description);
  }
  const zreviewer = read('.zcode', 'agents', 'trail-reviewer.md');
  assert.match(zreviewer, /结论: pass \| pass-with-notes \| changes-required/);
  assert.match(zreviewer, /\[未关闭\] Blocker:/);
  assert.match(zreviewer, /\[未关闭\] Major:/);
  assert.match(zreviewer, /\[未关闭\] Minor:/);
  assert.doesNotMatch(zreviewer, /approve \/ needs-fix \/ reject/);

  const voice = read('.trail', 'templates', 'voice.md');
  assert.ok(bytesOf(voice) <= 3000, `voice 模板回涨：${bytesOf(voice)} bytes > 3000；原则留在 voice.md，例子放 voice-examples.md`);
  for (const phrase of [
    '先给结论，再给理由和依据',
    '默认读者没有上下文',
    '说人话，少造词',
    '短是删废话，不是删信息',
    '事实、判断、未验证分开写',
    '不替我拍板',
    '中文为主，一段一件事',
    '标题写结论或名词短语',
    '写文档时的底线',
    '未批准不改代码',
    'AC 必须可观察、可验证',
    'voice-examples.md',
    '写完后自检',
  ]) {
    assert.ok(voice.includes(phrase), `voice 模板缺少硬规则/关键约定：${phrase}`);
  }
  assert.doesNotMatch(voice, /\*\*好例（journal）\*\*/, 'voice 模板不内嵌长对照例，例子放 voice-examples.md');

  const voiceExamples = read('.trail', 'templates', 'voice-examples.md');
  for (const phrase of ['好例 / 反例', '过于简洁', '生造词和黑话', '废话太多', '把判断写成事实', '替用户拍板']) {
    assert.ok(voiceExamples.includes(phrase), `voice-examples 模板缺少：${phrase}`);
  }
  assert.ok((voiceExamples.match(/- 反例：/g) || []).length >= 3, 'voice-examples 至少 3 组反例');
  assert.ok((voiceExamples.match(/- 好例：/g) || []).length >= 3, 'voice-examples 至少 3 组好例');
  assert.match(voiceExamples, /配合 \[voice\.md\]\(voice\.md\) 读/);
});

test('trail-think 先按前沿收敛再写 brief，分档加压且不绕过批准', () => {
  const think = read('.agents', 'skills', 'trail-think', 'SKILL.md');
  const voiceTpl = read('.trail', 'templates', 'voice.md');
  const voice = read('.trail', 'voice.md');
  const briefTpl = read('.trail', 'templates', 'brief.md');
  const readme = read('README.md');

  // AC-1：先列决策清单，按前沿分轮（编号/推荐答案/代价），答后重算，前沿为空且无默默假设才写 brief。
  assert.match(think, /列决策清单/);
  assert.match(think, /前沿＝前提已定的独立问题：一轮问完，每题编号、推荐答案、代价，让「是」＝接受推荐/);
  assert.match(think, /依赖未决的下一轮；答后重算/);
  assert.match(think, /前沿为空且无默默假设才写 brief/);
  assert.doesNotMatch(think, /一次一个|一次只(?:问)?一个/, 'trail-think 不应再要求一次只问一个');

  // AC-2：事实自己查（难查只读子代理且不阻塞），只问用户决定，不制造问题。
  assert.match(think, /仓库事实自己查/);
  assert.match(think, /难查派只读子代理查、worker 不派生，不等它先问其余/);
  assert.match(think, /只问影响范围\/验收\/风险的用户决定，不制造问题/);

  // AC-4：「你定/直接做」保留授权但显式列关键假设；摘要固定露出五类内容；批准仍要用户给且记原话。
  assert.match(think, /「你定\/直接做」：保留授权，摘要\/brief 显式列替你定的关键假设/);
  assert.match(think, /不可逆、数据\/权限、对外契约仍确认/);
  assert.match(think, /一页摘要必含：关键决定（用户定的\/推荐被接受的）、关键假设、范围、AC、风险/);
  assert.match(think, /停等用户下轮批准，不自动批准/);
  assert.match(think, /approve <id> --note "<用户原话>"/);
  assert.match(think, /`--note` 必填非空/);

  // AC-5：三档差异 + 普通直接做不受影响。
  assert.match(think, /普通直接做（见 AGENTS）和 Quick 不问/);
  assert.match(think, /纯规则讨论不建任务/);
  assert.match(think, /Standard 只对影响范围\/AC\/风险\/UX 用户决定跑 1–2 轮前沿/);
  assert.match(think, /Deep 做完整决策树＋「所有 AC 通过，用户仍可能拒绝吗」压力测试/);
  // 评审返工：压缩后仍保留关键操作提示（Quick、活跃任务、脏树、brief 固定段、voice 自检）。
  assert.match(think, /Quick 不问（小修 `close --quick`）/);
  assert.match(think, /有活跃任务先继续/);
  assert.match(think, /脏树先 commit\/stash 或 `--allow-dirty`/);
  assert.match(think, /写 `brief\.md`：固定段、删占位、AC 可验证、不写实现；按 voice 自检/);
  assert.match(think, /Deep 加 design\/plan/);

  // AC-3：voice 的提问规则（模板与仓库实际 voice 都要改）；不再一次一个。
  for (const text of [voiceTpl, voice]) {
    assert.match(text, /只问真正影响范围、验收或风险、仓库又答不了的问题/);
    assert.match(text, /按前沿（前提已定、彼此独立的问题）分轮，独立问题成组一轮问完，依赖未决答案的留到下一轮/);
    assert.match(text, /每题带编号、推荐答案和代价/);
    assert.doesNotMatch(text, /一次一个/);
    // 评审返工：「你定/直接做」只授权定方案，批准仍要下一轮明确给出并记原话。
    assert.doesNotMatch(text, /我说「直接做」也算批准/, 'voice 不应把「直接做」当成已批准');
    assert.match(text, /我说「你定\/直接做」只授权定方案，brief 要列关键假设/);
    assert.match(text, /批准仍要我在下一轮明确给出并记入 `trail approve --note`/);
  }
  const openSection = briefTpl.split('## 开放问题')[1]?.split('\n## ')[0] || '';
  assert.ok(openSection, 'brief 模板缺开放问题段');
  assert.match(openSection, /只写明确延后且不影响本次验收的项/);
  assert.match(openSection, /请批准时阻塞问题必须为零/);
  assert.doesNotMatch(openSection, /待填写；没有就写「无」/);

  // 用户可见变化同步到 README。
  assert.match(readme, /按「前沿」（前提已定、彼此独立的问题）分轮/);
  assert.match(readme, /「所有 AC 通过，用户仍可能拒绝吗」/);
  assert.match(readme, /阻塞问题为零/);
  assert.match(readme, /不会自动批准/);
});

test('改名无残留：旧技能/命令/阶段名不再出现在受管文档与源码', () => {
  const files = [
    'README.md',
    'AGENTS.md',
    'install.mjs',
    '.trail/trail.mjs',
    '.trail/zcode-hook.mjs',
    '.trail/lib/commands.mjs',
    '.trail/lib/constants.mjs',
    '.trail/lib/resume.mjs',
    '.trail/lib/store.mjs',
    '.trail/templates/AGENTS.snippet.md',
    '.trail/templates/check.md',
    '.trail/templates/review.md',
    '.trail/templates/journal-entry.md',
    ...SKILL_NAMES.map((n) => `.agents/skills/${n}/SKILL.md`),
    '.agents/skills/trail-check/references/reviewer.md',
    ...fs.readdirSync(path.join(KIT, '.zcode', 'commands')).map((f) => `.zcode/commands/${f}`),
    ...fs.readdirSync(path.join(KIT, '.zcode', 'agents')).map((f) => `.zcode/agents/${f}`),
  ];
  for (const f of files) {
    const text = read(...f.split('/'));
    assert.doesNotMatch(text, /trail-wrap|trail finish|--stage wrap|stage=check\/wrap|cmdFinish|detectChecks/, `${f} 仍有旧名`);
  }
  assert.equal(fs.existsSync(path.join(KIT, '.agents', 'skills', 'trail-wrap')), false);
  assert.equal(fs.existsSync(path.join(KIT, '.zcode', 'commands', 'trail-wrap.md')), false);
  assert.ok(fs.existsSync(path.join(KIT, '.agents', 'skills', 'trail-finish', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(KIT, '.zcode', 'commands', 'trail-finish.md')));
});
