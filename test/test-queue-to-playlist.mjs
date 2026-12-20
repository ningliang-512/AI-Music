// 0.27 队列存歌单/批量/重命名查重（library 依赖 state/storage，Node 下 localStorage 缺失走 fallback）
import { readFileSync } from 'node:fs';
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };
// storage.backend 用 window，Node 无 window 时 read 抛 ReferenceError？先垫全局
globalThis.window = { localStorage: null };
const lib = await import('../app/src/main/assets/www/src/core/library.js');
const { state } = await import('../app/src/main/assets/www/src/core/state.js');
const queue = [
  { source: 'netease', sourceId: '1', title: 'B歌', artist: '乙', audioUrl: 'https://cdn/x.mp3?token=t' },
  { source: 'local', sourceId: 'media/2', title: 'A歌', artist: '甲', audioUrl: 'content://media/2' },
  { source: 'netease', sourceId: '1', title: 'B歌', artist: '乙' },
];
const before = JSON.stringify(queue);
const { playlist, added, skipped } = lib.saveQueueAsPlaylist('队列', queue);
check('队列存歌单去重 2 首', added === 2 && skipped === 1);
check('歌单内无临时地址', playlist.tracks.every((t) => t.audioUrl === null)
  && !/content:\/\/|https:\/\//.test(JSON.stringify(playlist.tracks)));
check('队列快照未被改动', JSON.stringify(queue) === before);
const again = lib.saveQueueAsPlaylist('队列', queue);
check('重名自动后缀', again.playlist.name === '队列 (2)');
let dup = false;
try { lib.renamePlaylist(again.playlist.id, '队列'); } catch (e) { dup = e.code === 'DUPLICATE_NAME'; }
check('重命名查重拒绝', dup);
lib.sortPlaylist(playlist.id, 'title');
check('按歌名排序', playlist.tracks[0].title === 'A歌');
const target = lib.createPlaylist('目标');
const mv = lib.moveTracksBetweenPlaylists(playlist.id, target.id, [playlist.tracks[0].id]);
check('批量移动', mv.moved === 1 && target.tracks.length === 1 && playlist.tracks.length === 1);
check('批量删除', lib.removeTracksFromPlaylist(target.id, [target.tracks[0].id]) === 1 && !target.tracks.length);
const gestures = readFileSync(new URL('../app/src/main/assets/www/src/ui/gestures.js', import.meta.url), 'utf8');
check('队列抽屉有存为歌单入口', gestures.includes('存为歌单'));
console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
