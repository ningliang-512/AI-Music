// 0.36 播放状态反馈：phase 切换、旧 token 不覆盖、手动源锁、失败闭环
class FakeAudio {
  constructor() { this.listeners = {}; this.dataset = {}; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  fire(t) { for (const f of this.listeners[t] || []) f(); }
  load() {} pause() {} async play() {} removeAttribute() {}
}
let audioInst = null;
globalThis.Audio = class extends FakeAudio { constructor() { super(); audioInst = this; } };
globalThis.window = { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, length: 0, key: () => null } };
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };
const tick = () => new Promise((r) => setTimeout(r, 10));
const base = '../app/src/main/assets/www/src';
const { sourceList } = await import(`${base}/sources/index.js`);
const { AppError } = await import(`${base}/core/utils.js`);
sourceList.length = 0;
const mk = (source, id, access = null) => ({ id: `${source}:${id}`, source, sourceId: id, title: '麻雀', artist: '李荣浩', album: '', duration: 242, artwork: null, access });
let resolveGate = null;
let qqFails = false;
sourceList.push(
  { id: 'qqmusic', name: 'QQ 音乐', requiresAuth: false, isReady: () => true,
    search: async () => (qqFails ? [] : [mk('qqmusic', 'q1', 'vip')]),
    resolveUrl: async () => { if (qqFails) throw new AppError('QQ_FAIL', 'QQ 取链失败'); if (resolveGate) await resolveGate; return 'https://example.com/q1.mp3'; } },
  { id: 'netease', name: '网易云音乐', requiresAuth: false, isReady: () => true,
    search: async () => [mk('netease', 'n1')],
    resolveUrl: async () => { throw new AppError('NETEASE_FAIL', '网易云取链失败'); } },
  { id: 'bodian', name: '波点音乐', requiresAuth: false, isReady: () => true,
    search: async () => [],
    resolveUrl: async () => { throw new AppError('BODIAN_FAIL', '波点取链失败'); } },
);
const P = await import(`${base}/core/player.js`);
const { player } = P;

// 1) 取链中 resolving -> 取链完成 buffering -> playing 事件才 playing
let release;
resolveGate = new Promise((r) => { release = r; });
const qq = mk('qqmusic', 'q1', 'vip');
const playing1 = P.playTracks([qq], 0);
await tick();
check('取链中 phase=resolving', player.phase === 'resolving');
release(); resolveGate = null;
await playing1; await tick();
check('取链完成未出声 phase=buffering（不冒充 playing）', player.phase === 'buffering' && player.status === 'loading');
audioInst.fire('playing');
check('playing 事件后 phase=playing', player.phase === 'playing' && player.status === 'playing');
// 2) 播放中缓冲 -> 恢复
audioInst.fire('waiting');
check('播放中缓冲 phase=buffering', player.phase === 'buffering');
audioInst.fire('playing');
check('缓冲恢复 phase=playing', player.phase === 'playing');
// 3) 手动暂停
P.toggle();
check('手动暂停 phase=paused', player.phase === 'paused' && player.status === 'paused');
// 4) 快速切歌：旧取链完成不覆盖新曲 phase
let release2;
resolveGate = new Promise((r) => { release2 = r; });
const slow = P.playTracks([mk('qqmusic', 'q2')], 0);
await tick();
check('慢取链 resolving', player.phase === 'resolving');
const fast = P.playTracks([{ ...mk('netease', 'n9'), title: '年少有为' }], 0).catch(() => {});
await tick(); await tick();
release2(); resolveGate = null;
await Promise.allSettled([slow, fast]); await tick(); await tick();
// netease 取链失败 -> 自动换源 -> qq 同名完整版 buffering/playing 或 failed，不应被旧 q2 覆盖回 resolving
check('旧 token 不覆盖新曲 phase', player.phase !== 'resolving' && player.track.title === '年少有为');
// 5) 全部失败
qqFails = true; // -> failed + 手动候选 + 手动源锁不静默换源
const orig = { ...mk('netease', 'n1'), altTracks: [mk('bodian', 'b1')] };
await P.playTracks([orig], 0); await tick(); await tick();
check('全失败 phase=failed', player.phase === 'failed' && player.status === 'error');
check('失败后有手动候选', P.manualCandidates().length >= 1);
const cand = P.manualCandidates().find((t) => t.source === 'bodian') || P.manualCandidates()[0];
await P.playManualSource(cand).catch(() => {}); await tick(); await tick();
check('手动源失败不静默换源（仍 failed 且曲目为手动源）',
  player.phase === 'failed' && player.track.source === cand.source && P.isManualLocked());
// 6) 重试清失败态重新取链（仍失败回 failed，不卡死）
P.retryCurrent(); await tick(); await tick(); await tick();
check('重试后回到 failed（非卡死 loading）', player.phase === 'failed');
console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
