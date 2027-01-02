#!/usr/bin/env node
/**
 * Trail 安装器：把 kit（本仓库）的受管文件装进目标项目。
 *
 *   node install.mjs --target <项目> [--<宿主>]... [--dry-run] [--force] [--with-zcode-hooks] [--no-zcode-hooks] [--no-hooks]
 *   node install.mjs --target <项目> --check
 *   trail uninstall [--target <项目>] [--force] [--dry-run]   # 调用本安装器的 --uninstall
 *   node install.mjs --target <项目> --uninstall [--force]
 *   node install.mjs --update --target <项目> [--dry-run] [--force | --skip-all | --create-new] [--allow-downgrade]
 *
 * 设计：
 * - 复制，不依赖 symlink；全部写受管文件与明确的受管块。
 * - 宿主集合来自 .trail/lib/hosts.mjs（唯一注册表）；宿主只能通过规范 --<id> 开关选择（12 个，可任意组合），
 *   没有默认宿主：非交互或 --dry-run 未给开关直接报错退出 2，交互终端弹出首次全不勾选的选择框。
 *   已安装宿主追加不删除；旧清单没有 hosts 字段时按 dsh + zcode 兼容。
 * - 目标已有非 Trail 的 ZCode hooks 时默认不合并，需显式 --with-zcode-hooks；为保留既有行为，
 *   规范 --zcode（含 --dsh --zcode）会自动合并，只给 --dsh 而不给 --zcode 时跳过 ZCode hooks。
 *   其它宿主的 hooks/settings 只追加/移除 Trail 条目（保留用户键，非法结构跳过并警告）。
 * - 先写临时文件再 rename；改用户配置文件前备份到 .trail/.backups/。
 * - 幂等：重复安装不产生差异；升级只覆盖「用户没改过」的受管文件。
 * - 只有 trail init 安装成功（退出码 0）后，才把目标仓库的主工作树根登记到面板索引
 *   （默认 ~/.trail/panel-repos.json）；只写 Trail 自己的索引，不写任何宿主的用户级配置。
 * - 只读/失败路径（--dry-run、--check、参数错误、Trellis 迁移中止、冲突退出 1、--uninstall、--update）不写索引。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  VERSION,
  DEFAULT_CONFIG,
  DEFAULT_KNOWLEDGE_PATHS,
} from './.trail/lib/constants.mjs';
import {
  TrailError,
  fail,
  exists,
  readText,
  writeText,
  writeTextAtomic,
  ensureDir,
  sha256FileCanonical,
  matchesManagedHash,
  rel,
  parseArgs,
  backupFile,
  listFiles,
  clip,
} from './.trail/lib/util.mjs';
import {
  isGitRepo,
  git,
  mainWorktreeRoot,
  repoInfo,
  beginGitReadCache,
  endGitReadCache,
  invalidateGitReadCache,
} from './.trail/lib/git.mjs';
import { writeNow } from './.trail/lib/store.mjs';
import { detectTrellis, formatDetection, migrateTrellis, importTrellisDocs, parseImportAnswer } from './.trail/lib/trellis-migrate.mjs';
import { registerPanelRepo, defaultIndexPath } from './.trail/lib/panel.mjs';
import {
  HOSTS,
  getHost,
  listHostIds,
  normalizeHostList,
  resolveInstalledHosts,
} from './.trail/lib/hosts.mjs';
import { shouldPromptHostSelection, runHostPicker } from './.trail/lib/host-picker.mjs';
import {
  ensureJsonHostConfig,
  stripJsonHostConfig,
  ensurePiSettings,
  stripPiSettings,
  ensureOpenCodePackage,
  stripOpenCodePackage,
  inspectHostHook,
  isTrailHookEntry,
  hookEventsLabel,
  hookTrustHint,
} from './.trail/lib/hooks.mjs';

const KIT = path.dirname(fileURLToPath(import.meta.url));
const SKILLS = ['trail-think', 'trail-build', 'trail-check', 'trail-finish', 'trail-continue', 'trail-resume', 'trail-recall', 'trail-review', 'trail-debug', 'trail-gotchas'];
const HOOK_CMD = 'node "${ZCODE_PROJECT_DIR}/.trail/zcode-hook.mjs"';
const ASSET_KINDS = new Set(['extension', 'plugin']);

function kitVersion() {
  try {
    return JSON.parse(readText(path.join(KIT, 'package.json'))).version || VERSION;
  } catch {
    return VERSION;
  }
}

function usage() {
  return `Trail ${kitVersion()} 安装器

用法：
  trail init --<宿主> [--<宿主>]... [--target <项目目录>] [选项]
  trail init --dsh
  trail init --codex
  trail init --dsh --codex
  trail init [--target <项目目录>] [选项]        # 在交互终端里用方向键 + 空格选择宿主
  trail uninstall [--target <项目目录>] [--force] [--dry-run]
  node install.mjs --target <项目目录> [选项]
  node install.mjs --update --target <项目目录> [--dry-run] [--force | --skip-all | --create-new] [--allow-downgrade]

选项：
  --init                  初始化入口（等价于全局 trail init）；支持 Trellis 检测/导入/备份
  宿主开关（12 个规范 id，可任意组合）：
    ${listHostIds().map((id) => `--${id}`).join(' / ')}
                          选择要安装的宿主；可重复/组合，只装所选宿主的专属文件；已安装宿主追加不删除。
                          不接受 --host <id>、宿主别名开关或位置参数；首次没有默认宿主。
  交互选择                在 stdin 与 stdout 都是终端、且没有用 --<宿主> 开关指定宿主时，
                          会显示 12 个宿主的多选列表：上下方向键移动、空格勾选/取消、回车确认、
                          Ctrl+C 或 Esc 取消；首次全部不勾选，必须用空格勾选至少一个；已安装宿主预选
                          并保留（空格不能取消）。取消、Esc 或输入结束（EOF）不会写入任何文件。
                          非交互环境（管道、CI、Agent 调用）或 --dry-run 没有给宿主开关时直接报错
                          （退出码 2，至少选择一个宿主并给出示例），不写入任何文件；--dry-run /
                          --check / --help 不显示选择框。--uninstall / --update 不在 --init 下使用：
                          卸载请运行 trail uninstall（或去掉 --init 用 install.mjs --uninstall）；
                          刷新受管文件请运行 trail update（或 install.mjs --update）；配合 --init
                          传入会报参数错误并以退出码 2 结束、不写入任何文件。--keep-trellis 只控制
                          是否共存，仍会弹出选择框（除非给了宿主开关）。
  --no-hooks              不安装任何自动 hook（ZCode、JSON 宿主、Pi/OMP/OpenCode 扩展/插件都跳过）；
                          已有 Trail 注册不因它被删除
  --import-trellis        检测到 Trellis 时导入文档与任务元数据（md/txt + task.json + check/implement.jsonl）
  --no-import-trellis     检测到 Trellis 时只备份/停用，不导入
  --keep-trellis          不迁移 Trellis（保留共存；不会询问导入）。仍会弹出宿主选择框（除非给了 --<宿主> 开关）
                          仅控制是否与旧 Trellis 共存，与选择宿主无关
  --bak-dir <dir>         Trellis 备份根目录（默认 bak；备份实际写到 <dir>/trellis-<时间戳>/）
  --target <dir>          目标项目根（底层非 init 安装命令必须是 git 仓库根；trail init / --init 也接受子目录或 linked worktree，
                          会向上解析到所在工作树根安装；请用 --target）
  --dry-run               只显示将做什么，不写任何文件
  --force                 覆盖用户改过的受管文件 / 强制合并 hooks / 卸载时删除改过的受管文件
  --check                 只检查目标项目与安装清单是否一致（受管文件、已装宿主技能/指令/hook 注册）；不安装。
                          init 下只读检查，不要求宿主开关；不能与 --uninstall 同时用（互斥，退出 2、不写文件）
                          只读，不写面板索引
                          受管文本按 LF 规范哈希比较，CRLF/LF 往返不算改动；旧清单的原始哈希仍识别
  --with-zcode-hooks      目标 .zcode/config.json 已有别的 hooks 时，仍合并写入 Trail 的 SessionStart / UserPromptSubmit
                          规范 --zcode（含 --dsh --zcode）会自动合并；只给 --dsh 而不给 --zcode 时会跳过 ZCode hooks
  --no-zcode-hooks        只跳过 ZCode hooks（其它宿主仍安装；--no-hooks 会跳过全部）；只给 --dsh 而不给 --zcode 时也会跳过
  --uninstall             卸载受管文件、AGENTS 块、ZCode 与其它宿主的 Trail hook 条目、插件/扩展注册与
                          Trail 添加的 OpenCode package type；保留用户设置、任务记录与 .trail/ 数据。
                          已全局安装时在项目目录运行 trail uninstall（它调用本安装器的 --uninstall）
                          不属于 --init：与 --init 同用会报参数错误并退出 2，不卸载、不写文件
  --update                由全局 trail update 调用：用本 CLI 自带模板刷新已安装项目的受管文件（缺失补装、
                          未改过自动升级、改过的按冲突策略处理；只为安装时真实生成的 hook 资产做升级，不补装安装时跳过的扩展/插件；不装/卸宿主、不改 hook 注册、不动用户文件）
                          --dry-run 只打印计划、不写文件也不询问（计划成功退出码 0；参数错误退出 2）；无冲突标志且非交互时跳过冲突并退出 1
                          不属于 --init：与 --init 同用会报参数错误并退出 2，不写文件
  --allow-downgrade       配合 --update：项目清单 kitVersion 高于调用方 CLI 时仍按调用方模板刷新并记录调用方版本
  --skip-all              配合 --update：跳过全部冲突文件（保留原文件与清单哈希；退出 1）
  --create-new            配合 --update：为冲突文件写 <文件>.new 副本（保留原文件与清单哈希；退出 1）
                          --force / --skip-all / --create-new 互斥；同时传入多个退出 2
  --restore-trellis <dir> 恢复命令由全局 trail restore-trellis [备份目录] 提供
  --help, --version

装什么（共享的 10 个技能始终装到 .agents/skills/trail-*）：
  .trail/{trail.mjs,zcode-hook.mjs,hooks/**,lib/**,templates/**}    CLI、共享 hook 入口与模板
  .trail/.gitattributes                                   journal/*.md merge=union（合并时两边追加自动保留）
  .trail/.gitignore                                       worktrees/NOW.md/.runtime 等本地路径不提交（NOW.md 从索引移出，文件保留）
  .agents/skills/trail-*/SKILL.md（+ references）         共享的 10 个技能
  宿主技能目录（按所选宿主复制）：Claude Code .claude/skills、OpenCode .opencode/skills、Trae .trae/skills、
    CodeBuddy .codebuddy/skills、Qoder .qoder/skills、MiniMax Code .minimax/skills、OMP .omp/skills；
    DSH / ZCode / Codex / Pi / Kimi Code 直接读共享 .agents/skills
  .claude/rules/trail.md（仅 Claude Code）                  @../../AGENTS.md
  .zcode/commands/trail-*.md（仅 ZCode）                    ZCode 薄命令入口
  .zcode/agents/trail-*.md（仅 ZCode）                      ZCode 子代理定义（builder / checker / reviewer）
  自动 hook（选中宿主且未 --no-hooks，只增删 Trail 条目并保留用户配置）：
    JSON 事件型：Claude Code .claude/settings.json、Codex .codex/hooks.json、Trae .trae/hooks.json（version 1）、
      CodeBuddy .codebuddy/settings.json、Qoder .qoder/settings.json（SessionStart + UserPromptSubmit）、
      MiniMax Code .minimax/hooks.json（仅 SessionStart）
    ZCode：.zcode/config.json（SessionStart + UserPromptSubmit，默认行为不变）
    扩展/插件型：Pi .pi/extensions/trail/index.ts + .pi/settings.json extensions 注册；
      OMP .omp/extensions/trail/index.ts（自动发现）；OpenCode V2 .opencode/plugins/trail/index.js（package.json type=module）
    DSH 与 Kimi Code 无项目级 hook：只装共享技能与 AGENTS.md 路由
  .trail/{voice.md,voice-examples.md,INDEX.md,config.json,NOW.md,tasks/,archive/,journal/}  缺失时生成（已存在则保留）
  首次生成的 .trail/config.json 中 checks 为空数组；检查命令需手动配置
  AGENTS.md 的 <!-- TRAIL:START -->…<!-- TRAIL:END --> 块（保留块外内容）

面板索引（trail init 成功时自动登记；其它命令不写；详见 README「任务面板」）：
  trail init 安装成功（退出码 0）后，把目标仓库的主工作树根绝对路径登记到面板索引
  （默认 ~/.trail/panel-repos.json，与 trail panel --add-repo 格式一致：{ "version": 1, "repos": [...] }）；
  目标在 linked worktree 或子目录时登记主工作树根；已登记不重复写；索引损坏不覆盖，只警告并给出
  trail panel --add-repo <目录> 修复命令；登记失败只警告，不改安装退出码。
  --dry-run、--check、参数错误、Trellis 迁移中止、受管文件冲突退出 1、trail uninstall、trail update 都不写索引。

