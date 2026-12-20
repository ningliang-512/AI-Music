// 0.34 取链完整性校验：正常不误杀、试听/截断判定、豁免、码率只警告
import { validateAudioIntegrity } from '../app/src/main/assets/www/src/core/audio-validation.js';
import { recordHealthEvent, summarizeHealth } from '../app/src/main/assets/www/src/core/source-health.js';
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };
const v = (o) => validateAudioIntegrity(o);
check('正常曲不误杀', v({ expectedDuration: 240, actualDuration: 238, source: 'qqmusic' }).status === 'VALID');
check('误差 8s 正常', v({ expectedDuration: 240, actualDuration: 232, source: 'netease' }).status === 'VALID');
check('30s 试听片段确认并换源', (() => { const r = v({ expectedDuration: 240, actualDuration: 30, source: 'bodian' }); return r.status === 'PREVIEW_CONFIRMED' && r.shouldFallback; })());
check('已标记 preview 且明显短确认', v({ expectedDuration: 200, actualDuration: 90, access: 'preview', source: 'qqmusic' }).shouldFallback);
check('可疑但未确认不换源', (() => { const r = v({ expectedDuration: 240, actualDuration: 150, source: 'netease' }); return r.status === 'SUSPECT_PREVIEW' && !r.shouldFallback; })());
check('ended 且明显短判截断换源', (() => { const r = v({ expectedDuration: 240, actualDuration: 150, source: 'netease', ended: true }); return r.status === 'TRUNCATED' && r.shouldFallback; })());
check('未知时长豁免', v({ expectedDuration: 0, actualDuration: 30, source: 'qqmusic' }).status === 'UNKNOWN');
check('本地/插件源豁免', v({ expectedDuration: 240, actualDuration: 30, source: 'local' }).status === 'EXEMPT'
  && v({ expectedDuration: 240, actualDuration: 30, source: 'plugin:x' }).status === 'EXEMPT');
check('码率不一致只警告不换源', (() => { const r = v({ expectedDuration: 240, actualDuration: 240, source: 'qqmusic', qualityLabel: '320k', bitrateKbps: 128 }); return r.status === 'QUALITY_MISMATCH' && !r.shouldFallback; })());
check('无损标注不设码率下限', v({ expectedDuration: 240, actualDuration: 240, source: 'qqmusic', qualityLabel: '无损', bitrateKbps: 700 }).status === 'VALID');
let t = {};
t = recordHealthEvent(t, { source: 'bodian', stage: 'integrity', ok: false, error: 'AUDIO_PREVIEW_DETECTED' });
t = recordHealthEvent(t, { source: 'bodian', stage: 'play', ok: true });
const sum = summarizeHealth(t.bodian);
check('完整性计数与播放成功率分开', sum.rate === 100 && sum.integrityFail === 1);
console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
