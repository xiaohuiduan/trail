import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRepo,
  runInstall,
  runTrail,
  cleanup,
  exists,
  read,
  write,
  append,
  git,
  KIT,
  hostFlags,
} from './helpers.mjs';
import {
  HOSTS,
  getHost,
  listHostIds,
  normalizeHostList,
  resolveInstalledHosts,
  validateHostRegistry,
  isSafeRelativePosixPath,
} from '../.trail/lib/hosts.mjs';
import { isTrailHookHandler, hookCommand, PI_EXTENSION_ENTRY } from '../.trail/lib/hooks.mjs';

const SKILL_NAMES = [
  'trail-think',
  'trail-build',
  'trail-check',
  'trail-finish',
  'trail-continue',
  'trail-resume',
  'trail-recall',
  'trail-review',
  'trail-debug',
  'trail-gotchas',
];

const JSON_HOST_CASES = [
  {
    id: 'claude-code',
    rel: '.claude/settings.json',
    events: { SessionStart: { matcher: 'startup|resume|clear|compact', timeout: 15 }, UserPromptSubmit: { timeout: 10 } },
  },
  {
    id: 'codex',
    rel: '.codex/hooks.json',
    events: { SessionStart: { matcher: 'startup|resume|clear|compact', timeout: 15 }, UserPromptSubmit: { timeout: 10 } },
  },
  {
    id: 'trae',
    rel: '.trae/hooks.json',
    version: 1,
    events: { SessionStart: { timeout: 15 }, UserPromptSubmit: { timeout: 10 } },
  },
  {
    id: 'codebuddy',
    rel: '.codebuddy/settings.json',
    events: { SessionStart: { matcher: 'startup|resume|clear|compact', timeout: 15 }, UserPromptSubmit: { timeout: 10 } },
  },
  {
    id: 'qoder',
    rel: '.qoder/settings.json',
    events: { SessionStart: { matcher: 'startup|clear|compact', timeout: 15 }, UserPromptSubmit: { timeout: 10 } },
  },
  {
    id: 'minimax',
    rel: '.minimax/hooks.json',
    events: { SessionStart: { timeout: 10, name: 'trail-session-start' } },
  },
];

function readJson(repo, relPath) {
  return JSON.parse(read(repo, relPath));
}

function esc(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function trailHandlers(cfg, hostId) {
  const out = [];
  const events = cfg && cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
        if (typeof h?.command === 'string' && new RegExp(`--host\\s+${esc(hostId)}(?=\\s|$)`).test(h.command)) {
          out.push({ event, group, handler: h });
        }
      }
    }
  }
  return out;
}

test('AC-1 宿主注册表：12 个宿主、别名归一、集合解析与非法路径/重复 id 自检', () => {
  assert.equal(HOSTS.length, 12);
  assert.deepEqual(listHostIds(), [
    'dsh',
    'zcode',
    'claude-code',
    'codex',
    'opencode',
    'trae',
    'codebuddy',
    'qoder',
    'minimax',
    'pi',
    'omp',
    'kimi',
  ]);
  const valid = validateHostRegistry(HOSTS);
  assert.equal(valid.ok, true, valid.errors.join('；'));
  assert.deepEqual(valid.errors, []);

  // 发布清单包含新增 hook 入口与模板目录，且不引入运行时依赖。
  const pkg = JSON.parse(read(KIT, 'package.json'));
  for (const f of ['.trail/hooks/', '.trail/hook-templates/', '.trail/lib/', '.trail/templates/', '.agents/skills/']) {
    assert.ok(pkg.files.includes(f), `package.json files 缺 ${f}`);
  }
  assert.equal(pkg.dependencies, undefined, '不得引入运行时依赖');
  assert.equal(pkg.devDependencies, undefined, '不得引入开发依赖');

  // 别名归一（大小写不敏感）与未知 id 报错列出全部 id。
  assert.equal(getHost('claude').id, 'claude-code');
  assert.equal(getHost('Claude-Code').id, 'claude-code');
  assert.equal(getHost('mcode').id, 'minimax');
  assert.equal(getHost('minimax-code').id, 'minimax');
  assert.equal(getHost('kimi-code').id, 'kimi');
  assert.equal(getHost('oh-my-pi').id, 'omp');
  assert.equal(getHost('omp').id, 'omp');
  assert.equal(getHost('no-such-host'), null);
  assert.deepEqual(normalizeHostList(['claude,codex', 'zcode', 'claude']), ['claude-code', 'codex', 'zcode']);
  assert.deepEqual(normalizeHostList([' trae ', 'trae-ide']), ['trae']);
  assert.throws(() => normalizeHostList(['bogus']), (err) => /未知宿主：bogus/.test(err.message) && /可用宿主 id：dsh、zcode/.test(err.message) && /minimax/.test(err.message));

  // 重复 id 与非法路径必须在自检里失败。
  const dup = validateHostRegistry([...HOSTS, { ...HOSTS[0] }]);
  assert.equal(dup.ok, false);
  assert.ok(dup.errors.some((e) => e.includes('重复宿主 id：dsh')), dup.errors.join('；'));
  const claude = getHost('claude-code');
  const badSkill = validateHostRegistry([{ ...claude, skillDirs: ['../escape'] }]);
  assert.equal(badSkill.ok, false);
  assert.ok(badSkill.errors.some((e) => e.includes('skillDirs') && e.includes('路径')));
  const badHook = validateHostRegistry([{ ...claude, hook: { ...claude.hook, config: '/abs/settings.json' } }]);
  assert.equal(badHook.ok, false);
  assert.ok(badHook.errors.some((e) => e.includes('hook.config') && e.includes('路径')));
  const badAlias = validateHostRegistry([{ ...claude, aliases: ['claude', 'claude'] }]);
  assert.equal(badAlias.ok, false);
  assert.ok(badAlias.errors.some((e) => e.includes('别名重复')));
  assert.equal(isSafeRelativePosixPath('.claude/skills'), true);
  assert.equal(isSafeRelativePosixPath('./claude'), false);
  assert.equal(isSafeRelativePosixPath('C:/claude'), false);
  assert.equal(isSafeRelativePosixPath('a/../b'), false);
  assert.equal(isSafeRelativePosixPath('a//b'), false);
  assert.equal(isSafeRelativePosixPath(''), false);

  // 已安装宿主集合：追加式；首次无清单且未指定 → 空（没有默认宿主）；旧清单无 hosts 按 dsh+zcode 兼容。
  assert.deepEqual(resolveInstalledHosts(null, []), []);
  assert.deepEqual(resolveInstalledHosts(null, ['claude', 'codex']), ['claude-code', 'codex']);
  assert.deepEqual(resolveInstalledHosts(undefined, []), ['dsh', 'zcode']);
  assert.deepEqual(resolveInstalledHosts(undefined, ['claude']), ['dsh', 'zcode', 'claude-code']);
  assert.deepEqual(resolveInstalledHosts(['claude-code'], []), ['claude-code']);
  assert.deepEqual(resolveInstalledHosts(['claude-code'], ['codex', 'claude']), ['claude-code', 'codex']);

  // 注册表路径契约：宿主技能目录、hook 配置/插件/扩展路径都合法。
  for (const host of HOSTS) {
    for (const d of host.skillDirs) assert.equal(isSafeRelativePosixPath(d), true, `${host.id} skillDir 非法：${d}`);
    for (const key of ['config', 'file', 'settings', 'package']) {
      if (host.hook[key] !== undefined) assert.equal(isSafeRelativePosixPath(host.hook[key]), true, `${host.id}.${key} 非法`);
    }
    if (host.hook.kind === 'json' || host.hook.kind === 'zcode') {
      assert.equal(isTrailHookHandler(host, { type: 'command', command: hookCommand(host) }), true);
      assert.equal(isTrailHookHandler(host, { type: 'command', command: 'node .trail/hooks/trail-hook.mjs --host other' }), false);
    }
  }
});

