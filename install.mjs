#!/usr/bin/env node
/**
 * Trail 安装器：把 kit（本仓库）的受管文件装进目标项目。
 *
 *   node install.mjs --target <项目> [--dry-run] [--force] [--with-zcode-hooks] [--no-zcode-hooks]
 *   node install.mjs --target <项目> --check
 *   node install.mjs --target <项目> --uninstall [--force]
 *
 * 设计：
 * - 复制，不依赖 symlink；全部写受管文件与明确的受管块。
 * - 目标已有非 Trail 的 ZCode hooks 时默认不合并，需显式 --with-zcode-hooks。
 * - 先写临时文件再 rename；改 AGENTS.md / .zcode/config.json 前备份到 .trail/.backups/。
 * - 幂等：重复安装不产生差异；升级只覆盖「用户没改过」的受管文件。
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
import { isGitRepo, git } from './.trail/lib/git.mjs';
import { writeNow } from './.trail/lib/store.mjs';
import { detectTrellis, formatDetection, migrateTrellis, importTrellisDocs, parseImportAnswer } from './.trail/lib/trellis-migrate.mjs';

const KIT = path.dirname(fileURLToPath(import.meta.url));
const SKILLS = ['trail-think', 'trail-build', 'trail-check', 'trail-finish', 'trail-continue', 'trail-resume', 'trail-recall', 'trail-review', 'trail-debug', 'trail-gotchas'];
const HOOK_CMD = 'node "${ZCODE_PROJECT_DIR}/.trail/zcode-hook.mjs"';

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
  trail init [dsh|zcode] [--dsh|--zcode] [--target <项目目录>] [选项]
  trail --init dsh
  node install.mjs --target <项目目录> [选项]

选项：
  --init                  初始化入口（等价于全局 trail init）；支持 Trellis 检测/导入/备份
  --dsh / --zcode         指定宿主：--dsh 不写 ZCode hooks；--zcode 写 ZCode hooks
  --import-trellis        检测到 Trellis 时导入文档与任务元数据（md/txt + task.json + check/implement.jsonl）
  --no-import-trellis     检测到 Trellis 时只备份/停用，不导入
  --keep-trellis          不迁移 Trellis（保留共存；不会询问导入）
  --bak-dir <dir>         Trellis 备份根目录（默认 bak；备份实际写到 <dir>/trellis-<时间戳>/）
  --target <dir>          目标项目根（必须是 git 仓库根；也可作为位置参数）
  --dry-run               只显示将做什么，不写任何文件
  --force                 覆盖用户改过的受管文件 / 强制合并 hooks / 卸载时删除改过的受管文件
  --check                 只检查目标项目与安装清单是否一致（缺失/被改则退出 1）；不安装
                          受管文本按 LF 规范哈希比较，CRLF/LF 往返不算改动；旧清单的原始哈希仍识别
  --with-zcode-hooks      目标 .zcode/config.json 已有别的 hooks 时，仍合并写入 Trail 的 SessionStart / UserPromptSubmit
  --no-zcode-hooks        不安装 ZCode hooks（DSH 不受影响）
  --uninstall             卸载受管文件、Trail 的 AGENTS 块与 Trail ZCode hooks；保留 .trail/ 记录与用户文件
  --restore-trellis <dir> 恢复命令由全局 trail restore-trellis [备份目录] 提供
  --help, --version

装什么：
  .trail/{trail.mjs,zcode-hook.mjs,lib/**,templates/**}    CLI 与模板
  .trail/.gitattributes                                   journal/*.md merge=union（合并时两边追加自动保留）
  .trail/.gitignore                                       worktrees/NOW.md/.runtime 等本地路径不提交（NOW.md 从索引移出，文件保留）
  .agents/skills/trail-*/SKILL.md（+ references）          两宿主共享的 10 个技能
  .zcode/commands/trail-*.md                               ZCode 薄命令入口
  .zcode/agents/trail-*.md                                 ZCode 子代理定义（builder / checker / reviewer）
  .trail/{voice.md,voice-examples.md,INDEX.md,config.json,NOW.md,tasks/,archive/,journal/}  缺失时生成（已存在则保留）
  首次生成的 .trail/config.json 中 checks 为空数组；检查命令需手动配置
  AGENTS.md 的 <!-- TRAIL:START -->…<!-- TRAIL:END --> 块（保留块外内容）
  .zcode/config.json 的 SessionStart + UserPromptSubmit 钩子（可关）

