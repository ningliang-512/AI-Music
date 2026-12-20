import { demoSource } from './demo.js';
import { localSource } from './local.js';
import { audiusSource } from './audius.js';
import { archiveSource } from './archive.js';
import { itunesSource } from './itunes.js';
import { jamendoSource } from './jamendo.js';
import { platformSources } from './platform/config.js';
import { AppError, dedupeKey, isAbortError, trackKey } from '../core/utils.js';
import { rankTracks } from './rank.js';
import { recordHealth, loadHealth, sortByHealth } from '../core/source-health.js';
import { state } from '../core/state.js';

/** 音源注册表：新增音源只需在此登记 */
export const sourceList = [
  localSource,
  audiusSource,
  archiveSource,
  itunesSource,
  jamendoSource,
  ...platformSources,
  demoSource,
];

/* 0.31.2：Jamendo / Archive 默认隐藏（设置可开回）。隐藏只影响聚合搜索、
 * 发现推荐、自动换源与状态/健康展示；getSource 不过滤，历史/歌单里的
 * 旧曲目仍可取链播放。 */
const TOGGLEABLE = { jamendo: 'jamendoEnabled', archive: 'archiveEnabled' };
export function isSourceEnabled(id) {
  const key = TOGGLEABLE[id];
  return !key || state.settings[key] === true;
}
export function visibleSourceList() {
  return sourceList.filter((s) => isSourceEnabled(s.id));
}

/** 按 id 查找音源：直接查 sourceList，保证后导入的自定义源也能命中 */
export function getSource(id) {
  return sourceList.find((s) => s.id === id) || null;
}

export function sourceName(id) {
  return getSource(id)?.name ?? id;
}

export async function resolveUrl(track, opts = {}) {
  const src = getSource(track.source);
  if (!src) throw new AppError('SOURCE_UNKNOWN', `未知音源：${track.source}`);
  const t0 = Date.now();
  try {
    const url = await src.resolveUrl(track, opts);
    recordHealth({ source: src.id, stage: 'resolve', ok: true, ms: Date.now() - t0 });
    return url;
  } catch (err) {
    if (!isAbortError(err)) {
      recordHealth({ source: src.id, stage: 'resolve', ok: false, ms: Date.now() - t0, error: err?.message });
    }
    throw err;
  }
}

export function dedupe(tracks) {
  const seenIds = new Set();
  const seenTitles = new Set();
  const out = [];
  for (const t of tracks) {
    const idKey = trackKey(t);
    if (seenIds.has(idKey)) continue;
    const titleKey = dedupeKey(t);
    if (seenTitles.has(titleKey)) continue;
    seenIds.add(idKey);
    seenTitles.add(titleKey);
    out.push(t);
  }
  return out;
}

/**
 * 跨音源并行搜索。
 * - 单个音源失败不影响其它音源，错误以结构体返回；
 * - 每个音源内部有 8s 超时兜底；
 * - 结果按相关性排序（原唱优先，见 rank.js），同名同歌手多源折叠为一条并标 altSources。
 * @returns {Promise<{tracks: import('./base.js').Track[], errors: {source:string,code:string,message:string}[]}>}
 */
