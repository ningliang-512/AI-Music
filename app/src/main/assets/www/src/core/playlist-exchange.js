/**
 * 歌单白名单与导入导出（0.27，Claude 审查 P0-1 分层决策；0.44 补 TXT 导出与导入校验）：
 * - 歌单内部保存：audioUrl 一律 null、剥 altTracks/triedSources/fileName，
 *   pluginItem 保留（插件取链靠它，与既有歌单行为一致）；
 * - 导出文件：走 backup.sanitizeTrack 全剥（含 pluginItem、本地 URI），
 *   本地/插件曲目标 pending，导入后不进播放、待重新匹配；
 * - 导入支持 Sonic JSON 与 TXT（每行「歌名 - 歌手」，BOM 容忍），上限 2MB/1000 首，
 *   超限截断并计数返回（不再静默丢）；
 * - JSON 导入校验（0.44）：只有白名单音源 + 合法 sourceId 格式 + access 合法枚举
 *   才直接可播；未知源/格式非法/access 非枚举（含伪造 'free'）一律转 pending
 *   待匹配并计 invalidCount，绝不凭导入文件冒充免费可播。
 */
import { sanitizeTrack, normalizeTrackAccess, TRACK_ACCESS_VALUES } from './backup.js';
import { toPersistedTrack } from './utils.js';

export const PLAYLIST_SCHEMA_VERSION = 1;
export const PLAYLIST_MAX_BYTES = 2 * 1024 * 1024;
export const PLAYLIST_MAX_TRACKS = 1000;

export function whitelistPlaylistTrack(t) {
  if (!t || typeof t !== 'object' || !t.source || t.sourceId == null) return null;
  const p = toPersistedTrack(t);
  return {
    id: `${p.source}:${p.sourceId}`,
    source: p.source,
    sourceId: String(p.sourceId),
    title: p.title || '未知曲目',
    artist: p.artist || '未知艺人',
    album: p.album ?? null,
    duration: p.duration ?? null,
    artwork: p.artwork ?? null,
    audioUrl: null,
    ext: p.ext ?? null,
    pluginItem: p.pluginItem ?? null,
    mediaMid: p.mediaMid ?? null,
    origSource: p.origSource ?? null,
    lxSourceKey: p.lxSourceKey ?? null,
    access: normalizeTrackAccess(p.access),
    pending: Boolean(t.pending),
  };
}

const isPendingSource = (s) => s === 'local' || s === 'pending'
  || String(s).startsWith('plugin:') || String(s).startsWith('lx:') || String(s).startsWith('custom');

/** 直接可播音源白名单（0.44）：其余源导入一律待匹配。 */
export const PLAYLIST_PLAYABLE_SOURCES = [
  'netease', 'qqmusic', 'bodian', 'kuwo', 'kugou',
  'audius', 'archive', 'itunes', 'jamendo', 'demo',
];

// 安全 token：无空白/控制符，只许常见 id 字符（archive identifier、demo slug 等）
const SAFE_TOKEN_RE = /^[A-Za-z0-9_-][A-Za-z0-9._~%+-]{0,255}$/;

/** 各源 sourceId 格式（拿不准的源用安全 token，不误杀真实 id）。 */
export function isValidPlaylistSourceId(source, sourceId) {
  const id = String(sourceId ?? '');
  switch (source) {
    case 'netease':
    case 'itunes':
    case 'jamendo':
    case 'kuwo':
      return /^\d{1,32}$/.test(id); // 纯数字 id
    case 'qqmusic':
      return /^[A-Za-z0-9_-]{1,64}$/.test(id); // songmid
    case 'kugou':
      return /^[0-9a-fA-F]{16,64}$/.test(id); // 十六进制 hash
    case 'bodian':
    case 'audius':
    case 'archive':
    case 'demo':
      return SAFE_TOKEN_RE.test(id);
    default:
      return false;
  }
}

export function buildPlaylistExport(pl, { appVersion = '', now = Date.now() } = {}) {
  const all = Array.isArray(pl?.tracks) ? pl.tracks : [];
  const tracks = all.slice(0, PLAYLIST_MAX_TRACKS).map((t) => {
    const clean = sanitizeTrack(t);
    if (!clean) return null;
    if (isPendingSource(clean.source) || t.pending) clean.pending = true;
    return clean;
  }).filter(Boolean);
  return {
    app: 'sonic-playlist',
    schemaVersion: PLAYLIST_SCHEMA_VERSION,
    appVersion,
    exportedAt: new Date(now).toISOString(),
    name: String(pl?.name || '未命名歌单').slice(0, 40),
    // 0.44 截断元信息供 UI 提示；导入端忽略多余字段，旧版可读
    totalCount: all.length,
    exportedCount: tracks.length,
    truncatedCount: Math.max(0, all.length - PLAYLIST_MAX_TRACKS),
    tracks,
  };
}

const oneLine = (v, fallback) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim() || fallback;