安装后：
  - DSH：新开会话即可（会自动扫 .agents/skills；AGENTS.md 路由块说明何时 resume / next）。
  - ZCode：打开 设置 → 钩子，信任本工作区 hooks（只需一次；配置变了要重新信任）；或先手动 $trail-xxx / /trail-xxx。
  - 运行 node .trail/trail.mjs doctor 自检；node .trail/trail.mjs --help 看命令。
`;
}

function collectManaged() {
  const out = [];
  const add = (abs) => {
    if (exists(abs) && fs.statSync(abs).isFile()) out.push({ src: abs, rel: rel(KIT, abs) });
  };
  add(path.join(KIT, '.trail', 'trail.mjs'));
  add(path.join(KIT, '.trail', 'zcode-hook.mjs'));
  // npm 包默认不包含 .gitignore；打包后用 templates/trail.gitignore 作为来源
  const dotGitignore = exists(path.join(KIT, '.trail', '.gitignore'))
    ? path.join(KIT, '.trail', '.gitignore')
    : path.join(KIT, '.trail', 'templates', 'trail.gitignore');
  if (exists(dotGitignore)) out.push({ src: dotGitignore, rel: '.trail/.gitignore' });
  add(path.join(KIT, '.trail', '.gitattributes'));
  for (const f of listFiles(path.join(KIT, '.trail', 'lib'), { filter: (p) => p.endsWith('.mjs') })) add(f);
  for (const f of listFiles(path.join(KIT, '.trail', 'templates'), { filter: (p) => !p.endsWith('.DS_Store') })) add(f);
  for (const name of SKILLS) {
    for (const f of listFiles(path.join(KIT, '.agents', 'skills', name))) add(f);
  }
  for (const f of listFiles(path.join(KIT, '.zcode', 'commands'), { filter: (p) => /trail-.*\.md$/i.test(p) })) add(f);
  for (const f of listFiles(path.join(KIT, '.zcode', 'agents'), { filter: (p) => /trail-.*\.md$/i.test(p) })) add(f);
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

function prepareTarget(dir) {
  const target = path.resolve(dir);
  if (!exists(target) || !fs.statSync(target).isDirectory()) fail(`目标不存在或不是目录：${target}`);
  if (!isGitRepo(target)) fail(`目标不是 git 仓库：${target}\nTrail 需要 Git；请先 git init 或换到已有仓库。`);
  const top = git(target, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  const topPath = top.status === 0 ? path.resolve(String(top.stdout).trim()) : null;
  if (topPath && topPath.toLowerCase() !== target.toLowerCase()) {
    fail(`目标必须是 git 仓库根目录：你给的是 ${target}，仓库根是 ${topPath}。`);
  }
  return target;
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

function stripTrailHooks(cfg) {
  if (!cfg?.hooks?.events) return { changed: false, cfg };
  const next = JSON.parse(JSON.stringify(cfg));
  let changed = false;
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
    if (kept.length === 0) delete next.hooks.events[event];
    else next.hooks.events[event] = kept;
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
  const kit = collectManaged();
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
  console.log(`Trail check · 目标 ${target}`);
  console.log(`  清单版本：${m.kitVersion || '?'} · 受管文件：${Object.keys(m.files).length} 个`);
  if (missing.length) console.log(`  ✗ 缺失 ${missing.length} 个：${missing.slice(0, 8).join('、')}${missing.length > 8 ? '…' : ''}`);
  if (modified.length) console.log(`  ✗ 与清单不一致 ${modified.length} 个（被手改过）：${modified.slice(0, 8).join('、')}${modified.length > 8 ? '…' : ''}`);
  if (!missing.length && !modified.length) console.log('  ✓ 受管文件与安装清单一致');
  if (outdated.length && !missing.length && !modified.length) console.log(`  · 有 ${outdated.length} 个文件在 kit 中有更新，可重跑安装器升级`);
  return missing.length || modified.length ? 1 : 0;
}

function doUninstall(target, { dryRun, force }) {
  const manifestFile = path.join(target, '.trail', '.install-manifest.json');
  const m = exists(manifestFile) ? readJsonSafe(manifestFile) : null;
  const actions = [];
  if (m?.files) {
    for (const [relPath, hash] of Object.entries(m.files)) {
      const abs = path.join(target, ...relPath.split('/'));
      if (!exists(abs)) continue;
      const matches = matchesManagedHash(abs, hash);
      if (matches || force) {
        actions.push(`remove ${relPath}${matches ? '' : '（被改过，--force）'}`);
        if (!dryRun) fs.unlinkSync(abs);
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
        else fs.unlinkSync(agentsFile);
      }
    }
  }
  // zcode hooks
  const zc = path.join(target, '.zcode', 'config.json');
  if (exists(zc)) {
    const cfg = readJsonSafe(zc);
    if (cfg) {
      const { changed, cfg: next } = stripTrailHooks(cfg);
      if (changed) {
        actions.push('remove .zcode/config.json 里的 Trail hooks');
        if (!dryRun) {
          backupFile(target, zc, 'uninstall');
          writeTextAtomic(zc, `${JSON.stringify(next, null, 2)}\n`);
        }
      }
    }
  }
  if (exists(manifestFile) && !dryRun) fs.unlinkSync(manifestFile);
  console.log(`Trail uninstall · ${target}${dryRun ? '（dry-run）' : ''}`);
  if (actions.length === 0) console.log('  没有可卸载的受管内容。');
  for (const a of actions) console.log(`  - ${a}`);
  console.log('  保留：.trail/ 下的 tasks / archive / journal / voice.md / voice-examples.md / INDEX.md / config.json / NOW.md 等用户数据；不会删除记录。');
  return 0;
}

async function runInit(flags, positionals) {
  const pos = [...positionals];
  if (flags.dsh && flags.zcode) fail('--dsh 与 --zcode 不能同时用。');
  let host = flags.dsh ? 'dsh' : flags.zcode ? 'zcode' : null;
  if (!host && pos[0] && ['dsh', 'zcode'].includes(String(pos[0]).toLowerCase())) {
    host = String(pos.shift()).toLowerCase();
  }
  if (pos.length > 0 && !flags.target) flags.target = pos.shift();
  if (pos.length > 0) fail(`多余参数：${pos.join(' ')}`);
  if (host === 'dsh' && flags['with-zcode-hooks']) fail('--dsh 与 --with-zcode-hooks 不能同时用。');
  if (host === 'zcode' && flags['no-zcode-hooks']) fail('--zcode 与 --no-zcode-hooks 不能同时用。');
  if (flags['import-trellis'] && flags['no-import-trellis']) fail('--import-trellis 与 --no-import-trellis 不能同时用。');
  if (flags['keep-trellis'] && (flags['import-trellis'] || flags['no-import-trellis'])) fail('--keep-trellis 不能与 --import-trellis / --no-import-trellis 同时用。');
  const target = prepareTarget(flags.target || process.cwd());
  const installFlags = {
    ...flags,
    'no-zcode-hooks': Boolean(flags['no-zcode-hooks'] || host === 'dsh'),
    'with-zcode-hooks': Boolean(flags['with-zcode-hooks'] || host === 'zcode'),
  };
  const dry = Boolean(flags['dry-run']);
  const detection = detectTrellis(target);
  const keep = Boolean(flags['keep-trellis']);

  if (!detection.found || keep) {
    if (detection.found) {
      console.log('保留 Trellis 共存（--keep-trellis）：不移动、不停用 Trellis；两种工作流可能同时被触发。');
      for (const line of formatDetection(detection)) console.log(`  ${line}`);
    } else if (flags['import-trellis']) {
      console.log('未检测到 Trellis；继续安装 Trail，不导入。');
    }
    return doInstall(target, installFlags);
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
  return installStatus;
}

async function main(argv = process.argv.slice(2)) {
  const { flags, positionals } = parseArgs(argv, {
    target: { type: 'string' },
    'dry-run': { type: 'boolean' },
    check: { type: 'boolean' },
    force: { type: 'boolean' },
    uninstall: { type: 'boolean' },
    'with-zcode-hooks': { type: 'boolean' },
    'no-zcode-hooks': { type: 'boolean' },
    init: { type: 'boolean' },
    dsh: { type: 'boolean' },
    zcode: { type: 'boolean' },
    'import-trellis': { type: 'boolean' },
    'no-import-trellis': { type: 'boolean' },
    'keep-trellis': { type: 'boolean' },
    'bak-dir': { type: 'string' },
    help: { type: 'boolean' },
    version: { type: 'boolean' },
  });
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
  if (flags.help || (!flags.target && positionals.length === 0)) {
    console.log(usage());
    return flags.help ? 0 : 2;
  }
  const target = prepareTarget(flags.target || positionals[0]);
  if (flags.check) return doCheck(target);
  if (flags.uninstall) return doUninstall(target, { dryRun: Boolean(flags['dry-run']), force: Boolean(flags.force) });
  return doInstall(target, flags);
}

function doInstall(target, flags) {
  const dry = Boolean(flags['dry-run']);
  const force = Boolean(flags.force);
  if (flags['with-zcode-hooks'] && flags['no-zcode-hooks']) fail('--with-zcode-hooks 与 --no-zcode-hooks 不能同时用。');
  const manifestFile = path.join(target, '.trail', '.install-manifest.json');
  const prev = exists(manifestFile) ? readJsonSafe(manifestFile) : null;
  const prevFiles = prev?.files || {};
  const managed = collectManaged();
  const sameRoot = path.resolve(target).toLowerCase() === path.resolve(KIT).toLowerCase();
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

  // ZCode hooks
  let hooksStatus = 'none';
  let hooksNote = '';
  const zcFile = path.join(target, '.zcode', 'config.json');
  if (flags['no-zcode-hooks']) {
    hooksStatus = 'disabled';
    hooksNote = '--no-zcode-hooks：未写入 hooks（DSH 不受影响）';
  } else {
    const zcBeforeRaw = exists(zcFile) ? readText(zcFile) : null;
    let cfg = zcBeforeRaw ? readJsonSafe(zcFile) : {};
    if (cfg === null) {
      hooksStatus = 'warn';
      hooksNote = '.zcode/config.json 不是合法 JSON，未改动 hooks';
    } else {
      const trailConfigured = JSON.stringify(cfg?.hooks?.events || {}).includes('zcode-hook.mjs');
      const other = hasNonTrailHooks(cfg);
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
        }
        hooksStatus = zcBeforeRaw === null ? 'created' : 'merged';
        hooksNote = other ? '已合并进已有 hooks（--with-zcode-hooks）' : '已写入 SessionStart + UserPromptSubmit';
      }
    }
  }

  // manifest
  const manifest = {
    tool: 'trail',
    kitVersion: kitVersion(),
    files,
    zcodeHooks: ['created', 'already', 'updated', 'merged'].includes(hooksStatus),
    userFiles: userFiles.map((u) => u.rel),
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
  if (conflicts > 0) {
    console.log('');
    console.log(`! ${conflicts} 个受管文件与目标现有文件不同且没有可升级依据（用户可能改过），已保留目标文件：`);
    for (const a of actions.filter((x) => x.action === 'conflict').slice(0, 10)) console.log(`    - ${a.rel}`);
    if (conflicts > 10) console.log(`    …另 ${conflicts - 10} 个`);
    console.log('  确认要覆盖请加 --force；或先备份/合并你的修改。');
  }
  console.log('');
  console.log('下一步：');
  console.log('  0) 首次安装：先 git add -A && git commit -m "chore: install trail"（否则 trail new 会因脏工作区拒绝；--worktree 也需 HEAD 含 .trail）。');
  console.log('  1) 运行 node .trail/trail.mjs doctor 自检（在目标项目根）。');
  console.log('  2) 检查 .trail/config.json 的 checks（默认空数组，手动配置检查命令后 trail verify 会运行它们）。');
  console.log('  3) DSH：新开会话；ZCode：在 设置 → 钩子 信任本工作区 hooks（一次），或直接用 /trail-* 命令。');
  console.log('  4) 新需求说「用 trail-think 整理需求」，或 /trail-think；小修直接改完 trail close --quick ...。');
  if (counts.self) console.log(`  （其中 ${counts.self} 个文件是 kit 自身，无需复制，已登记到 manifest。）`);
  return conflicts > 0 && !dry ? 1 : 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath && invokedPath.toLowerCase() === selfPath.toLowerCase()) {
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
    });
}
