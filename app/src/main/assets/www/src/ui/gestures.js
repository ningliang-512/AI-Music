import { on } from '../core/bus.js';
import {
  player, next, prev, playNext, enqueue, playQueueAt, moveInQueue, removeFromQueue, playTracks,
} from '../core/player.js';
import { isFavorite, toggleFavorite, saveQueueAsPlaylist } from '../core/library.js';
import { escapeHtml, formatTime } from '../core/utils.js';
import { coverHtml, badgeHtml, eqHtml } from './render.js';
import { toast, countToast, openAddToPlaylist, promptDialog, openModal } from './modals.js';
import { sourceName, searchAll } from '../sources/index.js';
import { buildSimilarTracks, SIMILAR_LABEL } from '../core/recommendation.js';
import { recordFeedback, undoFeedback, loadFeedback } from '../core/recommendation-feedback.js';
import { openSheet, closeSheet } from './playerbar.js';
import { buzz } from '../core/haptics.js';
export { buzz };

/**
 * 0.9 交互层（学 Metrolist/InnerTune/Namida/Auxio 的模式，不抄代码）：
 * 迷你条手势、播放页封面↔歌词横滑、长按菜单、队列拖拽/左滑移除、
 * 双击封面收藏、触感反馈。全部 pointer 事件实现，桌面鼠标同样可用。
 */

const $ = (id) => document.getElementById(id);
const isMobile = () => window.matchMedia('(max-width: 899px)').matches;

/* ------------------------------ 长按菜单 ------------------------------ */

let menuRoot = null;

export function closeTrackMenu() {
  if (!menuRoot) return;
  const el = menuRoot;
  menuRoot = null;
  el.classList.remove('show');
  setTimeout(() => el.remove(), 200);
}

export function isTrackMenuOpen() { return menuRoot !== null; }

export function openTrackMenu(track) {
  if (!track) return;
  closeTrackMenu();
  buzz(16);
  const fav = isFavorite(track);
  const quality = track.qualityLabel
    || (player.track?.id === track.id ? player.quality : '')
    || '播放时按账号权益确定';
  const root = document.createElement('div');
  root.className = 'sheet-menu-root';
  root.innerHTML = `
    <div class="sheet-menu-scrim"></div>
    <div class="sheet-menu" role="menu" aria-label="歌曲菜单">
      <div class="sm-grab"></div>
      <div class="sm-head">
        ${coverHtml(track, 'sm-cover')}
        <span class="sm-meta">
          <span class="sm-title">${escapeHtml(track.title)}</span>
          <span class="sm-artist">${escapeHtml(track.artist)}${track.album ? ` · ${escapeHtml(track.album)}` : ''}</span>
          <span class="sm-badges">${badgeHtml(track.source)}<span class="badge">${escapeHtml(quality)}</span>${track.duration ? `<span class="badge">${formatTime(track.duration)}</span>` : ''}</span>
        </span>
      </div>
      <button class="sm-item" data-menu="next"><span class="sm-ico">⏭</span>下一首播放</button>
      <button class="sm-item" data-menu="enqueue"><span class="sm-ico">☰</span>加入队列</button>
      <button class="sm-item" data-menu="fav"><span class="sm-ico">${fav ? '♥' : '♡'}</span>${fav ? '取消收藏' : '收藏'}</button>
      <button class="sm-item" data-menu="playlist"><span class="sm-ico">＋</span>添加到歌单</button>
      <button class="sm-item" data-menu="similar"><span class="sm-ico">◎</span>发现相似歌曲<span class="sm-sub">${SIMILAR_LABEL}</span></button>
      <button class="sm-item" data-menu="more-like"><span class="sm-ico">✦</span>多来点类似<span class="sm-sub">推荐更多 ${escapeHtml(track.artist)}</span></button>
      <button class="sm-item" data-menu="dislike"><span class="sm-ico">⊘</span>不喜欢这首<span class="sm-sub">90 天内不再推荐</span></button>
      <button class="sm-item" data-menu="less-artist"><span class="sm-ico">－</span>少推荐这个歌手<span class="sm-sub">90 天内减少 ${escapeHtml(track.artist)}</span></button>
      <button class="sm-item" data-menu="info"><span class="sm-ico">ⓘ</span>来源与音质<span class="sm-sub">${escapeHtml(sourceName(track.source))} · ${escapeHtml(quality)}</span></button>
      <button class="sm-item sm-cancel" data-menu="cancel">取消</button>
    </div>`;
  document.body.appendChild(root);
  menuRoot = root;
  requestAnimationFrame(() => root.classList.add('show'));

  root.querySelector('.sheet-menu-scrim').addEventListener('click', closeTrackMenu);
  root.querySelectorAll('[data-menu]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const act = btn.dataset.menu;
      closeTrackMenu();
      if (act === 'next') { await playNext(track); buzz(10); toast('将在下一首播放', 'success'); }
      else if (act === 'enqueue') { await enqueue(track); buzz(10); toast('已加入队列', 'success'); }
      else if (act === 'fav') {
        const now = toggleFavorite(track);
        buzz(12);
        countToast(now ? 'fav' : 'unfav', now ? '已收藏' : '已取消收藏', now ? 'success' : 'info');
      } else if (act === 'playlist') openAddToPlaylist(track);
      else if (act === 'similar') openSimilarTracks(track);
      else if (act === 'dislike' || act === 'less-artist' || act === 'more-like') {
        const type = act === 'dislike' ? 'dislike-track' : act;
        const ev = recordFeedback({ type, track });
        buzz(10);
        const label = act === 'dislike' ? `已减少推荐「${track.title}」`
          : act === 'less-artist' ? `已减少推荐 ${track.artist}` : `会多推荐 ${track.artist}`;
        toast(label, 'info', {
          actionLabel: '撤销', duration: 6000,
          onAction: () => { undoFeedback(ev); toast('已撤销', 'success'); },
        });
        window.dispatchEvent(new CustomEvent('sonic:feedback'));
      }
      else if (act === 'info') {
        const alt = track.altSources?.length
          ? ` · 另有 ${track.altSources.join('/')}` : '';
        const rank = track._rank
          ? ` · 排序分 ${track._rank.score}（${track._rank.parts.map(([l, p]) => `${l}${p > 0 ? '+' : ''}${p}`).join('，')}）`
          : '';
        toast(`${sourceName(track.source)} · ${quality}${track.duration ? ` · ${formatTime(track.duration)}` : ''}${alt}${rank}`, 'info');
      }
    });
  });
}

