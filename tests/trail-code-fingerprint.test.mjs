import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  KIT,
  makeRepo,
  makeTrellisRepo,
  installRepo,
  cleanup,
  runTrail,
  runInstall,
  runNode,
  git,
  write,
  append,
  read,
  exists,
  findTaskDir,
  activeTaskId,
  writeBrief,
  writeCheck,
  writeDecisions,
  writePitfalls,
  writeJournalEntry,
  writeReview,
  writeDesignPlan,
  prepareApprovedStandard,
} from './helpers.mjs';
import { detectTrellis, migrateTrellis, restoreTrellis, movePath, parseImportAnswer } from '../.trail/lib/trellis-migrate.mjs';
import {
  computeFingerprints,
  withGitReadCache,
  invalidateGitReadCache,
  repoInfo,
  mainWorktreeRoot,
  isGitRepo,
  ensureGitRepo,
} from '../.trail/lib/git.mjs';
import { journalPath, latestEvidence, hook, BIN } from './trail.helpers.mjs';

test('指纹覆盖 .trail 运行时与模板；任务记录与知识文档不使 codeFingerprint 过期', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'fingerprint-demo', '--title', '指纹边界']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '可以，按这个做']);
    write(repo, 'src/app.js', 'const answer = 42;\n');
    writeCheck(repo, id);
    writeDecisions(repo, id);
    writePitfalls(repo, id);
    writeJournalEntry(repo, id);
    let r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);

    const cfg = JSON.parse(read(repo, '.trail/config.json'));
    const fp = () => computeFingerprints(repo, cfg);
    const base = fp();

    // 验证后写任务记录与知识文档：codeFingerprint 不变，完整 fingerprint 应看到知识文档变化。
    append(repo, `.trail/tasks/${id}/progress.md`, '\n- [x] 指纹回归 — 已验证\n');
    write(repo, 'docs/knowledge-after-verify.md', '# 知识\n\n验证后补充的知识文档。\n');
    const baseline = fp();
    assert.equal(baseline.codeFingerprint, base.codeFingerprint);
    assert.notEqual(baseline.fingerprint, base.fingerprint, 'full fingerprint 应看到知识文档变化');

    // 运行时、模板、两个入口任一修改都必须改变两个指纹；恢复后回到原值。
    const probes = [
      ['.trail/lib/util.mjs', '\n// fingerprint probe\n'],
      ['.trail/templates/check.md', '\n<!-- fingerprint probe -->\n'],
      ['.trail/trail.mjs', '\n// fingerprint probe\n'],
      ['.trail/zcode-hook.mjs', '\n// fingerprint probe\n'],
    ];
    for (const [file, suffix] of probes) {
      const original = read(repo, file);
      append(repo, file, suffix);
      const changed = fp();
      assert.notEqual(changed.codeFingerprint, baseline.codeFingerprint, `${file} 改动应使 codeFingerprint 过期`);
      assert.notEqual(changed.fingerprint, baseline.fingerprint, `${file} 改动应使 fingerprint 过期`);
      const fr = runTrail(repo, ['close', id], { allowFail: true });
      assert.equal(fr.status, 1, `${file} 改动后 close 应被拒绝`);
      assert.match(fr.stderr, /证据已过期/, `${file} 改动后应提示证据过期`);
      write(repo, file, original);
      assert.equal(fp().codeFingerprint, baseline.codeFingerprint, `${file} 恢复后指纹应回到原值`);
    }

    // 运行时/模板新增与删除都改变指纹；.DS_Store 不参与摘要。
    write(repo, '.trail/templates/fp-probe.md', '# 临时运行时模板\n');
    assert.notEqual(fp().codeFingerprint, baseline.codeFingerprint, '新增运行时文件应改变指纹');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', 'fp-probe.md'));
    assert.equal(fp().codeFingerprint, baseline.codeFingerprint, '删除新增的运行时文件后指纹应恢复');
    const decisionsTemplate = read(repo, '.trail/templates/decisions.md');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', 'decisions.md'));
    assert.notEqual(fp().codeFingerprint, baseline.codeFingerprint, '删除既有运行时模板应改变指纹');
    write(repo, '.trail/templates/decisions.md', decisionsTemplate);
    write(repo, '.trail/templates/.DS_Store', 'noise');
    assert.equal(fp().codeFingerprint, baseline.codeFingerprint, '.DS_Store 不应影响指纹');
    fs.unlinkSync(path.join(repo, '.trail', 'templates', '.DS_Store'));

    // close 必须拒绝验证后被改过的运行时文件；在运行时仍改动时重验，新证据可收尾（该路径会触发 Standard 评审）。
    append(repo, '.trail/lib/util.mjs', '\n// runtime edit after verify\n');
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /证据已过期/);
    assert.ok(exists(repo, `.trail/tasks/${id}/state.md`), '被拒后任务不应归档');
    r = runTrail(repo, ['verify']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    writeCheck(repo, id);
    writeReview(repo, id);
    r = runTrail(repo, ['close', id], { allowFail: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /已收尾并归档/);
    assert.match(read(repo, '.trail/lib/util.mjs'), /runtime edit after verify/);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '');

    // 缓存生命周期回归（评审发现 1）：withGitReadCache 顶层作用域退出后必须丢弃缓存容器；
    // 同进程内先作用域调用、再修改仓库、再直接调用，必须看到新状态。
    const cacheCfg = JSON.parse(read(repo, '.trail/config.json'));
    const clean = computeFingerprints(repo, cacheCfg);
    const scopedClean = withGitReadCache(() => computeFingerprints(repo, cacheCfg));
    assert.deepEqual(scopedClean, clean, '作用域内指纹应与直接调用一致');
    assert.equal(computeFingerprints(repo, cacheCfg).codeFingerprint, clean.codeFingerprint);
    write(repo, 'src/app.js', 'const answer = 43;\n');
    write(repo, 'cache-probe-untracked.txt', 'probe\n');
    const afterTop = computeFingerprints(repo, cacheCfg);
    assert.notEqual(afterTop.codeFingerprint, clean.codeFingerprint, '顶层作用域退出后修改仓库，直接调用应看到新 codeFingerprint');
    assert.equal(afterTop.changedCount, 2, '修改 tracked 源码 + 新增 untracked 后 changedFiles 应为 2');
    assert.deepEqual([...afterTop.changedFiles].sort(), ['cache-probe-untracked.txt', 'src/app.js']);

    // 嵌套作用域复用外层（不提前清外层）；作用域内写后 invalidate 仍只清空当前缓存；
    // 嵌套退出后，新的顶层作用域退出仍能正常清理，不残留旧值。
    const nested = withGitReadCache(() => {
      const outer = computeFingerprints(repo, cacheCfg);
      const inner = withGitReadCache(() => computeFingerprints(repo, cacheCfg));
      assert.deepEqual(inner, outer, '嵌套作用域应复用外层结果');
      write(repo, 'src/app.js', 'const answer = 44;\n');
      // 嵌套作用域退出不得清空外层缓存：外层仍看到作用域内缓存值（随后 invalidate 才刷新）。
      assert.deepEqual(computeFingerprints(repo, cacheCfg), outer, '嵌套作用域退出不应提前清空外层缓存');
      invalidateGitReadCache();
      const afterInvalidate = computeFingerprints(repo, cacheCfg);
      assert.notEqual(afterInvalidate.codeFingerprint, outer.codeFingerprint, '作用域内写后 invalidate 应重新读取');
      return afterInvalidate;
    });
    write(repo, 'src/app.js', 'const answer = 45;\n');
    const afterNested = withGitReadCache(() => computeFingerprints(repo, cacheCfg));
    assert.notEqual(afterNested.codeFingerprint, nested.codeFingerprint, '作用域退出后再次顶层作用域必须看到新修改');

    // 评审发现 3：knowledgePaths 含 `.` 分量时保守重算两次 diff；与等价写法 docs 的 codeFingerprint 一致。
    append(repo, 'docs/knowledge-after-verify.md', '\n补充文档改动。\n');
    const kpDocs = computeFingerprints(repo, { ...cacheCfg, knowledgePaths: ['docs'] });
    const kpDot = computeFingerprints(repo, { ...cacheCfg, knowledgePaths: ['docs/.'] });
    assert.equal(kpDot.codeFingerprint, kpDocs.codeFingerprint, 'docs/. 需回退两次 diff，与等价写法 docs 的 codeFingerprint 一致');

    // 残余加固：knowledgePaths 含 Git pathspec 排除前缀 `!`/`^` 时必须回退两次 diff，不能复用完整 diff。
    // `!:(top)docs`/`^:(top)docs` 会让旧实现的 `git diff :(exclude)<该项>` 报错（allowFailure → 空 diff），
    // 修复前 touchesKnowledgePaths 漏判这两个字符会复用完整 diff，与旧实现指纹不同。
    // 这几个调用之间仓库不变，共用一次只读缓存作用域（diff/status/HEAD 复用），控制回归耗时。
    const kpProbe = withGitReadCache(() => ({
      none: computeFingerprints(repo, { ...cacheCfg, knowledgePaths: [] }),
      bangMeta: computeFingerprints(repo, { ...cacheCfg, knowledgePaths: ['!:(top)docs'] }),
      caretMeta: computeFingerprints(repo, { ...cacheCfg, knowledgePaths: ['^:(top)docs'] }),
      bangPlain: computeFingerprints(repo, { ...cacheCfg, knowledgePaths: ['!docs'] }),
      caretPlain: computeFingerprints(repo, { ...cacheCfg, knowledgePaths: ['^docs'] }),
    }));
    const { none: kpNone, bangMeta: kpBangMeta, caretMeta: kpCaretMeta, bangPlain: kpBangPlain, caretPlain: kpCaretPlain } = kpProbe;
    assert.equal(kpBangMeta.codeFingerprint, kpCaretMeta.codeFingerprint, '! 与 ^ 的同一特殊 pathspec 应走同一套回退计算');
    assert.notEqual(kpBangMeta.codeFingerprint, kpNone.codeFingerprint, '!:(top)docs 必须回退两次 diff，不能复用完整 diff');
    assert.equal(kpBangPlain.codeFingerprint, kpNone.codeFingerprint, '当前 fixture 无同名文件时 !docs 的回退结果应与空 knowledgePaths 一致');
    assert.equal(kpCaretPlain.codeFingerprint, kpNone.codeFingerprint, '当前 fixture 无同名文件时 ^docs 的回退结果应与空 knowledgePaths 一致');

    // 快路径异常回退持久化回归（评审 Minor 4）：以下断言真实调用原生 git 对照，
    // 覆盖常规仓库/子目录、损坏 .git、linked worktree 与临时全局 core.worktree 五类路径。
    const nativeGit = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    const samePath = (a, b) => {
      if (!a || !b) return false;
      const x = path.resolve(a);
      const y = path.resolve(b);
      return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
    };
    const extraDirs = [];
    try {
      // 1) 常规仓库根：快路径与回退路径（原生 git）一致；子目录仍返回仓库根。
      const rootInfo = repoInfo(repo);
      assert.equal(rootInfo.inside, true, '常规仓库 repoInfo 应判 inside');
      const nativeTop = nativeGit(repo, ['rev-parse', '--show-toplevel']);
      assert.equal(nativeTop.status, 0, nativeTop.stderr);
      assert.ok(samePath(rootInfo.top, String(nativeTop.stdout).trim()), 'repoInfo top 应与原生 git show-toplevel 一致');
      assert.equal(mainWorktreeRoot(repo), null, '主工作树 mainWorktreeRoot 应为 null');
      const subInfo = repoInfo(path.join(repo, 'src'));
      assert.equal(subInfo.inside, true, '仓库子目录 repoInfo 应判 inside');
      assert.ok(samePath(subInfo.top, repo), '仓库子目录 repoInfo 应返回仓库根');
      assert.equal(mainWorktreeRoot(path.join(repo, 'src')), null, '主工作树子目录 mainWorktreeRoot 应为 null');

      // 2) 损坏/非标准 .git：应回退 git 且与原生判定一致，不误判为仓库。
      const corruptCases = [
        ['empty-dotgit', (d) => fs.mkdirSync(path.join(d, '.git'), { recursive: true })],
        [
          'head-only-dotgit',
          (d) => {
            fs.mkdirSync(path.join(d, '.git'), { recursive: true });
            fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'ref: refs/heads/main\n');
          },
        ],
        ['junk-dotgit-file', (d) => fs.writeFileSync(path.join(d, '.git'), 'garbage content\n')],
      ];
      for (const [name, setup] of corruptCases) {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), `trail-fastpath-${name}-`));
        extraDirs.push(d);
        setup(d);
        const nat = nativeGit(d, ['rev-parse', '--is-inside-work-tree']);
        const natTrue = nat.status === 0 && String(nat.stdout).trim() === 'true';
        assert.equal(natTrue, false, `${name}: 原生 git 应判非仓库`);
        withGitReadCache(() => {
          const info = repoInfo(d);
          assert.equal(info.inside, natTrue, `${name}: repoInfo 应与原生 git 一致`);
          assert.equal(info.top, null, `${name}: 非仓库 top 应为 null`);
          assert.equal(isGitRepo(d), natTrue, `${name}: isGitRepo 应与原生 git 一致`);
          assert.throws(() => ensureGitRepo(d), /这里不是 git 仓库/, `${name}: ensureGitRepo 应按非仓库报错`);
        });
      }

      // 3) linked worktree（.git 文件指向 gitdir）：repoInfo/mainWorktreeRoot 与原生 git 一致。
      const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-fastpath-wt-'));
      extraDirs.push(wtParent);
      const wt = path.join(wtParent, 'linked');
      const wtBranch = `fp-fastpath-${process.pid}-${Date.now()}`;
      git(repo, ['worktree', 'add', '-q', '-b', wtBranch, wt, 'HEAD']);
      try {
        const wtInfo = repoInfo(wt);
        assert.equal(wtInfo.inside, true, 'linked worktree 根应判 inside');
        const natWtTop = nativeGit(wt, ['rev-parse', '--show-toplevel']);
        assert.equal(natWtTop.status, 0, natWtTop.stderr);
        assert.ok(samePath(wtInfo.top, String(natWtTop.stdout).trim()), 'linked worktree top 应与原生 git 一致');
        const wtMain = mainWorktreeRoot(wt);
        const natCommon = nativeGit(wt, ['rev-parse', '--git-common-dir']);
        assert.equal(natCommon.status, 0, natCommon.stderr);
        assert.ok(
          samePath(wtMain, path.dirname(path.resolve(wt, String(natCommon.stdout).trim()))),
          'mainWorktreeRoot 应为主工作树根（原生 git common dir 的父目录）',
        );
        assert.ok(samePath(wtMain, repo), 'linked worktree 的主根应等于创建它的仓库');
        const wtSub = path.join(wt, 'src');
        assert.ok(samePath(repoInfo(wtSub).top, wt), 'linked worktree 子目录 repoInfo 应返回其根');
        assert.ok(samePath(mainWorktreeRoot(wtSub), repo), 'linked worktree 子目录 mainWorktreeRoot 应为主根');
      } finally {
        git(repo, ['worktree', 'remove', '--force', wt], { allowFail: true });
      }

      // 4) 临时全局 gitconfig 含 core.worktree：只写 os.tmpdir() + 临时 GIT_CONFIG_GLOBAL，
      //    不触碰真实 HOME；快路径回退后 isGitRepo/ensureGitRepo 必须与原生 git 判定一致。
      const globalCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-fastpath-gcfg-'));
      extraDirs.push(globalCfgDir);
      const globalCfg = path.join(globalCfgDir, 'gitconfig');
      const savedGlobalCfg = process.env.GIT_CONFIG_GLOBAL;
      try {
        // 合法 forward-slash core.worktree：原生 git 仍判仓库；快路径因临时 GIT_CONFIG_GLOBAL 回退。
        fs.writeFileSync(globalCfg, `[core]\n\tworktree = ${repo.replace(/\\/g, '/')}\n`);
        process.env.GIT_CONFIG_GLOBAL = globalCfg;
        const natValid = nativeGit(repo, ['rev-parse', '--is-inside-work-tree']);
        assert.equal(natValid.status, 0, natValid.stderr);
        assert.equal(String(natValid.stdout).trim(), 'true', '合法全局 core.worktree 时原生 git 应判仓库');
        withGitReadCache(() => {
          const info = repoInfo(repo);
          assert.equal(info.inside, true, '合法全局 core.worktree 时 repoInfo 应判 inside');
          assert.equal(isGitRepo(repo), true, '合法全局 core.worktree 时 isGitRepo 应判 true');
        });
        // 非法转义 core.worktree（`\q` 不是合法 Git 配置转义）：Git 在所有平台都报 bad config；
        // 快路径必须回退并判 false，不能误判 true。不能用平台路径拼接（POSIX 的正斜杠是合法路径）。
        fs.writeFileSync(globalCfg, '[core]\n\tworktree = /tmp/elsewhere\\q\n');
        const natBad = nativeGit(repo, ['rev-parse', '--is-inside-work-tree']);
        assert.notEqual(natBad.status, 0, '非法转义 core.worktree 应使原生 git 报 bad config');
        withGitReadCache(() => {
          const info = repoInfo(repo);
          assert.equal(info.inside, false, '全局 core.worktree 非法转义配置时 repoInfo 应回退并按原生 git 判 false');
          assert.equal(isGitRepo(repo), false, '全局 core.worktree 非法转义配置时 isGitRepo 应与原生 git 一致判 false');
          assert.throws(() => ensureGitRepo(repo), /这里不是 git 仓库/, '全局 core.worktree 非法转义配置时 ensureGitRepo 应报非仓库');
        });
      } finally {
        if (savedGlobalCfg === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = savedGlobalCfg;
      }
    } finally {
      for (const d of extraDirs) cleanup(d);
    }
  } finally {
    cleanup(repo);
  }
});