export async function searchAll(query, { sourceIds, limit = 20, signal, onPartial } = {}) {
  const targets = sourceList.filter((s) => isSourceEnabled(s.id) && !s.noSearch && (!sourceIds || sourceIds.includes(s.id)));
  if (!targets.length) return { tracks: [], errors: [] };

  const errors = [];
  const buckets = [];
  let pending = targets.length;

  // 渐进结果（0.9 骨架屏）：每源一回来就回调当前合并结果，不等最慢的源。
  // 0.9.2 相关性排序：原唱优先（字段匹配+官方源权重+源内原序-降权词），
  // 渐进回调与最终结果走同一套打分，排序随新源到达只会更准、不会乱跳。
  const buildResult = () => {
    const entries = buckets.flatMap((b) => b.tracks.map((track, i) => ({
      track, srcName: b.src.name, srcRank: i,
    })));
    const tracks = rankTracks(entries, query);
    return { tracks, errors: [...errors], pending };
  };

  await Promise.all(targets.map(async (src) => {
    const t0 = Date.now();
    try {
      if (src.requiresAuth && !src.isReady()) {
        throw new AppError('SOURCE_NOT_CONFIGURED', src.hint || '音源未就绪');
      }
      // 单源兜底超时：插件源内部最长 25s，不能让它拖住整个聚合搜索。
      const tracks = await Promise.race([
        src.search(query, { signal, limit }),
        new Promise((_, reject) => setTimeout(
          () => reject(new AppError('SOURCE_TIMEOUT', '音源响应超时', { retriable: true })),
          src.id.startsWith('plugin:') ? 18000 : 10000,
        )),
      ]);
      recordHealth({ source: src.id, stage: 'search', ok: true, ms: Date.now() - t0 });
      buckets.push({ src, tracks });
    } catch (err) {
      if (!isAbortError(err) && err?.code !== 'SOURCE_NOT_CONFIGURED') {
        recordHealth({ source: src.id, stage: 'search', ok: false, ms: Date.now() - t0, error: err?.message });
        errors.push({
          source: src.id,
          code: err?.code || 'SOURCE_UNKNOWN_ERROR',
          message: err?.message || '搜索失败',
        });
      }
    } finally {
      pending -= 1;
      try { onPartial?.(buildResult()); } catch { /* 回调异常不影响搜索 */ }
    }
  }));

  const { tracks } = buildResult();
  return { tracks, errors };
}

/** 发现页聚合推荐，失败静默降级 */
export async function featuredAll({ signal, limit = 12 } = {}) {
  const tasks = sourceList
    .filter((s) => isSourceEnabled(s.id) && typeof s.featured === 'function' && (!s.requiresAuth || s.isReady()))
    .map(async (src) => {
      const tracks = await src.featured({ signal, limit });
      return { tracks: tracks ?? [] };
    });
  const settled = await Promise.allSettled(tasks);
  const all = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') all.push(...r.value.tracks);
  }
  return dedupe(all);
}

export { localSource };

/* ------------------------- 多源自动切换（0.10） -------------------------
 * 当前曲播不了（会员/试听/取链失败）时，在其他已启用源里找同名同歌手完整版。
 * 只找账号权益内/免费可播的版本：iTunes 试听源与 Demo 不参与；
 * 候选按源优先级排序（官方源 > 波点 > 本地 > 插件 UGC > 免费源），
 * 匹配要求标题核心相等 + 歌手重叠，翻唱/live 等版本不冒充原唱。
 */

const FALLBACK_PRIORITY = (src) => {
  switch (src.id) {
    case 'qqmusic': case 'netease': return 0;
    case 'bodian': case 'kugou': case 'kuwo': return 1;
    case 'local': return 2;
    default: break;
  }
  if (src.id.startsWith('plugin:') || src.id.startsWith('lx:')) return 3;
  if (src.id.startsWith('custom')) return 4;
  return 5; // audius / jamendo / archive 等免费源
};

