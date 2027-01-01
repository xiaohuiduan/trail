import path from 'node:path';
import { exists, readText, isPlaceholder, clip, fail } from './util.mjs';
import {
  readEvidenceLog,
  parseBriefAcs,
  parseCheck,
  parseReview,
  parseMachineLine,
  scopeFingerprint as computeScopeFingerprint,
  isFilledDoc,
} from './store.mjs';
import { changedFiles, computeFingerprints, git } from './git.mjs';

export function readTaskFile(task, name) {
  const f = path.join(task.dir, name);
  return exists(f) ? readText(f) : '';
}

export function normalizeCheck(raw, index) {
  if (typeof raw === 'string') return { name: `check-${index + 1}`, cmd: raw, timeoutMs: 600000 };
  if (!raw || typeof raw !== 'object' || !raw.cmd) fail(`.trail/config.json 的 checks[${index}] 需要 cmd 字符串`);
  return {
    name: String(raw.name || `check-${index + 1}`),
    cmd: String(raw.cmd),
    timeoutMs: Number(raw.timeoutMs || raw.timeout || 600000),
  };
}

function isTaskRecordPath(file) {
  const f = String(file || '').replace(/\\/g, '/');
  return (
    f.startsWith('.trail/tasks/') ||
    f.startsWith('.trail/archive/') ||
    f.startsWith('.trail/journal/') ||
    f === '.trail/NOW.md' ||
    f.startsWith('.trail/.tmp/') ||
    f.startsWith('.trail/worktrees/')
  );
}

export function reviewChangedFiles(root, task) {
  const files = new Set(changedFiles(root));
  const base = task && task.state && task.state.start_head ? String(task.state.start_head) : '';
  if (base) {
    const r = git(root, ['-c', 'core.quotePath=false', 'diff', '--name-only', base], { allowFailure: true });
    if (r.status === 0) {
      for (const f of String(r.stdout || '').split(/\r?\n/)) if (f.trim()) files.add(f.trim());
    }
  }
  return [...files].filter((f) => !isTaskRecordPath(f));
}

/** 与 trail review / close 共用的评审触发规则。 */
export function reviewRequirement(root, task, config) {
  const rv = config.review || {};
  const mode = String(rv.mode || 'auto').toLowerCase();
  if (mode === 'off') return { required: false, reason: 'config.review.mode=off' };
  if (task.tier === 'deep') return { required: true, reason: 'Deep 档必做独立评审' };
  if (mode === 'always') return { required: true, reason: 'config.review.mode=always' };
  const files = reviewChangedFiles(root, task);
  const threshold = Number.isFinite(Number(rv.standardFileThreshold)) ? Number(rv.standardFileThreshold) : 8;
  const patterns = Array.isArray(rv.riskPatterns) ? rv.riskPatterns : [];
  const risky = [];
  for (const f of files) {
    for (const p of patterns) {
      try {
        if (new RegExp(p, 'i').test(f)) {
          risky.push(f);
          break;
        }
      } catch {
        /* ignore bad pattern */
      }
    }
  }
  if (files.length > threshold) return { required: true, reason: `Standard 改动 ${files.length} 个文件 > 阈值 ${threshold}` };
  if (risky.length) return { required: true, reason: `Standard 命中风险路径：${risky.slice(0, 3).join('、')}${risky.length > 3 ? '…' : ''}` };
  return { required: false, reason: `Standard 改动 ${files.length} 个文件、未命中风险路径（阈值 ${threshold}）` };
}

/** 与 trail approve / next 共用：brief（Deep 还要 design/plan）是否足以请求批准。 */
export function approvalReadiness(task) {
  const errors = [];
  const brief = readTaskFile(task, 'brief.md');
  if (!brief || isPlaceholder(brief)) errors.push('brief.md 缺失或仍有 trail:placeholder 占位符（写完并删掉占位符）');
  else if (brief.includes('待填写')) errors.push('brief.md 里还有「待填写」提示未替换');
  const acs = parseBriefAcs(brief);
  if (acs.length === 0) errors.push('brief.md 的「验收（AC）」里没有 AC-n 验收项');
  if (task.tier === 'deep') {
    const design = readTaskFile(task, 'design.md');
    const plan = readTaskFile(task, 'plan.md');
    if (!isFilledDoc(design, 40)) errors.push('Deep 档需要先写完 design.md（含备选/取舍/回滚，不能是占位符）');
    if (!isFilledDoc(plan, 40)) errors.push('Deep 档需要先写完 plan.md（里程碑 + 验证命令 + 回滚点，不能是占位符）');
  }
  return { ready: errors.length === 0, errors, acs };
}

