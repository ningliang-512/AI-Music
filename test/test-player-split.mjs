// 0.47 播放页上下分屏静态契约测试
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
const root = new URL('../', import.meta.url);
const rd = (p) => readFileSync(new URL(p, root), 'utf8');
const html = rd('app/src/main/assets/www/index.html');
const bar = rd('app/src/main/assets/www/src/ui/playerbar.js');
const css = rd('app/src/main/assets/www/src/styles.css');
const main = rd('app/src/main/assets/www/src/main.js');
const ges = rd('app/src/main/assets/www/src/ui/gestures.js');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
// 结构：分屏、无分页、EQ/倍速/全屏入口都在
ok(html.includes('sheet-cover-zone') && html.includes('sheet-lyric-zone'), 'split zones');
ok(!html.includes('sheetPager') && !html.includes('sheetDots'), 'pager removed');
ok(html.includes('id="sheetEq"') && html.includes('id="sheetSpeed"'), 'eq/speed kept');
ok(html.includes('id="lyricFullBtn"') && html.includes('id="lyricSettingsBtn"'), 'lyric tools');
ok(html.indexOf('sheet-controls') < html.indexOf('sheet-lyric-zone'), 'controls above lyrics');
// 歌词：锚点/暂停跟随/三档/填充
ok(bar.includes('clientHeight * 0.42'), '42% anchor');
ok(bar.includes('lyricFollowPauseUntil = Date.now() + 3000'), 'manual scroll pause');
ok(bar.includes("classList.toggle('sung'"), 'sung tier');
ok(bar.includes('lyric-fill'), 'line fill');
ok(bar.includes('animateLyricScroll'), 'eased scroll');
// 手势与返回键
ok(bar.includes('.sheet-cover-zone'), 'pull-down selector migrated');
ok(!bar.includes('.page-cover'), 'old selector gone');
ok(bar.includes('isLyricFull') && bar.includes('exitLyricFull'), 'full state exports');
ok(main.indexOf('isLyricFull()') < main.indexOf('isSheetOpen()'), 'back exits full first');
ok(!ges.includes('bindSheetPager'), 'pager gesture removed');
// 样式：scale 只剩一处、固定高度清掉、全屏态
ok((css.match(/\.lyric-line\.on \{[^}]*scale\(/g) || []).length === 1, 'single scale rule');
ok(!css.includes('height: 124px') && !css.includes('height: 116px'), 'fixed lyric heights gone');
ok(css.includes('.sheet.lyric-full .sheet-cover-zone'), 'full hides cover');
ok(css.includes('padding: 16% 4px 42%'), 'lyric padding anchor pair');
console.log(`test-player-split: ${n} assertions passed`);
