import fs from 'node:fs';
import path from 'node:path';
import {
  exists,
  readText,
  localIso,
  clip,
  stripHtmlComments,
  rel,
} from './util.mjs';
import {
  trailPaths,
  readConfig,
  listActiveTaskLocations,
  latestArchivedTask,
  readLatestEvidence,
  readEvidenceLog,
  scopeFingerprint,
  readJournalEntries,
  parseLogEntries,
  parseJournalEntry,
  isExplicitNoneLine,
  extractSection,
  progressSummary,
} from './store.mjs';
import {
  resolveSession,
  sessionLabel,
  ownerLabel,
  ownerAllowsWrite,
  ownerBelongsTo,
} from './session.mjs';
import { computeFingerprints, findCommitForTask, getBranch, changedFiles, withGitReadCache } from './git.mjs';
import { evaluateNext } from './next.mjs';

function readIfExists(file) {
  return exists(file) ? readText(file) : '';
}

function briefWhy(task) {
  const text = readIfExists(path.join(task.dir, 'brief.md'));
  const sec = extractSection(text, /^##\s+.*(为什么|背景|Why)/i);
  const cleaned = stripHtmlComments(sec)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('>'))
    .join(' ');
  return clip(cleaned, 220);
}

export function evidenceStatus(root, task, config) {
  const log = readEvidenceLog(root, task.dir);
  const ev = log.latest;
  if (log.latestError) return { ev: null, state: 'invalid', label: `最近验证记录无法确认（${clip(log.latestError, 80)}），需重新 trail verify` };
  if (!ev) return { ev: null, state: 'none', label: '未验证（没有 evidence）' };
  if (ev.result === 'red') return { ev, state: 'failed', label: 'RED 基线已记录（预期失败，修后需重新 verify 得 GREEN）' };
  if (ev.result !== 'pass') return { ev, state: 'failed', label: `最近验证未通过（${ev.result}）` };
  if (!task.active) return { ev, state: 'archived', label: '归档时验证 pass' };
  let fp;
  try {
    fp = computeFingerprints(root, config);
  } catch (err) {
    return { ev, state: 'unknown', label: `无法计算当前指纹：${err.message}` };
  }
  if (ev.codeFingerprint && ev.codeFingerprint !== fp.codeFingerprint) {
    return { ev, state: 'stale', label: '证据已过期（验证后代码/配置/测试有改动，需重新 trail verify）', fp };
  }
  const scope = scopeFingerprint(task);
  if (scope.ok) {
    if (typeof ev.scopeFingerprint !== 'string' || !ev.scopeFingerprint) {
      return { ev, state: 'stale', label: '证据缺当前范围摘要（旧版证据，不能用于当前检查；需重新 trail verify）', fp };
    }
    if (ev.scopeFingerprint !== scope.value) {
      return { ev, state: 'stale', label: '证据已过期（批准范围已变化，需重新 trail verify 并更新检查与评审）', fp };
    }
  }
  if (ev.fingerprint && fp.fingerprint && ev.fingerprint !== fp.fingerprint) {
    return { ev, state: 'fresh-docs', label: '证据有效（验证后仅知识文档变化）', fp };
  }
  return { ev, state: 'fresh', label: '证据有效（与当前代码一致）', fp };
}

function commitLine(root, id) {
  const c = findCommitForTask(root, id);
  if (!c) return '未找到含任务 ID 的提交（可能 --no-commit 或尚未提交）';
  return `${c.short} · ${c.subject}`;
}

/** 只在渲染层去掉决策/坑原文行首的列表符；parseLogEntries 仍返回原文。 */
function stripListBullet(line) {
  return String(line ?? '').replace(/^\s*[-*]\s+/, '');
}

