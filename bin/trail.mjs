#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { restoreTrellis } from '../.trail/lib/trellis-migrate.mjs';
import { parseArgs } from '../.trail/lib/util.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = path.join(PKG_ROOT, 'install.mjs');
let pkgVersion = null;
try {
  pkgVersion = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version || null;
} catch {
  /* 读不到版本时下面显示「版本未知」，不编造旧版本号 */
}
const displayVersion = pkgVersion || '版本未知';

function helpText() {
  return `Trail ${displayVersion} — 仓库内、可续接的个人 AI 编码工作流

用法：trail <命令> [参数]

初始化（全局命令）：
  trail init --<宿主> [--<宿主>]... [--target <目录>]
             [--import-trellis | --no-import-trellis] [--keep-trellis] [--bak-dir <目录>]
             [--no-hooks] [--dry-run] [--force] [--with-zcode-hooks | --no-zcode-hooks]
  trail init [--target <目录>] [选项]        # 交互终端里用方向键 + 空格选择宿主
      在目标项目安装 Trail；默认目标为当前 git 仓库根（或 --target）。
      宿主开关（12 个规范 id，可任意组合）：--dsh --zcode --claude-code --codex --opencode --trae
      --codebuddy --qoder --minimax --pi --omp --kimi。例如 trail init --dsh、trail init --codex、
      trail init --dsh --codex。只装所选宿主的专属文件；已安装宿主追加不删除，没有默认宿主；
      不接受 --host <id>、宿主别名开关（如 --claude、--mcode）或位置参数。
      没有给宿主开关、且 stdin 与 stdout 都是终端时，会显示 12 个宿主的多选选择框：上下方向键移动，
      空格勾选/取消，回车确认，Ctrl+C 或 Esc 取消（退出码 130）。首次全部不勾选、没有“默认”标记，
      必须用空格勾选至少一个宿主；已安装宿主预选并保留（空格不能取消）；取消或输入结束（EOF）
      不写任何文件。非交互环境（管道、CI、Agent 调用）或 --dry-run 没有给宿主开关时直接报错
      并以退出码 2 结束（至少选择一个宿主并给出示例），不写任何文件；--dry-run / --check /
      --help 不进入选择框。--uninstall / --update 不属于 trail init：卸载用 trail uninstall，
      刷新受管文件用 trail update；与 init 同用会报参数错误并退出 2，不写任何文件。
      --zcode（含 --dsh --zcode）仍自动合并目标已有的非 Trail ZCode hooks；只给 --dsh
      而不给 --zcode 时跳过 ZCode hooks；也可用 --with-zcode-hooks / --no-zcode-hooks 显式指定。
      --keep-trellis 只控制不迁移旧 Trellis，仍会弹出选择框（除非给了 --<宿主> 开关）。
      检测到 Trellis 时：终端会询问是否导入；非交互环境需显式给 --import-trellis / --no-import-trellis。
      迁移会把 .trellis 与 Trellis 的 skills/agents/commands/hooks 移到 bak/trellis-<时间戳>/，
      不删除、可恢复；导入会把 md/txt 原样复制，并把 task.json / check.jsonl / implement.jsonl
      转成 TASKS.md / CONTEXT.md（Trail recall 可搜）。
      面板索引：安装成功（退出码 0）后把目标仓库的主工作树根登记到面板索引
      （默认 ~/.trail/panel-repos.json，格式与 trail panel --add-repo 一致）；--target 指向
      linked worktree 或子目录也登记主工作树根；已登记不重复写；索引损坏不覆盖，只警告并提示
      trail panel --add-repo <目录> 修复；登记失败只警告，不改安装退出码。--dry-run、--check、
      参数错误、Trellis 迁移中止、受管文件冲突退出 1、trail uninstall、trail update 都不写索引；
      安装器不改宿主的用户级配置（~/.claude、~/.codex 等），只写这一个 Trail 面板索引。
  trail restore-trellis [备份目录]
      从 bak/trellis-* 恢复 Trellis 资产、AGENTS/CLAUDE 块和 hooks（保留 Trail 安装）。

更新（全局命令）：
  trail upgrade [--tag <tag|版本>] [--dry-run]
      升级本机 npm 全局安装的 @trail-workflow/trail（默认 @latest），不改当前项目文件。
      --tag 指定发行标签或版本（只允许字母、数字、点、连字符和下划线，如 beta、1.2.3）；
      --dry-run 只打印将执行的 npm 命令，不实际调用 npm。
      真实升级成功后读取 npm 全局包的 package.json 版本并打印实际版本号；
      --dry-run 和升级失败不读取版本号，读取失败时提示「未能读取当前安装版本，可运行 trail --version 确认」。
      这是 npm 全局安装；若你用 pnpm/yarn/bun 全局安装，可能升级到另一份 npm 全局副本。
      npm 不在 PATH 或安装失败时退出码非零，现有 CLI 与项目文件不改动。
  trail update [--dry-run] [--force | --skip-all | --create-new] [--allow-downgrade]
      用调用它的全局 CLI 自带模板刷新当前已安装 Trail 的 Git 项目（项目内 .trail/trail.mjs 不提供 update）。
      未改过的受管文件自动升级；改过的冲突文件在交互终端逐个询问 [y] 覆盖 / [s] 跳过 / [n] 写 .new 副本 /
      [a] 应用到剩余全部。非交互且未给冲突标志时跳过冲突、不阻塞，并以退出码 1 结束。
      --force / --skip-all / --create-new 互斥；--dry-run 只打印计划、不写文件也不询问（计划成功时退出码 0；参数错误仍为 2）。
      项目 kitVersion 高于调用方 CLI 时默认拒绝：先 trail upgrade，或确认要降级时加 --allow-downgrade。
      覆盖或自动升级前备份到 .trail/.backups/；用户文件（voice、INDEX、config、任务记录、journal 等）始终保留。
      --help 看 trail update 的完整用法与退出码说明。

卸载（全局命令）：
  trail uninstall [--target <目录>] [--force] [--dry-run]
      卸载已安装到当前 Git 项目的 Trail 受管文件、AGENTS 块、各宿主 Trail hooks/扩展/插件注册；
      保留 .trail/ 下的任务记录、journal、voice、INDEX、config、NOW 等用户数据。
      默认目标为当前 Git 仓库根（或 --target / 位置参数指定仓库根）；--force 删除被改过的受管文件，
      --dry-run 只列出将移除的内容不写任何文件。在已全局安装 trail 的项目目录可直接运行。

任务命令（在已安装 Trail 的项目内或子目录运行，会转交给项目的 .trail/trail.mjs）：
  new、approve、checkpoint、verify、review、close、next、resume、recall、status、doctor、panel、cleanup、merge

  trail merge <slug> [--continue | --abort | --status [--json]]
             [--allow-test-changes --user-confirmed "<用户明确确认的原话>"]
    只在主工作树运行：安全合并已收尾的 Trail worktree 任务（trail/<slug>）到主分支。
    在 Git 公共目录 trail-merge/worktree 的隔离 worktree 先跑主分支基线检查，再试合并；候选阶段把
    冻结基线清单与合并后配置检查按名字合并：同名检查只执行一次（同时覆盖基线与合并后配置，超时取更短者），
    新增检查只覆盖合并后配置；全部通过、覆盖完整且主分支/来源分支未移动、主工作树干净、隔离区干净
    才 git merge --ff-only。冲突或回归停在隔离区，修复并提交后用 --continue 重验，--abort
    丢弃隔离结果（不碰主分支、来源分支或其它 worktree）；不自动解决冲突，不删除或放宽既有检查。
    既有测试文件与检查入口（package.json、lockfile、Makefile、运行器配置、CI、scripts/*test*）按主分支/来源内容哈希冻结：修改/删除/改名默认拒绝并列出文件；新增测试与普通业务源码变更允许；
    修改既有测试必须由用户明确确认原话，并成对传 --allow-test-changes --user-confirmed "<原话>"
    留痕放行（只对当前列出的路径与哈希生效）。--status --json 的 testState 显示测试文件差异与确认。
    成功后到主工作树运行 trail cleanup <slug> 清理来源 worktree 与已合入分支；详见 trail merge --help。

  panel 任务面板（只读，默认只读当前仓库；支持多仓库与 worktree，归档任务按最终门禁展示）：
    trail panel [--json] [--repos <目录>...] [--all-repos] [--add-repo <目录>...]
                [--remove-repo <目录>...] [--list-repos] [--port <端口>] [--index <文件>]
    --json                 stdout 只输出一份 JSON 数据（不启动网页服务）
    --repos <目录>...      读取指定仓库（可重复或用逗号分隔）；--all-repos 读取索引里的全部仓库
    --add-repo <目录>...   把仓库登记到索引；--remove-repo <目录> 从索引移除
    --list-repos           列出索引仓库与是否存在；--index <文件> 指定索引（默认 ~/.trail/panel-repos.json）
    --port <端口>          启动本机只读网页服务，仅绑定 127.0.0.1（默认 0=自动分配）
    只读，不修改任务记录/证据/journal/owner；只有 --add-repo/--remove-repo 写索引文件；损坏索引拒绝覆盖。
    索引默认 ~/.trail/panel-repos.json；trail init 成功会自动登记目标仓库主工作树根（唯一由 init 写的索引文件）。

其它：
  trail --version | -v      显示版本
  trail --help | -h | help  本帮助

示例：
  trail init --codex
  trail init --dsh
  trail init --dsh --codex
  trail init --dsh --import-trellis
  trail init                      # 交互终端里用方向键 + 空格选择宿主
  trail new add-tag-filter --title "加标签筛选"
  trail next
  trail resume
  trail merge add-tag-filter
  trail cleanup add-tag-filter
  trail upgrade --dry-run
  trail update --dry-run
`;
}

function findProjectRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.trail', 'trail.mjs'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function gitRoot(start) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: start, encoding: 'utf8', windowsHide: true });
  if (r.status === 0 && String(r.stdout || '').trim()) return path.resolve(String(r.stdout).trim());
  return null;
}

function runNode(script, args, opts = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: opts.cwd || process.cwd(),
    stdio: 'inherit',
    windowsHide: false,
    env: { ...process.env, ...(opts.env || {}) },
  });
  if (r.error) {
    console.error(`✗ 无法启动 ${script}：${r.error.message}`);
    return 1;
  }
  return typeof r.status === 'number' ? r.status : 1;
}

function cmdInit(rest) {
  let args = [...rest];
  const helpRequested = args.includes('--help') || args.includes('-h');
  const hasTarget = args.some((a) => a === '--target' || String(a).startsWith('--target='));
  if (!helpRequested && !hasTarget) {
    const root = gitRoot(process.cwd());
    if (root) args = ['--target', root, ...args];
    // 非 Git 目录不注入 --target；位置参数与 --uninstall / --update 等非 init 选项都由安装器统一
    // 在目标校验前按参数错误拒绝（退出 2），不会被当作目标目录，也不会落入「至少选择一个宿主」。
  }
  return runNode(INSTALLER, ['--init', ...args], { cwd: process.cwd() });
}