test('评审返工 Major 1：JSON 事件宿主原有空 hooks:{} 首装与 claude-first 追加后卸载仍保留', () => {
  const shapes = [
    ['空 hooks', { hooks: {} }],
    ['空 hooks + 用户键', { hooks: {}, customKey: 'keep' }],
    ['无 hooks 键', { customKey: 'keep' }],
  ];
  for (const c of JSON_HOST_CASES) {
    // 每个 JSON 宿主首装：原有配置含空 hooks（或没有 hooks 键）时，卸载还原原对象。
    for (const [label, original] of shapes) {
      const repo = makeRepo();
      try {
        write(repo, c.rel, `${JSON.stringify(original, null, 2)}\n`);
        const r = runInstall(repo, hostFlags(c.id));
        assert.equal(r.status, 0, `${c.id}/${label}: ${r.stdout}\n${r.stderr}`);
        assert.equal(trailHandlers(readJson(repo, c.rel), c.id).length, Object.keys(c.events).length);
        const m = readJson(repo, '.trail/.install-manifest.json');
        assert.equal(m.hookHadHooksKey[c.rel], Object.prototype.hasOwnProperty.call(original, 'hooks'), `${c.id}/${label} hookHadHooksKey 基线不符`);
        assert.equal(runInstall(repo, ['--check']).status, 0);
        const u = runInstall(repo, ['--uninstall']);
        assert.equal(u.status, 0, `${c.id}/${label}: ${u.stdout}\n${u.stderr}`);
        assert.ok(exists(repo, c.rel), `${c.id}/${label} 用户配置不应被删除`);
        assert.deepEqual(readJson(repo, c.rel), original, `${c.id}/${label} 卸载未还原原对象`);
      } finally {
        cleanup(repo);
      }
    }
  }

  // 先装 claude，再追加其它 JSON 宿主；追加前目标配置已有空 hooks:{}，卸载后仍保留空对象。
  for (const c of JSON_HOST_CASES) {
    const repo = makeRepo();
    try {
      const original = { hooks: {} };
      write(repo, c.rel, `${JSON.stringify(original, null, 2)}\n`);
      const first = runInstall(repo, hostFlags('claude'));
      assert.equal(first.status, 0, `${c.id} claude-first: ${first.stdout}\n${first.stderr}`);
      if (c.id !== 'claude-code') {
        const m1 = readJson(repo, '.trail/.install-manifest.json');
        assert.equal(m1.hookHadHooksKey[c.rel], undefined, '尚未追加的宿主不应提前记录空 hooks 基线');
        const second = runInstall(repo, hostFlags(c.id));
        assert.equal(second.status, 0, `${c.id} 追加失败：${second.stdout}\n${second.stderr}`);
        const m2 = readJson(repo, '.trail/.install-manifest.json');
        assert.deepEqual(m2.hosts, ['claude-code', c.id]);
        assert.equal(m2.hookHadHooksKey[c.rel], true, `${c.id} 追加时未记录空 hooks 基线`);
      }
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, `${c.id} 卸载失败：${u.stdout}\n${u.stderr}`);
      assert.ok(exists(repo, c.rel), `${c.id} 追加后用户配置不应被删除`);
      assert.deepEqual(readJson(repo, c.rel), original, `${c.id} 追加后卸载未还原空 hooks`);
      if (c.id !== 'claude-code') assert.equal(exists(repo, '.claude/settings.json'), false);
    } finally {
      cleanup(repo);
    }
  }
});

test('评审返工 Major 2：Pi 空 extensions 基线在追加/no-hooks-first/非法配置修复后重装仍保留', () => {
  const original = { extensions: [], prompts: ['./p'] };

  // 先 claude，再追加 pi：原空 extensions 卸载还原。
  {
    const repo = makeRepo();
    try {
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r1 = runInstall(repo, hostFlags('claude'));
      assert.equal(r1.status, 0, r1.stdout + r1.stderr);
      let m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, null, '未选 Pi 时不应锁定 piExtensionsExisted');
      const r2 = runInstall(repo, hostFlags('pi'));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      m = readJson(repo, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, ['claude-code', 'pi']);
      assert.equal(m.piExtensionsExisted, true, '追加 Pi 时应记录实际 extensions 基线');
      assert.deepEqual(readJson(repo, '.pi/settings.json'), {
        extensions: ['./extensions/trail/index.ts'],
        prompts: ['./p'],
      });
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // 先 --no-hooks，再正常启用 Pi：原空 extensions 卸载还原。
  {
    const repo = makeRepo();
    try {
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r1 = runInstall(repo, hostFlags('pi', '--no-hooks'));
      assert.equal(r1.status, 0, r1.stdout + r1.stderr);
      let m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, null, '--no-hooks 不应锁定 piExtensionsExisted');
      assert.equal(exists(repo, '.pi/extensions/trail/index.ts'), false);
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
      const r2 = runInstall(repo, hostFlags('pi'));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, true);
      assert.ok(exists(repo, '.pi/extensions/trail/index.ts'));
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // 先非法 JSON / 结构不符跳过，修复配置后重装 Pi：仍记录真实基线并在卸载还原空 extensions。
  for (const bad of ['{ broken', `${JSON.stringify({ extensions: 'not-array', prompts: ['./p'] }, null, 2)}\n`]) {
    const repo = makeRepo();
    try {
      write(repo, '.pi/settings.json', bad);
      const r1 = runInstall(repo, hostFlags('pi'));
      assert.equal(r1.status, 0, r1.stdout + r1.stderr);
      assert.match(r1.stdout, /跳过 Pi hook/);
      let m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, null, '非法配置跳过时不应锁定 piExtensionsExisted');
      assert.equal(exists(repo, '.pi/extensions/trail/index.ts'), false);
      assert.equal(read(repo, '.pi/settings.json'), bad);
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r2 = runInstall(repo, hostFlags('pi'));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.piExtensionsExisted, true, '修复后重装应记录真实 extensions 基线');
      assert.ok(exists(repo, '.pi/extensions/trail/index.ts'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), {
        extensions: ['./extensions/trail/index.ts'],
        prompts: ['./p'],
      });
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }
});

