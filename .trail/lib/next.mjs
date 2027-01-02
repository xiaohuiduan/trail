import { clip } from './util.mjs';
import { readConfig, listActiveTaskLocations } from './store.mjs';
import { withGitReadCache } from './git.mjs';
import {
  resolveSession,
  sessionLabel,
  ownerLabel,
  ownerAllowsWrite,
  ownerBelongsTo,
} from './session.mjs';
import {
  approvalReadiness,
  approvalGate,
  checkGate,
  evidenceGate,
  reviewGate,
} from './gates.mjs';

function decide(action, reason, needsHuman, task = null, commitConsentRequired = false) {
  return {
    action,
    reason,
    needsHuman,
    commitConsentRequired,
    taskId: task ? task.id : null,
    taskTitle: task ? task.title : null,
    stage: task ? task.stage : null,
  };
}

const WORKTREE_HINT =
  '要并行开新任务：`node .trail/trail.mjs new <slug> --title "<标题>" --worktree`（目录和分支由 Trail 调用 Git 创建，不需要当前 agent 工具内置的 worktree 功能）。';

function locationRef(loc, session) {
  const t = loc.task;
  return `${t.id}（${t.title}，${t.tier}/${t.stage}，目录 \`${loc.path}\`，${ownerLabel(loc.ownerInfo, session)}）`;
}

function switchReason(targets, session) {
  const refs = targets
    .map(
      (l) =>
        `${l.task.id}（${l.task.title}，${l.task.tier}/${l.task.stage}）目录 \`${l.path}\`（\`${l.root}\`）`,
    )
    .join('；');
  const cd =
    targets.length === 1
      ? `请切换过去：cd "${targets[0].root}"，再运行 node .trail/trail.mjs next / resume；`
      : '请 cd 到对应目录分别运行 node .trail/trail.mjs next / resume；';
  return `本会话在别的工作区拥有 ${targets.length} 个活跃任务：${refs}。${cd}主根不代它判定，也不计算它的证据指纹。`;
}

function evaluateWritable(root, task, config, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const blockers = String(task.blockers || '').trim();
  if (blockers) {
    return decide(
      'blocked',
      `任务有阻塞或未决：${clip(blockers, 160)}。先请人解除阻塞或补齐信息，再重新运行 trail next。`,
      true,
      task,
    );
  }

  const readiness = approvalReadiness(task);
  if (!task.approvedAt) {
    if (!readiness.ready) {
      return decide(
        'trail-think',
        `尚未批准，简报材料未就绪：${readiness.errors.join('；')}。先加载 trail-think 补齐材料，再请用户明确批准。`,
        false,
        task,
      );
    }
    const docs = task.tier === 'deep' ? 'brief.md、design.md、plan.md' : 'brief.md';
    return decide(
      'wait-approval',
      `简报材料已就绪（${docs}），等待用户明确批准；「继续」不等于批准，批准后运行 trail approve。`,
      true,
      task,
    );
  }

  if (!readiness.ready) {
    return decide(
      'blocked',
      `记录不一致：已有批准，但简报材料未就绪：${readiness.errors.join('；')}。先请人确认批准范围与文档，再继续。`,
      true,
      task,
    );
  }

  // 批准必须绑定当前范围：批准后改过 brief（Deep 还含 design/plan），或旧活动任务缺摘要，都不能继续沿用。
  const ag = approvalGate(task);
  if (!ag.ok) {
    if (ag.state === 'changed' || ag.state === 'unconfirmed') {
      return decide(
        'wait-approval',
        `${ag.errors.join('；')}。请用户查看变动后重新批准；重批后按新范围重新 verify、检查与评审。`,
        true,
        task,
      );
    }
    return decide('blocked', `记录不一致：${ag.errors.join('；')}。先请人确认批准范围与文档，再继续。`, true, task);
  }

  // stage=build 是明确的实现入口；stage=think 在已批准记录下同样不能跳过实现。
  if (task.stage === 'build' || task.stage === 'think') {
    return decide('trail-build', `已批准且阶段为 ${task.stage}（${task.tier}），按 trail-build 实现并记录进度。`, false, task);
  }
  if (!['check', 'finish'].includes(task.stage)) {
    return decide('blocked', `任务阶段「${task.stage}」无法识别；请人检查 state.md，不能带病推进。`, true, task);
  }

  // 先用已完成的 check.md 结论，再看证据与评审；阶段字段不能越过这些门。
  const cg = checkGate(root, task, config, opts);
  if (cg.state === 'failed') {
    return decide('trail-build', '检查报告结论为 fail；回到 trail-build 修复，修好后重跑 trail verify 与检查。', false, task);
  }
  if (cg.state !== 'passed') {
    return decide(
      'trail-check',
      `检查报告尚未完成或未绑定当前范围与证据：${cg.errors.join('；')}。按 trail-check 取证据并写完报告，带上指向最新通过证据 Run 的 trail-check 回执。`,
      false,
      task,
    );
  }

  const eg = evidenceGate(root, task, config, opts);
  if (!eg.ok) {
    return decide(
      'trail-check',
      `检查报告已 pass，但最新验证证据未通过收口门：${eg.errors.join('；')}。按 trail-check 重新运行 trail verify 并更新报告。`,
      false,
      task,
    );
  }

  const rg = reviewGate(root, task, config, opts);
  if (rg.state === 'needed' || rg.state === 'stale') {
    return decide(
      'trail-review',
      `检查与证据已通过，但独立评审尚未完成或已过期：${rg.errors.join('；')}。按 trail-review 运行 trail review --prepare 并在需要时做 scoped 复审。`,
      false,
      task,
    );
  }
  if (rg.state === 'needs-build') {
    return decide(
      'trail-build',
      `评审未通过或仍有阻塞：${rg.errors.join('；')}。回到 trail-build 修复，再重跑 trail verify、检查与复审。`,
      false,
      task,
    );
  }

  const reviewLine = rg.required
    ? `按评审规则需要独立评审（${rg.req.reason}），且评审通过`
    : `按评审规则无需独立评审（${rg.req.reason}）`;
  return decide(
    'trail-finish',
    `批准、检查报告与最新证据均通过并绑定当前范围与代码；${reviewLine}。按 trail-finish 蒸馏并准备收尾；收尾提交前必须得到用户当轮明确同意。`,
    true,
    task,
    true,
  );
}

