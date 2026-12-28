/**
 * trail init 的交互式宿主选择器（零第三方依赖）。
 *
 * 仅在 stdin 与 stdout 都是 TTY、用户没有用 --host / --dsh / --zcode 指定宿主，
 * 且不是 --dry-run / --help 等路径时调用；非 TTY（CI、管道、Agent 调用）不进入这里，
 * 仍由既有规则决定宿主（首次默认 dsh + zcode）。
 *
 * 按键：↑/↓ 移动；空格勾选/取消；回车确认；Ctrl+C 或 Esc 取消；输入结束（EOF）也按取消处理。
 * 无论提交、取消还是出错，都会移除监听并恢复终端的原始模式设置。
 */
import readline from 'node:readline';

export const DEFAULT_HOST_IDS = ['dsh', 'zcode'];

/** 只有交互终端、没有显式宿主参数、且不是一次性/只读路径时才显示选择框。 */
export function shouldPromptHostSelection({ isTTY = false, hasExplicitHosts = false, flags = {} } = {}) {
  if (!isTTY || hasExplicitHosts) return false;
  for (const key of ['dry-run', 'check', 'uninstall', 'update', 'help', 'version']) {
    if (flags[key]) return false;
  }
  return true;
}

/**
 * 初始选择状态。
 * installed 为 null/undefined 表示还没有安装清单（首次安装），默认预选 dsh + zcode；
 * installed 是数组（含旧清单缺 hosts 时按 dsh + zcode 兼容）则预选已安装宿主。
 */
export function initialPickerState(ids, { installed = null } = {}) {
  let selected;
  if (Array.isArray(installed)) selected = installed.filter((id) => ids.includes(id));
  else selected = DEFAULT_HOST_IDS.filter((id) => ids.includes(id));
  const ordered = ids.filter((id) => selected.includes(id));
  const firstSelectedIndex = ordered.length ? ids.indexOf(ordered[0]) : 0;
  return {
    index: firstSelectedIndex >= 0 ? firstSelectedIndex : 0,
    selected: ordered,
    locked: Array.isArray(installed) ? ids.filter((id) => installed.includes(id)) : [],
    status: 'active',
    message: '',
    reason: '',
  };
}

/** 纯状态转移：不读终端，方便单测与复用。 */
export function applyPickerKey(state, ids, key = {}) {
  const next = { ...state, selected: [...state.selected] };
  const count = ids.length;
  if (count === 0) return next;
  if ((key.ctrl && key.name === 'c') || key.name === 'escape') {
    return { ...next, status: 'cancelled', reason: key.name === 'escape' ? 'escape' : 'sigint' };
  }
  if (key.ctrl && key.name === 'd') return { ...next, status: 'cancelled', reason: 'eof' };
  if (key.name === 'up') {
    next.index = (next.index - 1 + count) % count;
    return next;
  }
  if (key.name === 'down') {
    next.index = (next.index + 1) % count;
    return next;
  }
  if (key.name === 'space' || key.str === ' ') {
    const id = ids[next.index];
    if (Array.isArray(next.locked) && next.locked.includes(id)) {
      next.message = `${id} 已安装，会在重新初始化时保留；要移除请先运行 trail uninstall 再重新 init。`;
      return next;
    }
    if (next.selected.includes(id)) next.selected = next.selected.filter((x) => x !== id);
    else next.selected.push(id);
    next.selected = ids.filter((x) => next.selected.includes(x));
    next.message = '';
    return next;
  }
  if (key.name === 'tab') {
    next.message = '';
    return next;
  }
  if (key.name === 'return' || key.name === 'enter') {
    if (next.selected.length === 0) {
      next.message = '至少选择一个宿主，再按回车；按 Ctrl+C 取消。';
      return next;
    }
    return { ...next, status: 'submitted', message: '' };
  }
  return next;
}

function optionLabel(host) {
  return host.name;
}