安装后（安装器不改宿主的用户级配置（~/.claude、~/.codex、~/.kimi-code 等），只写上面这一个 Trail 面板索引；也不替你授予信任或启用开关；详见 README）：
${HOSTS.filter((h) => h.hook.kind !== 'none')
  .map((h) => `  - ${h.name}：${hookTrustHint(h)}`)
  .join('\n')}
  - DSH / Kimi Code：无项目级 hook，靠共享技能 + 根 AGENTS.md 路由。
  - 运行 node .trail/trail.mjs doctor 自检；node .trail/trail.mjs --help 看命令。
`;
}

function collectManaged(hostIds, { hooks = true, skipHookFiles = [] } = {}) {
  const ids = normalizeHostList(hostIds);
  const hosts = ids.map((id) => getHost(id)).filter(Boolean);
  const skipped = new Set(skipHookFiles);
  const out = [];
  const seen = new Set();
  const add = (abs, destRel = null) => {
    if (!exists(abs) || !fs.statSync(abs).isFile()) return;
    const r = destRel || rel(KIT, abs).split(path.sep).join('/');
    if (seen.has(r)) return;
    seen.add(r);
    out.push({ src: abs, rel: r });
  };
  add(path.join(KIT, '.trail', 'trail.mjs'));
  add(path.join(KIT, '.trail', 'zcode-hook.mjs'));
  // npm 包默认不包含 .gitignore；打包后用 templates/trail.gitignore 作为来源
  const dotGitignore = exists(path.join(KIT, '.trail', '.gitignore'))
    ? path.join(KIT, '.trail', '.gitignore')
    : path.join(KIT, '.trail', 'templates', 'trail.gitignore');
  if (exists(dotGitignore)) add(dotGitignore, '.trail/.gitignore');
  add(path.join(KIT, '.trail', '.gitattributes'));
  for (const f of listFiles(path.join(KIT, '.trail', 'lib'), { filter: (p) => p.endsWith('.mjs') })) add(f);
  for (const f of listFiles(path.join(KIT, '.trail', 'hooks'))) add(f);
  for (const f of listFiles(path.join(KIT, '.trail', 'templates'), { filter: (p) => !p.endsWith('.DS_Store') })) add(f);
  for (const name of SKILLS) {
    for (const f of listFiles(path.join(KIT, '.agents', 'skills', name))) add(f);
  }
  if (ids.includes('zcode')) {
    for (const f of listFiles(path.join(KIT, '.zcode', 'commands'), { filter: (p) => /trail-.*\.md$/i.test(p) })) add(f);
    for (const f of listFiles(path.join(KIT, '.zcode', 'agents'), { filter: (p) => /trail-.*\.md$/i.test(p) })) add(f);
  }
  for (const host of hosts) {
    for (const skillDir of host.skillDirs || []) {
      for (const name of SKILLS) {
        const srcDir = path.join(KIT, '.agents', 'skills', name);
        for (const f of listFiles(srcDir)) {
          const suffix = rel(srcDir, f).split(path.sep).join('/');
          add(f, `${skillDir}/${name}/${suffix}`);
        }
      }
    }
    if (host.instructionKind === 'claude-rule') {
      add(path.join(KIT, '.trail', 'hook-templates', 'claude-rule', 'trail.md'), '.claude/rules/trail.md');
    }
    if (hooks && ASSET_KINDS.has(host.hook.kind) && !skipped.has(host.id)) {
      const ext = host.hook.kind === 'plugin' ? 'index.js' : 'index.ts';
      add(path.join(KIT, '.trail', 'hook-templates', host.hook.template, ext), host.hook.file);
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function defaultConfig(target) {
  const knowledgePaths = [...DEFAULT_KNOWLEDGE_PATHS];
  if (exists(path.join(target, 'research', 'findings'))) knowledgePaths.push('research/findings');
  return {
    ...DEFAULT_CONFIG,
    checks: [],
    knowledgePaths,
  };
}

/**
 * 目标解析：只接受已存在的目录与 Git 仓库。
 * - 非 init 命令保持旧行为：目标必须是仓库根（linked worktree 根也算根），子目录报错；
 * - init 允许 --target 指向子目录：向上找到所在工作树的根并安装到工作树根。
 * 返回 { target, mainRoot }：target 是实际安装目录（所在工作树根）；mainRoot 是该仓库主工作树根
 * （目标在 linked worktree 或子目录时为主仓根），用于面板索引登记。
 */
function resolveTarget(dir, { allowSubdir = false } = {}) {
  const target = path.resolve(dir);
  if (!exists(target) || !fs.statSync(target).isDirectory()) fail(`目标不存在或不是目录：${target}`);
  // 一次探测同时拿到「是否在 Git 工作树内」与仓库根，替代原先 isGitRepo + show-toplevel 两次查询。
  const info = repoInfo(target);
  if (!info.inside) fail(`目标不是 git 仓库：${target}\nTrail 需要 Git；请先 git init 或换到已有仓库。`);
  const topPath = info.top;
  if (topPath && topPath.toLowerCase() === target.toLowerCase()) {
    // 只有 init 需要登记用的 mainRoot；其它命令不额外查询 Git。
    const main = allowSubdir ? mainWorktreeRoot(target) : null;
    const mainRoot = main && exists(main) && fs.statSync(main).isDirectory() ? path.resolve(main) : target;
    return { target, mainRoot };
  }
  if (!allowSubdir) {
    const where = topPath ? `；仓库根是 ${topPath}。` : '';
    fail(`目标必须是 git 仓库根目录：你给的是 ${target}${where}`);
  }
  if (!topPath) fail(`目标不在 Git 工作树内：${target}`);
  const main = mainWorktreeRoot(topPath);
  const mainRoot = main && exists(main) && fs.statSync(main).isDirectory() ? path.resolve(main) : topPath;
  return { target: topPath, mainRoot };
}

function prepareTarget(dir) {
  return resolveTarget(dir).target;
}

/**
 * trail init 安装成功后登记目标仓库的主工作树根到面板索引（只写 Trail 自己的索引文件）。
 * - 只有 installStatus === 0 才调用；索引损坏不覆盖，失败只警告、不改安装退出码；
 * - 已登记（含 realpath/大小写等价的路径）不重复写；
 * - 输出路径、结果（新登记/已在索引中）与失败原因、修复命令。
 */
function registerInitRepo(targetInfo) {
  const pathForRegister = targetInfo.mainRoot;
  let indexFile = null;
  let res;
  try {
    // os.homedir() 可能抛错（HOME/USERPROFILE 缺失或不可用）：与写索引失败一样只警告，不改安装退出码。
    indexFile = defaultIndexPath();
    res = registerPanelRepo(indexFile, pathForRegister, { cwd: process.cwd() });
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    res = {
      ok: false,
      state: indexFile ? 'write-error' : 'index-path-error',
      path: pathForRegister,
      error: indexFile ? detail : `无法确定面板索引路径（${detail}）`,
      index: { state: 'ok', path: indexFile, repoCount: 0, error: null },
    };
  }
  if (res.ok) {
    const idxText = `索引：${res.index.path}（共 ${res.index.repoCount} 个仓库）`;
    if (res.state === 'added') {
      console.log(`  面板索引：已登记仓库 ${res.path}`);
      console.log(`    ${idxText}`);
    } else {
      console.log(`  面板索引：仓库已在索引中 ${res.path}（未重复写入）`);
      console.log(`    ${idxText}`);
    }
    for (const w of res.warnings || []) console.log(`    ! ${w}`);
    console.log('  查看或管理：trail panel --list-repos / trail panel --all-repos / trail panel --remove-repo <目录>');
    return res;
  }
  const indexPath = res.index && res.index.path ? res.index.path : indexFile;
  if (res.state === 'corrupt') {
    console.log(`  ! 面板索引损坏，未自动登记：${res.path}`);
    console.log(`    索引文件：${indexPath}；原因：${res.error}。未改动该文件。`);
    console.log(`    修复：先修复或删除索引文件（或备份后删除），再运行 trail panel --add-repo "${res.path}" 登记；`);
    console.log('    也可以运行 trail panel --add-repo <目录> --index <另一个索引文件> 换一个索引文件。');
  } else {
    console.log(`  ! 面板索引未自动登记：${res.path}（原因：${res.error || '未知错误'}）`);
    console.log(`    索引文件：${indexPath || '（无法确定默认索引路径）'}`);
    const fix = res.state === 'index-path-error'
      ? '检查 HOME / USERPROFILE 环境变量后重试'
      : '检查索引文件所在目录的写权限后重试';
    console.log(`    修复：${fix}，或运行 trail panel --add-repo "${res.path}" 手动登记。`);
  }
  return res;
}

function replaceAgentsBlock(current, snippet) {
  const start = '<!-- TRAIL:START -->';
  const end = '<!-- TRAIL:END -->';
  const s = current.indexOf(start);
  const e = current.indexOf(end);
  if (s >= 0 && e > s) {
    const before = current.slice(0, s);
    const after = current.slice(e + end.length);
    const next = `${before}${snippet.trim()}${after}`;
    return { content: next, action: next === current ? 'same' : 'update' };
  }
  if (!current.trim()) return { content: `${snippet.trim()}\n`, action: 'create' };
  return { content: `${current.replace(/\s+$/, '')}\n\n${snippet.trim()}\n`, action: 'append' };
}

function removeAgentsBlock(current) {
  const start = '<!-- TRAIL:START -->';
  const end = '<!-- TRAIL:END -->';
  const s = current.indexOf(start);
  const e = current.indexOf(end);
  if (s < 0 || e < 0 || e < s) return { content: current, changed: false };
  let before = current.slice(0, s).replace(/\s+$/, '');
  let after = current.slice(e + end.length).replace(/^\s+/, '');
  let content = before;
  if (after) content = before ? `${before}\n\n${after}` : after;
  content = content.replace(/\s+$/, '');
  if (content) content += '\n';
  return { content, changed: true };
}

function hasNonTrailHooks(cfg) {
  const events = cfg?.hooks?.events || {};
  for (const arr of Object.values(events)) {
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
      for (const h of hooks) {
        const cmd = String(h?.command || '');
        if (cmd && !cmd.includes('zcode-hook.mjs')) return true;
        if (!cmd && h) return true;
      }
    }
  }
  return false;
}

function ensureTrailHooks(cfg) {
  const next = JSON.parse(JSON.stringify(cfg || {}));
  next.hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {};
  next.hooks.enabled = true;
  next.hooks.events = next.hooks.events && typeof next.hooks.events === 'object' ? next.hooks.events : {};
  const ensure = (event, entry) => {
    const arr = Array.isArray(next.hooks.events[event]) ? next.hooks.events[event] : [];
    const found = arr.some((e) => JSON.stringify(e).includes('zcode-hook.mjs'));
    if (!found) arr.push(entry);
    next.hooks.events[event] = arr;
  };
  ensure('SessionStart', {
    matcher: 'startup|resume|clear|compact',
    hooks: [{ type: 'command', command: HOOK_CMD, timeout: 15 }],
  });
  ensure('UserPromptSubmit', {
    hooks: [{ type: 'command', command: HOOK_CMD, timeout: 10 }],
  });
  return next;
}

/**
 * 安装前记录 ZCode hooks 形状的最小基线（是否原有 hooks、enabled、events），
 * 用于卸载时只还原 Trail 改写的部分，不误删用户原本的空 hooks 结构。
 */
function captureZcodeHooksBaseline(rawText, cfg) {
  if (rawText === null) return { hadHooks: false, hadEnabled: false, hadEvents: false, eventKeys: [] };
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
  const hooks = cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks) ? cfg.hooks : null;
  if (!hooks) return { hadHooks: false, hadEnabled: false, hadEvents: false, eventKeys: [] };
  const events = hooks.events && typeof hooks.events === 'object' && !Array.isArray(hooks.events) ? hooks.events : null;
  return {
    hadHooks: true,
    hadEnabled: Object.prototype.hasOwnProperty.call(hooks, 'enabled'),
    enabled: hooks.enabled === undefined ? null : hooks.enabled,
    hadEvents: Object.prototype.hasOwnProperty.call(hooks, 'events'),
    eventKeys: events ? Object.keys(events) : [],
  };
}

function stripTrailHooks(cfg, { baseline = undefined } = {}) {
  if (!cfg?.hooks?.events) return { changed: false, cfg };
  const next = JSON.parse(JSON.stringify(cfg));
  let changed = false;
  const originalEventKeys =
    baseline && typeof baseline === 'object' && Array.isArray(baseline.eventKeys) ? baseline.eventKeys : [];
  for (const [event, arr] of Object.entries(next.hooks.events)) {
    if (!Array.isArray(arr)) continue;
    const kept = [];
    for (const entry of arr) {
      const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
      const isTrail = hooks.length > 0 && hooks.every((h) => String(h?.command || '').includes('zcode-hook.mjs'));
      const hasTrail = JSON.stringify(entry).includes('zcode-hook.mjs');
      if (hasTrail && isTrail) {
        changed = true;
        continue; // drop whole entry
      }
      if (hasTrail) {
        // 混合 entry：只删 trail hook，保留其他 hook
        entry.hooks = hooks.filter((h) => !String(h?.command || '').includes('zcode-hook.mjs'));
        changed = true;
        if (entry.hooks.length > 0) kept.push(entry);
        continue;
      }
      kept.push(entry);
    }
    if (kept.length === 0) {
      if (originalEventKeys.includes(event)) next.hooks.events[event] = [];
      else delete next.hooks.events[event];
    } else next.hooks.events[event] = kept;
  }
  if (changed && next.hooks && typeof next.hooks === 'object') {
    const eventsEmpty =
      !next.hooks.events || (typeof next.hooks.events === 'object' && Object.keys(next.hooks.events).length === 0);
    if (baseline && typeof baseline === 'object') {
      // 还原 enabled 键：Trail 曾把 enabled 设为 true，卸载时仅在仍是 true 时还原基线。
      if (baseline.hadEnabled) {
        if (next.hooks.enabled === true && baseline.enabled !== true) {
          next.hooks.enabled = baseline.enabled;
          changed = true;
        }
      } else if (Object.prototype.hasOwnProperty.call(next.hooks, 'enabled') && next.hooks.enabled === true) {
        delete next.hooks.enabled;
        changed = true;
      }
      // 还原 events 键：原本没有 events 且剥离后为空时删键；原本有则保留空对象。
      if (eventsEmpty && !baseline.hadEvents && Object.prototype.hasOwnProperty.call(next.hooks, 'events')) {
        delete next.hooks.events;
        changed = true;
      }
      const remainingKeys = Object.keys(next.hooks);
      const onlyTrailShape =
        remainingKeys.every((k) => k === 'enabled' || k === 'events') &&
        (!next.hooks.events ||
          (typeof next.hooks.events === 'object' && Object.keys(next.hooks.events).length === 0));
      if (!baseline.hadHooks && onlyTrailShape) {
        delete next.hooks;
        changed = true;
      }
    } else {
      // 旧清单无基线时保持旧行为：仅当 hooks 只剩空的 enabled/events 才删 hooks 键。
      const hookKeys = Object.keys(next.hooks);
      if (hookKeys.length === 0) delete next.hooks;
      else if (hookKeys.every((k) => k === 'enabled' || k === 'events') && eventsEmpty) delete next.hooks;
    }
  }
  return { changed, cfg: next };
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readText(file));
  } catch {
    return null;
  }
}

function pruneEmptyDirs(target, startDir) {
  const root = path.resolve(target);
  let cur = path.resolve(startDir);
  for (;;) {
    const relDir = path.relative(root, cur);
    if (!relDir || relDir.startsWith('..') || path.isAbsolute(relDir)) break;
    try {
      fs.rmdirSync(cur);
    } catch {
      break;
    }
    cur = path.dirname(cur);
  }
}

/**
 * 扩展/插件受管文件是否会在本次安装中冲突（与 collectManaged 的冲突判定同口径）：
 * 目标存在、内容与模板不同、不是可升级的自有旧版本、且未 --force。
 * 冲突时仍保留在受管清单里以报告冲突并退出 1，但跳过该宿主的设置/注册与 hookHosts 标记。
 */
function wouldHookAssetConflict(target, host, prevFiles, force) {
  if (!host || !ASSET_KINDS.has(host.hook.kind) || !host.hook.file || !host.hook.template) return false;
  const ext = host.hook.kind === 'plugin' ? 'index.js' : 'index.ts';
  const src = path.join(KIT, '.trail', 'hook-templates', host.hook.template, ext);
  const dest = path.join(target, ...host.hook.file.split('/'));
  if (!exists(dest)) return false;
  if (path.resolve(src).toLowerCase() === path.resolve(dest).toLowerCase()) return false;
  if (force) return false;
  if (sha256FileCanonical(dest) === sha256FileCanonical(src)) return false;
  const prevHash = prevFiles[host.hook.file];
  if (prevHash && matchesManagedHash(dest, prevHash)) return false;
  return true;
}

function doCheck(target) {
  const manifestFile = path.join(target, '.trail', '.install-manifest.json');
  if (!exists(manifestFile)) {
    console.error('✗ 目标项目没有安装记录（.trail/.install-manifest.json）；先运行 node install.mjs --target <项目>。');
    return 1;
  }
  const m = readJsonSafe(manifestFile);
  if (!m || !m.files) {
    console.error('✗ 安装记录损坏，无法解析。');
    return 1;
  }
  const installedHosts = Array.isArray(m.hosts) ? m.hosts : null;
  const kit = collectManaged(installedHosts || ['dsh', 'zcode']);
  const kitByRel = new Map(kit.map((f) => [f.rel, f]));
  const missing = [];
  const modified = [];
  const outdated = [];
  for (const [relPath, hash] of Object.entries(m.files)) {
    const abs = path.join(target, ...relPath.split('/'));
    if (!exists(abs)) {
      missing.push(relPath);
      continue;
    }
    if (!matchesManagedHash(abs, hash)) modified.push(relPath);
    const k = kitByRel.get(relPath);
    if (k && !matchesManagedHash(k.src, hash)) outdated.push(relPath);
  }
  const hostProblems = [];
  if (installedHosts) {
    const hookHosts = new Set(
      Array.isArray(m.hookHosts)
        ? m.hookHosts
        : installedHosts.filter((id) => {
            const h = getHost(id);
            return h && (['json', 'extension', 'plugin'].includes(h.hook.kind) || h.id === 'zcode');
          }),
    );
    for (const id of installedHosts) {
      const host = getHost(id);
      if (!host) {
        hostProblems.push(`未知宿主 ${id}`);
        continue;
      }
      for (const dir of host.skillDirs || []) {
        const missingSkills = SKILLS.filter((n) => !exists(path.join(target, ...`${dir}/${n}/SKILL.md`.split('/'))));
        if (missingSkills.length) hostProblems.push(`${host.name} 技能缺失：${missingSkills.join('、')}`);
      }
      if (host.instructionKind === 'claude-rule') {
        const rule = path.join(target, '.claude', 'rules', 'trail.md');
        if (!exists(rule) || !readText(rule).includes('@../../AGENTS.md')) {
          hostProblems.push('缺少受管规则 .claude/rules/trail.md（应引用 @../../AGENTS.md）');
        }
      }
      if (!hookHosts.has(host.id)) continue;
      if (host.id === 'zcode') {
        const zc = path.join(target, '.zcode', 'config.json');
        if (!exists(zc)) hostProblems.push('缺少 .zcode/config.json 中的 ZCode hooks');
        else {
          const cfg = readJsonSafe(zc);
          if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) hostProblems.push('.zcode/config.json 不是合法 JSON 对象');
          else {
            const missingEvents = ['SessionStart', 'UserPromptSubmit'].filter((ev) => {
              const arr = cfg?.hooks?.events?.[ev];
              return !(Array.isArray(arr) && arr.some((entry) => JSON.stringify(entry).includes('zcode-hook.mjs')));
            });
            if (cfg?.hooks?.enabled !== true || missingEvents.length) {
              hostProblems.push(`.zcode/config.json 缺 Trail hooks${missingEvents.length ? `：${missingEvents.join('、')}` : '（hooks.enabled 不是 true）'}`);
            }
          }
        }
      } else {
        const hs = inspectHostHook(target, host);
        if (hs.state !== 'ok') hostProblems.push(`${host.name} hook 状态 ${hs.state}：${hs.detail}`);
      }
    }
  }
  console.log(`Trail check · 目标 ${target}`);
  console.log(
    `  清单版本：${m.kitVersion || '?'} · 受管文件：${Object.keys(m.files).length} 个 · 宿主：${installedHosts ? installedHosts.join('、') : '旧清单按 dsh、zcode 兼容'}`,
  );
  if (missing.length) console.log(`  ✗ 缺失 ${missing.length} 个：${missing.slice(0, 8).join('、')}${missing.length > 8 ? '…' : ''}`);
  if (modified.length) console.log(`  ✗ 与清单不一致 ${modified.length} 个（被手改过）：${modified.slice(0, 8).join('、')}${modified.length > 8 ? '…' : ''}`);
  if (!missing.length && !modified.length) console.log('  ✓ 受管文件与安装清单一致');
  if (hostProblems.length) {
    console.log(`  ✗ 宿主/自动 hook 检查 ${hostProblems.length} 项：${hostProblems.slice(0, 6).join('；')}${hostProblems.length > 6 ? '…' : ''}`);
  } else if (installedHosts) {
    console.log('  ✓ 已安装宿主的技能/指令与已启用的自动 hook 注册齐全');
  }
  if (outdated.length && !missing.length && !modified.length) console.log(`  · 有 ${outdated.length} 个文件在 kit 中有更新，可重跑安装器升级`);
  return missing.length || modified.length || hostProblems.length ? 1 : 0;
}

function doUninstall(target, { dryRun, force }) {
  const manifestFile = path.join(target, '.trail', '.install-manifest.json');
  const m = exists(manifestFile) ? readJsonSafe(manifestFile) : null;
  const actions = [];
  const warnings = [];
  const created = new Set(Array.isArray(m?.createdConfigs) ? m.createdConfigs : []);
  if (m?.files) {
    for (const [relPath, hash] of Object.entries(m.files)) {
      const abs = path.join(target, ...relPath.split('/'));
      if (!exists(abs)) continue;
      const matches = matchesManagedHash(abs, hash);
      if (matches || force) {
        actions.push(`remove ${relPath}${matches ? '' : '（被改过，--force）'}`);
        if (!dryRun) {
          fs.unlinkSync(abs);
          pruneEmptyDirs(target, path.dirname(abs));
        }
      } else {
        actions.push(`keep   ${relPath}（被改过；--force 才删）`);
      }
    }
  }
  // AGENTS block
  const agentsFile = path.join(target, 'AGENTS.md');
  if (exists(agentsFile)) {
    const current = readText(agentsFile);
    const r = removeAgentsBlock(current);
    if (r.changed) {
      actions.push('remove AGENTS.md 的 Trail 受管块');
      if (!dryRun) {
        backupFile(target, agentsFile, 'uninstall');
        if (r.content.trim()) writeTextAtomic(agentsFile, r.content);
        else {
          fs.unlinkSync(agentsFile);
          pruneEmptyDirs(target, path.dirname(agentsFile));
        }
      }
    }
  }
  // zcode hooks
  const zc = path.join(target, '.zcode', 'config.json');
  const legacyManifest = !(m && Array.isArray(m.hosts));
  if (exists(zc)) {
    const cfg = readJsonSafe(zc);
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
      const zcodeBaseline =
        m?.zcodeHooksBaseline && typeof m.zcodeHooksBaseline === 'object' && !Array.isArray(m.zcodeHooksBaseline)
          ? m.zcodeHooksBaseline
          : undefined;
      const { changed, cfg: next } = stripTrailHooks(cfg, { baseline: zcodeBaseline });
      if (changed) {
        const empty = Object.keys(next).length === 0;
        if (empty && (created.has('.zcode/config.json') || legacyManifest)) {
          actions.push('remove .zcode/config.json（仅含 Trail hooks，文件由 Trail 创建）');
          if (!dryRun) {
            backupFile(target, zc, 'uninstall');
            fs.unlinkSync(zc);
            pruneEmptyDirs(target, path.dirname(zc));
          }
        } else {
          actions.push('remove .zcode/config.json 里的 Trail hooks');
          if (!dryRun) {
            backupFile(target, zc, 'uninstall');
            writeTextAtomic(zc, `${JSON.stringify(next, null, 2)}\n`);
          }
        }
      }
    } else if (cfg !== null) {
      warnings.push('.zcode/config.json 顶层不是对象，未改动');
    }
  }
  const installedHosts = Array.isArray(m?.hosts) ? m.hosts.map((id) => getHost(id)).filter(Boolean) : [];
  const stripConfigFile = (relPath, label, transform) => {
    const file = path.join(target, ...relPath.split('/'));
    if (!exists(file)) return;
    const cfg = readJsonSafe(file);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      warnings.push(`${relPath} 不是合法 JSON 对象，未改动`);
      return;
    }
    const res = transform(cfg);
    if (!res.ok) {
      warnings.push(`${relPath} 结构不符（${res.error}），未改动`);
      return;
    }
    if (!res.changed) return;
    const empty = res.empty;
    if (empty && created.has(relPath)) {
      actions.push(`remove ${relPath}（仅含 Trail 条目，文件由 Trail 创建）`);
      if (!dryRun) {
        backupFile(target, file, 'uninstall');
        fs.unlinkSync(file);
        pruneEmptyDirs(target, path.dirname(file));
      }
    } else {
      actions.push(`remove ${relPath} 里的 Trail ${label}`);
      if (!dryRun) {
        backupFile(target, file, 'uninstall');
        writeTextAtomic(file, `${JSON.stringify(res.cfg, null, 2)}\n`);
      }
    }
  };
  for (const host of installedHosts) {
    if (host.id === 'zcode' || host.hook.kind === 'none') continue;
    if (host.hook.kind === 'json') {
      const addedEvents = Array.isArray(m?.hookAddedEvents?.[host.hook.config]) ? m.hookAddedEvents[host.hook.config] : null;
      const addedVersion = m?.hookAddedVersion?.[host.hook.config] === true;
      const baselineMap = m?.hookHadHooksKey;
      const hasBaseline =
        baselineMap &&
        typeof baselineMap === 'object' &&
        !Array.isArray(baselineMap) &&
        Object.prototype.hasOwnProperty.call(baselineMap, host.hook.config);
      const hadHooksKey = hasBaseline ? baselineMap[host.hook.config] === true : null;
      stripConfigFile(host.hook.config, `${host.name} hooks`, (cfg) =>
        stripJsonHostConfig(cfg, host, { addedEvents, addedVersion, hadHooksKey }),
      );
    } else if (host.hook.kind === 'extension' && host.hook.settings) {
      stripConfigFile(host.hook.settings, `${host.name} 扩展注册`, (cfg) =>
        stripPiSettings(cfg, { keepEmptyExtensions: m?.piExtensionsExisted === true }),
      );
    } else if (host.hook.kind === 'plugin' && host.hook.package && m?.opencodeTypeAdded === true) {
      const typeBaseline = typeof m.opencodeTypeBaseline === 'string' ? m.opencodeTypeBaseline : 'absent';
      stripConfigFile(host.hook.package, `${host.name} package type`, (cfg) =>
        stripOpenCodePackage(cfg, { addedType: true, typeBaseline }),
      );
    }
  }
  if (exists(manifestFile) && !dryRun) fs.unlinkSync(manifestFile);
  console.log(`Trail uninstall · ${target}${dryRun ? '（dry-run）' : ''}`);
  if (actions.length === 0) console.log('  没有可卸载的受管内容。');
  for (const a of actions) console.log(`  - ${a}`);
  for (const w of warnings) console.log(`  ! ${w}`);
  console.log('  保留：.trail/ 下的 tasks / archive / journal / voice.md / voice-examples.md / INDEX.md / config.json / NOW.md 等用户数据；不会删除记录。');
  return 0;
}

/**
 * 决定 init 的宿主：交互 TTY 且未显式指定宿主时弹出选择框；非 TTY 或显式参数直接返回原列表。
 * 取消返回 { cancelled: true }，调用方不得继续写文件（由 runInit 返回非零退出码）。
 * 导出供测试直接驱动一个可注入的流；参数不全时也允许直接调用。
 */
export async function resolveInitHostSelection({
  target,
  flags = {},
  explicitHosts = [],
  interactive = false,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const explicit = normalizeHostList(explicitHosts);
  if (!shouldPromptHostSelection({ isTTY: Boolean(interactive), hasExplicitHosts: explicit.length > 0, flags })) {
    return { prompted: false, cancelled: false, selected: explicit };
  }
  // 已安装宿主从安装清单读取：缺失/损坏按首次安装（无预选）处理；旧清单没有 hosts 字段按 dsh + zcode 兼容。
  let installed = null;
  if (target) {
    const manifestFile = path.join(target, '.trail', '.install-manifest.json');
    const m = exists(manifestFile) ? readJsonSafe(manifestFile) : null;
    if (m && typeof m === 'object' && !Array.isArray(m)) {
      installed = Array.isArray(m.hosts) ? normalizeHostList(m.hosts) : ['dsh', 'zcode'];
    }
  }
  const hosts = HOSTS.map((h) => ({ id: h.id, name: h.name }));
  const result = await runHostPicker({ hosts, installed, input, output });
  if (result.status !== 'submitted') {
    return { prompted: true, cancelled: true, selected: [] };
  }
  const selected = normalizeHostList(result.selected);
  return { prompted: true, cancelled: false, selected };
}

/** 从已解析的布尔标志收集规范宿主开关（--dsh、--codex…），按注册表顺序返回 id 数组。 */
function selectedHostFlags(flags = {}) {
  return HOSTS.filter((h) => flags[h.id] === true).map((h) => h.id);
}

/**
 * 规范宿主开关对应的 ZCode hooks 隐式规则（恢复既有行为，不改合并/跳过逻辑本身）：
 * - 给了 --zcode：未显式 --no-zcode-hooks / --no-hooks 时自动合并（等价于带 --with-zcode-hooks）；
 * - 只给 --dsh、没给 --zcode：自动跳过 ZCode hooks（等价于带 --no-zcode-hooks），无论 hostList 里是否已有 zcode。
 * 只按显式开关判断；选择框勾选或清单里已有的宿主不触发这两条规则（保持旧 --host / 选择框的语义）。
 */
function zcodeHookFlagsFor(flags = {}) {
  const explicitZcode = flags.zcode === true;
  const explicitDsh = flags.dsh === true;
  const forceZcodeMerge = explicitZcode && !flags['no-zcode-hooks'] && !flags['no-hooks'];
  const forceSkipZcode = explicitDsh && !explicitZcode;
  return {
    'no-zcode-hooks': Boolean(flags['no-zcode-hooks'] || forceSkipZcode),
    'with-zcode-hooks': Boolean(flags['with-zcode-hooks'] || forceZcodeMerge),
  };
}

/** 没有给出宿主开关时的统一报错：退出码 2，提示至少选择一个并给示例，不写任何文件。 */
function failNoHostsSelected() {
  fail(
    '至少选择一个宿主：用规范宿主开关指定，例如 trail init --dsh 或 trail init --codex（可组合：trail init --dsh --codex）。\n' +
      `  可用开关：${listHostIds().map((id) => `--${id}`).join(' ')}。\n` +
      '  交互终端（stdin 与 stdout 都是 TTY）且不加 --dry-run 时可以直接运行 trail init，用空格勾选宿主。\n' +
      '  未写入任何文件。',
    2,
  );
}

function failCheckUninstallConflict() {
  fail(
    '--check 与 --uninstall 不能同时用：--check 只读检查，不卸载。卸载请运行 trail uninstall（或去掉 --init 用 install.mjs --uninstall）；未卸载、未写入任何文件。',
    2,
  );
}

async function runInit(flags, positionals) {
  // trail init / --init 不接受任何位置参数：宿主只能用规范开关，目标只能用 --target；
  // 在目标校验前拒绝，避免把 dsh 等宿主名当目标目录后报「目标不存在」exit 1。
  if (positionals.length > 0) {
    fail(
      `多余参数：${positionals.join(' ')}（宿主只能用 --<宿主> 开关选择，例如 --dsh；位置参数不再支持，目标请用 --target <目录>）。\n` +
        `  可用开关：${listHostIds().map((id) => `--${id}`).join(' / ')}。\n` +
        '  未写入任何文件。',
      2,
    );
  }
  // --uninstall / --update 不属于 --init：明确报参数错误并退出 2，不能落到下面的安装路径，更不能被当成只读检查的附属动作。
  if (flags.check && flags.uninstall) {
    failCheckUninstallConflict();
  }
  if (flags.uninstall) {
    fail(
      '--uninstall 不能与 --init 同时用：卸载请运行 trail uninstall（或去掉 --init 用 install.mjs --uninstall）；未卸载、未写入任何文件。',
      2,
    );
  }
  if (flags.update) {
    fail('--update 不能与 --init 同时用：刷新受管文件请运行 trail update（或去掉 --init 用 install.mjs --update）；未更新、未写入任何文件。', 2);
  }
  if (flags['no-hooks'] && flags['with-zcode-hooks']) fail('--no-hooks 与 --with-zcode-hooks 不能同时用。');
  if (flags['import-trellis'] && flags['no-import-trellis']) fail('--import-trellis 与 --no-import-trellis 不能同时用。');
  if (flags['keep-trellis'] && (flags['import-trellis'] || flags['no-import-trellis'])) fail('--keep-trellis 不能与 --import-trellis / --no-import-trellis 同时用。');
  let hostList = selectedHostFlags(flags);
  const dry = Boolean(flags['dry-run']);
  // 没有宿主开关且不会进入选择框（非 TTY、或 --dry-run）：先于目标校验、Trellis 迁移和任何写入直接报错。
  const interactiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  // init --check 是只读检查：不要求宿主开关，也不进入选择框，直接走安装器的 --check。
  // --uninstall / --update 已在上面拒绝，--check 分支不再有可执行的非只读动作。
  if (flags.check) {
    const targetInfo = resolveTarget(flags.target || process.cwd(), { allowSubdir: true });
    return doCheck(targetInfo.target);
  }
  const willPrompt =
    interactiveTty && shouldPromptHostSelection({ isTTY: true, hasExplicitHosts: hostList.length > 0, flags }) && !dry;
  if (hostList.length === 0 && !willPrompt) failNoHostsSelected();
  // init 允许 --target 指向子目录：向上解析到工作树根安装；登记用 mainRoot（主工作树根）。
  const targetInfo = resolveTarget(flags.target || process.cwd(), { allowSubdir: true });
  const target = targetInfo.target;
  const keep = Boolean(flags['keep-trellis']);
  const detection = detectTrellis(target);
  // 交互终端且未显式指定宿主时显示选择框；已安装宿主会预选并锁定（追加不删除）。
  // 非 TTY（CI、管道、Agent 调用）或 --dry-run 没有宿主开关时直接报错，不进入选择框、不写文件。
  // --keep-trellis 只控制是否与旧 Trellis 共存，与是否选择宿主无关；只有宿主开关能跳过选择框。
  if (willPrompt) {
    const picked = await resolveInitHostSelection({
      target,
      flags: { ...flags, help: false, version: false },
      explicitHosts: hostList,
      interactive: true,
    });
    if (picked.cancelled) return 130;
    hostList = picked.selected;
    if (picked.prompted && hostList.length === 0) {
      console.error('✗ 没有选择任何宿主；未写入任何文件。请重新运行并至少选择一个宿主。');
      return 1;
    }
  }
  const installFlags = {
    ...flags,
    host: hostList,
    ...zcodeHookFlagsFor(flags),
  };
  if (!detection.found || keep) {
    if (detection.found) {
      console.log('保留 Trellis 共存（--keep-trellis）：不移动、不停用 Trellis；两种工作流可能同时被触发。');
      for (const line of formatDetection(detection)) console.log(`  ${line}`);
    } else if (flags['import-trellis']) {
      console.log('未检测到 Trellis；继续安装 Trail，不导入。');
    }
    const status = doInstall(target, installFlags);
    // 只在安装成功（退出码 0）后登记；dry-run 时 doInstall 返回 0 但未写文件，不登记。
    if (dry) {
      // 索引路径来自 os.homedir()：拿不到时只警告，dry-run 仍按安装结果退出。
      let dryIndex = null;
      let dryIndexError = null;
      try {
        dryIndex = defaultIndexPath();
      } catch (err) {
        dryIndexError = err && err.message ? err.message : String(err);
      }
      if (dryIndex) {
        console.log(`  [dry-run] 面板索引：安装成功后将登记 ${targetInfo.mainRoot} → ${dryIndex}（未写入）`);
      } else {
        console.log(`  [dry-run] 面板索引：安装成功后本应登记 ${targetInfo.mainRoot}，但无法确定索引路径（原因：${dryIndexError}）；正式安装会跳过登记并警告，不改安装退出码。`);
      }
    } else if (status === 0) {
      registerInitRepo(targetInfo);
    }
    return status;
  }

  for (const line of formatDetection(detection)) console.log(line);
  console.log('');
  console.log('检测到 Trellis：后续会把相关资产移入备份并停用（不删除；可用 trail restore-trellis 恢复）。');
  const importFlag = flags['import-trellis'] ? true : flags['no-import-trellis'] ? false : null;
  if (dry) {
    console.log(`[dry-run] 备份目录：${flags['bak-dir'] ? path.resolve(target, flags['bak-dir']) : path.join(target, 'bak', 'trellis-<时间戳>')}`);
    console.log(`[dry-run] 导入：${importFlag === null ? '未指定（交互模式会询问）' : importFlag ? '是（md/txt + task.json + check/implement.jsonl → Markdown 转换）' : '否（只备份）'}`);
    console.log('[dry-run] 未写任何文件；也未询问。');
    return 0;
  }
  let importChoice = importFlag;
  if (importChoice === null) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      let ans = '';
      try {
        ans = await rl.question('是否导入 Trellis 的 spec/workspace/tasks 文档与任务元数据到 Trail？[Y/n] ');
      } finally {
        await rl.close();
      }
      importChoice = parseImportAnswer(ans);
    } else {
      console.log('');
      console.log('检测到 Trellis，但当前是非交互环境，无法询问是否导入；未修改任何文件。');
      console.log('请重新运行并明确选择：');
      console.log('  trail init --dsh --import-trellis      # 导入文档/元数据并迁移备份');
      console.log('  trail init --dsh --no-import-trellis   # 只迁移备份，不导入');
      console.log('  trail init --dsh --keep-trellis        # 与 Trellis 共存，不迁移');
      return 2;
    }
  }

  let mig;
  try {
    mig = migrateTrellis(target, detection, { bakDir: flags['bak-dir'] });
  } catch (err) {
    console.error(`✗ Trellis 迁移失败：${err && err.message ? err.message : err}`);
    console.error(`  备份目录：${err && err.backupDir ? rel(target, err.backupDir) : '（未创建/见上）'}；已移动的项记录在 MANIFEST.json，可尝试 trail restore-trellis 恢复。未继续安装。`);
    return 1;
  }

  const installStatus = doInstall(target, installFlags);
  let imported = null;
  let importNote = null;
  if (importChoice) {
    if (!exists(path.join(mig.backupDir, '.trellis'))) {
      importNote = '备份里没有 .trellis 文档，跳过导入（仅检测到 Trellis 指令块/技能等）';
      console.log(`  导入：${importNote}`);
    } else {
      try {
        imported = importTrellisDocs(mig.backupDir, target);
      } catch (err) {
        console.error(`✗ Trellis 文档导入失败：${err && err.message ? err.message : err}`);
        console.error(`  Trail 已安装；Trellis 备份保留在 ${rel(target, mig.backupDir)}，可用 trail restore-trellis 恢复。`);
        return 1;
      }
    }
  }
  console.log('');
  console.log('Trellis 迁移摘要：');
  console.log(`  备份：${rel(target, mig.backupDir)}/（已移出原路径并停用；恢复用 trail restore-trellis）`);
  console.log(`  移动资产：${mig.manifest.moved.length} 项 · 移除指令块：${mig.manifest.agentsBlocks.length} 个 · 移除 hooks：${mig.manifest.hooksRemoved.length} 个`);
  if (imported) {
    console.log(`  导入：md/txt ${imported.docs} 个、task.json ${imported.taskJson} 个、jsonl ${imported.jsonl} 个 → ${imported.destRel}/`);
    console.log(`  转换：TASKS.md（${imported.tasksIndexed} 个任务）、CONTEXT.md（${imported.contexts} 个）；已加入 knowledgePaths 与 .trail/INDEX.md`);
    console.log('  识别方式：trail recall 搜转换后的 md；_raw/ 里的 JSON/JSONL 供 read 查阅，不是 Trail 任务。');
  } else if (importNote) {
    console.log(`  导入：${importNote}`);
  } else {
    console.log('  导入：否（仅备份/停用；若之后想导入，可先 trail restore-trellis 再重新 init --import-trellis）');
  }
  // 只有安装成功（退出码 0）才登记；冲突退出 1 或迁移/导入失败提前 return 1 时都不写索引。
  if (installStatus === 0) registerInitRepo(targetInfo);
  return installStatus;
}

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 比较两个纯 x.y.z 版本；任一方无法解析返回 null。a>b 返回 1，相等 0，a<b 返回 -1。 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/**
 * 冲突决策循环（可注入 IO，便于单测）。rel 顺序即冲突列表顺序。
 * 返回 Map<rel, 'overwrite' | 'skip' | 'create-new'>。
 * ask(prompt) 返回字符串；返回 null/undefined 视为 EOF（按跳过处理，剩余全部跳过）。
 * 选「应用到剩余全部」(a) 后再问一次 y/s/n，并把该选择应用到当前及剩余全部。
 */
export async function resolveConflictsInteractive(conflictRels, { ask, log } = {}) {
  const rels = [...conflictRels];
  const decisions = new Map();
  let cli = null;
  const write = typeof log === 'function' ? log : (line) => console.log(line);
  if (typeof ask !== 'function') {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let closed = false;
    let resolveClosed;
    const closedPromise = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    rl.once('close', () => {
      closed = true;
      resolveClosed({ closed: true });
    });
    cli = rl;
    ask = async (prompt) => {
      if (closed) return null;
      const question = rl.question(prompt).then(
        (value) => ({ value }),
        () => ({ closed: true }),
      );
      const res = await Promise.race([question, closedPromise]);
      return res.closed ? null : res.value;
    };
  }
  const markRestSkipped = (fromIndex) => {
    for (let i = fromIndex; i < rels.length; i += 1) decisions.set(rels[i], 'skip');
  };
  try {
    for (let i = 0; i < rels.length; i += 1) {
      const rel = rels[i];
      write(`冲突文件：${rel}`);
      let choice = null;
      for (;;) {
        let ans;
        try {
          ans = await ask('  [y]覆盖 / [s]跳过 / [n]写 .new / [a]应用到剩余全部 > ');
        } catch {
          ans = null;
        }
        if (ans === null || ans === undefined) {
          write('  输入结束（EOF）：剩余冲突按跳过处理。');
          markRestSkipped(i);
          return decisions;
        }
        const key = String(ans).trim().toLowerCase();
        if (key === 'y' || key === 'yes') {
          choice = 'overwrite';
          break;
        }
        if (key === 's' || key === 'skip') {
          choice = 'skip';
          break;
        }
        if (key === 'n' || key === 'new') {
          choice = 'create-new';
          break;
        }
        if (key === 'a' || key === 'all') {
          let applyKey = null;
          for (;;) {
            let applyAns;
            try {
              applyAns = await ask('  应用到剩余全部：选 [y]覆盖 / [s]跳过 / [n]写 .new > ');
            } catch {
              applyAns = null;
            }
            if (applyAns === null || applyAns === undefined) {
              write('  输入结束（EOF）：剩余冲突按跳过处理。');
              markRestSkipped(i);
              return decisions;
            }
            const k2 = String(applyAns).trim().toLowerCase();
            if (k2 === 'y' || k2 === 'yes') {
              applyKey = 'overwrite';
              break;
            }
            if (k2 === 's' || k2 === 'skip') {
              applyKey = 'skip';
              break;
            }
            if (k2 === 'n' || k2 === 'new') {
              applyKey = 'create-new';
              break;
            }
            write('  无法识别，请输入 y、s 或 n。');
          }
          for (let j = i; j < rels.length; j += 1) decisions.set(rels[j], applyKey);
          const label = applyKey === 'overwrite' ? '覆盖' : applyKey === 'skip' ? '跳过' : '写 .new';
          write(`  已将「${label}」应用到剩余 ${rels.length - i} 个冲突。`);
          return decisions;
        }
        write('  无法识别，请输入 y、s、n 或 a。');
      }
      decisions.set(rel, choice);
    }
  } finally {
    if (cli) {
      try {
        cli.close();
      } catch {
        /* ignore */
      }
    }
  }
  return decisions;
}

function copyManagedAtomic(src, dest) {
  ensureDir(path.dirname(dest));
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * trail update 的实现（由全局 trail update 经 `install.mjs --update --target <root>` 调用）。
 * 只处理 collectManaged 的受管文件：缺失补装、未改过自动升级、改过的按冲突策略；不动用户文件、
 * 任务记录、宿主集合与 hook 注册。覆盖/自动升级前备份到 .trail/.backups/；失败不推进清单。
 */
export async function doUpdate(target, flags, io = {}) {
  const log = typeof io.log === 'function' ? io.log : (line) => console.log(line);
  const logError = typeof io.error === 'function' ? io.error : (line) => console.error(line);
  const interactiveTty =
    io.isTTY === undefined
      ? typeof io.ask === 'function'
        ? true
        : Boolean(process.stdin.isTTY && process.stdout.isTTY)
      : Boolean(io.isTTY);
  const dry = Boolean(flags['dry-run']);
  const force = Boolean(flags.force);
  const skipAll = Boolean(flags['skip-all']);
  const createNew = Boolean(flags['create-new']);
  const allowDowngrade = Boolean(flags['allow-downgrade']);
  const chosen = ['force', 'skip-all', 'create-new'].filter((key) => flags[key]);
  if (chosen.length > 1) fail(`--force、--skip-all、--create-new 不能同时用（收到 ${chosen.join('、')}）；请只选一个冲突策略。`, 2);
  const manifestFile = path.join(target, '.trail', '.install-manifest.json');
  if (!exists(manifestFile)) {
    fail(`目标项目没有安装记录（.trail/.install-manifest.json）；无法更新。先运行 trail init 安装，或修复安装清单后重试（未写任何文件）。`);
  }
  const m = readJsonSafe(manifestFile);
  if (!m || typeof m !== 'object' || Array.isArray(m) || !m.files || typeof m.files !== 'object' || Array.isArray(m.files)) {
    fail(`安装记录损坏，无法解析或 files 字段损坏；无法更新（未写任何文件）。先修复 .trail/.install-manifest.json 或重新 trail init。`);
  }
  const cliVersion = kitVersion();
  const legacyHosts = !Array.isArray(m.hosts);
  let installedHosts;
  try {
    installedHosts = legacyHosts ? ['dsh', 'zcode'] : normalizeHostList(m.hosts);
  } catch (err) {
    fail(`安装清单的 hosts 字段无法使用（${err && err.message ? err.message : err}）；无法更新（未写任何文件）。请修复安装清单后重试。`);
  }
  let managed;
  let skippedHookHosts = [];
  try {
    // 自动 hook 资产（扩展/插件）只升级安装时确实生成的受管文件：
    // 清单没有该 hookFiles 记录（--no-hooks、安装时被跳过或与用户文件冲突）时，不补装也不改动。
    for (const id of installedHosts) {
      const host = getHost(id);
      if (!host || !ASSET_KINDS.has(host.hook.kind) || !host.hook.file) continue;
      const recordedInHookFiles = Array.isArray(m.hookFiles) && m.hookFiles.includes(host.hook.file);
      const legacyRecorded =
        !Array.isArray(m.hookFiles) && typeof m.files[host.hook.file] === 'string' && m.files[host.hook.file] !== '';
      if (!recordedInHookFiles && !legacyRecorded) skippedHookHosts.push(id);
    }
    managed = collectManaged(installedHosts, { skipHookFiles: skippedHookHosts });
  } catch (err) {
    fail(`无法生成受管文件清单（${err && err.message ? err.message : err}）；无法更新（未写任何文件）。`);
  }
  const skippedHookRels = new Set(
    skippedHookHosts.map((id) => getHost(id)?.hook?.file).filter((relPath) => typeof relPath === 'string'),
  );
  const managedRels = new Set(managed.map((f) => f.rel));
  const stale = Object.keys(m.files).filter((relPath) => !managedRels.has(relPath) && !skippedHookRels.has(relPath)).sort();

  // 版本检查：只识别 x.y.z；缺失/无法解析按未知处理，不阻止更新也不误判降级。
  const rawKitVersion = m.kitVersion;
  const projectParsed = parseSemver(rawKitVersion);
  const cliParsed = parseSemver(cliVersion);
  let versionNote = '';
  let downgradeRefused = false;
  let downgradePreview = false;
  if (rawKitVersion === undefined || rawKitVersion === null || rawKitVersion === '') {
    versionNote = `  版本：项目清单缺少 kitVersion（未知）→ 调用方 ${cliVersion}；按调用方模板继续并记录版本。`;
  } else if (!projectParsed || !cliParsed) {
    versionNote = `  版本：项目 ${rawKitVersion} 无法解析（只识别 x.y.z）→ 调用方 ${cliVersion}；无法判断新旧，按调用方模板继续，不按降级处理。`;
  } else {
    const cmp = compareSemver(cliVersion, rawKitVersion);
    if (cmp < 0) {
      if (allowDowngrade) {
        versionNote = `  版本：项目 ${rawKitVersion} 比调用方 CLI ${cliVersion} 更新；已显式 --allow-downgrade，按调用方模板刷新并记录 ${cliVersion}。`;
      } else if (dry) {
        downgradePreview = true;
        versionNote = `  版本：项目 ${rawKitVersion} 比调用方 CLI ${cliVersion} 更新；正式运行会拒绝降级（先运行 trail upgrade，或确认要降级时加 --allow-downgrade）。`;
      } else {
        downgradeRefused = true;
      }
    } else if (cmp === 0) {
      versionNote = `  版本：${cliVersion}（与清单相同）`;
    } else {
      versionNote = `  版本：项目 ${rawKitVersion} → 调用方 ${cliVersion}`;
    }
  }
  if (downgradeRefused) {
    logError(`✗ 项目由更新的 Trail 安装（清单 kitVersion ${rawKitVersion}，调用方 CLI ${cliVersion}）；拒绝降级，未写任何文件。`);
    logError('  下一步：先运行 trail upgrade 升级全局 CLI；或确认要用当前 CLI 模板降级时加 --allow-downgrade。');
    return 1;
  }

  // 分桶：self / same / missing / upgrade / conflict。
  const self = [];
  const same = [];
  const missing = [];
  const upgrade = [];
  const conflict = [];
  const hashRepair = [];
  const srcHashByRel = new Map();
  for (const f of managed) {
    const dest = path.join(target, ...f.rel.split('/'));
    const srcHash = sha256FileCanonical(f.src);
    srcHashByRel.set(f.rel, srcHash);
    if (path.resolve(f.src).toLowerCase() === path.resolve(dest).toLowerCase()) {
      self.push(f);
      continue;
    }
    if (!exists(dest)) {
      missing.push(f);
      continue;
    }
    if (sha256FileCanonical(dest) === srcHash) {
      same.push(f);
      // 上次写入后清单未成功落盘、或用户已手写对齐模板：磁盘内容等于模板，
      // 仅清单哈希还是旧值。重试时自动修复哈希，避免 --check 永久报「与清单不一致」。
      if (m.files[f.rel] !== srcHash) hashRepair.push(f);
      continue;
    }
    const prevHash = m.files[f.rel];
    if (typeof prevHash === 'string' && prevHash && matchesManagedHash(dest, prevHash)) {
      upgrade.push(f);
    } else {
      conflict.push(f);
    }
  }

  const strategyLabel = force
    ? '--force 覆盖全部冲突（覆盖前备份）'
    : skipAll
      ? '--skip-all 跳过全部冲突'
      : createNew
        ? '--create-new 为冲突写 .new 副本'
        : dry
          ? '未指定（dry-run 只预览；正式运行可用 --force / --skip-all / --create-new，或在交互终端逐个询问）'
          : interactiveTty
            ? '交互模式逐个询问（y 覆盖 / s 跳过 / n 写 .new / a 应用到剩余全部）'
            : '非交互且未指定冲突标志：跳过全部冲突';

  log(`Trail update · 调用方 CLI ${cliVersion} → ${target}${dry ? '（dry-run，不写文件）' : ''}`);
  log(`  宿主：${legacyHosts ? '旧清单没有 hosts 字段，按 dsh、zcode 兼容处理（不改变宿主集合）' : installedHosts.join('、')}`);
  log(versionNote);
  log(
    `  受管文件：${managed.length} 个 · 补装 ${missing.length} · 升级 ${upgrade.length} · 相同 ${same.length}${self.length ? ` · 自身 ${self.length}` : ''} · 冲突 ${conflict.length}`,
  );
  for (const f of missing) log(`  [补装] ${f.rel}`);
  for (const f of upgrade) log(`  [升级] ${f.rel}`);
  for (const f of conflict) log(`  [冲突] ${f.rel}`);
  if (hashRepair.length) log(`  [修复清单哈希] ${hashRepair.length} 个文件内容已等于模板、清单哈希待更新`);
  if (stale.length) {
    log(`  · 不再受管的旧文件 ${stale.length} 个（本次不删除、不改动）：`);
    for (const relPath of stale) log(`    - ${relPath}`);
  }
  log(`  冲突策略：${strategyLabel}`);

  if (dry) {
    log('  未写任何文件；未推进版本。');
    log(
      downgradePreview
        ? '  下一步：先运行 trail upgrade 升级全局 CLI；或确认要降级时用 trail update --allow-downgrade。'
        : conflict.length
          ? '  下一步：确认后用 trail update --force 覆盖 / --skip-all 跳过 / --create-new 写 .new，或在交互终端直接运行 trail update 逐个选择。'
          : '  下一步：去掉 --dry-run 运行 trail update 执行上面的计划。',
    );
    return 0;
  }

  // 确定每个冲突的处理方式。
  const decisions = new Map();
  if (conflict.length) {
    const conflictRels = conflict.map((f) => f.rel);
    if (force) {
      for (const relPath of conflictRels) decisions.set(relPath, 'overwrite');
    } else if (skipAll) {
      for (const relPath of conflictRels) decisions.set(relPath, 'skip');
    } else if (createNew) {
      for (const relPath of conflictRels) decisions.set(relPath, 'create-new');
    } else if (interactiveTty) {
      log('');
      const resolved = await resolveConflictsInteractive(conflictRels, { ask: io.ask, log });
      for (const relPath of conflictRels) decisions.set(relPath, resolved.get(relPath) || 'skip');
    } else {
      log('');
      log(`! 当前是非交互环境（stdin 或 stdout 不是终端），${conflict.length} 个冲突文件已跳过、未修改；没有阻塞等待输入：`);
      for (const relPath of conflictRels) log(`    - ${relPath}`);
      log('  下一步：确认后用 --force 覆盖 / --skip-all 跳过 / --create-new 写 .new；交互终端可直接逐个选择。');
      for (const relPath of conflictRels) decisions.set(relPath, 'skip');
    }
  }

  // 落盘：先写文件，全部成功后再写清单；任何写入失败不推进清单。
  const files = { ...m.files };
  let writtenMissing = 0;
  let writtenUpgrade = 0;
  let writtenOverwrite = 0;
  const existingNew = [];
  let unresolved = 0;
  const writeOrFail = (src, dest, relPath, backup) => {
    if (backup && exists(dest)) {
      try {
        backupFile(target, dest, 'update');
      } catch (err) {
        fail(`备份 ${relPath} 失败：${err && err.message ? err.message : err}；本次已写入的受管文件保留、清单未更新；修复后重跑 trail update 会自动修复清单哈希。`);
      }
    }
    try {
      copyManagedAtomic(src, dest);
    } catch (err) {
      fail(`写入 ${relPath} 失败：${err && err.message ? err.message : err}；目标文件未改或保持原样、清单未更新；修复后重跑 trail update 会自动修复清单哈希。`);
    }
  };
  for (const f of missing) {
    const dest = path.join(target, ...f.rel.split('/'));
    writeOrFail(f.src, dest, f.rel, false);
    files[f.rel] = srcHashByRel.get(f.rel);
    writtenMissing += 1;
    log(`  ✓ 补装：${f.rel}`);
  }
  for (const f of upgrade) {
    const dest = path.join(target, ...f.rel.split('/'));
    writeOrFail(f.src, dest, f.rel, true);
    files[f.rel] = srcHashByRel.get(f.rel);
    writtenUpgrade += 1;
    log(`  ✓ 升级：${f.rel}（升级前已备份到 .trail/.backups/）`);
  }
  for (const f of conflict) {
    const decision = decisions.get(f.rel) || 'skip';
    const dest = path.join(target, ...f.rel.split('/'));
    if (decision === 'overwrite') {
      writeOrFail(f.src, dest, f.rel, true);
      files[f.rel] = srcHashByRel.get(f.rel);
      writtenOverwrite += 1;
      log(`  ✓ 覆盖：${f.rel}（覆盖前已备份到 .trail/.backups/）`);
    } else if (decision === 'create-new') {
      // 写 .new 仍是未解决冲突：原文件与清单哈希不变，退出码计为未解决。
      unresolved += 1;
      const newDest = `${dest}.new`;
      if (exists(newDest)) {
        log(`  ! ${f.rel}.new 已存在，保留上次的对比副本，未覆盖；原文件与清单哈希未改。`);
        existingNew.push(f.rel);
      } else {
        try {
          writeTextAtomic(newDest, readText(f.src));
        } catch (err) {
          fail(`写入 ${f.rel}.new 失败：${err && err.message ? err.message : err}；原文件保留、清单未更新；修复后重跑 trail update 会自动修复清单哈希。`);
        }
        log(`  · 已写对比副本：${f.rel}.new（内容等于调用方模板；原文件与清单哈希未改，合并后自行删除）`);
      }
    } else {
      // 跳过（含交互 EOF 默认的 skip、非交互默认跳过）是未解决冲突。
      unresolved += 1;
      log(`  · 跳过冲突：${f.rel}（原文件与清单哈希保留）`);
    }
  }

  const kitChanged = m.kitVersion !== cliVersion;
  const wroteAny = writtenMissing + writtenUpgrade + writtenOverwrite > 0;
  const repairedCount = hashRepair.length;
  for (const f of hashRepair) files[f.rel] = srcHashByRel.get(f.rel);
  if (wroteAny || kitChanged || repairedCount > 0) {
    const nextManifest = { ...m, kitVersion: cliVersion, files };
    try {
      writeTextAtomic(manifestFile, `${JSON.stringify(nextManifest, null, 2)}\n`);
    } catch (err) {
      fail(`写入安装清单失败：${err && err.message ? err.message : err}；受管文件已写但清单未更新，修复权限后重跑 trail update 会自动修复清单哈希。`);
    }
  }

  log('');
  if (wroteAny) {
    log(
      `✓ 已把受管文件刷新到调用方 CLI ${cliVersion}：补装 ${writtenMissing} · 升级 ${writtenUpgrade} · 覆盖 ${writtenOverwrite}${repairedCount ? ` · 修复清单哈希 ${repairedCount}` : ''}。`,
    );
  } else if (!unresolved && !repairedCount) {
    log(`✓ 已是最新（${cliVersion}）；未写任何文件。`);
  } else if (repairedCount && !unresolved && !kitChanged) {
    log(`✓ 已修复 ${repairedCount} 个文件的清单哈希（内容已等于调用方 CLI ${cliVersion} 模板）；受管文件未改动。`);
  } else if (!kitChanged) {
    log(`受管文件没有需要写入的变更（调用方 CLI ${cliVersion}）；未写任何文件。`);
  } else {
    log(`调用方 CLI ${cliVersion} 没有可自动写入的受管文件变更；安装清单版本已记为 ${cliVersion}。`);
  }
  if (unresolved > 0) {
    log(`! 仍有 ${unresolved} 个冲突未解决（按跳过 / 写 .new 处理）；原文件保留，下次运行会再次提示。`);
    log('  下一步：用 --force 覆盖 / --skip-all 跳过 / --create-new 写 .new（或交互终端逐个选择）；合并后再运行一次 trail update 应得到「已是最新」。');
    if (existingNew.length) log('  提示：已存在的 .new 副本未被覆盖，请先处理或删除后再运行。');
    return 1;
  }
  log('  用户文件、任务记录与 journal 均未改动；未自动提交 Git。');
  return 0;
}

async function main(argv = process.argv.slice(2)) {
  const hostFlagSpec = Object.fromEntries(listHostIds().map((id) => [id, { type: 'boolean' }]));
  let parsed;
  try {
    parsed = parseArgs(argv, {
    target: { type: 'string' },
    'dry-run': { type: 'boolean' },
    check: { type: 'boolean' },
    force: { type: 'boolean' },
    uninstall: { type: 'boolean' },
    'with-zcode-hooks': { type: 'boolean' },
    'no-zcode-hooks': { type: 'boolean' },
    'no-hooks': { type: 'boolean' },
    init: { type: 'boolean' },
    ...hostFlagSpec,
    'import-trellis': { type: 'boolean' },
    'no-import-trellis': { type: 'boolean' },
    'keep-trellis': { type: 'boolean' },
    'bak-dir': { type: 'string' },
    update: { type: 'boolean' },
    'allow-downgrade': { type: 'boolean' },
    'skip-all': { type: 'boolean' },
    'create-new': { type: 'boolean' },
    help: { type: 'boolean' },
    version: { type: 'boolean' },
  });
  } catch (err) {
    fail(
      `${err && err.message ? err.message : err}\n` +
        `  宿主只能用规范 --<宿主> 开关选择（例如 --dsh、--codex）；不支持 --host <id>、宿主别名或位置参数。\n` +
        `  可用开关：${listHostIds().map((id) => `--${id}`).join(' ')}。`,
      2,
    );
  }
  const { flags, positionals } = parsed;
  if (flags.version) {
    console.log(`trail installer ${kitVersion()}`);
    return 0;
  }
  if (flags.init) {
    if (flags.help) {
      console.log(usage());
      return 0;
    }
    return await runInit(flags, positionals);
  }
  if (flags.update) {
    if (flags.help) {
      console.log(usage());
      return 0;
    }
    if (positionals.length) fail(`trail update（install --update）不接受位置参数：${positionals.join(' ')}；用 trail update --help 看用法。`, 2);
    const strategies = ['force', 'skip-all', 'create-new'].filter((key) => flags[key]);
    if (strategies.length > 1) {
      fail(`--force、--skip-all、--create-new 不能同时用（收到 ${strategies.map((k) => `--${k}`).join('、')}）；请只选一个冲突策略。`, 2);
    }
    const updateTarget = prepareTarget(flags.target || process.cwd());
    return await doUpdate(updateTarget, flags);
  }
  const strayUpdateFlags = [
    ['allow-downgrade', '--allow-downgrade'],
    ['skip-all', '--skip-all'],
    ['create-new', '--create-new'],
  ].filter(([key]) => flags[key]);
  if (strayUpdateFlags.length) {
    fail(`${strayUpdateFlags.map(([, label]) => label).join('、')} 只配合 --update 使用；请运行 trail update --help 看用法。`, 2);
  }
  if (flags.help || (!flags.target && positionals.length === 0)) {
    console.log(usage());
    return flags.help ? 0 : 2;
  }
  if (flags.check && flags.uninstall) failCheckUninstallConflict();
  // 宿主只能用规范 --<id> 开关选择：--target 已给出时不再接受位置参数；
  // 非 init 模式的单独位置参数作为目标（底层安装器的兼容写法）；看起来像宿主 id/别名且当前不存在的一律按多余参数拒绝。
  if (positionals.length > 0) {
    const positionalTarget = !flags.target && positionals.length === 1 ? positionals[0] : null;
    const extra = positionals.filter((p) => {
      if (flags.target || p !== positionalTarget) return true;
      const raw = String(p);
      if (raw.includes('/') || raw.includes('\\') || raw === '.' || raw === '..') return false;
      if (getHost(raw)) return true;
      return /^[a-z][a-z0-9-]{0,31}$/i.test(raw) && !exists(path.resolve(raw));
    });
    if (extra.length > 0) {
      fail(
        `多余参数：${extra.join(' ')}（宿主只能用 --<宿主> 开关选择，例如 --dsh；位置参数不再支持）。\n` +
          `  可用开关：${listHostIds().map((id) => `--${id}`).join(' / ')}。\n` +
          '  未写入任何文件。',
        2,
      );
    }
  }
  const target = prepareTarget(flags.target || positionals[0]);
  if (flags.check) return doCheck(target);
  if (flags.uninstall) return doUninstall(target, { dryRun: Boolean(flags['dry-run']), force: Boolean(flags.force) });
  const hostList = selectedHostFlags(flags);
  return doInstall(target, {
    ...flags,
    host: hostList,
    ...zcodeHookFlagsFor(flags),
  });
}

function doInstall(target, flags) {
  const dry = Boolean(flags['dry-run']);
  const force = Boolean(flags.force);
  const noHooks = Boolean(flags['no-hooks']);
  if (flags['with-zcode-hooks'] && flags['no-zcode-hooks']) fail('--with-zcode-hooks 与 --no-zcode-hooks 不能同时用。');
  if (noHooks && flags['with-zcode-hooks']) fail('--no-hooks 与 --with-zcode-hooks 不能同时用。');
  const manifestFile = path.join(target, '.trail', '.install-manifest.json');
  const prev = exists(manifestFile) ? readJsonSafe(manifestFile) : null;
  const prevFiles = prev?.files || {};
  const explicitHosts = normalizeHostList(
    Array.isArray(flags.host) ? flags.host : flags.host !== undefined ? [flags.host] : [],
  );
  if (prev === null && explicitHosts.length === 0) failNoHostsSelected();
  const installHostIds =
    prev === null
      ? resolveInstalledHosts(null, explicitHosts)
      : resolveInstalledHosts(prev.hosts === undefined ? undefined : prev.hosts, explicitHosts);
  const createdConfigs = new Set(Array.isArray(prev?.createdConfigs) ? prev.createdConfigs : []);
  const prevHookHosts = Array.isArray(prev?.hookHosts) ? prev.hookHosts : [];
  const prevHookFiles = Array.isArray(prev?.hookFiles) ? prev.hookFiles : [];
  const hookAddedEvents =
    prev?.hookAddedEvents && typeof prev.hookAddedEvents === 'object' && !Array.isArray(prev.hookAddedEvents)
      ? { ...prev.hookAddedEvents }
      : {};
  const hookAddedVersion =
    prev?.hookAddedVersion && typeof prev.hookAddedVersion === 'object' && !Array.isArray(prev.hookAddedVersion)
      ? { ...prev.hookAddedVersion }
      : {};
  const hookHadHooksKey =
    prev?.hookHadHooksKey && typeof prev.hookHadHooksKey === 'object' && !Array.isArray(prev.hookHadHooksKey)
      ? { ...prev.hookHadHooksKey }
      : {};
  let piExtensionsExisted =
    prev && typeof prev.piExtensionsExisted === 'boolean' ? prev.piExtensionsExisted : null;
  let opencodeTypeAdded = prev?.opencodeTypeAdded === true;
  let opencodeTypeBaseline =
    prev?.opencodeTypeAdded === true
      ? typeof prev.opencodeTypeBaseline === 'string'
        ? prev.opencodeTypeBaseline
        : 'absent'
      : null;
  let zcodeHooksBaseline =
    prev?.zcodeHooksBaseline && typeof prev.zcodeHooksBaseline === 'object' && !Array.isArray(prev.zcodeHooksBaseline)
      ? { ...prev.zcodeHooksBaseline }
      : null;
  const hookPlans = [];
  const newlyHookHosts = [];
  const skipHookFiles = [];
  const conflictHookHosts = [];
  const hostOutput = [];

  // 预检各宿主 hook 配置文件：非法 JSON/结构不符就跳过该宿主 hook 并警告，不破坏原文件；基础安装继续。
  for (const id of installHostIds) {
    const host = getHost(id);
    if (!host) continue;
    const hook = host.hook;
    if (hook.kind === 'none') {
      hostOutput.push({ host, status: 'none', note: '' });
      continue;
    }
    if (hook.kind === 'zcode') continue;
    if (noHooks) {
      hookPlans.push({ host, kind: hook.kind, status: 'disabled', note: '--no-hooks：跳过 hook 安装/注册；已有 Trail 注册保留' });
      hostOutput.push({ host, status: 'disabled', note: '--no-hooks 跳过' });
      continue;
    }
    if (ASSET_KINDS.has(hook.kind) && wouldHookAssetConflict(target, host, prevFiles, force)) {
      conflictHookHosts.push(host.id);
      const note = `${hook.file} 与现有用户文件冲突，跳过 ${host.name} hook 注册/设置修改并保留用户文件（确认覆盖用 --force）`;
      hostOutput.push({ host, status: 'conflict', note });
      continue;
    }
    if (hook.kind === 'json') {
      const relPath = hook.config;
      const file = path.join(target, ...relPath.split('/'));
      const raw = exists(file) ? readText(file) : null;
      let cfg = {};
      if (raw !== null) {
        try {
          cfg = JSON.parse(raw);
        } catch {
          const note = `${relPath} 不是合法 JSON，跳过 ${host.name} hook（未改动文件）`;
          hookPlans.push({ host, kind: 'json', status: 'warn', note });
          hostOutput.push({ host, status: 'warn', note });
          continue;
        }
      }
      const res = ensureJsonHostConfig(cfg, host);
      if (!res.ok) {
        const note = `${relPath} 结构不符（${res.error}），跳过 ${host.name} hook（未改动文件）`;
        hookPlans.push({ host, kind: 'json', status: 'warn', note });
        hostOutput.push({ host, status: 'warn', note });
        continue;
      }
      const status = res.changed ? (raw === null ? 'created' : 'merged') : 'already';
      hookPlans.push({
        host,
        kind: 'json',
        status,
        file,
        relPath,
        raw,
        next: res.cfg,
        changed: res.changed,
        addedEvents: res.addedEvents || [],
        addedVersion: res.addedVersion === true,
        hadHooksKey: res.hadHooksKey === true,
      });
      newlyHookHosts.push(host.id);
      hostOutput.push({ host, status, note: '' });
      continue;
    }
    if (hook.kind === 'extension') {
      if (hook.settings) {
        const relPath = hook.settings;
        const file = path.join(target, ...relPath.split('/'));
        const raw = exists(file) ? readText(file) : null;
        let cfg = {};
        let invalid = false;
        if (raw !== null) {
          try {
            cfg = JSON.parse(raw);
          } catch {
            invalid = true;
          }
        }
        const res = invalid ? { ok: false, error: '不是合法 JSON' } : ensurePiSettings(cfg);
        if (!res.ok) {
          const note = invalid
            ? `${relPath} 不是合法 JSON，跳过 ${host.name} hook 与扩展注册（未改动文件）`
            : `${relPath} 结构不符（${res.error}），跳过 ${host.name} hook 与扩展注册（未改动文件）`;
          hookPlans.push({ host, kind: 'extension', status: 'warn', note });
          hostOutput.push({ host, status: 'warn', note });
          skipHookFiles.push(host.id);
          continue;
        }
        const status = res.changed ? (raw === null ? 'created' : 'merged') : 'already';
        hookPlans.push({
          host,
          kind: 'pi-settings',
          status,
          file,
          relPath,
          raw,
          next: res.cfg,
          changed: res.changed,
          extensionsExisted: res.extensionsExisted,
        });
        if (
          piExtensionsExisted === null ||
          (piExtensionsExisted === false && !prevHookHosts.includes('pi') && !prevHookFiles.includes(host.hook.file))
        ) {
          piExtensionsExisted = Boolean(res.extensionsExisted);
        }
        newlyHookHosts.push(host.id);
        hostOutput.push({ host, status, note: '' });
      } else {
        hookPlans.push({ host, kind: 'extension-file', status: 'created', note: '' });
        newlyHookHosts.push(host.id);
        hostOutput.push({ host, status: 'created', note: '扩展自动发现' });
      }
      continue;
    }
    if (hook.kind === 'plugin') {
      const relPath = hook.package || '.opencode/package.json';
      const file = path.join(target, ...relPath.split('/'));
      const raw = exists(file) ? readText(file) : null;
      let cfg = {};
      let invalid = false;
      if (raw !== null) {
        try {
          cfg = JSON.parse(raw);
        } catch {
          invalid = true;
        }
      }
      const res = invalid ? { ok: false, error: '不是合法 JSON' } : ensureOpenCodePackage(cfg);
      if (!res.ok) {
        const note = invalid
          ? `${relPath} 不是合法 JSON，跳过 ${host.name} V2 插件（未改动文件）`
          : `${relPath} 结构不符（${res.error}），跳过 ${host.name} V2 插件（未改动文件）`;
        hookPlans.push({ host, kind: 'plugin', status: 'warn', note });
        hostOutput.push({ host, status: 'warn', note });
        skipHookFiles.push(host.id);
        continue;
      }
      const status = res.changed ? (raw === null ? 'created' : 'merged') : 'already';
      hookPlans.push({
        host,
        kind: 'opencode-package',
        status,
        file,
        relPath,
        raw,
        next: res.cfg,
        changed: res.changed,
        addedType: res.addedType,
        typeBaseline: res.typeBaseline,
      });
      newlyHookHosts.push(host.id);
      hostOutput.push({ host, status, note: 'V2 插件' });
    }
  }

  const managed = collectManaged(installHostIds, { hooks: !noHooks, skipHookFiles });
  const actions = [];
  const files = {};
  let conflicts = 0;

  for (const f of managed) {
    const dest = path.join(target, ...f.rel.split('/'));
    const srcHash = sha256FileCanonical(f.src);
    files[f.rel] = srcHash;
    const same = path.resolve(f.src).toLowerCase() === path.resolve(dest).toLowerCase();
    if (same) {
      actions.push({ rel: f.rel, action: 'self' });
      continue;
    }
    const destExists = exists(dest);
    if (!destExists) {
      actions.push({ rel: f.rel, action: 'copy' });
      if (!dry) {
        ensureDir(path.dirname(dest));
        fs.copyFileSync(f.src, dest);
      }
      continue;
    }
    // 受管文本按 LF 规范比较：CRLF 工作树里的同一内容不算改动，重装不覆盖也不报冲突。
    if (sha256FileCanonical(dest) === srcHash) {
      actions.push({ rel: f.rel, action: 'same' });
      continue;
    }
    const prevHash = prevFiles[f.rel];
    if (force) {
      actions.push({ rel: f.rel, action: 'overwrite' });
      if (!dry) fs.copyFileSync(f.src, dest);
    } else if (prevHash && matchesManagedHash(dest, prevHash)) {
      actions.push({ rel: f.rel, action: 'upgrade' });
      if (!dry) fs.copyFileSync(f.src, dest);
    } else {
      conflicts += 1;
      actions.push({ rel: f.rel, action: 'conflict' });
    }
  }

  // hook/插件/扩展文件是受管文件；重装时 --no-hooks 不删除已有文件，但仍保留在 manifest 里供 --uninstall 清理。
  const generatedHookFiles = [];
  for (const id of installHostIds) {
    const h = getHost(id);
    if (
      h &&
      ASSET_KINDS.has(h.hook.kind) &&
      !noHooks &&
      !skipHookFiles.includes(id) &&
      !conflictHookHosts.includes(id) &&
      h.hook.file
    ) {
      generatedHookFiles.push(h.hook.file);
    }
  }
  const hookFiles = [
    ...new Set([...prevHookFiles.filter((p) => prevFiles[p] !== undefined), ...generatedHookFiles]),
  ];
  for (const relPath of hookFiles) {
    if (files[relPath] === undefined && prevFiles[relPath] !== undefined) files[relPath] = prevFiles[relPath];
  }

  // 用户文件：只在缺失时创建；存在则保留
  const userFiles = [];
  for (const [relPath, template] of [
    ['.trail/voice.md', '.trail/templates/voice.md'],
    ['.trail/voice-examples.md', '.trail/templates/voice-examples.md'],
    ['.trail/INDEX.md', '.trail/templates/INDEX.md'],
  ]) {
    const dest = path.join(target, ...relPath.split('/'));
    const src = path.join(KIT, ...template.split('/'));
    if (!exists(dest)) {
      userFiles.push({ rel: relPath, action: 'create' });
      if (!dry) {
        ensureDir(path.dirname(dest));
        fs.copyFileSync(src, dest);
      }
    } else {
      userFiles.push({ rel: relPath, action: 'keep' });
    }
  }
  // config.json
  const configFile = path.join(target, '.trail', 'config.json');
  if (!exists(configFile)) {
    const cfg = defaultConfig(target);
    userFiles.push({ rel: '.trail/config.json', action: 'create', note: 'checks 为空数组，请手动配置检查命令' });
    if (!dry) writeTextAtomic(configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  } else {
    userFiles.push({ rel: '.trail/config.json', action: 'keep' });
  }

  // 目录与 NOW
  let nowAction = 'keep';
  if (!dry) {
    for (const d of ['tasks', 'archive', 'journal']) ensureDir(path.join(target, '.trail', d));
    const nowBefore = exists(path.join(target, '.trail', 'NOW.md')) ? readText(path.join(target, '.trail', 'NOW.md')) : null;
    writeNow(target);
    const nowAfter = readText(path.join(target, '.trail', 'NOW.md'));
    nowAction = nowBefore === null ? 'create' : nowBefore === nowAfter ? 'same' : 'update';
  } else {
    nowAction = exists(path.join(target, '.trail', 'NOW.md')) ? 'update?' : 'create';
  }

  // NOW.md 是本地派生缓存，不再由 Git 跟踪：升级时若仍在索引中则移出（保留文件、不改写历史）。
  let nowTrackedNote = '';
  {
    const ls = git(target, ['ls-files', '--', '.trail/NOW.md'], { allowFailure: true });
    const tracked = ls.status === 0 && String(ls.stdout || '').trim().length > 0;
    if (tracked) {
      if (dry) {
        nowTrackedNote = '已在 Git 索引中：正式安装会执行 git rm --cached -- .trail/NOW.md（文件保留）';
      } else {
        const rm = git(target, ['rm', '--cached', '-q', '--', '.trail/NOW.md'], { allowFailure: true });
        invalidateGitReadCache();
        if (rm.status === 0) nowTrackedNote = '已从 Git 索引移除（文件保留；NOW.md 改为本地派生、不再跟踪）';
        else nowTrackedNote = `仍被 Git 跟踪但移出索引失败：${String(rm.stderr || rm.stdout).trim().split(/\r?\n/)[0] || '未知原因'}；请手动 git rm --cached -- .trail/NOW.md`;
      }
    }
  }

  // AGENTS.md
  const snippet = readText(path.join(KIT, '.trail', 'templates', 'AGENTS.snippet.md'));
  const agentsFile = path.join(target, 'AGENTS.md');
  const agentsBefore = exists(agentsFile) ? readText(agentsFile) : '';
  const agentsPlan = replaceAgentsBlock(agentsBefore, snippet);
  let agentsAction = agentsPlan.action;
  if (!dry && agentsAction !== 'same') {
    if (agentsBefore) backupFile(target, agentsFile, 'install');
    writeTextAtomic(agentsFile, agentsPlan.content);
  }

  // 新宿主 hook 配置（JSON 宿主、Pi settings、OpenCode package.json）
  for (const plan of hookPlans) {
    if (dry) continue;
    if (plan.changed) {
      if (plan.raw !== null) backupFile(target, plan.file, 'install');
      writeTextAtomic(plan.file, `${JSON.stringify(plan.next, null, 2)}\n`);
      if (plan.raw === null) createdConfigs.add(plan.relPath);
      if (plan.kind === 'opencode-package' && plan.addedType) {
        opencodeTypeAdded = true;
        if (!opencodeTypeBaseline) opencodeTypeBaseline = plan.typeBaseline || 'absent';
      }
    }
    if (plan.kind === 'json' && Array.isArray(plan.addedEvents)) {
      const before = Array.isArray(hookAddedEvents[plan.relPath]) ? hookAddedEvents[plan.relPath] : [];
      hookAddedEvents[plan.relPath] = [...new Set([...before, ...plan.addedEvents])];
      if (plan.addedVersion) hookAddedVersion[plan.relPath] = true;
      if (typeof plan.hadHooksKey === 'boolean' && !Object.prototype.hasOwnProperty.call(hookHadHooksKey, plan.relPath)) {
        hookHadHooksKey[plan.relPath] = plan.hadHooksKey;
      }
    }
  }

  // ZCode hooks
  let hooksStatus = 'none';
  let hooksNote = '';
  let zcodeHooksReady = false;
  const zcodeSelected = installHostIds.includes('zcode');
  const zcFile = path.join(target, '.zcode', 'config.json');
  if (!zcodeSelected) {
    hooksStatus = 'not-installed';
    hooksNote = '未选择 zcode；不写 .zcode 文件';
  } else if (noHooks) {
    hooksStatus = 'disabled';
    hooksNote = '--no-hooks：未写入 hooks（已有 Trail 注册保留）';
  } else if (flags['no-zcode-hooks']) {
    hooksStatus = 'disabled';
    hooksNote = '--no-zcode-hooks：未写入 hooks（其它宿主不受影响）';
  } else {
    const zcBeforeRaw = exists(zcFile) ? readText(zcFile) : null;
    let cfg = zcBeforeRaw ? readJsonSafe(zcFile) : {};
    let baselineCandidate = null;
    if (cfg === null) {
      hooksStatus = 'warn';
      hooksNote = '.zcode/config.json 不是合法 JSON，未改动 hooks';
    } else {
      const trailConfigured = JSON.stringify(cfg?.hooks?.events || {}).includes('zcode-hook.mjs');
      const other = hasNonTrailHooks(cfg);
      if (!zcodeHooksBaseline && !trailConfigured) {
        baselineCandidate = captureZcodeHooksBaseline(zcBeforeRaw, cfg);
      }
      if (trailConfigured && !other) {
        hooksStatus = 'already';
        hooksNote = 'Trail hooks 已存在';
        // 仍确保 enabled=true；若需要修正则写回
        const fixed = ensureTrailHooks(cfg);
        if (JSON.stringify(fixed) !== JSON.stringify(cfg)) {
          if (!dry) {
            backupFile(target, zcFile, 'install');
            writeTextAtomic(zcFile, `${JSON.stringify(fixed, null, 2)}\n`);
          }
          hooksStatus = 'updated';
        }
      } else if (other && !flags['with-zcode-hooks'] && !force) {
        hooksStatus = 'skipped-conflict';
        hooksNote = '目标已有非 Trail 的 ZCode hooks（可能来自 Trellis 等）；默认不合并。确需并存请加 --with-zcode-hooks（会备份原配置）';
      } else {
        const next = ensureTrailHooks(cfg);
        if (!dry) {
          if (zcBeforeRaw !== null) backupFile(target, zcFile, 'install');
          writeTextAtomic(zcFile, `${JSON.stringify(next, null, 2)}\n`);
          if (zcBeforeRaw === null) createdConfigs.add('.zcode/config.json');
        }
        hooksStatus = zcBeforeRaw === null ? 'created' : 'merged';
        hooksNote = other ? '已合并进已有 hooks（--with-zcode-hooks）' : '已写入 SessionStart + UserPromptSubmit';
      }
    }
    zcodeHooksReady = ['created', 'already', 'updated', 'merged'].includes(hooksStatus);
    if (zcodeHooksReady && !zcodeHooksBaseline && baselineCandidate) zcodeHooksBaseline = baselineCandidate;
  }

  // manifest
  const hookHosts = [
    ...new Set([
      ...prevHookHosts,
      ...newlyHookHosts,
      ...(zcodeHooksReady || (prev?.zcodeHooks === true && zcodeSelected) ? ['zcode'] : []),
    ]),
  ];
  const piRegistered = hookHosts.includes('pi');
  const manifest = {
    tool: 'trail',
    kitVersion: kitVersion(),
    files,
    zcodeHooks: ['created', 'already', 'updated', 'merged'].includes(hooksStatus),
    userFiles: userFiles.map((u) => u.rel),
    hosts: installHostIds,
    hookHosts,
    hookFiles,
    hookAddedEvents,
    hookAddedVersion,
    hookHadHooksKey,
    piExtensionsExisted: piRegistered && typeof piExtensionsExisted === 'boolean' ? piExtensionsExisted : null,
    createdConfigs: [...createdConfigs],
    opencodeTypeAdded,
    opencodeTypeBaseline,
    zcodeHooksBaseline,
  };
  if (!dry) writeTextAtomic(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

  // 输出
  const counts = {};
  for (const a of actions) counts[a.action] = (counts[a.action] || 0) + 1;
  console.log(`Trail ${kitVersion()} 安装${dry ? '（dry-run，不写文件）' : ''} → ${target}`);
  console.log(`  受管文件：${managed.length} 个 · 复制 ${counts.copy || 0} · 升级 ${counts.upgrade || 0} · 覆盖 ${counts.overwrite || 0} · 相同 ${counts.same || 0}${counts.self ? ` · 自身 ${counts.self}` : ''}${counts.conflict ? ` · 冲突 ${counts.conflict}` : ''}`);
  console.log('  用户文件：');
  for (const u of userFiles) console.log(`    - ${u.rel}：${u.action === 'create' ? '创建' : '保留（已存在，不覆盖）'}${u.note ? `（${u.note}）` : ''}`);
  console.log(`  NOW.md：${nowAction === 'create' ? '创建' : nowAction === 'update' || nowAction === 'update?' ? '更新' : '无变化'}`);
  if (nowTrackedNote) console.log(`  NOW.md 迁移：${nowTrackedNote}`);
  console.log(`  AGENTS.md：${agentsAction === 'create' ? '创建并写入 Trail 路由块' : agentsAction === 'append' ? '追加 Trail 路由块（保留原有内容）' : agentsAction === 'update' ? '更新 Trail 路由块（保留块外内容）' : 'Trail 路由块无变化'}`);
  console.log(`  ZCode hooks：${hooksStatus}${hooksNote ? ` — ${hooksNote}` : ''}`);
  for (const ho of hostOutput) {
    const h = ho.host;
    if (ho.status === 'none') {
      console.log(`  ${h.name}：无项目级 hook（基础支持：共享技能 + AGENTS.md 路由）`);
    } else if (ho.status === 'warn') {
      console.log(`  ${h.name} hooks：warn — ${ho.note}`);
    } else if (ho.status === 'disabled') {
      console.log(`  ${h.name} hooks：disabled — ${ho.note}`);
    } else if (ho.status === 'conflict') {
      console.log(`  ${h.name} hooks：conflict — ${ho.note}`);
    } else {
      console.log(`  ${h.name} hooks：${ho.status} — ${hookEventsLabel(h)}；${hookTrustHint(h)}`);
    }
  }
  if (conflicts > 0) {
    console.log('');
    console.log(`! ${conflicts} 个受管文件与目标现有文件不同且没有可升级依据（用户可能改过），已保留目标文件：`);
    for (const a of actions.filter((x) => x.action === 'conflict').slice(0, 10)) console.log(`    - ${a.rel}`);
    if (conflicts > 10) console.log(`    …另 ${conflicts - 10} 个`);
    console.log('  确认要覆盖请加 --force；或先备份/合并你的修改。');
  }
  console.log('');
  console.log('下一步：');
  // 只在首次安装（目标原先没有安装清单）或存在未提交的安装改动时提示先提交；
  // 非首次且安装结果已提交时重跑安装器/trail update 不再打印这条提示，退出码不变。
  const createdUserFiles = userFiles.filter((u) => u.action === 'create').map((u) => u.rel);
  const firstInstall = prev === null;
  const uncommittedInstallChanges = hasUncommittedInstallChanges(target, files, createdUserFiles);
  if (firstInstall || uncommittedInstallChanges) {
    console.log('  0) 首次安装：先 git add -A && git commit -m "chore: install trail"（否则 trail new 会因脏工作区拒绝；--worktree 也需 HEAD 含 .trail）。');
  }
  console.log('  1) 运行 node .trail/trail.mjs doctor 自检（在目标项目根）。');
  console.log('  2) 检查 .trail/config.json 的 checks（默认空数组，手动配置检查命令后 trail verify 会运行它们）。');
  console.log('  3) 自动 hook 已写入对应宿主配置；按 doctor 提示在宿主里审阅/信任或启用（安装器不写宿主的用户级配置；trail init 成功时只写 Trail 面板索引 ~/.trail/panel-repos.json，详见 README）。');
  console.log('  4) 新需求说「用 trail-think 整理需求」，或 /trail-think；小修直接改完 trail close --quick ...。');
  if (counts.self) console.log(`  （其中 ${counts.self} 个文件是 kit 自身，无需复制，已登记到 manifest。）`);
  return conflicts > 0 && !dry ? 1 : 0;
}

/**
 * 安装结果里是否还有未提交的改动（受管文件、AGENTS.md、已生成的用户文件、hook 配置）。
 * 用于决定是否打印「首次安装先 commit」提示：非首次且已提交时重跑不提示。
 * Git 不可用或查询失败按「没有」处理，不阻断安装。
 */
function hasUncommittedInstallChanges(target, managedFiles, createdUserFiles = []) {
  try {
    if (!isGitRepo(target)) return false;
    const res = git(target, ['status', '--porcelain', '--untracked-files=all'], { allowFailure: true });
    if (res.status !== 0) return false;
    const managed = new Set([
      ...Object.keys(managedFiles || {}),
      'AGENTS.md',
      '.zcode/config.json',
      '.claude/settings.json',
      '.codex/hooks.json',
      '.trae/hooks.json',
      '.codebuddy/settings.json',
      '.qoder/settings.json',
      '.minimax/hooks.json',
      '.pi/settings.json',
      '.opencode/package.json',
    ]);
    const created = new Set(createdUserFiles);
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const untracked = line.startsWith('??');
      let relPath = line.slice(3).trim();
      const arrow = relPath.indexOf(' -> ');
      if (arrow >= 0) relPath = relPath.slice(arrow + 4);
      relPath = relPath.replace(/^"|"$/g, '').split(path.sep).join('/');
      if (managed.has(relPath) || (untracked && created.has(relPath))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath && invokedPath.toLowerCase() === selfPath.toLowerCase()) {
  // 单次安装命令内共享只读 Git 探测（repoInfo / mainWorktreeRoot / listWorktrees）；
  // 安装过程只写文件与（可选）git rm --cached，不改变工作树/仓库根；写索引后显式失效。
  // 仅在作为主程序运行时开启；被测试 import 时不建立跨调用缓存。
  const ownedReadCache = beginGitReadCache();
  const done = () => {
    if (ownedReadCache) endGitReadCache();
  };
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      if (err instanceof TrailError) {
        console.error(`✗ ${err.message}`);
        process.exitCode = err.exitCode || 1;
      } else {
        console.error(`✗ 安装器意外错误：${err && err.stack ? err.stack : err}`);
        process.exitCode = 1;
      }
    })
    .finally(done);
}
