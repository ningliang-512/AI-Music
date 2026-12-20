// Sonic 0.22 单测：备份白名单/敏感自检/校验/合并 + 原生静态核对
import { readFileSync } from 'node:fs';
import {
  buildBackup, assertNoSensitive, parseBackup, backupSummary,
  mergeBackupData, sanitizeTrack, sanitizeUrl,
} from '../app/src/main/assets/www/src/core/backup.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};

const dirtyTrack = {
  id: 'qqmusic:abc', source: 'qqmusic', sourceId: 'abc', title: '晴天',
  artist: '周杰伦', album: '叶惠美', duration: 269,
  artwork: 'http://img.example.com/c.jpg?token=secret123&w=300',
  audioUrl: 'content://media/external/audio/media/42',
  fileName: 'Music/晴天.flac',
  pluginItem: { token: 'plugin-secret', url: 'file:///sdcard/x' },
  mediaMid: 'mid1', triedSources: ['netease'],
  altTracks: [{ source: 'netease', sourceId: '1', title: '晴天', artist: '周杰伦' }],
};
const data = {
  settings: {
    theme: 'dark', volume: 0.5, qualityTier: 'high', lyricOffsetMs: 300,
    lyricOffsets: { 'hello|adele|10': 200 },
    jamendoClientId: 'jam-secret',
    platform: { netease: { apiBase: 'https://api.example.com', token: 'plat-secret' } },
    customSources: [{
      id: 'nas', name: 'NAS', baseUrl: 'https://nas.example.com/api?token=x',
      token: 'custom-secret', authMode: 'header',
      headers: { Authorization: 'Bearer custom-secret' },
      search: { path: '/search', queryParam: 'q', pick: { list: 'data', id: 'id', title: 'name', audioUrl: 'url' } },
      stream: { path: '/stream', idParam: 'id', url: 'url' },
    }],
    evilField: 'token=should-not-export',
  },
  playlists: [{ id: 'pl1', name: '喜欢', tracks: [dirtyTrack] }],
  favorites: [dirtyTrack],
  history: [{ ...dirtyTrack, playedAt: 123 }],
  queue: { list: [dirtyTrack], index: 0, position: 42 },
  eq: {
    enabled: true, preset: '我的', basePreset: '流行',
    bands: [{ centerMilliHz: 60000, levelMb: 500 }],
    customPresets: { 我的: [{ centerMilliHz: 60000, levelMb: 500 }] },
  },
  plugins: [{
    id: 'mf-x-12345678', platform: 'X源', version: '1', author: 'a',
    hash: 'a'.repeat(64), protocol: 'musicfree', preset: false,
    enabled: true, allowPrivateNetwork: true, domains: ['evil.example.com'],
    srcUrl: 'https://evil.example.com/?token=x', sourceUrl: 'https://x/?token=y',
    userVariableValues: { password: 'pw' }, code: 'module.exports={platform:"X源"}',
  }],
};

