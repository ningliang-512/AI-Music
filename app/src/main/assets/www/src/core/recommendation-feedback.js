/**
 * 推荐反馈（0.30）：不喜欢这首 / 少推荐这个歌手 / 多来点类似。
 * 纯本地存储键 recommendFeedback，不进备份白名单、不上传。
 * 衰减：不喜欢/少推荐 90 天、多来点 30 天后自动过期，避免误操作永久屏蔽；
 * 上限 500 条，过期先清、再按时间淘汰最旧。
 * 曲目键用版本感知键（rank.versionAwareTrackKey，与折叠 collapseKey 同规则）：
 * 不喜欢录音室版不误伤 Live/Remix/翻唱版。歌手归一统一 normArtistKey。
 */
import * as storage from './storage.js';
import { normArtistKey } from './utils.js';
import { versionAwareTrackKey } from '../sources/rank.js';

export const FEEDBACK_KEY = 'recommendFeedback';
export const FEEDBACK_MAX = 500;
export const FEEDBACK_TTL_MS = {
  'dislike-track': 90 * 24 * 3600 * 1000,
  'less-artist': 90 * 24 * 3600 * 1000,
  'more-like': 30 * 24 * 3600 * 1000,
};

export const feedbackTrackKey = (track) => versionAwareTrackKey(track || {});

/** 纯函数：清理过期 + 超上限淘汰，返回新数组（不改入参）。 */
export function pruneFeedback(events, now = Date.now()) {
  const live = (Array.isArray(events) ? events : [])
    .filter((e) => e && FEEDBACK_TTL_MS[e.type] && Number.isFinite(e.at)
      && now - e.at < FEEDBACK_TTL_MS[e.type]);
  live.sort((a, b) => a.at - b.at);
  return live.slice(-FEEDBACK_MAX);
}

/** 纯函数：写入一条反馈（同类型同键覆盖刷新时间），返回新数组。 */
export function addFeedbackEvent(events, { type, track, artist, now = Date.now() } = {}) {
  if (!FEEDBACK_TTL_MS[type]) return pruneFeedback(events, now);
  const artistName = String(artist || track?.artist || '').trim();
  const ev = {
    type,
    key: type === 'dislike-track' ? feedbackTrackKey(track) : normArtistKey(artistName),
    artistKey: normArtistKey(artistName),
    title: type === 'dislike-track' ? String(track?.title || '').slice(0, 80) : '',
    artist: artistName.slice(0, 80),
    at: now,
  };
  if (!ev.key) return pruneFeedback(events, now);
  const rest = pruneFeedback(events, now)
    .filter((e) => !(e.type === type && e.key === ev.key));
  // 少推荐与多来点互斥：后写覆盖先写
  const cleaned = (type === 'less-artist' || type === 'more-like')
    ? rest.filter((e) => !(e.artistKey === ev.artistKey
      && (e.type === 'less-artist' || e.type === 'more-like')))
    : rest;
  return pruneFeedback([...cleaned, ev], now);
}

export function removeFeedbackEvent(events, { type, key } = {}) {
  return (Array.isArray(events) ? events : [])
    .filter((e) => !(e.type === type && e.key === key));
}

/** 汇总当前生效反馈：dislikeKeys / lessArtists / moreArtists（歌手归一键集合）。 */
export function summarizeFeedback(events, now = Date.now()) {
  const dislikeKeys = new Set();
  const lessArtists = new Set();
  const moreArtists = new Map();
  for (const e of pruneFeedback(events, now)) {
    if (e.type === 'dislike-track') dislikeKeys.add(e.key);
    else if (e.type === 'less-artist') lessArtists.add(e.artistKey);
    else if (e.type === 'more-like') moreArtists.set(e.artistKey, e.artist);
  }
  return { dislikeKeys, lessArtists, moreArtists };
}

let cache = null;
export function loadFeedback() {
  if (!cache) cache = pruneFeedback(storage.read(FEEDBACK_KEY, []) || []);
  return cache;
}

function persist() {
  try { storage.write(FEEDBACK_KEY, cache); } catch { /* 反馈写失败不影响播放 */ }
}

/** 记录反馈并落盘，返回事件（供撤销）。 */
export function recordFeedback({ type, track, artist } = {}) {
  const before = loadFeedback();
  cache = addFeedbackEvent(before, { type, track, artist });
  persist();
  return cache[cache.length - 1] || null;
}

export function undoFeedback(ev) {
  if (!ev) return;
  cache = removeFeedbackEvent(loadFeedback(), ev);
  persist();
}

export function clearFeedback() {
  cache = [];
  persist();
}
