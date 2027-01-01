import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 本地 CLI 展示版本（--version / --help 标题 / doctor 标题）的唯一来源。
 *
 * 两个布局：
 * - 自举仓库（本仓库源码）：`.trail/lib/` 在包内，包根有 package.json（且不是装到别处的
 *   Trail 项目）：读 package.json 的 version。
 * - 安装后的项目：`.trail/lib/` 是项目的一部分，包根有 `.trail/.install-manifest.json`：
 *   读清单的 kitVersion，代表这个项目实际安装的模板版本。
 * 读不到或字段无效时返回 null，由调用方显示「未知版本」；不再用硬编码 0.1.0 兜底，避免漂移。
 *
 * 不缓存结果，便于测试与升级后的同进程检查。
 */

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const TRAIL_DIR = path.dirname(LIB_DIR);
const PROJECT_ROOT = path.dirname(TRAIL_DIR);
const PKG_ROOT = path.resolve(TRAIL_DIR, '..');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function cleanVersion(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v ? v : null;
}

function manifestVersion(root) {
  const m = readJson(path.join(root, '.trail', '.install-manifest.json'));
  return m ? cleanVersion(m.kitVersion) : null;
}

/**
 * 解析本地 CLI 展示版本。返回 { version, source, root }：
 * source 为 'package.json' | 'install-manifest.json' | 'unknown'。
 * 自举仓库（存在 package.json 且 .trail 在包内）优先用 package.json；
 * 其余项目用安装清单 kitVersion；都没有时 version 为 null。
 */
export function resolveLocalVersion({ libDir = LIB_DIR, projectRoot = PROJECT_ROOT } = {}) {
  const pkgRoot = path.resolve(libDir, '..', '..');
  const pkgFile = path.join(pkgRoot, 'package.json');
  const pkg = readJson(pkgFile);
  const trailer = path.join(pkgRoot, '.trail');
  // 自举仓库：包根就是 Trail 自己的包（名字或 bin 入口匹配），且 .trail 在包内。
  // 安装后的项目也可能有自己的 package.json，但它不是 Trail 包，必须走安装清单。
  const isTrailPackage = Boolean(pkg && (pkg.name === '@trail-workflow/trail' || (pkg.bin && pkg.bin.trail === 'bin/trail.mjs')));
  const bootstrapped = Boolean(isTrailPackage && path.resolve(trailer) === path.resolve(libDir, '..'));
  if (bootstrapped) {
    const v = cleanVersion(pkg.version);
    if (v) return { version: v, source: 'package.json', root: pkgRoot };
  }
  // 安装后的项目：清单在项目根 .trail/.install-manifest.json。
  for (const root of [...new Set([projectRoot, pkgRoot])]) {
    const v = manifestVersion(root);
    if (v) return { version: v, source: 'install-manifest.json', root };
  }
  return { version: null, source: 'unknown', root: projectRoot };
}

/** 展示用版本字符串：读不到时明确写「版本未知」，不编造数字。 */
export function localVersion() {
  return resolveLocalVersion().version || '版本未知';
}

/** 带来源的展示片段，用于 doctor/help 的说明性文字（不含括号）。 */
export function localVersionLabel() {
  const r = resolveLocalVersion();
  if (!r.version) return '版本未知（没有可读的 package.json 或 .install-manifest.json 版本）';
  return `${r.version}（来自 ${r.source}）`;
}
