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
  listActiveTasks,
  listWorktreeActiveTasks,
  latestArchivedTask,
  readLatestEvidence,
  readEvidenceLog,
  scopeFingerprint,
  readJournalEntries,
  parseLogEntries,
  extractSection,
  progressSummary,
} from './store.mjs';
import { computeFingerprints, findCommitForTask, getBranch, changedFiles } from './git.mjs';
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

function journalSection(root, { hook, active }) {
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

function worktreeSection(root, worktrees, { hook }) {
  const lines = ['## worktree 活跃任务'];
  for (const w of worktrees) {
    const t = w.task;
    lines.push(`- ${t.id} · ${t.title}（${t.tier} · ${t.stage}）· 目录 \`${w.path}/\``);
    if (!hook) lines.push(`  - 下一步（人读备注）：${t.next || '—'}${t.blockers ? ` · 阻塞：${clip(t.blockers, 120)}` : ''}`);
    lines.push(`  - 请切换到该目录（\`cd "${w.root}"\`）再运行命令；主根不代它推进，也不代它计算范围或代码指纹。`);
  }
  return lines;
}

/**
 * ZCode SessionStart 在没有本地或 worktree 活跃任务、但有历史时的短空闲卡。
 * 只给下一步、上次归档任务与提交、完整 resume 入口；不带决策、坑、journal、仓库或项目知识。
 */
function buildHookIdleCard(root, lastArchived, advice, maxChars) {
  const human = advice.needsHuman ? '需要人' : '无需人';
  const consent = advice.commitConsentRequired ? ' · 收尾提交须用户同意' : '';
  const lines = [];
  lines.push(`# Trail 续接卡 · ${localIso()}`);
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
 * 生成续接卡。
 * @param {string} root
 * @param {{hook?: boolean, maxChars?: number}} opts
 */
export function buildResume(root, { hook = false, maxChars = hook ? 2000 : 2400 } = {}) {
  const config = readConfig(root);
  const active = listActiveTasks(root);
  const worktrees = listWorktreeActiveTasks(root);
  const lastArchived = latestArchivedTask(root);
  const advice = evaluateNext(root, { config });

  // 仅 hook 紧凑卡：没有本地或 worktree 活跃任务但有历史时只给短空闲卡；没有历史仍静默。
  if (hook && active.length === 0 && worktrees.length === 0) {
    if (!hasAnyTrailHistory(root)) return '';
    return buildHookIdleCard(root, lastArchived, advice, maxChars);
  }

  const lines = [];
  lines.push(`# Trail 续接卡 · ${localIso()}`);
  lines.push('');
  lines.push(...nextSection(advice, { hook }));
  lines.push('');
  const indexPath = trailPaths(root).index;
  if (exists(indexPath)) {
    lines.push('## 项目知识');
    lines.push(`- 现行规则/知识入口：\`${rel(root, indexPath)}\`；查旧规则用 \`trail recall "<词>"\`。`);
    lines.push('');
  }

  if (active.length > 0) {
    const primary = active[0];
    lines.push(...taskSection(root, primary, config, { hook, active: true }));
    if (active.length > 1) {
      lines.push('');
      lines.push(`> 另有 ${active.length - 1} 个活跃任务：${active.slice(1).map((t) => t.id).join('、')}（v1 建议一次只做一个）`);
    }
    lines.push('');
    if (!hook) {
      lines.push(...journalSection(root, { hook, active: true }));
      if (readJournalEntries(root, 1).length > 0) lines.push('');
    }
    if (worktrees.length > 0) {
      lines.push(...worktreeSection(root, worktrees, { hook }));
      lines.push('');
    }
    lines.push(...repoSection(root, { hook }));
  } else if (worktrees.length > 0) {
    // 主根没有本地活跃任务，但有 worktree 活跃任务：只给切换指针，不展示上一任务卡。
    lines.push(...worktreeSection(root, worktrees, { hook }));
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
  return (
    listActiveTasks(root).length > 0 ||
    listWorktreeActiveTasks(root).length > 0 ||
    latestArchivedTask(root) !== null ||
    readJournalEntries(root, 1).length > 0
  );
}

/** UserPromptSubmit 的短面包屑：有本地或 worktree 活跃任务时输出，带动作、截断原因与人读备注。 */
export function buildBreadcrumb(root) {
  const active = listActiveTasks(root);
  const worktrees = listWorktreeActiveTasks(root);
  if (active.length === 0 && worktrees.length === 0) return '';
  const advice = evaluateNext(root, { config: readConfig(root) });
  let subject;
  let note = '';
  if (active.length > 0) {
    const t = active[0];
    subject = `活跃任务 ${t.id}（${t.tier}/${t.stage}）：${clip(t.title, 60)}`;
    note = t.next ? `；人读备注（state.next）：${clip(t.next, 60)}` : '';
    if (worktrees.length > 0) note += `；另有 worktree 活跃任务：${worktrees.map((w) => `${w.task.id}（${w.path}）`).join('、')}`;
  } else if (worktrees.length === 1) {
    const w = worktrees[0];
    subject = `worktree 活跃任务 ${w.task.id}（${w.task.tier}/${w.task.stage}）：${clip(w.task.title, 60)}，目录 ${w.path}/`;
  } else {
    const refs = worktrees.map((w) => `${w.task.id}（${w.path}/）`).join('、');
    subject = `worktree 有 ${worktrees.length} 个活跃任务（不自动选）：${refs}`;
  }
  return `[trail] ${subject}。建议：${advice.action}（${advice.needsHuman ? '需要人' : '无需人'}）：${clip(advice.reason, 150)}${note}。需要上下文运行 resume。`;
}

export function journalFileExists(root) {
  return exists(trailPaths(root).journal);
}