function cmdUninstall(rest) {
  let parsed;
  try {
    parsed = parseArgs(rest, {
      target: { type: 'string' },
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean' },
    });
  } catch (err) {
    console.error(`✗ ${err && err.message ? err.message : err}`);
    return 2;
  }
  const { flags, positionals } = parsed;
  if (flags.help) {
    console.log('用法：trail uninstall [--target <目录>] [--force] [--dry-run]');
    console.log('卸载已安装到当前 Git 项目的 Trail：移除受管文件、AGENTS 块、各宿主 Trail hooks/扩展/插件注册，保留 .trail/ 任务记录与用户数据。');
    console.log('默认目标是当前 Git 仓库根；--target <目录> 或位置参数可指定仓库根（不是 git 根会报错）。');
    console.log('--force 删除被改过的受管文件；--dry-run 只列出将移除的内容，不写任何文件。');
    return 0;
  }
  if (positionals.length > 1) {
    console.error(`✗ trail uninstall 最多接受一个目标位置参数（收到 ${positionals.join(' ')}）；用 trail uninstall --help 看用法。`);
    return 2;
  }
  if (flags.target && positionals.length) {
    console.error('✗ --target 与位置参数不能同时给出目标；只保留一个。');
    return 2;
  }
  const targetArg = flags.target || positionals[0] || gitRoot(process.cwd());
  if (!targetArg) {
    console.error('✗ 当前目录不在 Git 仓库里，无法确定要卸载的项目；请进入项目根目录，或给 trail uninstall --target <目录>。');
    return 1;
  }
  const target = path.resolve(process.cwd(), targetArg);
  if (!fs.existsSync(path.join(target, '.trail')) || !fs.statSync(path.join(target, '.trail')).isDirectory()) {
    console.error(`✗ ${target} 没有找到 .trail/ 目录，看起来还没有安装 Trail，无需卸载。`);
    return 1;
  }
  const args = ['--uninstall', '--target', target];
  if (flags.force) args.push('--force');
  if (flags['dry-run']) args.push('--dry-run');
  return runNode(INSTALLER, args, { cwd: process.cwd() });
}

