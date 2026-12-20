import { escapeHtml, upgradeArtworkUrl } from '../core/utils.js';
import { state } from '../core/state.js';
import { player } from '../core/player.js';
import { sourceList, localSource, visibleSourceList, isSourceEnabled } from '../sources/index.js';
import { platformSources } from '../sources/platform/config.js';
import {
  pageHeader, trackRowHtml, emptyState, skeletonRows, sourceErrorsHtml, playlistCardHtml,
} from './render.js';
import { icon } from './icons.js';
import { APP_VERSION, CHANGELOG } from './changelog.js';
import { QUALITY_TIERS, normalizeTier, tierLabel } from '../core/quality.js';
import { sourceName } from '../sources/index.js';
import { statsQuery, formatListenMs, statsReportQuery, getReportRange, getPreviousComparableRange } from '../core/stats.js';
import { loadHealth, summarizeHealth } from '../core/source-health.js';
import { loadDiagnostics } from '../core/playback-diagnostics.js';
import { DAILY_REC_LABEL, HOT_REC_LABEL } from '../core/recommendation.js';
import { countBySource, filterSearchResults } from '../core/search-filters.js';

function qqNativeStatus() {
  try { return JSON.parse(window.SonicNative.qqStatus()); }
  catch { return { loggedIn: false, account: '' }; }
}
function neteaseNativeStatus() {
  try { return JSON.parse(window.SonicNative.neteaseStatus()); }
  catch { return { loggedIn: false, account: '' }; }
}
function bodianNativeStatus() {
  try { return JSON.parse(window.SonicNative.bodianStatus()); }
  catch { return { loggedIn: false, account: '' }; }
}
const isNativeShell = typeof window !== 'undefined' && window.SonicNative?.isNative?.();

const SOURCE_STATUS = {
  local: () => (state.local.count > 0 ? `共 ${state.local.count} 首（手机曲库 ${state.local.mediaCount || 0}）` : '未扫描手机曲库'),
  audius: () => '公开 API · 可用',
  archive: () => '公版录音 · 部分网络下较慢',
  itunes: () => '30 秒试听 · 可用',
  jamendo: () => (state.settings.jamendoClientId ? '已配置 client_id' : '需免费 client_id（设置页配置）'),
  netease: () => {
    if (isNativeShell) {
      return neteaseNativeStatus().loggedIn ? '已登录' : '未登录 · 免费曲可用';
    }
    return state.settings.platform?.netease?.tokenConfigured ? '已配置凭证' : '未配置凭证';
  },
  qqmusic: () => {
    if (isNativeShell) {
      const st = qqNativeStatus();
      return st.loggedIn ? `已登录${st.account ? `（${st.account}）` : ''}` : '未登录';
    }
    return state.settings.platform?.qqmusic?.tokenConfigured ? '已配置凭证' : '未配置凭证';
  },
  bodian: () => {
    if (isNativeShell) {
      const st = bodianNativeStatus();
      return st.loggedIn ? `已登录${st.account ? `（${st.account}）` : ''}` : '未登录 · 免费曲可用';
    }
    return '未登录 · 免费曲可用';
  },
  kugou: () => (state.settings.platform?.kugou?.tokenConfigured ? '已配置凭证' : '未配置凭证'),
  demo: () => '离线合成音源',
};

function rowOpts(track, index, extra = {}) {
  const active = player.track?.id === track.id;
  return {
    index,
    active,
    playing: active && player.status === 'playing',
    ...extra,
  };
}

function trackList(tracks, { asideFor, indexOffset = 0 } = {}) {
  return `<div class="track-list">${tracks.map((t, i) => trackRowHtml(t, rowOpts(t, indexOffset + i, {
    aside: asideFor ? asideFor(t) : '',
  }))).join('')}</div>`;
}

/* 0.29 本地每日推荐区块：失败/空/冷启动只占本区块，不影响继续听与热门推荐 */
function dailyRecSection() {
  if (state.settings.localRecommendEnabled === false) return { html: '', tracks: [] };
  const rec = state.dailyRec || { status: 'idle', tracks: [] };
  const head = (extra = '') => sectionHead(DAILY_REC_LABEL, extra);
  if (rec.status === 'loading' || rec.status === 'idle') {
    return { html: `${head()}<div class="track-list">${skeletonRows(3)}</div>`, tracks: [] };
  }
  if (rec.status === 'cold') {
    return {
      html: `${head()}<p class="muted rec-note">听几首歌、收藏喜欢的歌手后，这里会按你的听歌习惯每天推荐新歌（纯本地生成，可在「我的→播放」关闭）。</p>`,
      tracks: [],
    };
  }
  if (rec.status !== 'ok' || !rec.tracks.length) {
    return {
      html: `${head('<button class="btn sm ghost" data-act="refresh-daily-rec">刷新</button>')}<p class="muted rec-note">今天暂时没有生成推荐，稍后点刷新重试。</p>`,
      tracks: [],
    };
  }
  const actions = `<span class="rec-actions">
      <button class="btn sm" data-act="play-daily-rec">播放全部</button>
      <button class="btn sm ghost" data-act="save-daily-rec">存歌单</button>
      <button class="btn sm ghost" data-act="refresh-daily-rec">刷新</button>
    </span>`;
  return { html: `${head(actions)}${trackList(rec.tracks)}`, tracks: rec.tracks };
}

function sectionHead(title, extra = '') {
  return `<div class="section-head"><h2>${escapeHtml(title)}</h2>${extra}</div>`;
}

/* -------------------------------- 发现 -------------------------------- */

function sourceRows() {
  return `
    <div class="source-chips">
      ${visibleSourceList().map((s) => {
        const ready = s.isReady();
        const status = SOURCE_STATUS[s.id]?.() ?? (ready ? '可用' : '未就绪');
        let action = '';
        if (s.id === 'local' && state.local.count === 0) {
          action = isNativeShell
            ? '<button class="btn sm ghost" data-act="scan-local-media">扫描曲库</button>'
            : '<button class="btn sm ghost" data-act="mount-dir">挂载目录</button>';
        } else if (s.id === 'jamendo' && !state.settings.jamendoClientId) {
          action = '<button class="btn sm ghost" data-nav="settings/accounts">去配置</button>';
        } else if (s.id === 'qqmusic' && isNativeShell && !s.isReady()) {
          action = '<button class="btn sm" data-act="qq-login">去登录</button>';
        } else if (s.id === 'netease' && isNativeShell && !neteaseNativeStatus().loggedIn) {
          action = '<button class="btn sm" data-act="netease-login">去登录</button>';
        } else if (s.platform && !s.isReady()) {
          action = '<button class="btn sm ghost" data-nav="settings/accounts">去配置</button>';
        }
        return `
          <div class="source-chip ${action || !ready ? 'needs' : ''}" title="${escapeHtml(s.name)}：${escapeHtml(status)}">
            <span class="sr-avatar sm src-${escapeHtml(s.id)}">${escapeHtml(s.name.slice(0, 1))}<i class="dot ${ready ? 'on' : 'off'}"></i></span>
            <span class="sc-main"><span class="sc-name">${escapeHtml(s.name)}</span><span class="sc-status">${escapeHtml(status)}</span></span>
            ${action ? `<span class="sr-action">${action}</span>` : ''}
          </div>`;
      }).join('')}
    </div>`;
}

export function discoverView() {
  const { status, tracks, errors } = state.discover;
  const daily = dailyRecSection();
  let body;
  if (status === 'loading') body = `<div class="track-list">${skeletonRows(8)}</div>`;
  else if (status === 'error') {
    body = emptyState('加载推荐失败', errors[0]?.message || '请检查网络后重试',
      '<button class="btn" data-act="reload-discover">重试</button>');
  } else if (!tracks.length) {
    body = emptyState('还没有可播放的内容', '挂载本地音乐目录，或在「我的→账号与音源」配置后重试',
      '<button class="btn" data-act="mount-dir">挂载本地目录</button>');
  } else {
    body = trackList(tracks, { indexOffset: daily.tracks.length });
  }

  const recent = (state.history || []).slice(0, 8);
  const recentHtml = recent.length ? `
      ${sectionHead('继续听')}
      <div class="recent-row">${recent.map((t) => `
        <button class="recent-card" data-act="play-recent" data-id="${escapeHtml(t.id)}">
          ${t.artwork ? `<span class="rc-cover"><img src="${escapeHtml(upgradeArtworkUrl(t.artwork))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"></span>`
            : `<span class="rc-cover cover-ph" style="--c1:hsl(${(t.id.length * 47) % 360} 60% 55%);--c2:hsl(${(t.id.length * 47 + 42) % 360} 65% 42%)">${icon('music', 'ico')}</span>`}
          <span class="rc-title">${escapeHtml(t.title)}</span>
          <span class="rc-artist">${escapeHtml(t.artist)}</span>
        </button>`).join('')}
      </div>` : '';
  const hour = new Date().getHours();
  const greet = hour < 6 ? '夜深了' : hour < 12 ? '上午好' : hour < 18 ? '下午好' : '晚上好';
  return {
    html: `
      <header class="hero">
        <div class="hero-greet">${greet}</div>
        <div class="hero-sub">多音源聚合搜索与播放 · QQ / 网易云 / 波点 / 插件源</div>
      </header>
      ${recentHtml}
      ${daily.html}
      ${sectionHead(HOT_REC_LABEL)}
      ${sourceErrorsHtml(errors)}
      ${body}`,
    // 行点击按 data-index 索引 listContext：每日推荐在前、热门在后，索引须对齐
    tracks: [...daily.tracks, ...tracks],
  };
}

