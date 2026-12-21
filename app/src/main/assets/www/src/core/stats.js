/**
 * 播放统计（0.23.0，Claude 审查 T4–T7）。
 *
 * 一次「逻辑播放」= 一条原生 SQLite 事件：JS 在真正出声（playing 事件）
 * 时 begin，换源成功只 updateTrack 沿用同一事件（修 P1-6 双计数），
 * 收听时长由原生服务 onIsPlayingChanged + 单调时钟累计墙钟
 * （倍速不放大、改系统时间不受影响），累计 ≥30s 记一次有效播放。
 * 旧历史不补算，统计从本版上线后累计。网页版无原生桥：统计如实
 * 显示仅 App 内可用，历史单删本身仍可用（无事件可联动）。
 */

import { normalizeTrackAccess } from './backup.js';

export const EFFECTIVE_MS = 30_000;

const nativeBridge =
  typeof window !== 'undefined' && window.SonicNative?.isNative?.()
    ? window.SonicNative
    : null;

/** 统计身份：来源内唯一（source:sourceId），不做跨源逻辑合并（P1-3 碰撞风险）。 */
export function statsTrackKey(track) {
  if (!track) return '';
  return `${track.source || ''}:${track.sourceId ?? ''}`;
}

export function statsPayload(track) {
  return {
    trackKey: statsTrackKey(track),
    source: track?.source || '',
    sourceId: String(track?.sourceId ?? ''),
    title: track?.title || '',
    artist: track?.artist || '',
    album: track?.album || '',
    artwork: track?.artwork && /^https?:/.test(track.artwork)
      ? track.artwork.replace(/^http:/, 'https:') : '',
    duration: Math.round(Number(track?.duration) || 0),
    // 0.48 DNA 第 1 步：队列条目身份 + 权益标注（枚举归一）
    entryId: track?.queueEntryId || '',
    access: normalizeTrackAccess(track?.access),
  };
}

/**
 * 逻辑播放会话状态机（纯逻辑，单测覆盖换源不双计数）。
 * begin(track): 新曲出声 -> {action:'begin'}；同曲重复 playing -> {action:'none'}
 * fallback(track): 换源成功 -> {action:'update'}（沿用事件）；无会话 -> {action:'begin'}
 * reset(): 队列清空/停止后下一次出声重新 begin
 */
export function createPlaySession() {
  let currentKey = null;
  let currentTrackId = null;
  return {
    begin(track) {
      if (!track) return { action: 'none' };
      if (currentTrackId === track.id && currentKey) return { action: 'none' };
      currentKey = statsTrackKey(track);
      currentTrackId = track.id;
      return { action: 'begin', trackKey: currentKey };
    },
    fallback(track) {
      if (!track) return { action: 'none' };
      const had = Boolean(currentKey);
      currentKey = statsTrackKey(track);
      currentTrackId = track.id;
      return { action: had ? 'update' : 'begin', trackKey: currentKey };
    },
    reset() {
      currentKey = null;
      currentTrackId = null;
    },
    current() {
      return { trackKey: currentKey, trackId: currentTrackId };
    },
  };
}

/** 有效播放判定（与原生 EFFECTIVE_MS 同口径）。 */
export function isEffective(listenedMs) {
  return Number(listenedMs) >= EFFECTIVE_MS;
}