function cmdRestore(rest) {
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log('用法：trail restore-trellis [备份目录]');
    console.log('按 bak/trellis-*/MANIFEST.json 把 Trellis 资产、AGENTS/CLAUDE 块和 hooks 恢复回原路径；缺省取最近备份。目标路径已存在时拒绝且不覆盖；保留 Trail 安装。');
    return 0;
  }
  const root = findProjectRoot(process.cwd());
  if (!root) {
    console.error('✗ 当前目录不在已安装 Trail 的项目里（找不到 .trail/trail.mjs）；先运行 trail init。');
    return 1;
  }
  const backupArg = rest.find((a) => !a.startsWith('-')) || null;
  try {
    const res = restoreTrellis(root, backupArg);
    console.log(`✓ 已恢复 Trellis：${res.moved} 项资产、${res.agentFiles} 个指令块、${res.hooksAdded} 个 hooks`);
    console.log(`  备份目录：${res.backupDir}（未删除；Trail 安装保留）`);
    return 0;
  } catch (err) {
    console.error(`✗ ${err && err.message ? err.message : err}`);
    return 1;
  }
}

const UPGRADE_TAG_RE = /^[A-Za-z0-9._-]+$/;

function upgradeHelpText() {
  return `用法：trail upgrade [--tag <tag|版本>] [--dry-run]

升级本机已安装的 @trail-workflow/trail 全局包（npm 全局安装），不改当前项目文件。
默认安装 @trail-workflow/trail@latest；项目模板请用 trail update 刷新。

选项：
  --tag <tag|版本>  指定发行标签或版本（如 latest、beta、1.2.3）；默认 latest。
                    只允许字母、数字、点、连字符和下划线（[A-Za-z0-9._-]），且不能以连字符开头；
                    非法值直接报错并以退出码 2 结束，不调用 npm。
  --dry-run         只打印将执行的 npm 命令，不实际调用 npm，也不读取版本号。
  --help, -h        显示本帮助。

说明：
  - 执行 npm install -g @trail-workflow/trail@<tag>；这是 npm 全局安装，
    若你用 pnpm/yarn/bun 全局安装，可能升级到另一份 npm 全局副本。
  - 在项目外也可用；不修改任何项目文件。
  - 按 npm 的退出码返回；npm 不在 PATH 或执行失败时打印原因与下一步。
  - 真实升级成功后执行 npm root -g，读取 @trail-workflow/trail/package.json 的 version，
    打印实际版本号；--dry-run 和升级失败不读取版本号。
  - 升级成功但版本号读取失败时仍退出 0，提示「未能读取当前安装版本，可运行 trail --version 确认」。
  - 升级全局 CLI 不会自动刷新项目；刷新项目请在项目内运行 trail update。
`;
}

