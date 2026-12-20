/**
* 本地推荐（0.29.0）：每日推荐 + 相似歌曲，纯本地实现。
*
* 合规边界（Claude 审查 P0-1）：不接入任何平台账号的每日推荐/相似歌曲
* 逆向接口，不用用户凭证探测社区接口。画像只来自本机统计聚合
* （statsQuery 的 topArtists/topTracks）、收藏与历史；候选只来自现有
* 聚合搜索 searchAll（与用户手动搜索同一通道、同一权益标注）。
* 设置里可关闭（localRecommendEnabled），关闭后不发任何偏好搜索。
*
* 本模块为纯逻辑 + 依赖注入（searchFn 由调用方传入 searchAll），
* Node 单测可直接 import（test/test-recommendation.mjs）。
*/
import { dedupeKey, upgradeArtworkUrl, normArtistKey} from './utils.js';
import { summarizeFeedback, feedbackTrackKey} from './recommendation-feedback.js';
import { statsTrackKey} from './stats.js';
import { rankTracks} from '../sources/rank.js';

export const DAILY_REC_LABEL = '每日推荐 · 根据你的听歌习惯';
export const HOT_REC_LABEL = '热门推荐';
export const SIMILAR_LABEL = '本地相似 · 同歌手';
export const REC_CACHE_KEY = 'dailyRecommendV1';
export const REC_LIMIT = 20;
export const REC_MAX_ARTISTS = 5;
/** 手动刷新限频：两次手动刷新至少间隔 60 秒（防连点打爆音源）。 */
export const REC_MANUAL_REFRESH_MIN_MS = 60_000;

/** 本地日期键 YYYY-MM-DD（按设备本地时区，跨日即刷新）。 */
export function localDateKey(date = new Date()) {
const y = date.getFullYear();
const m = String(date.getMonth() + 1).padStart(2, '0');
const d = String(date.getDate()).padStart(2, '0');
return `${y}-${m}-${d}`;
}

const normArtist = normArtistKey; // 0.30 统一歌手归一口径

const isUsableArtist = (a) => {
const s = String(a || '').trim();
return Boolean(s) && s!== '未知艺人' && s.toLowerCase()!== 'unknown';
};

/** 标题+歌手归一键（跨源同一首歌的第二重过滤，与 dedupeKey 同口径）。 */
export const titleArtistKey = (t) => dedupeKey(t || {});

/**
* 听歌画像：常听歌手（统计优先，收藏/历史兜底）+ 已听集合。
* stats 无原生桥时为 { supported:false}，自动降级收藏/历史歌手，不报错。
* 已听集合双重口径：statsTrackKey（source:sourceId）+ 标题歌手归一键，
* 覆盖历史/收藏/topTracks，同一首歌换源出现也被过滤。
*/
export function buildProfile({ stats, favorites = [], history = [], feedback = []} = {}) {
const fb = summarizeFeedback(feedback);
const heardKeys = new Set();
const heardTitleArtist = new Set();
const addHeard = (t) => {
if (!t) return;
if (t.source && t.sourceId!= null) heardKeys.add(statsTrackKey(t));
if (t.trackKey) heardKeys.add(String(t.trackKey));
if (t.title) heardTitleArtist.add(titleArtistKey(t));
};
(history || []).forEach(addHeard);
(favorites || []).forEach(addHeard);
const topTracks = (stats?.supported && Array.isArray(stats.topTracks))? stats.topTracks: [];
topTracks.forEach(addHeard);

const artists = [];
const seenArtist = new Set();
const pushArtist = (artist, weight, from) => {
if (!isUsableArtist(artist)) return;
const key = normArtist(artist);
if (!key || seenArtist.has(key)) return;
seenArtist.add(key);
artists.push({ artist: String(artist).trim(), weight: weight || 0, from});
};

if (stats?.supported && Array.isArray(stats.topArtists)) {
for (const a of stats.topArtists) pushArtist(a?.artist, a?.plays, 'stats');
}
// 收藏/历史兜底（也补足统计歌手不足 5 位时）：按出现次数排序，收藏权重略高
const counts = new Map();
const bump = (t, w) => {
if (!isUsableArtist(t?.artist)) return;
const key = normArtist(t.artist);
const cur = counts.get(key) || { artist: String(t.artist).trim(), weight: 0};
cur.weight += w;
counts.set(key, cur);
};
(favorites || []).forEach((t) => bump(t, 2));
(history || []).forEach((t) => bump(t, 1));
[...counts.values()]
.sort((a, b) => b.weight - a.weight)
.forEach((c) => pushArtist(c.artist, c.weight, 'library'));

// 0.30 反馈：少推荐歌手从种子剔除；多来点歌手置顶补入
const filtered = artists.filter((a) => !fb.lessArtists.has(normArtist(a.artist)));
for (const [key, name] of fb.moreArtists) {
if (fb.lessArtists.has(key)) continue;
if (!filtered.some((a) => normArtist(a.artist) === key)) {
filtered.unshift({ artist: name, weight: 0, from: 'feedback'});
}
}
return { artists: filtered, heardKeys, heardTitleArtist, topTracks, feedback: fb};
}