/**
 * 批准门：批准记录必须绑定当前范围摘要。
 * 归档任务不检查 approved_scope；活动旧任务缺字段或摘要不一致都不算已确认，不自动补写。
 */
export function approvalGate(task) {
  const scope = computeScopeFingerprint(task);
  const approvedScope = typeof task.approvedScope === 'string' && task.approvedScope ? task.approvedScope : null;
  const base = { scope, approvedScope, approvedAt: task.approvedAt || null };
  if (task.active === false) return { ...base, ok: true, state: 'archived', errors: [] };
  if (!task.approvedAt) {
    return {
      ...base,
      ok: false,
      state: 'missing',
      errors: ['尚未记录用户批准：用户同意简报后运行 trail approve（--force 可越过但留痕）'],
    };
  }
  if (!scope.ok) {
    return {
      ...base,
      ok: false,
      state: 'invalid',
      errors: [`批准范围无法确认：${scope.errors.join('；')}；修复 brief/design/plan 后请用户重新批准`],
    };
  }
  if (!approvedScope) {
    return {
      ...base,
      ok: false,
      state: 'unconfirmed',
      errors: [
        '批准尚未绑定当前范围（旧活动任务的 state.md 缺 approved_scope，不能按旧批准继续）；旧的检查与评审不能沿用；请用户重新确认后运行 trail approve --note "<用户原话>" 重新批准',
      ],
    };
  }
  if (approvedScope !== scope.value) {
    const files = task.tier === 'deep' ? 'brief.md、design.md、plan.md' : 'brief.md';
    return {
      ...base,
      ok: false,
      state: 'changed',
      errors: [
        `批准范围已变化：${files} 在 ${task.approvedAt} 批准后被修改，旧批准不再对应当前范围，旧的检查与评审不能沿用；请用户重新确认后运行 trail approve --note "<用户原话>" 重新批准`,
      ],
    };
  }
  return { ...base, ok: true, state: 'ok', errors: [] };
}