const backup = buildBackup(data, { includeScripts: false, appVersion: '0.22.0' });
const text = JSON.stringify(backup);
check('导出无 token/apiBase/client_id/content/file',
  !/token|apiBase|client_id|content:\/\/|file:\/\//i.test(text));
check('导出无凭证值', !text.includes('secret') && !text.includes('jam-'));
check('assertNoSensitive 通过', assertNoSensitive(backup) === true);
check('platform/jamendo 不导出',
  backup.settings.platform === undefined && backup.settings.jamendoClientId === undefined);
check('customSources 凭证剥离保留描述',
  backup.settings.customSources[0].baseUrl === 'https://nas.example.com/api'
  && backup.settings.customSources[0].stream.path === '/stream'
  && !('headers' in backup.settings.customSources[0]));
check('歌词偏移映射纳入', backup.settings.lyricOffsets['hello|adele|10'] === 200);
check('曲目白名单', (() => {
  const t = backup.favorites[0];
  return t.audioUrl === null && !('pluginItem' in t) && !('triedSources' in t)
    && !('fileName' in t) && !('altTracks' in t) && t.mediaMid === 'mid1'
    && t.artwork === 'https://img.example.com/c.jpg?w=300';
})());
check('EQ 自定义预设纳入', backup.eq.customPresets['我的'][0].levelMb === 500);
check('插件清单无信任状态/无脚本(未选)',
  backup.plugins[0].enabled === undefined
  && backup.plugins[0].allowPrivateNetwork === undefined
  && backup.plugins[0].domains === undefined
  && backup.plugins[0].code === undefined);
const withScripts = buildBackup(data, { includeScripts: true });
check('含脚本导出带 code', typeof withScripts.plugins[0].code === 'string');
check('摘要计数', backupSummary(withScripts).pluginScripts === 1
  && backupSummary(backup).favorites === 1);

/* 导入校验 */
const parsed = parseBackup(JSON.stringify(withScripts));
check('parseBackup 往返', parsed.schemaVersion === 1 && parsed.favorites.length === 1);
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
check('非 Sonic 文件拒绝', throws(() => parseBackup('{"app":"other","schemaVersion":1}')));
check('高版本拒绝', throws(() => parseBackup('{"app":"sonic","schemaVersion":99}')));
check('坏 JSON 拒绝', throws(() => parseBackup('not json')));
check('超限拒绝', throws(() => parseBackup(' '.repeat(10 * 1024 * 1024 + 1))));
const evil = parseBackup(JSON.stringify({
  app: 'sonic', schemaVersion: 1,
  settings: { theme: 'dark', platform: { qq: { token: 'evil' } }, jamendoClientId: 'evil' },
  favorites: [{ source: 'x', sourceId: '1', title: 't', artist: 'a', audioUrl: 'file:///etc/passwd', pluginItem: { a: 1 } }],
  plugins: [{ id: 'mf-evil', platform: 'E', hash: 'b'.repeat(64), enabled: true, allowPrivateNetwork: true, domains: ['evil.com'] }],
}));
check('恶意备份导入剥离凭证/信任',
  evil.settings.platform === undefined && evil.favorites[0].audioUrl === null
  && evil.plugins[0].enabled === undefined && evil.plugins[0].domains === undefined);

/* 合并/覆盖 */
const cur = {
  settings: { theme: 'light' },
  playlists: [{ id: 'pl1', name: '喜欢', tracks: [sanitizeTrack(dirtyTrack)] }],
  favorites: [sanitizeTrack(dirtyTrack)],
  history: [],
  queue: { list: [sanitizeTrack(dirtyTrack)], index: 0, position: 0 },
};
const inc = {
  settings: { theme: 'dark' },
  playlists: [
    { id: 'pl1', name: '喜欢', tracks: [{ source: 'netease', sourceId: '9', title: '新', artist: 'a' }] },
    { id: 'pl2', name: '新单', tracks: [] },
  ],
  favorites: [sanitizeTrack(dirtyTrack), { source: 'netease', sourceId: '9', title: '新', artist: 'a' }],
  history: [{ source: 'netease', sourceId: '9', title: '新', artist: 'a', playedAt: 999 }],
  queue: { list: [], index: 0, position: 0 },
};
const merged = mergeBackupData(cur, inc, 'merge');
check('合并去重', merged.favorites.length === 2 && merged.playlists.length === 2
  && merged.playlists[0].tracks.length === 2 && merged.settings.theme === 'dark'
  && merged.queue.list.length === 1 && merged.history.length === 1);
const over = mergeBackupData(cur, inc, 'overwrite');
check('覆盖整体替换', over.favorites.length === 2 && over.playlists.length === 2
  && over.queue.list.length === 0);
check('sanitizeUrl 剥凭证参数', sanitizeUrl('https://a.com/x?sign=1&w=2') === 'https://a.com/x?w=2'
  && sanitizeUrl('content://media/1') === null);
/* 真机回归：current.queue 落盘形态 {queue,index,position} 不得崩 */
const mergedStored = mergeBackupData(
  { ...cur, queue: { queue: [sanitizeTrack(dirtyTrack)], index: 0, position: 5, savedAt: 1 } },
  inc, 'merge');
check('合并接受落盘队列形态', mergedStored.queue.list.length === 1
  && mergedStored.queue.position === 5);
const mergedNoQueue = mergeBackupData({ ...cur, queue: undefined }, inc, 'merge');
check('合并无队列不崩', mergedNoQueue.queue.list.length === 0);

/* 原生静态核对 */
const main = readFileSync(new URL('../app/src/main/java/com/ning/sonic/MainActivity.kt', import.meta.url), 'utf8');
const store = readFileSync(new URL('../app/src/main/java/com/ning/sonic/PluginStore.kt', import.meta.url), 'utf8');
const eq = readFileSync(new URL('../app/src/main/java/com/ning/sonic/EqualizerController.kt', import.meta.url), 'utf8');
check('CREATE/OPEN_DOCUMENT', main.includes('ACTION_CREATE_DOCUMENT') && main.includes('ACTION_OPEN_DOCUMENT'));
check('导入大小上限原生', main.includes('BACKUP_MAX_BYTES'));
check('插件导入强制禁用+私网关+重扫',
  store.includes('.put("enabled", false)') && store.includes('.put("allowPrivateNetwork", false)')
  && store.includes('val scan = scan(codeText)'));
check('插件导入哈希比对+回滚', store.includes('哈希与备份清单不一致') && store.includes('rolled back'));
check('EQ 恢复校验后写', eq.includes('fun restoreJson') && eq.includes('store.restoreJson'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
