/**
 * FolderPilot dashboard script.
 * - Loads real status from the server on startup.
 * - Keeps status live via SSE and shows a disconnected state when needed.
 * - Handles folders, rules, log, demo lab, and the run/undo actions.
 */
(() => {
  'use strict';

  // ---------- small helpers ----------
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const state = {
    paused: true,
    watching: 0,
    connected: false,
    folders: [],
    rules: [],
    log: [],
    stats: { filesToday: 0, totalOrganized: 0, activeRules: 0, foldersWatched: 0, categories: { Documents: 0, Images: 0, Videos: 0, Archives: 0, Installers: 0, Other: 0 } },
    page: 'dashboard',
    sound: localStorage.getItem('folderpilot-sound') === '1',
    preview: null
  };

  function fmtTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '-';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function fmtDateTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '-';
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function relPath(p) {
    const s = String(p || '').replace(/\\/g, '/');
    return s || '.';
  }
  function catClass(cat) {
    const safe = ['Documents', 'Images', 'Videos', 'Archives', 'Installers', 'Other'].includes(cat) ? cat : 'Other';
    return 'cat-' + safe;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = { error: text || 'Unexpected server response.' }; }
    if (!res.ok) {
      const message = (data && data.error) || ('Request failed (' + res.status + ')');
      throw new Error(message);
    }
    return data;
  }

  // ---------- toast ----------
  function showToast(message, type = 'info') {
    const container = $('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'toast toast--' + type;
    el.innerHTML = '<div class="toast-msg">' + esc(message) + '</div><button class="toast-close" aria-label="Dismiss">×</button>';
    container.appendChild(el);
    const remove = () => { el.classList.add('leaving'); setTimeout(() => el.remove(), 180); };
    el.querySelector('.toast-close').addEventListener('click', remove);
    setTimeout(remove, 3800);
    if (state.sound && (type === 'success' || type === 'error')) playBeep(type === 'success');
  }

  function playBeep(ok) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = ok ? 740 : 220;
      g.gain.value = 0.03;
      o.connect(g); g.connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + 0.08);
      setTimeout(() => ctx.close(), 200);
    } catch (_) { /* sound is optional */ }
  }

  // ---------- status pill (real state) ----------
  function updateStatusUI() {
    const pill = $('status-pill');
    const dot = $('status-dot');
    const text = $('status-text');
    const sub = $('status-sub');
    const mobilePill = $('mobile-status-pill');
    const mobileDot = $('mobile-status-dot');
    const mobileText = $('mobile-status-text');
    const btn = $('btn-toggle-pause');
    const btnText = $('pause-btn-text');
    const btnIcon = $('pause-btn-icon');
    // Top hero status (dashboard header)
    const topPill = $('top-status-pill');
    const topDot = $('top-status-dot');
    const topText = $('top-status-text');
    const topSub = $('top-status-sub');
    const topBtn = $('btn-top-pause');
    const topBtnText = $('top-pause-text');
    const topBtnIcon = $('top-pause-icon');

    let label = 'Paused';
    let subLabel = 'Watching is paused';
    let on = false;
    let disconnected = false;

    if (!state.connected) {
      label = 'Disconnected - retrying...';
      subLabel = 'Check that FolderPilot is running';
      disconnected = true;
      on = false;
    } else if (state.paused) {
      label = 'Paused';
      subLabel = state.folders.length ? 'Autopilot is paused' : 'Add a folder to begin';
      on = false;
    } else {
      // Autopilot is on (not paused) - show ON state clearly.
      label = 'Autopilot ON';
      const n = state.watching || 0;
      subLabel = n === 0 ? 'Ready - add a folder to watch' : ('Watching ' + n + ' folder' + (n === 1 ? '' : 's'));
      on = true;
    }

    if (text) text.textContent = label;
    if (sub) sub.textContent = subLabel;
    if (dot) {
      dot.classList.toggle('on', on);
      dot.classList.toggle('disconnected', disconnected);
      dot.style.background = disconnected ? '#F87171' : (on ? '' : '');
      dot.style.boxShadow = disconnected ? '0 0 0 3px rgba(248,113,113,0.18), 0 0 14px rgba(248,113,113,0.45)' : '';
    }
    if (pill) {
      pill.classList.toggle('is-on', on);
      pill.classList.toggle('is-disconnected', disconnected);
    }
    if (mobileDot) {
      mobileDot.classList.toggle('on', on);
      mobileDot.style.background = disconnected ? '#F87171' : (on ? '#34D399' : '#64748B');
      mobileDot.style.boxShadow = disconnected ? '0 0 0 3px rgba(248,113,113,0.18)' : '';
    }
    if (mobileText) mobileText.textContent = disconnected ? 'Disconnected' : label;
    if (mobilePill) mobilePill.title = disconnected ? 'Disconnected - retrying...' : label;

    if (btnText) btnText.textContent = state.paused ? 'Resume Autopilot' : 'Pause Autopilot';
    if (btnIcon) {
      btnIcon.innerHTML = state.paused
        ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5l11 7-11 7z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="6" y="5" width="3" height="14" rx="1"/><rect x="13" y="5" width="3" height="14" rx="1"/></svg>';
    }
    if (btn) btn.disabled = !state.connected;

    // Mirror status in the top dashboard header.
    if (topText) topText.textContent = label;
    if (topSub) topSub.textContent = subLabel;
    if (topDot) {
      topDot.classList.toggle('on', on);
      topDot.style.background = disconnected ? '#F87171' : (on ? '#34D399' : '#64748B');
      topDot.style.boxShadow = disconnected ? '0 0 0 3px rgba(248,113,113,0.18), 0 0 14px rgba(248,113,113,0.45)' : (on ? '0 0 0 3px rgba(52,211,153,0.18), 0 0 16px rgba(52,211,153,0.55)' : '');
    }
    if (topPill) { topPill.classList.toggle('is-on', on); topPill.classList.toggle('is-disconnected', disconnected); }
    if (topBtnText) topBtnText.textContent = state.paused ? 'Resume Autopilot' : 'Pause Autopilot';
    if (topBtnIcon) topBtnIcon.innerHTML = btnIcon ? btnIcon.innerHTML : '';
    if (topBtn) topBtn.disabled = !state.connected;
  }

  // ---------- navigation ----------
  function showPage(name) {
    state.page = name;
    $$('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + name));
    $$('.nav-item[data-page]').forEach((btn) => btn.classList.toggle('active', btn.dataset.page === name));
    const sidebar = $('sidebar');
    const backdrop = $('sidebar-backdrop');
    if (sidebar) sidebar.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
    const menuBtn = $('btn-menu');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    if (name === 'log') renderLog();
    if (name === 'rules') renderRules();
    if (name === 'folders') renderFolders();
  }

  function setupNav() {
    $$('.nav-item[data-page]').forEach((btn) => {
      btn.addEventListener('click', () => showPage(btn.dataset.page));
    });
    const menuBtn = $('btn-menu');
    const sidebar = $('sidebar');
    const backdrop = $('sidebar-backdrop');
    const closeMenu = () => { sidebar.classList.remove('open'); backdrop.classList.remove('open'); menuBtn.setAttribute('aria-expanded', 'false'); };
    if (menuBtn) menuBtn.addEventListener('click', () => {
      const open = sidebar.classList.toggle('open');
      backdrop.classList.toggle('open', open);
      menuBtn.setAttribute('aria-expanded', String(open));
    });
    if (backdrop) backdrop.addEventListener('click', closeMenu);
  }

  // ---------- stats + chart ----------
  function animateCount(el, to) {
    if (!el) return;
    const target = Number(to) || 0;
    const start = Number(el.dataset.value || '0');
    if (start === target) { el.textContent = String(target); return; }
    const duration = 500;
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const ease = 1 - Math.pow(1 - p, 3);
      const val = Math.round(start + (target - start) * ease);
      el.textContent = String(val);
      if (p < 1) requestAnimationFrame(step);
      else el.dataset.value = String(target);
    };
    requestAnimationFrame(step);
  }

  function renderStats() {
    const s = state.stats || {};
    animateCount($('stat-today'), s.filesToday || 0);
    animateCount($('stat-total'), s.totalOrganized || 0);
    animateCount($('stat-rules'), s.activeRules || 0);
    animateCount($('stat-folders'), s.foldersWatched || 0);
    $('nav-rules-count').textContent = String(state.rules.length);
    $('nav-folders-count').textContent = String(state.folders.length);
    renderChart();
  }

  function renderChart() {
    const cats = (state.stats && state.stats.categories) || {};
    const items = [
      { name: 'Documents', value: cats.Documents || 0, color: '#60A5FA' },
      { name: 'Images', value: cats.Images || 0, color: '#F472B6' },
      { name: 'Videos', value: cats.Videos || 0, color: '#A78BFA' },
      { name: 'Archives', value: cats.Archives || 0, color: '#FBBF24' },
      { name: 'Installers', value: cats.Installers || 0, color: '#FB923C' },
      { name: 'Other', value: cats.Other || 0, color: '#94A3B8' }
    ];
    const total = items.reduce((a, b) => a + b.value, 0);
    const center = $('chart-total');
    if (center) center.textContent = String(total);

    const legend = $('chart-legend');
    if (legend) {
      legend.innerHTML = items.map((it) => (
        '<div class="legend-item">' +
          '<span class="legend-dot" style="background:' + it.color + '"></span>' +
          '<span class="legend-name">' + it.name + '</span>' +
          '<span class="legend-value">' + it.value + '</span>' +
        '</div>'
      )).join('');
    }

    const canvas = $('category-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const size = 320;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const cx = size / 2;
    const cy = size / 2;
    const radius = 126;
    const inner = 78;
    const startBase = -Math.PI / 2;

    // track
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.arc(cx, cy, inner, Math.PI * 2, 0, true);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fill();

    if (total === 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.arc(cx, cy, inner, Math.PI * 2, 0, true);
      ctx.closePath();
      ctx.strokeStyle = 'rgba(120,160,255,0.18)';
      ctx.lineWidth = 1;
      ctx.stroke();
      return;
    }

    let angle = startBase;
    items.forEach((it) => {
      if (!it.value) return;
      const slice = (it.value / total) * Math.PI * 2;
      const end = angle + slice;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, angle, end);
      ctx.arc(cx, cy, inner, end, angle, true);
      ctx.closePath();
      ctx.fillStyle = it.color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(7,11,22,0.9)';
      ctx.lineWidth = 2;
      ctx.stroke();
      angle = end;
    });
  }

  // ---------- feed ----------
  function feedRowHtml(entry, isNew) {
    const status = entry.undone ? 'undone' : (entry.status || 'failed');
    const statusLabel = entry.undone ? 'Undone' : (status === 'success' ? 'Success' : status === 'blocked' ? 'Blocked' : 'Failed');
    const canUndo = entry.status === 'success' && !entry.undone && entry.action !== 'copy';
    const toText = entry.action === 'copy' ? (relPath(entry.toRel) + ' (copy)') : relPath(entry.toRel);
    const fly = isNew ? '<span class="file-fly" aria-hidden="true">📄→📁</span>' : '';
    return (
      '<div class="feed-item' + (isNew ? ' is-new' : '') + '" data-id="' + esc(entry.id) + '">' +
        '<div class="feed-badge-col"><span class="type-badge ' + catClass(entry.category) + '">' + esc(entry.category || 'Other') + '</span></div>' +
        '<div class="feed-main">' +
          '<div class="feed-title" title="' + esc(entry.fileName) + '">' + fly + esc(entry.fileName) + '</div>' +
          '<div class="feed-meta">' +
            '<span class="feed-rule">' + esc(entry.ruleName || 'Rule') + '</span>' +
            '<span class="feed-arrow" aria-hidden="true">→</span>' +
            '<span class="feed-dest" title="' + esc(toText) + '">' + esc(toText) + '</span>' +
          '</div>' +
          (entry.reason && status !== 'success' ? '<div class="feed-reason">' + esc(entry.reason) + '</div>' : '') +
        '</div>' +
        '<div class="feed-right">' +
          '<span class="status-pill-mini ' + esc(status) + '">' + esc(statusLabel) + '</span>' +
          '<span class="feed-time">' + esc(fmtTime(entry.timestamp)) + '</span>' +
          (canUndo ? '<button class="btn btn-ghost btn-sm feed-undo" data-undo-id="' + esc(entry.id) + '">Undo</button>' : '') +
        '</div>' +
      '</div>'
    );
  }

  function renderFeed() {
    const list = $('feed-list');
    const empty = $('feed-empty');
    if (!list) return;
    const items = state.log.slice(0, 30);
    list.querySelectorAll('.feed-item').forEach((n) => n.remove());
    if (items.length === 0) {
      if (empty) empty.style.display = '';
      return;
    }
    if (empty) empty.style.display = 'none';
    list.insertAdjacentHTML('beforeend', items.map((e) => feedRowHtml(e, false)).join(''));
  }

  function prependFeed(entry) {
    const list = $('feed-list');
    const empty = $('feed-empty');
    if (!list) return;
    if (empty) empty.style.display = 'none';
    // avoid duplicate
    const existing = list.querySelector('[data-id="' + CSS.escape(entry.id) + '"]');
    if (existing) existing.remove();
    list.insertAdjacentHTML('afterbegin', feedRowHtml(entry, true));
    // keep list bounded
    const rows = list.querySelectorAll('.feed-item');
    for (let i = 30; i < rows.length; i += 1) rows[i].remove();
  }

  function updateFeedEntry(entry) {
    const list = $('feed-list');
    if (!list) return;
    const node = list.querySelector('[data-id="' + CSS.escape(entry.id) + '"]');
    if (node) node.outerHTML = feedRowHtml(entry, false);
  }

  // ---------- folders ----------
  function renderFolders() {
    const list = $('folders-list');
    const empty = $('folders-empty');
    if (!list) return;
    if (!state.folders.length) {
      list.innerHTML = '';
      if (empty) empty.style.display = '';
      return;
    }
    if (empty) empty.style.display = 'none';
    list.innerHTML = state.folders.map((f) => {
      return (
        '<article class="folder-card card" data-folder-id="' + esc(f.id) + '">' +
          '<div class="folder-card-top">' +
            '<div class="folder-card-main">' +
              '<div class="folder-icon" aria-hidden="true">📁</div>' +
              '<div class="folder-card-text">' +
                '<div class="folder-name" title="' + esc(f.name) + '">' + esc(f.name) + '</div>' +
                '<div class="folder-path mono" title="' + esc(f.path) + '">' + esc(f.path) + '</div>' +
              '</div>' +
            '</div>' +
            '<span class="scope-badge" title="FolderPilot only works inside this folder"><span class="scope-lock">🔒</span> Scope: only this folder</span>' +
          '</div>' +
          '<div class="folder-card-controls">' +
            '<label class="toggle-row">' +
              '<span class="toggle-row-label">Watching</span>' +
              '<span class="switch"><input type="checkbox" class="folder-enabled" data-folder-id="' + esc(f.id) + '"' + (f.enabled ? ' checked' : '') + '><span class="switch-slider"></span></span>' +
            '</label>' +
            '<label class="toggle-row">' +
              '<span class="toggle-row-label">Include sub-folders</span>' +
              '<span class="switch"><input type="checkbox" class="folder-subfolders" data-folder-id="' + esc(f.id) + '"' + (f.includeSubfolders ? ' checked' : '') + '><span class="switch-slider"></span></span>' +
            '</label>' +
          '</div>' +
          '<div class="folder-card-actions">' +
            '<button class="btn btn-ghost btn-sm folder-run" data-folder-id="' + esc(f.id) + '">Run now (dry run)</button>' +
            '<button class="btn btn-ghost btn-sm danger-hover folder-remove" data-folder-id="' + esc(f.id) + '">Remove</button>' +
          '</div>' +
        '</article>'
      );
    }).join('');
  }

  // ---------- log table ----------
  function renderLog() {
    const tbody = $('log-table-body');
    const empty = $('log-empty');
    if (!tbody) return;
    const q = ($('log-search').value || '').trim().toLowerCase();
    const ruleFilter = $('log-filter-rule').value || 'all';
    const statusFilter = $('log-filter-status').value || 'all';

    const rows = state.log.filter((e) => {
      if (ruleFilter !== 'all' && e.ruleId !== ruleFilter) return false;
      const s = e.undone ? 'undone' : e.status;
      if (statusFilter !== 'all' && s !== statusFilter) return false;
      if (q) {
        const hay = [e.fileName, e.ruleName, e.fromRel, e.toRel, e.reason, e.folderName].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!rows.length) {
      tbody.innerHTML = '';
      if (empty) empty.style.display = '';
      return;
    }
    if (empty) empty.style.display = 'none';
    tbody.innerHTML = rows.map((e) => {
      const status = e.undone ? 'undone' : e.status;
      const statusLabel = e.undone ? 'Undone' : (status === 'success' ? 'Success' : status === 'blocked' ? 'Blocked' : 'Failed');
      const canUndo = e.status === 'success' && !e.undone && e.action !== 'copy';
      return (
        '<tr>' +
          '<td class="mono">' + esc(fmtDateTime(e.timestamp)) + '</td>' +
          '<td class="mono file-cell" title="' + esc(e.fileName) + '">' + esc(e.fileName) + '</td>' +
          '<td>' + esc(e.ruleName || '-') + '</td>' +
          '<td class="mono path-cell" title="' + esc(relPath(e.fromRel)) + '">' + esc(relPath(e.fromRel)) + '</td>' +
          '<td class="mono path-cell" title="' + esc(relPath(e.toRel)) + '">' + esc(relPath(e.toRel)) + '</td>' +
          '<td><span class="status-pill-mini ' + esc(status) + '">' + esc(statusLabel) + '</span>' + (e.reason && status !== 'success' ? '<div class="row-reason">' + esc(e.reason) + '</div>' : '') + '</td>' +
          '<td>' + (canUndo ? '<button class="btn btn-ghost btn-sm" data-undo-id="' + esc(e.id) + '">Undo</button>' : '<span class="muted">-</span>') + '</td>' +
        '</tr>'
      );
    }).join('');
  }

  function refreshLogFilterOptions() {
    const sel = $('log-filter-rule');
    if (!sel) return;
    const current = sel.value || 'all';
    const seen = new Map();
    state.log.forEach((e) => { if (e.ruleId && e.ruleName) seen.set(e.ruleId, e.ruleName); });
    sel.innerHTML = '<option value="all">All rules</option>' +
      Array.from(seen.entries()).map(([id, name]) => '<option value="' + esc(id) + '">' + esc(name) + '</option>').join('');
    if (Array.from(seen.keys()).includes(current) || current === 'all') sel.value = current;
  }

  // ---------- modals ----------
  function openModal(modal) {
    if (!modal) return;
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
  }
  function closeModal(modal) {
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }

  function confirmDialog({ eyebrow, title, message, detail, okText, danger }) {
    return new Promise((resolve) => {
      const modal = $('confirm-modal');
      $('confirm-modal-eyebrow').textContent = eyebrow || 'Confirm';
      $('confirm-modal-title').textContent = title || 'Are you sure?';
      $('confirm-modal-message').textContent = message || '';
      $('confirm-modal-detail').textContent = detail || '';
      $('confirm-modal-detail').style.display = detail ? '' : 'none';
      const okBtn = $('confirm-modal-ok');
      okBtn.textContent = okText || 'Confirm';
      okBtn.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
      openModal(modal);

      const cleanup = (val) => {
        closeModal(modal);
        okBtn.removeEventListener('click', onOk);
        $('confirm-modal-cancel').removeEventListener('click', onCancel);
        $('confirm-modal-backdrop').removeEventListener('click', onCancel);
        resolve(val);
      };
      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      okBtn.addEventListener('click', onOk);
      $('confirm-modal-cancel').addEventListener('click', onCancel);
      $('confirm-modal-backdrop').addEventListener('click', onCancel);
    });
  }

  // ---------- preview / run now ----------
  async function openRunPreview(targetType, targetId) {
    try {
      const data = await api('/api/run/preview', { method: 'POST', body: JSON.stringify({ targetType, targetId }) });
      state.preview = { targetType, targetId, rows: data.rows || [], summary: data.summary || {} };
      renderPreviewModal();
      openModal($('preview-modal'));
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderPreviewModal() {
    const p = state.preview;
    if (!p) return;
    const summary = p.summary || {};
    $('preview-summary').innerHTML =
      '<div class="preview-pill"><span class="preview-pill-num">' + (summary.matched || 0) + '</span> file(s) will be changed</div>' +
      '<div class="preview-pill muted">Scanned: ' + (summary.files || 0) + '</div>' +
      (summary.skipped ? '<div class="preview-pill muted">Skipped: ' + summary.skipped + '</div>' : '') +
      (summary.blocked ? '<div class="preview-pill warn">Blocked: ' + summary.blocked + '</div>' : '') +
      (summary.truncated ? '<div class="preview-pill warn">Scan limit reached (first 2500 files)</div>' : '');

    const tbody = $('preview-table-body');
    const empty = $('preview-empty');
    if (!p.rows.length) {
      tbody.innerHTML = '';
      empty.style.display = '';
      $('preview-modal-run').disabled = true;
    } else {
      empty.style.display = 'none';
      $('preview-modal-run').disabled = false;
      tbody.innerHTML = p.rows.map((r) => (
        '<tr>' +
          '<td class="mono file-cell" title="' + esc(r.file) + '">' + esc(r.fileName || r.file) + '</td>' +
          '<td>' + esc(r.ruleName) + '</td>' +
          '<td>' + esc(r.action) + '</td>' +
          '<td class="mono path-cell" title="' + esc(r.destination) + '">' + esc(r.destination) + '</td>' +
        '</tr>'
      )).join('');
    }
  }

  async function executePreviewRun() {
    const p = state.preview;
    if (!p) return;
    const btn = $('preview-modal-run');
    btn.disabled = true;
    btn.textContent = 'Running...';
    try {
      const data = await api('/api/run/execute', { method: 'POST', body: JSON.stringify({ targetType: p.targetType, targetId: p.targetId }) });
      closeModal($('preview-modal'));
      const s = data.summary || {};
      const msg = 'Run complete: ' + (s.success || 0) + ' succeeded, ' + (s.failed || 0) + ' failed, ' + (s.blocked || 0) + ' blocked.';
      showToast(msg, (s.failed || s.blocked) ? 'info' : 'success');
      await loadLog();
      await loadStatus();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Confirm and run';
    }
  }

  // ---------- undo ----------
  async function undoEntry(id) {
    try {
      const data = await api('/api/log/' + encodeURIComponent(id) + '/undo', { method: 'POST' });
      if (data && data.entry) {
        upsertLogEntry(data.entry);
        renderFeed();
        renderLog();
        await loadStatus();
        showToast('Action undone.', 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function upsertLogEntry(entry) {
    const idx = state.log.findIndex((e) => e.id === entry.id);
    if (idx >= 0) state.log[idx] = entry;
    else state.log.unshift(entry);
  }

  // ---------- demo lab ----------
  function renderDemoActivity(items) {
    const box = $('demo-activity');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="empty-state compact"><div class="empty-icon">🎬</div><div class="empty-title">Ready for a demo</div><div class="empty-text">Click "Create demo folder", then "Drop test files".</div></div>';
      return;
    }
    box.innerHTML = '<ul class="demo-activity-list">' + items.map((it) => '<li class="demo-activity-item"><span class="demo-activity-dot"></span><span class="mono">' + esc(it) + '</span></li>').join('') + '</ul>';
  }

  async function demoCreate() {
    try {
      const data = await api('/api/demo/create', { method: 'POST' });
      const p = data && data.path ? data.path : 'demo-watch';
      $('demo-path-display').textContent = p;
      showToast('Demo folder is ready. Only this folder will be used.', 'success');
      await loadFolders();
      await loadRules();
      await loadStatus();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function demoDrop() {
    try {
      const data = await api('/api/demo/drop', { method: 'POST' });
      showToast('Dropping ' + (data.scheduled || 6) + ' demo files (one per second)...', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function demoClean() {
    const ok = await confirmDialog({
      eyebrow: 'Clean demo',
      title: 'Clean the demo folder?',
      message: 'This removes files inside the demo-watch folder only.',
      detail: 'No other folder is touched.',
      okText: 'Clean demo',
      danger: true
    });
    if (!ok) return;
    try {
      await api('/api/demo/clean', { method: 'POST' });
      demoEvents.length = 0;
      renderDemoActivity([]);
      showToast('Demo folder cleaned.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ---------- event wiring ----------
  function setupEvents() {
    // nav
    setupNav();

    // pause/resume
    $('btn-toggle-pause').addEventListener('click', async () => {
      try {
        const data = await api('/api/pause', { method: 'POST', body: JSON.stringify({ paused: !state.paused }) });
        state.paused = Boolean(data.paused);
        state.watching = Number(data.watching || 0);
        if (data.stats) state.stats = data.stats;
        state.connected = true;
        updateStatusUI(); renderStats();
      } catch (err) { showToast(err.message, 'error'); }
    });

    // onboarding
    $('btn-onboarding-add-folder').addEventListener('click', () => { showPage('folders'); $('folder-path-input').focus(); });
    $('btn-onboarding-demo').addEventListener('click', () => showPage('demo'));
    $('btn-onboarding-dismiss').addEventListener('click', () => { $('onboarding-card').style.display = 'none'; localStorage.setItem('folderpilot-onboarded', '1'); });
    if (localStorage.getItem('folderpilot-onboarded') === '1') $('onboarding-card').style.display = 'none';

    // refresh
    $('btn-refresh-dashboard').addEventListener('click', async () => {
      try { await loadAll(); showToast('Dashboard refreshed.', 'info'); } catch (err) { showToast(err.message, 'error'); }
    });

    // folder add
    $('btn-add-folder').addEventListener('click', addFolderFlow);
    $('folder-path-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addFolderFlow(); } });

    // folder list actions
    $('folders-list').addEventListener('click', (e) => {
      const run = e.target.closest('.folder-run');
      if (run) return void openRunPreview('folder', run.dataset.folderId);
      const remove = e.target.closest('.folder-remove');
      if (remove) return void removeFolder(remove.dataset.folderId);
    });
    $('folders-list').addEventListener('change', (e) => {
      const en = e.target.closest('.folder-enabled');
      if (en) return void toggleFolder(en.dataset.folderId, { enabled: en.checked });
      const sub = e.target.closest('.folder-subfolders');
      if (sub) return void toggleFolder(sub.dataset.folderId, { includeSubfolders: sub.checked });
    });

    // rules
    $('btn-new-rule').addEventListener('click', () => openRuleModal(null));
    $('btn-empty-add-rule').addEventListener('click', () => openRuleModal(null));
    $('btn-add-presets').addEventListener('click', async () => {
      try {
        const data = await api('/api/rules/presets', { method: 'POST', body: JSON.stringify({ folderId: 'all' }) });
        await loadRules();
        showToast(data.added ? ('Added ' + data.added + ' preset rule(s).') : 'Preset rules were already present.', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
    $('btn-empty-presets').addEventListener('click', () => $('btn-add-presets').click());

    $('rules-list').addEventListener('click', async (e) => {
      const edit = e.target.closest('.rule-edit');
      if (edit) { const rule = state.rules.find((r) => r.id === edit.dataset.ruleId); if (rule) openRuleModal(rule); return; }
      const del = e.target.closest('.rule-delete');
      if (del) {
        const rule = state.rules.find((r) => r.id === del.dataset.ruleId);
        const ok = await confirmDialog({ eyebrow: 'Delete rule', title: 'Delete this rule?', message: 'This removes the rule. No files are changed.', detail: rule ? rule.name : '', okText: 'Delete rule', danger: true });
        if (!ok) return;
        try { await api('/api/rules/' + encodeURIComponent(del.dataset.ruleId), { method: 'DELETE' }); await loadRules(); showToast('Rule deleted.', 'info'); }
        catch (err) { showToast(err.message, 'error'); }
        return;
      }
      const run = e.target.closest('.rule-run');
      if (run) return void openRunPreview('rule', run.dataset.ruleId);
      const up = e.target.closest('.rule-up');
      const down = e.target.closest('.rule-down');
      if (up || down) {
        const id = (up || down).dataset.ruleId;
        const idx = state.rules.findIndex((r) => r.id === id);
        if (idx < 0) return;
        const swap = up ? idx - 1 : idx + 1;
        if (swap < 0 || swap >= state.rules.length) return;
        const ids = state.rules.map((r) => r.id);
        [ids[idx], ids[swap]] = [ids[swap], ids[idx]];
        try { await api('/api/rules/reorder', { method: 'POST', body: JSON.stringify({ ids }) }); await loadRules(); }
        catch (err) { showToast(err.message, 'error'); }
      }
    });
    $('rules-list').addEventListener('change', async (e) => {
      const toggle = e.target.closest('.rule-enabled');
      if (!toggle) return;
      const rule = state.rules.find((r) => r.id === toggle.dataset.ruleId);
      if (!rule) return;
      try {
        const payload = { ...rule, enabled: toggle.checked, conditions: rule.conditions || {} };
        await api('/api/rules/' + encodeURIComponent(rule.id), { method: 'PUT', body: JSON.stringify(payload) });
        await loadRules();
      } catch (err) { showToast(err.message, 'error'); await loadRules(); }
    });

    // rule modal
    $('rule-modal-close').addEventListener('click', () => closeModal($('rule-modal')));
    $('rule-modal-cancel').addEventListener('click', () => closeModal($('rule-modal')));
    $('rule-modal-backdrop').addEventListener('click', () => closeModal($('rule-modal')));
    $('rule-action').addEventListener('change', () => { syncRuleFormUI(); updateRulePreview(); });
    $('rule-name-mode').addEventListener('change', syncRuleFormUI);
    $('rule-size-mode').addEventListener('change', syncRuleFormUI);
    ['rule-destination','rule-rename-pattern','rule-name','rule-extensions','rule-name-value','rule-size-mb','rule-folder'].forEach((id) => {
      const el = $(id); if (el) el.addEventListener('input', updateRulePreview);
    });
    $('rule-modal-save').addEventListener('click', async () => {
      const payload = collectRuleForm();
      const id = $('rule-id').value;
      try {
        if (id) await api('/api/rules/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(payload) });
        else await api('/api/rules', { method: 'POST', body: JSON.stringify(payload) });
        closeModal($('rule-modal'));
        await loadRules();
        showToast(id ? 'Rule saved.' : 'Rule created.', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
    $('btn-test-rule').addEventListener('click', async () => {
      const payload = collectRuleForm();
      const sampleName = $('rule-test-name').value.trim() || 'invoice_001.pdf';
      const sizeMB = Number($('rule-test-size').value || 1);
      const result = $('rule-test-result');
      result.className = 'test-result';
      result.textContent = 'Testing...';
      try {
        const data = await api('/api/rules/test', { method: 'POST', body: JSON.stringify({ rule: payload, sampleName, sizeMB }) });
        if (data.matches) {
          result.className = 'test-result ok';
          result.textContent = 'MATCH: ' + (data.relativeDestination || '') + (data.absoluteDestination ? '  (' + data.absoluteDestination + ')' : '');
        } else {
          result.className = 'test-result no';
          result.textContent = data.message || 'No match.';
        }
      } catch (err) {
        result.className = 'test-result bad';
        result.textContent = err.message;
      }
    });

    // preview modal
    $('preview-modal-close').addEventListener('click', () => closeModal($('preview-modal')));
    $('preview-modal-cancel').addEventListener('click', () => closeModal($('preview-modal')));
    $('preview-modal-backdrop').addEventListener('click', () => closeModal($('preview-modal')));
    $('preview-modal-run').addEventListener('click', executePreviewRun);

    // log actions
    $('log-search').addEventListener('input', renderLog);
    $('log-filter-rule').addEventListener('change', renderLog);
    $('log-filter-status').addEventListener('change', renderLog);
    $('btn-clear-log').addEventListener('click', async () => {
      const ok = await confirmDialog({ eyebrow: 'Clear log', title: 'Clear the activity log?', message: 'This removes log entries only. No files are changed.', detail: '', okText: 'Clear log', danger: true });
      if (!ok) return;
      try { await api('/api/log', { method: 'DELETE' }); state.log = []; refreshLogFilterOptions(); renderFeed(); renderLog(); showToast('Log cleared.', 'info'); }
      catch (err) { showToast(err.message, 'error'); }
    });
    $('btn-download-csv').addEventListener('click', () => { window.location.href = '/api/log.csv'; });

    // undo (delegated for feed + table)
    document.body.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-undo-id]');
      if (!btn) return;
      e.preventDefault();
      undoEntry(btn.getAttribute('data-undo-id'));
    });

    // demo
    $('btn-demo-create').addEventListener('click', demoCreate);
    $('btn-demo-drop').addEventListener('click', demoDrop);
    $('btn-demo-clean').addEventListener('click', demoClean);

    // sound toggle
    const sound = $('sound-toggle');
    sound.checked = state.sound;
    sound.addEventListener('change', () => { state.sound = sound.checked; localStorage.setItem('folderpilot-sound', state.sound ? '1' : '0'); });

    // keyboard shortcut: / focuses log search
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const tag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement.isContentEditable) return;
        e.preventDefault();
        showPage('log');
        $('log-search').focus();
      }
      if (e.key === 'Escape') {
        closeModal($('rule-modal'));
        closeModal($('preview-modal'));
        closeModal($('confirm-modal'));
      }
    });
  }

  // ---------- boot ----------
  document.addEventListener('DOMContentLoaded', async () => {
    setupEvents();
    renderDemoActivity([]);
    updateStatusUI();
    await loadAll();
    connectEvents();
  });
})();
