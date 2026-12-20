import { state } from '../core/state.js';
import { createPlaylist, addTrackToPlaylist, addTracksToPlaylist } from '../core/library.js';
import { escapeHtml } from '../core/utils.js';
import { nextBatchCount, batchMessage } from '../core/ux-prefs.js';

/* -------------------------------- Toast -------------------------------- */

let currentToast = null;
let toastTimer = 0;
export function toast(message, type = 'info', opts = {}) {
  const root = document.getElementById('toasts');
  if (!root) return null;
  // 0.25.1 单例：新 toast 替换旧的，状态类可原地更新文本，不再叠加
  if (currentToast?.el.isConnected) {
    const { el, text } = currentToast;
    el.className = `toast toast-${type} show`;
    text.textContent = message;
    el.querySelector('.toast-action')?.remove();
    if (opts.actionLabel && typeof opts.onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'toast-action'; btn.textContent = opts.actionLabel;
      btn.addEventListener('click', () => { dismissToast(); opts.onAction(); });
      el.appendChild(btn);
    }
    scheduleToast(opts.duration ?? 2800);
    return { update: (m, t = type, o = {}) => toast(m, t, o), dismiss: dismissToast };
  }
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  const text = document.createElement('span');
  text.textContent = message;
  el.appendChild(text);
  if (opts.actionLabel && typeof opts.onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'toast-action'; btn.textContent = opts.actionLabel;
    btn.addEventListener('click', () => { dismissToast(); opts.onAction(); });
    el.appendChild(btn);
  }
  root.replaceChildren(el);
  currentToast = { el, text };
  requestAnimationFrame(() => el.classList.add('show'));
  scheduleToast(opts.duration ?? 2800);
  return { update: (m, t = type, o = {}) => toast(m, t, o), dismiss: dismissToast };
}
function scheduleToast(ms) {
  clearTimeout(toastTimer);
  if (ms > 0) toastTimer = setTimeout(dismissToast, ms);
}
export function dismissToast() {
  clearTimeout(toastTimer);
  const cur = currentToast; currentToast = null;
  if (!cur) return;
  cur.el.classList.remove('show');
  setTimeout(() => cur.el.remove(), 200);
}

/* -------------------------------- Modal -------------------------------- */

const root = () => document.getElementById('modalRoot');
const scrim = () => document.getElementById('scrim');

let closeCurrent = null;
let modalSeq = 0;

export function closeModal() {
  closeCurrent?.();
}

export function isModalOpen() {
  return closeCurrent !== null;
}

