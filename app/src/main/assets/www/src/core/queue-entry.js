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
