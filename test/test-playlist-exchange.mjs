// 0.27 歌单白名单/导入导出：导出无临时地址与 pluginItem，待匹配分层
import { whitelistPlaylistTrack, buildPlaylistExport, parsePlaylistImport } from '../app/src/main/assets/www/src/core/playlist-exchange.js';
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };
const dirty = { id: 'plugin:x:1', source: 'plugin:x', sourceId: '1', title: 'A', artist: 'B',
  audioUrl: 'content://media/1', fileName: 'x.flac', pluginItem: { bvid: 'BV1' },
  altTracks: [{ source: 'netease', sourceId: '2' }], triedSources: ['qqmusic'] };
const w = whitelistPlaylistTrack(dirty);
check('内部白名单 audioUrl null', w.audioUrl === null);
check('内部保留 pluginItem', w.pluginItem?.bvid === 'BV1');
check('内部剥 altTracks/tried/fileName', !('altTracks' in w) && !('triedSources' in w) && !('fileName' in w));
const exp = buildPlaylistExport({ name: '测试', tracks: [dirty,
  { source: 'local', sourceId: 'media/9', title: 'L', artist: 'M', audioUrl: 'file:///sdcard/l.mp3' },
  { source: 'netease', sourceId: '3', title: 'N', artist: 'O' }] });
const text = JSON.stringify(exp);
check('导出无 content/file/pluginItem/http', !/content:\/\/|file:\/\/|pluginItem/.test(text));
check('插件/本地标 pending，网易云不标', exp.tracks[0].pending && exp.tracks[1].pending && !exp.tracks[2].pending);
const imp = parsePlaylistImport(text);
check('导入往返 3 首 pending 2', imp.tracks.length === 3 && imp.pendingCount === 2);
check('导入内部无 audioUrl', imp.tracks.every((t) => t.audioUrl === null));
const txt = parsePlaylistImport('﻿晴天 - 周杰伦\r\nHello - Adele\n只有歌名');
check('TXT BOM/CRLF 3 首全 pending', txt.tracks.length === 3 && txt.pendingCount === 3 && txt.tracks[0].artist === '周杰伦');
let threw = false; try { parsePlaylistImport('{"app":"other"}'); } catch { threw = true; }
check('非歌单 JSON 拒绝', threw);
console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
