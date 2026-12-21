/**
 * 队列条目身份（0.44.0）：同一曲目可在队列出现多次，track.id 相同，
 * 必须靠 queueEntryId 区分「哪一次出现」。纯逻辑，供 Node 单测。
 * - 新入队条目每次生成新 entryId（不去重，允许重复曲目）；
 * - 换源替换当前条目时保留原 entryId（见 player.js）；
 * - 原生 mediaId 下发 entryId，回传对齐时精确命中对应条目；
 * - 旧版原生 mediaId 是 track.id，对齐时优先当前下标、否则首个同 id。
 */
import { uid } from './utils.js';

export const QUEUE_PERSIST_MAX = 300;

export function newQueueEntryId() {
  return uid('qe');
}

const validEntryId = (v) => (typeof v === 'string' && v.trim() ? v : null);

/**
 * 补齐/修复队列条目的 entryId：缺失、非法或与前面条目重复的一律换新，
 * 已有且唯一的保留（恢复队列时条目身份不漂移）。不改入参，返回新数组。
 * makeId 可注入便于单测确定性。
 */
export function ensureQueueEntryIds(queue, makeId = newQueueEntryId) {
  const seen = new Set();
  return (Array.isArray(queue) ? queue : []).map((t) => {
    let entryId = validEntryId(t?.queueEntryId);
    if (!entryId || seen.has(entryId)) {
      entryId = makeId();
      while (!validEntryId(entryId) || seen.has(entryId)) entryId = makeId();
    }
    seen.add(entryId);
    return t && t.queueEntryId === entryId ? t : { ...t, queueEntryId: entryId };
  });
}

/**
 * 按原生回传 mediaId 找队列下标：
 * 1) entryId 精确命中优先（重复曲目也能命中第二条）；
 * 2) 旧 mediaId=track.id：当前下标正是该曲则保持当前（不跳回第一条），
 *    否则取首个同 id 条目；
 * 3) 都没有返回 -1（原生在播队列外曲目，调用方不打扰）。
 */
export function findQueueEntryIndex(queue, mediaId, currentIndex = -1) {
  if (!Array.isArray(queue) || !queue.length || !mediaId) return -1;
  const exact = queue.findIndex((t) => t?.queueEntryId && t.queueEntryId === mediaId);
  if (exact >= 0) return exact;
  if (currentIndex >= 0 && currentIndex < queue.length
      && queue[currentIndex]?.id === mediaId) return currentIndex;
  return queue.findIndex((t) => t?.id === mediaId);
}

/**
 * 落盘窗口（语义须与 CHANGELOG 一致）：
 * - 内存队列保留全量，落盘最多 max 条，取当前曲附近窗口
 *   start = max(0, min(index-50, len-max))；
 * - 返回 index 是窗口内下标（原 index - start）；
 * - 恢复后队列即该窗口，窗口外条目不再回来。
 * index 非法（-1 等）时窗口从头取、index 原样保留。
 */
export function persistedQueueWindow(queue, index, max = QUEUE_PERSIST_MAX) {
  const list = Array.isArray(queue) ? queue : [];
  if (list.length <= max) return { queue: list.slice(), index, start: 0 };
  const start = Math.max(0, Math.min(index - 50, list.length - max));
  return { queue: list.slice(start, start + max), index: index - start, start };
}

/* ---------------- 0.46 命令式队列协议（JS 侧纯函数） ----------------
 * Service 持队列条目表与播放位置唯一权威，JS 只发增量命令并按回传
 * 状态渲染。条目载荷只含取链/展示元数据：不含播放 URL、headers、凭证
 * （临时地址逐首取链，headers 由音源静态派生）。 */

export const NATIVE_SUPPORTED_SOURCES = ['qqmusic', 'netease', 'bodian', 'kuwo'];

export function isNativeSupportedSource(source) {
  return NATIVE_SUPPORTED_SOURCES.includes(source);
}

/** 队列条目 -> 原生命令载荷（剥离 audioUrl/headers/altTracks 等本地字段）。 */
export function queueEntryPayload(track) {
  if (!track) return null;
  return {
    entryId: track.queueEntryId || '',
    trackId: track.id || '',
    source: track.source || '',
    sourceId: track.sourceId != null ? String(track.sourceId) : '',
    mediaMid: track.mediaMid ?? null,
    title: track.title || '',
    artist: track.artist || '',
    album: track.album || '',
    artwork: track.artwork && /^https?:/.test(track.artwork) ? track.artwork : '',
    duration: Number.isFinite(track.duration) ? track.duration : 0,
    access: track.access ?? null,
    // 本地 content/file 稳定地址原生直接 load；http 临时地址永不下发
    audioUrl: /^(content|file):\/\//.test(track.audioUrl || '') ? track.audioUrl : null,
  };
}

/** 原生条目表 -> JS 渲染用 track 列表（启动采纳原生队列时用）。 */
export function tracksFromNativeEntries(entries) {
  return (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.entryId && e.source && e.sourceId != null)
    .map((e) => ({
      id: e.trackId || `${e.source}:${e.sourceId}`,
      source: e.source,
      sourceId: String(e.sourceId),
      title: e.title || '未知曲目',
      artist: e.artist || '未知艺人',
      album: e.album || null,
      duration: Number.isFinite(e.duration) && e.duration > 0 ? e.duration : null,
      artwork: e.artwork || null,
      audioUrl: /^(content|file):\/\//.test(e.audioUrl || '') ? e.audioUrl : null,
      mediaMid: e.mediaMid ?? null,
      access: e.access ?? null,
      altTracks: null,
      queueEntryId: e.entryId,
    }));
}

/**
 * 启动冲突判定：原生已有载入曲目且条目表非空时原生位置权威，
 * JS 不得用恢复队列覆盖（replace 非 force 会被原生拒绝并回 adopted）；
 * 条目顺序一致时只需对齐下标，不一致时整表采纳原生条目渲染。
 */
export function nativeQueueAdoption(jsQueue, nativeState) {
  if (!nativeState?.supported || !nativeState.hasItem
      || !Array.isArray(nativeState.entries) || !nativeState.entries.length) {
    return { adopt: false, sameOrder: false };
  }
  const jsIds = (Array.isArray(jsQueue) ? jsQueue : []).map((t) => t?.queueEntryId || '');
  const nativeIds = nativeState.entries.map((e) => e.entryId);
  const sameOrder = jsIds.length === nativeIds.length
    && jsIds.every((id, i) => id === nativeIds[i]);
  return { adopt: true, sameOrder };
}
