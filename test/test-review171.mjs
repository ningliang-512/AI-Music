// Sonic 0.17.1 单测：外部审查报告（审 0.17.0）落地回归。
// JS 行为：escapeHtml、outchain 无 iframe、缓存 LRU 上限（源码核对）；
// Kotlin 静态核对：无桥外链 Activity、pending 硬限/原子/定时清理、
// 导入有界池去重、运行时总量上限+空闲淘汰、HTTP finally 全覆盖、
// MediaController future 成员化、诊断缓存清空。
// 注意：静态核对 != 原生执行链验证，真机回归另行记录（证据分级）。
import fs from 'node:fs';

let pass = 0, fail = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`);
  cond ? pass++ : fail++;
};
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

const { escapeHtml } = await import('../app/src/main/assets/www/src/core/utils.js');
check('escapeHtml svg payload', escapeHtml('<svg/onload=alert(1)>')
  === '&lt;svg/onload=alert(1)&gt;');
check('escapeHtml quotes', escapeHtml(`a"b'c&d`) === 'a&quot;b&#39;c&amp;d');

const outchain = read('../app/src/main/assets/www/src/ui/outchain.js');
check('outchain no iframe in bridged webview', !outchain.includes('<iframe'));
check('outchain uses native bridge opener', outchain.includes('openOutchain'));

const playerbar = read('../app/src/main/assets/www/src/ui/playerbar.js');
check('playerbar source/quality escaped',
  playerbar.includes('escapeHtml(sourceName(t.source))')
  && playerbar.includes('escapeHtml(player.quality)'));
check('lyric cache LRU cap', playerbar.includes('LYRIC_CACHE_MAX = 60')
  && playerbar.includes('lyricCacheSet'));
const main = read('../app/src/main/assets/www/src/main.js');
check('track cache LRU cap', main.includes('TRACK_CACHE_MAX = 600')
  && main.includes('trackCacheSet'));
const plugin = read('../app/src/main/assets/www/src/sources/plugin.js');
check('plugin quality markup stripped', plugin.includes("replace(/[<>" + '"' + "'&]/g, '')"));

const manifest = read('../app/src/main/AndroidManifest.xml');
check('outchain activity registered non-exported',
  manifest.includes('.OutchainActivity') && manifest.includes('android:exported="false"'));
const outKt = read('../app/src/main/java/com/ning/sonic/OutchainActivity.kt');
check('outchain webview has no JS bridge', !outKt.includes('.addJavascriptInterface('));
check('outchain url whitelist', outKt.includes('isAllowedOutchainUrl')
  && outKt.includes('music.163.com') && outKt.includes('/outchain/player'));

const store = read('../app/src/main/java/com/ning/sonic/PluginStore.kt');
check('pending hard byte cap before cache',
  store.includes('bytes > MAX_PLUGIN_BYTES') && store.includes('不进 pending'));
check('pending rejected scan not cached', store.includes('扫描未通过不进待确认缓存'));
check('pending atomic insert', store.includes('synchronized(pendingLock)')
  && store.includes('prunePendingLocked(forInsert = true)'));
check('pending scheduled cleaner', store.includes('scheduleAtFixedRate')
  && store.includes('sonic-pending-cleaner'));

const ma = read('../app/src/main/java/com/ning/sonic/MainActivity.kt');
check('import bounded pool + dedupe', ma.includes('sonic-plugin-import')
  && ma.includes('importFutures.containsKey(url)')
  && !ma.includes('Thread {\n                val result'));
check('import cancel on destroy', ma.includes('importPool.shutdownNow()')
  && ma.includes('activityDestroyed'));
check('controller future member + cancel', ma.includes('controllerFuture?.cancel(true)')
  && ma.includes('built.release()'));
check('diagnostics format cleared', (ma.match(/cachedFormatJson = ""/g) || []).length >= 4
  && ma.includes('onMediaItemTransition'));

const rt = read('../app/src/main/java/com/ning/sonic/PluginRuntime.kt');
check('runtime cap + idle eviction', rt.includes('MAX_RUNTIMES = 4')
  && rt.includes('evictIdleRuntimesLocked') && rt.includes('fun isIdle()'));
check('http finally covers config', rt.includes('activeCalls.add(call)')
  && rt.indexOf('activeCalls.add(call)') < rt.indexOf('call.execute()')
  && rt.includes('activeCalls.remove(call)'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