/* -------------------------------- 搜索 -------------------------------- */

function filterChips(tracks) {
  // 0.32：按完整来源计数（主曲目 + altTracks 折叠版本）
  const counts = countBySource(tracks);
  const chips = [{ id: 'all', label: '全部', count: tracks.length }];
  visibleSourceList().forEach((s) => {
    if (counts.has(s.id)) chips.push({ id: s.id, label: s.name, count: counts.get(s.id) });
  });
  const excludePreview = !!state.searchFilters?.excludePreview;
  return `<div class="chips">${chips.map((c) => `
    <button class="chip ${state.sourceFilter === c.id ? 'on' : ''}" data-act="filter" data-source="${escapeHtml(c.id)}">
      ${escapeHtml(c.label)}<span>${c.count}</span>
    </button>`).join('')}</div>
  <div class="filter-panel">
    <button class="chip ${excludePreview ? 'on' : ''}" data-act="filter-preview" aria-pressed="${excludePreview}">排除已标记试听</button>
    <span class="chip on" title="沿用现有排序">原唱优先</span>
    <span class="filter-note">试听标记仅 iTunes 等来源在搜索时提供，QQ/网易云/波点不标记；音质搜索阶段无字段，暂不筛选</span>
  </div>`;
}

export function searchView() {
  const { status, tracks, errors } = state.search;
  const q = state.query.trim();

  if (!q) {
    return {
      html: `
        ${pageHeader('搜索', '一次检索全部音源，结果按来源标注')}
        ${emptyState('输入关键词开始搜索', '支持 QQ / 网易云 / 波点、Audius、本地目录与插件源',
          '<div class="suggest"><button class="chip" data-act="suggest" data-q="lofi">lofi</button><button class="chip" data-act="suggest" data-q="piano">piano</button><button class="chip" data-act="suggest" data-q="ambient">ambient</button></div>')}`,
      tracks: [],
    };
  }

  if (status === 'loading') {
    // 骨架屏 + 渐进结果（0.9）：先到先显示，剩余音源以骨架占位
    const pending = state.search.pending;
    const filteredP = filterSearchResults(tracks, state.sourceFilter, state.searchFilters);
    const note = pending > 0
      ? `<div class="search-progress"><span class="sp-dot"></span>已返回 ${tracks.length} 条，还在检索 ${pending} 个音源…</div>`
      : `<div class="search-progress"><span class="sp-dot"></span>正在检索全部音源…</div>`;
    const bodyP = tracks.length
      ? `${filterChips(tracks)}${trackList(filteredP)}<div class="track-list">${skeletonRows(3)}</div>`
      : `<div class="track-list">${skeletonRows(8)}</div>`;
    return {
      html: `${pageHeader('搜索', `正在检索「${q}」`)}${note}${sourceErrorsHtml(errors)}${bodyP}`,
      tracks: filteredP,
    };
  }

  if (status === 'error') {
    return {
      html: `${pageHeader('搜索', `关键词：${q}`)}
        ${emptyState('搜索失败', errors[0]?.message || '请稍后重试', '<button class="btn" data-act="retry-search">重试</button>')}`,
      tracks: [],
    };
  }

  const filtered = filterSearchResults(tracks, state.sourceFilter, state.searchFilters);
  const body = filtered.length
    ? trackList(filtered)
    : tracks.length
      ? emptyState('筛选后没有结果', '当前来源/试听筛选把结果都过滤掉了', '<button class="btn" data-act="filter-clear">清除筛选</button>')
      : emptyState('没有找到匹配的歌曲', '换个关键词，或在设置中补齐音源配置');

  return {
    html: `
      ${pageHeader('搜索', `「${q}」共 ${tracks.length} 条结果`)}
      ${sourceErrorsHtml(errors)}
      ${filterChips(tracks)}
      ${body}`,
    tracks: filtered,
  };
}

/* -------------------------------- 本地 -------------------------------- */

export function localView() {
  const mounted = state.local.count > 0;
  const perm = state.local.mediaPermission;
  const head = pageHeader('本地音乐',
    mounted ? `${state.local.name || '已载入'} · 共 ${state.local.count} 首` : '音频文件不会上传，仅在本机播放',
    mounted ? '<button class="btn" data-act="play-all-local">播放全部</button>' : '');

  const scanBtn = isNativeShell
    ? `<button class="btn" data-act="scan-local-media">${perm === 'granted' ? '重新扫描手机曲库' : '扫描手机曲库（需授权）'}</button>`
    : '';
  const actions = `
    <div class="row-actions" style="margin:12px 0">
      ${scanBtn}
      <button class="btn sm ghost" data-act="mount-dir">挂载目录</button>
      <label class="btn sm ghost">选择文件<input type="file" id="localFileInput" multiple accept="audio/*" hidden></label>
    </div>`;

  if (!mounted) {
    return {
      html: `
        ${head}
        <div class="empty">
          ${icon('folder', 'ico empty-ico')}
          <div class="empty-title">还没有本地音乐</div>
          <div class="empty-desc">${isNativeShell
            ? '扫描手机曲库（MediaStore）即可离线播放手机里的音乐；也可以挂载目录或选择文件。'
            : '选择音乐文件夹后可离线播放，支持 mp3 / flac / m4a / wav / ogg 等格式。'}</div>
          <div class="empty-action">${actions}</div>
        </div>`,
      tracks: [],
    };
  }

  const q = (state.localQuery || '').trim().toLowerCase();
  const all = localSource.list();
  const tracks = q
    ? all.filter((t) => `${t.title} ${t.artist} ${t.album || ''}`.toLowerCase().includes(q))
    : all;
  return {
    html: `${head}${actions}
      <div class="searchbox" style="margin-bottom:12px">
        <input id="localSearchInput" type="search" placeholder="在本地曲库中搜索" value="${escapeHtml(state.localQuery || '')}" autocomplete="off">
      </div>
      ${tracks.length ? trackList(tracks) : emptyState('没有匹配的本地歌曲', '换个关键词试试')}`,
    tracks,
  };
}

/* ------------------------------ 收藏 / 历史 ------------------------------ */

export function favoritesView() {
  const tracks = state.favorites;
  return {
    html: `
      ${pageHeader('我的收藏', `${tracks.length} 首`, tracks.length ? '<button class="btn" data-act="play-all-favorites">播放全部</button>' : '')}
      ${tracks.length ? trackList(tracks) : emptyState('还没有收藏', '在任意歌曲右侧点击爱心即可收藏')}`,
    tracks,
  };
}

export function historyView() {
  const tracks = state.history;
  return {
    html: `
      ${pageHeader('播放历史', `最近 ${tracks.length} 首（同一首只保留最近一次，左滑可删单条）`,
        `<button class="btn sm ghost" data-act="open-stats">听歌统计</button>${tracks.length ? '<button class="btn sm ghost" data-act="clear-history">清空历史</button>' : ''}`)}
      ${tracks.length ? trackList(tracks) : emptyState('还没有播放记录', '播放过的歌曲会自动记录在这里')}`,
    tracks,
  };
}

/** 听歌统计（0.23）：纯本地，原生 SQLite 事件聚合；旧历史不补算。 */
export function statsView() {
  const st = statsQuery();
  if (!st.supported) {
    return {
      html: `${pageHeader('听歌统计', '纯本地统计，不上传')}
        ${emptyState('统计仅 App 内可用', '网页版没有原生播放事件存储，装到手机上后从此开始累计')}`,
      tracks: [],
    };
  }
  const since = st.sinceMs
    ? new Date(st.sinceMs).toLocaleDateString('zh-CN') : '—';
  const artistRows = (st.topArtists || []).map((a) => `
    <div class="stats-row"><span>${escapeHtml(a.artist)}</span>
    <span class="muted">${a.plays} 次 · ${formatListenMs(a.listenedMs)}</span></div>`).join('');
  const trackRows = (st.topTracks || []).map((t) => `
    <div class="stats-row"><span>${escapeHtml(t.title)}<span class="muted"> · ${escapeHtml(t.artist)}</span></span>
    <span class="muted">${t.plays} 次 · ${formatListenMs(t.listenedMs)}</span></div>`).join('');
  return {
    html: `
      ${pageHeader('听歌统计', `自 ${since} 起累计（旧历史不补算）`, '<button class="btn sm" data-act="open-report">听歌报告</button>')}
      <section class="card"><div class="stats-grid">
        <div><div class="stats-num">${formatListenMs(st.totalListenedMs)}</div><div class="muted">总收听时长</div></div>
        <div><div class="stats-num">${st.totalPlays} 次</div><div class="muted">有效播放（单次听满 30 秒）</div></div>
        <div><div class="stats-num">${formatListenMs(st.todayListenedMs)}</div><div class="muted">今日收听</div></div>
        <div><div class="stats-num">${st.totalEvents} 次</div><div class="muted">播放事件（含未听满）</div></div>
      </div></section>
      <section class="card"><h3>常听歌手</h3>
        ${artistRows || '<p class="muted">还没有数据，听满 30 秒的歌曲会开始累计。</p>'}</section>
      <section class="card"><h3>常听歌曲</h3>
        ${trackRows || '<p class="muted">还没有数据。</p>'}</section>
      <p class="muted">统计只存在本机；换源播放算同一次，倍速按实际收听时间计。删除历史条目会同步移出统计，可撤销。</p>`,
    tracks: [],
  };
}