/** TXT 导出（0.44）：每行「歌名 - 歌手」，上限 1000 首，截断计数返回。 */
export function buildPlaylistTextExport(pl) {
  const all = Array.isArray(pl?.tracks) ? pl.tracks : [];
  const lines = all.slice(0, PLAYLIST_MAX_TRACKS).map((t) => {
    const title = oneLine(t?.title, '未知曲目');
    const artist = oneLine(t?.artist, '');
    return artist ? `${title} - ${artist}` : title;
  });
  return {
    text: lines.length ? `${lines.join('\n')}\n` : '',
    exportedCount: lines.length,
    truncatedCount: Math.max(0, all.length - PLAYLIST_MAX_TRACKS),
    totalCount: all.length,
  };
}

function pendingTrack(title, artist) {
  const key = `${title}|${artist}`.slice(0, 200);
  return {
    id: `pending:${key}`, source: 'pending', sourceId: key,
    title, artist: artist || '未知艺人', album: null, duration: null,
    artwork: null, audioUrl: null, pending: true,
  };
}

/** 无效导入曲目转待匹配：保留歌名/歌手/专辑等展示信息，剥源定位字段与 access。 */
function invalidToPending(clean) {
  const base = pendingTrack(
    oneLine(clean.title, '未知曲目').slice(0, 200),
    oneLine(clean.artist, '未知艺人').slice(0, 200),
  );
  return {
    ...base,
    album: clean.album ?? null,
    duration: clean.duration ?? null,
    artwork: clean.artwork ?? null,
    ext: null, pluginItem: null, mediaMid: null,
    origSource: null, lxSourceKey: null, access: null,
  };
}

/**
 * 解析导入文本（JSON 或 TXT）。
 * 返回 {name, tracks, pendingCount, truncatedCount, invalidCount, totalCount}，
 * 非法抛中文 Error。truncatedCount=超 1000 首被截断数；
 * invalidCount=未知源/格式非法/access 非枚举被转待匹配数（JSON 才有）。
 */
export function parsePlaylistImport(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('导入文件为空');
  const cleanText = text.replace(/^﻿/, '');
  if (new Blob([cleanText]).size > PLAYLIST_MAX_BYTES) throw new Error('歌单文件超过 2MB 上限');
  const trimmed = cleanText.trim();
  if (trimmed.startsWith('{')) {
    let raw;
    try { raw = JSON.parse(trimmed); } catch { throw new Error('歌单文件不是合法 JSON'); }
    if (raw?.app !== 'sonic-playlist') throw new Error('这不是 Sonic 歌单文件');
    if (!Number.isInteger(raw.schemaVersion) || raw.schemaVersion < 1) throw new Error('歌单文件缺少 schemaVersion');
    if (raw.schemaVersion > PLAYLIST_SCHEMA_VERSION) throw new Error('歌单文件版本高于当前支持，请先升级 Sonic');
    const all = Array.isArray(raw.tracks) ? raw.tracks : [];
    let invalidCount = 0;
    const tracks = all
      .slice(0, PLAYLIST_MAX_TRACKS)
      .map((t) => {
        const c = sanitizeTrack(t);
        if (!c) return null;
        const pending = Boolean(t.pending) || isPendingSource(c.source);
        if (pending) return whitelistPlaylistTrack({ ...c, pending: true });
        // 0.44 校验须看原始 access（sanitize 已把非枚举归一 null，看不出伪造）
        const accessOk = t.access === undefined || TRACK_ACCESS_VALUES.includes(t.access);
        const playable = PLAYLIST_PLAYABLE_SOURCES.includes(c.source)
          && isValidPlaylistSourceId(c.source, c.sourceId) && accessOk;
        if (!playable) {
          invalidCount += 1;
          return invalidToPending(c);
        }
        return whitelistPlaylistTrack({ ...c, pending: false });
      }).filter(Boolean);
    if (!tracks.length) throw new Error('歌单文件里没有可用曲目');
    return {
      name: String(raw.name || '导入歌单').trim().slice(0, 40) || '导入歌单',
      tracks,
      pendingCount: tracks.filter((t) => t.pending).length,
      truncatedCount: Math.max(0, all.length - PLAYLIST_MAX_TRACKS),
      invalidCount,
      totalCount: all.length,
    };
  }
  // TXT：每行「歌名 - 歌手」或只有歌名，全部待匹配。
  // 0.44 以最后一个分隔符切分：歌名本身含「 - 」时保留在歌名侧。
  const lines = trimmed.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean);
  const tracks = lines.slice(0, PLAYLIST_MAX_TRACKS).map((line) => {
    const sepRe = /\s+[-–—]\s+/g;
    let last = null;
    for (let m = sepRe.exec(line); m; m = sepRe.exec(line)) last = m;
    if (!last) return pendingTrack(line.slice(0, 200), '');
    const title = line.slice(0, last.index).trim();
    const artist = line.slice(last.index + last[0].length).trim();
    if (!title || !artist) return pendingTrack(line.slice(0, 200), '');
    return pendingTrack(title.slice(0, 200), artist.slice(0, 200));
  });
  if (!tracks.length) throw new Error('文本里没有可用曲目');
  return {
    name: '导入歌单',
    tracks,
    pendingCount: tracks.length,
    truncatedCount: Math.max(0, lines.length - PLAYLIST_MAX_TRACKS),
    invalidCount: 0,
    totalCount: lines.length,
  };
}
