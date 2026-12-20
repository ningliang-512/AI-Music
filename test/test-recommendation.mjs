// Sonic 0.29 单测：本地每日推荐 + 相似歌曲（纯逻辑，searchFn 注入假数据）。
// 合规门：本版不接入平台账号日推/相似逆向接口，只用统计/收藏/历史 + 聚合搜索。
import { readFileSync } from 'node:fs';
import {
  buildProfile, buildDailyRecommendations, buildSimilarTracks,
  cleanRecTrack, serializeRecCache, parseRecCache, canManualRefresh,
  localDateKey, DAILY_REC_LABEL, HOT_REC_LABEL, SIMILAR_LABEL, REC_CACHE_KEY,
} from '../app/src/main/assets/www/src/core/recommendation.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};
const mk = (source, id, title, artist, extra = {}) => ({
  id: `${source}:${id}`, source, sourceId: id, title, artist,
  album: '专辑', duration: 240, artwork: 'https://x/y.jpg', access: null, ...extra,
});

/* ---- 空统计降级：无原生桥 supported:false -> 收藏/历史歌手兜底，不报错 ---- */
{
  const fav = [mk('netease', 'f1', '晴天', '周杰伦')];
  const hist = [mk('qqmusic', 'h1', '夜曲', '周杰伦'), mk('netease', 'h2', '麻雀', '李荣浩')];
  const profile = buildProfile({ stats: { supported: false }, favorites: fav, history: hist });
  check('空统计降级到收藏/历史歌手', profile.artists.length === 2 && profile.artists[0].artist === '周杰伦');
  const cold = await buildDailyRecommendations({
    stats: { supported: false }, favorites: [], history: [],
    searchFn: async () => { throw new Error('冷启动不应发搜索'); },
  });
  check('冷启动无数据返回 cold 不报错', cold.status === 'cold' && cold.tracks.length === 0);
}

/* ---- 画像：统计 topArtists 优先，topTracks 进已听集合 ---- */
{
  const stats = {
    supported: true,
    topArtists: [{ artist: '林俊杰', plays: 9 }, { artist: '周杰伦', plays: 5 }],
    topTracks: [{ trackKey: 'netease:t1', title: '江南', artist: '林俊杰' }],
  };
  const profile = buildProfile({ stats, favorites: [], history: [] });
  check('统计歌手优先排序', profile.artists[0].artist === '林俊杰' && profile.artists[0].from === 'stats');
  check('topTracks 进已听（statsTrackKey）', profile.heardKeys.has('netease:t1'));
}

/* ---- 每日推荐：已听过滤（双重口径）+ 跨源折叠 + 推荐理由 ---- */
{
  const stats = {
    supported: true,
    topArtists: [{ artist: '周杰伦', plays: 10 }],
    topTracks: [{ trackKey: 'netease:old1', title: '晴天', artist: '周杰伦' }],
  };
  const history = [mk('qqmusic', 'h9', '夜曲', '周杰伦')];
  const searchFn = async () => ({
    tracks: [
      mk('netease', 'old1', '晴天', '周杰伦'), // topTracks 已听（同键）
      mk('bodian', 'b1', '晴天', '周杰伦'), // 同歌换源（标题歌手归一命中）
      mk('netease', 'n2', '夜曲', '周杰伦'), // 历史已听换源
      mk('qqmusic', 'q3', '稻香', '周杰伦'),
      mk('netease', 'n3', '稻香', '周杰伦'), // 跨源同歌，应折叠为一条
      mk('itunes', 'i1', '花海', '周杰伦', { access: 'preview', duration: 30 }), // 试听过滤
      mk('netease', 'n4', '无关歌', '别人'), // 歌手不匹配过滤
      mk('netease', 'n5', '花海', '周杰伦'),
    ],
  });
  const res = await buildDailyRecommendations({ stats, favorites: [], history, searchFn });
  const titles = res.tracks.map((t) => t.title);
  check('已听过滤（同键+换源+历史）', !titles.includes('晴天') && !titles.includes('夜曲'), titles.join(','));
  check('同歌跨源折叠为一条', titles.filter((t) => t === '稻香').length === 1);
  check('折叠保留 altSources 信息', res.tracks.find((t) => t.title === '稻香')?.altSources?.length >= 1);
  check('试听与歌手不匹配被过滤', res.tracks.every((t) => t.access !== 'preview' && t.artist === '周杰伦'));
  check('每首带推荐理由', res.tracks.every((t) => t.recReason === '因为你常听 周杰伦'));
}

