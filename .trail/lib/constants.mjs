export const VERSION = '0.1.0';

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