/* ------------------------------ 0.33 听歌报告 ------------------------------ */

export function reportView() {
  const period = state.reportPeriod === 'month' ? 'month' : 'week';
  const now = Date.now();
  const range = getReportRange(period, now);
  const rep = statsReportQuery(range.startMs, range.endMs);
  const seg = `<div class="seg report-seg">
    <button class="${period === 'week' ? 'on' : ''}" data-act="report-period" data-period="week">本周</button>
    <button class="${period === 'month' ? 'on' : ''}" data-act="report-period" data-period="month">本月</button></div>`;
  if (!rep.supported) {
    return { html: `${pageHeader('听歌报告', '纯本地计算，不联网')}${seg}
      ${emptyState('报告仅 App 内可用', '网页版没有原生播放事件存储')}`, tracks: [] };
  }
  const prevRange = getPreviousComparableRange(period, now);
  const prev = statsReportQuery(prevRange.startMs, prevRange.endMs);
  const label = period === 'month' ? '本月' : '本周';
  const dailyMap = new Map((rep.daily || []).map((d) => [d.dayStartMs, d.listenedMs]));
  const days = [];
  for (let t = range.startMs; t < range.endMs;) {
    const d = new Date(t); const next = new Date(d); next.setDate(next.getDate() + 1);
    days.push({ t, ms: dailyMap.get(t) || 0, future: t > now });
    t = next.getTime();
  }
  const maxDay = Math.max(1, ...days.map((d) => d.ms));
  const dayBars = days.map((d) => {
    const dt = new Date(d.t);
    const name = period === 'week' ? '一二三四五六日'[(dt.getDay() + 6) % 7] : String(dt.getDate());
    const h = d.future ? 0 : Math.max(d.ms ? 6 : 2, Math.round(d.ms / maxDay * 64));
    return `<div class="report-day${d.future ? ' future' : ''}" title="${dt.toLocaleDateString('zh-CN')} · ${formatListenMs(d.ms)}">
      <div class="report-bar" style="height:${h}px"></div><span>${name}</span></div>`;
  }).join('');
  const artistRows = (rep.topArtists || []).map((a) => `
    <div class="stats-row"><span>${escapeHtml(a.artist)}</span>
    <span class="muted">${a.plays} 次 · ${formatListenMs(a.listenedMs)}</span></div>`).join('');
  const trackRows = (rep.topTracks || []).map((t) => `
    <div class="stats-row"><span>${escapeHtml(t.title)}<span class="muted"> · ${escapeHtml(t.artist)}</span></span>
    <span class="muted">${t.plays} 次 · ${formatListenMs(t.listenedMs)}</span></div>`).join('');
  let compare = '';
  if (prev.supported && prev.totalEvents > 0) {
    const diff = (cur, old) => old > 0 ? `${cur >= old ? '+' : ''}${Math.round((cur - old) / old * 100)}%` : '—';
    compare = `<section class="card"><h3>与上一周期同期对比（截至当前）</h3>
      <div class="stats-row"><span>收听时长</span><span class="muted">${formatListenMs(rep.totalListenedMs)}（${diff(rep.totalListenedMs, prev.totalListenedMs)}）</span></div>
      <div class="stats-row"><span>有效播放</span><span class="muted">${rep.totalPlays} 次（${diff(rep.totalPlays, prev.totalPlays)}）</span></div></section>`;
  }
  const empty = rep.totalEvents === 0;
  return {
    html: `
      ${pageHeader('听歌报告', `${label} · 本地数据，截至当前`)}
      ${seg}
      ${empty ? emptyState('数据还在积累', `${label}还没有播放记录，听几首歌后再来看`) : `
      <section class="card"><div class="stats-grid report-grid">
        <div><div class="stats-num">${formatListenMs(rep.totalListenedMs)}</div><div class="muted">收听时长</div></div>
        <div><div class="stats-num">${rep.totalPlays} 次</div><div class="muted">有效播放（听满 30 秒）</div></div>
        <div><div class="stats-num">${rep.uniqueTracks} 首</div><div class="muted">听过曲目（按来源标识去重）</div></div>
      </div></section>
      <section class="card"><h3>每日收听</h3><div class="report-days">${dayBars}</div></section>
      <section class="card"><h3>常听歌手</h3>${artistRows || '<p class="muted">还没有足够数据。</p>'}</section>
      <section class="card"><h3>常听歌曲</h3>${trackRows || '<p class="muted">还没有足够数据。</p>'}</section>
      ${compare}`}
      <p class="muted">按播放开始日归属，跨零点不拆分；纯本地计算，不进备份。</p>`,
    tracks: [],
  };
}

/* -------------------------------- 歌单 -------------------------------- */

export function libraryView() {
  return {
    html: `
      ${pageHeader('我的歌单', `${state.playlists.length} 个歌单`, '<button class="btn sm ghost" data-act="playlist-import">导入歌单</button><button class="btn" data-act="create-playlist">新建歌单</button><input type="file" id="playlistFileInput" accept=".json,.txt,application/json,text/plain" hidden>')}
      ${state.playlists.length
        ? `<div class="pl-grid">${state.playlists.map(playlistCardHtml).join('')}</div>`
        : emptyState('还没有歌单', '把喜欢的歌曲整理成歌单，随时播放',
          '<button class="btn" data-act="create-playlist">新建歌单</button>')}`,
    tracks: [],
  };
}

export function playlistView(id) {
  const pl = state.playlists.find((p) => p.id === id);
  if (!pl) {
    return { html: emptyState('歌单不存在', '它可能已被删除', '<button class="btn" data-nav="library">返回歌单</button>'), tracks: [] };
  }
  const tracks = pl.tracks;
  const playable = tracks.filter((t) => !t.pending);
  const pendingCount = tracks.length - playable.length;
  const batch = state.playlistBatch?.id === pl.id ? state.playlistBatch : null;
  const sel = batch ? batch.selected : new Set();
  const actions = `
    <button class="btn" data-act="play-playlist" data-id="${escapeHtml(pl.id)}" ${playable.length ? '' : 'disabled'}>播放全部</button>
    <button class="btn sm ghost" data-act="playlist-export" data-id="${escapeHtml(pl.id)}">导出 JSON</button>
    <button class="btn sm ghost" data-act="playlist-export-txt" data-id="${escapeHtml(pl.id)}">导出 TXT</button>
    <button class="btn sm ghost" data-act="playlist-batch" data-id="${escapeHtml(pl.id)}">${batch ? '完成' : '批量'}</button>
    <button class="btn sm ghost" data-act="rename-playlist" data-id="${escapeHtml(pl.id)}">重命名</button>
    <button class="btn sm ghost danger" data-act="delete-playlist" data-id="${escapeHtml(pl.id)}">删除</button>`;
  const batchBar = batch ? `
    <section class="card"><p class="muted">已选 ${sel.size} 首</p><div class="row-actions">
      <button class="btn sm ghost danger" data-act="playlist-batch-delete" data-id="${escapeHtml(pl.id)}" ${sel.size ? '' : 'disabled'}>批量删除</button>
      <button class="btn sm ghost" data-act="playlist-batch-move" data-id="${escapeHtml(pl.id)}" ${sel.size ? '' : 'disabled'}>移动到…</button>
      <button class="btn sm ghost" data-act="playlist-sort" data-id="${escapeHtml(pl.id)}" data-by="title">按歌名排序</button>
      <button class="btn sm ghost" data-act="playlist-sort" data-id="${escapeHtml(pl.id)}" data-by="artist">按歌手排序</button>
    </div></section>` : '';
  return {
    html: `
      ${pageHeader(pl.name, `${tracks.length} 首曲目${pendingCount ? ` · ${pendingCount} 首待匹配（不参与播放）` : ''} · 创建于 ${new Date(pl.createdAt).toLocaleDateString('zh-CN')}`, actions)}
      ${batchBar}
      ${tracks.length
        ? trackList(tracks, {
          asideFor: (t) => (batch
            ? `<button class="icon-btn act" data-act="playlist-batch-toggle" data-id="${escapeHtml(t.id)}" aria-label="选择">${sel.has(t.id) ? '☑' : '☐'}</button>`
            : `<button class="icon-btn act" data-act="remove-from-playlist" data-id="${escapeHtml(t.id)}" data-pl="${escapeHtml(pl.id)}" title="从歌单移除" aria-label="从歌单移除">${icon('close', 'ico')}</button>`),
        })
        : emptyState('歌单还是空的', '在歌曲的「更多」菜单里选择「添加到歌单」')}`,
    tracks: playable,
  };
}

