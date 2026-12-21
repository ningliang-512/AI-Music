import { shouldShowHint, markHintSeen } from './core/ux-prefs.js';
import { on, debounce } from './core/bus.js';
import { state, patch, updateSettings, updatePlatform, savePlaylists, saveFavorites, saveHistory, saveSettings } from './core/state.js';
import { buildBackup, assertNoSensitive, parseBackup, backupSummary, mergeBackupData } from './core/backup.js';
import { APP_VERSION } from './ui/changelog.js';
import { tokenClear, tokenHas } from './core/token-store.js';
import { searchAll, featuredAll, localSource, getSource } from './sources/index.js';
import { restore, resumePending, mountDirectory, mountFiles, scanLocalMedia, requestLocalMediaPermission, localMediaPermission } from './sources/local.js';
import * as storage from './core/storage.js';
import {
  playTracks, player, syncNativeMode, applyImportedQueue,
} from './core/player.js';
import {
  toggleFavorite, createPlaylist, renamePlaylist, deletePlaylist,
  removeTrackFromPlaylist, clearHistory, removeHistory, restoreHistory,
  removeTracksFromPlaylist, moveTracksBetweenPlaylists, sortPlaylist, importPlaylist,
} from './core/library.js';
import { statsDeleteTrack, statsDeleteAll, statsRestore, statsQuery } from './core/stats.js';
import {
  buildDailyRecommendations, localDateKey, serializeRecCache, parseRecCache,
  canManualRefresh, REC_CACHE_KEY, filterRecTracksByFeedback,
} from './core/recommendation.js';
import { loadFeedback } from './core/recommendation-feedback.js';
import { buildPlaylistExport, buildPlaylistTextExport, parsePlaylistImport } from './core/playlist-exchange.js';
import {
  discoverView, searchView, localView, favoritesView, historyView, statsView, reportView,
  libraryView, playlistView, settingsView, playlistNavHtml,
} from './ui/views.js';
import { icon } from './ui/icons.js';
import { initPlayerbar, isSheetOpen, closeSheet, openSleepModal, isLyricFull, exitLyricFull } from './ui/playerbar.js';
import { initGestures, bindHistorySwipe, isTrackMenuOpen, closeTrackMenu, isQueueOpen, closeQueue } from './ui/gestures.js';
import { buzz } from './core/haptics.js';
import { initTheme, applyTheme } from './ui/theme.js';
import { toast, countToast, promptDialog, confirmDialog, openAddToPlaylist, openSaveTracksToPlaylist, isModalOpen, closeModal, openModal } from './ui/modals.js';
import { parseShareLink, openOutchainDialog } from './ui/outchain.js';
import {
  importFromUrl, importConfig, registerCustomSources, removeCustomSource,
  NETEASE_SELF_HOST_SAMPLE,
} from './sources/custom.js';
import {
  registerPluginSources, scanPluginImport, importPluginFromUrl,
  confirmPluginInstall, setPluginEnabled, removePlugin, setPluginAllowPrivate,
} from './sources/plugin.js';

const $ = (sel) => document.querySelector(sel);
const view = document.getElementById('view');
const searchInput = document.getElementById('searchInput');

let listContext = [];
let pendingExportNotice = ''; // 0.44 歌单导出截断提示暂存，拼进原生导出结果 toast
// 0.17.1：曲目缓存 LRU 上限，频繁搜索/渲染不无限涨 JS 堆
const TRACK_CACHE_MAX = 600;
const trackCache = new Map();
function trackCacheSet(t) {
  trackCache.delete(t.id);
  trackCache.set(t.id, t);
  while (trackCache.size > TRACK_CACHE_MAX) {
    trackCache.delete(trackCache.keys().next().value);
  }
}
let searchController = null;
let searchSeq = 0;

/* -------------------------------- 路由 -------------------------------- */

