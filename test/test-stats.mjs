// Sonic 0.23 单测：播放会话（换源不双计数）/有效播放/聚合/软删除排除
// + 历史替换与单删撤销（library 纯逻辑需 localStorage 垫片）+ 原生静态核对
import { readFileSync } from 'node:fs';

// localStorage 垫片（library/state 导入时读存储）
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
globalThis.window = globalThis;

const {
  createPlaySession, statsTrackKey, statsPayload, isEffective,
  formatListenMs, aggregateStats, EFFECTIVE_MS,
} = await import('../app/src/main/assets/www/src/core/stats.js');
const { state } = await import('../app/src/main/assets/www/src/core/state.js');
const { addHistory, replaceHistory, removeHistory, restoreHistory } =
  await import('../app/src/main/assets/www/src/core/library.js');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};

const qq = { id: 'qqmusic:1', source: 'qqmusic', sourceId: '1', title: '晴天', artist: '周杰伦', duration: 269 };
const wy = { id: 'netease:2', source: 'netease', sourceId: '2', title: '晴天', artist: '周杰伦', duration: 270 };

// 会话：出声 begin，同曲重复 playing 不重复，换源 update 沿用
const s1 = createPlaySession();
check('首次出声 begin', s1.begin(qq).action === 'begin');
check('同曲重复 playing 不重复 begin', s1.begin(qq).action === 'none');
check('换源 update 沿用同一事件', s1.fallback(wy).action === 'update');
check('换源后新源出声不 begin', s1.begin(wy).action === 'none');
check('会话键更新为新源', s1.current().trackKey === 'netease:2');
s1.reset();
check('reset 后重新 begin（单曲循环）', s1.begin(wy).action === 'begin');
const s2 = createPlaySession();
check('未出声就换源 -> begin 语义（player 侧重置等出声）', s2.fallback(wy).action === 'begin');

// 身份与 payload 白名单
check('trackKey 来源内唯一', statsTrackKey(qq) === 'qqmusic:1');
const payload = statsPayload({ ...qq, artwork: 'http://x/c.jpg', audioUrl: 'https://secret', pluginItem: { a: 1 } });
check('payload 不含 audioUrl/pluginItem', !('audioUrl' in payload) && !('pluginItem' in payload));
check('payload artwork http 升级 https', payload.artwork === 'https://x/c.jpg');

// 有效播放口径
check('29.9s 不计数', !isEffective(29_900));
check('30s 计数', isEffective(EFFECTIVE_MS));
check('时长格式 秒', formatListenMs(45_000) === '45 秒');
check('时长格式 分钟', formatListenMs(125_000) === '2 分钟');
check('时长格式 小时', formatListenMs(3_900_000) === '1 小时 5 分');

// 聚合：软删除排除、今日归属、常听排序
const now = new Date(); now.setHours(12, 0, 0, 0);
const agg = aggregateStats([
  { trackKey: 'qqmusic:1', title: '晴天', artist: '周杰伦', listenedMs: 60_000, counted: 1, startedAtMs: now.getTime() },
  { trackKey: 'qqmusic:1', title: '晴天', artist: '周杰伦', listenedMs: 10_000, counted: 0, startedAtMs: now.getTime() },
  { trackKey: 'netease:9', title: '夜曲', artist: '周杰伦', listenedMs: 90_000, counted: 1, startedAtMs: now.getTime() - 86_400_000 },
  { trackKey: 'qqmusic:1', title: '晴天', artist: '周杰伦', listenedMs: 999_000, counted: 1, deleted: 1, startedAtMs: now.getTime() },
], now.getTime());
check('聚合总时长排除软删除', agg.totalListenedMs === 160_000, String(agg.totalListenedMs));
check('聚合有效次数', agg.totalPlays === 2);
check('聚合事件数排除软删除', agg.totalEvents === 3);
check('今日时长只算今日事件', agg.todayListenedMs === 70_000);
check('常听歌手聚合', agg.topArtists[0]?.artist === '周杰伦' && agg.topArtists[0].plays === 2);
check('常听歌曲同键合并', agg.topTracks.find((t) => t.trackKey === 'qqmusic:1')?.events === 2);

// 历史：换源原位替换不双条、单删+撤销
state.history = [];
addHistory(qq);
check('历史一条', state.history.length === 1);
const playedAt = state.history[0].playedAt;
replaceHistory(qq, wy);
check('换源历史仍一条', state.history.length === 1);
check('换源历史更新为新源', state.history[0].source === 'netease');
check('换源保留首次 playedAt', state.history[0].playedAt === playedAt);
addHistory({ id: 'netease:3', source: 'netease', sourceId: '3', title: '夜曲', artist: '周杰伦' });
check('第二首入历史', state.history.length === 2);
const removed = removeHistory(wy);
check('单删移除一条', state.history.length === 1 && removed?.track.title === '晴天');
check('单删不存在返回 null', removeHistory(wy) === null);
check('撤销原位恢复', restoreHistory(removed) && state.history.length === 2
  && state.history[removed.index].title === '晴天');
check('重复撤销不重复插入', restoreHistory(removed) === false && state.history.length === 2);

// 原生静态核对：SQLite 直实现、单调时钟、软删除、桥方法齐全
const storeKt = readFileSync(new URL(
  '../app/src/main/java/com/ning/sonic/PlayStatsStore.kt', import.meta.url), 'utf8');
const svcKt = readFileSync(new URL(
  '../app/src/main/java/com/ning/sonic/PlaybackService.kt', import.meta.url), 'utf8');
const actKt = readFileSync(new URL(
  '../app/src/main/java/com/ning/sonic/MainActivity.kt', import.meta.url), 'utf8');
check('原生 SQLiteOpenHelper 直实现', storeKt.includes('SQLiteOpenHelper') && !storeKt.includes('androidx.room'));
check('单调时钟 elapsedRealtime', storeKt.includes('elapsedRealtime'));
check('有效播放 30s 常量', storeKt.includes('EFFECTIVE_MS = 30_000L'));
check('软删除 deleted 标记', storeKt.includes('deleted=0') && storeKt.includes('put("deleted", 1)'));
check('服务 onIsPlayingChanged 采集', svcKt.includes('startStatsSegment()') && svcKt.includes('flushStatsSegment("pause")'));
check('桥方法齐全', ['statsBegin', 'statsUpdateTrack', 'statsQuery', 'statsDeleteTrack', 'statsRestore']
  .every((m) => actKt.includes(`fun ${m}`)));

console.log(`\ntest-stats: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
