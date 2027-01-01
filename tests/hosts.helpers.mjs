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

export const SKILL_NAMES = [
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

export const JSON_HOST_CASES = [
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

export function readJson(repo, relPath) {
  return JSON.parse(read(repo, relPath));
}

export function esc(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function trailHandlers(cfg, hostId) {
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

export function trailsCount(cfg, needle) {
  return (JSON.stringify(cfg).match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
}