function parseRoute() {
  const raw = decodeURIComponent(location.hash.replace(/^#/, '')) || 'discover';
  const [name, ...rest] = raw.split('/');
  return { name: name || 'discover', param: rest.join('/') || null };
}

/* 页面返回栈（0.9.1）：JS 自管，不依赖 WebView 历史。
   覆盖层（弹窗/菜单/队列/播放页）不进栈，返回时优先关闭；
   底部标签切换是根导航，重置栈；其余跳转入栈并记住滚动位置。 */
const mainEl = () => document.getElementById('main');
const currentHash = () => location.hash || '#discover';
let routeStack = [{ hash: currentHash(), scroll: 0 }];
let suppressHash = null;

function setHash(hash) {
  if (currentHash() === hash) { render(); return; }
  suppressHash = hash;
  location.hash = hash.slice(1);
}

function saveScroll() {
  const top = routeStack[routeStack.length - 1];
  if (top) top.scroll = mainEl()?.scrollTop || 0;
}

function navTo(path) {
  const hash = `#${path}`;
  if (currentHash() === hash) return;
  saveScroll();
  routeStack.push({ hash, scroll: 0 });
  setHash(hash);
}

function navRoot(path) {
  const hash = `#${path}`;
  routeStack = [{ hash, scroll: 0 }];
  setHash(hash);
}

function navReplace(path) {
  const hash = `#${path}`;
  routeStack[routeStack.length - 1] = { hash, scroll: 0 };
  setHash(hash);
}

/** 返回键处理：消费了返回 true，栈空且在主页面返回 false 交原生退后台。 */
function handleBack() {
  if (isModalOpen()) { closeModal(); return true; }
  if (isTrackMenuOpen()) { closeTrackMenu(); return true; }
  if (isQueueOpen()) { closeQueue(); return true; }
  if (isLyricFull()) { exitLyricFull(); return true; } // 0.47 全屏歌词先退一层，不收起播放页/不跳主页
  if (isSheetOpen()) { closeSheet(); return true; }
  if (routeStack.length > 1) {
    routeStack.pop();
    setHash(routeStack[routeStack.length - 1].hash);
    return true;
  }
  if (parseRoute().name !== 'discover') {
    navRoot('discover');
    return true;
  }
  return false;
}
window.__sonicHandleBack = handleBack;

function buildView() {
  const { name, param } = parseRoute();
  switch (name) {
    case 'search': return searchView();
    case 'local': return localView();
    case 'favorites': return favoritesView();
    case 'history': return historyView();
    case 'stats': return statsView();
    case 'report': return reportView();
    case 'library': return libraryView();
    case 'playlist': return playlistView(param);
    case 'settings': return settingsView(param);
    case 'discover':
    default: return discoverView();
  }
}

function updateNav() {
  const { name, param } = parseRoute();
  document.querySelectorAll('[data-route]').forEach((el) => {
    const route = el.dataset.route;
    const isActive = route === name || (route === 'library' && name === 'playlist');
    el.classList.toggle('on', isActive);
  });
  document.getElementById('playlistNav').innerHTML = playlistNavHtml(name === 'playlist' ? param : null);
  document.getElementById('backBtn').hidden = !(name === 'playlist' || name === 'settings');
}

function cacheTracks(list) {
  (list || []).forEach((t) => trackCacheSet(t));
}

function render() {
  maybeLongpressHint();
  const { html, tracks } = buildView();
  listContext = tracks || [];
  cacheTracks(listContext);
  cacheTracks(localSource.list());
  view.innerHTML = html;
  updateNav();
  syncActiveRows();
  // 0.23 历史左滑单删（每次 render 重绑，旧绑定自动解绑）
  bindHistorySwipe(
    parseRoute().name === 'history' ? view.querySelector('.track-list') : null,
    deleteHistoryTrack,
  );
}

function syncActiveRows() {
  const activeId = player.track?.id;
  document.querySelectorAll('#view .track').forEach((el) => {
    el.classList.toggle('is-active', Boolean(activeId) && el.dataset.trackId === activeId);
  });
}

/* -------------------------------- 搜索 -------------------------------- */

async function runSearch(query) {
  const q = query.trim();
  const seq = ++searchSeq;
  searchController?.abort();
  searchController = new AbortController();

  if (!q) {
    patch({ query: '', search: { status: 'idle', tracks: [], errors: [], seq } });
    if (parseRoute().name === 'search') render();
    return;
  }

  patch({ query: q, search: { status: 'loading', tracks: [], errors: [], seq, pending: -1 } });
  if (parseRoute().name !== 'search') navTo('search');
  else render();

  try {
    const { tracks, errors } = await searchAll(q, {
      signal: searchController.signal,
      onPartial: ({ tracks: pt, errors: pe, pending }) => {
        if (seq !== searchSeq || pending <= 0) return;
        cacheTracks(pt);
        patch({ search: { status: 'loading', tracks: pt, errors: pe, seq, pending } });
        if (parseRoute().name === 'search') render();
      },
    });
    if (seq !== searchSeq) return;
    cacheTracks(tracks);
    patch({ search: { status: 'ok', tracks, errors, seq } });
    render();
  } catch (err) {
    if (seq !== searchSeq) return;
    patch({ search: { status: 'error', tracks: [], errors: [{ source: 'all', code: err.code, message: err.message }], seq } });
    render();
  }
}

const searchDebounced = debounce((v) => runSearch(v), 400);

/* ------------------------------ 发现页数据 ------------------------------ */

async function loadDiscover() {
  patch({ discover: { status: 'loading', tracks: state.discover.tracks, errors: [] } });
  if (['discover'].includes(parseRoute().name)) render();
  const controller = new AbortController();
  try {
    const tracks = await featuredAll({ signal: controller.signal, limit: 12 });
    cacheTracks(tracks);
    patch({ discover: { status: 'ok', tracks, errors: [] } });
  } catch (err) {
    patch({ discover: { status: 'error', tracks: [], errors: [{ source: 'all', message: err.message }] } });
  }
  if (parseRoute().name === 'discover') render();
}

/* -------------------- 本地每日推荐（0.29，纯本地） --------------------
   画像来自 statsQuery 聚合 + 收藏/历史，候选来自 searchAll 聚合搜索；
   按本地日期缓存（白名单清洗），跨日刷新。失败只影响本区块，
   不影响继续听与热门推荐。设置关闭后不发任何偏好搜索。 */
let dailyRecSeq = 0;
// 0.30：反馈后立即从当前每日推荐移除命中曲目（不等刷新/跨日）
window.addEventListener('sonic:feedback', () => {
  const visible = filterRecTracksByFeedback(state.dailyRec.tracks || [], loadFeedback());
  if (visible.length !== (state.dailyRec.tracks || []).length) {
    patch({ dailyRec: { ...state.dailyRec, tracks: visible } });
    if (parseRoute().name === 'discover') render();
  }
});
let dailyRecLastManualMs = 0;
async function loadDailyRec({ force = false } = {}) {
  if (state.settings.localRecommendEnabled === false) {
    patch({ dailyRec: { status: 'off', tracks: [], date: '' } });
    if (parseRoute().name === 'discover') render();
    return;
  }
  const today = localDateKey();
  if (!force) {
    const cached = parseRecCache(storage.read(REC_CACHE_KEY, null), today);
    if (cached && cached.tracks.length) {
      // 0.30 P0-1：缓存按最新反馈再过滤，不喜欢立即生效
      const visible = filterRecTracksByFeedback(cached.tracks, loadFeedback());
      cacheTracks(visible);
      patch({ dailyRec: { status: 'ok', tracks: visible, date: today } });
      if (parseRoute().name === 'discover') render();
      return;
    }
  }
  const seq = ++dailyRecSeq;
  patch({ dailyRec: { status: 'loading', tracks: state.dailyRec.tracks, date: today } });
  if (parseRoute().name === 'discover') render();
  try {
    const res = await buildDailyRecommendations({
      stats: statsQuery(),
      favorites: state.favorites,
      history: state.history,
      searchFn: searchAll,
      feedback: loadFeedback(),
    });
    if (seq !== dailyRecSeq) return;
    cacheTracks(res.tracks);
    patch({ dailyRec: { status: res.status, tracks: res.tracks, date: today } });
    if (res.status === 'ok') {
      try { storage.write(REC_CACHE_KEY, serializeRecCache(today, res.tracks)); }
      catch { /* 缓存写失败不影响本次展示 */ }
    }
  } catch {
    if (seq !== dailyRecSeq) return;
    patch({ dailyRec: { status: 'error', tracks: [], date: today } });
  }
  if (parseRoute().name === 'discover') render();
}

/* ------------------------------ 事件委托 ------------------------------ */

function trackById(id) {
  return trackCache.get(id)
    ?? listContext.find((t) => t.id === id)
    ?? state.favorites.find((t) => t.id === id)
    ?? state.history.find((t) => t.id === id)
    ?? (state.dailyRec.tracks || []).find((t) => t.id === id)
    ?? state.playlists.flatMap((p) => p.tracks).find((t) => t.id === id)
    ?? null;
}

/** 历史单删（0.23）：删条目 + 软删除统计事件，toast 撤销一并恢复。
 *  删正在播放的曲目不影响播放；recordedTrackId 不变，暂停/恢复不重写。 */
function deleteHistoryTrack(id) {
  const track = state.history.find((t) => t.id === id);
  if (!track) return;
  const entry = removeHistory(track);
  if (!entry) return;
  const res = statsDeleteTrack(track);
  buzz(12);
  toast(`已删除「${track.title}」`, 'info', {
    actionLabel: '撤销',
    duration: 6000,
    onAction: () => {
      restoreHistory(entry);
      statsRestore(res.ids || []);
      toast('已恢复', 'success');
    },
  });
}

async function handleAction(act, el) {
  switch (act) {
    case 'update-check': {
      if (!window.SonicNative?.updateCheck) { toast('检查更新仅在安卓应用内可用', 'info'); return; }
      if (el.classList.contains('is-loading')) return;
      el.classList.add('is-loading'); el.setAttribute('aria-busy', 'true');
      const sub = el.querySelector('.mr-sub'); const oldSub = sub?.textContent;
      if (sub) sub.textContent = '正在检查更新…';
      el.dataset.restoreSub = oldSub || '';
      window.SonicNative.updateCheck(true);
      setTimeout(() => clearUpdateLoading(), 30000);
      return;
    }
    case 'fav': {
      const track = trackById(el.dataset.id);
      if (!track) return;
      const now = toggleFavorite(track);
      buzz(12);
      countToast(now ? 'fav' : 'unfav', now ? '已收藏' : '已取消收藏', now ? 'success' : 'info');
      return;
    }
    case 'add': {
      const track = trackById(el.dataset.id);
      if (track) openAddToPlaylist(track);
      return;
    }
    case 'filter': {
      patch({ sourceFilter: el.dataset.source });
      render();
      return;
    }
    case 'filter-preview': {
      const nextExclude = !state.searchFilters?.excludePreview;
      patch({ searchFilters: { ...state.searchFilters, excludePreview: nextExclude } });
      updateSettings({ searchExcludePreview: nextExclude });
      render();
      return;
    }
    case 'filter-clear': {
      patch({ sourceFilter: 'all', searchFilters: { excludePreview: false } });
      updateSettings({ searchExcludePreview: false });
      render();
      return;
    }
    case 'play-recent': {
      const idx = state.history.findIndex((t) => t.id === el.dataset.id);
      if (idx >= 0) playTracks(state.history, idx);
      return;
    }
    case 'suggest': {
      searchInput.value = el.dataset.q;
      runSearch(el.dataset.q);
      return;
    }
    case 'retry-search':
      runSearch(state.query);
      return;
    case 'reload-discover':
      loadDiscover();
      loadDailyRec();
      return;
    case 'refresh-daily-rec': {
      const now = Date.now();
      if (!canManualRefresh(dailyRecLastManualMs, now)) {
        toast('刷新太频繁，稍等一分钟再试', 'info');
        return;
      }
      dailyRecLastManualMs = now;
      loadDailyRec({ force: true });
      return;
    }
    case 'play-daily-rec':
      if (state.dailyRec.tracks.length) playTracks(state.dailyRec.tracks, 0);
      return;
    case 'save-daily-rec':
      openSaveTracksToPlaylist(state.dailyRec.tracks, `每日推荐 ${localDateKey()}`);
      return;
    case 'set-extra-source': {
      const key = el.dataset.source === 'jamendo' ? 'jamendoEnabled'
        : el.dataset.source === 'archive' ? 'archiveEnabled' : null;
      if (!key) return;
      updateSettings({ [key]: el.dataset.on === '1' });
      toast(el.dataset.on === '1' ? '已开启该音源' : '已隐藏该音源', 'success');
      render();
      return;
    }
    case 'set-local-recommend': {
      const on = el.dataset.on === '1';
      updateSettings({ localRecommendEnabled: on });
      render();
      loadDailyRec();
      return;
    }
    case 'remove-custom': {
      removeCustomSource(el.dataset.id);
      toast('已移除自定义音源', 'success');
      render();
      return;
    }
    case 'fill-custom-sample': {
      const form = el.closest('[data-form="custom-source"]');
      const box = form?.querySelector('[name="sourceJson"]');
      if (box) {
        box.value = JSON.stringify(NETEASE_SELF_HOST_SAMPLE, null, 2);
        box.focus();
        toast('已填入示例：先把 baseUrl 改成你部署的服务地址，再点导入', 'info');
      }
      return;
    }
    case 'plugin-toggle': {
      try {
        setPluginEnabled(el.dataset.id, el.dataset.enabled !== '1');
        toast('插件状态已更新', 'success');
        render();
      } catch (err) {
        toast(err.message || '操作失败', 'error');
      }
      return;
    }
    case 'plugin-allow-private': {
      try {
        setPluginAllowPrivate(el.dataset.id, el.dataset.allow !== '1');
        toast('插件局域网权限已更新', 'success');
        render();
      } catch (err) {
        toast(err.message || '操作失败', 'error');
      }
      return;
    }
    case 'plugin-remove': {
      const ok = await confirmDialog({
        title: '移除插件音源',
        message: '移除后该插件的脚本与配置将从本机删除。',
        confirmText: '移除',
        danger: true,
      });
      if (!ok) return;
      try {
        removePlugin(el.dataset.id);
        toast('已移除插件音源', 'success');
        render();
      } catch (err) {
        toast(err.message || '移除失败', 'error');
      }
      return;
    }
    case 'set-theme':
      applyTheme(el.dataset.theme);
      return;
    case 'set-auto-fallback':
      updateSettings({ autoFallback: el.dataset.on === '1' });
      render();
      return;
    case 'set-loudness':
      updateSettings({ loudnessEnabled: el.dataset.on === '1' });
      window.SonicNative?.loudnessSetEnabled?.(el.dataset.on === '1');
      render();
      return;
    case 'set-loudness-strength':
      updateSettings({ loudnessStrength: el.dataset.strength });
      window.SonicNative?.loudnessSetStrength?.(el.dataset.strength);
      render();
      return;
    case 'loudness-clear-cache':
      window.SonicNative?.loudnessClearCache?.();
      toast('已清除已学增益，将重新学习', 'success');
      render();
      return;
    case 'set-quality-tier':
      // 下一首生效：当前曲不中断重取链，避免播放中途卡顿/进度跳变
      updateSettings({ qualityTier: el.dataset.tier });
      syncNativeMode(); // 0.46 原生自动切歌按新档位取链
      toast('音质档位已保存，下一首生效', 'success');
      render();
      return;
    case 'refresh-diagnostics':
      render();
      return;
    case 'eq-edit-profile':
      window.SonicNative?.eqSetEditingProfile?.(el.dataset.key);
      render();
      return;
    case 'eq-set-enabled':
      // EQ 独立桥方法：不走 load()、不中断播放、不覆盖音量
      window.SonicNative?.eqSetEnabled?.(el.dataset.on === '1');
      render();
      return;
    case 'eq-preset':
      window.SonicNative?.eqApplyPreset?.(el.dataset.preset);
      render();
      return;
    case 'eq-save-preset': {
      // N2：输入上限与原生 1–20 字一致
      const name = await promptDialog({ title: '保存为预设', label: '预设名称', confirmText: '保存', maxLength: 20 });
      if (!name?.trim()) return;
      // N1：同名自定义预设覆盖前确认，取消不改原预设
      let existing = [];
      try {
        existing = JSON.parse(window.SonicNative?.eqState?.() || '{}').customPresets || [];
      } catch { existing = []; }
      if (existing.some((cp) => (typeof cp === 'string' ? cp : cp.name) === name.trim())) {
        const ok = await confirmDialog({
          title: '覆盖预设',
          message: `已存在自定义预设「${name.trim()}」，保存将覆盖原有曲线，确定吗？`,
          confirmText: '覆盖',
          danger: true,
        });
        if (!ok) return;
      }
      const st = JSON.parse(window.SonicNative?.eqSavePreset?.(name.trim()) || '{}');
      toast(st.error || `已保存预设「${name.trim()}」`, st.error ? 'error' : 'success');
      render();
      return;
    }
    case 'eq-rename-preset': {
      const oldName = el.dataset.preset;
      const name = await promptDialog({ title: '重命名预设', label: '预设名称', value: oldName, confirmText: '保存', maxLength: 20 }); // N2
      if (!name?.trim() || name.trim() === oldName) return;
      const st = JSON.parse(window.SonicNative?.eqRenamePreset?.(oldName, name.trim()) || '{}');
      toast(st.error || '已重命名', st.error ? 'error' : 'success');
      render();
      return;
    }
    case 'eq-delete-preset': {
      const name = el.dataset.preset;
      const ok = await confirmDialog({ title: '删除预设', message: `确定删除自定义预设「${name}」吗？`, confirmText: '删除', danger: true });
      if (!ok) return;
      // N4：读取返回 error，不固定成功提示
      const st = JSON.parse(window.SonicNative?.eqDeletePreset?.(name) || '{}');
      toast(st.error || '已删除预设', st.error ? 'error' : 'success');
      render();
      return;
    }
    case 'eq-reset-preset': {
      // N4：读取返回 error
      const st = JSON.parse(window.SonicNative?.eqResetPreset?.() || '{}');
      toast(st.error || '已恢复当前预设初始值', st.error ? 'error' : 'success');
      render();
      return;
    }
    case 'eq-reset-all': {
      const ok = await confirmDialog({ title: '恢复全部默认', message: '将关闭全部输出设备的均衡器、所有曲线归零并清除全部自定义预设，此操作不可撤销。', confirmText: '恢复默认', danger: true });
      if (!ok) return;
      const st = JSON.parse(window.SonicNative?.eqResetAll?.() || '{}');
      toast(st.error || '均衡器已恢复全部默认', st.error ? 'error' : 'success');
      render();
      return;
    }
    case 'open-sleep':
      openSleepModal();
      return;
    case 'sleep-cancel':
      window.SonicNative?.sleepCancel?.();
      toast('睡眠定时已取消', 'success');
      render();
      return;
    case 'sleep-extend':
      window.SonicNative?.sleepExtend?.(10);
      toast('已延长 10 分钟', 'success');
      render();
      return;
    case 'open-eq':
      closeSheet();
      navTo('settings/eq');
      return;
    case 'qq-login':
      window.SonicNative?.qqLogin?.();
      return;
    case 'netease-login':
      window.SonicNative?.neteaseLogin?.();
      return;
    case 'netease-logout':
      window.SonicNative?.neteaseLogout?.();
      toast('已退出网易云登录', 'success');
      render();
      return;
    case 'qq-logout':
      window.SonicNative?.qqLogout?.();
      toast('已退出 QQ 音乐登录', 'success');
      render();
      return;
    case 'bodian-login':
      window.SonicNative?.bodianLogin?.();
      return;
    case 'bodian-logout':
      window.SonicNative?.bodianLogout?.();
      toast('已退出波点登录', 'success');
      render();
      return;
    case 'clear-platform-token': {
      const id = el.dataset.platform;
      tokenClear(id);
      updatePlatform(id, { tokenConfigured: false });
      toast('令牌已清除', 'success');
      render();
      return;
    }
    case 'test-platform': {
      const src = getSource(el.dataset.platform);
      if (!src || typeof src.test !== 'function') return;
      const label = el.textContent;
      el.disabled = true;
      el.textContent = '测试中…';
      try {
        const count = await src.test();
        toast(`${src.name} 连接正常（返回 ${count} 条）`, 'success');
      } catch (err) {
        toast(`${src.name}：${err.message || '连接失败'}`, 'error');
      } finally {
        el.disabled = false;
        el.textContent = label;
      }
      return;
    }
    case 'open-outchain': {
      const link = await promptDialog({
        title: '官方分享链接',
        label: '粘贴网易云 / QQ 音乐 / 酷狗 歌曲分享链接',
        confirmText: '打开',
      });
      if (!link) return;
      const info = parseShareLink(link);
      if (!info) {
        toast('无法识别的分享链接，请确认链接指向歌曲页面', 'error');
        return;
      }
      openOutchainDialog(info);
      return;
    }
    case 'scan-local-media': {
      if (localMediaPermission() !== 'granted') {
        toast('请在系统弹窗中允许读取音乐', 'info');
        requestLocalMediaPermission();
        return;
      }
      try {
        const count = scanLocalMedia();
        toast(count ? `手机曲库已扫描：${count} 首` : '手机曲库里没有找到音乐', count ? 'success' : 'info');
        render();
      } catch (err) {
        toast(err.message || '扫描失败', 'error');
      }
      return;
    }
    case 'mount-dir': {
      try {
        const ok = await mountDirectory();
        if (ok) toast('本地目录已挂载', 'success');
      } catch (err) {
        toast(err.message || '挂载失败', 'error');
      }
      return;
    }
    case 'play-all-local': {
      const list = localSource.list();
      if (list.length) playTracks(list, 0);
      return;
    }
    case 'play-all-favorites':
      if (state.favorites.length) playTracks(state.favorites, 0);
      return;
    case 'play-playlist': {
      const pl = state.playlists.find((p) => p.id === el.dataset.id);
      const playable = (pl?.tracks || []).filter((t) => !t.pending);
      if (playable.length) playTracks(playable, 0);
      else if (pl?.tracks.length) toast('歌单曲目均为待匹配，暂不能播放', 'info');
      return;
    }
    case 'open-stats':
      navTo('stats');
      return;
    case 'open-report':
      navTo('report');
      return;
    case 'report-period':
      state.reportPeriod = el.dataset.period === 'month' ? 'month' : 'week';
      render();
      return;
    case 'clear-history': {
      if (await confirmDialog({ title: '清空播放历史', message: '将清空全部播放记录，并同步移出听歌统计。确定吗？', confirmText: '清空', danger: true })) {
        const snapshot = [...state.history];
        clearHistory();
        const res = statsDeleteAll();
        toast('播放历史已清空', 'success', {
          actionLabel: '撤销',
          duration: 6000,
          onAction: () => {
            state.history = snapshot;
            saveHistory();
            statsRestore(res.ids || []);
            render();
            toast('已恢复', 'success');
          },
        });
      }
      return;
    }
    case 'create-playlist': {
      const name = await promptDialog({ title: '新建歌单', label: '歌单名称', confirmText: '创建' });
      if (!name) return;
      try {
        const pl = createPlaylist(name);
        toast(`已创建「${pl.name}」`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    case 'rename-playlist': {
      const pl = state.playlists.find((p) => p.id === el.dataset.id);
      if (!pl) return;
      const name = await promptDialog({ title: '重命名歌单', value: pl.name, confirmText: '保存' });
      if (!name) return;
      try {
        renamePlaylist(pl.id, name);
        toast('歌单已重命名', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    case 'delete-playlist': {
      const pl = state.playlists.find((p) => p.id === el.dataset.id);
      if (!pl) return;
      const ok = await confirmDialog({
        title: '删除歌单', message: `确定删除「${pl.name}」吗？歌单内的歌曲不会被删除。`, confirmText: '删除', danger: true,
      });
      if (!ok) return;
      deletePlaylist(pl.id);
      navReplace('library');
      toast('歌单已删除', 'success');
      return;
    }
    case 'remove-from-playlist': {
      const ok = removeTrackFromPlaylist(el.dataset.pl, el.dataset.id);
      if (ok) toast('已从歌单移除', 'info');
      return;
    }
    case 'playlist-export':
    case 'playlist-export-txt': {
      const pl = state.playlists.find((p) => p.id === el.dataset.id);
      if (!pl) return;
      const isTxt = el.dataset.act === 'playlist-export-txt';
      const built = isTxt
        ? buildPlaylistTextExport(pl)
        : buildPlaylistExport(pl, { appVersion: APP_VERSION });
      const text = isTxt ? built.text : JSON.stringify(built, null, 2);
      const name = `sonic-playlist-${pl.name}.${isTxt ? 'txt' : 'json'}`;
      // 0.44 超 1000 首截断必须明说条数，不静默丢
      const notice = built.truncatedCount
        ? `歌单共 ${built.totalCount} 首，仅导出前 ${built.exportedCount} 首，截断 ${built.truncatedCount} 首`
        : '';
      if (window.SonicNative?.backupExportFile) {
        pendingExportNotice = notice;
        if (!window.SonicNative.backupExportFile(text, name)) {
          pendingExportNotice = '';
          toast('歌单过大，无法导出', 'error');
        }
      } else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([text], { type: isTxt ? 'text/plain' : 'application/json' }));
        a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        toast(`歌单已导出${notice ? `；${notice}` : ''}`, 'success');
      }
      return;
    }
    case 'playlist-import':
      pendingImportKind = 'playlist';
      if (window.SonicNative?.backupImportFile) window.SonicNative.backupImportFile();
      else document.getElementById('playlistFileInput')?.click();
      return;
    case 'playlist-batch': {
      const id = el.dataset.id;
      state.playlistBatch = state.playlistBatch?.id === id ? null : { id, selected: new Set() };
      render();
      return;
    }
    case 'playlist-batch-toggle': {
      const b = state.playlistBatch;
      if (!b) return;
      if (b.selected.has(el.dataset.id)) b.selected.delete(el.dataset.id);
      else b.selected.add(el.dataset.id);
      render();
      return;
    }
    case 'playlist-batch-delete': {
      const b = state.playlistBatch;
      if (!b?.selected.size) return;
      if (!await confirmDialog({ title: '批量删除', message: `从歌单移除已选 ${b.selected.size} 首？`, confirmText: '删除', danger: true })) return;
      const n = removeTracksFromPlaylist(el.dataset.id, [...b.selected]);
      state.playlistBatch = null;
      toast(`已移除 ${n} 首`, 'success');
      render();
      return;
    }
    case 'playlist-batch-move': {
      const b = state.playlistBatch;
      if (!b?.selected.size) return;
      const targets = state.playlists.filter((p) => p.id !== el.dataset.id);
      if (!targets.length) { toast('没有其他歌单可移动', 'info'); return; }
      const name = await promptDialog({ title: '移动到歌单', label: `输入目标歌单名（${targets.map((p) => p.name).join(' / ')}）`, confirmText: '移动' });
      const target = targets.find((p) => p.name === String(name || '').trim());
      if (!target) { if (name) toast('没找到这个歌单', 'error'); return; }
      const res = moveTracksBetweenPlaylists(el.dataset.id, target.id, [...b.selected]);
      state.playlistBatch = null;
      toast(`已移动 ${res.moved} 首到「${target.name}」`, 'success');
      render();
      return;
    }
    case 'playlist-sort':
      sortPlaylist(el.dataset.id, el.dataset.by);
      toast(el.dataset.by === 'artist' ? '已按歌手排序' : '已按歌名排序', 'success');
      render();
      return;
    case 'backup-export':
      exportBackup(false);
      return;
    case 'backup-export-scripts':
      exportBackup(true);
      return;
    case 'backup-import':
      if (window.SonicNative?.backupImportFile) window.SonicNative.backupImportFile();
      else document.getElementById('backupFileInput')?.click();
      return;
    case 'crash-toggle': {
      if (!window.SonicNative?.crashLogState) { toast('仅 App 内可用', 'warn'); return; }
      const st = JSON.parse(window.SonicNative.crashLogState());
      window.SonicNative.crashLogSetEnabled(!st.enabled);
      toast(!st.enabled ? '崩溃日志记录已开启（仅本机）' : '崩溃日志记录已关闭');
      return;
    }
    case 'crash-export': {
      const text = window.SonicNative?.crashLogText?.() || '';
      if (!text) { toast('暂无崩溃日志'); return; }
      if (window.SonicNative?.backupExportFile) window.SonicNative.backupExportFile(text, 'aoi-crash.log');
      return;
    }
    case 'crash-clear':
      window.SonicNative?.crashLogClear?.(); toast('崩溃日志已清空'); return;
    case 'reset-all': {      const ok = await confirmDialog({
        title: '清空全部本地数据',
        message: '收藏、歌单、播放历史与设置都会删除（音频文件不受影响）。确定继续吗？',
        confirmText: '清空',
        danger: true,
      });
      if (!ok) return;
      statsDeleteAll(); // 0.23 统计事件同步软删除
      storage.clearAll();
      location.reload();
      return;
    }
    default:
  }
}

/* 插件导入：展示扫描结果与域名清单，用户确认后才启用（安全审查在原生层） */
async function handlePluginScan(scan) {
  if (!scan?.ok) {
    const reasons = (scan?.rejects || ['未知原因']).join('；');
    toast(`插件未通过安全扫描，已拒绝：${reasons}`, 'error');
    return;
  }
  const isLx = scan.protocol === 'lx';
  const lines = [
    `插件：${scan.platform || '未命名'}${scan.version ? ' v' + scan.version : ''}`,
    `协议：${isLx ? 'LX 自定义源（仅取链，不提供搜索）' : 'MusicFree'}`,
    `来源：${scan.sourceLabel || '手动导入'}`,
    `联网域名（仅限以下域名，其余将被拦截）：${(scan.domains || []).join('、') || '无'}`,
    '密码类配置不会注入脚本：需要密码登录的插件（如 Navidrome）将无法使用',
    `能力：${(scan.capabilities || []).join('、') || '未声明'}`,
    ...(isLx ? [
      `声明源：${(scan.lxSources || []).join('/') || '未静态识别（以运行时 inited 为准）'}`,
      `音质档位：${(scan.lxQualitys || []).join('/') || '未声明'}`,
    ] : []),
    `版本哈希：${(scan.hash || '').slice(0, 16)}…（固定此版本，不自动更新）`,
  ];
  if (scan.warnings?.length) lines.push(`警告：${scan.warnings.join('；')}`);
  const ok = await confirmDialog({
    title: '确认导入插件音源',
    message: lines.join('\n'),
    confirmText: '确认启用',
  });
  if (!ok) return;
  const plugin = confirmPluginInstall(scan.pendingId);
  toast(`已启用插件音源「${plugin.platform}」`, 'success');
  render();
  loadDiscover();
}

window.__sonicPluginImportScanned = (scan) => {
  if (scan && scan.ok === false && scan.error) {
    toast(scan.error.message || '插件下载失败', 'error');
    return;
  }
  handlePluginScan(scan).catch((err) => toast(err.message || '导入失败', 'error'));
};


/* ---------------- 配置备份恢复（0.22.0） ---------------- */

function collectBackupData(includeScripts) {
  const bridge = window.SonicNative;
  let eq = null;
  let plugins = [];
  try { eq = bridge?.backupEqExport ? JSON.parse(bridge.backupEqExport()) : null; } catch { eq = null; }
  try { plugins = bridge?.backupPluginsExport ? JSON.parse(bridge.backupPluginsExport(includeScripts)) : []; } catch { plugins = []; }
  return {
    settings: state.settings,
    playlists: state.playlists,
    favorites: state.favorites,
    history: state.history,
    queue: storage.read('queue', { list: [], index: 0, position: 0 }),
    eq,
    plugins,
  };
}

function exportBackup(includeScripts) {
  try {
    const backup = buildBackup(collectBackupData(includeScripts), {
      includeScripts, appVersion: APP_VERSION,
    });
    assertNoSensitive(backup);
    const text = JSON.stringify(backup, null, 2);
    const name = `sonic-backup-${new Date().toISOString().slice(0, 10)}.json`;
    if (window.SonicNative?.backupExportFile) {
      if (!window.SonicNative.backupExportFile(text, name)) toast('备份过大，无法导出', 'error');
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('备份已导出', 'success');
    }
  } catch (err) {
    toast(err.message || '导出失败', 'error');
  }
}

window.__sonicBackupResult = (res) => {
  const notice = pendingExportNotice;
  pendingExportNotice = '';
  toast(`${res?.message || '导出完成'}${notice ? `；${notice}` : ''}`, res?.ok ? 'success' : 'info');
};
let pendingImportKind = 'backup';
function handlePlaylistImportText(text) {
  try {
    const parsed = parsePlaylistImport(text);
    const { playlist, added } = importPlaylist(parsed.name, parsed.tracks);
    toast(`已导入「${playlist.name}」${added} 首${parsed.pendingCount ? `，${parsed.pendingCount} 首待匹配` : ''}${parsed.invalidCount ? `，其中 ${parsed.invalidCount} 首来源/格式无效已转待匹配` : ''}${parsed.truncatedCount ? `，文件超上限截断 ${parsed.truncatedCount} 首未导入` : ''}`, 'success');
    render();
  } catch (err) { toast(err.message || '导入失败', 'error'); }
}
window.__sonicBackupImported = (res) => {
  if (!res?.ok) { toast(res?.message || '导入取消', 'info'); pendingImportKind = 'backup'; return; }
  if (pendingImportKind === 'playlist') { pendingImportKind = 'backup'; handlePlaylistImportText(res.text); return; }
  handleBackupImportText(res.text);
};

/** 事务日志：导入前快照全部 sonic.v1.* 原始值 + EQ，失败/崩溃后回滚。 */
function snapshotLocalData() {
  const snap = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k?.startsWith('sonic.v1.') && k !== 'sonic.v1.backupJournal') snap[k] = localStorage.getItem(k);
    }
  } catch { /* 快照失败则导入中止由调用方判断 */ }
  return snap;
}

function rollbackLocalData(snap) {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k?.startsWith('sonic.v1.')) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
    Object.entries(snap || {}).forEach(([k, v]) => localStorage.setItem(k, v));
  } catch { /* 回滚尽力而为 */ }
}

async function handleBackupImportText(text) {
  let backup;
  try {
    backup = parseBackup(text);
  } catch (err) {
    toast(err.message || '备份文件不合法', 'error');
    return;
  }
  const sum = backupSummary(backup);
  const preview = [
    `导出时间：${sum.exportedAt || '未知'}（Sonic ${sum.appVersion || '未知版本'}）`,
    `歌单 ${sum.playlists} 个（${sum.playlistTracks} 首）· 收藏 ${sum.favorites} · 历史 ${sum.history} · 队列 ${sum.queue}`,
    `自定义音源 ${sum.customSources}（凭证需重填）· EQ 自定义预设 ${sum.eqCustom}`,
    `插件 ${sum.plugins} 个（带脚本 ${sum.pluginScripts}，恢复后保持禁用）`,
    sum.ignoredCredentials ? '备份内含凭证字段，已按规则忽略（不恢复令牌），现有凭证不受影响。' : '登录凭证与播放地址不在备份内，不受影响。',
  ].join('\n');
  let mode = null;
  if (await confirmDialog({ title: '导入备份（合并）', message: `${preview}\n\n合并：与现有收藏/歌单/历史去重合并，设置以备份为准。`, confirmText: '合并导入' })) {
    mode = 'merge';
  } else if (await confirmDialog({
    title: '改为覆盖导入？', message: '覆盖将整体替换现有收藏、歌单、历史、队列与设置（登录凭证不受影响）。点取消则放弃导入。',
    confirmText: '覆盖导入', danger: true,
  })) {
    mode = 'overwrite';
  }
  if (!mode) return;

  const bridge = window.SonicNative;
  const snap = snapshotLocalData();
  let eqBefore = null;
  try { eqBefore = bridge?.backupEqExport ? JSON.parse(bridge.backupEqExport()) : null; } catch { eqBefore = null; }
  try {
    storage.write('backupJournal', { snap, eqBefore, at: Date.now() });
  } catch {
    toast('无法写入事务日志，已中止导入', 'error');
    return;
  }
  try {
    const current = {
      settings: state.settings, playlists: state.playlists,
      favorites: state.favorites, history: state.history,
      queue: storage.read('queue', { list: [], index: 0, position: 0 }),
    };
    const merged = mergeBackupData(current, backup, mode);
    // 凭证字段保留现值：platform / jamendoClientId 不在备份内
    const keepPlatform = state.settings.platform;
    const keepJamendo = state.settings.jamendoClientId;
    state.settings = { ...state.settings, ...merged.settings, platform: keepPlatform, jamendoClientId: keepJamendo };
    state.playlists = merged.playlists;
    state.favorites = merged.favorites;
    state.history = merged.history;
    saveSettings(); savePlaylists(); saveFavorites(); saveHistory();
    storage.write('queue', {
      queue: merged.queue.list, index: merged.queue.index,
      position: merged.queue.position || 0, savedAt: Date.now(),
    });
    // 自定义音源凭证槽位：已有令牌保留，新源留空待填
    (state.settings.customSources || []).forEach((cfg) => {
      const configured = tokenHas(`custom_${cfg.id}`);
      cfg.tokenConfigured = configured;
      updatePlatform(`custom_${cfg.id}`, {
        apiBase: cfg.baseUrl, tokenConfigured: configured,
      });
    });
    registerCustomSources();
    let pluginMsg = '';
    if (backup.eq && bridge?.backupEqRestore) {
      const r = JSON.parse(bridge.backupEqRestore(JSON.stringify(backup.eq), mode === 'merge'));
      if (!r.ok) throw new Error(r.error || 'EQ 恢复失败');
    }
    if (backup.plugins.length && bridge?.backupPluginsImport) {
      const r = JSON.parse(bridge.backupPluginsImport(
        JSON.stringify(backup.plugins), mode === 'overwrite'));
      if (!r.ok) throw new Error(r.error?.message || '插件恢复失败');
      pluginMsg = `；插件装入 ${r.installed}（已禁用，手动启用）、跳过 ${r.skipped}`
        + (r.rejected?.length ? `、拒绝 ${r.rejected.length}` : '');
    }
    storage.remove('backupJournal');
    // 0.46 导入队列同步 Service 权威（日志已清，崩溃不再回滚此步）
    try {
      applyImportedQueue(merged.queue.list, merged.queue.index, merged.queue.position || 0);
    } catch { /* 同步失败刷新后启动对齐兜底 */ }
    toast(`备份已${mode === 'merge' ? '合并' : '覆盖'}导入${pluginMsg}，正在刷新…`, 'success');
    setTimeout(() => location.reload(), 600);
  } catch (err) {
    rollbackLocalData(snap);
    if (eqBefore && bridge?.backupEqRestore) {
      try { bridge.backupEqRestore(JSON.stringify(eqBefore), false); } catch { /* 尽力 */ }
    }
    storage.remove('backupJournal');
    toast(`导入失败已回滚：${err.message || err}`, 'error');
    setTimeout(() => location.reload(), 600);
  }
}

function bindEvents() {
  document.addEventListener('click', (e) => {
    const navEl = e.target.closest('[data-nav]');
    if (navEl) {
      e.preventDefault();
      navTo(navEl.dataset.nav);
      return;
    }

    const actEl = e.target.closest('[data-act]');
    if (actEl) {
      const act = actEl.dataset.act;
      if (act === 'modal-close' || act === 'confirm') return; // 由弹窗自身处理
      e.preventDefault();
      handleAction(act, actEl);
      return;
    }

    const row = e.target.closest('.track');
    if (row && row.dataset.trackId && !e.target.closest('button')) {
      const idx = Number(row.dataset.index);
      if (listContext.length) playTracks(listContext, Number.isFinite(idx) ? idx : 0);
    }
  });

  document.addEventListener('input', (e) => {
    // EQ 滑杆（0.18.0）：实时下发原生（40ms 节流带尾随），只更新本行
    // dB 标签与填充，不整页重渲染、不丢拖动焦点；手动改动变「自定义」
    if (e.target.dataset?.eqBand !== undefined) {
      const input = e.target;
      const index = Number(input.dataset.eqBand);
      const levelMb = Number(input.value);
      const min = Number(input.min), max = Number(input.max);
      input.style.setProperty('--fill', `${Math.round(((levelMb - min) / (max - min)) * 100)}%`);
      const db = levelMb / 100;
      const label = document.getElementById(`eq-db-${index}`);
      if (label) label.textContent = db === 0 ? '0 dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
      document.querySelectorAll('[data-act="eq-preset"]').forEach((b) => b.classList.remove('on'));
      const warn = document.getElementById('eqGainWarn');
      if (warn) warn.hidden = ![...document.querySelectorAll('[data-eq-band]')].some((s) => Number(s.value) > 600);
      const custom = document.getElementById('eqCustomChip');
      if (custom) { custom.hidden = false; custom.classList.add('on'); }
      const now = Date.now();
      if (now - (input._eqSentAt || 0) >= 40) {
        input._eqSentAt = now;
        window.SonicNative?.eqSetBand?.(index, levelMb);
      } else {
        clearTimeout(input._eqTimer);
        input._eqTimer = setTimeout(() => {
          input._eqSentAt = Date.now();
          window.SonicNative?.eqSetBand?.(index, Number(input.value));
        }, 45);
      }
      return;
    }
    if (e.target.id === 'localSearchInput') {
      patch({ localQuery: e.target.value });
      const pos = e.target.selectionStart;
      render();
      const input = document.getElementById('localSearchInput');
      if (input) { input.focus(); input.setSelectionRange(pos, pos); }
    }
  });

  document.addEventListener('change', async (e) => {
    if (e.target.id === 'pluginFileInput') {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        await handlePluginScan(scanPluginImport(text, `文件导入：${file.name}`));
      } catch (err) {
        toast(err.message || '导入失败', 'error');
      }
      return;
    }
    if (e.target.id === 'playlistFileInput') {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) handlePlaylistImportText(await file.text());
      return;
    }
    if (e.target.id === 'backupFileInput') {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) handleBackupImportText(await file.text());
      return;
    }
    if (e.target.id === 'localFileInput') {
      try {
        const count = mountFiles(e.target.files);
        toast(`已载入 ${count} 个本地文件`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });

  document.addEventListener('submit', async (e) => {
    const customForm = e.target.closest('[data-form="custom-source"]');
    if (customForm) {
      e.preventDefault();
      const mode = e.submitter?.dataset.mode || 'url';
      const urlValue = customForm.querySelector('[name="sourceUrl"]').value.trim();
      const jsonValue = customForm.querySelector('[name="sourceJson"]').value.trim();
      try {
        if (mode === 'url') {
          if (!urlValue) throw new Error('请先填写配置 URL');
          const cfg = await importFromUrl(urlValue);
          toast(`已导入音源「${cfg.name}」`, 'success');
        } else {
          if (!jsonValue) throw new Error('请先粘贴 JSON 配置');
          const cfg = importConfig(jsonValue);
          toast(`已导入音源「${cfg.name}」`, 'success');
        }
        render();
        loadDiscover();
      } catch (err) {
        toast(err.message || '导入失败', 'error');
      }
      return;
    }

    const pluginForm = e.target.closest('[data-form="plugin-source"]');
    if (pluginForm) {
      e.preventDefault();
      const mode = e.submitter?.dataset.mode || 'url';
      try {
        if (mode === 'url') {
          const url = pluginForm.querySelector('[name="pluginUrl"]').value.trim();
          if (!url) throw new Error('请先填写插件链接');
          toast('正在下载并扫描插件…', 'info');
          importPluginFromUrl(url);
        } else {
          const code = pluginForm.querySelector('[name="pluginCode"]').value.trim();
          if (!code) throw new Error('请先粘贴插件脚本');
          await handlePluginScan(scanPluginImport(code, '粘贴导入'));
        }
      } catch (err) {
        toast(err.message || '导入失败', 'error');
      }
      return;
    }

    const jamendoForm = e.target.closest('[data-form="jamendo"]');
    if (jamendoForm) {
      e.preventDefault();
      const value = jamendoForm.querySelector('input').value.trim();
      updateSettings({ jamendoClientId: value });
      toast(value ? 'Jamendo client_id 已保存' : '已清空 Jamendo client_id', 'success');
      if (value) loadDiscover();
      return;
    }

    const platformForm = e.target.closest('[data-form="platform"]');
    if (platformForm) {
      e.preventDefault();
      const id = platformForm.dataset.platform;
      const apiBase = platformForm.querySelector('[name="apiBase"]').value.trim();
      const token = platformForm.querySelector('[name="token"]').value.trim();
      if (token) updatePlatform(id, { apiBase, token });
      else updatePlatform(id, { apiBase });
      const configured = Boolean(state.settings.platform?.[id]?.tokenConfigured);
      toast(apiBase && configured ? '平台配置已保存（令牌加密存储）' : '已保存（未配置令牌）', 'success');
      render();
      if (apiBase && configured) loadDiscover();
    }
  });

  document.querySelectorAll('[data-route]').forEach((el) => {
    el.addEventListener('click', () => navRoot(el.dataset.route));
  });

  document.getElementById('backBtn').addEventListener('click', () => {
    if (!handleBack()) navRoot('discover');
  });

  $('.kbd')?.addEventListener('click', () => searchInput.focus());

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });

  searchInput.addEventListener('input', (e) => searchDebounced(e.target.value));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearch(searchInput.value);
  });

  window.addEventListener('hashchange', () => {
    const hash = currentHash();
    if (suppressHash === hash) {
      suppressHash = null;
    } else if (routeStack.length > 1 && routeStack[routeStack.length - 2].hash === hash) {
      routeStack.pop();
    } else if (routeStack[routeStack.length - 1].hash !== hash) {
      saveScroll();
      routeStack.push({ hash, scroll: 0 });
    }
    render();
    const top = routeStack[routeStack.length - 1];
    document.getElementById('main').scrollTop = top?.scroll || 0;
    if (parseRoute().name === 'discover' && state.discover.status === 'idle') loadDiscover();
  });
}

