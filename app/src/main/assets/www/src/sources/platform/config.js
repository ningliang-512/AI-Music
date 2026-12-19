import { createPlatformSource } from './sdk.js';

/**
 * 三家平台的适配配置。
 *
 * 说明：endpoints 中的路径是占位约定，请替换为你申请到的官方开放平台文档中的真实路径；
 * pick 中的字段路径请对照接口实际返回调整（支持 a.b.0.c 与数组下标）。
 */

/* 网易云音乐 —— 安卓原生壳内走 Kotlin 音源层（/api/netease/* 拦截，手机直连
 * music.163.com，未登录可搜索/播免费曲，登录凭证在 Keystore 加密存储）；
 * Web 版保留开放平台占位配置。 */
const isNativeShellEarly = typeof window !== 'undefined' && window.SonicNative?.isNative?.();

export const neteasePlatform = isNativeShellEarly
  ? createPlatformSource({
    id: 'netease',
    name: '网易云音乐',
    docUrl: 'https://music.163.com/',
    auth: { mode: 'header' },
    requiresAuth: false,
    allowEmptyToken: true,
    creds: () => ({ apiBase: 'https://appassets.androidplatform.net/api/netease', token: '' }),
    queryParam: 'key',
    idParam: 'id',
    endpoints: { search: '/search', stream: '/song/url', lyric: '/lyric', featured: null },
    streamHeaders: { Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
    pick: {
      list: 'data.songs', id: 'id', title: 'title', artist: 'artist',
      album: 'album', duration: 'duration', durationUnit: 's',
      artwork: 'artwork', stream: 'data.url', lyric: 'data.lrc',
    },
  })
  : createPlatformSource({
    id: 'netease',
    name: '网易云音乐',
    docUrl: 'https://open.music.163.com/',
    auth: { mode: 'header' },
    queryParam: 'keyword',
    idParam: 'id',
    endpoints: {
      search: '/v1/search',
      stream: '/v1/song/url',
      featured: '/v1/personalized/newsong',
    },
    pick: {
      list: 'result.songs', id: 'id', title: 'name', artist: 'ar.0.name',
      album: 'al.name', duration: 'dt', durationUnit: 'ms',
      artwork: 'al.picUrl', stream: 'data.0.url',
    },
  });

if (isNativeShellEarly) {
  Object.defineProperty(neteasePlatform, 'hint', {
    get: () => '网易云：未登录可搜/播免费曲，登录后按账号权益音质',
  });
}

/* QQ 音乐 —— 安卓原生壳内走 Kotlin 音源层（/api/qqmusic/* 拦截，手机直连上游，
 * 登录凭证在 Keystore 加密存储，不经 JS）；Web 版保留开放平台占位配置。 */
const isNativeShell = typeof window !== 'undefined' && window.SonicNative?.isNative?.();

export const qqPlatform = isNativeShell
  ? createPlatformSource({
    id: 'qqmusic',
    name: 'QQ 音乐',
    docUrl: 'https://y.qq.com/',
    auth: { mode: 'header' },
    requiresAuth: true,
    allowEmptyToken: true,
    creds: () => ({ apiBase: 'https://appassets.androidplatform.net/api/qqmusic', token: '' }),
    readyCheck: () => {
      try { return Boolean(JSON.parse(window.SonicNative.qqStatus()).loggedIn); }
      catch { return false; }
    },
    queryParam: 'key',
    idParam: 'songmid',
    endpoints: {
      search: '/search',
      stream: '/song/url',
      lyric: '/lyric',
      featured: null,
    },
    streamHeaders: { Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
    pick: {
      list: 'data.songs',
      id: 'id',
      title: 'title',
      artist: 'artist',
      album: 'album',
      duration: 'duration',
      durationUnit: 's',
      artwork: 'artwork',
      stream: 'data.url',
      lyric: 'data.lrc',
      mediaMid: 'mediaMid',
    },
  })
  : createPlatformSource({
    id: 'qqmusic',
    name: 'QQ 音乐',
    docUrl: 'https://y.qq.com/',
    auth: { mode: 'query', param: 'access_token' },
    queryParam: 'w',
    idParam: 'songmid',
    endpoints: {
      search: '/v1/search',
      stream: '/v1/song/url',
      featured: '/v1/toplist',
    },
    pick: {
      list: 'data.list',
      id: 'songmid',
      title: 'songname',
      artist: 'singer.0.name',
      album: 'albumname',
      duration: 'interval',
      durationUnit: 's',
      artwork: 'albummid',
      artworkTemplate: 'https://y.qq.com/music/photo_new/T002R300x300M000{albummid}.jpg',
      stream: 'data.url',
    },
  });

if (isNativeShell) {
  Object.defineProperty(qqPlatform, 'hint', {
    get: () => 'QQ 音乐：需在设置页登录后参与搜索',
  });
}

/* 酷狗音乐 —— 开放平台：https://open.kugou.com/ */
export const kugouPlatform = createPlatformSource({
  id: 'kugou',
  name: '酷狗音乐',
  docUrl: 'https://open.kugou.com/',
  auth: { mode: 'header' },
  queryParam: 'keyword',
  idParam: 'hash',
  endpoints: {
    search: '/v1/search',
    stream: '/v1/song/url',
    featured: '/v1/rank',
  },
  pick: {
    list: 'data.info',
    id: 'hash',
    title: 'songname',
    artist: 'singername',
    album: 'album_name',
    duration: 'duration',
    durationUnit: 's',
    stream: 'data.url',
  },
});

/* 波点音乐 —— 仅安卓原生壳（Kotlin 音源层 /api/bodian/* 拦截，手机直连
 * bd-api.kuwo.cn）。未登录可搜索/播免费曲/取歌词；0.24 扫码登录后
 * 按账号权益播付费曲，无权益上游硬拦截不冒充。 */
export const bodianPlatform = isNativeShellEarly
  ? createPlatformSource({
    id: 'bodian',
    name: '波点音乐',
    docUrl: 'https://bodian.kuwo.cn/',
    auth: { mode: 'header' },
    requiresAuth: false,
    allowEmptyToken: true,
    creds: () => ({ apiBase: 'https://appassets.androidplatform.net/api/bodian', token: '' }),
    queryParam: 'key',
    idParam: 'id',
    endpoints: { search: '/search', stream: '/song/url', lyric: '/lyric', featured: null },
    pick: {
      list: 'data.songs', id: 'id', title: 'title', artist: 'artist',
      album: 'album', duration: 'duration', durationUnit: 's',
      artwork: 'artwork', stream: 'data.url', lyric: 'data.lrc',
    },
  })
  : null;

if (bodianPlatform) {
  Object.defineProperty(bodianPlatform, 'hint', {
    get: () => '波点：未登录可搜/播免费曲，扫码登录后按账号权益播放',
  });
}

/* 酷狗在安卓壳内没有真实接入（只有开放平台占位配置），不展示假入口；
 * Web 版保留配置入口供自有凭证用户填写。 */
/* 酷我音乐 —— 安卓原生壳内走 Kotlin 音源层（/api/kuwo/* 拦截，手机直连
 * search.kuwo.cn / antiserver.kuwo.cn）。公开接口，免登录可搜/播；作为
 * QQ/网易云变灰曲的兜底源（同名同歌手可播版本）与聚合搜索补充。 */
export const kuwoPlatform = isNativeShellEarly
  ? createPlatformSource({
    id: 'kuwo',
    name: '酷我音乐',
    docUrl: 'https://kuwo.cn/',
    requiresAuth: false,
    allowEmptyToken: true,
    creds: () => ({ apiBase: 'https://appassets.androidplatform.net/api/kuwo', token: '' }),
    queryParam: 'key',
    idParam: 'id',
    endpoints: { search: '/search', stream: '/song/url', lyric: null, featured: null },
    pick: {
      list: 'data.songs', id: 'id', title: 'title', artist: 'artist',
      album: 'album', duration: 'duration', durationUnit: 's',
      artwork: 'artwork', stream: 'data.url',
    },
  })
  : null;

if (kuwoPlatform) {
  Object.defineProperty(kuwoPlatform, 'hint', {
    get: () => '酷我：公开接口，免登录可搜/播，可作其它源变灰曲的兜底',
  });
}

export const platformSources = isNativeShellEarly
  ? [neteasePlatform, qqPlatform, bodianPlatform, kuwoPlatform]
  : [neteasePlatform, qqPlatform, kugouPlatform];
