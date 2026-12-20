/**
 * 歌单白名单与导入导出（0.27，Claude 审查 P0-1 分层决策）：
 * - 歌单内部保存：audioUrl 一律 null、剥 altTracks/triedSources/fileName，
 *   pluginItem 保留（插件取链靠它，与既有歌单行为一致）；
 * - 导出文件：走 backup.sanitizeTrack 全剥（含 pluginItem、本地 URI），
 *   本地/插件曲目标 pending，导入后不进播放、待重新匹配；
 * - 导入支持 Sonic JSON 与 TXT（每行「歌名 - 歌手」，BOM 容忍），上限 2MB/1000 首。
 */
import { sanitizeTrack } from './backup.js';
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
    access: p.access ?? null,
    pending: Boolean(t.pending),
  };
}

const isPendingSource = (s) => s === 'local' || s === 'pending'
  || String(s).startsWith('plugin:') || String(s).startsWith('lx:') || String(s).startsWith('custom');

export function buildPlaylistExport(pl, { appVersion = '', now = Date.now() } = {}) {
  const tracks = (pl?.tracks || []).slice(0, PLAYLIST_MAX_TRACKS).map((t) => {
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
    tracks,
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

/** 解析导入文本（JSON 或 TXT），返回 {name, tracks, pendingCount}，非法抛中文 Error。 */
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
    const tracks = (Array.isArray(raw.tracks) ? raw.tracks : [])
      .slice(0, PLAYLIST_MAX_TRACKS)
      .map((t) => {
        const c = sanitizeTrack(t);
        if (!c) return null;
        const pending = Boolean(t.pending) || isPendingSource(c.source);
        return whitelistPlaylistTrack({ ...c, pending });
      }).filter(Boolean);
    if (!tracks.length) throw new Error('歌单文件里没有可用曲目');
    return {
      name: String(raw.name || '导入歌单').trim().slice(0, 40) || '导入歌单',
      tracks,
      pendingCount: tracks.filter((t) => t.pending).length,
    };
  }
  // TXT：每行「歌名 - 歌手」或只有歌名，全部待匹配
  const tracks = trimmed.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean)
    .slice(0, PLAYLIST_MAX_TRACKS).map((line) => {
      const m = line.split(/\s+[-–—]\s+/);
      return pendingTrack(m[0].slice(0, 200), (m[1] || '').slice(0, 200));
    });
  if (!tracks.length) throw new Error('文本里没有可用曲目');
  return { name: '导入歌单', tracks, pendingCount: tracks.length };
}