/* ------------------------------ 相似歌曲（0.29 本地版） ------------------------------
   同歌手聚合搜索，不预加载：仅点菜单时请求。seq 防旧结果覆盖：
   快速对另一首歌点相似、或关掉弹窗后，旧请求回来直接丢弃。 */
let similarSeq = 0;
export async function openSimilarTracks(seed) {
  if (!seed) return;
  const seq = ++similarSeq;
  openModal(`
    <div class="modal-body" data-similar-seq="${seq}">
      <h2 class="modal-title">相似歌曲</h2>
      <p class="modal-text">${SIMILAR_LABEL} · 与「${escapeHtml(seed.title)}」同歌手（${escapeHtml(seed.artist)}）</p>
      <div class="track-list">${'<div class="track skeleton"><span class="track-main"><span class="sk sk-line w60"></span></span></div>'.repeat(3)}</div>
      <div class="modal-actions"><button type="button" class="btn ghost" data-act="modal-close">关闭</button></div>
    </div>`);
  let result;
  try {
    result = await buildSimilarTracks(seed, { searchFn: searchAll, feedback: loadFeedback() });
  } catch {
    result = { status: 'error', tracks: [] };
  }
  if (seq !== similarSeq) return; // 已切到新种子，旧结果不覆盖
  const host = document.querySelector(`[data-similar-seq="${seq}"]`);
  if (!host) return; // 弹窗已关，不再弹出
  const list = result.tracks || [];
  const rows = list.length ? list.map((t, i) => `
    <button type="button" class="pick-item" data-similar-idx="${i}">
      <span class="pick-name">${escapeHtml(t.title)}</span>
      <span class="pick-count">${escapeHtml(t.artist)} · ${escapeHtml(sourceName(t.source))}</span>
    </button>`).join('')
    : '<div class="pick-empty">没有找到同歌手的其他歌曲，换首歌试试</div>';
  host.innerHTML = `
    <h2 class="modal-title">相似歌曲</h2>
    <p class="modal-text">${SIMILAR_LABEL} · 与「${escapeHtml(seed.title)}」同歌手（${escapeHtml(seed.artist)}）</p>
    <div class="pick-list">${rows}</div>
    <div class="modal-actions">
      ${list.length ? '<button type="button" class="btn" data-similar-play-all="1">播放全部</button>' : ''}
      <button type="button" class="btn ghost" data-act="modal-close">关闭</button>
    </div>`;
  host.querySelector('[data-act="modal-close"]')?.addEventListener('click', () => {
    similarSeq += 1;
    host.closest('.modal')?.parentElement && document.getElementById('scrim')?.click();
  });
  host.querySelectorAll('[data-similar-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      playTracks(list, Number(btn.dataset.similarIdx) || 0);
      document.getElementById('scrim')?.click();
    });
  });
  host.querySelector('[data-similar-play-all]')?.addEventListener('click', () => {
    playTracks(list, 0);
    document.getElementById('scrim')?.click();
  });
}

