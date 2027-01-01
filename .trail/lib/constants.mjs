// 版本展示不再使用硬编码常量：本地 CLI 的 --version / --help / doctor 由 version.mjs
// 从 package.json（自举仓库）或 .install-manifest.json 的 kitVersion（安装项目）读取；
// 读不到时显示「版本未知」。这里保留常量只为兼容旧引用，值必须与 package.json 同步。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

function syncedVersion() {
  try {
    const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    return JSON.parse(fs.readFileSync(pkg, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION = syncedVersion();

export const TIERS = ['quick', 'standard', 'deep'];
export const TASK_TIERS = ['standard', 'deep'];
export const STAGES = ['think', 'build', 'check', 'finish'];

export const DEFAULT_KNOWLEDGE_PATHS = [
  'docs',
  '.trellis/spec',
  '.trellis/research',
  '.trellis/workspace',
  'README.md',
];

export const DEFAULT_REVIEW_CONFIG = {
  // auto：Deep 必做；Standard 超阈值/命中风险路径必做；Quick 跳过。
  mode: 'auto', // auto | always | off
  standardFileThreshold: 8,
  riskPatterns: [
    '(^|/)sql/',
    '\\.sql$',
    '(^|/)auth',
    '(^|/)security',
    '(^|/)migration',
    'controller',
    '(^|/)permissions?',
    'bootstrap[^/]*\\.properties$',
    '(^|/)pom\\.xml$',
    '^\\.trail/lib/',
    '^\\.trail/trail\\.mjs$',
    '^\\.trail/zcode-hook\\.mjs$',
    '^install\\.mjs$',
    '^\\.agents/skills/',
  ],
};

export const DEFAULT_CONFIG = {
  version: 1,
  language: 'zh-CN',
  defaultTier: 'standard',
  commit: true,
  checks: [],
  knowledgePaths: [...DEFAULT_KNOWLEDGE_PATHS],
  review: { ...DEFAULT_REVIEW_CONFIG, riskPatterns: [...DEFAULT_REVIEW_CONFIG.riskPatterns] },
};

export const PLACEHOLDER_MARK = 'trail:placeholder';
export const JOURNALS_DIR = 'journal';
