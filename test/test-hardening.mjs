// Sonic 0.15 单测：Claude 审查报告落地项回归。
// 覆盖：播放地址不落盘+旧存量剥离、队列持久化恢复、切歌取链取消、
// 插件返回值 schema 校验、插件并发上限（Kotlin 信号量逻辑镜像+源码静态核对）。
import fs from 'node:fs';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};

/* ---------- 桩：localStorage 预置旧存量（带 http 播放地址） ---------- */
const store = new Map();
const put = (key, data) => store.set(`sonic.v1.${key}`,
  JSON.stringify({ v: 1, data, t: Date.now() }));
put('favorites', [{
  id: 'netease:n1', source: 'netease', sourceId: 'n1', title: '麻雀', artist: '李荣浩',
  audioUrl: 'https://cdn.example.com/n1.mp3?token=secret-token',
  altTracks: [{ id: 'qqmusic:q1', source: 'qqmusic', sourceId: 'q1', title: '麻雀', artist: '李荣浩', audioUrl: 'https://cdn.example.com/q1.mp3?sig=abc' }],
}]);
put('queue', {
  queue: [
    { id: 'netease:n0', source: 'netease', sourceId: 'n0', title: '年少有为', artist: '李荣浩', duration: 269, audioUrl: 'https://cdn.example.com/n0.mp3?token=x' },
    { id: 'netease:n1', source: 'netease', sourceId: 'n1', title: '麻雀', artist: '李荣浩', duration: 242, audioUrl: 'https://cdn.example.com/n1.mp3?token=y' },
  ],
  index: 1, position: 42, savedAt: Date.now(),
});
class FakeAudio {
  constructor() { this.listeners = {}; }
  addEventListener(t, f) { this.listeners[t] = f; }
  load() {} pause() {} async play() {} removeAttribute() {}
}
globalThis.Audio = FakeAudio;
globalThis.window = {
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
  },
};

const base = '../app/src/main/assets/www/src';
const { toPersistedTrack, stripStoredAudioUrl, persistedAudioUrl } =
  await import(`${base}/core/utils.js`);
const { state } = await import(`${base}/core/state.js`);
const plugin = await import(`${base}/sources/plugin.js`);
const { sourceList } = await import(`${base}/sources/index.js`);
const { player, playTracks } = await import(`${base}/core/player.js`);

/* ---------- 1) 播放地址不落盘 ---------- */
{
  const t = toPersistedTrack({
    id: 'qqmusic:q1', source: 'qqmusic', sourceId: 'q1', title: 'x', artist: 'y',
    audioUrl: 'https://cdn.example.com/q1.mp3?token=secret',
    altTracks: [{ id: 'netease:n1', source: 'netease', sourceId: 'n1', title: 'x', artist: 'y', audioUrl: 'http://cdn.example.com/n1.mp3' }],
  });
  check('https audioUrl stripped', t.audioUrl === null);
  check('altTracks audioUrl stripped', t.altTracks[0].audioUrl === null);
  check('content:// kept', persistedAudioUrl({ audioUrl: 'content://media/external/audio/media/1' })
    === 'content://media/external/audio/media/1');
  check('file:// kept', persistedAudioUrl({ audioUrl: 'file:///sdcard/a.mp3' }) === 'file:///sdcard/a.mp3');
  check('blob:/data: stripped', persistedAudioUrl({ audioUrl: 'blob:x' }) === null
    && persistedAudioUrl({ audioUrl: 'data:audio/wav;base64,AA' }) === null);
  const legacy = stripStoredAudioUrl({
    audioUrl: 'https://cdn.example.com/a.mp3?token=t',
    altTracks: [{ audioUrl: 'https://cdn.example.com/b.mp3' }],
  });
  check('legacy strip incl altTracks', legacy.audioUrl === null && legacy.altTracks[0].audioUrl === null);
  check('favorites legacy stripped on load', state.favorites[0].audioUrl === null
    && state.favorites[0].altTracks[0].audioUrl === null);
}

/* ---------- 2) 队列持久化恢复 ---------- */
{
  check('queue restored length/index', player.queue.length === 2 && player.index === 1);
  check('queue restored paused, no autoplay', player.status === 'paused' && player.track?.id === 'netease:n1');
  check('queue restored position', player.position === 42);
  check('queue restored audioUrl stripped', player.queue.every((t) => t.audioUrl === null));
  const saved = JSON.parse(store.get('sonic.v1.queue')).data;
  check('queue written back stripped', saved.queue.every((t) => t.audioUrl === null)
    && saved.index === 1);
}

