// 0.46 命令式队列协议 JS 侧：条目载荷剥离、原生条目采纳、启动冲突判定
import {
  queueEntryPayload, tracksFromNativeEntries, nativeQueueAdoption,
  isNativeSupportedSource,
} from '../app/src/main/assets/www/src/core/queue-entry.js';
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };

const track = {
  id: 'qqmusic:abc', source: 'qqmusic', sourceId: 'abc', mediaMid: 'mm1',
  title: '歌', artist: '人', album: '专', duration: 210,
  artwork: 'https://img.example/x.jpg', access: 'vip',
  queueEntryId: 'qe_1', audioUrl: 'https://cdn.example/secret?token=1',
  headers: { Referer: 'https://y.qq.com/' }, altUrls: ['https://cdn2.example/x'],
  altTracks: [{ id: 'netease:1' }], pluginItem: { bvid: 'BV1' },
};
const payload = queueEntryPayload(track);
check('载荷含 entryId/source/sourceId/mediaMid',
  payload.entryId === 'qe_1' && payload.source === 'qqmusic'
  && payload.sourceId === 'abc' && payload.mediaMid === 'mm1');
check('载荷不含播放 URL/headers/altUrls/插件条目',
  payload.audioUrl === null && !('headers' in payload)
  && !('altUrls' in payload) && !('altTracks' in payload) && !('pluginItem' in payload)
  && !JSON.stringify(payload).includes('secret'));
check('sourceId 数字转字符串', queueEntryPayload({ source: 'kuwo', sourceId: 123 }).sourceId === '123');
check('blob 封面不下发', queueEntryPayload({ artwork: 'blob:x' }).artwork === '');
check('空 track 返回 null', queueEntryPayload(null) === null);

check('四内置源原生支持', ['qqmusic', 'netease', 'bodian', 'kuwo'].every(isNativeSupportedSource));
check('插件/LX/本地/自定义不支持',
  ['plugin:bilibili', 'lx:kw', 'local', 'custom', 'itunes', 'demo'].every((s) => !isNativeSupportedSource(s)));

const nativeEntries = [
  { entryId: 'qe_1', trackId: 'qqmusic:abc', source: 'qqmusic', sourceId: 'abc', title: '歌', artist: '人', duration: 210, access: 'vip' },
  { entryId: 'qe_2', source: 'plugin:x', sourceId: 'p1', title: '', artist: '' },
  { entryId: '', source: 'netease', sourceId: '9' },
];
const tracks = tracksFromNativeEntries(nativeEntries);
check('原生条目转 track 且过滤无 entryId', tracks.length === 2 && tracks[0].queueEntryId === 'qe_1');
check('trackId 缺失时由 source:sourceId 组装', tracks[1].id === 'plugin:x:p1');
check('采纳 track 无 http 播放地址', tracks.every((t) => t.audioUrl === null));
check('本地 content 地址进载荷供原生直接 load',
  queueEntryPayload({ source: 'local', sourceId: 'media/1', queueEntryId: 'qe_l', audioUrl: 'content://media/external/audio/media/1' }).audioUrl
    === 'content://media/external/audio/media/1');
check('本地 http 地址不进载荷',
  queueEntryPayload({ source: 'local', audioUrl: 'https://x.example/a.mp3' }).audioUrl === null);

const jsQueue = [{ queueEntryId: 'qe_1' }, { queueEntryId: 'qe_2' }];
const playing = { supported: true, hasItem: true, entries: nativeEntries.slice(0, 2), index: 1 };
check('原生播放中同序只对齐下标',
  nativeQueueAdoption(jsQueue, playing).adopt && nativeQueueAdoption(jsQueue, playing).sameOrder);
check('原生播放中异序整表采纳',
  nativeQueueAdoption([{ queueEntryId: 'qe_9' }], playing).adopt
  && !nativeQueueAdoption([{ queueEntryId: 'qe_9' }], playing).sameOrder);
check('原生无载入曲目不采纳（JS 恢复队列 replace）',
  !nativeQueueAdoption(jsQueue, { ...playing, hasItem: false }).adopt);
check('原生队列为空不采纳',
  !nativeQueueAdoption(jsQueue, { supported: true, hasItem: true, entries: [] }).adopt);
check('桥不支持不采纳', !nativeQueueAdoption(jsQueue, { supported: false }).adopt);
check('无状态不采纳', !nativeQueueAdoption(jsQueue, null).adopt);

console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