/* -------------------------------- 设置 -------------------------------- */

function healthSection() {
  const table = loadHealth();
  const abnormal = [];
  const rows = visibleSourceList().map((src) => {
    const sum = summarizeHealth(table[src.id]);
    if (sum?.down) abnormal.push(src.name);
    const sub = src.noSearch
      ? '仅取链 · 搜索不适用'
      : (!sum ? '暂无数据'
        : `成功率 ${sum.rate}%（${sum.ok}/${sum.total}）· 平均 ${sum.avgMs}ms${sum.lastOkAt ? ` · 最近成功 ${new Date(sum.lastOkAt).toLocaleString('zh-CN')}` : ''}${sum.down ? ' · 疑似异常' : ''}${sum.lastError ? ` · 最近失败：${sum.lastError}` : ''}`);
    return `<div class="health-row"><span class="sr-main"><span class="sr-name">${escapeHtml(src.name)}</span><span class="sr-status">${escapeHtml(sub)}</span></span></div>`;
  }).join('');
  const diags = loadDiagnostics().slice(-5).reverse();
  const diagRows = diags.length ? diags.map((d) => `
    <div class="health-row"><span class="sr-main">
      <span class="sr-name">${escapeHtml(d.title || '未知曲目')} · ${escapeHtml(d.reason)}</span>
      <span class="sr-status">${escapeHtml(new Date(d.at).toLocaleString('zh-CN'))} · ${escapeHtml(d.source)} · ${escapeHtml(d.code)} · ${escapeHtml(d.action)}</span>
    </span></div>`).join('')
    : '<p class="muted">暂无播放故障记录</p>';
  const healthSummary = abnormal.length ? `${abnormal.length} 个疑似异常：${abnormal.join('、')}` : '全部正常';
  return `<details class="card fold"><summary><span class="fold-title">音源健康</span><span class="fold-sub ${abnormal.length ? 'warn' : ''}">${escapeHtml(healthSummary)}</span></summary>
    <p class="muted">搜索/取链/播放的本地统计，自动换源搜索单独计数；不进备份、不上传。</p><div class="health-list">${rows}</div>
    <h3>最近播放故障</h3><div class="health-list">${diagRows}</div></details>`;
}

function platformSection() {
  const rows = platformSources.map((p) => {
    if (p.id === 'netease' && isNativeShell) {
      const st = neteaseNativeStatus();
      return `
      <div class="platform-row">
        <div class="pr-head">
          <span class="pr-name">网易云音乐</span>
          <span class="dot ${st.loggedIn ? 'on' : 'off'}"></span>
          <span class="pr-state">${st.loggedIn ? '已登录' : '未登录（免费曲可用）'}</span>
          <button type="button" class="btn sm ghost pr-test" data-act="test-platform" data-platform="netease">测试连接</button>
        </div>
        <div class="row-actions">
          <button type="button" class="btn sm" data-act="netease-login">${st.loggedIn ? '重新登录' : '登录网易云'}</button>
          ${st.loggedIn ? '<button type="button" class="btn sm ghost danger" data-act="netease-logout">退出登录</button>' : ''}
        </div>
        <details class="pr-note"><summary>说明</summary><p class="muted">未登录可搜索与播放免费曲；登录后按账号权益音质。凭证加密保存在本机（Android Keystore），不上传、不进浏览器存储。</p></details>
      </div>`;
    }
    if (p.id === 'qqmusic' && isNativeShell) {
      const st = qqNativeStatus();
      return `
      <div class="platform-row">
        <div class="pr-head">
          <span class="pr-name">QQ 音乐</span>
          <span class="dot ${st.loggedIn ? 'on' : 'off'}"></span>
          <span class="pr-state">${st.loggedIn ? `已登录${st.account ? `（${escapeHtml(st.account)}）` : ''}` : '未登录'}</span>
          <button type="button" class="btn sm ghost pr-test" data-act="test-platform" data-platform="qqmusic" ${st.loggedIn ? '' : 'disabled'}>测试连接</button>
        </div>
        <div class="row-actions">
          <button type="button" class="btn sm" data-act="qq-login">${st.loggedIn ? '重新登录' : '登录 QQ 音乐'}</button>
          ${st.loggedIn ? '<button type="button" class="btn sm ghost danger" data-act="qq-logout">退出登录</button>' : ''}
        </div>
        <details class="pr-note"><summary>说明</summary><p class="muted">登录凭证加密保存在本机（Android Keystore），不上传、不进浏览器存储。只播放你账号权益内的内容。</p></details>
      </div>`;
    }
    if (p.id === 'bodian' && isNativeShell) {
      const st = bodianNativeStatus();
      return `
      <div class="platform-row">
        <div class="pr-head">
          <span class="pr-name">波点音乐</span>
          <span class="dot ${st.loggedIn ? 'on' : 'off'}"></span>
          <span class="pr-state">${st.loggedIn ? `已登录${st.account ? `（${escapeHtml(st.account)}）` : ''}` : '未登录（免费曲可用）'}</span>
          <button type="button" class="btn sm ghost pr-test" data-act="test-platform" data-platform="bodian">测试连接</button>
        </div>
        <div class="row-actions">
          <button type="button" class="btn sm" data-act="bodian-login">${st.loggedIn ? '重新扫码登录' : '扫码登录波点'}</button>
          ${st.loggedIn ? '<button type="button" class="btn sm ghost danger" data-act="bodian-logout">退出登录</button>' : ''}
        </div>
        <details class="pr-note"><summary>说明</summary><p class="muted">未登录可搜索与播放免费曲、取歌词；扫码登录后付费曲按账号权益播放（无权益仍不冒充完整曲）。本机无法自扫，可用另一台设备扫，或保存二维码后在波点 App 内从相册扫码。凭证加密保存在本机（Android Keystore）。</p></details>
      </div>`;
    }
    const creds = state.settings.platform?.[p.id] || {};
    const ready = Boolean(creds.apiBase && creds.tokenConfigured);
    return `
      <form class="platform-row" data-form="platform" data-platform="${p.id}">
        <div class="pr-head">
          <span class="pr-name">${escapeHtml(p.name)}</span>
          <span class="dot ${ready ? 'on' : 'off'}"></span>
          <span class="pr-state">${ready ? '已配置' : '未配置'}</span>
          <button type="button" class="btn sm ghost pr-test" data-act="test-platform" data-platform="${p.id}" ${ready ? '' : 'disabled'}>测试连接</button>
          <a class="pr-doc" href="${escapeHtml(p.docUrl)}" target="_blank" rel="noopener noreferrer">开放平台</a>
        </div>
        <details class="pr-note" ${ready ? '' : ''}><summary>${ready ? '修改配置' : '填写配置'}</summary>
        <div class="pr-inputs">
          <input name="apiBase" type="url" placeholder="API Base（合作方提供）" value="${escapeHtml(creds.apiBase || '')}" autocomplete="off">
          <input name="token" type="password" placeholder="${creds.tokenConfigured ? '令牌已配置（加密存储），留空不改' : 'Access Token'}" value="" autocomplete="off">
          <button class="btn sm" type="submit">保存</button>
          ${creds.tokenConfigured ? `<button class="btn sm ghost danger" type="button" data-act="clear-platform-token" data-platform="${p.id}">清除令牌</button>` : ''}
        </div></details>
      </form>`;
  }).join('');

  return `
    <section class="card">
      <h3>平台账号接入</h3>
      <p class="muted compact-note">凭证加密存本机；未配置的平台自动跳过。</p>
      <div class="platform-list">${rows}</div>
    </section>`;
}