/* ---- 相似歌曲：过滤种子本身，标注本地相似 ---- */
{
  const seed = mk('netease', 's1', '晴天', '周杰伦');
  const searchFn = async () => ({
    tracks: [
      mk('netease', 's1', '晴天', '周杰伦'),
      mk('qqmusic', 'q1', '晴天', '周杰伦'), // 种子换源版也要过滤
      mk('netease', 's2', '稻香', '周杰伦'),
      mk('qqmusic', 'q2', '稻香', '周杰伦'),
    ],
  });
  const res = await buildSimilarTracks(seed, { searchFn });
  check('相似过滤种子本身（含换源）', res.tracks.every((t) => t.title !== '晴天'));
  check('相似跨源折叠', res.tracks.length === 1 && res.tracks[0].title === '稻香');
  check('相似标注本地同歌手', res.tracks[0].recReason.includes(SIMILAR_LABEL));
}

/* ---- 缓存清洗：无运行时/敏感字段 ---- */
{
  const dirty = mk('netease', 'x1', '稻香', '周杰伦', {
    audioUrl: 'https://cdn.example/a.mp3?token=secret',
    pluginItem: { bvid: 'BV1', cookie: 'secret' },
    _rank: { score: 99, parts: [] },
    altSources: ['QQ 音乐'],
    altTracks: [mk('qqmusic', 'q9', '稻香', '周杰伦', { audioUrl: 'https://cdn/b.mp3' })],
    triedSources: ['qqmusic'],
    recReason: '因为你常听 周杰伦',
  });
  const clean = cleanRecTrack(dirty);
  const json = JSON.stringify(clean);
  check('缓存清洗去 _rank/altSources/altTracks',
    !('_rank' in clean) && !('altSources' in clean) && !('altTracks' in clean));
  check('缓存清洗去 audioUrl/pluginItem/triedSources',
    !('audioUrl' in clean) && !('pluginItem' in clean) && !('triedSources' in clean)
    && !json.includes('secret') && !json.includes('token'));
  check('缓存保留白名单字段与理由', clean.title === '稻香' && clean.recReason.includes('周杰伦'));

  const today = localDateKey();
  const cache = serializeRecCache(today, [dirty], 123);
  check('序列化缓存无敏感字段', !JSON.stringify(cache).includes('secret'));
  check('当日缓存可读', parseRecCache(cache, today)?.tracks.length === 1);
  check('跨日缓存失效', parseRecCache(cache, '1999-01-01') === null);
  check('损坏缓存返回 null', parseRecCache({ date: today, tracks: 'x' }, today) === null);
  check('缓存键独立', REC_CACHE_KEY === 'dailyRecommendV1');
}

/* ---- 手动刷新限频 ---- */
check('首次手动刷新放行', canManualRefresh(0, 1000) === true);
check('60 秒内手动刷新限频', canManualRefresh(1000, 1000 + 59_000) === false);
check('60 秒后手动刷新放行', canManualRefresh(1000, 1000 + 60_000) === true);

/* ---- 标签区分：个性化 vs 通用热门（Claude P1-2） ---- */
{
  check('每日推荐标签标明听歌习惯', DAILY_REC_LABEL.includes('每日推荐') && DAILY_REC_LABEL.includes('听歌习惯'));
  check('热门推荐标签与每日推荐不同', HOT_REC_LABEL === '热门推荐' && HOT_REC_LABEL !== DAILY_REC_LABEL);
  const views = readFileSync(new URL(
    '../app/src/main/assets/www/src/ui/views.js', import.meta.url), 'utf8');
  check('发现页使用两类不同标签常量',
    views.includes('DAILY_REC_LABEL') && views.includes('HOT_REC_LABEL'));
  check('发现页不再把通用推荐叫为你推荐', !views.includes("sectionHead('为你推荐')"));
  const backup = readFileSync(new URL(
    '../app/src/main/assets/www/src/core/backup.js', import.meta.url), 'utf8');
  check('本地推荐开关进备份白名单', backup.includes("'localRecommendEnabled'"));
  const rec = readFileSync(new URL(
    '../app/src/main/assets/www/src/core/recommendation.js', import.meta.url), 'utf8');
  check('推荐模块不含平台日推/相似逆向接口',
    !/personalized|weapi|musicu|\/simi|recommend\/songs|daily.*api/i.test(rec));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