/* ------------------------------ 播放队列 ------------------------------ */

let queueRoot = null;

function queueRowHtml(t, i) {
  const active = i === player.index;
  return `
    <div class="q-row ${active ? 'is-active' : ''}" data-q-index="${i}">
      <span class="q-idx">${active ? eqHtml() : i + 1}</span>
      ${coverHtml(t, 'q-cover')}
      <span class="q-main">
        <span class="q-title">${escapeHtml(t.title)}</span>
        <span class="q-sub">${escapeHtml(t.artist)}</span>
      </span>
      ${badgeHtml(t.source)}
      <button class="q-remove" data-q-remove="${i}" aria-label="从队列移除">✕</button>
      <span class="q-handle" data-q-handle="${i}" aria-label="拖拽排序" title="拖拽排序">≡</span>
    </div>`;
}

function renderQueueList() {
  const list = queueRoot?.querySelector('.q-list');
  const count = queueRoot?.querySelector('.q-count');
  if (!list) return;
  if (count) count.textContent = `${player.queue.length} 首`;
  list.innerHTML = player.queue.length
    ? player.queue.map(queueRowHtml).join('')
    : '<div class="q-empty">队列是空的，播放任意歌曲后这里会出现队列</div>';
  const active = list.querySelector('.q-row.is-active');
  if (active) active.scrollIntoView({ block: 'center' });
}

export function closeQueue() {
  if (!queueRoot) return;
  const el = queueRoot;
  queueRoot = null;
  el.classList.remove('show');
  setTimeout(() => el.remove(), 220);
}

export function isQueueOpen() { return queueRoot !== null; }

export function openQueue() {
  if (queueRoot) { renderQueueList(); return; }
  const root = document.createElement('div');
  root.className = 'queue-root';
  root.innerHTML = `
    <div class="sheet-menu-scrim"></div>
    <div class="queue-sheet" role="dialog" aria-label="播放队列">
      <div class="sm-grab"></div>
      <div class="q-head">
        <span class="q-head-title">播放队列</span>
        <span class="q-count"></span>
        <span class="q-head-hint">拖 ≡ 排序 · 左滑移除</span>
        <button class="q-save btn sm ghost">存为歌单</button>
        <button class="q-close" aria-label="关闭队列">✕</button>
      </div>
      <div class="q-list"></div>
    </div>`;
  document.body.appendChild(root);
  queueRoot = root;
  renderQueueList();
  requestAnimationFrame(() => root.classList.add('show'));
  root.querySelector('.sheet-menu-scrim').addEventListener('click', closeQueue);
  root.querySelector('.q-close').addEventListener('click', closeQueue);
  root.querySelector('.q-save').addEventListener('click', async () => {
    if (!player.queue.length) { toast('队列是空的', 'info'); return; }
    const name = await promptDialog({ title: '队列存为歌单', label: '歌单名称', value: '播放队列', confirmText: '保存' });
    if (!name) return;
    try {
      const { playlist, added, skipped } = saveQueueAsPlaylist(name, [...player.queue]);
      toast(`已存为「${playlist.name}」${added} 首${skipped ? `，跳过重复 ${skipped}` : ''}`, 'success');
    } catch (err) { toast(err.message || '保存失败', 'error'); }
  });
  bindQueueGestures(root.querySelector('.q-list'));
}

