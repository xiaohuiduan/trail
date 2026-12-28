/**
 * Trail Panel 只读页面渲染（自包含 HTML/CSS/JS，无外部依赖、无 CDN）。
 * 所有来自任务记录的文本进入 HTML 前必须经过 escapeHtml；嵌入 JSON 额外转义 < > & 与行分隔符，
 * 避免标题里的 </script> 或 HTML 片段被执行/注入。前端渲染同样只用 esc() 拼 HTML 或 textContent。
 */

const PALETTE = ['#2563eb', '#7c3aed', '#0d9488', '#d97706', '#db2777', '#475569'];
const RUNNING_STATES = ['running', 'check', 'review', 'finish'];
const TABS = [
  ['all', '全部'],
  ['running', '运行中'],
  ['review', '待评审'],
  ['check', '待检查'],
  ['finish', '可收尾'],
  ['wait', '等待批准'],
  ['blocked', '阻塞'],
  ['think', '准备简报'],
  ['done', '已完成'],
];

export function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

export function safeEmbeddedJson(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function repoColor(repoPath) {
  const s = String(repoPath || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function stateBadgeHtml(task) {
  const colors = {
    think: 'gray',
    wait: 'amber',
    running: 'blue',
    check: 'violet',
    review: 'violet',
    finish: 'green',
    blocked: 'red',
    done: 'gray',
  };
  const label = task.stateLabel || task.state || '';
  return `<span class="badge ${colors[task.state] || 'gray'}">${escapeHtml(label)}</span>`;
}

function gateMark(gate, label) {
  const ok = gate ? gate.ok : null;
  const icon = ok === true ? '✓' : ok === false ? '!' : '–';
  const cls = ok === true ? 'gate-ok' : ok === false ? 'gate-warn' : 'gate-na';
  const text = gate && gate.text ? gate.text : '未记录';
  return `<span class="gate ${cls}" title="${escapeHtml(`${label}：${text}`)}">${icon}</span>`;
}

function tabMatch(tab, task) {
  if (tab === 'all') return true;
  if (tab === 'running') return RUNNING_STATES.includes(task.state);
  return task.state === tab;
}

function cardsHtml(data) {
  const s = data.summary || {};
  const cards = [
    ['all', '全部任务', s.total || 0, `${s.active || 0} 活跃 · ${s.archived || 0} 已完成`],
    ['running', '运行中', s.running || 0, '实现 / 检查 / 评审 / 收尾'],
    ['wait', '等待批准', s.wait || 0, '需你确认范围'],
    ['blocked', '阻塞', s.blocked || 0, '需你解除阻塞'],
    ['done', '已完成', s.archived || 0, '归档任务'],
  ];
  return cards
    .map(([key, label, num, sub]) => (
      `<button type="button" class="card" data-tab="${key}">` +
      `<div class="card-label">${escapeHtml(label)}</div>` +
      `<div class="card-num">${escapeHtml(String(num))}</div>` +
      `<div class="card-sub">${escapeHtml(sub)}</div></button>`
    ))
    .join('');
}

function tabsHtml(data) {
  const tasks = data.tasks || [];
  return TABS.map(([key, label]) => {
    const count = tasks.filter((t) => tabMatch(key, t)).length;
    return `<button type="button" class="tab" data-tab="${key}" role="tab">${escapeHtml(label)}<span class="cnt">${count}</span></button>`;
  }).join('');
}

function repoOptionsHtml(data) {
  const seen = new Set();
  const opts = [];
  for (const t of data.tasks || []) {
    if (seen.has(t.repoPath)) continue;
    seen.add(t.repoPath);
    opts.push(`<option value="${escapeHtml(t.repoPath)}">${escapeHtml(t.repo)}</option>`);
  }
  return `<option value="">全部</option>${opts.join('')}`;
}

function rowHtml(task, index) {
  return (
    `<tr tabindex="0" data-index="${index}">` +
    `<td><div class="t-title">${escapeHtml(task.title)}</div><div class="t-id">${escapeHtml(task.id)}</div></td>` +
    `<td class="hide-md"><div class="t-repo"><span class="repo-dot" style="background:${repoColor(task.repoPath)}"></span>${escapeHtml(task.repo)}` +
    `${task.workspace && task.workspace !== '.' ? `<div class="t-id">${escapeHtml(task.workspace)}</div>` : ''}</div></td>` +
    `<td>${stateBadgeHtml(task)}</td>` +
    `<td><span class="badge outline">${escapeHtml(task.tier)}</span></td>` +
    `<td class="gate-cell hide-md">${gateMark(task.check, '检查')}${gateMark(task.review, '评审')}${gateMark(task.evidence, '验证证据')}</td>` +
    `<td><span class="next-text">${escapeHtml(task.nextText || (task.next && task.next.label) || '')}</span></td>` +
    `</tr>`
  );
}

function noticesHtml(data) {
  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  const skipped = Array.isArray(data.skipped) ? data.skipped : [];
  if (warnings.length === 0 && skipped.length === 0) return '';
  const items = warnings.map((w) => `<li>${escapeHtml(w)}</li>`);
  for (const s of skipped.slice(0, 12)) {
    items.push(`<li>跳过 ${escapeHtml(s.path)}：${escapeHtml(s.reason)}</li>`);
  }
  if (skipped.length > 12) items.push(`<li>另有 ${skipped.length - 12} 条损坏/无法读取的任务条目已跳过（见 --json 的 skipped）。</li>`);
  return `<div class="notice" id="notices"><strong>读取提示</strong><ul>${items.join('')}</ul></div>`;
}

function emptyHtml(data) {
  const noTasks = !data.tasks || data.tasks.length === 0;
  if (noTasks) {
    return '<strong>还没有任务</strong>运行 <code>trail new</code> 创建任务；跨仓库请用 <code>--repos</code> 或 <code>--all-repos</code>。';
  }
  return '<strong>没有符合条件的任务</strong>换个筛选条件，或清空搜索关键词。';
}

function htmlDocument(data) {
  const connected = (data.repos || []).filter((r) => r.available).length;
  const rows = (data.tasks || []).map((t, i) => rowHtml(t, i)).join('');
  const hasTasks = (data.tasks || []).length > 0;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trail Panel · 任务面板</title>
<style>
  :root {
    --bg: #f5f6f8;
    --surface: #ffffff;
    --surface-2: #fafbfc;
    --border: #e5e7eb;
    --border-strong: #d1d5db;
    --text: #111827;
    --text-2: #4b5563;
    --text-3: #9ca3af;
    --accent: #2563eb;
    --accent-soft: #eff6ff;
    --green: #15803d;
    --green-soft: #f0fdf4;
    --amber: #b45309;
    --amber-soft: #fffbeb;
    --violet: #6d28d9;
    --violet-soft: #f5f3ff;
    --red: #b91c1c;
    --red-soft: #fef2f2;
    --slate-soft: #f1f5f9;
    --radius: 10px;
    --shadow: 0 1px 2px rgba(16,24,40,.06), 0 1px 3px rgba(16,24,40,.08);
    --font: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
    --mono: "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.55 var(--font); }
  button, input, select { font: inherit; }
  code { font-family: var(--mono); font-size: 12px; }

  .topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 14px 28px; background: var(--surface); border-bottom: 1px solid var(--border);
    position: sticky; top: 0; z-index: 10;
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 650; font-size: 15px; letter-spacing: .1px; flex-wrap: wrap; }
  .brand-logo {
    width: 28px; height: 28px; border-radius: 8px; background: #111827; color: #fff;
    display: grid; place-items: center; font-size: 14px; font-weight: 700;
  }
  .brand-sub { color: var(--text-3); font-weight: 400; font-size: 13px; }
  .top-actions { display: flex; align-items: center; gap: 8px; }
  .chip-meta {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
    background: var(--slate-soft); color: var(--text-2); font-size: 12px; white-space: nowrap;
  }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #22c55e; display: inline-block; }
  .btn {
    border: 1px solid var(--border-strong); background: var(--surface); color: var(--text);
    padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 13px;
  }
  .btn:hover { background: var(--surface-2); }
  .btn:disabled { opacity: .6; cursor: default; }
  .btn:focus-visible, .tab:focus-visible, select:focus-visible, input:focus-visible, tr:focus-visible, .card:focus-visible, .icon-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  main { max-width: 1280px; margin: 0 auto; padding: 24px 28px 64px; }
  .page-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
  h1 { font-size: 22px; margin: 0; font-weight: 650; letter-spacing: .2px; }
  .page-desc { color: var(--text-2); margin: 4px 0 0; font-size: 13px; }
  .page-tag { color: var(--accent); font-size: 12px; font-weight: 600; background: var(--accent-soft); padding: 3px 8px; border-radius: 6px; white-space: nowrap; }

  .cards { display: grid; grid-template-columns: repeat(5, minmax(0,1fr)); gap: 12px; margin-bottom: 20px; }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 14px 16px; box-shadow: var(--shadow); cursor: pointer; text-align: left;
    transition: border-color .12s, box-shadow .12s;
  }
  .card:hover { border-color: var(--border-strong); }
  .card.active { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(37,99,235,.12); }
  .card-label { color: var(--text-2); font-size: 12px; display: flex; align-items: center; gap: 6px; }
  .card-num { font-size: 26px; font-weight: 650; letter-spacing: -.5px; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .card-sub { color: var(--text-3); font-size: 12px; margin-top: 2px; }

  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 12px; }
  .tabs { display: inline-flex; flex-wrap: wrap; background: var(--slate-soft); border-radius: 9px; padding: 3px; gap: 2px; }
  .tab {
    border: 0; background: transparent; padding: 5px 12px; border-radius: 7px; cursor: pointer;
    color: var(--text-2); font-size: 13px; white-space: nowrap;
  }
  .tab.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow); font-weight: 600; }
  .tab .cnt { color: var(--text-3); font-size: 11px; margin-left: 4px; font-variant-numeric: tabular-nums; }
  .tab.active .cnt { color: var(--text-2); }
  .filters { display: flex; gap: 8px; margin-left: auto; align-items: center; flex-wrap: wrap; }
  select, input[type="search"] {
    border: 1px solid var(--border-strong); background: var(--surface); color: var(--text);
    border-radius: 8px; padding: 6px 10px; font-size: 13px; min-width: 120px;
  }
  input[type="search"] { min-width: 200px; }
  .filter-label { color: var(--text-3); font-size: 12px; }

  .notice {
    background: var(--amber-soft); border: 1px solid #fde68a; color: #78350f;
    border-radius: var(--radius); padding: 10px 14px; margin-bottom: 12px; font-size: 12.5px;
  }
  .notice strong { display: block; margin-bottom: 2px; }
  .notice ul { margin: 4px 0 0; padding-left: 18px; word-break: break-word; }

  .table-wrap { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; box-shadow: var(--shadow); }
  table { width: 100%; border-collapse: collapse; }
  th {
    text-align: left; font-size: 12px; font-weight: 600; color: var(--text-2);
    background: var(--surface-2); border-bottom: 1px solid var(--border); padding: 9px 14px; white-space: nowrap;
  }
  td { padding: 11px 14px; border-bottom: 1px solid #f0f1f3; vertical-align: middle; }
  tbody tr { cursor: pointer; }
  tbody tr:hover { background: #f9fafb; }
  tbody tr:last-child td { border-bottom: 0; }
  .t-title { font-weight: 600; color: var(--text); word-break: break-word; }
  .t-id { color: var(--text-3); font-family: var(--mono); font-size: 11.5px; margin-top: 2px; word-break: break-word; }
  .t-repo { display: flex; align-items: center; gap: 6px; color: var(--text-2); font-size: 13px; flex-wrap: wrap; }
  .t-repo .t-id { width: 100%; margin-left: 14px; }
  .repo-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }

  .badge {
    display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px;
    font-size: 12px; font-weight: 500; white-space: nowrap;
  }
  .badge.gray { background: var(--slate-soft); color: var(--text-2); }
  .badge.blue { background: var(--accent-soft); color: var(--accent); }
  .badge.amber { background: var(--amber-soft); color: var(--amber); }
  .badge.violet { background: var(--violet-soft); color: var(--violet); }
  .badge.green { background: var(--green-soft); color: var(--green); }
  .badge.red { background: var(--red-soft); color: var(--red); }
  .badge.outline { background: transparent; border: 1px solid var(--border-strong); color: var(--text-2); }

  .gate-cell { white-space: nowrap; }
  .gate { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; margin-right: 6px; }
  .gate-ok { color: var(--green); }
  .gate-warn { color: var(--amber); }
  .gate-bad { color: var(--red); }
  .gate-na { color: var(--text-3); }
  .next-text { color: var(--text-2); font-size: 13px; }
  .muted { color: var(--text-3); }

  .overlay {
    position: fixed; inset: 0; background: rgba(17,24,39,.32); opacity: 0; pointer-events: none;
    transition: opacity .16s; z-index: 30;
  }
  .overlay.open { opacity: 1; pointer-events: auto; }
  .drawer {
    position: fixed; top: 0; right: 0; height: 100%; width: min(520px, 92vw); background: var(--surface);
    border-left: 1px solid var(--border); box-shadow: -8px 0 24px rgba(16,24,40,.12);
    transform: translateX(100%); transition: transform .2s ease; z-index: 31; display: flex; flex-direction: column;
  }
  .drawer.open { transform: translateX(0); }
  .drawer-head { padding: 20px 22px 14px; border-bottom: 1px solid var(--border); }
  .drawer-head-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .drawer-title { font-size: 17px; font-weight: 650; margin: 0; line-height: 1.4; word-break: break-word; }
  .drawer-id { color: var(--text-3); font-family: var(--mono); font-size: 12px; margin-top: 4px; word-break: break-word; }
  .icon-btn { border: 0; background: transparent; color: var(--text-2); font-size: 20px; cursor: pointer; padding: 2px 6px; border-radius: 6px; }
  .icon-btn:hover { background: var(--slate-soft); }
  .drawer-body { padding: 18px 22px 22px; overflow-y: auto; }
  .meta-grid { display: grid; grid-template-columns: 90px 1fr; row-gap: 10px; column-gap: 12px; margin: 0 0 18px; font-size: 13px; }
  .meta-grid dt { color: var(--text-3); }
  .meta-grid dd { margin: 0; color: var(--text); word-break: break-word; }
  .drawer h3 { font-size: 13px; color: var(--text-2); margin: 0 0 8px; font-weight: 600; }
  .gate-cards { display: grid; gap: 8px; margin-bottom: 18px; }
  .gate-card {
    display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: 9px;
    border: 1px solid var(--border); background: var(--surface-2);
  }
  .gate-card .gicon { width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font-size: 12px; flex: none; margin-top: 1px; }
  .gate-card.ok .gicon { background: var(--green-soft); color: var(--green); }
  .gate-card.warn .gicon { background: var(--amber-soft); color: var(--amber); }
  .gate-card.bad .gicon { background: var(--red-soft); color: var(--red); }
  .gate-card.na .gicon { background: var(--slate-soft); color: var(--text-3); }
  .gate-card .gtitle { font-size: 13px; font-weight: 600; word-break: break-word; }
  .gate-card .gdesc { font-size: 12.5px; color: var(--text-2); margin-top: 1px; word-break: break-word; }
  .gate-card .gnotes { font-size: 12px; color: var(--text-3); margin-top: 4px; }
  .gate-card .gerrors { margin: 6px 0 0; padding-left: 18px; color: var(--amber); font-size: 12px; word-break: break-word; }
  .gate-card .gerrors li { margin: 2px 0; }
  .next-box { background: var(--accent-soft); border: 1px solid #dbeafe; border-radius: 9px; padding: 10px 12px; margin-bottom: 18px; }
  .next-box .nlabel { font-size: 11.5px; color: var(--accent); font-weight: 600; margin-bottom: 2px; }
  .next-box .ntext { font-size: 13px; color: #1e3a8a; word-break: break-word; }
  .drawer-foot { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--border); color: var(--text-3); font-size: 12px; }
  .empty { padding: 42px 20px; text-align: center; color: var(--text-3); }
  .empty strong { display: block; color: var(--text-2); margin-bottom: 4px; font-weight: 600; }

  @media (max-width: 1020px) {
    .cards { grid-template-columns: repeat(3, minmax(0,1fr)); }
    .hide-md { display: none; }
  }
  @media (max-width: 760px) {
    .topbar { padding: 12px 16px; flex-wrap: wrap; }
    main { padding: 18px 16px 48px; }
    .page-head { flex-wrap: wrap; }
    .cards { grid-template-columns: repeat(2, minmax(0,1fr)); }
    .filters { margin-left: 0; width: 100%; }
    input[type="search"] { flex: 1; min-width: 140px; }
    .table-wrap { overflow-x: auto; }
    table { min-width: 760px; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="brand-logo" aria-hidden="true">T</span>
    <span>Trail Panel</span>
    <span class="brand-sub">任务面板 · 只读</span>
  </div>
  <div class="top-actions">
    <span class="chip-meta"><span class="dot"></span>${connected} 个仓库已连接</span>
    <button type="button" class="btn" id="refreshBtn" title="重新读取任务数据（只读）">刷新</button>
  </div>
</header>

<main>
  <div class="page-head">
    <div>
      <h1>全部任务</h1>
      <p class="page-desc">汇总已登记仓库的活跃任务与归档任务；状态与门禁口径同 <code>trail next</code>。</p>
    </div>
    <span class="page-tag">只读 · 实时读取</span>
  </div>

  <div id="notices">${noticesHtml(data)}</div>
  <section class="cards" id="cards" aria-label="状态汇总">${cardsHtml(data)}</section>

  <div class="toolbar">
    <div class="tabs" id="tabs" role="tablist" aria-label="按状态筛选">${tabsHtml(data)}</div>
    <div class="filters">
      <label class="filter-label" for="repoFilter">仓库</label>
      <select id="repoFilter">${repoOptionsHtml(data)}</select>
      <label class="filter-label" for="tierFilter">档位</label>
      <select id="tierFilter">
        <option value="">全部</option>
        <option value="deep">deep</option>
        <option value="standard">standard</option>
        <option value="quick">quick</option>
      </select>
      <input type="search" id="search" placeholder="搜索标题或 ID…" aria-label="搜索任务">
    </div>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th style="width:34%">任务</th>
          <th class="hide-md">仓库</th>
          <th>状态</th>
          <th>档位</th>
          <th class="hide-md">门禁</th>
          <th>下一步</th>
        </tr>
      </thead>
      <tbody id="taskRows">${rows}</tbody>
    </table>
    <div class="empty" id="emptyState"${hasTasks ? ' hidden' : ''}>${emptyHtml(data)}</div>
  </div>
</main>

<div class="overlay" id="overlay"></div>
<aside class="drawer" id="drawer" role="dialog" aria-modal="true" aria-labelledby="drawerTitle" tabindex="-1">
  <div class="drawer-head">
    <div class="drawer-head-row">
      <div>
        <h2 class="drawer-title" id="drawerTitle"></h2>
        <div class="drawer-id" id="drawerId"></div>
      </div>
      <button type="button" class="icon-btn" id="drawerClose" aria-label="关闭详情">×</button>
    </div>
  </div>
  <div class="drawer-body" id="drawerBody"></div>
</aside>

<script type="application/json" id="panel-data">${safeEmbeddedJson(data)}</script>
<script>
(function () {
  'use strict';
  var dataEl = document.getElementById('panel-data');
  var initial = JSON.parse(dataEl.textContent);
  var ui = { data: initial, tab: 'all', repo: '', tier: '', search: '', selectedKey: null, returnFocus: null };
  var RUNNING = ['running', 'check', 'review', 'finish'];
  var TABS = [['all', '全部'], ['running', '运行中'], ['review', '待评审'], ['check', '待检查'], ['finish', '可收尾'], ['wait', '等待批准'], ['blocked', '阻塞'], ['think', '准备简报'], ['done', '已完成']];
  var PALETTE = ['#2563eb', '#7c3aed', '#0d9488', '#d97706', '#db2777', '#475569'];
  var COLORS = { think: 'gray', wait: 'amber', running: 'blue', check: 'violet', review: 'violet', finish: 'green', blocked: 'red', done: 'gray' };
  var els = {
    cards: document.getElementById('cards'),
    tabs: document.getElementById('tabs'),
    repoFilter: document.getElementById('repoFilter'),
    tierFilter: document.getElementById('tierFilter'),
    search: document.getElementById('search'),
    rows: document.getElementById('taskRows'),
    empty: document.getElementById('emptyState'),
    notices: document.getElementById('notices'),
    overlay: document.getElementById('overlay'),
    drawer: document.getElementById('drawer'),
    drawerTitle: document.getElementById('drawerTitle'),
    drawerId: document.getElementById('drawerId'),
    drawerBody: document.getElementById('drawerBody'),
    drawerClose: document.getElementById('drawerClose'),
    refreshBtn: document.getElementById('refreshBtn')
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function repoColor(repoPath) {
    var s = String(repoPath || '');
    var h = 0;
    for (var i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }
  function tabMatch(tab, t) {
    if (tab === 'all') return true;
    if (tab === 'running') return RUNNING.indexOf(t.state) !== -1;
    return t.state === tab;
  }
  function matchFilters(t) {
    if (!tabMatch(ui.tab, t)) return false;
    if (ui.repo && t.repoPath !== ui.repo) return false;
    if (ui.tier && t.tier !== ui.tier) return false;
    if (ui.search) {
      var q = ui.search.toLowerCase();
      if (String(t.title || '').toLowerCase().indexOf(q) === -1 && String(t.id || '').toLowerCase().indexOf(q) === -1) return false;
    }
    return true;
  }
  function stateBadge(t) {
    return '<span class="badge ' + (COLORS[t.state] || 'gray') + '">' + esc(t.stateLabel || t.state) + '</span>';
  }
  function gateMark(g, label) {
    var ok = g ? g.ok : null;
    var icon = ok === true ? '✓' : ok === false ? '!' : '–';
    var cls = ok === true ? 'gate-ok' : ok === false ? 'gate-warn' : 'gate-na';
    var text = g && g.text ? g.text : '未记录';
    return '<span class="gate ' + cls + '" title="' + esc(label + '：' + text) + '">' + icon + '</span>';
  }
  function renderCards() {
    var s = ui.data.summary || {};
    var cards = [
      ['all', '全部任务', s.total || 0, (s.active || 0) + ' 活跃 · ' + (s.archived || 0) + ' 已完成'],
      ['running', '运行中', s.running || 0, '实现 / 检查 / 评审 / 收尾'],
      ['wait', '等待批准', s.wait || 0, '需你确认范围'],
      ['blocked', '阻塞', s.blocked || 0, '需你解除阻塞'],
      ['done', '已完成', s.archived || 0, '归档任务']
    ];
    var activeCard = ui.tab === 'all' ? 'all' : ui.tab === 'wait' ? 'wait' : ui.tab === 'blocked' ? 'blocked' : (RUNNING.indexOf(ui.tab) !== -1 ? 'running' : 'done');
    els.cards.innerHTML = cards.map(function (c) {
      return '<button type="button" class="card' + (activeCard === c[0] ? ' active' : '') + '" data-tab="' + c[0] + '">' +
        '<div class="card-label">' + esc(c[1]) + '</div>' +
        '<div class="card-num">' + esc(String(c[2])) + '</div>' +
        '<div class="card-sub">' + esc(c[3]) + '</div></button>';
    }).join('');
  }
  function renderTabs() {
    var tasks = ui.data.tasks || [];
    var activeRunning = RUNNING.indexOf(ui.tab) !== -1;
    els.tabs.innerHTML = TABS.map(function (x) {
      var key = x[0];
      var count = tasks.filter(function (t) { return tabMatch(key, t); }).length;
      var active = key === ui.tab || (key === 'running' && activeRunning);
      return '<button type="button" class="tab' + (active ? ' active' : '') + '" data-tab="' + key + '" role="tab">' + esc(x[1]) + '<span class="cnt">' + count + '</span></button>';
    }).join('');
  }
  function renderRepoOptions() {
    var seen = {};
    var opts = [];
    (ui.data.tasks || []).forEach(function (t) {
      if (seen[t.repoPath]) return;
      seen[t.repoPath] = true;
      opts.push('<option value="' + esc(t.repoPath) + '">' + esc(t.repo) + '</option>');
    });
    if (ui.repo && !seen[ui.repo]) ui.repo = '';
    els.repoFilter.innerHTML = '<option value="">全部</option>' + opts.join('');
    els.repoFilter.value = ui.repo;
    els.tierFilter.value = ui.tier;
    els.search.value = ui.search;
  }
  function renderRows() {
    var tasks = ui.data.tasks || [];
    var list = [];
    tasks.forEach(function (t, i) { if (matchFilters(t)) list.push([t, i]); });
    els.rows.innerHTML = list.map(function (pair) {
      var t = pair[0];
      var i = pair[1];
      return '<tr tabindex="0" data-index="' + i + '">' +
        '<td><div class="t-title">' + esc(t.title) + '</div><div class="t-id">' + esc(t.id) + '</div></td>' +
        '<td class="hide-md"><div class="t-repo"><span class="repo-dot" style="background:' + repoColor(t.repoPath) + '"></span>' + esc(t.repo) +
        (t.workspace && t.workspace !== '.' ? '<div class="t-id">' + esc(t.workspace) + '</div>' : '') + '</div></td>' +
        '<td>' + stateBadge(t) + '</td>' +
        '<td><span class="badge outline">' + esc(t.tier) + '</span></td>' +
        '<td class="gate-cell hide-md">' + gateMark(t.check, '检查') + gateMark(t.review, '评审') + gateMark(t.evidence, '验证证据') + '</td>' +
        '<td><span class="next-text">' + esc(t.nextText || (t.next && t.next.label) || '') + '</span></td></tr>';
    }).join('');
    var noTasks = tasks.length === 0;
    els.empty.hidden = list.length !== 0;
    els.empty.innerHTML = noTasks
      ? '<strong>还没有任务</strong>运行 <code>trail new</code> 创建任务；跨仓库请用 <code>--repos</code> 或 <code>--all-repos</code>。'
      : '<strong>没有符合条件的任务</strong>换个筛选条件，或清空搜索关键词。';
  }
  function renderNotices() {
    var warnings = Array.isArray(ui.data.warnings) ? ui.data.warnings : [];
    var skipped = Array.isArray(ui.data.skipped) ? ui.data.skipped : [];
    if (warnings.length === 0 && skipped.length === 0) {
      els.notices.innerHTML = '';
      return;
    }
    var items = warnings.map(function (w) { return '<li>' + esc(w) + '</li>'; });
    skipped.slice(0, 12).forEach(function (s) {
      items.push('<li>跳过 ' + esc(s.path) + '：' + esc(s.reason) + '</li>');
    });
    if (skipped.length > 12) items.push('<li>另有 ' + (skipped.length - 12) + ' 条损坏/无法读取的任务条目已跳过（见 --json 的 skipped）。</li>');
    els.notices.innerHTML = '<div class="notice"><strong>读取提示</strong><ul>' + items.join('') + '</ul></div>';
  }
  function renderAll() {
    renderCards();
    renderTabs();
    renderRepoOptions();
    renderRows();
    renderNotices();
  }

  function gateCard(title, g, desc) {
    var ok = g ? g.ok : null;
    var icon = ok === true ? '✓' : ok === false ? '!' : '–';
    var cls = ok === true ? 'ok' : ok === false ? 'warn' : 'na';
    var text = g && g.text ? g.text : '未记录';
    var extra = '';
    if (g) {
      if (g.freshness === 'unchecked') extra += '<div class="gnotes">未计算该工作区的当前代码指纹；只核对存档证据与任务记录。</div>';
      if (g.freshness === 'archived') extra += '<div class="gnotes">存档快照：按收尾时的记录展示，不重算当前工作树。</div>';
      if (Array.isArray(g.notes) && g.notes.length) {
        extra += '<div class="gnotes">' + g.notes.map(function (n) { return esc(n); }).join('；') + '</div>';
      }
      if (Array.isArray(g.errors) && g.errors.length) {
        extra += '<ul class="gerrors">' + g.errors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>';
      }
    }
    return '<div class="gate-card ' + cls + '"><span class="gicon">' + icon + '</span><div>' +
      '<div class="gtitle">' + esc(title) + ' · ' + esc(text) + '</div>' +
      '<div class="gdesc">' + esc(desc) + '</div>' + extra + '</div></div>';
  }
  function approvedHtml(t) {
    var a = t.approved || {};
    if (a.at) {
      var s = a.ok === false ? '已记录批准，但当前范围不一致' : '已批准';
      var out = esc(s) + ' · ' + esc(a.at);
      if (a.note) out += '<div class="muted">' + esc(a.note) + '</div>';
      if (Array.isArray(a.errors) && a.errors.length) {
        out += '<div class="muted">' + a.errors.map(function (e) { return esc(e); }).join('；') + '</div>';
      }
      return out;
    }
    return t.status === 'archived' ? '未记录（旧归档没有批准字段）' : '尚未批准';
  }
  function openDrawer(index) {
    var t = (ui.data.tasks || [])[index];
    if (!t) return;
    ui.selectedKey = t.dirKey || String(index);
    ui.returnFocus = document.activeElement;
    els.drawerTitle.textContent = t.title;
    els.drawerId.textContent = t.id;
    var meta = [
      ['仓库', '<span class="repo-dot" style="display:inline-block;margin-right:6px;background:' + repoColor(t.repoPath) + '"></span>' + esc(t.repo) +
        ' <span class="muted">· ' + esc(t.repoPath) + '</span>'],
      ['工作区', esc(t.workspace || '.') + ' <span class="muted">· ' + esc(t.workspacePath) + '</span>' +
        (t.isCurrentWorkspace ? '' : ' <span class="muted">（未核对当前工作树指纹）</span>')],
      ['档位 / 阶段', '<span class="badge outline">' + esc(t.tier) + '</span> <span class="badge gray">' + esc(t.stage) + '</span>'],
      ['状态', stateBadge(t)],
      ['批准', approvedHtml(t)],
      ['创建 / 归档', '创建 ' + esc(t.created || '—') + ' · ' + (t.status === 'archived' ? '归档 ' + esc(t.finishedAt || '—') : '进行中')]
    ];
    var next = t.next || {};
    var html = '<dl class="meta-grid">' + meta.map(function (r) {
      return '<dt>' + esc(r[0]) + '</dt><dd>' + r[1] + '</dd>';
    }).join('') + '</dl>' +
      '<div class="next-box"><div class="nlabel">下一步 · ' + esc(next.label || t.nextText || '') + '</div><div class="ntext">' + esc(next.reason || '') + '</div></div>' +
      '<h3>门禁与证据</h3><div class="gate-cards">' +
      gateCard('检查', t.check, '检查报告是否完成并绑定当前范围与证据') +
      gateCard('评审', t.review, '独立评审结论与回执是否匹配当前目标') +
      gateCard('验证证据', t.evidence, '最新验证证据是否通过并绑定当前代码') +
      '</div>' +
      '<div class="drawer-foot">面板只读：不修改任务记录、证据或 journal。数据口径同 <code>trail next</code>；归档任务展示收尾时的最终结果。</div>';
    els.drawerBody.innerHTML = html;
    els.overlay.classList.add('open');
    els.drawer.classList.add('open');
    els.drawer.focus();
  }
  function closeDrawer() {
    if (!els.drawer.classList.contains('open')) return;
    els.overlay.classList.remove('open');
    els.drawer.classList.remove('open');
    if (ui.returnFocus && typeof ui.returnFocus.focus === 'function') {
      try { ui.returnFocus.focus(); } catch (e) { /* ignore */ }
    }
    ui.returnFocus = null;
  }
  function refresh() {
    els.refreshBtn.disabled = true;
    els.refreshBtn.textContent = '读取中…';
    fetch(window.location.href, { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (text) {
        var doc = new DOMParser().parseFromString(text, 'text/html');
        var node = doc.getElementById('panel-data');
        if (!node) throw new Error('返回页面缺少 panel-data');
        ui.data = JSON.parse(node.textContent);
        ui.selectedKey = null;
        closeDrawer();
        renderAll();
        els.refreshBtn.textContent = '刷新';
        els.refreshBtn.title = '重新读取任务数据（只读）';
      })
      .catch(function (err) {
        els.refreshBtn.textContent = '刷新失败';
        els.refreshBtn.title = '刷新失败：' + String(err && err.message ? err.message : err);
      })
      .then(function () {
        els.refreshBtn.disabled = false;
      });
  }

  els.cards.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-tab]');
    if (!btn) return;
    ui.tab = btn.getAttribute('data-tab');
    renderAll();
  });
  els.tabs.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-tab]');
    if (!btn) return;
    ui.tab = btn.getAttribute('data-tab');
    renderAll();
  });
  els.rows.addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-index]');
    if (tr) openDrawer(Number(tr.getAttribute('data-index')));
  });
  els.rows.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var tr = e.target.closest('tr[data-index]');
    if (!tr) return;
    e.preventDefault();
    openDrawer(Number(tr.getAttribute('data-index')));
  });
  els.repoFilter.addEventListener('change', function () { ui.repo = els.repoFilter.value; renderRows(); });
  els.tierFilter.addEventListener('change', function () { ui.tier = els.tierFilter.value; renderRows(); });
  els.search.addEventListener('input', function () { ui.search = els.search.value.trim(); renderRows(); });
  els.drawerClose.addEventListener('click', closeDrawer);
  els.overlay.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDrawer(); });
  els.refreshBtn.addEventListener('click', refresh);

  renderAll();
})();
</script>
</body>
</html>
`;
}

export function renderPanelHtml(data) {
  return htmlDocument(data);
}