function pluginSourceSection() {
  const bridge = typeof window !== 'undefined' ? window.SonicNative : null;
  if (!bridge?.pluginList) return '';
  let plugins = [];
  try { plugins = JSON.parse(bridge.pluginList()) || []; } catch { plugins = []; }
  const rows = plugins.length
    ? `<div class="custom-list">${plugins.map((p) => `
        <div class="custom-row">
          <div class="cr-main">
            <span class="cr-name">${escapeHtml(p.platform)}${p.version ? ' v' + escapeHtml(p.version) : ''}${p.preset ? '（预置）' : ''}${p.protocol === 'lx' ? '（LX·仅取链）' : ''}</span>
            <span class="cr-url">${escapeHtml(p.protocol === 'lx'
              ? `声明源 ${(p.lxSources || []).join('/') || '运行时确认'} · ${(p.domains || []).join('、') || '无联网域名'}`
              : ((p.domains || []).join('、') || '无联网域名'))}</span>
          </div>
          ${(p.blockedDomains || []).length ? `<span class="cr-url">已拦截域名：${escapeHtml((p.blockedDomains || []).join('、'))}</span>` : ''}
          <span class="dot ${p.enabled ? 'on' : 'off'}" title="${p.enabled ? '已启用' : '已禁用'}"></span>
          <button type="button" class="btn sm ghost" data-act="plugin-allow-private" data-id="${escapeHtml(p.id)}" data-allow="${p.allowPrivateNetwork ? '1' : '0'}" title="自建局域网服务类插件才需要开启">${p.allowPrivateNetwork ? '局域网：开' : '局域网：关'}</button>
          <button type="button" class="btn sm ghost" data-act="plugin-toggle" data-id="${escapeHtml(p.id)}" data-enabled="${p.enabled ? '1' : '0'}">${p.enabled ? '禁用' : '启用'}</button>
          <button type="button" class="btn sm ghost danger" data-act="plugin-remove" data-id="${escapeHtml(p.id)}">移除</button>
        </div>`).join('')}</div>`
    : '<p class="muted custom-empty">还没有导入插件音源</p>';
  return `
    <section class="card">
      <h3>插件音源（MusicFree / LX 协议）</h3>
      <p class="muted">导入 MusicFree 插件脚本后参与聚合搜索；LX 自定义源脚本仅取链（不提供搜索，播不了时作为换源候选）。脚本在隔离沙箱中运行，碰不到登录凭证与本地数据，密码类配置不会注入脚本（需要密码登录的插件如 Navidrome 无法使用）；联网仅限导入时确认的域名、默认禁止访问局域网，版本固定不自动更新。导入前会先扫描并展示结果，确认后才启用。</p>
      <form data-form="plugin-source" class="custom-form">
        <div class="inline-form">
          <input name="pluginUrl" type="url" placeholder="https://example.com/plugin.js" autocomplete="off">
          <button class="btn" type="submit" data-mode="url">从链接导入</button>
        </div>
        <textarea name="pluginCode" rows="4" spellcheck="false" placeholder="或粘贴插件脚本代码，然后点下方按钮"></textarea>
        <div class="row-actions">
          <button class="btn sm ghost" type="submit" data-mode="code">导入粘贴的脚本</button>
          <label class="btn sm ghost">选择文件<input type="file" id="pluginFileInput" accept=".js,.txt" hidden></label>
        </div>
      </form>
      ${rows}
    </section>`;
}

function customSourceSection() {
  const list = state.settings.customSources || [];
  const rows = list.length
    ? `<div class="custom-list">${list.map((c) => `
        <div class="custom-row">
          <div class="cr-main">
            <span class="cr-name">${escapeHtml(c.name)}</span>
            <span class="cr-url">${escapeHtml(c.baseUrl)}</span>
          </div>
          <span class="dot on" title="已启用"></span>
          <button type="button" class="btn sm ghost danger" data-act="remove-custom" data-id="${escapeHtml(c.id)}">移除</button>
        </div>`).join('')}</div>`
    : '<p class="muted custom-empty">还没有导入自定义音源</p>';

  const sample = {
    name: '我的 NAS',
    baseUrl: 'https://nas.example.com/api',
    token: '',
    search: {
      path: '/search',
      queryParam: 'q',
      list: 'data.songs',
      id: 'id',
      title: 'name',
      artist: 'artist',
      album: 'album',
      duration: 'duration',
      artwork: 'cover',
      audioUrl: 'url',
    },
  };

  return `
    <section class="card">
      <h3>自定义音源导入</h3>
      <p class="muted">导入一份 HTTP 接口配置即可新增音源，适用于 NAS、自建音乐 API 或自建网关。导入后立即参与聚合搜索，可随时移除。</p>
      <form data-form="custom-source" class="custom-form">
        <div class="inline-form">
          <input name="sourceUrl" type="url" placeholder="https://example.com/music.json" autocomplete="off">
          <button class="btn" type="submit" data-mode="url">从 URL 导入</button>
        </div>
        <textarea name="sourceJson" rows="6" spellcheck="false" placeholder="或直接粘贴 JSON 配置，然后点下方按钮导入"></textarea>
        <div class="row-actions">
          <button class="btn sm ghost" type="submit" data-mode="json">导入粘贴的 JSON</button>
          <button class="btn sm ghost" type="button" data-act="fill-custom-sample">填入示例：自建网易云 API</button>
        </div>
      </form>
      ${rows}
      <details class="custom-doc">
        <summary>配置格式</summary>
        <pre>${escapeHtml(JSON.stringify(sample, null, 2))}</pre>
        <p class="muted">必填：name、baseUrl、search.path、search.list、search.id，以及 search.audioUrl 或 stream.path 之一。字段路径支持 <code>a.b.0.c</code> 形式。若接口需要令牌，填 token 并可用 "auth": "query" 改为查询参数传递。</p>
      </details>
    </section>`;
}

function appearanceSection() {
  const theme = ['dark','system'].includes(state.settings.theme) ? state.settings.theme : 'light';
  return `
    <section class="card">
      <div class="theme-row">
        <div class="tr-main">
          <h3>深浅色</h3>
          <p class="muted">选择保存在本机；跟随系统时随系统深色模式自动切换，顶栏按钮可快速切手动。</p>
        </div>
        <div class="seg" role="group" aria-label="深浅色">
          <button type="button" class="${theme === 'light' ? 'on' : ''}" data-act="set-theme" data-theme="light">浅色</button>
          <button type="button" class="${theme === 'dark' ? 'on' : ''}" data-act="set-theme" data-theme="dark">深色</button>
          <button type="button" class="${theme === 'system' ? 'on' : ''}" data-act="set-theme" data-theme="system">跟随系统</button>
        </div>
      </div>
    </section>`;
}

/* ------------------------------ 设置（0.14 分级） ------------------------------
   顶层「我的」只放分类入口（图标+标题+状态摘要+›），点进二级页；
   音源与插件、关于 Aoi 再分三级（插件/自定义源、更新日志）。
   路由 settings/<section>，返回栈由 main.js 自管：二级返回顶层、三级返回二级。 */

function pluginListSafe() {
  const bridge = typeof window !== 'undefined' ? window.SonicNative : null;
  if (!bridge?.pluginList) return [];
  try { return JSON.parse(bridge.pluginList()) || []; } catch { return []; }
}

function loggedSummary() {
  if (!isNativeShell) return '平台账号接入';
  const parts = [];
  parts.push(qqNativeStatus().loggedIn ? 'QQ 已登录' : 'QQ 未登录');
  parts.push(neteaseNativeStatus().loggedIn ? '网易云已登录' : '网易云未登录');
  parts.push('波点免费曲');
  return parts.join(' · ');
}

function menuRow({ nav, ico, cls, title, sub, value = '' }) {
  return `
    <button type="button" class="menu-row" data-nav="${nav}">
      <span class="g-ico ${cls}">${icon(ico, 'ico')}</span>
      <span class="mr-main">
        <span class="mr-title">${escapeHtml(title)}</span>
        ${sub ? `<span class="mr-sub">${escapeHtml(sub)}</span>` : ''}
      </span>
      ${value ? `<span class="mr-value">${escapeHtml(value)}</span>` : ''}
      <span class="mr-chev">${icon('chevron', 'ico')}</span>
    </button>`;
}

function settingsRootView() {
  const theme = state.settings.theme === 'dark' ? '深色' : '浅色';
  const plugins = pluginListSafe();
  const enabledPlugins = plugins.filter((x) => x.enabled).length;
  const customCount = (state.settings.customSources || []).length;
  return {
    html: `
      ${pageHeader('我的', `Aoi ${APP_VERSION} · 所有数据仅保存在本机`)}
      <div class="settings">
        <div class="menu-card">
          ${menuRow({ nav: 'settings/accounts', ico: 'user', cls: 'g-source', title: '账号与音源', sub: loggedSummary() })}
          ${menuRow({ nav: 'settings/playback', ico: 'play', cls: 'g-play', title: '播放', sub: `音质 ${tierLabel(state.settings.qualityTier)} · 自动换源${state.settings.autoFallback === false ? '关' : '开'}` })}
          ${menuRow({ nav: 'settings/appearance', ico: 'moon', cls: 'g-appear', title: '外观', sub: '深浅色', value: theme })}
        </div>
        <div class="menu-card">
          ${menuRow({ nav: 'settings/sources', ico: 'puzzle', cls: 'g-plugin', title: '音源与插件', sub: `插件 ${enabledPlugins}/${plugins.length} 已启用 · 自定义 ${customCount} 个` })}
          ${menuRow({ nav: 'settings/local', ico: 'folder', cls: 'g-local', title: '本地与分享', sub: state.local.count ? `本地共 ${state.local.count} 首` : '扫描曲库 · 官方分享链接' })}
          ${menuRow({ nav: 'settings/data', ico: 'database', cls: 'g-data', title: '数据管理', sub: '收藏、歌单、历史与设置都在本机' })}
        </div>
        <div class="menu-card">
          ${menuRow({ nav: 'settings/about', ico: 'info', cls: 'g-about', title: '关于 Aoi', sub: '版本与更新日志', value: APP_VERSION })}
        </div>
      </div>`,
    tracks: [],
  };
}

