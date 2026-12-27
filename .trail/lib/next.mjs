import { clip } from './util.mjs';
import { readConfig, listActiveTasks, listWorktreeActiveTasks } from './store.mjs';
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

function worktreeRefs(worktrees) {
  return worktrees.map((w) => `${w.task.id}（${w.task.tier}/${w.task.stage}，目录 ${w.path}）`).join('、');
}

/**
 * 只读判定当前活跃任务的下一步。只读任务记录、证据与只读 git 查询；
 * 不读取聊天历史，也不用 state.next 路由。
 */
export function evaluateNext(root, { config = readConfig(root) } = {}) {
  const active = listActiveTasks(root);
  const worktrees = listWorktreeActiveTasks(root);
  if (active.length === 0) {
    if (worktrees.length > 0) {
      const choose = worktrees.length === 1 ? '' : '请人确认保留哪个，不自动选。';
      return decide(
        'blocked',
        `主根没有活跃任务，但 worktree 里有 ${worktrees.length} 个活跃任务：${worktreeRefs(worktrees)}。${choose}请在该目录运行命令（next / resume）；主根不代它判定或推进。`,
        true,
      );
    }
    return decide('idle', '没有活跃任务；不接管普通请求，也不新建任务。用户明确要开任务才加载 trail-think。', false);
  }
  if (active.length > 1) {
    const wtNote = worktrees.length > 0 ? `；worktree 里另有 ${worktrees.length} 个活跃任务（${worktreeRefs(worktrees)}）` : '';
    return decide(
      'blocked',
      `记录矛盾：有 ${active.length} 个活跃任务（${active.map((t) => t.id).join('、')}）${wtNote}；v1 一次只允许一个。先请人确认保留哪个，不自动选。`,
      true,
    );
  }
  if (worktrees.length > 0) {
    return decide(
      'blocked',
      `主根有活跃任务 ${active[0].id}，worktree 里另有 ${worktrees.length} 个活跃任务：${worktreeRefs(worktrees)}。一次只允许一个活跃任务；请人确认保留哪个并到对应目录处理，不自动选。`,
      true,
    );
  }

  const task = active[0];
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
  const cg = checkGate(root, task, config);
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

  const eg = evidenceGate(root, task, config);
  if (!eg.ok) {
    return decide(
      'trail-check',
      `检查报告已 pass，但最新验证证据未通过收口门：${eg.errors.join('；')}。按 trail-check 重新运行 trail verify 并更新报告。`,
      false,
      task,
    );
  }

  const rg = reviewGate(root, task, config);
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

export function formatNext(result) {
  const yesNo = (value) => (value ? '是' : '否');
  return [
    `下一步：${result.action}`,
    `原因：${result.reason}`,
    `需要人：${yesNo(result.needsHuman)}`,
    `收尾提交需用户同意：${yesNo(result.commitConsentRequired)}`,
  ].join('\n');
}
