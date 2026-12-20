import assert from 'node:assert';
import { normalizeThemeMode, resolveTheme, shouldShowHint, markHintSeen, nextBatchCount, batchMessage } from '../app/src/main/assets/www/src/core/ux-prefs.js';

// theme system 判定
assert.equal(normalizeThemeMode('system'), 'system');
assert.equal(normalizeThemeMode('dark'), 'dark');
assert.equal(normalizeThemeMode('bogus'), 'light');
assert.equal(resolveTheme('system', true), 'dark');
assert.equal(resolveTheme('system', false), 'light');
assert.equal(resolveTheme('dark', false), 'dark');
assert.equal(resolveTheme('light', true), 'light');

// 一次性提示标记
assert.equal(shouldShowHint({}, 'longpress'), true);
assert.equal(shouldShowHint({ hintsSeen: { longpress: true } }, 'longpress'), false);
const seen = markHintSeen({}, 'longpress');
assert.equal(seen.longpress, true);
assert.equal(shouldShowHint({ hintsSeen: seen }, 'longpress'), false);

// 批量计数
let b = nextBatchCount(null, 'fav', 1000);
assert.equal(b.count, 1);
b = nextBatchCount(b, 'fav', 2000);
assert.equal(b.count, 2);
b = nextBatchCount(b, 'fav', 9000);
assert.equal(b.count, 1, '超窗重置');
b = nextBatchCount(b, 'unfav', 9500);
assert.equal(b.count, 1, '不同 key 重置');
assert.equal(batchMessage('已收藏', 1), '已收藏');
assert.equal(batchMessage('已收藏', 3), '已收藏 ×3');
console.log('test-ux-prefs ok');
