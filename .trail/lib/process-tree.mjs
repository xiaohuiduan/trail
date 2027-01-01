import { spawnSync } from 'node:child_process';

/**
 * 检查命令的进程树终止（trail verify 与 trail merge 共用同一语义）。
 *
 * 为什么不能只用 child.kill：检查命令经 shell 启动，Windows 上 child.kill 只结束外层
 * shell，测试/构建子进程继续运行；日志显示全部通过却因超时被记失败。类 Unix 上 shell
 * 的子进程也不一定在 child 退出时结束。所以超时必须终止整棵进程树，而不是单个 PID。
 *
 * - Windows：taskkill /PID <pid> /T /F 终止该进程及其后代；不触碰父进程或其他进程。
 * - 类 Unix：spawn 时用 detached:true 让检查命令成为新进程组组长，超时时向 -pid 进程组
 *   发信号；绝不向父进程所在的进程组发信号。
 * - 任何失败（PID 已退出、taskkill 不存在等）都静默回退到 child.kill，不抛未捕获错误。
 */

export function checkSpawnOptions(platform = process.platform) {
  // 类 Unix 用 detached 建立独立进程组；Windows 用 taskkill /T，不需要 detached。
  return platform === 'win32' ? {} : { detached: true };
}

function safeKill(child, signal) {
  try {
    if (child && typeof child.kill === 'function') child.kill(signal);
  } catch {
    /* ignore */
  }
}

export function killProcessTree(child, { platform = process.platform, graceMs = 1500 } = {}) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return { method: 'none', ok: false };
  if (platform === 'win32') {
    let ok = false;
    try {
      const res = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      ok = !res.error && res.status === 0;
    } catch {
      ok = false;
    }
    // taskkill 失败（进程已退出或不可用）时回退到 child.kill，不抛错。
    if (!ok) safeKill(child, 'SIGKILL');
    return { method: 'taskkill', ok };
  }
  let ok = false;
  try {
    // 负 PID 向整个进程组发信号；子进程是 detached shell，组长 PID == child.pid。
    process.kill(-child.pid, 'SIGTERM');
    ok = true;
  } catch {
    safeKill(child, 'SIGTERM');
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      safeKill(child, 'SIGKILL');
    }
  }, graceMs);
  if (timer.unref) timer.unref();
  return { method: 'process-group', ok };
}