function subPage(title, subtitle, bodyHtml) {
  return {
    html: `
      ${pageHeader(title, subtitle)}
      <div class="settings">${bodyHtml}</div>`,
    tracks: [],
  };
}

function extraSourceRow(id, name, desc) {
  const on = isSourceEnabled(id);
  return `
    <div class="theme-row">
      <div class="tr-main"><h3>${name}</h3><p class="muted">${desc}</p></div>
      <div class="seg" role="group" aria-label="${name}">
        <button type="button" class="${on ? 'on' : ''}" data-act="set-extra-source" data-source="${id}" data-on="1">开</button>
        <button type="button" class="${on ? '' : 'on'}" data-act="set-extra-source" data-source="${id}" data-on="0">关</button>
      </div>
    </div>`;
}

function jamendoSection() {
  const configured = Boolean(state.settings.jamendoClientId);
  const anyOn = isSourceEnabled('jamendo') || isSourceEnabled('archive');
  return `
    <details class="card fold">
      <summary><span class="fold-title">更多音源</span><span class="fold-sub">${anyOn ? 'Jamendo / Archive 已开启' : 'Jamendo / Archive 已隐藏'}</span></summary>
      <p class="muted">这两个源默认隐藏、不参与聚合搜索；需要时在这里开回。</p>
      ${extraSourceRow('jamendo', 'Jamendo', 'CC 授权独立曲库，需免费 client_id')}
      ${extraSourceRow('archive', 'Internet Archive', '公版录音与现场实录，部分网络下较慢')}
      <p class="muted">Jamendo client_id${configured ? '（已配置）' : ''}：前往 devportal.jamendo.com 免费注册应用即可获得。</p>
      <form data-form="jamendo" class="inline-form">
        <input id="jamendoIdInput" type="text" placeholder="填写 client_id" value="${escapeHtml(state.settings.jamendoClientId)}" autocomplete="off">
        <button class="btn" type="submit">保存</button>
      </form>
    </details>`;
}

function sleepStatusSafe() {
  const bridge = typeof window !== 'undefined' ? window.SonicNative : null;
  if (!bridge?.sleepState) return null;
  try { return JSON.parse(bridge.sleepState()); } catch { return null; }
}

function sleepStatusText(st) {
  if (!st) return '仅 App 内可用';
  if (st.latch) return '已停止播放（手动播放后恢复）';
  if (st.mode === 'timer') {
    return `剩 ${Math.max(1, Math.ceil((st.remainingMs || 0) / 60000))} 分钟，到时渐弱暂停`;
  }
  if (st.mode === 'endTrack') return '播完当前曲后停止';
  if (st.mode === 'endQueue') return '播完队列后停止';
  return '未开启';
}

function playbackSection() {
  const sleep = sleepStatusSafe();
  const sleepActive = Boolean(sleep && ((sleep.mode && sleep.mode !== 'off') || sleep.latch));
  const tier = normalizeTier(state.settings.qualityTier);
  const tierDesc = QUALITY_TIERS.find((t) => t.id === tier)?.desc || '';
  return `
    <section class="card">
      <div class="theme-row quality-row">
        <div class="tr-main">
          <h3>音质优先档位</h3>
          <p class="muted">${escapeHtml(tierDesc)}；实际档位如实标注，切换后下一首生效。</p>
        </div>
        <div class="seg" role="group" aria-label="音质优先档位">
          ${QUALITY_TIERS.map((t) => `<button type="button" class="${tier === t.id ? 'on' : ''}" data-act="set-quality-tier" data-tier="${t.id}">${t.label}</button>`).join('')}
        </div>
      </div>
    </section>
    <section class="card">
      <div class="theme-row">
        <div class="tr-main">
          <h3>播不了时自动换源</h3>
          <p class="muted">会员/试听/取链失败时，自动在其他音源找同名同歌手完整版播放。</p>
        </div>
        <div class="seg" role="group" aria-label="播不了时自动换源">
          <button type="button" class="${state.settings.autoFallback === false ? '' : 'on'}" data-act="set-auto-fallback" data-on="1">开</button>
          <button type="button" class="${state.settings.autoFallback === false ? 'on' : ''}" data-act="set-auto-fallback" data-on="0">关</button>
        </div>
      </div>
    </section>
    <section class="card">
      <div class="theme-row">
        <div class="tr-main">
          <h3>本地每日推荐</h3>
          <p class="muted">按本机听歌统计/收藏/历史在本机生成每日推荐与相似歌曲；生成时会把常听歌手名作为搜索词发给已启用的音源（与手动搜索相同）。关闭后不发偏好搜索。</p>
        </div>
        <div class="seg" role="group" aria-label="本地每日推荐">
          <button type="button" class="${state.settings.localRecommendEnabled === false ? '' : 'on'}" data-act="set-local-recommend" data-on="1">开</button>
          <button type="button" class="${state.settings.localRecommendEnabled === false ? 'on' : ''}" data-act="set-local-recommend" data-on="0">关</button>
        </div>
      </div>
    </section>
    <section class="card">
      <div class="theme-row">
        <div class="tr-main">
          <h3>睡眠定时</h3>
          <p class="muted" id="sleepStatus">${escapeHtml(sleepStatusText(sleep))}</p>
        </div>
        <div class="daily-grid">
          <button type="button" class="chip" data-act="open-sleep">${sleepActive ? '调整' : '设置'}</button>
          ${sleep?.mode === 'timer' ? '<button type="button" class="chip" data-act="sleep-extend">延长 10 分钟</button>' : ''}
          ${sleepActive ? '<button type="button" class="chip" data-act="sleep-cancel">取消</button>' : ''}
        </div>
      </div>
    </section>
    <section class="card">
      <div class="theme-row">
        <div class="tr-main">
          <h3>响度均衡</h3>
          <p class="muted">${escapeHtml(loudnessStatusText())}</p>
        </div>
        <div class="seg" role="group" aria-label="响度均衡开关">
          <button type="button" class="${state.settings.loudnessEnabled === false ? '' : 'on'}" data-act="set-loudness" data-on="1">开</button>
          <button type="button" class="${state.settings.loudnessEnabled === false ? 'on' : ''}" data-act="set-loudness" data-on="0">关</button>
        </div>
      </div>
      <div class="theme-row">
        <div class="tr-main"><h3>均衡强度</h3><p class="muted">首次播放边听边学，播完大半后记住增益；增益缓存只存本机，不进备份。</p></div>
        <div class="seg" role="group" aria-label="响度均衡强度">
          ${[['gentle', '轻柔'], ['standard', '标准'], ['strong', '强力']].map(([id, label]) => `<button type="button" class="${(state.settings.loudnessStrength || 'standard') === id ? 'on' : ''}" data-act="set-loudness-strength" data-strength="${id}">${label}</button>`).join('')}
        </div>
      </div>
      <div class="row-actions"><button type="button" class="chip" data-act="loudness-clear-cache">清除已学增益</button></div>
    </section>
    <div class="menu-card">
      ${menuRow({ nav: 'settings/eq', ico: 'sliders', cls: 'g-eq', title: '均衡器', sub: eqStatusText(eqStateSafe()) })}
      ${menuRow({ nav: 'settings/diagnostics', ico: 'info', cls: 'g-play', title: '音频诊断', sub: '实际音质 · 解码器 · 输出设备' })}
    </div>`;
}

/* ------------------------------ EQ 均衡器（0.18.0） ------------------------------
   状态只认原生 eqState() 实际值，JS 不自算增益/预设。 */

function loudnessStatusText() {
  const bridge = typeof window !== 'undefined' ? window.SonicNative : null;
  if (!bridge?.loudnessState) return '当前环境不支持（网页版），播放不受影响。';
  try {
    const s = JSON.parse(bridge.loudnessState());
    if (!s.supported) return '播放服务未启动，播放一首后生效。';
    if (!s.enabled) return '已关闭，恢复原始音量。';
    const m = s.measuredDb == null ? '学习中' : `${s.measuredDb} dB，补偿 ${s.gainDb > 0 ? '+' : ''}${s.gainDb} dB${s.cached ? '（已记住）' : ''}`;
    return `目标 ${s.targetDb} dB · ${m} · 已学 ${s.cacheCount} 首`;
  } catch { return '状态读取失败，播放不受影响。'; }
}

function eqStateSafe() {
  const bridge = typeof window !== 'undefined' ? window.SonicNative : null;
  if (!bridge?.eqState) return null;
  try { return JSON.parse(bridge.eqState()); } catch { return null; }
}

function eqStatusText(eq) {
  if (!eq) return '未知（非安卓壳或读取失败）';
  if (!eq.supported) return '不支持';
  if (!eq.attached || !eq.sessionId) return 'Session 无效';
  if (!eq.hasControl) return '控制权丢失';
  return eq.enabled ? `已启用 · ${eq.preset || '平直'}` : '已关闭';
}