/* ---------- 3) 插件返回值 schema 校验 ---------- */
{
  const plug = { id: 'demo', platform: 'Demo' };
  const items = plugin.sanitizePluginSearchItems(plug, [
    { id: 'a1', title: '正常曲', artist: '歌手', duration: 200, artwork: 'https://img.example.com/a.jpg' },
    { title: '无 id 应丢弃' },
    { id: 'a2', title: 12345 },
    'not-an-object',
    { id: 'x'.repeat(300), title: 'id 过长应丢弃' },
    { id: 'a3', name: '备用标题字段', singer: '歌手2', duration: -5, cover: 'javascript:alert(1)' },
    { id: 'a4', title: '超大条目应丢弃', blob: 'y'.repeat(70 * 1024) },
  ], 20);
  check('schema keeps valid only', items.length === 2, `got=${items.length}`);
  check('schema title/artist/duration/artwork', items[0].title === '正常曲'
    && items[0].duration === 200 && items[0].artwork === 'https://img.example.com/a.jpg');
  check('schema bad duration/artwork nulled', items[1].duration === null && items[1].artwork === null);
  check('stream url protocol', plugin.validStreamUrl('https://cdn.example.com/a.mp3')
    && !plugin.validStreamUrl('javascript:alert(1)')
    && !plugin.validStreamUrl('data:audio/mp3;base64,AA')
    && !plugin.validStreamUrl('file:///etc/passwd')
    && !plugin.validStreamUrl(`https://cdn.example.com/${'a'.repeat(5000)}`));
  const headers = plugin.sanitizeStreamHeaders({
    Referer: 'https://www.bilibili.com/', Authorization: 'Bearer x',
    Cookie: 'a=b', 'User-Agent': 'UA\r\nInjected: 1', 'X-Custom': 'drop',
  });
  check('headers whitelist', headers?.Referer === 'https://www.bilibili.com/'
    && !('Authorization' in headers) && !('Cookie' in headers)
    && !('User-Agent' in headers) && !('X-Custom' in headers));
  // 0.20：sanitizeLyric 返回 {lrc,tlyric}，翻译轨保留到 UI
  check('lyric validation', plugin.sanitizeLyric('[00:01.00]词')?.lrc === '[00:01.00]词'
    && plugin.sanitizeLyric({ rawLrc: 'lrc', tlyric: '[00:01.00]trans' })?.tlyric === '[00:01.00]trans'
    && plugin.sanitizeLyric(123) === null
    && plugin.sanitizeLyric('x'.repeat(300 * 1024)) === null);
}

/* ---------- 4) 切歌取消旧取链 ---------- */
{
  let qqAborted = false;
  sourceList.length = 0;
  sourceList.push(
    {
      id: 'qqmusic', name: 'QQ 音乐', requiresAuth: false, isReady: () => true,
      search: async () => [],
      resolveUrl: (track, { signal } = {}) => new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          qqAborted = true;
          reject(signal.reason);
        }, { once: true });
      }),
    },
    {
      id: 'netease', name: '网易云音乐', requiresAuth: false, isReady: () => true,
      search: async () => [],
      resolveUrl: async () => 'https://example.com/n.mp3',
    },
  );
  const mk = (source, id) => ({
    id: `${source}:${id}`, source, sourceId: id, title: 't', artist: 'a', duration: 200,
  });
  const first = playTracks([mk('qqmusic', 'q-slow')], 0); // 不等待，模拟连点
  await playTracks([mk('netease', 'n-fast')], 0);
  await first.catch(() => {});
  check('stale resolve aborted on track switch', qqAborted);
  check('new track wins', player.track?.source === 'netease');
  const saved = JSON.parse(store.get('sonic.v1.queue')).data;
  check('queue persist after switch stripped', saved.queue[0].audioUrl === null
    && saved.queue[0].source === 'netease');
}

