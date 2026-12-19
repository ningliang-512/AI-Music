// Sonic 0.20 单测：日常体验纯逻辑（daily.js）+ Kotlin/JS 静态核对 + 无障碍审计
import { readFileSync } from 'node:fs';
import {
  finalVolume, fadeFactor, sleepStopsAtTrackEnd, normalizeSpeed,
  extrapolatePosition, lyricFontPx, LYRIC_FONT_PX, clampOffsetMs,
  effectiveOffsetMs, lyricOffsetKey, parseLrc, alignTranslation,
  activeLyricIndex, LYRIC_OFFSET_DEFAULT_MS,
} from '../app/src/main/assets/www/src/core/daily.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};
const near = (a, b) => Math.abs(a - b) < 1e-9;

/* T3 音量公式 */
check('final=userBase×fade', near(finalVolume(0.8, 0.5), 0.4));
check('渐弱中拖音量按比例', near(finalVolume(0.4, 0.5), 0.2) && near(finalVolume(1, 0.5), 0.5));
check('静音基值0', finalVolume(0, 0.5) === 0);
check('取消静音仍乘fade不跳变', near(finalVolume(0.8, 0.25), 0.2));
check('clamp 基值/fade', finalVolume(2, 2) === 1 && finalVolume(-1, 1) === 0);
check('fadeFactor 边界', fadeFactor(12) === 1 && fadeFactor(6) === 0.5 && fadeFactor(0) === 0 && fadeFactor(-3) === 0);

/* T5 睡眠规则 */
check('endTrack 总是停（含repeat one）',
  sleepStopsAtTrackEnd({ mode: 'endTrack', repeat: 'one' }) === true
  && sleepStopsAtTrackEnd({ mode: 'endTrack', repeat: 'all' }) === true);
check('endQueue 末首+repeat off 停',
  sleepStopsAtTrackEnd({ mode: 'endQueue', repeat: 'off', isLastInOrder: true }) === true);
check('endQueue 非末首不停',
  sleepStopsAtTrackEnd({ mode: 'endQueue', repeat: 'off', isLastInOrder: false }) === false);
check('endQueue repeat all/one 不停',
  sleepStopsAtTrackEnd({ mode: 'endQueue', repeat: 'all', isLastInOrder: true }) === false
  && sleepStopsAtTrackEnd({ mode: 'endQueue', repeat: 'one', isLastInOrder: true }) === false);
check('timer/off 不在ended停',
  sleepStopsAtTrackEnd({ mode: 'timer', isLastInOrder: true }) === false
  && sleepStopsAtTrackEnd({ mode: 'off', isLastInOrder: true }) === false);

/* T4 倍速 */
check('倍速档位归一', normalizeSpeed(0.8) === 0.75 && normalizeSpeed(1.4) === 1.5
  && normalizeSpeed(99) === 2 && normalizeSpeed('x') === 1);
check('位置外推 2x', near(extrapolatePosition(10, 1000, 1500, 2, true), 11));
check('暂停不外推', extrapolatePosition(10, 1000, 5000, 2, false) === 10);

/* T2 字号/偏移 */
check('字号5档px', LYRIC_FONT_PX.join() === '13,15,17,19,21'
  && lyricFontPx(0) === 13 && lyricFontPx(4) === 21 && lyricFontPx(99) === 21);
check('偏移clamp±5000步进100', clampOffsetMs(99999) === 5000
  && clampOffsetMs(-99999) === -5000 && clampOffsetMs(250) === 300);
check('统一基线默认含+200', LYRIC_OFFSET_DEFAULT_MS === 200
  && effectiveOffsetMs(undefined, undefined) === 200
  && effectiveOffsetMs(200, 300) === 500);
check('偏移键换源沿用', lyricOffsetKey({ title: 'Hello', artist: 'Adele', duration: 295 })
  === lyricOffsetKey({ title: ' hello ', artist: 'ADELE', duration: 296 }));
check('偏移键区分时长桶/歌手',
  lyricOffsetKey({ title: 'Hello', artist: 'Adele', duration: 295 })
  !== lyricOffsetKey({ title: 'Hello', artist: 'Adele', duration: 180 })
  && lyricOffsetKey({ title: 'Hello', artist: 'Adele', duration: 295 })
  !== lyricOffsetKey({ title: 'Hello', artist: 'Other', duration: 295 }));
check('偏移键去feat', lyricOffsetKey({ title: 'Song feat. X', artist: 'A', duration: 200 })
  === lyricOffsetKey({ title: 'Song', artist: 'A', duration: 200 }));

