// 0.34.1 令牌迁移：明文 token 迁出 settings、备份令牌不恢复
import assert from 'node:assert';
import { tokenSet, tokenGet, tokenHas, tokenClear, migrateLegacyTokens } from '../app/src/main/assets/www/src/core/token-store.js';
import { parseBackup, backupSummary, buildBackup, assertNoSensitive } from '../app/src/main/assets/www/src/core/backup.js';

let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

// 内存路径（无原生桥）保存/读取/删除
ok(tokenSet('kugou', 'secret-1') === true, 'set');
ok(tokenGet('kugou') === 'secret-1' && tokenHas('kugou'), 'get/has');
ok(tokenClear('kugou') === true && !tokenHas('kugou') && tokenGet('kugou') === '', 'clear');

// 旧存量迁移：platform + customSources 明文剥离，只留状态位
const settings = {
  platform: { kugou: { apiBase: 'https://x.example', token: 'old-token' }, custom_src1: { apiBase: 'https://y.example', token: 'ct' } },
  customSources: [{ id: 'src1', name: 'S', baseUrl: 'https://y.example', token: 'ct' }],
};
ok(migrateLegacyTokens(settings) === true, 'migrate changed');
ok(!('token' in settings.platform.kugou) && settings.platform.kugou.tokenConfigured === true, 'platform stripped');
ok(!('token' in settings.customSources[0]) && settings.customSources[0].tokenConfigured === true, 'custom stripped');
ok(tokenGet('kugou') === 'old-token' && tokenGet('custom_src1') === 'ct', 'migrated values readable');
ok(!JSON.stringify(settings).includes('old-token'), 'settings 无明文');
ok(migrateLegacyTokens(settings) === false, '幂等');

// 备份含令牌：解析后忽略并标记，导出自检仍过
const raw = JSON.stringify({
  app: 'sonic', schemaVersion: 1, appVersion: '0.34.0',
  settings: { platform: { kugou: { apiBase: 'https://x.example', token: 'evil' } },
    customSources: [{ id: 's', name: 'S', baseUrl: 'https://y.example', token: 'evil2', search: { path: '/s', list: 'd', id: 'id' } }] },
  playlists: [], favorites: [], history: [], queue: { list: [] }, eq: {}, plugins: [],
});
const parsed = parseBackup(raw);
ok(parsed.ignoredCredentials === true, 'ignoredCredentials 标记');
ok(backupSummary(parsed).ignoredCredentials === true, 'summary 透传');
ok(!JSON.stringify(parsed.settings).includes('evil'), '备份令牌不恢复');
const clean = buildBackup({ settings, playlists: [], favorites: [], history: [], queue: { list: [] }, eq: {}, plugins: [] });
ok(assertNoSensitive(clean) === true, '导出自检');
console.log(`test-token-store: ${n} 项通过`);