function updateHelpText() {
  return `用法：trail update [--dry-run] [--force | --skip-all | --create-new] [--allow-downgrade]

用调用它的全局 CLI 自带模板与安装器，把当前已安装 Trail 的 Git 项目刷新到该 CLI 版本。
只由全局 CLI 提供；项目内 .trail/trail.mjs 没有 update 子命令。在项目子目录也可运行。
未改过的受管文件自动升级；改过的受管文件（冲突）不静默覆盖；用户文件与任务记录始终保留。
不刷新宿主 hook 配置/注册，不改变已安装宿主集合，不自动提交 Git。

选项：
  --dry-run            只打印计划、冲突列表与将采用的策略；不写任何文件、不询问、不推进版本；
                       有冲突时只要参数合法、计划成功也以退出码 0 结束；参数解析错误仍退出 2。
  --force              覆盖全部冲突文件；覆盖前备份原文件到 .trail/.backups/。
  --skip-all           跳过全部冲突文件；保留原文件与原清单哈希。
  --create-new         为冲突文件写 <文件>.new 副本（内容等于调用方模板），原文件与清单哈希不变；
                       若 .new 已存在则保留上次的对比副本并提示；退出码 1（仍有未解决冲突）。
  --allow-downgrade    项目 kitVersion 高于调用方 CLI 版本时，仍按调用方模板刷新并写入调用方版本。
  --help, -h           显示本帮助。

冲突策略（--force / --skip-all / --create-new 互斥，同时传入多个退出 2）：
  - 交互（stdin 与 stdout 都是终端且未给冲突标志）：逐个冲突询问
    [y] 覆盖 / [s] 跳过 / [n] 写 .new 副本 / [a] 应用到剩余全部（选 a 后再问一次 y/s/n）；
    输入不合法会重新询问；EOF 按跳过处理。
  - 非交互且未给冲突标志：跳过全部冲突，不阻塞等待输入，以退出码 1 结束并列出可用标志。

版本与退出码：
  - 项目清单 kitVersion 高于调用方 CLI：默认拒绝并退出 1，先 trail upgrade 或加 --allow-downgrade。
  - 清单缺 kitVersion 或版本无法解析（只支持 x.y.z）：不阻止更新，提示后按调用方模板继续。
  - 0 = 无冲突或全部冲突已解决且处理完成/无变化；1 = 仍有未解决冲突、版本拒绝或执行错误；
    2 = 参数错误（如互斥标志同时传入、未知参数、多余位置参数）。
    --dry-run 在参数合法且计划打印成功时恒退出 0（有冲突或降级预览也是 0）；参数错误仍退出 2。
`;
}

function findNpmOnPathWin() {
  let pathValue = '';
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === 'path') {
      pathValue = process.env[key] || '';
      break;
    }
  }
  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = rawDir.replace(/^"|"$/g, '').trim();
    if (!dir) continue;
    for (const name of ['npm.cmd', 'npm.exe', 'npm.bat']) {
      if (fs.existsSync(path.join(dir, name))) return path.join(dir, name);
    }
  }
  return null;
}