function taskSection(root, task, config, { hook, active }) {
  const lines = [];
  const label = active ? '当前任务' : '上次完成';
  lines.push(`## ${label}`);
  lines.push(`- ${task.id} · ${task.title}`);
  lines.push(`- 档位：${task.tier} · 阶段：${task.stage}${active ? '' : ' · 已完成'}${active && task.status === 'blocked' ? ' · 阻塞' : ''}`);
  const why = briefWhy(task);
  if (why) lines.push(`- 为什么：${why}`);
  if (active) {
    lines.push(`- 人读备注（state.next）：${task.next || '（未填写；看 state.md / brief.md）'}`);
    if (task.blockers) lines.push(`- 阻塞/未决：${clip(task.blockers, 160)}`);
    if (task.approvedAt) {
      const note = task.state.approved_note ? `（${clip(task.state.approved_note, 60)}）` : '';
      lines.push(`- 批准：${task.approvedAt}${note}`);
    } else {
      lines.push('- 批准：尚未批准（实现前需用户明确同意，再运行 trail approve）');
    }
    const es = evidenceStatus(root, task, config);
    lines.push(`- 最近验证：${es.label}${es.ev && es.ev.at ? ` · ${es.ev.at}` : ''}`);
    if (!hook) {
      const prog = progressSummary(task.dir, 5);
      if (prog.length) {
        lines.push('- 执行台账：');
        for (const p of prog) lines.push(`  - ${clip(p, 180)}`);
      }
    }
  } else {
    lines.push(`- 完成：${task.finishedAt || '—'} · 归档 \`${rel(root, task.dir)}\``);
    const ev = readLatestEvidence(root, task.dir);
    lines.push(`- 归档时验证：${ev ? `${ev.result}（${ev.at || '—'}）` : '无记录'}`);
    if (!hook) {
      const next = archivedNextStep(root, task);
      if (next) lines.push(`- 下一步（归档时记录，可能已过期）：${next}`);
    }
  }
  lines.push(`- 提交：${commitLine(root, task.id)}`);
  const decisions = parseLogEntries(readIfExists(path.join(task.dir, 'decisions.md')), 'D');
  const pitfalls = parseLogEntries(readIfExists(path.join(task.dir, 'pitfalls.md')), 'P');
  const maxD = hook ? 2 : 4;
  const maxP = hook ? 2 : 4;
  const itemLen = hook ? 120 : 200;
  lines.push('- 关键决策：');
  if (decisions.length === 0) lines.push('  - 无（或未记录；看 decisions.md）');
  else for (const d of decisions.slice(0, maxD)) lines.push(`  - ${clip(stripListBullet(d), itemLen)}`);
  if (decisions.length > maxD) lines.push(`  - …另 ${decisions.length - maxD} 条见 decisions.md`);
  lines.push('- 已知坑：');
  if (pitfalls.length === 0) lines.push('  - 无（或未记录；看 pitfalls.md）');
  else for (const p of pitfalls.slice(0, maxP)) lines.push(`  - ${clip(stripListBullet(p), itemLen)}`);
  if (pitfalls.length > maxP) lines.push(`  - …另 ${pitfalls.length - maxP} 条见 pitfalls.md`);
  lines.push(`- 入口：\`${rel(root, path.join(task.dir, active ? 'brief.md' : 'state.md'))}\`${active ? `（state.md 在 \`${rel(root, path.join(task.dir, 'state.md'))}\`）` : ''}`);
  return lines;
}

/**
 * 归档任务收尾时写下的「下一步」：只读 journal-entry.md 的原字段，
 * 值为空或明确写「无」时不显示；截断保留一行。旧归档没有该字段就跳过。
 */
function archivedNextStep(root, task) {
  const text = readIfExists(path.join(task.dir, 'journal-entry.md'));
  if (!text) return '';
  const { fields } = parseJournalEntry(text);
  const raw = String(fields['下一步'] || '').trim();
  if (!raw) return '';
  const plain = raw.replace(/^[-*]\s+/, '').trim();
  if (isExplicitNoneLine(plain)) return '';
  return clip(plain, 200);
}

/** 本会话拥有的任务在别的工作区：只渲染标题、id、阶段、owner、目录和入口，不算证据指纹。 */
function remoteTaskSection(loc, session) {
  const t = loc.task;
  const lines = [];
  lines.push('## 当前任务（其他工作区）');
  lines.push(`- ${t.id} · ${t.title}`);
  lines.push(`- 档位：${t.tier} · 阶段：${t.stage}`);
  lines.push(`- 归属：${ownerLabel(loc.ownerInfo, session)}（${sessionLabel(session)}）`);
  lines.push(`- 目录：\`${loc.path}\`（\`${loc.root}\`）；请 cd "${loc.root}" 后运行命令，主根不代它判定或计算指纹`);
  lines.push(`- 入口：\`${path.join(loc.root, '.trail', 'tasks', t.id, 'brief.md')}\`（state.md 在 \`${path.join(loc.root, '.trail', 'tasks', t.id, 'state.md')}\`）`);
  return lines;
}

