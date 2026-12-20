// 0.37 健康动态调度：衰减/冷却恢复/分开计权/冷启动/完整性惩罚/硬失败排除
import {
  recordHealthEvent, healthScore, isCoolingDown, sortByHealth, summarizeHealth,
} from '../app/src/main/assets/www/src/core/source-health.js';
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };
const T0 = 1_700_000_000_000;
const ev = (t, source, stage, ok, now, error = '') => recordHealthEvent(t, { source, stage, ok, now, error });

// 冷启动：无数据 score null，排序保持固定优先级
check('冷启动 score=null', healthScore(null, T0) === null && healthScore({}, T0) === null);
let items = [{ source: 'bodian', priority: 1 }, { source: 'qqmusic', priority: 0 }];
check('冷启动固定优先级', sortByHealth(items, {}, T0)[0].source === 'qqmusic');

// 单次失败不骤降、不冷却
let t = {};
t = ev(t, 'qqmusic', 'resolve', false, T0, 'timeout');
check('单次失败评分平滑', healthScore(t.qqmusic, T0) > 0.25 && !isCoolingDown(t.qqmusic, T0));
// 连续 2 次硬失败 -> 冷却 2min；到期恢复
t = ev(t, 'qqmusic', 'resolve', false, T0 + 60_000, 'timeout');
check('连续2次进入冷却', isCoolingDown(t.qqmusic, T0 + 61_000));
check('冷却到期自动恢复', !isCoolingDown(t.qqmusic, T0 + 60_000 + 2 * 60_000 + 1));
// 冷却中成功恢复
t = ev(t, 'qqmusic', 'play', true, T0 + 70_000);
check('成功清冷却与连续失败', !isCoolingDown(t.qqmusic, T0 + 71_000) && t.qqmusic.sched.consecutiveFail === 0);
// 连续 3 次 -> 5min
let t3 = {};
for (let i = 0; i < 3; i++) t3 = ev(t3, 'netease', 'play', false, T0 + i * 1000, 'MEDIA_NETWORK');
check('连续3次冷却约5min', t3.netease.sched.cooldownUntil - (T0 + 2000) === 5 * 60_000);
// 权限/试听失败不算硬失败，不冷却
let t4 = {};
for (let i = 0; i < 3; i++) t4 = ev(t4, 'bodian', 'resolve', false, T0 + i * 1000, 'BODIAN_PREVIEW 试听片段');
check('试听/权限失败不冷却', !isCoolingDown(t4.bodian, T0 + 4000) && t4.bodian.sched.consecutiveFail === 0);
// 搜索失败不明显降播放分：播放全成功 + 搜索全失败，综合仍 >0.6
let t5 = {};
for (let i = 0; i < 5; i++) t5 = ev(t5, 'kuwo', 'play', true, T0 + i);
for (let i = 0; i < 5; i++) t5 = ev(t5, 'kuwo', 'search', false, T0 + i, 'timeout');
check('搜索失败不拖垮播放分', healthScore(t5.kuwo, T0 + 10) > 0.6);
// 衰减：旧失败 3 天后影响大减
let t6 = {};
for (let i = 0; i < 4; i++) t6 = ev(t6, 'kugou', 'resolve', false, T0 + i, 'timeout');
const sNow = healthScore(t6.kugou, T0 + 10);
const sLater = healthScore(t6.kugou, T0 + 3 * 24 * 3600 * 1000);
check('失败权重随时间衰减', sLater > sNow + 0.1);
// 完整性：确认试听惩罚，可疑不惩罚，且不进 play.fail
let t7 = {};
t7 = ev(t7, 'qqmusic', 'play', true, T0);
const before = healthScore(t7.qqmusic, T0);
t7 = ev(t7, 'qqmusic', 'integrity', false, T0 + 1, 'AUDIO_DURATION_MISMATCH expected=240s actual=100s');
check('可疑完整性不惩罚', Math.abs(healthScore(t7.qqmusic, T0 + 2) - before) < 0.01);
t7 = ev(t7, 'qqmusic', 'integrity', false, T0 + 3, 'AUDIO_PREVIEW_DETECTED expected=240s actual=30s');
check('确认试听独立惩罚', healthScore(t7.qqmusic, T0 + 4) < before - 0.03);
check('完整性不重复计 play.fail', (t7.qqmusic.play.fail || 0) === 0 && summarizeHealth(t7.qqmusic).integrityFail === 2);
// 冷却源排序降权：同优先级冷却源排后
let t8 = {};
for (let i = 0; i < 2; i++) t8 = ev(t8, 'qqmusic', 'resolve', false, T0 + i * 1000, 'timeout');
const sorted = sortByHealth(
  [{ source: 'qqmusic', priority: 0 }, { source: 'netease', priority: 0 }], t8, T0 + 5000);
check('冷却源排序降权', sorted[0].source === 'netease');
// 评分差小不换序（防抖阈值）
let t9 = {};
t9 = ev(t9, 'qqmusic', 'play', true, T0);
t9 = ev(t9, 'netease', 'play', true, T0);
t9 = ev(t9, 'netease', 'play', true, T0 + 1);
const sorted2 = sortByHealth(
  [{ source: 'qqmusic', priority: 0 }, { source: 'netease', priority: 0 }], t9, T0 + 2);
check('小分差不换序', sorted2[0].source === 'qqmusic');
console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