function normCore(v) {
  return String(v || '').toLowerCase()
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, '')
    .replace(/[\s\-_·.,!?~'"“”‘’、：:;；/\\|&+*()（）[\]<>《》]+/g, '');
}

const VARIANT_WORDS = ['翻唱', 'cover', '伴奏', 'karaoke', 'live', '现场', 'remix', 'dj',
  '串烧', '合集', '钢琴版', '吉他版', '纯音乐', 'instrumental', '加速', '减速', '铃声', '教学'];

function artistParts(artist) {
  return String(artist || '').split(/[/、,&]|feat\.?|ft\.?/i).map(normCore).filter(Boolean);
}

/** 候选与原曲的匹配分：<0 表示不匹配（不冒充）。 */
function fallbackMatchScore(orig, cand) {
  const ot = normCore(orig.title);
  const ct = normCore(cand.title);
  if (!ot || !ct || ot !== ct) return -1;
  // 原曲不是翻唱/live 版时，候选带这些词的不算同一版本
  const origHay = `${orig.title} ${orig.artist}`.toLowerCase();
  const candHay = `${cand.title} ${cand.artist}`.toLowerCase();
  for (const w of VARIANT_WORDS) {
    if (!origHay.includes(w) && candHay.includes(w)) return -1;
  }
  const oa = artistParts(orig.artist);
  const ca = artistParts(cand.artist);
  const overlap = oa.some((a) => ca.some((c) => a === c || a.includes(c) || c.includes(a)));
  if (!overlap) return -1;
  let score = 100;
  if (cand.access === 'vip' || cand.access === 'paid') score -= 25; // 会员版靠后，先试免费的
  if (Number.isFinite(orig.duration) && Number.isFinite(cand.duration)
      && orig.duration > 0 && cand.duration > 0) {
    const diff = Math.abs(orig.duration - cand.duration);
    if (diff > 90) return -1;
    score -= Math.min(30, diff);
  }
  return score;
}

/**
 * 在其他源里搜索同名同歌手完整版候选。
 * @param {object} track 原曲
 * @param {Set<string>} excludeSourceIds 已试过的源（防循环）
 * @returns {Promise<{candidates: object[], notes: {source:string, message:string}[]}>}
 */
export async function findFallbackTracks(track, excludeSourceIds = new Set()) {
  const titleCore = String(track.title || '')
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, '').trim();
  const artistFirst = String(track.artist || '').split(/[/、,&]/)[0].trim();
  const query = `${titleCore} ${artistFirst}`.trim();
  const targets = sourceList.filter((s) =>
    isSourceEnabled(s.id)
    && !excludeSourceIds.has(s.id)
    && s.id !== 'demo' && s.id !== 'itunes' // 试听源不冒充完整版
    && (!s.requiresAuth || s.isReady()));
  const notes = [];
  const found = [];
  // LX 源仅取链、无搜索：原曲平台有对应 LX 源键且脚本声明该源时，
  // 以原曲克隆作为取链候选参与换源（不冒充搜索结果）。
  const LX_KEY = { kuwo: 'kw', bodian: 'kw', kugou: 'kg', qqmusic: 'tx', netease: 'wy', local: 'local' };
  const origLxKey = LX_KEY[track.origSource || track.source];
  if (origLxKey) {
    for (const src of sourceList) {
      if (!src.id.startsWith('lx:') || excludeSourceIds.has(src.id)) continue;
      const declared = src.lxPlugin?.lxSources || [];
      // 静态识别为空时以运行时 inited 为准，仍给一次机会
      if (declared.length && !declared.includes(origLxKey)) {
        notes.push({ source: src.id, message: `未声明 ${origLxKey} 源` });
        continue;
      }
      found.push({
        track: {
          ...track, id: `${src.id}:${track.sourceId}`, source: src.id,
          origSource: track.origSource || track.source, lxSourceKey: origLxKey,
          access: null, audioUrl: null, altTracks: null,
        },
        score: 90, src, priority: FALLBACK_PRIORITY(src),
      });
    }
  }
  await Promise.all(targets.filter((src) => !src.noSearch).map(async (src) => {
    const t0 = Date.now();
    try {
      const tracks = await Promise.race([
        src.search(query, { limit: 10 }),
        new Promise((_, reject) => setTimeout(
          () => reject(new AppError('SOURCE_TIMEOUT', '音源响应超时', { retriable: true })),
          src.id.startsWith('plugin:') ? 18000 : 10000,
        )),
      ]);
      let best = null;
      for (const cand of tracks || []) {
        if (cand.access === 'preview') continue;
        const score = fallbackMatchScore(track, cand);
        if (score >= 0 && (!best || score > best.score)) best = { track: cand, score };
      }
      recordHealth({ source: src.id, stage: 'search', origin: 'fallback', ok: true, ms: Date.now() - t0 });
      if (best) found.push({ ...best, src, priority: FALLBACK_PRIORITY(src) });
      else notes.push({ source: src.id, message: '无同名同歌手完整版' });
    } catch (err) {
      recordHealth({ source: src.id, stage: 'search', origin: 'fallback', ok: false, ms: Date.now() - t0, error: err?.message });
      notes.push({ source: src.id, message: err?.message || '搜索失败' });
    }
  }));
  const sorted = sortByHealth(found, loadHealth()); // 0.37 健康调度快照
  found.length = 0; found.push(...sorted);
  return { candidates: found.map((f) => f.track), notes };
}
