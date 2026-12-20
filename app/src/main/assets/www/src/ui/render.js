import { escapeHtml, formatTime, upgradeArtworkUrl } from '../core/utils.js';
import { icon } from './icons.js';
import { sourceName } from '../sources/index.js';

function hueOf(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) h = (h * 31 + str.charCodeAt(i)) % 360;
  return h;
}

/** 封面：有图用图，无图用稳定渐变占位 */
export function coverHtml(track, cls = 'cover') {
  if (track?.artwork) {
    return `<span class="${cls}"><img src="${escapeHtml(upgradeArtworkUrl(track.artwork))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"></span>`;
  }
  // 无封面占位：由 id 稳定派生的双色渐变（0.8 封面即颜色来源）
  const h = hueOf(track?.id || 'x');
  const style = `--c1:hsl(${h} 62% 58%);--c2:hsl(${(h + 42) % 360} 68% 42%)`;
  return `<span class="${cls} cover-ph" style="${style}">${icon('music', 'ico')}</span>`;
}

const SOURCE_BADGE = {
  local: '本地',
  audius: 'Audius',
  archive: 'Archive',
  itunes: 'iTunes',
  jamendo: 'Jamendo',
  netease: '网易云',
  qqmusic: 'QQ 音乐',
  kugou: '酷狗',
  demo: 'Demo',
  bodian: '波点',
};

export function badgeHtml(source, altCount = 0) {
  const alt = altCount > 0 ? ` +${altCount}源` : '';
  return `<span class="badge badge-${escapeHtml(source)}">${escapeHtml(SOURCE_BADGE[source] || sourceName(source))}${alt}</span>`;
}

/** 权益徽章（0.10）：会员/付费/试听，只标源数据能确定的 */
export function accessBadgeHtml(track) {
  const label = { vip: '会员', paid: '付费', preview: '试听' }[track?.access];
  return label ? `<span class="a-badge a-${track.access}">${label}</span>` : '';
}

export function eqHtml() {
  return '<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>';
}

/**
 * 曲目行。data-id 供事件委托使用，data-index 表示它在当前视图列表中的位置。
 */
export function trackRowHtml(track, opts = {}) {
  const { index = 0, active = false, playing = false, aside = '' } = opts;
  return `
    <div class="track ${active ? 'is-active' : ''}" data-track-id="${escapeHtml(track.id)}" data-index="${index}" role="button" tabindex="0" aria-label="播放 ${escapeHtml(track.title)}">
      <span class="track-idx">${active ? eqHtml() : index + 1}</span>
      ${coverHtml(track)}
      <span class="track-main">
        <span class="t-title">${escapeHtml(track.title)}</span>
        <span class="t-sub">${accessBadgeHtml(track)}${track.qualityLabel ? `<span class="q-badge">${escapeHtml(track.qualityLabel)}</span>` : ''}<span class="t-sub-text">${escapeHtml(track.artist)}${track.album ? ` · ${escapeHtml(track.album)}` : ''}</span></span>
        ${track.recReason ? `<span class="t-reason">${escapeHtml(track.recReason)}</span>` : ''}
      </span>
      ${badgeHtml(track.source, track.altSources?.length || 0)}
      <span class="track-dur">${track.duration ? formatTime(track.duration) : '--:--'}</span>
      <span class="track-actions">
        ${aside}
        <button class="icon-btn act" data-act="fav" data-id="${escapeHtml(track.id)}" title="收藏" aria-label="收藏">${icon('heart', 'ico act-fav')}</button>
        <button class="icon-btn act" data-act="add" data-id="${escapeHtml(track.id)}" title="添加到歌单" aria-label="添加到歌单">${icon('plus', 'ico')}</button>
      </span>
    </div>`;
}

export function emptyState(title, desc, actionHtml = '') {
  return `
    <div class="empty">
      ${icon('music', 'ico empty-ico')}
      <div class="empty-title">${escapeHtml(title)}</div>
      <div class="empty-desc">${escapeHtml(desc)}</div>
      ${actionHtml ? `<div class="empty-action">${actionHtml}</div>` : ''}
    </div>`;
}

export function skeletonRows(count = 8) {
  return Array.from({ length: count }, () => `
    <div class="track skeleton">
      <span class="sk sk-idx"></span>
      <span class="sk sk-cover"></span>
      <span class="track-main"><span class="sk sk-line w60"></span><span class="sk sk-line w35"></span></span>
    </div>`).join('');
}

export function sourceErrorsHtml(errors) {
  if (!errors?.length) return '';
  const items = errors.map((e) => `<li><strong>${escapeHtml(sourceName(e.source))}</strong>：${escapeHtml(e.message)}</li>`).join('');
  return `<div class="source-errors"><div class="se-title">部分音源未返回结果</div><ul>${items}</ul></div>`;
}

export function pageHeader(title, subtitle, actionsHtml = '') {
  return `
    <header class="page-head">
      <div>
        <h1>${escapeHtml(title)}</h1>
        ${subtitle ? `<p class="page-sub">${escapeHtml(subtitle)}</p>` : ''}
      </div>
      ${actionsHtml ? `<div class="page-actions">${actionsHtml}</div>` : ''}
    </header>`;
}

export function playlistCardHtml(pl) {
  const covers = pl.tracks.slice(0, 4);
  const mosaic = covers.length
    ? covers.map((t) => coverHtml(t, 'mini-cover')).join('')
    : `<span class="mini-cover cover-ph" style="--c1:hsl(168 55% 48%);--c2:hsl(210 65% 42%)">${icon('music', 'ico')}</span>`;
  return `
    <a class="pl-card" href="#playlist/${encodeURIComponent(pl.id)}" data-nav="playlist/${encodeURIComponent(pl.id)}">
      <div class="pl-mosaic">${mosaic}</div>
      <div class="pl-name">${escapeHtml(pl.name)}</div>
      <div class="pl-meta">${pl.tracks.length} 首曲目</div>
    </a>`;
}