test('评审返工 Minor：Pi 同名扩展文件冲突时跳过设置注册/hookHosts，不输出 created', () => {
  const repo = makeRepo();
  try {
    const userExt = '// my custom pi trail extension\n';
    write(repo, '.pi/extensions/trail/index.ts', userExt);
    const r = runInstall(repo, hostFlags('pi'), { allowFail: true });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /冲突 1/);
    assert.match(r.stdout, /Pi hooks：conflict/);
    assert.doesNotMatch(r.stdout, /Pi hooks：created/, '冲突时不应输出 created');
    assert.equal(read(repo, '.pi/extensions/trail/index.ts'), userExt, '用户扩展文件不得被覆盖');
    assert.equal(exists(repo, '.pi/settings.json'), false, '冲突时不应写 .pi/settings.json 注册');
    const m = readJson(repo, '.trail/.install-manifest.json');
    assert.ok(!m.hookHosts.includes('pi'), '冲突时不应把 pi 标进 hookHosts');
    assert.ok(!m.hookFiles.includes('.pi/extensions/trail/index.ts'), '冲突文件不应登记为 hookFiles');
    assert.equal(m.piExtensionsExisted, null, '冲突跳过时不应锁定 Pi extensions 基线');

    // 用户移除冲突文件后再正常安装：扩展、设置注册、基线与输出恢复；卸载还原空 extensions。
    fs.unlinkSync(path.join(repo, ...'.pi/extensions/trail/index.ts'.split('/')));
    write(repo, '.pi/settings.json', `${JSON.stringify({ extensions: [] }, null, 2)}\n`);
    const r2 = runInstall(repo, hostFlags('pi'));
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.match(r2.stdout, /Pi hooks：(created|merged)/);
    assert.equal(read(repo, '.pi/extensions/trail/index.ts'), read(KIT, '.trail/hook-templates/pi/index.ts'));
    assert.deepEqual(readJson(repo, '.pi/settings.json'), { extensions: ['./extensions/trail/index.ts'] });
    const m2 = readJson(repo, '.trail/.install-manifest.json');
    assert.ok(m2.hookHosts.includes('pi'));
    assert.ok(m2.hookFiles.includes('.pi/extensions/trail/index.ts'));
    assert.equal(m2.piExtensionsExisted, true);
    const u = runInstall(repo, ['--uninstall']);
    assert.equal(u.status, 0, u.stdout + u.stderr);
    assert.ok(exists(repo, '.pi/settings.json'));
    assert.deepEqual(readJson(repo, '.pi/settings.json'), { extensions: [] });
    assert.equal(exists(repo, '.pi/extensions/trail/index.ts'), false);
  } finally {
    cleanup(repo);
  }
});