/* -------------------------------- 初始化 -------------------------------- */

function injectIcons() {
  document.querySelectorAll('[data-icon]').forEach((el) => {
    el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon));
  });
  document.querySelectorAll('.sidebar-head .icon-btn').forEach((el) => {
    if (!el.innerHTML.trim()) el.innerHTML = icon('plus');
  });
  document.getElementById('createPlaylistBtn').addEventListener('click', async () => {
    const name = await promptDialog({ title: '新建歌单', label: '歌单名称', confirmText: '创建' });
    if (!name) return;
    try {
      createPlaylist(name);
      toast('歌单已创建', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

function syncLocalState() {
  const info = localSource.getState();
  patch({ local: info });
  render();
}

async function init() {
  // 0.22：上次导入中途崩溃留下的事务日志 -> 回滚到导入前快照
  try {
    const journal = storage.read('backupJournal', null);
    if (journal?.snap) {
      rollbackLocalData(journal.snap);
      if (journal.eqBefore && window.SonicNative?.backupEqRestore) {
        window.SonicNative.backupEqRestore(JSON.stringify(journal.eqBefore), false);
      }
      sessionStorage.setItem('sonic.backupRolledBack', '1');
      location.reload();
      return;
    }
  } catch { /* 日志损坏忽略 */ }
  initTheme();
  if (sessionStorage.getItem('sonic.backupRolledBack')) {
    sessionStorage.removeItem('sonic.backupRolledBack');
    setTimeout(() => toast('检测到未完成的备份导入，已回滚到导入前数据', 'warn'), 800);
  }
  injectIcons();
  initPlayerbar();
  initGestures({ trackById });
  bindEvents();
  registerCustomSources();
  registerPluginSources();

  on('toast', (payload) => toast(payload.message, payload.type));
  on('storage:error', (err) => toast(err?.message || '本地数据保存失败', 'error'));
  on('local:change', () => {
    syncLocalState();
    loadDiscover();
  });
  on('library', () => {
    const name = parseRoute().name;
    if (['playlist', 'library', 'favorites', 'history'].includes(name)) render();
    else updateNav();
  });
  on('history', () => {
    if (parseRoute().name === 'history') render();
  });
  on('player', syncActiveRows);
  on('audio:route', () => {
    // 输出路由变化（蓝牙连接/断开等）：诊断页实时刷新
    const r = parseRoute();
    if (r.name === 'settings' && r.param === 'diagnostics') render();
  });

  render();
  // 0.31：首帧绘制完成（双 rAF）后通知原生收起启动 overlay；
  // statsQuery 在 loadDailyRec 内同步走桥，延后到首帧之后不堵启动
  try {
    if (window.SonicNative?.isReducedMotion?.()) {
      document.documentElement.dataset.reducedMotion = 'true';
    }
  } catch { /* 桥不可用时忽略 */ }
  requestAnimationFrame(() => requestAnimationFrame(() => {
    try { window.SonicNative?.onFirstContentReady?.(); } catch { /* 网页版无桥 */ }
    setTimeout(() => loadDailyRec(), 0);
  }));
  loadDiscover();

  // 已授权过则自动扫描手机曲库（MediaStore）
  if (localMediaPermission() === 'granted') {
    try { scanLocalMedia(); } catch { /* 静默，下次手动扫 */ }
  }

  // 恢复上次本地目录授权
  const status = await restore();
  if (status === 'mounted') {
    syncLocalState();
  } else if (status === 'needs-permission') {
    toast('本地音乐目录需要重新授权，进入「本地音乐」点击恢复', 'warn');
    // 首次点击页面时尝试恢复授权（需要用户手势）
    const resume = async () => {
      document.removeEventListener('pointerdown', resume);
      const ok = await resumePending();
      if (ok) {
        toast('本地目录已恢复', 'success');
        syncLocalState();
      }
    };
    document.addEventListener('pointerdown', resume, { once: true });
  }
}

// 原生登录页返回/退出后刷新 QQ 状态（不重载页面，保播放队列）
window.__sonicLocalMediaChanged = () => {
  if (localMediaPermission() === 'granted') {
    try {
      const count = scanLocalMedia();
      toast(count ? `手机曲库已扫描：${count} 首` : '手机曲库里没有找到音乐', count ? 'success' : 'info');
    } catch (err) {
      toast(err.message || '扫描失败', 'error');
    }
  } else {
    toast('未授予音乐读取权限，本地曲库不可用', 'warn');
  }
  render();
};
/* 0.25 应用内更新事件 */
let updateModalVersion = '';
function clearUpdateLoading() {
  document.querySelectorAll('[data-act="update-check"].is-loading').forEach((el) => {
    el.classList.remove('is-loading'); el.removeAttribute('aria-busy');
    const sub = el.querySelector('.mr-sub');
    if (sub && el.dataset.restoreSub) sub.textContent = el.dataset.restoreSub;
  });
}
window.__sonicUpdateEvent = (json) => {
  let st; try { st = JSON.parse(json); } catch { return; }
  const bridge = window.SonicNative;
  clearUpdateLoading();
  if (st.status === 'latest' && st.manual) toast(`已是最新版本 ${st.current}`, 'success');
  else if (st.status === 'available') {
    if (updateModalVersion === st.version && isModalOpen()) return;
    updateModalVersion = st.version;
    const notes = String(st.notes || '').slice(0, 600).replace(/[<>&"]/g, '');
    openModal(`<div class="modal-body"><h2 class="modal-title">发现新版本 ${st.version}</h2>
      <p class="muted">当前 ${st.current}，覆盖安装保留登录与数据。</p>
      ${notes ? `<p class="muted" style="white-space:pre-wrap">${notes}</p>` : ''}
      <div class="modal-actions">
        <button type="button" class="btn ghost" id="updSkip">跳过此版本</button>
        <button type="button" class="btn ghost" data-act="modal-close">稍后</button>
        <button type="button" class="btn" id="updDl">下载更新</button>
      </div></div>`, { onMount: (modal, close) => {
        modal.querySelector('#updSkip').onclick = () => { bridge?.updateSkip?.(st.version); close(); };
        modal.querySelector('#updDl').onclick = () => { close(); toast('开始下载更新…', 'info'); bridge?.updateDownload?.(); };
      } });
  } else if (st.status === 'downloading') {
    toast(`更新下载中 ${st.progress}%`, 'info', { duration: 4000 });
  } else if (st.status === 'downloaded') {
    const playing = player.status === 'playing';
    confirmDialog({ title: '更新已下载', message: `Sonic ${st.version} 已校验通过。${playing ? '安装后应用将重启并中断当前播放。' : ''}现在安装吗？`, confirmText: '安装' })
      .then((ok) => { if (ok) { const err = bridge?.updateInstall?.(); if (err) toast(err, 'warn'); } });
  } else if (st.status === 'error' && st.manual) {
    toast(st.error || '更新失败', 'error', { actionLabel: '打开 Release 页', duration: 6000,
      onAction: () => bridge?.updateOpenRelease?.() });
  }
};
setTimeout(() => { try { window.SonicNative?.updateCheck?.(false); } catch {} }, 4000);
window.__sonicQqLoginChanged = () => render();
window.__sonicNeteaseLoginChanged = () => render();
window.__sonicBodianLoginChanged = () => render();

init();

// 0.13：删除 sw.js 注册——仓库内并无 sw.js 文件，Web/PWA 下注册必然失败只留控制台警告；
// 安卓壳内本就跳过注册。真要做 PWA 离线时再连同缓存策略一起补，不留半截。

// 0.41 长按菜单一次性提示：首次进入带歌曲列表的页面提示一次
let hintChecked = false;
function maybeLongpressHint() {
  if (hintChecked) return;
  if (!document.querySelector('.track-list .track, .track-row, [data-act="fav"]')) return;
  hintChecked = true;
  if (!shouldShowHint(state.settings, 'longpress')) return;
  updateSettings({ hintsSeen: markHintSeen(state.settings, 'longpress') });
  setTimeout(() => toast('长按歌曲可调教推荐', 'info', { duration: 3500 }), 600);
}