function otherHint(loc, session) {
  if (ownerBelongsTo(loc.ownerInfo, session)) return '本会话拥有它，但当前工作区不在这里：切过去推进。';
  if (loc.ownerInfo.state === 'invalid') return '归属文件损坏（归属未知）：修复该文件，或设置 TRAIL_SESSION_ID 后 claim --takeover。';
  if (loc.ownerInfo.state === 'owned') {
    return session
      ? '由其他会话持有；要接管请切到该目录运行 trail claim <id> --takeover。'
      : '当前未识别会话不能写它；设置 TRAIL_SESSION_ID 后可切到该目录 claim。';
  }
  return '未认领：切到该目录后写命令会自动登记归属（需已识别会话）。';
}

function otherTasksSection(others, session, { hook }) {
  if (others.length === 0) return [];
  const allRemote = others.every((l) => !l.isCurrent);
  const lines = [`## ${allRemote ? '其他工作区活跃任务' : '其他活跃任务'}`];
  lines.push('- 以下任务不属于当前会话的当前任务，只列位置与归属，不当作推进对象：');
  for (const loc of others) {
    const t = loc.task;
    const where = loc.isCurrent ? '当前工作区' : `其他工作区 \`${loc.path}\``;
    lines.push(`- ${t.id} · ${clip(t.title, 80)}（${t.tier} · ${t.stage}）· 归属：${ownerLabel(loc.ownerInfo, session)} · ${where}`);
    if (hook) {
      lines.push(`  - 切换：cd "${loc.root}" 后运行 next / resume`);
    } else {
      lines.push(`  - 下一步（人读备注）：${t.next || '—'}${t.blockers ? ` · 阻塞：${clip(t.blockers, 120)}` : ''}`);
      lines.push(`  - 目录 \`${loc.path}\`（\`${loc.root}\`）：cd "${loc.root}" 后运行 \`node .trail/trail.mjs next\` / \`resume\`；${otherHint(loc, session)}`);
    }
  }
  return lines;
}

function nextSection(advice, { hook }) {
  if (hook) {
    const human = advice.needsHuman ? '需要人' : '无需人';
    const consent = advice.commitConsentRequired ? ' · 收尾提交须用户同意' : '';
    return ['## 下一步', `- 下一步：${advice.action} · ${human}${consent} · ${clip(advice.reason, 160)}`];
  }
  return [
    '## 下一步（trail next）',
    `- 下一步：${advice.action}`,
    `- 原因：${advice.reason}`,
    `- 需要人：${advice.needsHuman ? '是' : '否'} · 收尾提交需用户同意：${advice.commitConsentRequired ? '是' : '否'}`,
  ];
}

function sessionLine(session, { hook }) {
  if (session) {
    return hook
      ? `> 会话：${sessionLabel(session)}`
      : `> 会话：${sessionLabel(session)}（匿名哈希短标签；原始会话 ID 不落盘）`;
  }
  return hook
    ? '> 未识别会话：设置 TRAIL_SESSION_ID 可启用会话归属。'
    : '> 未识别会话：设置 TRAIL_SESSION_ID 可启用会话归属与跨 worktree 并行（不填时一工作区一活跃任务、不写归属）。';
}