test('AC-5 返工：Trae 缺失 version、OpenCode 空 type、ZCode 旧空 hooks/空事件数组卸载精确还原', () => {
  // Trae 原有配置无 version：补写 version:1 后卸载必须还原原始配置（包括 {}）。
  for (const original of [
    {},
    { custom: 'keep-me' },
    {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre', timeout: 5 }] }],
      },
    },
  ]) {
    const repo = makeRepo();
    try {
      write(repo, '.trae/hooks.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('trae'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const installed = readJson(repo, '.trae/hooks.json');
      assert.equal(installed.version, 1);
      assert.equal(trailHandlers(installed, 'trae').length, 2);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.hookAddedVersion['.trae/hooks.json'], true);
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.trae/hooks.json'), '原有的 Trae 配置不应被删除');
      assert.deepEqual(readJson(repo, '.trae/hooks.json'), original);
      assert.doesNotMatch(read(repo, '.trae/hooks.json'), /version|trail-hook\.mjs/);
    } finally {
      cleanup(repo);
    }
  }

  // OpenCode 原 type 为空串：卸载还原空串而不是删掉 type 键。
  for (const original of [
    { type: '' },
    { type: '', name: 'empty-type', dependencies: { foo: '1.0.0' } },
  ]) {
    const repo = makeRepo();
    try {
      write(repo, '.opencode/package.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('opencode'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const installed = readJson(repo, '.opencode/package.json');
      assert.equal(installed.type, 'module');
      assert.equal(installed.name, original.name);
      assert.deepEqual(installed.dependencies, original.dependencies);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.equal(m.opencodeTypeAdded, true);
      assert.equal(m.opencodeTypeBaseline, 'empty');
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, '.opencode/package.json'), '原有的 OpenCode package.json 不应被删除');
      assert.deepEqual(readJson(repo, '.opencode/package.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // ZCode 旧配置形状：卸载不得多删 hooks/events/enabled，也不得丢用户原有空事件数组。
  const zcodeCases = [
    {
      label: '只有空 hooks 形状',
      original: { hooks: { enabled: true, events: {} } },
      args: hostFlags('zcode'),
    },
    { label: '无 hooks 键', original: { customKey: 'keep', mark: 1 }, args: hostFlags('zcode') },
    { label: 'hooks 无 events', original: { hooks: { enabled: true }, custom: 2 }, args: hostFlags('zcode') },
    { label: '空对象', original: {}, args: hostFlags('zcode') },
    {
      label: '用户空事件数组',
      original: { hooks: { enabled: true, events: { UserPromptSubmit: [] } } },
      args: hostFlags('zcode'),
    },
    {
      label: 'disabled 用户 hooks',
      original: {
        hooks: {
          enabled: false,
          events: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] },
        },
      },
      args: hostFlags('zcode', '--with-zcode-hooks'),
    },
  ];
  for (const c of zcodeCases) {
    const repo = makeRepo();
    try {
      const originalText = `${JSON.stringify(c.original, null, 2)}\n`;
      write(repo, '.zcode/config.json', originalText);
      const r = runInstall(repo, c.args);
      assert.equal(r.status, 0, `${c.label}: ${r.stdout}\n${r.stderr}`);
      assert.match(read(repo, '.zcode/config.json'), /zcode-hook\.mjs/);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.ok(
        m.zcodeHooksBaseline && typeof m.zcodeHooksBaseline === 'object',
        `${c.label} 缺 zcodeHooksBaseline`,
      );
      assert.equal(runInstall(repo, ['--check']).status, 0, `${c.label} --check`);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, `${c.label}: ${u.stdout}\n${u.stderr}`);
      assert.ok(exists(repo, '.zcode/config.json'), `${c.label} 原有的 .zcode/config.json 不应被删除`);
      assert.deepEqual(readJson(repo, '.zcode/config.json'), c.original, `${c.label} 未还原原始配置`);
      assert.equal(read(repo, '.zcode/config.json'), originalText, `${c.label} 文本未还原`);
    } finally {
      cleanup(repo);
    }
  }

  // Trail 新建的 ZCode 配置仍随卸载删除。
  {
    const repo = makeRepo();
    try {
      assert.equal(runInstall(repo, hostFlags('zcode')).status, 0);
      assert.ok(exists(repo, '.zcode/config.json'));
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.ok(m.zcodeHooksBaseline && typeof m.zcodeHooksBaseline === 'object');
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(repo, '.zcode/config.json'), false);
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-1 逐一遍历 12 个规范宿主开关：只装所选宿主并拒绝未知开关 / --host / 别名', () => {
  for (const host of HOSTS) {
    const repo = makeRepo();
    try {
      const r = runInstall(repo, hostFlags(host.id), { allowFail: true });
      assert.equal(r.status, 0, `${host.id} 安装失败：${r.stdout}\n${r.stderr}`);
      assert.ok(exists(repo, '.agents/skills/trail-think/SKILL.md'), `${host.id} 缺共享技能`);
      assert.ok(exists(repo, '.agents/skills/trail-check/references/reviewer.md'), `${host.id} 缺共享技能 references`);
      const sharedSkills = fs.readdirSync(path.join(repo, '.agents', 'skills')).filter((n) => n.startsWith('trail-'));
      assert.equal(sharedSkills.length, 10, `${host.id} 共享技能数：${sharedSkills.join('、')}`);
      for (const dir of host.skillDirs) {
        assert.ok(exists(repo, `${dir}/trail-think/SKILL.md`), `${host.id} 缺 ${dir}/trail-think/SKILL.md`);
        assert.ok(exists(repo, `${dir}/trail-check/references/reviewer.md`), `${host.id} 缺 ${dir} references`);
        const names = fs.readdirSync(path.join(repo, ...dir.split('/'))).filter((n) => n.startsWith('trail-'));
        assert.equal(names.length, 10, `${host.id} 的 ${dir} 技能数：${names.join('、')}`);
      }
      if (host.instructionKind === 'claude-rule') {
        assert.ok(exists(repo, '.claude/rules/trail.md'));
        assert.match(read(repo, '.claude/rules/trail.md'), /@\.\.\/\.\.\/AGENTS\.md/);
      } else {
        assert.equal(exists(repo, '.claude/rules/trail.md'), false, `${host.id} 不应写 Claude 规则`);
      }
      const manifest = readJson(repo, '.trail/.install-manifest.json');
      assert.deepEqual(manifest.hosts, [host.id]);
      assert.equal(exists(repo, '.zcode'), host.id === 'zcode', `${host.id} 的 .zcode 存在性不符`);
      if (host.id === 'zcode') {
        const cmds = fs.readdirSync(path.join(repo, '.zcode', 'commands')).filter((n) => /^trail-.*\.md$/.test(n));
        assert.equal(cmds.length, 10);
        const agents = fs.readdirSync(path.join(repo, '.zcode', 'agents')).filter((n) => /^trail-.*\.md$/.test(n));
        assert.equal(agents.length, 3);
      }
    } finally {
      cleanup(repo);
    }
  }

  for (const badArgs of [
    ['--not-a-host'],
    ['--host', 'codex'],
    ['--host', 'not-a-host'],
    ['--claude'],
    ['--mcode'],
    ['--deepseek-harness'],
    ['dsh'],
    ['--codex', 'extra'],
  ]) {
    const repo = makeRepo();
    try {
      const r = runInstall(repo, badArgs, { cwd: repo, allowFail: true });
      assert.equal(r.status, 2, `${badArgs.join(' ')} 应退出 2：${r.stdout}\n${r.stderr}`);
      assert.match(
        r.stderr,
        badArgs.length === 1 && !badArgs[0].startsWith('-') ? /多余参数/ : /未知参数|多余参数/,
        `${badArgs.join(' ')} 应被拒绝`,
      );
      for (const id of listHostIds()) assert.ok(r.stderr.includes(`--${id}`), `拒绝报错缺可用开关 --${id}`);
      assert.equal(exists(repo, '.trail'), false, `${badArgs.join(' ')} 不应写任何文件`);
      assert.equal(exists(repo, '.codex'), false);
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-2 多宿主安装：claude+codex、幂等、追加、规范开关、旧清单兼容与完整卸载', () => {
  // 显式 --dsh --zcode 安装 DSH + ZCode（含 ZCode 命令/子代理与 hooks）。
  {
    const repo = makeRepo();
    try {
      const r = runInstall(repo, ['--dsh', '--zcode']);
      assert.equal(r.status, 0, r.stderr);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, ['dsh', 'zcode']);
      assert.ok(exists(repo, '.zcode/commands/trail-continue.md'));
      assert.ok(exists(repo, '.zcode/agents/trail-builder.md'));
      assert.equal(trailsCount(readJson(repo, '.zcode/config.json'), 'zcode-hook.mjs'), 2);
      assert.equal(exists(repo, '.claude'), false);
      assert.equal(exists(repo, '.codex'), false);
      assert.equal(exists(repo, '.claude/settings.json'), false);
    } finally {
      cleanup(repo);
    }
  }

  const repo = makeRepo();
  try {
    let r = runInstall(repo, hostFlags('claude,codex'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const rel of [
      '.agents/skills/trail-think/SKILL.md',
      '.claude/skills/trail-think/SKILL.md',
      '.claude/rules/trail.md',
      '.claude/settings.json',
      '.codex/hooks.json',
      '.zcode/config.json',
    ]) {
      assert.equal(exists(repo, rel), rel !== '.zcode/config.json', `多宿主安装后 ${rel} 存在性不符`);
    }
    let m = readJson(repo, '.trail/.install-manifest.json');
    assert.deepEqual(m.hosts, ['claude-code', 'codex']);
    assert.deepEqual(m.hookHosts, ['claude-code', 'codex']);
    assert.deepEqual(m.hookFiles, []);
    assert.deepEqual(m.createdConfigs.sort(), ['.claude/settings.json', '.codex/hooks.json']);
    assert.equal(trailHandlers(readJson(repo, '.claude/settings.json'), 'claude-code').length, 2);
    assert.equal(trailHandlers(readJson(repo, '.codex/hooks.json'), 'codex').length, 2);

    // 幂等：重复安装零复制/升级/覆盖、不产生第二个 Trail 条目、工作区保持干净。
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'chore: install trail']);
    const claudeBefore = read(repo, '.claude/settings.json');
    const codexBefore = read(repo, '.codex/hooks.json');
    r = runInstall(repo, hostFlags('claude,codex'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /复制 0 · 升级 0 · 覆盖 0/);
    assert.equal(read(repo, '.claude/settings.json'), claudeBefore);
    assert.equal(read(repo, '.codex/hooks.json'), codexBefore);
    assert.equal(trailHandlers(readJson(repo, '.claude/settings.json'), 'claude-code').length, 2);
    assert.equal(git(repo, ['status', '--porcelain']).stdout.trim(), '', '重复安装不应有差异');
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /宿主：claude-code、codex/);

    // 追加宿主不删除已有资产/设置；只选 Claude 时不写 .zcode；只选 ZCode 时不写 .claude。
    r = runInstall(repo, hostFlags('trae'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    m = readJson(repo, '.trail/.install-manifest.json');
    assert.deepEqual(m.hosts, ['claude-code', 'codex', 'trae']);
    assert.equal(read(repo, '.claude/settings.json'), claudeBefore);
    assert.equal(read(repo, '.codex/hooks.json'), codexBefore);
    assert.ok(exists(repo, '.trae/hooks.json'));
    assert.ok(exists(repo, '.trae/skills/trail-think/SKILL.md'));
    assert.equal(exists(repo, '.zcode'), false);

    r = runInstall(repo, hostFlags('zcode'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    m = readJson(repo, '.trail/.install-manifest.json');
    assert.deepEqual(m.hosts, ['claude-code', 'codex', 'trae', 'zcode']);
    assert.ok(exists(repo, '.zcode/commands/trail-think.md'));
    assert.match(JSON.stringify(readJson(repo, '.zcode/config.json')), /zcode-hook\.mjs/);
    assert.equal(read(repo, '.claude/settings.json'), claudeBefore);
    assert.equal(read(repo, '.codex/hooks.json'), codexBefore);
  } finally {
    cleanup(repo);
  }

  // 规范开关：--dsh / --zcode / --dsh --zcode；纯 DSH 不顺带写 .zcode 文件；两个一起给也是并集合集。
  for (const [args, expectedHosts, zcodeExists] of [
    [['--dsh'], ['dsh'], false],
    [['--zcode'], ['zcode'], true],
    [['--dsh', '--zcode'], ['dsh', 'zcode'], true],
  ]) {
    const r = makeRepo();
    try {
      const res = runInstall(r, args, { allowFail: true });
      assert.equal(res.status, 0, `${args.join(' ')} 失败：${res.stdout}\n${res.stderr}`);
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, expectedHosts, `${args.join(' ')} hosts 不符`);
      assert.equal(exists(r, '.zcode'), zcodeExists, `${args.join(' ')} .zcode 存在性不符`);
      if (args.includes('--zcode')) {
        assert.match(JSON.stringify(readJson(r, '.zcode/config.json')), /zcode-hook\.mjs/);
        assert.equal(exists(r, '.claude'), false);
      } else {
        assert.equal(exists(r, '.zcode/config.json'), false);
      }
      assert.ok(exists(r, '.agents/skills/trail-gotchas/SKILL.md'));
    } finally {
      cleanup(r);
    }
  }

  // 只看 Claude 时的 doctor：报告宿主/规则/hook，不报 ZCode 命令/hooks 缺失。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, hostFlags('claude')).status, 0);
      const d = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(d.status, 0, d.stdout + d.stderr);
      assert.match(d.stdout, /已安装宿主 — Claude Code（1 个/);
      assert.match(d.stdout, /Claude Code 技能 — \.claude\/skills 下 10 个技能存在/);
      assert.match(d.stdout, /Claude Code 指令 — \.claude\/rules\/trail\.md 引用 @\.\.\/\.\.\/AGENTS\.md/);
      assert.match(d.stdout, /Claude Code hooks — SessionStart.*已注册在 \.claude\/settings\.json/);
      assert.match(d.stdout, /在 Claude Code 中审阅并信任本工作区 hooks/);
      assert.doesNotMatch(d.stdout, /ZCode 命令|ZCode hooks|ZCode 子代理/);
      assert.match(d.stdout, /doctor 通过/);
    } finally {
      cleanup(r);
    }
  }

  // 卸载：移除受管文件、hook 脚本/配置（仅含 Trail 条目时）、技能副本；保留任务记录/用户数据。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, hostFlags('claude,codex')).status, 0);
      const dryU = runInstall(r, ['--uninstall', '--dry-run']);
      assert.equal(dryU.status, 0, dryU.stdout + dryU.stderr);
      assert.match(dryU.stdout, /uninstall.*dry-run/i);
      assert.ok(exists(r, '.claude/settings.json'), '卸载 dry-run 不应删除文件');
      assert.ok(exists(r, '.trail/.install-manifest.json'), '卸载 dry-run 不应删除 manifest');
      assert.match(read(r, '.claude/settings.json'), /trail-hook\.mjs/);
      write(r, '.trail/tasks/keep-me.txt', 'user data\n');
      const u = runInstall(r, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      for (const rel of [
        '.trail/trail.mjs',
        '.trail/hooks/trail-hook.mjs',
        '.trail/lib/hosts.mjs',
        '.trail/lib/hooks.mjs',
        '.trail/.install-manifest.json',
        '.agents/skills/trail-think/SKILL.md',
        '.claude/skills/trail-think/SKILL.md',
        '.claude/rules/trail.md',
        '.claude/settings.json',
        '.codex/hooks.json',
      ]) {
        assert.equal(exists(r, rel), false, `卸载后仍存在 ${rel}`);
      }
      assert.equal(exists(r, '.claude'), false, '空的 .claude 目录应被清掉');
      assert.equal(exists(r, '.codex'), false, '空的 .codex 目录应被清掉');
      assert.equal(exists(r, '.trail/tasks/keep-me.txt'), true);
      assert.equal(exists(r, '.trail/voice.md'), true);
      assert.equal(exists(r, '.trail/INDEX.md'), true);
    } finally {
      cleanup(r);
    }
  }

  // 旧清单没有 hosts 字段：按旧 DSH/ZCode 行为处理（--check/doctor/--uninstall 兼容）。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, ['--dsh', '--zcode']).status, 0);
      const mf = '.trail/.install-manifest.json';
      const m = readJson(r, mf);
      delete m.hosts;
      delete m.hookHosts;
      delete m.hookFiles;
      delete m.createdConfigs;
      delete m.hookAddedEvents;
      delete m.hookAddedVersion;
      delete m.piExtensionsExisted;
      delete m.opencodeTypeAdded;
      delete m.opencodeTypeBaseline;
      delete m.zcodeHooksBaseline;
      delete m.hookHadHooksKey;
      write(r, mf, `${JSON.stringify(m, null, 2)}\n`);
      const chk = runInstall(r, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      assert.match(chk.stdout, /旧清单按 dsh、zcode 兼容/);
      const d = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(d.status, 0, d.stdout + d.stderr);
      assert.match(d.stdout, /已安装宿主 — 旧清单无 hosts 字段：按 dsh、zcode 兼容/);
      assert.match(d.stdout, /doctor 通过/);
      write(r, '.trail/tasks/keep-legacy.txt', 'legacy user data\n');
      const u = runInstall(r, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(r, mf), false);
      assert.equal(exists(r, '.zcode/config.json'), false);
      assert.equal(exists(r, '.zcode/commands/trail-think.md'), false);
      assert.equal(exists(r, '.agents/skills/trail-think/SKILL.md'), false);
      assert.equal(exists(r, '.trail/tasks/keep-legacy.txt'), true);
    } finally {
      cleanup(r);
    }
  }
});