/* ---------- 5) 插件并发上限（Kotlin 信号量镜像 + 源码核对） ---------- */
{
  // 与 PluginRuntime.kt 同语义镜像：全局 4 并发，超限排队，超时 PLUGIN_BUSY
  class Semaphore {
    constructor(n) { this.n = n; this.waiters = []; }
    acquire(timeoutMs) {
      if (this.n > 0) { this.n -= 1; return Promise.resolve(); }
      return new Promise((resolve, reject) => {
        const w = { resolve };
        w.timer = setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new Error('PLUGIN_BUSY'));
        }, timeoutMs);
        this.waiters.push(w);
      });
    }
    release() {
      const w = this.waiters.shift();
      if (w) { clearTimeout(w.timer); w.resolve(); } else this.n += 1;
    }
  }
  const sem = new Semaphore(4);
  await Promise.all([sem.acquire(100), sem.acquire(100), sem.acquire(100), sem.acquire(100)]);
  let fifthGranted = false;
  const fifth = sem.acquire(1000).then(() => { fifthGranted = true; });
  await new Promise((r) => setTimeout(r, 30));
  check('5th call queues at limit 4', !fifthGranted);
  sem.release();
  await fifth;
  check('queued call granted after release', fifthGranted);
  let busy = false;
  try { await sem.acquire(30); } catch (e) { busy = e.message === 'PLUGIN_BUSY'; }
  check('queue timeout -> PLUGIN_BUSY', busy);

  const kt = fs.readFileSync(new URL(
    '../app/src/main/java/com/ning/sonic/PluginRuntime.kt', import.meta.url), 'utf8');
  check('kotlin semaphore wired', kt.includes('MAX_CONCURRENT_CALLS = 4')
    && kt.includes('Semaphore(MAX_CONCURRENT_CALLS, true)')
    && kt.includes('PLUGIN_BUSY'));
  const main = fs.readFileSync(new URL(
    '../app/src/main/java/com/ning/sonic/MainActivity.kt', import.meta.url), 'utf8');
  check('native load seq guard wired', main.includes('currentLoadSeq')
    && main.includes('stale seq'));
}

/* ---------- 0.16.1 GPT 补漏：资源上限/生命周期（规则镜像+Kotlin 静态核对） ---------- */
{
  // PendingImport TTL/上限镜像
  const TTL = 5 * 60_000, MAX = 8;
  const pending = new Map();
  const prune = (now) => {
    for (const [k, v] of pending) if (now - v > TTL) pending.delete(k);
    while (pending.size >= MAX) {
      const oldest = [...pending.entries()].sort((a, b) => a[1] - b[1])[0][0];
      pending.delete(oldest);
    }
  };
  const t0 = 1_000_000;
  for (let i = 0; i < 12; i++) { prune(t0 + i); pending.set('p' + i, t0 + i); }
  check('pending capped at 8, oldest evicted', pending.size === 8 && !pending.has('p0'));
  prune(t0 + TTL + 100);
  check('pending expired after TTL', pending.size === 0);

  // 请求 Body/头上限镜像
  const bodyOk = (b) => b == null || Buffer.byteLength(b) <= 512 * 1024;
  const headersOk = (h) => Object.keys(h).length <= 32 &&
    Object.entries(h).reduce((n, [k, v]) => n + k.length + String(v).length, 0) <= 16 * 1024;
  check('oversized body rejected', !bodyOk('x'.repeat(512 * 1024 + 1)) && bodyOk('x'.repeat(1024)));
  check('too many headers rejected', !headersOk(Object.fromEntries(
    Array.from({ length: 33 }, (_, i) => ['h' + i, 'v']))));
  check('header total length rejected', !headersOk({ a: 'x'.repeat(16 * 1024) }));

  // Kotlin 静态核对：有界池/双层 HTTP 上限/销毁取消/请求头缓存回收
  const kt = fs.readFileSync(new URL(
    '../app/src/main/java/com/ning/sonic/PluginRuntime.kt', import.meta.url), 'utf8');
  check('bounded http pool, no cached pool', kt.includes('ThreadPoolExecutor(')
    && kt.includes('ArrayBlockingQueue(64)') && !kt.includes('newCachedThreadPool'));
  check('http concurrency caps wired', kt.includes('MAX_HTTP_GLOBAL = 8')
    && kt.includes('MAX_HTTP_PER_PLUGIN = 4') && kt.includes('httpSemaphore'));
  check('request size caps wired', kt.includes('MAX_BODY_BYTES')
    && kt.includes('MAX_HEADER_COUNT') && kt.includes('MAX_REQ_JSON_CHARS'));
  check('destroy cancels pending+http', kt.includes('pendingCalls.values.forEach')
    && kt.includes('httpFutures.forEach') && kt.includes('activeConns.forEach'));
  const store = fs.readFileSync(new URL(
    '../app/src/main/java/com/ning/sonic/PluginStore.kt', import.meta.url), 'utf8');
  check('pending ttl wired', store.includes('PENDING_TTL_MS') && store.includes('prunePendingLocked'));
  const svc = fs.readFileSync(new URL(
    '../app/src/main/java/com/ning/sonic/PlaybackService.kt', import.meta.url), 'utf8');
  check('streamHeaders lifecycle wired', svc.includes('putStreamHeaders')
    && svc.includes('clearStreamHeaders') && svc.includes('STREAM_HEADERS_TTL_MS'));
  const guard = fs.readFileSync(new URL(
    '../app/src/main/java/com/ning/sonic/PluginNetGuard.kt', import.meta.url), 'utf8');
  check('endpoint port guard wired', guard.includes('endpointAllowed')
    && guard.includes('effectivePort == entryPort'));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