function bindQueueGestures(list) {
  let drag = null; // {mode:'sort'|'swipe', index, row, startX, startY, rowH, curTo}

  list.addEventListener('pointerdown', (e) => {
    const row = e.target.closest('.q-row');
    if (!row || e.target.closest('.q-remove')) return;
    const index = Number(row.dataset.qIndex);
    const onHandle = Boolean(e.target.closest('.q-handle'));
    drag = {
      mode: onHandle ? 'sort' : 'maybe-swipe',
      index, row, startX: e.clientX, startY: e.clientY,
      rowH: row.offsetHeight, curTo: index, moved: false,
    };
    if (onHandle) {
      row.classList.add('q-dragging');
      buzz(12);
      e.preventDefault();
    }
    row.setPointerCapture?.(e.pointerId);
  });

  list.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (drag.mode === 'sort') {
      e.preventDefault();
      drag.moved = true;
      drag.row.style.transform = `translateY(${dy}px)`;
      const to = Math.max(0, Math.min(player.queue.length - 1,
        drag.index + Math.round(dy / drag.rowH)));
      if (to !== drag.curTo) { drag.curTo = to; buzz(6); }
      // 其余行让位
      list.querySelectorAll('.q-row').forEach((r) => {
        const i = Number(r.dataset.qIndex);
        if (i === drag.index) return;
        let shift = 0;
        if (drag.index < drag.curTo && i > drag.index && i <= drag.curTo) shift = -drag.rowH;
        if (drag.index > drag.curTo && i < drag.index && i >= drag.curTo) shift = drag.rowH;
        r.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    } else if (drag.mode === 'maybe-swipe' || drag.mode === 'swipe') {
      if (drag.mode === 'maybe-swipe' && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        drag.mode = 'swipe';
      }
      if (drag.mode === 'swipe') {
        e.preventDefault();
        drag.moved = true;
        const x = Math.min(0, dx);
        drag.row.style.transform = `translateX(${x}px)`;
        drag.row.classList.toggle('q-swipe-armed', x < -72);
      }
    }
  });

  const end = async (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    const dx = e.clientX - d.startX;
    list.querySelectorAll('.q-row').forEach((r) => { r.style.transform = ''; });
    d.row.classList.remove('q-dragging', 'q-swipe-armed');
    if (d.mode === 'sort') {
      if (d.curTo !== d.index) {
        moveInQueue(d.index, d.curTo);
        buzz(10);
        renderQueueList();
      }
      return;
    }
    if (d.mode === 'swipe' && dx < -72) {
      buzz(14);
      d.row.classList.add('q-removing');
      setTimeout(async () => {
        await removeFromQueue(d.index);
        renderQueueList();
        toast('已从队列移除', 'info');
      }, 160);
      return;
    }
    // 普通点击行 -> 播放该首（未发生拖动/滑动）
    if (!d.moved && !e.target.closest('.q-remove') && !e.target.closest('.q-handle')) {
      if (d.index !== player.index) { buzz(8); await playQueueAt(d.index); }
      renderQueueList();
    }
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', () => {
    if (!drag) return;
    list.querySelectorAll('.q-row').forEach((r) => { r.style.transform = ''; });
    drag.row.classList.remove('q-dragging', 'q-swipe-armed');
    drag = null;
  });

  list.addEventListener('click', async (e) => {
    const rm = e.target.closest('[data-q-remove]');
    if (!rm) return;
    buzz(12);
    await removeFromQueue(Number(rm.dataset.qRemove));
    renderQueueList();
  });
}

/* ---------------- 历史左滑删除（0.23，复用队列滑动模式） ---------------- */

let historySwipeCleanup = null;
/** 给历史页曲目列表绑左滑删除；onDelete(trackId) 由 main 处理删除+撤销。
 *  每次 render 后调用，旧绑定先解绑。横滑与纵向滚动按位移方向区分，
 *  滑动中吞掉 click 防误删后误播。 */