function trailsCount(cfg, needle) {
  return (JSON.stringify(cfg).match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
}

test('AC-2/AC-3 未选宿主、--no-hooks 与 --no-zcode-hooks：只装所选宿主、DSH/Kimi 无项目级 hook', () => {
  // 选全部 9 个有 hook 的新宿主：各自配置/插件/扩展存在，ZCode 不出现。
  {
    const r = makeRepo();
    try {
      const nine = ['claude', 'codex', 'opencode', 'trae', 'codebuddy', 'qoder', 'minimax', 'pi', 'omp'];
      const res = runInstall(r, hostFlags(nine.join(',')));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, [
        'claude-code',
        'codex',
        'opencode',
        'trae',
        'codebuddy',
        'qoder',
        'minimax',
        'pi',
        'omp',
      ]);
      assert.equal(exists(r, '.zcode'), false);
      assert.deepEqual(m.hookHosts, [
        'claude-code',
        'codex',
        'opencode',
        'trae',
        'codebuddy',
        'qoder',
        'minimax',
        'pi',
        'omp',
      ]);
      for (const rel of [
        '.claude/settings.json',
        '.codex/hooks.json',
        '.opencode/plugins/trail/index.js',
        '.opencode/package.json',
        '.trae/hooks.json',
        '.codebuddy/settings.json',
        '.qoder/settings.json',
        '.minimax/hooks.json',
        '.pi/extensions/trail/index.ts',
        '.pi/settings.json',
        '.omp/extensions/trail/index.ts',
      ]) {
        assert.ok(exists(r, rel), `9 宿主矩阵缺 ${rel}`);
      }
      assert.match(read(r, '.opencode/package.json'), /"type":\s*"module"/);
      for (const dir of ['.claude/skills', '.opencode/skills', '.trae/skills', '.codebuddy/skills', '.qoder/skills', '.minimax/skills', '.omp/skills']) {
        assert.ok(exists(r, `${dir}/trail-gotchas/SKILL.md`), `9 宿主矩阵缺 ${dir}`);
      }
      assert.deepEqual(
        m.hookFiles.sort(),
        ['.omp/extensions/trail/index.ts', '.opencode/plugins/trail/index.js', '.pi/extensions/trail/index.ts'].sort(),
      );
      assert.equal(exists(r, '.pi/settings.json'), true);
      assert.equal(exists(r, '.omp/settings.json'), false);
      const chk = runInstall(r, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const doc = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, doc.stdout + doc.stderr);
      for (const name of ['Claude Code', 'Codex', 'OpenCode', 'Trae', 'CodeBuddy', 'Qoder', 'MiniMax Code', 'Pi', 'Oh My Pi（OMP）']) {
        assert.ok(doc.stdout.includes(`已安装宿主 —`) && doc.stdout.includes(name), `doctor 缺宿主 ${name}`);
      }
      assert.match(doc.stdout, /MiniMax Code hooks — SessionStart\(10s\) 已注册在 \.minimax\/hooks\.json/);
      assert.match(doc.stdout, /OpenCode hooks — V2 插件 \.opencode\/plugins\/trail\/index\.js 存在，\.opencode\/package\.json type=module/);
      assert.match(doc.stdout, /Pi hooks — 扩展 \.pi\/extensions\/trail\/index\.ts 与 \.pi\/settings\.json 注册存在/);
    } finally {
      cleanup(r);
    }
  }

  // --no-hooks：只装基础支持（共享技能 + 宿主技能目录/规则），不写任何宿主 hook 配置/插件/扩展。
  {
    const r = makeRepo();
    try {
      const res = runInstall(r, hostFlags('claude,pi,opencode', '--no-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      for (const rel of ['.claude/settings.json', '.pi/settings.json', '.pi/extensions/trail/index.ts', '.opencode/package.json', '.opencode/plugins/trail/index.js']) {
        assert.equal(exists(r, rel), false, `--no-hooks 不应生成 ${rel}`);
      }
      assert.ok(exists(r, '.claude/skills/trail-think/SKILL.md'));
      assert.ok(exists(r, '.claude/rules/trail.md'));
      assert.ok(exists(r, '.opencode/skills/trail-think/SKILL.md'));
      assert.ok(exists(r, '.agents/skills/trail-think/SKILL.md'));
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, ['claude-code', 'opencode', 'pi']);
      assert.deepEqual(m.hookHosts, []);
      assert.deepEqual(m.hookFiles, []);
      assert.match(res.stdout, /Claude Code hooks：disabled/);
      assert.match(res.stdout, /OpenCode hooks：disabled/);
      const chk = runInstall(r, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const doc = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, doc.stdout + doc.stderr);
      assert.match(doc.stdout, /Claude Code hooks — 未启用自动 hook（--no-hooks 或安装时跳过）/);
      assert.match(doc.stdout, /doctor 通过/);
    } finally {
      cleanup(r);
    }
  }

  // 已启用过的 Trail 注册不因 --no-hooks 被删除；--uninstall 仍清理它们。
  {
    const r = makeRepo();
    try {
      assert.equal(runInstall(r, hostFlags('pi,claude')).status, 0);
      const piSettings = read(r, '.pi/settings.json');
      const claudeSettings = read(r, '.claude/settings.json');
      const res = runInstall(r, hostFlags('pi,claude', '--no-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(read(r, '.pi/settings.json'), piSettings);
      assert.equal(read(r, '.claude/settings.json'), claudeSettings);
      assert.ok(exists(r, '.pi/extensions/trail/index.ts'));
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hookHosts, ['claude-code', 'pi']);
      assert.deepEqual(m.hookFiles, ['.pi/extensions/trail/index.ts']);
      const chk = runInstall(r, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const u = runInstall(r, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      for (const rel of ['.pi/extensions/trail/index.ts', '.pi/settings.json', '.pi', '.claude/settings.json']) {
        assert.equal(exists(r, rel), false, `卸载后仍存在 ${rel}`);
      }
    } finally {
      cleanup(r);
    }
  }

  // --no-zcode-hooks 只跳 ZCode；--no-hooks 跳过全部。
  {
    const r = makeRepo();
    try {
      const res = runInstall(r, hostFlags('claude,zcode', '--no-zcode-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(exists(r, '.claude/settings.json'), true);
      assert.equal(trailHandlers(readJson(r, '.claude/settings.json'), 'claude-code').length, 2);
      assert.equal(exists(r, '.zcode/config.json'), false);
      assert.ok(exists(r, '.zcode/commands/trail-think.md'), '--no-zcode-hooks 仍装 ZCode 命令');
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hookHosts, ['claude-code']);
      assert.equal(m.zcodeHooks, false);
      assert.equal(runInstall(r, ['--check']).status, 0);
    } finally {
      cleanup(r);
    }
    const r2 = makeRepo();
    try {
      const res = runInstall(r2, hostFlags('claude,zcode', '--no-hooks'));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(exists(r2, '.claude/settings.json'), false);
      assert.equal(exists(r2, '.zcode/config.json'), false);
      assert.ok(exists(r2, '.zcode/commands/trail-think.md'));
      assert.ok(exists(r2, '.claude/skills/trail-think/SKILL.md'));
      const m = readJson(r2, '.trail/.install-manifest.json');
      assert.deepEqual(m.hookHosts, []);
      assert.equal(m.zcodeHooks, false);
      assert.equal(runInstall(r2, ['--check']).status, 0);
    } finally {
      cleanup(r2);
    }
  }

  // DSH / Kimi Code：基础支持（共享技能 + AGENTS.md），无任何项目级 hook 文件。
  for (const [hostId, name] of [
    ['dsh', 'DSH'],
    ['kimi', 'Kimi Code'],
  ]) {
    const r = makeRepo();
    try {
      const res = runInstall(r, hostFlags(hostId));
      assert.equal(res.status, 0, res.stdout + res.stderr);
      for (const rel of [
        '.zcode',
        '.claude',
        '.codex',
        '.opencode',
        '.trae',
        '.codebuddy',
        '.qoder',
        '.minimax',
        '.pi',
        '.omp',
      ]) {
        assert.equal(exists(r, rel), false, `${hostId} 不应生成 ${rel}`);
      }
      assert.ok(exists(r, '.agents/skills/trail-think/SKILL.md'));
      assert.match(read(r, 'AGENTS.md'), /<!-- TRAIL:START -->/);
      const m = readJson(r, '.trail/.install-manifest.json');
      assert.deepEqual(m.hosts, [hostId]);
      assert.deepEqual(m.hookHosts, []);
      assert.deepEqual(m.hookFiles, []);
      const chk = runInstall(r, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);
      const doc = runTrail(r, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, doc.stdout + doc.stderr);
      assert.match(doc.stdout, new RegExp(`${esc(name)} hooks — 无项目级 hook`));
    } finally {
      cleanup(r);
    }
  }
});

test('AC-5 JSON 事件型宿主：保留用户配置、去重、卸载精确还原、非法 JSON/结构跳过并提示', () => {
  for (const c of JSON_HOST_CASES) {
    const host = getHost(c.id);
    const repo = makeRepo();
    try {
      const userGroup = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo user-start', timeout: 5 }] };
      const original = {
        ...(c.version ? { version: c.version } : {}),
        customKey: 'keep-me',
        env: { USER_FLAG: '1' },
        hooks: {
          SessionStart: [userGroup],
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre', timeout: 5 }] }],
          ...(c.events.UserPromptSubmit ? { UserPromptSubmit: [] } : {}),
          ...(c.id === 'minimax' ? { Stop: [] } : {}),
        },
      };
      write(repo, c.rel, `${JSON.stringify(original, null, 2)}\n`);
      const beforeText = read(repo, c.rel);
      const r = runInstall(repo, hostFlags(c.id));
      assert.equal(r.status, 0, `${c.id} 安装失败：${r.stdout}\n${r.stderr}`);
      const cfg = readJson(repo, c.rel);
      assert.equal(cfg.customKey, 'keep-me', `${c.id} 用户键丢失`);
      assert.deepEqual(cfg.env, { USER_FLAG: '1' }, `${c.id} env 丢失`);
      assert.deepEqual(cfg.hooks.PreToolUse, original.hooks.PreToolUse, `${c.id} 其它事件/用户 hooks 被改动`);
      assert.deepEqual(cfg.hooks.SessionStart[0], userGroup, `${c.id} 用户 SessionStart 组被改动`);
      if (c.events.UserPromptSubmit) {
        assert.deepEqual(cfg.hooks.UserPromptSubmit.filter((g) => !g.hooks?.some((h) => isTrailHookHandler(host, h))), [], `${c.id} 原空 UserPromptSubmit 混入非 Trail 内容`);
      } else {
        assert.equal(cfg.hooks.UserPromptSubmit, undefined, `${c.id} 不应新增未支持事件`);
      }
      if (c.version) assert.equal(cfg.version, c.version, `${c.id} version 应为 ${c.version}`);

      const trail = trailHandlers(cfg, c.id);
      assert.equal(trail.length, Object.keys(c.events).length, `${c.id} Trail handler 数不符`);
      for (const [eventName, spec] of Object.entries(c.events)) {
        const hits = trail.filter((t) => t.event === eventName);
        assert.equal(hits.length, 1, `${c.id}.${eventName} 应恰好 1 个 Trail handler`);
        assert.equal(hits[0].handler.type, 'command');
        assert.equal(hits[0].handler.command, `node .trail/hooks/trail-hook.mjs --host ${c.id}`);
        assert.equal(hits[0].handler.timeout, spec.timeout, `${c.id}.${eventName} timeout`);
        if (spec.matcher) {
          assert.equal(hits[0].group.matcher, spec.matcher, `${c.id}.${eventName} matcher`);
        } else {
          assert.equal(Object.prototype.hasOwnProperty.call(hits[0].group, 'matcher'), false, `${c.id}.${eventName} 不应有 matcher`);
        }
        if (spec.name) assert.equal(hits[0].handler.name, spec.name, `${c.id} handler 名称`);
        else assert.equal(hits[0].handler.name, undefined);
      }
      assert.ok(Object.values(c.events).every((s) => !(s.timeout <= 0 || s.timeout > 15)), `${c.id} timeout 越界`);

      // 重装：不重复注册、文件字节不变。
      const afterFirst = read(repo, c.rel);
      const r2 = runInstall(repo, hostFlags(c.id));
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      assert.equal(read(repo, c.rel), afterFirst, `${c.id} 重装不应再改配置`);
      assert.equal(trailHandlers(readJson(repo, c.rel), c.id).length, Object.keys(c.events).length);

      const chk = runInstall(repo, ['--check']);
      assert.equal(chk.status, 0, chk.stdout + chk.stderr);

      // 卸载：仍保留用户文件与所有用户键；无 Trail 条目，配置内容与原配置一致。
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.ok(exists(repo, c.rel), `${c.id} 用户配置被误删`);
      assert.equal(trailHandlers(readJson(repo, c.rel), c.id).length, 0, `${c.id} 卸载后仍有 Trail 条目`);
      assert.doesNotMatch(read(repo, c.rel), /trail-hook\.mjs/);
      assert.deepEqual(readJson(repo, c.rel), original, `${c.id} 卸载后未还原用户配置`);
      assert.notEqual(beforeText.length, 0);
      assert.ok(!exists(repo, '.trail/hooks/trail-hook.mjs'));
    } finally {
      cleanup(repo);
    }
  }

  // 非法 JSON / 结构不符 / version 冲突：跳过该宿主 hook 并提示，不破坏原文件，基础安装继续成功。
  const invalidCases = [
    {
      id: 'claude-code',
      rel: '.claude/settings.json',
      content: '{ "hooks": [',
      pattern: /不是合法 JSON/,
      rule: '.claude/rules/trail.md',
    },
    {
      id: 'codex',
      rel: '.codex/hooks.json',
      content: `${JSON.stringify({ hooks: { SessionStart: 'not-array' } }, null, 2)}\n`,
      pattern: /结构不符/,
    },
    {
      id: 'trae',
      rel: '.trae/hooks.json',
      content: `${JSON.stringify({ version: 2, hooks: {} }, null, 2)}\n`,
      pattern: /结构不符/,
    },
    {
      id: 'pi',
      rel: '.pi/settings.json',
      content: `${JSON.stringify({ extensions: 'not-array', prompts: ['./prompts'] }, null, 2)}\n`,
      pattern: /结构不符/,
      expectNoPlugin: '.pi/extensions/trail/index.ts',
    },
    {
      id: 'opencode',
      rel: '.opencode/package.json',
      content: `${JSON.stringify({ name: 'keep-oc', type: 'commonjs' }, null, 2)}\n`,
      pattern: /type/,
      expectNoPlugin: '.opencode/plugins/trail/index.js',
    },
    {
      id: 'opencode',
      rel: '.opencode/package.json',
      content: '{ not json',
      pattern: /不是合法 JSON/,
      expectNoPlugin: '.opencode/plugins/trail/index.js',
    },
  ];
  for (const c of invalidCases) {
    const repo = makeRepo();
    try {
      write(repo, c.rel, c.content);
      const r = runInstall(repo, hostFlags(c.id));
      assert.equal(r.status, 0, `${c.id} 配置损坏时基础安装应成功：${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, c.pattern, `${c.id} 应提示非法/结构不符`);
      assert.match(r.stdout, /跳过/);
      assert.equal(read(repo, c.rel), c.content, `${c.id} 原配置被改动`);
      assert.ok(exists(repo, '.agents/skills/trail-think/SKILL.md'));
      assert.ok(exists(repo, '.claude/skills/trail-think/SKILL.md') || c.id !== 'claude-code');
      if (c.rule) assert.ok(exists(repo, c.rule));
      if (c.expectNoPlugin) assert.equal(exists(repo, c.expectNoPlugin), false, `${c.id} 应跳过插件/扩展文件`);
      const m = readJson(repo, '.trail/.install-manifest.json');
      assert.ok(!m.hookHosts.includes(c.id), `${c.id} 跳过 hook 后不应登记 hookHosts`);
      assert.ok(!m.hookFiles.includes(c.expectNoPlugin || ''));
      const chk = runInstall(repo, ['--check'], { allowFail: true });
      assert.equal(chk.status, 0, `${c.id} --check 应仍通过：${chk.stdout}\n${chk.stderr}`);
      const doc = runTrail(repo, ['doctor'], { allowFail: true });
      assert.equal(doc.status, 0, `${c.id} doctor 不应 fail：${doc.stdout}\n${doc.stderr}`);
    } finally {
      cleanup(repo);
    }
  }
});

test('AC-3/AC-5 Pi/OMP/OpenCode：设置合并与还原、扩展注册跳过、同名文件冲突不覆盖', () => {
  // Pi：保留 prompts/其它扩展，重复安装不重复，卸载精确还原。
  {
    const repo = makeRepo();
    try {
      const original = {
        theme: 'dark',
        prompts: ['./prompts'],
        extensions: ['./extensions/other/index.ts'],
      };
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('pi'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const expected = { ...original, extensions: [...original.extensions, PI_EXTENSION_ENTRY] };
      assert.deepEqual(readJson(repo, '.pi/settings.json'), expected);
      const ext = '.pi/extensions/trail/index.ts';
      assert.equal(read(repo, ext), read(KIT, '.trail/hook-templates/pi/index.ts'));
      assert.equal(readJson(repo, '.trail/.install-manifest.json').piExtensionsExisted, true);
      assert.equal(runInstall(repo, hostFlags('pi')).status, 0);
      assert.deepEqual(readJson(repo, '.pi/settings.json'), expected);
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(repo, ext), false);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // Pi：已有空 extensions 数组时也精确还原为 []。
  {
    const repo = makeRepo();
    try {
      const original = { extensions: [], prompts: ['./prompts'] };
      write(repo, '.pi/settings.json', `${JSON.stringify(original, null, 2)}\n`);
      assert.equal(runInstall(repo, hostFlags('pi')).status, 0);
      assert.deepEqual(readJson(repo, '.pi/settings.json'), { ...original, extensions: [PI_EXTENSION_ENTRY] });
      assert.equal(runInstall(repo, ['--uninstall']).status, 0);
      assert.ok(exists(repo, '.pi/settings.json'));
      assert.deepEqual(readJson(repo, '.pi/settings.json'), original);
    } finally {
      cleanup(repo);
    }
  }

  // OMP：自动发现扩展；已存在的同名受管文件不静默覆盖；--force 才覆盖。
  {
    const repo = makeRepo();
    try {
      write(repo, '.omp/extensions/trail/index.ts', '// user custom trail extension\n');
      write(repo, '.omp/extensions/other/keep.ts', 'export default 1;\n');
      let r = runInstall(repo, hostFlags('omp'), { allowFail: true });
      assert.equal(r.status, 1, '同名受管文件冲突应非 0');
      assert.match(r.stdout, /冲突 1/);
      assert.equal(read(repo, '.omp/extensions/trail/index.ts'), '// user custom trail extension\n');
      assert.equal(exists(repo, '.omp/skills/trail-think/SKILL.md'), true);
      r = runInstall(repo, hostFlags('omp', '--force'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(read(repo, '.omp/extensions/trail/index.ts'), read(KIT, '.trail/hook-templates/omp/index.ts'));
      assert.equal(read(repo, '.omp/extensions/other/keep.ts'), 'export default 1;\n');
      assert.equal(runInstall(repo, ['--check']).status, 0);
      r = runInstall(repo, ['--uninstall']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(exists(repo, '.omp/extensions/trail/index.ts'), false);
      assert.equal(read(repo, '.omp/extensions/other/keep.ts'), 'export default 1;\n');
    } finally {
      cleanup(repo);
    }
  }

  // OpenCode：已有 package.json 只补 type=module，保留其它键；卸载恢复；新建的 package 卸载时删除。
  {
    const repo = makeRepo();
    try {
      const original = { name: 'fixture-oc', dependencies: { foo: '1.0.0' }, custom: { keep: true } };
      write(repo, '.opencode/package.json', `${JSON.stringify(original, null, 2)}\n`);
      const r = runInstall(repo, hostFlags('opencode'));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(readJson(repo, '.opencode/package.json'), { ...original, type: 'module' });
      const plugin = '.opencode/plugins/trail/index.js';
      assert.equal(read(repo, plugin), read(KIT, '.trail/hook-templates/opencode/index.js'));
      assert.equal(readJson(repo, '.trail/.install-manifest.json').opencodeTypeAdded, true);
      assert.equal(runInstall(repo, hostFlags('opencode')).status, 0);
      assert.deepEqual(readJson(repo, '.opencode/package.json'), { ...original, type: 'module' });
      assert.equal(runInstall(repo, ['--check']).status, 0);
      const u = runInstall(repo, ['--uninstall']);
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.equal(exists(repo, plugin), false);
      assert.ok(exists(repo, '.opencode/package.json'));
      assert.deepEqual(readJson(repo, '.opencode/package.json'), original);
    } finally {
      cleanup(repo);
    }
  }
  {
    const repo = makeRepo();
    try {
      assert.equal(runInstall(repo, hostFlags('opencode')).status, 0);
      assert.deepEqual(readJson(repo, '.opencode/package.json'), { type: 'module' });
      assert.equal(readJson(repo, '.trail/.install-manifest.json').opencodeTypeAdded, true);
      assert.equal(runInstall(repo, ['--uninstall']).status, 0);
      assert.equal(exists(repo, '.opencode/package.json'), false);
      assert.equal(exists(repo, '.opencode/plugins/trail/index.js'), false);
      assert.equal(exists(repo, '.opencode'), false);
    } finally {
      cleanup(repo);
    }
  }

  // 用户已有的同名技能/自定义技能不被静默覆盖；卸载保留用户文件。
  {
    const repo = makeRepo();
    try {
      write(repo, '.claude/skills/trail-think/SKILL.md', '# 我的 trail-think 定制\n');
      write(repo, '.claude/skills/my-custom/SKILL.md', '# my skill\n');
      const r = runInstall(repo, hostFlags('claude'), { allowFail: true });
      assert.equal(r.status, 1);
      assert.match(r.stdout, /冲突 1/);
      assert.equal(read(repo, '.claude/skills/trail-think/SKILL.md'), '# 我的 trail-think 定制\n');
      assert.equal(read(repo, '.claude/skills/my-custom/SKILL.md'), '# my skill\n');
      assert.ok(exists(repo, '.claude/skills/trail-gotchas/SKILL.md'));
      const u = runInstall(repo, ['--uninstall'], { allowFail: true });
      assert.equal(u.status, 0, u.stdout + u.stderr);
      assert.match(u.stdout, /keep\s+\.claude\/skills\/trail-think\/SKILL\.md（被改过/);
      assert.equal(read(repo, '.claude/skills/trail-think/SKILL.md'), '# 我的 trail-think 定制\n');
      assert.equal(read(repo, '.claude/skills/my-custom/SKILL.md'), '# my skill\n');
      assert.equal(exists(repo, '.claude/skills/trail-gotchas/SKILL.md'), false);
    } finally {
      cleanup(repo);
    }
  }
});