/** 渲染选择框的文本行（不含 ANSI 清屏），每项显示勾选状态、id、名称与来源标记。 */
export function buildPickerLines(hosts, state, { installed = null } = {}) {
  const lines = [];
  lines.push(`选择要在哪些宿主里安装 Trail（共 ${hosts.length} 个）：`);
  lines.push('上下方向键移动 · 空格勾选/取消 · 回车确认 · Ctrl+C 取消');
  lines.push('');
  hosts.forEach((host, i) => {
    const checked = state.selected.includes(host.id) ? 'x' : ' ';
    const cursor = i === state.index ? '>' : ' ';
    const marks = [];
    if (Array.isArray(installed) && installed.includes(host.id)) marks.push('已安装，保留');
    if (!Array.isArray(installed) && DEFAULT_HOST_IDS.includes(host.id)) marks.push('默认');
    const mark = marks.length ? ` · ${marks.join(' / ')}` : '';
    lines.push(`${cursor} [${checked}] ${host.id.padEnd(12)} ${optionLabel(host)}${mark}`);
  });
  lines.push('');
  lines.push(`已选 ${state.selected.length} 个：${state.selected.length ? state.selected.join('、') : '（无）'}`);
  if (state.message) lines.push(`! ${state.message}`);
  return lines;
}

function clearBlock(lineCount) {
  if (!lineCount) return '';
  return `\x1b[${lineCount}A\r\x1b[J`;
}

/**
 * 在给定 TTY 流上运行选择框，返回 Promise：
 * - { status: 'submitted', selected: string[] }
 * - { status: 'cancelled', reason: 'sigint' | 'eof' | 'escape', selected: [] }
 * 不修改任何文件；调用方在取消时不得继续写入。
 */
export function runHostPicker({ hosts, installed = null, input = process.stdin, output = process.stdout }) {
  return new Promise((resolve, reject) => {
    const ids = hosts.map((h) => h.id);
    let state = initialPickerState(ids, { installed });
    let rendered = 0;
    let settled = false;
    let wasRaw = false;
    let previousKeypressListeners = [];
    let keypressAttached = false;

    const render = () => {
      const lines = buildPickerLines(hosts, state, { installed });
      output.write(`${clearBlock(rendered)}${lines.join('\n')}\n`);
      rendered = lines.length;
    };

    const cleanup = () => {
      if (settled) return;
      settled = true;
      input.removeListener('keypress', onKeypress);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      if (typeof input.setRawMode === 'function') {
        try {
          input.setRawMode(Boolean(wasRaw));
        } catch {
          /* 终端已关闭时恢复可能失败；不影响退出 */
        }
      }
      // readline.emitKeypressEvents 会给输入流挂 data 监听；暂停输入，
      // 避免选择完成后安装流程结束、进程却被 stdin 挂住（后续若需要再读 stdin，readline 会自行恢复）。
      // 不要 unref()：它在 Node 里是粘性的，unref 后进程不再为 stdin 等待事件循环；
      // 选择器之后还有「是否导入 Trellis」的 readline.question 时，进程会在用户作答前以 0 退出。
      try {
        input.pause();
      } catch {
        /* 输入流已关闭时忽略 */
      }
      output.write('\n');
    };

    const finish = (result) => {
      cleanup();
      if (result.status === 'submitted') {
        output.write(`已选择宿主：${result.selected.join('、')}\n`);
        resolve(result);
      } else {
        output.write(
          result.reason === 'sigint'
            ? '已取消初始化（Ctrl+C）：未写入任何文件。\n'
            : '已取消初始化（输入结束）：未写入任何文件。\n',
        );
        resolve({ status: 'cancelled', reason: result.reason || 'eof', selected: [] });
      }
    };

    const onKeypress = (str, key) => {
      if (settled) return;
      const event = key || {};
      state = applyPickerKey(state, ids, event);
      if (state.status === 'submitted') {
        render();
        finish(state);
        return;
      }
      if (state.status === 'cancelled') {
        finish(state);
        return;
      }
      render();
    };

    const onEnd = () => {
      if (settled) return;
      finish({ status: 'cancelled', reason: 'eof', selected: [] });
    };

    try {
      if (typeof input.setRawMode !== 'function') {
        throw new Error('当前输入流不支持原始模式，无法显示交互式选择框；请改用 --host <id> 参数。');
      }
      wasRaw = Boolean(input.isRaw);
      // readline.emitKeypressEvents 可重复调用；记录既有监听，避免重复挂载。
      previousKeypressListeners = input.listeners('keypress');
      readline.emitKeypressEvents(input);
      input.setRawMode(true);
      input.resume();
      input.on('keypress', onKeypress);
      keypressAttached = true;
      input.once('end', onEnd);
      input.once('close', onEnd);
      render();
    } catch (err) {
      settled = true;
      if (keypressAttached) input.removeListener('keypress', onKeypress);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      if (typeof input.setRawMode === 'function') {
        try {
          input.setRawMode(Boolean(wasRaw));
        } catch {
          /* ignore */
        }
      }
      reject(err);
    }
  });
}
