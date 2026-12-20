// 0.27 音源健康：脱敏、换源单独计数、汇总与疑似异常
import { recordHealthEvent, summarizeHealth, sanitizeHealthError } from '../app/src/main/assets/www/src/core/source-health.js';
import { readFileSync } from 'node:fs';
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };
check('脱敏 URL 与 token', !/https?:|secret123/.test(sanitizeHealthError('fail https://a.com/x?token=secret123 token=secret123')));
let t = {};
t = recordHealthEvent(t, { source: 'netease', stage: 'search', ok: true, ms: 100, now: 1000 });
t = recordHealthEvent(t, { source: 'netease', stage: 'search', origin: 'fallback', ok: true, ms: 50, now: 2000 });
check('换源搜索单独计数不虚增用户搜索', t.netease.search.ok === 1 && t.netease.searchFallback.ok === 1);
for (let i = 0; i < 3; i++) t = recordHealthEvent(t, { source: 'qqmusic', stage: 'resolve', ok: false, ms: 10, error: '超时 https://x/?sign=abc', now: 3000 + i });
const sum = summarizeHealth(t.qqmusic);
check('汇总成功率/疑似异常/脱敏错误', sum.rate === 0 && sum.down && !/https|sign=abc/.test(sum.lastError));
check('无数据汇总 null', summarizeHealth(null) === null);
const backup = readFileSync(new URL('../app/src/main/assets/www/src/core/backup.js', import.meta.url), 'utf8');
check('健康数据不进备份白名单', !backup.includes('sourceHealth'));
console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
