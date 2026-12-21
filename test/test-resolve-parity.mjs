// 0.45 原生取链 parity（JS 侧）：与 Kotlin NativeResolverTest 读同一 fixture，
// 断言 params/cap/url/altUrls/quality/headers/errorCode 双端一致。
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { streamQueryParams, processStreamResponse, throwIfApiError } from '../app/src/main/assets/www/src/sources/platform/sdk.js';
import { effectiveCap, maxDowngradeRetries } from '../app/src/main/assets/www/src/core/quality.js';
import { validateAudioIntegrity } from '../app/src/main/assets/www/src/core/audio-validation.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/resolve-parity.json', import.meta.url), 'utf8'));
const NAMES = { qqmusic: 'QQ 音乐', netease: '网易云音乐', bodian: '波点音乐', kuwo: '酷我音乐' };
const ID_PARAM = { qqmusic: 'songmid', netease: 'id', bodian: 'id', kuwo: 'id' };
// 与 config.js streamHeaders 同源断言（防 config 改了而 fixture/原生没跟）
const configText = readFileSync(new URL('../app/src/main/assets/www/src/sources/platform/config.js', import.meta.url), 'utf8');
const HEADERS = {
  qqmusic: { Referer: 'https://y.qq.com/', 'User-Agent': fixture.ua },
  netease: { Referer: 'https://music.163.com/', 'User-Agent': fixture.ua },
  bodian: undefined,
  kuwo: undefined,
};
for (const src of ['qqmusic', 'netease']) {
  assert.ok(configText.includes(HEADERS[src].Referer), `config.js 缺 ${src} Referer`);
  assert.ok(configText.includes(fixture.ua), 'config.js UA 与 fixture 不一致');
}

let n = 0;
for (const c of fixture.cases) {
  const cap = effectiveCap(c.source, c.tier, c.retryCap);
  assert.equal(cap, c.expected.cap, `${c.name}: cap`);
  const params = streamQueryParams(c.track, ID_PARAM[c.source], cap);
  const paramsStr = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
  assert.deepEqual(paramsStr, c.expected.params, `${c.name}: params`);
  const track = { ...c.track };
  const config = { id: c.source, name: NAMES[c.source], streamHeaders: HEADERS[c.source] };
  try {
    throwIfApiError(c.response);
    const url = processStreamResponse(config, c.response, track);
    assert.equal(c.expected.ok, true, `${c.name}: 应成功`);
    assert.equal(url, c.expected.url, `${c.name}: url`);
    assert.deepEqual(track.altUrls || [], c.expected.altUrls, `${c.name}: altUrls`);
    assert.equal(track.qualityLabel, c.expected.qualityLabel, `${c.name}: quality`);
  } catch (err) {
    assert.equal(c.expected.ok, false, `${c.name}: 应失败却成功/抛错 ${err.code}`);
    assert.equal(err.code, c.expected.errorCode, `${c.name}: errorCode`);
    if (c.expected.qualityLabel) assert.equal(track.qualityLabel, c.expected.qualityLabel, `${c.name}: quality(抛错前挂载)`);
  }
  const gotHeaders = track.headers || {};
  for (const [k, v] of Object.entries(c.expected.headers)) {
    assert.equal(gotHeaders[k], v, `${c.name}: header ${k}`);
  }
  if (!Object.keys(c.expected.headers).length) assert.deepEqual(gotHeaders, {}, `${c.name}: 不应有 headers`);
  else assert.equal(gotHeaders['User-Agent'], fixture.ua, `${c.name}: UA`);
  n++;
}

// 降档上限与原生 maxDowngradeRetries 同表（quality.js 为准）
assert.equal(maxDowngradeRetries('qqmusic', 'lossless'), 3);
assert.equal(maxDowngradeRetries('netease', 'standard'), 0);
assert.equal(maxDowngradeRetries('kuwo', 'lossless'), 1);

for (const c of fixture.integrityCases) {
  const r = validateAudioIntegrity({
    expectedDuration: c.expected, actualDuration: c.actual, access: c.access || null,
    source: c.source, qualityLabel: c.qualityLabel || '', bitrateKbps: c.bitrateKbps || 0,
    ended: Boolean(c.ended),
  });
  assert.equal(r.status, c.status, `integrity ${c.name}`);
  assert.equal(r.shouldFallback, c.shouldFallback, `integrity ${c.name} fallback`);
  n++;
}
console.log(`resolve-parity JS: ${n} 组通过`);