function eqFormatHz(centerMilliHz) {
  const hz = centerMilliHz / 1000;
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz % 1000 ? 1 : 0)} kHz`;
  return `${Math.round(hz)} Hz`;
}

function eqFormatDb(levelMb) {
  const db = levelMb / 100;
  if (db === 0) return '0 dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function eqView() {
  const eq = eqStateSafe();
  if (!eq || !eq.supported) {
    return subPage('均衡器', '原生音频效果', `
      <section class="card">
        <h3>不支持</h3>
        <p class="muted">${escapeHtml(eq?.error || '当前环境没有原生均衡器（网页版或设备不支持），播放不受影响。')}</p>
      </section>`);
  }
  const [rangeMin, rangeMax] = eq.rangeMb || [-1500, 1500];
  const fill = (levelMb) => Math.round(((levelMb - rangeMin) / (rangeMax - rangeMin)) * 100);
  const presetChips = (eq.presets || []).map((name) => `
        <button type="button" class="eq-chip${eq.preset === name ? ' on' : ''}" data-act="eq-preset" data-preset="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join('');
  // 0.19 自定义预设：点按套用，✎ 重命名，✕ 删除（二次确认在 main.js）
  const customChips = (eq.customPresets || []).map((name) => `
        <span class="eq-custom${eq.preset === name ? ' on' : ''}">
          <button type="button" class="eq-custom-name" data-act="eq-preset" data-preset="${escapeHtml(name)}">${escapeHtml(name)}</button>
          <button type="button" class="eq-custom-op" data-act="eq-rename-preset" data-preset="${escapeHtml(name)}" aria-label="重命名 ${escapeHtml(name)}">✎</button>
          <button type="button" class="eq-custom-op" data-act="eq-delete-preset" data-preset="${escapeHtml(name)}" aria-label="删除 ${escapeHtml(name)}">✕</button>
        </span>`).join('');
  // 0.19 大正增益提示：任一频段 > +6 dB 显示失真风险（只提示不硬限）
  const maxGainMb = Math.max(0, ...(eq.bands || []).map((b) => b.levelMb || 0));
  const gainWarn = maxGainMb > 600
    ? `<p class="eq-warn" id="eqGainWarn">⚠ 有频段增益超过 +6 dB，大音量下可能失真或破音，建议适当降低或减小音量。</p>`
    : `<p class="eq-warn" id="eqGainWarn" hidden>⚠ 有频段增益超过 +6 dB，大音量下可能失真或破音，建议适当降低或减小音量。</p>`;
  const bandRows = (eq.bands || []).map((band, i) => `
      <div class="eq-band">
        <span class="eq-hz">${escapeHtml(eqFormatHz(band.centerMilliHz))}</span>
        <input type="range" min="${rangeMin}" max="${rangeMax}" step="50" value="${band.levelMb}"
          data-eq-band="${i}" style="--fill:${fill(band.levelMb)}%" aria-label="${escapeHtml(eqFormatHz(band.centerMilliHz))} 增益">
        <span class="eq-db" id="eq-db-${i}">${escapeHtml(eqFormatDb(band.levelMb))}</span>
      </div>`).join('');
  const statusBits = [
    eqStatusText(eq),
    eq.sessionId ? `Session ${eq.sessionId}` : '',
    eq.error ? `最近错误：${eq.error}` : '',
  ].filter(Boolean).join(' · ');
  const confText = { expected: '预计路由', manual: '手动选择', inferred: '推断', unknown: '未知' }[eq.routeConfidence] || '未知';
  const profileRows = (eq.profiles || []).map((pr) => `
      <div class="theme-row">
        <div class="tr-main"><h3>${escapeHtml(pr.label)}${pr.active ? ' · 当前输出' : ''}</h3>
        <p class="muted">${pr.enabled ? '已启用' : '已关闭'} · ${escapeHtml(pr.preset || '平直')}</p></div>
        <button type="button" class="btn sm ${pr.editing ? '' : 'ghost'}" data-act="eq-edit-profile" data-key="${escapeHtml(pr.key)}">${pr.editing ? '编辑中' : '编辑'}</button>
      </div>`).join('');
  return subPage('均衡器', '预设与频段实时生效，配置保存在本机', `
    <section class="card">
      <h3>输出设备</h3>
      <p class="muted">当前：${escapeHtml(eq.activeLabel || '未知')}（${confText}）${eq.identityUnstable ? ' · 标识不稳定，已按名称/通用配置' : ''}。扬声器/有线/USB/蓝牙各存一套，切设备自动换；编辑非当前设备不影响正在播放的声音。</p>
      ${profileRows}
    </section>
    <section class="card">
      <div class="theme-row">
        <div class="tr-main">
          <h3>均衡器</h3>
          <p class="muted">关闭时恢复平直，不影响音量与播放进度。</p>
        </div>
        <div class="seg" role="group" aria-label="均衡器开关">
          <button type="button" class="${eq.enabled ? 'on' : ''}" data-act="eq-set-enabled" data-on="1">开</button>
          <button type="button" class="${eq.enabled ? '' : 'on'}" data-act="eq-set-enabled" data-on="0">关</button>
        </div>
      </div>
    </section>
    <section class="card">
      <h3>预设</h3>
      <div class="eq-presets">${presetChips}
        <span class="eq-chip${eq.preset === '自定义' ? ' on' : ''}" id="eqCustomChip"${eq.preset === '自定义' ? '' : ' hidden'}>自定义</span>
      </div>
      ${customChips ? `<h3 class="eq-sub">我的预设</h3><div class="eq-presets">${customChips}</div>` : ''}
      <div class="eq-actions">
        <button type="button" class="btn sm ghost" data-act="eq-save-preset">保存当前曲线为预设</button>
      </div>
    </section>
    <section class="card${eq.enabled ? '' : ' eq-off'}">
      <h3>频段</h3>
      ${bandRows || '<p class="muted">设备频段读取中，播放后刷新。</p>'}
      ${gainWarn}
      <p class="muted eq-status">${escapeHtml(statusBits)}</p>
    </section>
    <section class="card">
      <h3>恢复</h3>
      <p class="muted">「恢复当前预设」只作用于正在编辑的设备套；「恢复全部默认」会关闭全部设备套、曲线归零并清除全部自定义预设。</p>
      <div class="eq-actions">
        <button type="button" class="btn sm ghost" data-act="eq-reset-preset">恢复当前预设</button>
        <button type="button" class="btn sm ghost danger" data-act="eq-reset-all">恢复全部默认</button>
      </div>
    </section>`);
}

function audioDiagnosticsSafe() {
  const bridge = typeof window !== 'undefined' ? window.SonicNative : null;
  if (!bridge?.audioDiagnostics) return null;
  try { return JSON.parse(bridge.audioDiagnostics()); } catch { return null; }
}

function diagnosticsView() {
  const diag = audioDiagnosticsSafe();
  const track = player.track;
  const tier = tierLabel(state.settings.qualityTier);
  const outputNames = {
    bluetooth: '蓝牙', wired: '有线耳机', usb: 'USB 音频',
    speaker: '扬声器', earpiece: '听筒', unknown: '未知',
  };
  const output = diag?.output
    ? `${outputNames[diag.output.type] || '未知'}${diag.output.name ? ` · ${diag.output.name}` : ''}${diag.output.routed ? '' : '（推断）'}`
    : '未知（非安卓壳或读取失败）';
  const fmt = diag?.format || {};
  const fmtParts = [
    fmt.mime || '',
    fmt.sampleRate > 0 ? `${(fmt.sampleRate / 1000).toFixed(fmt.sampleRate % 1000 ? 1 : 0)} kHz` : '',
    fmt.channels > 0 ? `${fmt.channels} 声道` : '',
    fmt.bitrate > 0 ? `${Math.round(fmt.bitrate / 1000)} kbps` : '',
  ].filter(Boolean);
  const row = (k, v) => `
      <div class="diag-row"><span class="diag-k">${escapeHtml(k)}</span><span class="diag-v">${escapeHtml(v)}</span></div>`;
  const body = !track ? `
    <section class="card">
      <h3>暂无播放</h3>
      <p class="muted">播放一首歌后，这里会显示实际音质、解码器与输出设备。当前音质优先档位：${escapeHtml(tier)}。</p>
      ${row('输出设备', output)}
      ${row('蓝牙编码', '系统未提供公开读取接口')}
      ${row('均衡器/音效', eqStatusText(diag?.eq))}
    </section>` : `
    <section class="card">
      <h3>${escapeHtml(track.title || '未知曲目')}</h3>
      <p class="muted">${escapeHtml(track.artist || '')} · ${escapeHtml(sourceName(track.source))} · ${player.status === 'playing' ? '播放中' : '已暂停/加载中'}</p>
      ${row('音质优先档位', tier)}
      ${row('音源实际音质', player.quality || track.qualityLabel || '未知（音源未报告）')}
      ${row('解码轨参数', fmtParts.length ? fmtParts.join(' · ') : '未知')}
      ${row('解码器', diag?.decoder || '未知')}
      ${row('输出设备', output)}
      ${row('蓝牙编码', '系统未提供公开读取接口')}
      ${row('均衡器/音效', eqStatusText(diag?.eq))}
    </section>`;
  return subPage('音频诊断', '如实显示实际链路，读不到的写未知', `
    ${body}
    <section class="card">
      <p class="muted">参数边界：音源实际音质是取链结果，解码轨参数是 Media3 轨道信息，二者都不等于最终输出——系统混音/重采样与蓝牙协商编码（LDAC/AAC/SBC 等）普通应用无公开接口读取，显示未知即系统未提供。插件/LX 按声明档位映射用户档位，实际音质以其报告为准；本地文件与免费源不受档位影响。</p>
      <div class="row-actions">
        <button class="btn sm ghost" data-act="refresh-diagnostics">刷新</button>
      </div>
    </section>`);
}