export function openModal(innerHtml, { onMount } = {}) {
  closeModal();
  const seq = ++modalSeq;
  const host = root();
  const mask = scrim();
  host.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${innerHtml}</div>`;
  host.hidden = false;
  mask.hidden = false;
  requestAnimationFrame(() => host.classList.add('show'));

  const cleanup = () => {
    host.classList.remove('show');
    mask.hidden = true;
    setTimeout(() => {
      // 若期间已打开新弹窗，不能再清空 DOM，否则会把新内容抹掉
      if (seq !== modalSeq) return;
      host.hidden = true;
      host.innerHTML = '';
    }, 180);
    document.removeEventListener('keydown', onKey);
    mask.onclick = null;
    if (closeCurrent === cleanup) closeCurrent = null;
  };
  const onKey = (e) => {
    if (e.key === 'Escape') cleanup();
  };
  document.addEventListener('keydown', onKey);
  mask.onclick = cleanup;
  closeCurrent = cleanup;

  host.querySelector('[data-act="modal-close"]')?.addEventListener('click', cleanup);
  onMount?.(host.querySelector('.modal'), cleanup);
  return cleanup;
}

/* ------------------------------- 输入弹窗 ------------------------------- */

/**
 * @param {{ title: string, label?: string, value?: string, confirmText?: string, maxLength?: number }} opts
 * @returns {Promise<string|null>}
 */
export function promptDialog({ title, label = '', value = '', confirmText = '确定', maxLength = 40 }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    openModal(`
      <form class="modal-body">
        <h2 class="modal-title">${escapeHtml(title)}</h2>
        ${label ? `<label class="modal-label">${escapeHtml(label)}</label>` : ''}
        <input class="modal-input" name="value" type="text" maxlength="${maxLength}" value="${escapeHtml(value)}" autocomplete="off">
        <p class="modal-error" hidden></p>
        <div class="modal-actions">
          <button type="button" class="btn ghost" data-act="modal-close">取消</button>
          <button type="submit" class="btn">${escapeHtml(confirmText)}</button>
        </div>
      </form>`, {
      onMount: (modal, close) => {
        const form = modal.querySelector('form');
        const input = modal.querySelector('input');
        const error = modal.querySelector('.modal-error');
        input.focus();
        input.select();
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const v = input.value.trim();
          if (!v) {
            error.textContent = '名称不能为空';
            error.hidden = false;
            return;
          }
          finish(v);
          close();
        });
        modal.querySelector('[data-act="modal-close"]').addEventListener('click', () => finish(null));
      },
    });
  });
}

/** @returns {Promise<boolean>} */
export function confirmDialog({ title, message, confirmText = '确定', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    openModal(`
      <div class="modal-body">
        <h2 class="modal-title">${escapeHtml(title)}</h2>
        <p class="modal-text">${escapeHtml(message)}</p>
        <div class="modal-actions">
          <button type="button" class="btn ghost" data-act="modal-close">取消</button>
          <button type="button" class="btn ${danger ? 'danger' : ''}" data-act="confirm">${escapeHtml(confirmText)}</button>
        </div>
      </div>`, {
      onMount: (modal, close) => {
        modal.querySelector('[data-act="confirm"]').addEventListener('click', () => { finish(true); close(); });
        modal.querySelector('[data-act="modal-close"]').addEventListener('click', () => finish(false));
      },
    });
  });
}

/* ------------------------------ 加入歌单弹窗 ------------------------------ */

export function openAddToPlaylist(track) {
  const options = state.playlists.map((p) => `
    <button class="pick-item" data-pl="${escapeHtml(p.id)}">
      <span class="pick-name">${escapeHtml(p.name)}</span>
      <span class="pick-count">${p.tracks.length} 首</span>
    </button>`).join('');

  openModal(`
    <div class="modal-body">
      <h2 class="modal-title">添加到歌单</h2>
      <p class="modal-text">${escapeHtml(track.title)} · ${escapeHtml(track.artist)}</p>
      <div class="pick-list">${options || '<div class="pick-empty">还没有歌单，先创建一个</div>'}</div>
      <form class="inline-form" data-form="new-playlist">
        <input name="name" type="text" maxlength="40" placeholder="新建歌单并添加" autocomplete="off">
        <button class="btn" type="submit">创建</button>
      </form>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-act="modal-close">完成</button>
      </div>
    </div>`, {
    onMount: (modal, close) => {
      modal.querySelectorAll('.pick-item').forEach((btn) => {
        btn.addEventListener('click', () => {
          const result = addTrackToPlaylist(btn.dataset.pl, track);
          toast(result === 'added' ? '已加入歌单' : '该歌单已包含这首歌曲', result === 'added' ? 'success' : 'info');
          close();
        });
      });
      modal.querySelector('form').addEventListener('submit', (e) => {
        e.preventDefault();
        const input = modal.querySelector('input[name="name"]');
        try {
          const pl = createPlaylist(input.value);
          addTrackToPlaylist(pl.id, track);
          toast(`已创建「${pl.name}」并加入歌曲`, 'success');
          close();
        } catch (err) {
          toast(err.message || '创建失败', 'error');
          input.focus();
        }
      });
      modal.querySelector('input[name="name"]')?.focus();
    },
  });
}

/** 0.29 批量存歌单（每日推荐「存歌单」）：复用 addTracksToPlaylist 去重批量加入。 */
export function openSaveTracksToPlaylist(tracks, defaultName = '每日推荐') {
  const list = tracks || [];
  if (!list.length) { toast('没有可保存的歌曲', 'info'); return; }
  const options = state.playlists.map((pl) => `
    <button class="pick-item" data-pl="${escapeHtml(pl.id)}">
      <span class="pick-name">${escapeHtml(pl.name)}</span>
      <span class="pick-count">${pl.tracks.length} 首</span>
    </button>`).join('');
  openModal(`
    <div class="modal-body">
      <h2 class="modal-title">存入歌单</h2>
      <p class="modal-text">共 ${list.length} 首，重复歌曲自动跳过</p>
      <div class="pick-list">${options || '<div class="pick-empty">还没有歌单，先创建一个</div>'}</div>
      <form class="inline-form" data-form="new-playlist-batch">
        <input name="name" type="text" maxlength="40" value="${escapeHtml(defaultName)}" autocomplete="off">
        <button class="btn" type="submit">新建并存入</button>
      </form>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-act="modal-close">完成</button>
      </div>
    </div>`, {
    onMount: (modal, close) => {
      modal.querySelectorAll('.pick-item').forEach((btn) => {
        btn.addEventListener('click', () => {
          const res = addTracksToPlaylist(btn.dataset.pl, list);
          toast(`已存入 ${res.added} 首${res.skipped ? `，跳过重复 ${res.skipped} 首` : ''}`, 'success');
          close();
        });
      });
      modal.querySelector('form').addEventListener('submit', (e) => {
        e.preventDefault();
        const input = modal.querySelector('input[name="name"]');
        try {
          const pl = createPlaylist(input.value);
          const res = addTracksToPlaylist(pl.id, list);
          toast(`已创建「${pl.name}」并存入 ${res.added} 首`, 'success');
          close();
        } catch (err) {
          toast(err.message || '创建失败', 'error');
          input.focus();
        }
      });
    },
  });
}

// 0.41 批量计数 toast：同类操作连续触发合并计数，不刷屏
let batchState = null;
export function countToast(key, label, type = 'info') {
  batchState = nextBatchCount(batchState, key, Date.now());
  return toast(batchMessage(label, batchState.count), type);
}