/**
 * 单个活跃任务的只读下一步判定（面板复用）：不按工作区/会话归属门禁改写动作，
 * 只按该任务本身的批准、阶段、检查、证据与评审状态给出 trail next 同口径建议。
 * options 透传给 gates 的只读评估选项（skipFingerprints / fingerprintState 等）；
 * 默认不传时与 evaluateNext 内部使用的判定完全一致。
 */
export function evaluateTaskNext(root, task, config, options = {}) {
  return evaluateWritable(root, task, config, options);
}

/**
 * 只读判定下一步。
 * 并发单位是一个工作区（主工作树或任一 linked worktree），每工作区最多一个活跃任务；
 * 会话归属只在该工作区存在 owner 文件时生效（未识别会话对无 owner 的旧任务沿用旧流程）。
 * 读命令不创建/修改 owner 文件，不读聊天历史，不用 state.next 路由。
 */
export function evaluateNext(root, { config = readConfig(root), session = resolveSession() } = {}) {
  // 只读判定：同一命令内共享一次指纹与只读 Git 查询（作用域退出即丢弃）。
  return withGitReadCache(() => evaluateNextInner(root, { config, session }));
}

function evaluateNextInner(root, { config, session }) {
  const locs = listActiveTaskLocations(root);
  const local = locs.current;
  const owned = locs.all.filter((l) => ownerBelongsTo(l.ownerInfo, session));
  const ownedOthers = owned.filter((l) => !l.isCurrent);

  if (local.length > 1) {
    const ids = local.map((l) => `${l.task.id}（${ownerLabel(l.ownerInfo, session)}）`).join('、');
    return decide(
      'blocked',
      `记录矛盾：当前工作区有 ${local.length} 个活跃任务（${ids}）；一个工作区一次只允许一个活跃任务。先请人确认保留哪个，不自动选；若想并行请先清理多余任务，再用 --worktree 开新任务（Trail 调用 Git 创建目录与分支，不依赖宿主工具）。`,
      true,
    );
  }

  if (local.length === 1) {
    const loc = local[0];
    const t = loc.task;
    if (ownerAllowsWrite(loc.ownerInfo, session)) {
      return evaluateWritable(root, t, config);
    }
    const label = ownerLabel(loc.ownerInfo, session);
    if (ownedOthers.length === 1) {
      return decide(
        'blocked',
        `当前工作区活跃任务 ${t.id} 由${label}持有，不是本会话的（${sessionLabel(session)}）。${switchReason(ownedOthers, session)}`,
        true,
      );
    }
    if (ownedOthers.length > 1) {
      return decide(
        'blocked',
        `当前工作区活跃任务 ${t.id} 由${label}持有；另外本会话在多个工作区拥有活跃任务（异常，不自动选）：${ownedOthers
          .map((l) => `${l.task.id}（目录 ${l.path}）`)
          .join('、')}。请先运行 trail doctor 检查并收尾多余任务。`,
        true,
      );
    }
    if (loc.ownerInfo.state === 'invalid') {
      const lead = session ? '' : '请设置 TRAIL_SESSION_ID 后';
      return decide(
        'blocked',
        `当前工作区活跃任务 ${t.id} 的归属文件 .trail/.runtime/owners/${t.id}.json 损坏或字段非法（归属未知），默认拒绝写操作（读命令不受影响）。${lead}运行 node .trail/trail.mjs claim ${t.id} --takeover 重新登记归属，或修复该文件；${WORKTREE_HINT}`,
        true,
      );
    }
    if (session) {
      return decide(
        'blocked',
        `当前工作区活跃任务 ${t.id} 由${label}持有，不是当前会话（${sessionLabel(session)}）的。要接管请运行 node .trail/trail.mjs claim ${t.id} --takeover（或切回持有它的会话）；${WORKTREE_HINT}`,
        true,
      );
    }
    return decide(
      'blocked',
      `当前工作区活跃任务 ${t.id} 由${label}持有，当前未识别会话（设置 TRAIL_SESSION_ID 可启用会话归属），不能写它。请切回持有它的会话，或设置 TRAIL_SESSION_ID 后运行 node .trail/trail.mjs claim ${t.id} --takeover；${WORKTREE_HINT}`,
      true,
    );
  }

  // 当前工作区没有活跃任务
  if (session) {
    if (ownedOthers.length === 1) {
      return decide('blocked', switchReason(ownedOthers, session), true);
    }
    if (ownedOthers.length > 1) {
      return decide(
        'blocked',
        `本会话在多个工作区拥有活跃任务（异常，不自动选）：${ownedOthers
          .map((l) => `${l.task.id}（${l.task.title}，目录 ${l.path}）`)
          .join('、')}。请运行 trail doctor 检查并先收尾多余任务，只保留一个。`,
        true,
      );
    }
    const others = locs.all;
    let reason = `没有活跃任务；当前会话 ${sessionLabel(session)} 未持有活跃任务。`;
    if (others.length > 0) {
      reason += `其他工作区另有 ${others.length} 个活跃任务：${others.map((l) => locationRef(l, session)).join('、')}；它们不属于当前会话或未认领，不会当作本会话当前任务。`;
    }
    reason += `用户明确要开任务才加载 trail-think 新建；并行新任务用 node .trail/trail.mjs new <slug> --title "<标题>" --worktree（目录和分支由 Trail 调用 Git 创建，不依赖宿主工作树工具）；要接手已有任务先 cd 到该目录运行 trail claim（必要时 --takeover）。`;
    return decide('idle', reason, false);
  }

  if (locs.all.length === 0) {
    return decide(
      'idle',
      '没有活跃任务；不接管普通请求，也不新建任务。用户明确要开任务才加载 trail-think。设置 TRAIL_SESSION_ID 可启用会话归属与跨 worktree 并行。',
      false,
    );
  }
  if (locs.all.length === 1) {
    const loc = locs.all[0];
    const t = loc.task;
    return decide(
      'blocked',
      `本工作区没有活跃任务；其他工作区有 1 个活跃任务：${t.id}（${t.title}，${t.tier}/${t.stage}，目录 ${loc.path}，${ownerLabel(loc.ownerInfo, null)}）。请切换到该目录（cd "${loc.root}"）再运行 node .trail/trail.mjs next / resume；主根不代它判定。设置 TRAIL_SESSION_ID 可启用会话归属（同一会话的任务在主根给出切换指针）；${WORKTREE_HINT}`,
      true,
    );
  }
  return decide(
    'blocked',
    `本工作区没有活跃任务；其他工作区有 ${locs.all.length} 个活跃任务（不自动选）：${locs.all
      .map((l) => `${l.task.id}（目录 ${l.path}，${ownerLabel(l.ownerInfo, null)}）`)
      .join('、')}。请 cd 到对应目录分别运行 next / resume，或设置 TRAIL_SESSION_ID 启用会话归属；${WORKTREE_HINT}`,
    true,
  );
}

export function formatNext(result) {
  const yesNo = (value) => (value ? '是' : '否');
  return [
    `下一步：${result.action}`,
    `原因：${result.reason}`,
    `需要人：${yesNo(result.needsHuman)}`,
    `收尾提交需用户同意：${yesNo(result.commitConsentRequired)}`,
  ].join('\n');
}