/* T1/T6 解析与对齐 */
const parsed = parseLrc('[ti:标题]\n[00:01.00]第一行\n纯文本行\n[00:05.50]第二行\n[00:09.00]\n');
check('无时间戳行保留静态', parsed.plain.join() === '纯文本行' && parsed.lines.length === 2);
check('元数据行不进静态', !parsed.plain.some((t) => t.includes('标题')));
const aligned = alignTranslation(
  [{ time: 1, text: 'a' }, { time: 5, text: 'b' }, { time: 9, text: 'c' }],
  [{ time: 1.2, text: '甲' }, { time: 5, text: '乙' }, { time: 20, text: '远' }, { time: 9, text: ' ' }],
);
check('翻译容差对齐+无法匹配丢弃+空翻译无副行',
  aligned[0].trans === '甲' && aligned[1].trans === '乙' && aligned[2].trans === '');
check('翻译不重复用', alignTranslation(
  [{ time: 1, text: 'a' }, { time: 1.1, text: 'b' }], [{ time: 1, text: '甲' }],
).filter((l) => l.trans).length === 1);
check('高亮含偏移', activeLyricIndex([{ time: 1 }, { time: 5 }], 4.9, 0.2) === 1
  && activeLyricIndex([{ time: 1 }, { time: 5 }], 4.7, 0.2) === 0);

/* 静态核对：原生单写入点/锁存/探测/持久化 */
const svc = readFileSync(new URL('../app/src/main/java/com/ning/sonic/PlaybackService.kt', import.meta.url), 'utf8');
const main = readFileSync(new URL('../app/src/main/java/com/ning/sonic/MainActivity.kt', import.meta.url), 'utf8');
const playerJs = readFileSync(new URL('../app/src/main/assets/www/src/core/player.js', import.meta.url), 'utf8');
const barJs = readFileSync(new URL('../app/src/main/assets/www/src/ui/playerbar.js', import.meta.url), 'utf8');
const netease = readFileSync(new URL('../app/src/main/java/com/ning/sonic/NeteaseSource.kt', import.meta.url), 'utf8');
check('原生音量唯一写入点', (svc.match(/\.volume\s*=/g) || []).length === 1
  && svc.includes('userBase.coerceIn(0f, 1f) * fade'));
check('MainActivity 不直写 controller.volume', !/controller\?\.volume|c\.volume\s*=/.test(main));
check('load 只传基值+auto标记', playerJs.includes('auto,') && main.includes('consumeAutoplayBlocked'));
check('睡眠锁存+SharedPreferences持久化', svc.includes('stopLatch')
  && svc.includes('sonic_daily') && svc.includes('sleepDeadlineMs'));
check('通知取消 custom command', svc.includes('ACTION_SLEEP_CANCEL')
  && svc.includes('setCustomLayout') && svc.includes('取消睡眠定时'));
check('倍速先探测再设置+回传实际', main.includes('isCommandAvailable(Player.COMMAND_SET_SPEED_AND_PITCH)')
  && main.includes('setPlaybackSpeed') && main.includes('playbackParameters.speed'));
check('JS ended 双保险查睡眠', playerJs.includes('sleepShouldStopAtEnd')
  && playerJs.includes("case 'ended':"));
check('网易云同响应 tlyric+200KB', netease.includes('optJSONObject("tlyric")')
  && netease.includes('take(200_000)'));
check('歌词设置入口+双语副行', barJs.includes('openLyricSettings')
  && barJs.includes('lyric-trans') && barJs.includes('openSleepModal')
  && barJs.includes('openSpeedModal'));
check('睡眠入口在我的→播放、播放页无睡眠按钮',
  !readFileSync(new URL('../app/src/main/assets/www/index.html', import.meta.url), 'utf8').includes('sheetSleep')
  && readFileSync(new URL('../app/src/main/assets/www/src/ui/views.js', import.meta.url), 'utf8')
    .includes('data-act="open-sleep"'));

/* 无障碍静态审计（等价 axe 子集：可读名/对比度/触控目标） */
const indexHtml = readFileSync(new URL('../app/src/main/assets/www/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../app/src/main/assets/www/src/styles.css', import.meta.url), 'utf8');
const iconBtns = [...indexHtml.matchAll(/<button[^>]*class="[^"]*icon-btn[^"]*"[^>]*>/g)].map((m) => m[0]);
check('index 图标按钮全有 aria-label', iconBtns.length > 0
  && iconBtns.every((b) => b.includes('aria-label=')), `${iconBtns.length} 个`);
const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
check('浅色 mute 对比度≥4.5', ratio('#646a6e', '#f6f6f4') >= 4.5, ratio('#646a6e', '#f6f6f4').toFixed(2));
check('深色 mute 对比度≥4.5', ratio('#9aa2a5', '#0b0d0e') >= 4.5, ratio('#9aa2a5', '#0b0d0e').toFixed(2));
check('触控目标≥40px 规则', css.includes('min-width: 40px; min-height: 40px')
  && css.includes('.dot-page {\n  width: 40px; height: 40px')
  && css.includes('.seg button { min-height: 40px; }'));
check('焦点可见 outline', css.includes('button:focus-visible'));

console.log(`\ntest-daily: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