/** 是否已听（双重口径任一命中即过滤）。 */
export function isHeard(track, profile) {
if (!track ||!profile) return false;
if (profile.heardKeys.has(statsTrackKey(track))) return true;
return profile.heardTitleArtist.has(titleArtistKey(track));
}

const artistMatches = (trackArtist, seedArtist) => {
const a = normArtist(trackArtist);
const s = normArtist(seedArtist);
return Boolean(a && s && (a.includes(s) || s.includes(a)));
};

/**
* 候选整理：克隆后 rankTracks 排序 + 跨源折叠。
* 空查询语义（Claude 审查 P1-4）：rankTracks(entries, '') 的相关性分恒为 0，
* 只剩源权重、源内原序、完整信息、版本/权益降权——它不评估歌曲与偏好的
* 匹配度，偏好匹配由本模块的歌手选择与过滤负责。克隆避免 _rank/altTracks
* 写回搜索结果原对象。
*/
function rankCandidates(candidates) {
const entries = candidates.map((c, i) => ({
track: {...c.track, recReason: c.reason, recArtist: c.artist},
srcName: c.track.source,
srcRank: i,
}));
return rankTracks(entries, '');
}

/** 按歌手轮转取歌，保证每日推荐不被一位歌手占满（组内保持 rank 顺序）。 */
function roundRobinByArtist(tracks, limit) {
const groups = new Map();
for (const t of tracks) {
const k = t.recArtist || '';
if (!groups.has(k)) groups.set(k, []);
groups.get(k).push(t);
}
const queues = [...groups.values()];
const out = [];
let progressed = true;
while (out.length < limit && progressed) {
progressed = false;
for (const q of queues) {
if (out.length >= limit) break;
if (q.length) { out.push(q.shift()); progressed = true;}
}
}
return out;
}

/**
* 每日推荐（本地版）：对 top 歌手（≤5）逐个聚合搜索，过滤已听与
* 试听/Demo，跨源折叠，每首带推荐理由。无画像返回 cold，不报错。
* @param {{stats?:object, favorites?:object[], history?:object[],
* searchFn:(q:string,opts?:object)=>Promise<{tracks:object[]}>,
* limit?:number, signal?:AbortSignal}} opts
*/
export async function buildDailyRecommendations({
stats, favorites = [], history = [], feedback = [], searchFn, limit = REC_LIMIT, signal,
} = {}) {
const profile = buildProfile({ stats, favorites, history, feedback});
const seeds = profile.artists.slice(0, REC_MAX_ARTISTS);
if (!seeds.length) return { status: 'cold', tracks: [], artists: []};

const perArtist = await Promise.allSettled(seeds.map(async (seed) => {
const { tracks} = await searchFn(seed.artist, { limit: 20, signal});
return { seed, tracks: tracks || []};
}));

const candidates = [];
let anyOk = false;
for (const r of perArtist) {
if (r.status!== 'fulfilled') continue;
anyOk = true;
const { seed, tracks} = r.value;
for (const t of tracks) {
if (!t || t.source === 'demo' || t.access === 'preview') continue;
if (!artistMatches(t.artist, seed.artist)) continue;
if (isHeard(t, profile)) continue;
if (profile.feedback.dislikeKeys.has(feedbackTrackKey(t))) continue;
candidates.push({ track: t, artist: seed.artist, reason: `因为你常听 ${seed.artist}`});
}
}
if (!anyOk) return { status: 'error', tracks: [], artists: seeds.map((s) => s.artist)};

const ranked = rankCandidates(candidates);
const seen = new Set();
const deduped = ranked.filter((t) => {
const k = titleArtistKey(t);
if (seen.has(k)) return false;
seen.add(k);
return true;
});
return {
status: deduped.length? 'ok': 'empty',
tracks: roundRobinByArtist(deduped, limit),
artists: seeds.map((s) => s.artist),
};
}