function isWeakEvidence(raw) {
  const t = String(raw ?? '').replace(/[*`]/g, '').trim();
  if (!t || t === '-' || t === '—' || t === '无') return true;
  if (t.includes('待填写') || t.includes('trail:placeholder')) return true;
  if (/^(pass|waived|fail|通过|豁免|失败)$/i.test(t)) return true;
  return t.length < 3;
}

/**
 * 证据分析（只读）：最新 Run 的结论、配置检查覆盖、当前代码指纹与范围摘要。
 * 一份证据只有绑定当前范围、当前代码指纹且覆盖全部配置检查才算可用于检查。
 */
export function analyzeEvidence(root, task, config, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const errors = [];
  const log = readEvidenceLog(root, task.dir);
  const ev = log.latest;
  const scope = computeScopeFingerprint(task);
  // 只读面板的跨仓库/归档评估：skipFingerprints 不计算当前工作树指纹；
  // skipScopeCheck 只用于归档快照（旧任务证据可能没有范围摘要）。
  // fingerprintState 允许调用方在同一工作区只计算一次当前指纹并复用。
  const skipFingerprints = Boolean(opts.skipFingerprints);
  const skipScopeCheck = Boolean(opts.skipScopeCheck);
  const skipConfigCoverage = Boolean(opts.skipConfigCoverage);
  let current = null;
  let fpError = null;
  if (!skipFingerprints) {
    const provided = opts.fingerprintState;
    if (provided && typeof provided === 'object') {
      current = provided.current || null;
      fpError = provided.error ? String(provided.error) : null;
    } else {
      try {
        current = computeFingerprints(root, config);
      } catch (err) {
        fpError = err.message || String(err);
      }
    }
  }
  if (log.latestError) errors.push(`evidence.md 最近一条验证记录无法确认（${log.latestError}）；重新运行 trail verify`);
  if (log.latestRunDuplicated) {
    errors.push(`evidence.md 最新 Run ${log.lastRun} 的编号与更早记录重复，无法确认哪条最新有效；重新运行 trail verify 会追加新的 Run 编号，之后再更新检查回执（历史里的旧重复不再阻断）`);
  }
  if (!ev && !log.latestError) {
    errors.push('没有验证证据：先运行 trail verify（或 trail verify --cmd "..."）');
  }
  if (ev) {
    if (ev.result !== 'pass') {
      errors.push(`最新一次 verify 的结果不是 pass（当前：${ev.result || '未知'}）；重新运行 trail verify 取通过证据`);
    }
    if (!skipConfigCoverage && config && Array.isArray(config.checks) && config.checks.length > 0) {
      const expectedNames = config.checks.map((c, i) => normalizeCheck(c, i).name);
      const ran = new Set((Array.isArray(ev.checks) ? ev.checks : []).map((c) => c.name));
      const missing = expectedNames.filter((n) => !ran.has(n));
      if (missing.length > 0) {
        errors.push(`最新证据 Run ${ev.run} 没有覆盖全部配置的检查（缺少 ${missing.join('、')}）；请运行不带 --name / --cmd 的 trail verify`);
      }
    }
    if (skipFingerprints) {
      if (!skipScopeCheck && scope.ok) {
        if (typeof ev.scopeFingerprint !== 'string' || !ev.scopeFingerprint) {
          errors.push(`最新证据 Run ${ev.run} 缺范围摘要（旧版证据，不能用于当前检查）；重新运行 trail verify`);
        } else if (ev.scopeFingerprint !== scope.value) {
          errors.push(`证据已过期：最新证据 Run ${ev.run} 的范围摘要与当前批准范围不一致（brief/design/plan 有变化或已重新批准）；重新运行 trail verify`);
        }
      }
    } else if (fpError) errors.push(`无法计算当前代码指纹：${fpError}`);
    else if (current) {
      if (ev.codeFingerprint !== current.codeFingerprint) {
        errors.push(`证据已过期：最新证据 Run ${ev.run} 的代码指纹与当前代码/配置/运行时不一致（验证后有改动）；重新运行 trail verify`);
      }
      if (!skipScopeCheck && scope.ok) {
        if (typeof ev.scopeFingerprint !== 'string' || !ev.scopeFingerprint) {
          errors.push(`最新证据 Run ${ev.run} 缺范围摘要（旧版证据，不能用于当前检查）；重新运行 trail verify`);
        } else if (ev.scopeFingerprint !== scope.value) {
          errors.push(`证据已过期：最新证据 Run ${ev.run} 的范围摘要与当前批准范围不一致（brief/design/plan 有变化或已重新批准）；重新运行 trail verify`);
        }
      }
    }
  }
  return { log, ev, scope, current, fpError, errors };
}

/**
 * 与 trail close / next 共用证据硬门：最新结果 pass、配置检查覆盖、代码指纹与范围摘要。
 */
export function evidenceGate(root, task, config, options = {}) {
  const a = analyzeEvidence(root, task, config, options);
  let state = 'ok';
  if (a.log.latestError) state = 'invalid';
  else if (!a.ev) state = 'missing';
  else if (a.ev.result !== 'pass') state = 'not-pass';
  else if (a.errors.length > 0) state = 'incomplete';
  return { ok: a.errors.length === 0, errors: a.errors, ev: a.ev, current: a.current, state, log: a.log, scope: a.scope };
}

/**
 * 与 trail close 共用 check.md 解析：fail 且已完成才是失败；模板占位、
 * pending、pass 但缺 AC/证据都算未完成。
 * 检查报告还必须带恰好一条 trail-check 回执，且指向最新通过证据 Run，
 * 该 Run 的代码指纹与范围摘要都要等于当前值。
 */
export function checkGate(root, task, config, options = {}) {
  const acs = parseBriefAcs(readTaskFile(task, 'brief.md'));
  const check = readTaskFile(task, 'check.md');
  const errors = [];
  let state = 'incomplete';
  let verdict = null;
  let parsed = null;
  let reportOk = false;
  if (!check || isPlaceholder(check)) {
    errors.push('check.md 缺失或仍有 trail:placeholder 占位符（先走 trail-check 写检查报告）');
  } else {
    const pendingText = check.includes('待填写');
    if (pendingText) errors.push('check.md 里还有「待填写」提示未替换');
    parsed = parseCheck(check);
    verdict = parsed.verdict;
    if (verdict === 'fail' && !pendingText) state = 'failed';
    if (verdict !== 'pass') errors.push(`check.md 的 Verdict 不是 pass（当前：${verdict || '未填写'}）`);
    for (const n of acs) {
      const row = parsed.acs.get(n);
      if (!row) errors.push(`check.md 缺少 AC-${n} 的逐条结果`);
      else if (!['pass', 'waived'].includes(row.result)) errors.push(`AC-${n} 的检查结果不是 pass/waived（当前：${row.result || '未填写'}）`);
      else if (isWeakEvidence(row.evidence)) errors.push(`AC-${n} 缺少有效证据（check.md 第三列要写 Run N / log / file:line / 命令结果；waived 写理由）`);
    }
    if (verdict === 'pass' && errors.length === 0) reportOk = true;
  }

  const binding = checkBinding(root, task, config, check, options);
  for (const e of binding.errors) if (!errors.includes(e)) errors.push(e);
  if (reportOk && binding.errors.length === 0) state = 'passed';
  return { check, parsed, verdict, acs, errors, state, binding };
}

function checkBinding(root, task, config, checkText, options = {}) {
  const errors = [];
  const receipt = parseMachineLine(checkText, 'trail-check');
  const analysis = analyzeEvidence(root, task, config, options);
  for (const e of analysis.errors) if (!errors.includes(e)) errors.push(e);
  let evidenceRun = null;
  if (!receipt.ok) {
    // 归档快照可容忍完全缺回执的旧任务；回执损坏或多条仍不通过。
    const optionalMissing = Boolean(options.optionalReceipt) && receipt.state === 'missing';
    if (!optionalMissing) {
      errors.push(
        `check.md 回执未确认：${receipt.error}；检查者需在 check.md 写一条 trail-check 机器回执（如 <!-- trail-check {"evidenceRun": 3} -->，N 为所依据的最新通过证据 Run）`,
      );
    }
  } else {
    const n = receipt.value.evidenceRun;
    if (!Number.isInteger(n) || n < 1) {
      errors.push('check.md 的 trail-check 回执无效：evidenceRun 必须是正整数，指向所依据的通过证据 Run');
    } else {
      evidenceRun = n;
      if (analysis.ev && n !== analysis.ev.run) {
        errors.push(`check.md 回执已过期：它指向 Run ${n}，但最新证据是 Run ${analysis.ev.run}；重新运行 trail verify 并把 check.md 回执更新为最新通过 Run`);
      }
    }
  }
  return { receipt, evidenceRun, analysis, errors };
}

function canonicalTarget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sf = raw.scopeFingerprint;
  const cf = raw.codeFingerprint;
  const r = raw.evidenceRun;
  if (typeof sf !== 'string' || !/^[0-9a-f]{64}$/.test(sf)) return null;
  if (typeof cf !== 'string' || !/^[0-9a-f]{16}$/.test(cf)) return null;
  if (!Number.isInteger(r) || r < 1) return null;
  return { scopeFingerprint: sf, codeFingerprint: cf, evidenceRun: r };
}

function sameTarget(a, b) {
  return Boolean(a && b && a.scopeFingerprint === b.scopeFingerprint && a.codeFingerprint === b.codeFingerprint && a.evidenceRun === b.evidenceRun);
}

/**
 * 计算正式审阅目标（只读）：范围摘要 + 当前代码指纹 + 最新通过且覆盖全部配置检查的证据 Run。
 * 只有批准有效、最新证据通过且现有检查已绑定该 Run 时才返回 ok。
 */
export function reviewTargetState(root, task, config, options = {}) {
  const errors = [];
  const push = (e) => {
    if (e && !errors.includes(e)) errors.push(e);
  };
  const approval = approvalGate(task);
  if (!approval.ok) {
    if (approval.state === 'missing') push('尚未获得用户批准：用户明确同意后运行 trail approve --note "<用户原话>"');
    else for (const e of approval.errors) push(e);
  }
  const cg = checkGate(root, task, config, options);
  for (const e of cg.errors) push(e);
  const a = cg.binding ? cg.binding.analysis : analyzeEvidence(root, task, config, options);
  for (const e of a.errors) push(e);
  let target = null;
  if (approval.ok && cg.state === 'passed' && cg.errors.length === 0 && a.ev && a.current && a.scope.ok) {
    target = {
      scopeFingerprint: a.scope.value,
      codeFingerprint: a.current.codeFingerprint,
      evidenceRun: a.ev.run,
    };
  }
  return { ok: Boolean(target) && errors.length === 0, target, errors, approval, evidence: a, check: cg };
}

/**
 * 与 trail close 共用 review.md 门：是否需要、结论、未关闭阻塞，以及评审包/回执/当前目标三者绑定。
 * 默认行为不变。只读面板追加两个向后兼容的选项：
 * - skipFingerprints：不计算当前代码指纹的仓库，仅核对回执之间的目标与已存证据/范围，freshness 标「未核对当前代码」；
 * - archiveSnapshot：归档快照，不按当前配置/工作树重算是否要求评审与当前目标；缺回执的旧任务按存档结论展示（记录在 binding.notes），
 *   完全缺 review.md 时返回 ok:null（未记录），不伪装成需要评审或通过。
 */
export function reviewGate(root, task, config, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const archive = Boolean(opts.archiveSnapshot);
  const skipFp = archive || Boolean(opts.skipFingerprints);
  const reviewText = readTaskFile(task, 'review.md');
  const missingReview = !reviewText || isPlaceholder(reviewText) || reviewText.includes('待填写');
  let req;
  if (archive) {
    if (missingReview) {
      return {
        required: false,
        ok: null,
        state: 'unrecorded',
        errors: [],
        req: { required: false, reason: '存档没有独立评审记录' },
        reviewText,
        parsed: null,
        verdict: null,
        freshness: 'archived',
      };
    }
    req = { required: true, reason: '存档有独立评审记录' };
  } else {
    req = reviewRequirement(root, task, config);
    if (!req.required) {
      return { required: false, ok: true, state: 'not-required', errors: [], req, reviewText, parsed: null, verdict: null };
    }
    if (missingReview) {
      return {
        required: true,
        ok: false,
        state: 'needed',
        errors: [
          `按评审规则本任务需要独立评审（${req.reason}）：待批准范围、最新证据与检查报告均有效后，运行 trail review --prepare 生成评审包（普通 trail review 只读、不写文件），派 review 子代理写 review.md（无子代理能力时主 agent 降级审查并注明非独立）`,
        ],
        req,
        reviewText,
        parsed: null,
        verdict: null,
      };
    }
  }
  const errors = [];
  const pr = parseReview(reviewText);
  if (!['pass', 'pass-with-notes'].includes(pr.verdict)) {
    errors.push(`review.md 的结论不是 pass/pass-with-notes（当前：${pr.verdict || '未填写'}；需要评审：${req.reason}）`);
  }
  if (pr.openBlocking.length > 0) {
    errors.push(`review.md 有 ${pr.openBlocking.length} 条未关闭 Blocker/Major（首条：${clip(pr.openBlocking[0], 100)}）`);
  }
  if (pr.openUnparsed && pr.openUnparsed.length > 0) {
    errors.push(`review.md 有 ${pr.openUnparsed.length} 条无法解析的未关闭发现（需写成 [未关闭] Blocker/Major/Minor；首条：${clip(pr.openUnparsed[0], 90)}）`);
  }
  let state;
  const contentBad = pr.openBlocking.length > 0 || (pr.openUnparsed && pr.openUnparsed.length > 0) || pr.verdict === 'changes-required';
  if (contentBad) state = 'needs-build';
  else if (['pass', 'pass-with-notes'].includes(pr.verdict)) state = 'passed';
  else state = 'needed';

  const binding = { pack: null, receipt: null, expected: null, errors: [], notes: [], freshness: archive ? 'archived' : skipFp ? 'unchecked' : 'verified' };
  const packText = readTaskFile(task, 'review-pack.md');
  const packLine = parseMachineLine(packText, 'trail-review-pack');
  const packTarget = packLine.ok ? canonicalTarget(packLine.value) : null;
  if (!packLine.ok) {
    if (archive && packLine.state === 'missing') {
      binding.notes.push('存档缺 review-pack.md 机器回执，按存档评审结论展示');
    } else {
      binding.errors.push(`正式评审包 review-pack.md 未确认：${packLine.error}；由主 agent 运行 trail review --prepare 生成绑定当前范围、代码指纹与证据 Run 的目标`);
    }
  } else if (!packTarget) {
    binding.errors.push('review-pack.md 的 trail-review-pack 回执无效：需要 scopeFingerprint（64 位十六进制）、codeFingerprint（16 位十六进制）、evidenceRun 正整数');
  }
  const receiptLine = parseMachineLine(reviewText, 'trail-review');
  const receiptTarget = receiptLine.ok ? canonicalTarget(receiptLine.value) : null;
  if (!receiptLine.ok) {
    if (archive && receiptLine.state === 'missing') {
      binding.notes.push('存档缺 review.md 的 trail-review 回执，按存档评审结论展示');
    } else {
      binding.errors.push(`review.md 评审回执未确认：${receiptLine.error}；reviewer 需把 review-pack.md 的审阅目标写成一条 trail-review 机器回执，并替换旧回执`);
    }
  } else if (!receiptTarget) {
    binding.errors.push('review.md 的 trail-review 回执无效：需要与评审包相同的 scopeFingerprint、codeFingerprint、evidenceRun');
  }
  binding.pack = packTarget ? { raw: packLine.value, target: packTarget } : null;
  binding.receipt = receiptTarget ? { raw: receiptLine.value, target: receiptTarget } : null;
  if (skipFp) {
    const analysis = analyzeEvidence(root, task, config, opts);
    const scope = analysis.scope;
    const latestRun = analysis.ev ? analysis.ev.run : null;
    binding.expected = { scopeFingerprint: scope.ok ? scope.value : null, codeFingerprint: null, evidenceRun: latestRun };
    if (packTarget && receiptTarget) {
      if (!sameTarget(packTarget, receiptTarget)) {
        binding.errors.push('评审包与评审回执的审阅目标不一致：review-pack.md 与 review.md 的 scopeFingerprint、codeFingerprint、evidenceRun 必须相同');
      } else {
        if (latestRun !== null && receiptTarget.evidenceRun !== latestRun) {
          binding.errors.push(`评审回执已过期：review.md 的 trail-review 指向证据 Run ${receiptTarget.evidenceRun}，但最新证据是 Run ${latestRun}`);
        }
        if (!archive && scope.ok && receiptTarget.scopeFingerprint !== scope.value) {
          binding.errors.push('评审已过期：review.md 的回执范围摘要与当前批准范围不一致；运行 trail review --prepare 重出包，由 reviewer 做 scoped 复审并更新 review.md 回执');
        }
      }
    }
  } else {
    const ts = reviewTargetState(root, task, config, opts);
    binding.expected = ts.target;
    if (!ts.target) {
      binding.errors.push('无法确认当前审阅目标：批准范围、最新证据或检查报告未通过/未绑定；先补齐这些门，再运行 trail review --prepare');
    } else if (packTarget && receiptTarget) {
      if (!sameTarget(packTarget, ts.target)) {
        binding.errors.push('评审已过期：review-pack.md 的目标与当前批准范围、代码指纹或最新证据 Run 不一致；运行 trail review --prepare 重出包，由 reviewer 做 scoped 复审并更新 review.md 回执');
      } else if (!sameTarget(receiptTarget, ts.target)) {
        binding.errors.push('评审回执已过期：review.md 的 trail-review 目标不是当前审阅对象（范围、代码或证据 Run 已变化，或仍是旧回执）；运行 trail review --prepare 后由 reviewer 做 scoped 复审并替换 review.md 回执');
      }
    }
  }
  for (const e of binding.errors) if (!errors.includes(e)) errors.push(e);
  // 只有与当前目标一致的评审结论才能驱动 build；旧目标上的 changes-required / 未关闭项
  // 说的是已经过去的代码与范围，先重出包并做 scoped 复审，不能反复回 build。
  if (binding.errors.length > 0 && (state === 'passed' || state === 'needs-build')) state = 'stale';
  return {
    required: true,
    ok: state === 'passed',
    state,
    errors,
    req,
    reviewText,
    parsed: pr,
    verdict: pr.verdict,
    binding,
    target: skipFp ? null : binding.expected,
    freshness: skipFp ? (archive ? 'archived' : 'unchecked') : 'verified',
  };
}