export function bindHistorySwipe(list, onDelete) {
  historySwipeCleanup?.();
  historySwipeCleanup = null;
  if (!list) return;
  let drag = null;
  let suppressClick = false;
  const down = (e) => {
    const row = e.target.closest('.track');
    if (!row || e.target.closest('button')) return;
    drag = { row, startX: e.clientX, startY: e.clientY, mode: 'maybe', moved: false };
    row.setPointerCapture?.(e.pointerId);
  };
  const move = (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (drag.mode === 'maybe' && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      drag.mode = 'swipe';
    }
    if (drag.mode === 'swipe') {
      e.preventDefault();
      drag.moved = true;
      const x = Math.min(0, dx);
      drag.row.style.transform = `translateX(${x}px)`;
      drag.row.classList.toggle('h-swipe-armed', x < -72);
    }
  };
  const end = (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    const dx = e.clientX - d.startX;
    d.row.style.transform = '';
    d.row.classList.remove('h-swipe-armed');
    if (d.mode === 'swipe' && dx < -72) {
      suppressClick = true;
      buzz(14);
      d.row.classList.add('h-removing');
      const id = d.row.dataset.trackId;
      setTimeout(() => onDelete?.(id), 160);
    } else if (d.moved) {
      suppressClick = true;
    }
  };
  const cancel = () => {
    if (!drag) return;
    drag.row.style.transform = '';
    drag.row.classList.remove('h-swipe-armed');
    drag = null;
  };
  const click = (e) => {
    if (suppressClick) {
      suppressClick = false;
      e.stopPropagation();
      e.preventDefault();
    }
  };
  list.addEventListener('pointerdown', down);
  list.addEventListener('pointermove', move);
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', cancel);
  list.addEventListener('click', click, true);
  historySwipeCleanup = () => {
    list.removeEventListener('pointerdown', down);
    list.removeEventListener('pointermove', move);
    list.removeEventListener('pointerup', end);
    list.removeEventListener('pointercancel', cancel);
    list.removeEventListener('click', click, true);
  };
}

/* --------------------------- 迷你播放器手势 --------------------------- */

function bindMiniGestures() {
  const bar = $('playerbar');
  if (!bar) return;
  let g = null;
  let suppressClick = false;

  bar.addEventListener('pointerdown', (e) => {
    if (!isMobile() || !player.track) return;
    if (e.target.closest('button, input')) return;
    g = { x: e.clientX, y: e.clientY, axis: null, dx: 0, dy: 0 };
  });

  bar.addEventListener('pointermove', (e) => {
    if (!g) return;
    g.dx = e.clientX - g.x;
    g.dy = e.clientY - g.y;
    if (!g.axis && Math.hypot(g.dx, g.dy) > 12) {
      g.axis = Math.abs(g.dx) > Math.abs(g.dy) * 1.2 ? 'x' : 'y';
      bar.classList.add('pb-dragging');
    }
    if (!g.axis) return;
    e.preventDefault();
    if (g.axis === 'x') {
      // 跟手位移 + 阻尼，露出切歌方向提示
      bar.style.transform = `translateX(${g.dx * 0.55}px)`;
      bar.dataset.swipeHint = g.dx < -24 ? 'next' : g.dx > 24 ? 'prev' : '';
    } else if (g.dy < 0) {
      bar.style.transform = `translateY(${g.dy * 0.4}px)`;
    }
  });

  const end = () => {
    if (!g) return;
    const { axis, dx, dy } = g;
    g = null;
    bar.classList.remove('pb-dragging');
    bar.style.transform = '';
    delete bar.dataset.swipeHint;
    if (!axis) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 80);
    if (axis === 'x' && Math.abs(dx) > 64) {
      buzz(12);
      if (dx < 0) next(); else prev();
    } else if (axis === 'y' && dy < -48) {
      buzz(10);
      openSheet();
    }
    // 其余情况回弹（transition 处理）
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  // 手势后吞掉随之而来的 click，避免误触展开/按钮
  bar.addEventListener('click', (e) => {
    if (suppressClick) { e.stopPropagation(); e.preventDefault(); }
  }, true);
}

/* --------------------- 播放页封面 ↔ 歌词横滑 --------------------- */

let sheetPage = 0;

function setSheetPage(page, animate = true) {
  sheetPage = Math.max(0, Math.min(1, page));
  const pages = $('sheetPages');
  if (!pages) return;
  pages.style.transition = animate ? '' : 'none';
  pages.style.transform = `translateX(${-sheetPage * 50}%)`;
  document.querySelectorAll('#sheetDots .dot-page').forEach((d, i) => {
    d.classList.toggle('on', i === sheetPage);
  });
}