/**
* 相似歌曲（本地版）：同歌手聚合搜索，过滤种子曲本身（双重口径），
* 跨源折叠。不预加载——仅用户点「发现相似歌曲」时调用。
*/
export async function buildSimilarTracks(seedTrack, { searchFn, limit = REC_LIMIT, signal, feedback = []} = {}) {
const fb = summarizeFeedback(feedback);
if (!seedTrack ||!isUsableArtist(seedTrack.artist)) {
return { status: 'empty', tracks: []};
}
const seedKey = statsTrackKey(seedTrack);
const seedTitleArtist = titleArtistKey(seedTrack);
const { tracks} = await searchFn(seedTrack.artist, { limit: 30, signal});
const candidates = [];
for (const t of tracks || []) {
if (!t || t.source === 'demo' || t.access === 'preview') continue;
if (!artistMatches(t.artist, seedTrack.artist)) continue;
if (statsTrackKey(t) === seedKey || titleArtistKey(t) === seedTitleArtist) continue;
if (fb.dislikeKeys.has(feedbackTrackKey(t))) continue;
candidates.push({
track: t,
artist: seedTrack.artist,
reason: `${SIMILAR_LABEL} · 与「${seedTrack.title}」同歌手`,
});
}
const ranked = rankCandidates(candidates);
const seen = new Set();
const deduped = ranked.filter((t) => {
const k = titleArtistKey(t);
if (seen.has(k)) return false;
seen.add(k);
return true;
});
return { status: deduped.length? 'ok': 'empty', tracks: deduped.slice(0, limit)};
}

/* ------------------------- 每日缓存（白名单清洗） ------------------------- */

/**
* 缓存白名单字段（Claude 审查 P1-3）：只保留可持久化的曲目字段 + 推荐理由，
* 清洗 _rank/altSources/altTracks/audioUrl/pluginItem/triedSources 等
* 运行时/敏感字段。audioUrl 一律不落盘（0.15 规则），播放时重新取链。
*/
export function cleanRecTrack(track) {
if (!track ||!track.source || track.sourceId == null) return null;
return {
id: `${track.source}:${track.sourceId}`,
source: String(track.source),
sourceId: String(track.sourceId),
title: String(track.title || '未知曲目'),
artist: String(track.artist || '未知艺人'),
album: track.album?? null,
duration: Number.isFinite(track.duration)? track.duration: null,
artwork: track.artwork &&!String(track.artwork).startsWith('blob:')
? upgradeArtworkUrl(track.artwork): null,
ext: track.ext?? null,
mediaMid: track.mediaMid?? null,
origSource: track.origSource?? null,
lxSourceKey: track.lxSourceKey?? null,
access: track.access?? null,
recReason: track.recReason? String(track.recReason).slice(0, 80): null,
recArtist: track.recArtist? String(track.recArtist).slice(0, 80): null,
};
}

export function serializeRecCache(dateKey, tracks, generatedAt = Date.now()) {
return {
date: dateKey,
generatedAt,
tracks: (tracks || []).map(cleanRecTrack).filter(Boolean),
};
}

/** 读缓存：日期不是今天（跨日）或结构损坏一律返回 null，触发刷新。 */
export function parseRecCache(raw, todayKey = localDateKey()) {
if (!raw || typeof raw!== 'object' || raw.date!== todayKey) return null;
if (!Array.isArray(raw.tracks)) return null;
const tracks = raw.tracks.map(cleanRecTrack).filter(Boolean);
return { date: raw.date, generatedAt: Number(raw.generatedAt) || 0, tracks};
}

/** 0.30 P0-1：读当日缓存时按最新反馈再过滤，反馈立即生效不等跨日。 */
export function filterRecTracksByFeedback(tracks, feedback = []) {
const fb = summarizeFeedback(feedback);
return (tracks || []).filter((t) => !fb.dislikeKeys.has(feedbackTrackKey(t))
&& !fb.lessArtists.has(normArtist(t.recArtist || t.artist)));
}

/** 手动刷新限频判定（纯函数，单测覆盖）。 */
export function canManualRefresh(lastMs, nowMs = Date.now()) {
if (!lastMs) return true;
return nowMs - lastMs >= REC_MANUAL_REFRESH_MIN_MS;
}