function runNpmSync(npmOnPathWin, args, opts = {}) {
  if (process.platform === 'win32') {
    if (!npmOnPathWin) return null;
    // Windows 的 npm 是 .cmd shim：先在 PATH 里确认存在，再由 cmd.exe 按 basename 经 PATH 调用。
    // 不把 npm 的完整路径交给 /c（路径含空格会被拆开），也不拼 shell 字符串；
    // 调用方只传固定参数与已按白名单校验的 tag，参数不经过 shell 字符串插值。
    const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/s', '/c', path.basename(npmOnPathWin), ...args], {
      stdio: opts.capture ? ['ignore', 'pipe', 'ignore'] : 'inherit',
      encoding: 'utf8',
      shell: false,
      windowsHide: false,
      timeout: opts.timeout,
    });
  }
  return spawnSync('npm', args, {
    stdio: opts.capture ? ['ignore', 'pipe', 'ignore'] : 'inherit',
    encoding: 'utf8',
    shell: false,
    windowsHide: false,
    timeout: opts.timeout,
  });
}

function readInstalledGlobalVersion(npmOnPathWin) {
  const rootResult = runNpmSync(npmOnPathWin, ['root', '-g'], { capture: true, timeout: 15000 });
  if (!rootResult || rootResult.error || rootResult.status !== 0) return null;
  const globalRoot = String(rootResult.stdout || '').trim();
  if (!globalRoot) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(globalRoot, '@trail-workflow', 'trail', 'package.json'), 'utf8'));
    const version = pkg && typeof pkg.version === 'string' ? pkg.version.trim() : '';
    return version || null;
  } catch {
    return null;
  }
}

function cmdUpgrade(rest) {
  let parsed;
  try {
    parsed = parseArgs(rest, {
      tag: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean' },
    });
  } catch (err) {
    console.error(`✗ ${err && err.message ? err.message : err}`);
    return 2;
  }
  const { flags, positionals } = parsed;
  if (flags.help) {
    console.log(upgradeHelpText());
    return 0;
  }
  if (positionals.length) {
    console.error(`✗ trail upgrade 不接受位置参数：${positionals.join(' ')}；用 trail upgrade --help 看用法。`);
    return 2;
  }
  const tag = flags.tag === undefined ? 'latest' : String(flags.tag);
  if (tag.startsWith('-') || !UPGRADE_TAG_RE.test(tag)) {
    console.error(`✗ 非法 tag：${JSON.stringify(tag)}。只允许字母、数字、点、连字符和下划线（[A-Za-z0-9._-]），且不能以连字符开头；未调用 npm。`);
    return 2;
  }
  const spec = `@trail-workflow/trail@${tag}`;
  if (flags['dry-run']) {
    console.log(`[dry-run] 将执行：npm install -g ${spec}`);
    console.log('  未调用 npm，未修改全局包或项目文件。');
    return 0;
  }
  const npmArgs = ['install', '-g', spec];
  const npmOnPathWin = process.platform === 'win32' ? findNpmOnPathWin() : null;
  if (process.platform === 'win32' && !npmOnPathWin) {
    console.error(`✗ 找不到 npm：在 PATH 中没有找到 npm.cmd，无法升级全局 CLI（${spec}）。`);
    console.error('  下一步：确认已安装 Node.js（自带 npm），检查 PATH 后重试；未修改任何项目文件。');
    return 1;
  }
  const result = runNpmSync(npmOnPathWin, npmArgs);
  if (result.error) {
    const reason =
      result.error.code === 'ENOENT'
        ? '找不到 npm（可能尚未安装 Node.js，或 PATH 里没有 npm）'
        : result.error.message;
    console.error(`✗ 无法运行 npm：${reason}；升级 ${spec} 失败。`);
    console.error('  下一步：确认已安装 Node.js（自带 npm），检查 PATH 后重试；未修改任何项目文件。');
    return 1;
  }
  if (result.status === 0) {
    const installedVersion = readInstalledGlobalVersion(npmOnPathWin);
    console.log(`✓ 已更新全局 CLI：${spec}${installedVersion ? `（版本 ${installedVersion}）` : ''}`);
    if (!installedVersion) console.log('  未能读取当前安装版本，可运行 trail --version 确认');
    console.log('  这是 npm 全局安装；不改当前项目文件。项目模板用 trail update 刷新。');
    return 0;
  }
  const code = typeof result.status === 'number' ? result.status : 1;
  const signal = result.signal ? `，信号 ${result.signal}` : '';
  console.error(`✗ npm 全局安装失败（退出码 ${code}${signal}）：${spec}`);
  console.error('  下一步：检查 npm、PATH、全局安装权限与网络后重试；现有 CLI 未改动，未修改任何项目文件。');
  return code || 1;
}

