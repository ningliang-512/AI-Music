// 0.21 逐字歌词解析 oracle（样本取自 2026-12-19 T0 探针公开返回，脱敏截取）
import assert from 'node:assert';
import { parseYrc, parseKuwoWord, parseWordLyric, wordLyricMatchesDuration }
  from '../app/src/main/assets/www/src/core/wordlyric.js';

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

// YRC 真实样本行（Hello）
const yrc = [
  '{"t":0,"c":[{"tx":"作词: "},{"tx":"Adele"}]}',
  "[6190,4440](6190,2190,0)Hello(8380,540,0), (8920,360,0)it's (9280,1350,0)me",
  '[12460,3800](12460,280,0)感(12740,380,0)受(13120,340,0)停',
].join('\n');
const y = parseYrc(yrc);
ok(y.wordLines === 2, 'yrc wordLines');
ok(y.lines[0].text === '作词: Adele' && !y.lines[0].words, 'yrc credit json line-level');
ok(y.lines[1].time === 6.19 && y.lines[1].words[0].start === 6.19, 'yrc abs ms');
ok(Math.abs(y.lines[1].words[0].dur - 2.19) < 1e-9, 'yrc dur');
ok(y.lines[2].words.map((w) => w.text).join('') === '感受停', 'yrc cn chars');

// 校验失败降级行级：字越过行末
const bad = parseYrc('[1000,1000](1000,500,0)甲(1500,900,0)乙');
ok(bad.wordLines === 0 && bad.lines[0].text === '甲乙', 'yrc overflow degrade');
// 字起点倒退降级
const bad2 = parseYrc('[1000,3000](2000,500,0)甲(1500,500,0)乙');
ok(bad2.wordLines === 0, 'yrc non-monotonic degrade');
// 单字行不算逐字
ok(parseYrc('[1000,1000](1000,1000,0)甲').wordLines === 0, 'yrc single word line-level');

// 波点 lrcx 真实样本行（晴天 00:29.264）
const kuwo = [
  '[ti:晴天]',
  '[00:29.264]<2730,-2730>故<5864,376>事<9392,3120>的<16294,3386>小<19834,14598>黄<23736,16680>花',
  '[00:32.710]<3164,-3164>从<6276,956>出<10415,2897>生',
  '[00:36.247]<3192,-3192>童<6623,673>年',
].join('\n');
const k = parseKuwoWord(kuwo);
ok(k.wordLines === 3, 'kuwo wordLines');
const w0 = k.lines[0].words[0];
ok(Math.abs(w0.start - 29.264) < 1e-9, 'kuwo first word at line start');
ok(Math.abs(w0.dur - 0.34125) < 1e-9, 'kuwo dur (a-b)/16000');
const starts = k.lines[0].words.map((w) => w.start);
ok(starts.every((s, i) => i === 0 || s > starts[i - 1]), 'kuwo monotonic');
ok(starts[starts.length - 1] < 32.71, 'kuwo within line');
// 制作行等距校验（探针反推依据）：起点增量恒定
const credit = parseKuwoWord('[00:22.510]<1967,-1967>录<4215,281>音<6463,2529>助\n[00:24.760]<1211,-1211>录<2595,173>音');
const cs = credit.lines[0].words.map((w) => w.start);
ok(Math.abs((cs[1] - cs[0]) - (cs[2] - cs[1])) < 1e-9, 'kuwo credit equidistant');

// 格式探测
ok(parseWordLyric(yrc).wordLines === 2, 'detect yrc');
ok(parseWordLyric(kuwo).wordLines === 3, 'detect kuwo');
ok(parseWordLyric('[00:01.00]普通行级').wordLines === 0, 'plain lrc no word');
ok(parseWordLyric('').wordLines === 0, 'empty');

// 版本不匹配：逐字末端远超曲目时长
ok(wordLyricMatchesDuration(y.lines, 295) === true, 'duration ok');
ok(wordLyricMatchesDuration([{ time: 300, words: [{ start: 300, dur: 5, text: 'x' }] }], 200) === false, 'duration mismatch');
ok(wordLyricMatchesDuration(y.lines, 0) === true, 'duration unknown pass');

console.log(`test-lyrics-word ${n}/${n} pass`);
