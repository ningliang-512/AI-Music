/**
 * 0.30 推荐反馈 + 播放诊断单测。
 * 覆盖审查验收：缓存立即过滤、版本不误伤、衰减/上限、错误码映射覆盖、
 * 诊断脱敏与上限。错误码覆盖扫描源码字面量，新增码未映射即失败。
 */
import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fb = await import(join(root, 'app/src/main/assets/www/src/core/recommendation-feedback.js'));
const dg = await import(join(root, 'app/src/main/assets/www/src/core/playback-diagnostics.js'));
const rec = await import(join(root, 'app/src/main/assets/www/src/core/recommendation.js'));

let pass = 0;
const t = (name, fn) => { fn(); pass += 1; console.log('ok', name); };
const track = (title, artist = '歌手甲', source = 'netease', id = '1') =>
  ({ title, artist, source, sourceId: id, id: `${source}:${id}` });

// 反馈键版本区分：录音室版 vs Live 不误伤
t('dislike studio does not filter live', () => {
  const ev = fb.addFeedbackEvent([], { type: 'dislike-track', track: track('晴天', '周杰伦') });
  const sum = fb.summarizeFeedback(ev);
  assert.ok(sum.dislikeKeys.has(fb.feedbackTrackKey(track('晴天', '周杰伦', 'qqmusic', '9'))));
  assert.ok(!sum.dislikeKeys.has(fb.feedbackTrackKey(track('晴天 (Live)', '周杰伦'))));
});

// 缓存立即过滤（P0-1）
t('cache filter immediate', () => {
  const tracks = [track('歌曲甲'), track('歌曲乙', '歌手乙', 'netease', '2')];
  const ev = fb.addFeedbackEvent([], { type: 'dislike-track', track: tracks[0] });
  assert.deepEqual(rec.filterRecTracksByFeedback(tracks, ev).map((x) => x.title), ['歌曲乙']);
  const ev2 = fb.addFeedbackEvent([], { type: 'less-artist', artist: '歌手乙' });
  assert.deepEqual(rec.filterRecTracksByFeedback(
    tracks.map((x) => ({ ...x, recArtist: x.artist })), ev2).map((x) => x.title), ['歌曲甲']);
});

// 衰减过期
t('feedback expires', () => {
  const now = Date.now();
  const ev = fb.addFeedbackEvent([], { type: 'dislike-track', track: track('歌曲甲'), now: now - 91 * 864e5 });
  assert.equal(fb.pruneFeedback(ev, now).length, 0);
  const ev2 = fb.addFeedbackEvent([], { type: 'more-like', artist: '歌手甲', now: now - 31 * 864e5 });
  assert.equal(fb.pruneFeedback(ev2, now).length, 0);
});

// 上限 500
t('feedback cap', () => {
  let ev = [];
  for (let i = 0; i < 520; i += 1) {
    ev = fb.addFeedbackEvent(ev, { type: 'dislike-track', track: track(`歌${i}`), now: Date.now() + i });
  }
  assert.equal(ev.length, 500);
});

// 少推荐/多来点互斥 + 画像剔除/置顶
t('less vs more artist', () => {
  let ev = fb.addFeedbackEvent([], { type: 'more-like', artist: '歌手乙' });
  ev = fb.addFeedbackEvent(ev, { type: 'less-artist', artist: '歌手乙' });
  const sum = fb.summarizeFeedback(ev);
  assert.ok(sum.lessArtists.size === 1 && sum.moreArtists.size === 0);
  const profile = rec.buildProfile({
    stats: { supported: true, topArtists: [{ artist: '歌手乙', plays: 9 }, { artist: '歌手甲', plays: 3 }], topTracks: [] },
    feedback: ev,
  });
  assert.deepEqual(profile.artists.map((a) => a.artist), ['歌手甲']);
});

// 诊断脱敏 + 上限
t('diagnostic sanitize and cap', () => {
  let list = [];
  for (let i = 0; i < 105; i += 1) {
    list = dg.appendDiagnostic(list, {
      code: 'MEDIA_NETWORK', source: 'netease', title: '歌曲甲',
      message: 'fail https://cdn.example.com/x.mp3?token=abc123',
    });
  }
  assert.equal(list.length, 100);
  assert.ok(!JSON.stringify(list).includes('abc123'));
  assert.ok(!JSON.stringify(list).includes('cdn.example.com'));
});

// 试听与权益文案区分
t('preview guidance distinct', () => {
  assert.match(dg.guidanceFor('PLATFORM_PREVIEW_ONLY').reason, /试听/);
  assert.match(dg.guidanceFor('PLATFORM_AUTH_REQUIRED').action, /登录/);
  assert.equal(dg.guidanceFor('NOPE_UNKNOWN').known, false);
});

// 错误码覆盖：扫描源码 AppError/code 字面量
t('error code coverage', () => {
  const srcDir = join(root, 'app/src/main/assets/www/src');
  const codes = new Set();
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js')) {
        const text = readFileSync(p, 'utf8');
        for (const m of text.matchAll(/AppError\('([A-Z][A-Z0-9_]+)'/g)) codes.add(m[1]);
        for (const m of text.matchAll(/\['(MEDIA_[A-Z]+)',/g)) codes.add(m[1]);
      }
    }
  };
  walk(srcDir);
  const missing = [...codes].filter((c) => !dg.ERROR_GUIDANCE[c]);
  assert.deepEqual(missing, [], `未映射错误码: ${missing.join(',')}`);
  console.log('  codes covered:', codes.size);
});

console.log(`test-feedback-diagnostics ${pass}/${pass} pass`);