function cmdUpdate(rest) {
  let parsed;
  try {
    parsed = parseArgs(rest, {
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      'skip-all': { type: 'boolean' },
      'create-new': { type: 'boolean' },
      'allow-downgrade': { type: 'boolean' },
      help: { type: 'boolean' },
    });
  } catch (err) {
    console.error(`✗ ${err && err.message ? err.message : err}`);
    return 2;
  }
  const { flags, positionals } = parsed;
  if (flags.help) {
    console.log(updateHelpText());
    return 0;
  }
  if (positionals.length) {
    console.error(`✗ trail update 不接受位置参数：${positionals.join(' ')}；用 trail update --help 看用法。`);
    return 2;
  }
  const strategies = ['force', 'skip-all', 'create-new'].filter((key) => flags[key]);
  if (strategies.length > 1) {
    console.error('✗ --force、--skip-all、--create-new 不能同时用；请只选一个冲突策略。');
    return 2;
  }
  const root = gitRoot(process.cwd());
  if (!root) {
    console.error('✗ 当前目录不在 Git 仓库里，trail update 只能刷新已安装 Trail 的 Git 项目；请进入项目根目录，或先运行 trail init。');
    return 1;
  }
  if (!fs.existsSync(path.join(root, '.trail', 'trail.mjs'))) {
    console.error('✗ 当前项目尚未安装 Trail（找不到 .trail/trail.mjs）；先在项目根运行 trail init。');
    return 1;
  }
  if (!fs.existsSync(path.join(root, '.trail', '.install-manifest.json'))) {
    console.error('✗ 当前项目缺少 Trail 安装记录（.trail/.install-manifest.json）；先运行 trail init 安装，或修复安装清单后重试。');
    return 1;
  }
  const args = ['--update', '--target', root];
  if (flags['dry-run']) args.push('--dry-run');
  if (flags.force) args.push('--force');
  if (flags['skip-all']) args.push('--skip-all');
  if (flags['create-new']) args.push('--create-new');
  if (flags['allow-downgrade']) args.push('--allow-downgrade');
  return runNode(INSTALLER, args, { cwd: process.cwd() });
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || ['--help', '-h', 'help'].includes(argv[0])) {
    console.log(helpText());
    return 0;
  }
  if (['--version', '-v', 'version'].includes(argv[0])) {
    console.log(displayVersion);
    return 0;
  }
  let cmd = argv[0];
  let rest = argv.slice(1);
  if (cmd === '--init') {
    console.error(
      '✗ 已不再支持 trail --init：请改用 trail init，并用规范宿主开关选择宿主（例如 trail init --dsh，或 trail init --codex）。未写入任何文件。',
    );
    return 2;
  }
  if (cmd === 'init') return cmdInit(rest);
  if (cmd === 'uninstall') return cmdUninstall(rest);
  if (cmd === 'restore-trellis') return cmdRestore(rest);
  if (cmd === 'upgrade') return cmdUpgrade(rest);
  if (cmd === 'update') return cmdUpdate(rest);

  const root = findProjectRoot(process.cwd());
  if (!root) {
    console.error('✗ 当前目录不在已安装 Trail 的项目里（找不到 .trail/trail.mjs）；先运行 trail init。');
    return 1;
  }
  return runNode(path.join(root, '.trail', 'trail.mjs'), argv, { cwd: root, env: { TRAIL_PANEL_CWD: process.cwd() } });
}

process.exitCode = main();