/** 时长人话格式：<1 分钟「x 秒」，<1 小时「x 分钟」，否则「x 小时 y 分」。 */
export function formatListenMs(ms) {
  const totalSec = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const min = Math.floor(totalSec / 60);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} 小时 ${rest} 分` : `${h} 小时`;
}

/**
 * 纯聚合（单测 oracle / 网页兜底）：events=[{trackKey,title,artist,
 * listenedMs,counted,deleted,startedAtMs}]，软删除一律排除。
 */
export function aggregateStats(events, nowMs = Date.now()) {
  const live = (events || []).filter((e) => e && !e.deleted);
  const dayStart = new Date(nowMs);
  dayStart.setHours(0, 0, 0, 0);
  const byArtist = new Map();
  const byTrack = new Map();
  let totalListenedMs = 0;
  let totalPlays = 0;
  let todayListenedMs = 0;
  let sinceMs = 0;
  for (const e of live) {
    const ms = Math.max(0, Number(e.listenedMs) || 0);
    const counted = e.counted ? 1 : (isEffective(ms) ? 1 : 0);
    totalListenedMs += ms;
    totalPlays += counted;
    if (Number(e.startedAtMs) >= dayStart.getTime()) todayListenedMs += ms;
    if (!sinceMs || Number(e.startedAtMs) < sinceMs) sinceMs = Number(e.startedAtMs) || sinceMs;
    if (e.artist) {
      const a = byArtist.get(e.artist) || { artist: e.artist, plays: 0, listenedMs: 0 };
      a.plays += counted; a.listenedMs += ms; byArtist.set(e.artist, a);
    }
    const key = e.trackKey || `${e.title}|${e.artist}`;
    const t = byTrack.get(key) || {
      trackKey: key, title: e.title || '', artist: e.artist || '',
      artwork: e.artwork || '', plays: 0, listenedMs: 0, events: 0,
    };
    t.plays += counted; t.listenedMs += ms; t.events += 1; byTrack.set(key, t);
  }
  const sortTop = (arr) => arr
    .sort((a, b) => b.plays - a.plays || b.listenedMs - a.listenedMs)
    .slice(0, 10);
  return {
    supported: true,
    totalListenedMs,
    totalPlays,
    totalEvents: live.length,
    todayListenedMs,
    sinceMs,
    topArtists: sortTop([...byArtist.values()]),
    topTracks: sortTop([...byTrack.values()]),
  };
}

/* ------------------------- 0.33 听歌报告 ------------------------- */

/** 本周范围：周一 00:00 至下周一 00:00（本地时区，左闭右开）。 */
export function getWeekRange(nowMs = Date.now()) {
  const d = new Date(nowMs); d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7; // 周一=0
  d.setDate(d.getDate() - dow);
  const start = d.getTime();
  const e = new Date(start); e.setDate(e.getDate() + 7);
  return { startMs: start, endMs: e.getTime() };
}

/** 本月范围：1 日 00:00 至下月 1 日 00:00（本地时区，左闭右开）。 */
export function getMonthRange(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const start = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const end = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  return { startMs: start, endMs: end };
}

/** 上一周期同期：本周对上周同时刻、本月对上月对应日期同时刻（无对应日取月末）。 */
export function getPreviousComparableRange(period, nowMs = Date.now()) {
  if (period === 'month') {
    const d = new Date(nowMs);
    const start = new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime();
    const lastDay = new Date(d.getFullYear(), d.getMonth(), 0).getDate();
    const end = new Date(d.getFullYear(), d.getMonth() - 1,
      Math.min(d.getDate(), lastDay), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()).getTime();
    return { startMs: start, endMs: end };
  }
  const { startMs } = getWeekRange(nowMs);
  const s = new Date(startMs); s.setDate(s.getDate() - 7);
  const e = new Date(nowMs); e.setDate(e.getDate() - 7);
  return { startMs: s.getTime(), endMs: e.getTime() };
}

export function getReportRange(period, nowMs = Date.now()) {
  return period === 'month' ? getMonthRange(nowMs) : getWeekRange(nowMs);
}

/**
 * 纯聚合 oracle（单测/口径对照）：与原生 queryReport 同口径——
 * 左闭右开、开始日归属、软删除排除、track_key 去重、歌手原始字符串分组、
 * 排行标题封面取周期内最近一次事件。
 */
export function aggregateReport(events, startMs, endMs) {
  const live = (events || []).filter((e) => e && !e.deleted
    && Number(e.startedAtMs) >= startMs && Number(e.startedAtMs) < endMs);
  const byArtist = new Map(); const byTrack = new Map(); const byDay = new Map();
  let totalListenedMs = 0; let totalPlays = 0;
  for (const e of live) {
    const ms = Math.max(0, Number(e.listenedMs) || 0);
    const counted = e.counted ? 1 : (isEffective(ms) ? 1 : 0);
    totalListenedMs += ms; totalPlays += counted;
    const day = new Date(Number(e.startedAtMs)); day.setHours(0, 0, 0, 0);
    byDay.set(day.getTime(), (byDay.get(day.getTime()) || 0) + ms);
    if (e.artist) {
      const a = byArtist.get(e.artist) || { artist: e.artist, plays: 0, listenedMs: 0 };
      a.plays += counted; a.listenedMs += ms; byArtist.set(e.artist, a);
    }
    const key = e.trackKey || `${e.title}|${e.artist}`;
    const t = byTrack.get(key) || { trackKey: key, title: '', artist: '', artwork: '',
      plays: 0, listenedMs: 0, events: 0, _latest: -1 };
    t.plays += counted; t.listenedMs += ms; t.events += 1;
    if (Number(e.startedAtMs) >= t._latest) {
      t._latest = Number(e.startedAtMs);
      t.title = e.title || ''; t.artist = e.artist || ''; t.artwork = e.artwork || '';
    }
    byTrack.set(key, t);
  }
  const sortTop = (arr) => arr.sort((a, b) => b.plays - a.plays || b.listenedMs - a.listenedMs).slice(0, 10);
  return {
    supported: true, startMs, endMs, totalListenedMs, totalPlays,
    totalEvents: live.length, uniqueTracks: byTrack.size,
    topArtists: sortTop([...byArtist.values()]),
    topTracks: sortTop([...byTrack.values()]).map(({ _latest, ...t }) => t),
    daily: [...byDay.entries()].sort((a, b) => a[0] - b[0])
      .map(([dayStartMs, listenedMs]) => ({ dayStartMs, listenedMs })),
  };
}

/* ------------------------- 原生桥封装 ------------------------- */

export function statsBegin(track) {
  if (!nativeBridge?.statsBegin) return { ok: false, supported: false };
  try { return JSON.parse(nativeBridge.statsBegin(JSON.stringify(statsPayload(track)))); }
  catch { return { ok: false }; }
}

export function statsUpdateTrack(track) {
  if (!nativeBridge?.statsUpdateTrack) return { ok: false, supported: false };
  try { return JSON.parse(nativeBridge.statsUpdateTrack(JSON.stringify(statsPayload(track)))); }
  catch { return { ok: false }; }
}

export function statsQuery() {
  if (!nativeBridge?.statsQuery) return { supported: false };
  try { return JSON.parse(nativeBridge.statsQuery()); }
  catch { return { supported: false }; }
}

/** 0.33 报告周期查询（独立接口，不改 statsQuery/推荐画像）。 */
export function statsReportQuery(startMs, endMs) {
  if (!nativeBridge?.statsReportQuery) return { supported: false };
  try { return JSON.parse(nativeBridge.statsReportQuery(startMs, endMs)); }
  catch { return { supported: false }; }
}

/** 历史单删联动：软删除该曲全部事件，返回被删 id 列表（撤销用）。 */
export function statsDeleteTrack(track) {
  if (!nativeBridge?.statsDeleteTrack) return { ok: false, supported: false, ids: [] };
  try { return JSON.parse(nativeBridge.statsDeleteTrack(statsTrackKey(track))); }
  catch { return { ok: false, ids: [] }; }
}

export function statsDeleteAll() {
  if (!nativeBridge?.statsDeleteAll) return { ok: false, supported: false, ids: [] };
  try { return JSON.parse(nativeBridge.statsDeleteAll()); }
  catch { return { ok: false, ids: [] }; }
}

export function statsRestore(ids) {
  if (!nativeBridge?.statsRestore || !ids?.length) return { ok: false };
  try { return JSON.parse(nativeBridge.statsRestore(JSON.stringify(ids))); }
  catch { return { ok: false }; }
}