function localSection() {
  return `
    <section class="card">
      <h3>本地音乐</h3>
      <p class="muted">${state.local.count ? `共 ${state.local.count} 首（手机曲库 ${state.local.mediaCount || 0} 首）。` : '尚未扫描手机曲库或挂载目录。'}</p>
      <div class="row-actions">
        ${isNativeShell ? '<button class="btn" data-act="scan-local-media">扫描手机曲库</button>' : ''}
        <button class="btn sm ghost" data-act="mount-dir">选择文件夹</button>
        <label class="btn sm ghost">选择文件<input type="file" id="localFileInput" multiple accept="audio/*" hidden></label>
      </div>
    </section>
    <section class="card">
      <h3>官方分享链接</h3>
      <p class="muted">粘贴网易云 / QQ 音乐 / 酷狗的歌曲分享链接，使用平台官方外链播放器播放，或跳转到官方页面。</p>
      <div class="row-actions">
        <button class="btn sm ghost" data-act="open-outchain">粘贴分享链接</button>
      </div>
    </section>`;
}

function dataSection() {
  return `
    <section class="card">
      <h3>备份与恢复</h3>
      <p class="muted">导出设置、均衡器（含自定义预设）、收藏、歌单、历史、队列与插件清单为 JSON 文件。登录凭证、平台令牌与播放地址永不进入备份；插件恢复后保持禁用，需手动启用。系统不会自动备份（allowBackup 已关闭），导出文件是唯一途径。</p>
      <div class="row-actions">
        <button class="btn sm" data-act="backup-export">导出备份</button>
        <button class="btn sm ghost" data-act="backup-export-scripts">导出（含插件脚本）</button>
        <button class="btn sm ghost" data-act="backup-import">导入备份</button>
        <input type="file" id="backupFileInput" accept=".json,application/json" hidden>
      </div>
    </section>
    <section class="card">
      <h3>听歌统计</h3>
      <p class="muted">总收听时长、有效播放次数、常听歌手与歌曲，纯本地累计。</p>
      <div class="row-actions">
        <button class="btn sm ghost" data-act="open-stats">查看统计</button>
      </div>
    </section>
    <section class="card">
      <h3>崩溃日志</h3>
      <p class="muted">崩溃时只在本机记录日志，不上传。可关闭、导出或清空。</p>
      <div class="row-actions">
        <button class="btn sm ghost" data-act="crash-toggle">开启/关闭记录</button>
        <button class="btn sm ghost" data-act="crash-export">导出日志</button>
        <button class="btn sm ghost" data-act="crash-clear">清空日志</button>
      </div>
    </section>
    <section class="card">
      <h3>数据管理</h3>
      <p class="muted">收藏、歌单、历史与设置都存放在本机；音频文件本身不会被复制或上传。登录凭证加密保存在 Android Keystore。</p>
      <div class="row-actions">
        <button class="btn sm ghost danger" data-act="reset-all">清空全部本地数据</button>
      </div>
    </section>`;
}

function sourcesMenuView() {
  const plugins = pluginListSafe();
  const enabledPlugins = plugins.filter((x) => x.enabled).length;
  const customCount = (state.settings.customSources || []).length;
  return subPage('音源与插件', '插件脚本与自定义接口都在沙箱/白名单约束内运行', `
    <div class="menu-card">
      ${menuRow({ nav: 'settings/plugins', ico: 'puzzle', cls: 'g-plugin', title: '插件音源', sub: 'MusicFree / LX 协议 · 导入、启停、局域网开关', value: `${enabledPlugins}/${plugins.length}` })}
      ${menuRow({ nav: 'settings/custom', ico: 'link', cls: 'g-source', title: '自定义音源', sub: 'HTTP 接口配置导入（NAS / 自建 API）', value: `${customCount} 个` })}
    </div>`);
}

function aboutView() {
  const latest = CHANGELOG[0];
  return subPage('关于 Aoi', '多音源音乐播放器', `
    <section class="card about-hero">
      <span class="about-mark" aria-hidden="true"></span>
      <div class="about-main">
        <h3>Aoi</h3>
        <p class="muted">版本 ${escapeHtml(APP_VERSION)}${latest ? ` · ${escapeHtml(latest.date)}` : ''}</p>
      </div>
    </section>
    <div class="menu-card">
      <button type="button" class="menu-row" data-act="update-check">
        <span class="g-ico g-about">${icon('info', 'ico')}</span>
        <span class="mr-main"><span class="mr-title">检查更新</span>
        <span class="mr-sub">当前 ${escapeHtml(APP_VERSION)} · 来自 GitHub Release</span></span>
        <span class="mr-chev">${icon('chevron', 'ico')}</span>
      </button>
      ${menuRow({ nav: 'settings/changelog', ico: 'list', cls: 'g-about', title: '版本更新日志', sub: latest ? `${latest.version}：${[...(latest.added || []), ...(latest.improved || []), ...(latest.fixed || [])][0] || ''}` : '' })}
    </div>
    <section class="card">
      <h3>关于音源</h3>
      <p class="muted">通过公开 API、平台账号权益与用户自有文件播放音频，只播放账号权益内的内容；试听片段会明确标注，不冒充完整曲。</p>
    </section>
    <section class="card">
      <h3>开源致谢</h3>
      <p class="muted">播放内核 AndroidX Media3；插件协议兼容 MusicFree 与 LX Music 的公开自定义源协议（仅协议兼容，不内置任何第三方音源脚本）；界面交互参考 Oto Music、椒盐音乐等开源/独立播放器的设计模式，未复制其代码。</p>
    </section>`);
}

function changelogView() {
  const group = (label, items, cls) => (items?.length ? `
      <div class="cl-group">
        <span class="cl-tag ${cls}">${label}</span>
        <ul>${items.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>
      </div>` : '');
  const recent = CHANGELOG.slice(0, 6);
  const older = CHANGELOG.slice(6);
  const entry = (e, open) => `
    <section class="card cl-entry">
      <div class="cl-head">
        <span class="cl-ver">${escapeHtml(e.version)}</span>
        ${e.version === APP_VERSION ? '<span class="cl-current">当前版本</span>' : ''}
        <span class="cl-date">${escapeHtml(e.date)}</span>
      </div>
      ${group('新增', e.added, 'cl-add')}
      ${group('优化', e.improved, 'cl-imp')}
      ${group('修复', e.fixed, 'cl-fix')}
    </section>`;
  return subPage('版本更新日志', '每版只说人话要点，倒序排列', `
    ${recent.map((e) => entry(e)).join('')}
    ${older.length ? `
    <details class="cl-older">
      <summary>更早版本（${older[older.length - 1].version} – ${older[0].version}）</summary>
      ${older.map((e) => entry(e)).join('')}
    </details>` : ''}`);
}

export function settingsView(section) {
  switch (section) {
    case 'accounts':
      return subPage('账号与音源', '音源状态、登录与配置都在这里', `<section class="card"><h3>音源状态</h3>${sourceRows()}</section>${healthSection()}${platformSection()}${jamendoSection()}`);
    case 'playback':
      return subPage('播放', '', playbackSection());
    case 'eq':
      return eqView();
    case 'diagnostics':
      return diagnosticsView();
    case 'appearance':
      return subPage('外观', '', appearanceSection());
    case 'sources':
      return sourcesMenuView();
    case 'plugins':
      return subPage('插件音源', 'MusicFree / LX 协议', pluginSourceSection());
    case 'custom':
      return subPage('自定义音源', 'HTTP 接口配置导入', customSourceSection());
    case 'local':
      return subPage('本地与分享', '', localSection());
    case 'data':
      return subPage('数据管理', '', dataSection());
    case 'about':
      return aboutView();
    case 'changelog':
      return changelogView();
    default:
      return settingsRootView();
  }
}

/* ------------------------------ 侧栏歌单 ------------------------------ */

export function playlistNavHtml(activeId) {
  if (!state.playlists.length) {
    return '<div class="pn-empty">还没有歌单</div>';
  }
  return state.playlists.map((p) => `
    <a class="pn-item ${p.id === activeId ? 'on' : ''}" data-nav="playlist/${encodeURIComponent(p.id)}" href="#playlist/${encodeURIComponent(p.id)}">
      <span class="pn-dot"></span>
      <span class="pn-name">${escapeHtml(p.name)}</span>
      <span class="pn-count">${p.tracks.length}</span>
    </a>`).join('');
}