function bindSheetPager() {
  const pager = $('sheetPager');
  const pages = $('sheetPages');
  if (!pager || !pages) return;
  let g = null;

  pager.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, input')) return;
    g = { x: e.clientX, y: e.clientY, axis: null, dx: 0 };
  });
  pager.addEventListener('pointermove', (e) => {
    if (!g) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.axis && Math.hypot(dx, dy) > 14) {
      // 歌词页纵向滚动优先：纵向占优就不抢
      g.axis = Math.abs(dx) > Math.abs(dy) * 1.3 ? 'x' : 'y';
      if (g.axis === 'x') pages.classList.add('paging');
    }
    if (g.axis !== 'x') return;
    e.preventDefault();
    g.dx = dx;
    const w = pager.clientWidth || 1;
    const base = -sheetPage * 50;
    const pct = base + (dx / w) * 50;
    pages.style.transition = 'none';
    pages.style.transform = `translateX(${Math.max(-50, Math.min(0, pct))}%)`;
  });
  const end = () => {
    if (!g) return;
    const { axis, dx } = g;
    g = null;
    pages.classList.remove('paging');
    if (axis !== 'x') return;
    const w = pager.clientWidth || 1;
    let target = sheetPage;
    if (dx < -Math.min(72, w * 0.18)) target = sheetPage + 1;
    else if (dx > Math.min(72, w * 0.18)) target = sheetPage - 1;
    if (target !== sheetPage) buzz(8);
    setSheetPage(target);
  };
  pager.addEventListener('pointerup', end);
  pager.addEventListener('pointercancel', end);

  $('sheetDots')?.addEventListener('click', (e) => {
    const dot = e.target.closest('.dot-page');
    if (dot) setSheetPage(Number(dot.dataset.page));
  });
}

/* --------------------------- 双击封面收藏 --------------------------- */

function bindDoubleTapCover() {
  const art = $('sheetArt');
  if (!art) return;
  let lastTap = 0;
  art.addEventListener('pointerup', (e) => {
    const now = Date.now();
    if (now - lastTap < 320 && player.track) {
      lastTap = 0;
      const nowFav = toggleFavorite(player.track);
      buzz(16);
      const heart = document.createElement('span');
      heart.className = `heart-burst ${nowFav ? '' : 'off'}`;
      heart.textContent = nowFav ? '♥' : '♡';
      art.appendChild(heart);
      setTimeout(() => heart.remove(), 720);
      toast(nowFav ? '已收藏' : '已取消收藏', nowFav ? 'success' : 'info');
    } else {
      lastTap = now;
    }
  });
}

/* --------------------------- 长按歌曲行 --------------------------- */

function bindLongPress(trackById) {
  let timer = null;
  let start = null;
  let fired = false;

  const cancel = () => { clearTimeout(timer); timer = null; start = null; };

  document.addEventListener('pointerdown', (e) => {
    const row = e.target.closest('#view .track');
    if (!row || e.target.closest('button')) return;
    start = { x: e.clientX, y: e.clientY };
    fired = false;
    timer = setTimeout(() => {
      fired = true;
      // 长按松手若没产生 click（如 adb swipe），别让下一次真实点击被吞
      setTimeout(() => { fired = false; }, 400);
      const track = trackById(row.dataset.trackId);
      if (track) openTrackMenu(track);
    }, 480);
  });
  document.addEventListener('pointermove', (e) => {
    if (!start) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12) cancel();
  });
  document.addEventListener('pointerup', cancel);
  document.addEventListener('pointercancel', cancel);
  // 长按已触发时吞掉 click，避免同时开始播放
  document.addEventListener('click', (e) => {
    if (fired) {
      fired = false;
      e.stopPropagation();
      e.preventDefault();
    }
  }, true);
  document.addEventListener('contextmenu', (e) => {
    if (e.target.closest('#view .track, .q-row')) e.preventDefault();
  });
}

/* -------------------------------- 初始化 -------------------------------- */

export function initGestures({ trackById } = {}) {
  bindMiniGestures();
  bindSheetPager();
  bindDoubleTapCover();
  if (trackById) bindLongPress(trackById);

  $('sheetQueue')?.addEventListener('click', () => { buzz(8); openQueue(); });
  $('queueBtn')?.addEventListener('click', () => { buzz(8); openQueue(); });
  $('sheetMore')?.addEventListener('click', () => {
    if (player.track) openTrackMenu(player.track);
  });

  // 切歌触感 + 队列面板同步
  let lastTrackId = null;
  on('player', () => {
    const id = player.track?.id || null;
    if (id && lastTrackId && id !== lastTrackId) buzz(10);
    if (id) lastTrackId = id;
    if (queueRoot) renderQueueList();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeTrackMenu(); closeQueue(); }
  });
}

export { closeSheet };