function repoSection(root, { hook }) {
  let branch = '(unknown)';
  let files = [];
  try {
    branch = getBranch(root);
    files = changedFiles(root);
  } catch {
    /* ignore */
  }
  if (hook) {
    return [`## 仓库`, `- 分支 ${branch} · 未提交改动 ${files.length} 个文件`];
  }
  const lines = ['## 仓库', `- 分支：${branch} · 未提交改动：${files.length} 个文件`];
  if (files.length > 0) {
    const show = files.slice(0, 8).join('、');
    lines.push(`- ${show}${files.length > 8 ? ` …另 ${files.length - 8} 个` : ''}`);
  }
  return lines;
}

function journalSection(root, { hook }) {
  const limit = hook ? 1 : 2;
  const entries = readJournalEntries(root, limit);
  if (entries.length === 0) return [];
  const lines = ['## 最近 journal'];
  for (const e of entries) {
    if (hook) {
      lines.push(`- ${e.heading}（\`${e.file}\`）`);
    } else {
      lines.push(`### ${e.heading}`);
      const body = e.text.replace(/^## .*\r?\n?/, '').trim();
      lines.push(body.length > 900 ? `${body.slice(0, 900).trimEnd()}…` : body);
      lines.push('');
    }
  }
  return lines;
}

/**
 * ZCode SessionStart 在没有活跃任务、但有历史时的短空闲卡。
 * 只给下一步、上次归档任务与提交、完整 resume 入口；不带决策、坑、journal、仓库或项目知识。
 */
function buildHookIdleCard(root, lastArchived, advice, maxChars, session) {
  const human = advice.needsHuman ? '需要人' : '无需人';
  const consent = advice.commitConsentRequired ? ' · 收尾提交须用户同意' : '';
  const lines = [];
  lines.push(`# Trail 续接卡 · ${localIso()}`);
  lines.push('');
  lines.push(sessionLine(session, { hook: true }));
  lines.push('');
  lines.push('## 下一步');
  lines.push(`- 下一步：${advice.action} · ${human}${consent} · ${clip(advice.reason, 160)}`);
  lines.push('');
  lines.push('## 上次完成');
  if (lastArchived) {
    lines.push(`- ${lastArchived.id} · ${lastArchived.title} · ${lastArchived.finishedAt || '—'} · 归档 \`${rel(root, lastArchived.dir)}\``);
    lines.push(`- 提交：${commitLine(root, lastArchived.id)}`);
  } else {
    lines.push('- 无归档任务（最近可能只有 Quick 记录）。');
  }
  lines.push('');
  lines.push('- 详情运行 `node .trail/trail.mjs resume`（只读）；自动卡不展开决策、坑、journal、仓库或项目知识。');
  let text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 24).trimEnd()}…\n（完整：trail resume）`;
  return text;
}

/**
 * 生成续接卡（只读）。
 * @param {string} root
 * @param {{hook?: boolean, maxChars?: number}} opts
 */
export function buildResume(root, { hook = false, maxChars = hook ? 2000 : 2400 } = {}) {
  return withGitReadCache(() => buildResumeInner(root, { hook, maxChars }));
}

function buildResumeInner(root, { hook, maxChars }) {
  const config = readConfig(root);
  const session = resolveSession();
  const locs = listActiveTaskLocations(root);
  const lastArchived = latestArchivedTask(root);
  const advice = evaluateNext(root, { config, session });

  // 仅 hook 紧凑卡：没有任何活跃任务但有历史时只给短空闲卡；没有任何历史仍静默。
  if (hook && locs.all.length === 0) {
    if (!lastArchived && readJournalEntries(root, 1).length === 0) return '';
    return buildHookIdleCard(root, lastArchived, advice, maxChars, session);
  }

  // 任务选择：本工作区可写任务优先；否则本会话在别的工作区拥有的唯一任务；否则没有当前任务。
  const localWritable = locs.current.filter((l) => ownerAllowsWrite(l.ownerInfo, session));
  const owned = locs.all.filter((l) => ownerBelongsTo(l.ownerInfo, session));
  let primary = null;
  let primaryKind = null;
  if (localWritable.length > 0) {
    primary = localWritable[0];
    primaryKind = 'local';
  } else if (owned.length === 1) {
    primary = owned[0];
    primaryKind = owned[0].isCurrent ? 'local' : 'remote';
  }
  const others = primary ? locs.all.filter((l) => !(l.root === primary.root && l.task.id === primary.task.id)) : locs.all;

  const lines = [];
  lines.push(`# Trail 续接卡 · ${localIso()}`);
  lines.push('');
  lines.push(sessionLine(session, { hook }));
  lines.push('');
  lines.push(...nextSection(advice, { hook }));
  lines.push('');
  if (hook && (advice.action === 'blocked' || advice.action === 'idle') && locs.all.length > 0) {
    const localOccupied = localWritable.length === 0 && locs.current.length > 0;
    const shortHint = localOccupied
      ? '接管用 trail claim <id> --takeover；并行新任务用 --worktree（Trail 调 Git 建目录/分支，不依赖宿主工具）。'
      : '进入对应目录用 cd；并行新任务用 --worktree（Trail 调 Git 建目录/分支，不依赖宿主工具），接管用 trail claim <id> --takeover。';
    lines.push(`- 提示：${shortHint}`);
    lines.push('');
  }
  const indexPath = trailPaths(root).index;
  if (exists(indexPath)) {
    lines.push('## 项目知识');
    lines.push(`- 现行规则/知识入口：\`${rel(root, indexPath)}\`；查旧规则用 \`trail recall "<词>"\`。`);
    lines.push('');
  }

  if (primaryKind === 'local' && primary) {
    lines.push(...taskSection(root, primary.task, config, { hook, active: true }));
    if (localWritable.length > 1) {
      lines.push('');
      lines.push(
        `> 当前工作区另有 ${localWritable.length - 1} 个可写活跃任务：${localWritable
          .slice(1)
          .map((l) => l.task.id)
          .join('、')}（记录矛盾：一个工作区只允许一个活跃任务，请人确认保留哪个）`,
      );
    }
    lines.push('');
    if (!hook) {
      const js = journalSection(root, { hook, active: true });
      if (js.length) {
        lines.push(...js);
        lines.push('');
      }
    }
    if (others.length > 0) {
      lines.push(...otherTasksSection(others, session, { hook }));
      lines.push('');
    }
    lines.push(...repoSection(root, { hook }));
  } else if (primaryKind === 'remote' && primary) {
    lines.push(...remoteTaskSection(primary, session));
    lines.push('');
    if (others.length > 0) {
      lines.push(...otherTasksSection(others, session, { hook }));
      lines.push('');
    }
    lines.push(...repoSection(root, { hook }));
  } else if (others.length > 0) {
    // 没有当前会话的当前任务：只列其他活跃任务与位置/归属，不当作当前任务建议，也不展示上次任务卡。
    lines.push(...otherTasksSection(others, session, { hook }));
    if (!hook) {
      lines.push('');
      lines.push(...repoSection(root, { hook }));
    }
  } else if (lastArchived) {
    lines.push(...taskSection(root, lastArchived, config, { hook, active: false }));
    lines.push('');
    lines.push(...journalSection(root, { hook, active: false }));
    if (readJournalEntries(root, 1).length > 0) lines.push('');
    lines.push(...repoSection(root, { hook }));
  } else if (readJournalEntries(root, 1).length > 0) {
    // 只有 Quick 记录（没有任务卷宗）时，也要把最近的 journal 带回来。
    lines.push('## 最近记录');
    lines.push('- 暂无归档任务；最近是 Quick 小修（只有 journal，没有任务卷宗）：');
    lines.push('');
    lines.push(...journalSection(root, { hook, active: false }));
    lines.push('');
    lines.push(...repoSection(root, { hook }));
  } else {
    lines.push('暂无 Trail 记录。');
    lines.push('');
    lines.push('- 新需求：说「用 trail-think 整理需求」，或直接描述要做什么。');
    lines.push('- 小修：直接改，然后 `node .trail/trail.mjs close --quick --title ... --why ... --what ... --verify ...`。');
    lines.push('');
    lines.push(...repoSection(root, { hook }));
  }

  if (!hook) {
    lines.push('');
    lines.push('> 本卡由 `trail resume` 只读生成，不改任何状态。深入读对应任务文件；要回查旧事用 `trail recall <词>`。');
  }

  let text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  if (hook && text.length > maxChars) {
    text = `${text.slice(0, maxChars - 24).trimEnd()}…\n（完整：trail resume）`;
  }
  return text;
}

