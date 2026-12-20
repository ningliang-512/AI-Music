import assert from 'node:assert';
import { countBySource, projectToSource, filterSearchResults } from '../app/src/main/assets/www/src/core/search-filters.js';

const qq = { id: 'qqmusic:1', source: 'qqmusic', title: '稻香', artist: '周杰伦', access: 'vip' };
const wy = { id: 'netease:2', source: 'netease', title: '稻香', artist: '周杰伦', access: null };
const bd = { id: 'bodian:3', source: 'bodian', title: '稻香', artist: '周杰伦', access: 'paid' };
const folded = { ...qq, altTracks: [wy, bd], altSources: ['netease', 'bodian'], _rank: { score: 99 } };
const itunes = { id: 'itunes:4', source: 'itunes', title: '稻香', artist: '周杰伦', access: 'preview' };
const plugin = { id: 'plugin:x:5', source: 'plugin:x', title: '稻香', artist: '周杰伦' }; // access 未知
const tracks = [folded, itunes, plugin];

// 计数：折叠曲按完整来源计
const counts = countBySource(tracks);
assert.equal(counts.get('qqmusic'), 1);
assert.equal(counts.get('netease'), 1, 'altTracks 来源须计数');
assert.equal(counts.get('bodian'), 1);
assert.equal(counts.get('itunes'), 1);

// 来源投影：选网易云时稻香不消失，网易云版提升为代表
const wyOnly = filterSearchResults(tracks, 'netease', {});
assert.equal(wyOnly.length, 1);
assert.equal(wyOnly[0].source, 'netease');
assert.equal(wyOnly[0].id, 'netease:2');
assert.deepEqual(wyOnly[0].altTracks.map((t) => t.source), ['qqmusic', 'bodian'], '其余版本保留供换源');
assert.equal(folded.altTracks[0], wy, '不改原对象');

// 主来源命中不复制
assert.equal(projectToSource(folded, 'qqmusic'), folded);
assert.equal(projectToSource(folded, 'kugou'), null);

// 排除已标记试听：iTunes 被过滤，主流源与插件未知保留
const noPreview = filterSearchResults(tracks, 'all', { excludePreview: true });
assert.deepEqual(noPreview.map((t) => t.source), ['qqmusic', 'plugin:x']);

// 组合：选 iTunes + 排除试听 => 空（空状态由 UI 区分文案）
assert.equal(filterSearchResults(tracks, 'itunes', { excludePreview: true }).length, 0);
// 渐进重算：新结果到达后同一筛选立即生效
const later = [...tracks, { id: 'netease:9', source: 'netease', title: '晴天', artist: '周杰伦' }];
assert.equal(filterSearchResults(later, 'netease', {}).length, 2);

console.log('SEARCH FILTERS TEST PASS');
