// 0.27 歌单白名单/导入导出：导出无临时地址与 pluginItem，待匹配分层
import { whitelistPlaylistTrack, buildPlaylistExport, buildPlaylistTextExport, parsePlaylistImport } from '../app/src/main/assets/www/src/core/playlist-exchange.js';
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

// ---- 0.44 TXT 导出/往返/歌名含分隔符 ----
const txtExp = buildPlaylistTextExport({ name: 'x', tracks: [
  { title: '晴天', artist: '周杰伦' },
  { title: 'Love - Story', artist: 'Taylor Swift' },
  { title: '只有歌名', artist: '' },
] });
check('TXT 导出每行歌名 - 歌手', txtExp.text === '晴天 - 周杰伦\nLove - Story - Taylor Swift\n只有歌名\n'
  && txtExp.exportedCount === 3 && txtExp.truncatedCount === 0 && txtExp.totalCount === 3);
const txtImp = parsePlaylistImport(txtExp.text);
check('TXT 往返 3 首全 pending', txtImp.tracks.length === 3 && txtImp.pendingCount === 3);
check('歌名含「 - 」保留在歌名侧', txtImp.tracks[1].title === 'Love - Story' && txtImp.tracks[1].artist === 'Taylor Swift');
check('无分隔符只有歌名', txtImp.tracks[2].title === '只有歌名');
const dash = parsePlaylistImport('A - B - C\nX – Y — Z');
check('多分隔符取最后一个', dash.tracks[0].title === 'A - B' && dash.tracks[0].artist === 'C'
  && dash.tracks[1].title === 'X – Y' && dash.tracks[1].artist === 'Z');

// ---- 0.44 JSON 导入校验：未知源/伪造 free/非法 sourceId 转 pending ----
const mkImport = (tracks) => parsePlaylistImport(JSON.stringify({
  app: 'sonic-playlist', schemaVersion: 1, name: '校验', tracks,
}));
const bad = mkImport([
  { source: 'evil-source', sourceId: '1', title: '未知源', artist: 'A' },
  { source: 'netease', sourceId: '123', title: '伪造免费', artist: 'A', access: 'free' },
  { source: 'netease', sourceId: 'abc;drop', title: '非法id', artist: 'A' },
  { source: 'qqmusic', sourceId: 'has space', title: '非法qq', artist: 'A' },
  { source: 'kugou', sourceId: 'not-a-hash!', title: '非法酷狗', artist: 'A' },
  { source: 'netease', sourceId: '456', title: '正常', artist: 'A', access: 'vip' },
]);
check('未知源/伪造free/非法id 全转 pending', bad.tracks.slice(0, 5).every((t) => t.pending && t.source === 'pending'));
check('invalidCount 计 5', bad.invalidCount === 5 && bad.pendingCount === 5);
check('转 pending 后 access 清空不冒充免费', bad.tracks.slice(0, 5).every((t) => !t.access));
check('合法 vip 曲保持可播与标注', !bad.tracks[5].pending && bad.tracks[5].access === 'vip');

// 合法源不误杀：各源真实形态 id
const good = mkImport([
  { source: 'netease', sourceId: '347230', title: 'n', artist: 'A' },
  { source: 'qqmusic', sourceId: '0039MnYb0qxYhV', title: 'q', artist: 'A' },
  { source: 'bodian', sourceId: '12345678', title: 'b', artist: 'A' },
  { source: 'kuwo', sourceId: '228908', title: 'k', artist: 'A' },
  { source: 'kugou', sourceId: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', title: 'kg', artist: 'A' },
  { source: 'audius', sourceId: 'aB3dE5g', title: 'au', artist: 'A' },
  { source: 'archive', sourceId: 'gd1977-05-08.sbd.hicks.4982.sbeok.shnf', title: 'ar', artist: 'A' },
  { source: 'itunes', sourceId: '1440857781', title: 'it', artist: 'A', access: 'preview' },
  { source: 'jamendo', sourceId: '1885432', title: 'ja', artist: 'A' },
  { source: 'demo', sourceId: 'aurora-drift', title: 'de', artist: 'A' },
  { source: 'local', sourceId: 'media/9', title: 'lo', artist: 'A' },
  { source: 'plugin:mf-x', sourceId: 'BV1xx', title: 'pl', artist: 'A' },
  { source: 'lx:kw', sourceId: '123', title: 'lx', artist: 'A' },
  { source: 'custom-nas', sourceId: 'x1', title: 'cu', artist: 'A' },
]);
check('合法源不误杀（10 源可播）', good.tracks.slice(0, 10).every((t) => !t.pending) && good.invalidCount === 0);
check('pending 类源保持 pending 不计 invalid', good.tracks.slice(10).every((t) => t.pending) && good.pendingCount === 4);

// ---- 0.44 截断计数：导出/导入超 1000 ----
const many = Array.from({ length: 1005 }, (_, i) => ({
  source: 'netease', sourceId: String(1000 + i), title: `歌${i}`, artist: 'A',
}));
const expMany = buildPlaylistExport({ name: '大', tracks: many });
check('JSON 导出截断元信息', expMany.totalCount === 1005 && expMany.exportedCount === 1000
  && expMany.truncatedCount === 5 && expMany.tracks.length === 1000);
const txtMany = buildPlaylistTextExport({ tracks: many });
check('TXT 导出截断计数', txtMany.exportedCount === 1000 && txtMany.truncatedCount === 5
  && txtMany.text.trim().split('\n').length === 1000);
const impMany = mkImport(many);
check('JSON 导入截断计数', impMany.tracks.length === 1000 && impMany.truncatedCount === 5 && impMany.totalCount === 1005);
const impTxtMany = parsePlaylistImport(Array.from({ length: 1003 }, (_, i) => `歌${i} - A`).join('\n'));
check('TXT 导入截断计数', impTxtMany.tracks.length === 1000 && impTxtMany.truncatedCount === 3);
check('导出元信息导入端忽略', parsePlaylistImport(JSON.stringify(expMany)).tracks.length === 1000);

console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