/** 无活跃任务且无任何记录时，hook 不注入（返回空字符串）。 */
export function hasAnyTrailHistory(root) {
  return withGitReadCache(
    () =>
      listActiveTaskLocations(root).all.length > 0 ||
      latestArchivedTask(root) !== null ||
      readJournalEntries(root, 1).length > 0,
  );
}

/** UserPromptSubmit 的短面包屑：有活跃任务时输出，带动作、截断原因、提示与人读备注。 */
export function buildBreadcrumb(root) {
  return withGitReadCache(() => buildBreadcrumbInner(root));
}

function buildBreadcrumbInner(root) {
  const config = readConfig(root);
  const session = resolveSession();
  const locs = listActiveTaskLocations(root);
  if (locs.all.length === 0) return '';
  const advice = evaluateNext(root, { config, session });
  const localWritable = locs.current.filter((l) => ownerAllowsWrite(l.ownerInfo, session));
  const owned = locs.all.filter((l) => ownerBelongsTo(l.ownerInfo, session));
  let subject = '';
  let note = '';
  let hint = '';
  if (localWritable.length > 0) {
    const loc = localWritable[0];
    const t = loc.task;
    subject = `活跃任务 ${t.id}（${t.tier}/${t.stage}）：${clip(t.title, 60)}`;
    note = t.next ? `；人读备注（state.next）：${clip(t.next, 60)}` : '';
    const rest = locs.all.filter((l) => l !== loc);
    if (rest.length > 0) {
      note += `；另有活跃任务：${rest
        .map((l) => `${l.task.id}（目录 ${l.path}，${ownerLabel(l.ownerInfo, session)}）`)
        .join('、')}`;
    }
    if (localWritable.length > 1) {
      hint = '当前工作区有多个活跃任务，请人确认保留哪个；并行用 --worktree（Trail 调用 Git 建目录/分支，不依赖宿主工具）';
    }
  } else if (owned.length === 1) {
    const loc = owned[0];
    const t = loc.task;
    subject = `本会话任务 ${t.id}（${t.tier}/${t.stage}）：${clip(t.title, 60)}，在其他工作区目录 ${loc.path}`;
    hint = `请 cd "${loc.root}" 后运行 next/resume；主根不代它判定`;
  } else if (locs.all.length === 1) {
    const loc = locs.all[0];
    const t = loc.task;
    subject = `活跃任务 ${t.id}（${t.tier}/${t.stage}）：${clip(t.title, 60)}（${loc.isCurrent ? '当前工作区' : `目录 ${loc.path}`}，归属：${ownerLabel(loc.ownerInfo, session)}）`;
    hint = loc.isCurrent
      ? '接管用 claim <id> --takeover；并行新任务用 --worktree（Trail 调用 Git 建目录/分支，不依赖宿主工具）'
      : '请 cd 到该目录处理；并行新任务用 --worktree（Trail 调用 Git 建目录/分支，不依赖宿主工具）';
  } else {
    subject = `有 ${locs.all.length} 个活跃任务（不自动选）：${locs.all
      .map((l) => `${l.task.id}（目录 ${l.path}，${ownerLabel(l.ownerInfo, session)}）`)
      .join('、')}`;
    hint = 'cd 到对应目录处理或 claim --takeover；并行新任务用 --worktree（Trail 调用 Git 建目录/分支，不依赖宿主工具）';
  }
  return `[trail] ${subject}。建议：${advice.action}（${advice.needsHuman ? '需要人' : '无需人'}）：${clip(advice.reason, 150)}${hint ? `。提示：${hint}` : ''}${note}。需要上下文运行 resume。`;
}

export function journalFileExists(root) {
  return exists(trailPaths(root).journal);
}
