import { emit } from './bus.js';
import {
  AppError, toPersistedTrack, upgradeArtworkUrl, stripStoredAudioUrl, isAbortError,
} from './utils.js';
import * as storage from './storage.js';
import { resolveUrl, findFallbackTracks, sourceName } from '../sources/index.js';
import { state, updateSettings } from './state.js';
import { normalizeTier, effectiveCap, maxDowngradeRetries } from './quality.js';
import { addHistory, replaceHistory } from './library.js';
import { createPlaySession, statsBegin, statsUpdateTrack } from './stats.js';
import { recordHealth, loadHealth, sortByHealth } from './source-health.js';
import { guidanceFor, recordDiagnostic } from './playback-diagnostics.js';
import { validateAudioIntegrity } from './audio-validation.js';
import {
  normalizeSpeed, extrapolatePosition, sleepStopsAtTrackEnd,
} from './daily.js';
import {
  newQueueEntryId, ensureQueueEntryIds, findQueueEntryIndex, persistedQueueWindow,
  queueEntryPayload, tracksFromNativeEntries, nativeQueueAdoption,
} from './queue-entry.js';

/**
 * 播放器内核：队列 + 播放状态机。
 * 状态机：idle -> loading -> playing <-> paused -> (ended) -> loading ...
 *                 └-> error
 * 所有 UI 通过 'player' / 'player:time' 事件订阅，不直接操作 <audio>。
 */

const audio = new Audio();
audio.preload = 'metadata';

const MEDIA_ERRORS = {
  1: ['MEDIA_ABORTED', '播放被中断'],
  2: ['MEDIA_NETWORK', '音频加载失败（网络错误）'],
  3: ['MEDIA_DECODE', '音频解码失败，文件可能损坏或格式不受支持'],
  4: ['MEDIA_UNSUPPORTED', '浏览器不支持该音频格式，或音源拒绝访问'],
};

export const player = {
  track: null,
  status: 'idle',
  phase: 'idle', // 0.36 用户可见播放阶段，与 status 分离
  phaseMessage: '',
  position: 0,
  duration: 0,
  volume: state.settings.volume ?? 0.8,
  muted: state.settings.muted ?? false,
  shuffle: state.settings.shuffle ?? false,
  repeat: state.settings.repeat ?? 'off',
  queue: [],
  index: -1,
  error: null,
  quality: '',
  speed: normalizeSpeed(state.settings.playbackSpeed ?? 1), // 0.20 实际倍速（原生回传）
  speedSupported: null, // null=未探测
};

export const PHASE_LABELS = {
  resolving: '正在准备播放', switching: '正在寻找可播放版本', buffering: '正在加载音频',
  playing: '正在播放', failed: '播放失败', paused: '已暂停', idle: '未在播放',
};
let manualSourceLock = null; // 0.36 手动选源锁：{source, trackId}，失败不静默换源
function setPhase(phase, token) {
  if (token != null && token !== loadTokenRef()) return false;
  player.phase = phase;
  player.phaseMessage = PHASE_LABELS[phase] || '';
  return true;
}
// loadToken 在下方声明，函数提升引用避免 TDZ（调用时已初始化）
function loadTokenRef() { return loadToken; }

audio.volume = player.volume;
audio.muted = player.muted;

/* ------------------------- 安卓原生桥（路线 A） -------------------------
 * 在安卓壳里 window.SonicNative 存在：播放交给原生 Media3/ExoPlayer
 * （后台、锁屏、通知栏、音频焦点）。0.46 起队列条目表与播放位置权威
 * 在 PlaybackService，JS 发增量命令并按原生事件对齐渲染；插件/LX/本地
 * 取链与跨源 fallback 仍在本文件（原生委托回来时执行）。
 * 无桥（Web/PWA/Electron）时完全走上面的 HTMLAudio，逻辑不变。
 */
const nativeBridge =
  typeof window !== 'undefined' && window.SonicNative?.isNative?.()
    ? window.SonicNative
    : null;

let nativeSeq = 0; // 已下发给原生层的最大 load 序号（0.15 过期事件丢弃）

/* 0.46 命令式队列协议：JS 发增量命令（enqueue/remove/move/setCurrent/
 * replaceEntry/setMode/next/prev），Service 持位置权威并回传状态；
 * replace 只在用户点播新列表（force）与启动无播放恢复时用一次，
 * 日常编辑不再整份快照提交。服务未就绪时 supported=false 走旧逻辑兜底，
 * 首次 loadTrack 时自动补同步（见 loadTrack）。 */
let nativeQueueActive = false;
let nativeQueueRev = 0; // 单调 queueRev：结构变更回传/事件携带，JS 只进不退
function sendQueueCommand(cmd) {
  if (!nativeBridge?.queueCommand) return null;
  try {
    const r = JSON.parse(nativeBridge.queueCommand(JSON.stringify(cmd)));
    if (r?.supported) nativeQueueActive = true;
    if (Number.isFinite(r?.state?.revision)) {
      nativeQueueRev = Math.max(nativeQueueRev, r.state.revision);
    }
    return r;
  } catch { return null; }
}
function queueModePayload() {
  return {
    repeat: player.repeat, shuffle: player.shuffle,
    tier: normalizeTier(state.settings.qualityTier),
  };
}
export function syncNativeMode() {
  sendQueueCommand({ type: 'setMode', ...queueModePayload() });
}
function syncReplaceQueue(force) {
  return sendQueueCommand({
    type: 'replace', force: Boolean(force),
    entries: player.queue.map(queueEntryPayload),
    index: player.index, ...queueModePayload(),
  });
}

/* 0.20 T4 位置插值：原生 500ms tick 之间用 performance.now+倍速外推，
 * 事件到达校准锚点，倍速下歌词高亮不跳格（P1-6）。 */
let posAnchor = { pos: 0, at: 0 };
function calibratePosition(pos) {
  posAnchor = { pos, at: performance.now() };
}
export function extrapolatedPosition() {
  return extrapolatePosition(
    posAnchor.pos, posAnchor.at, performance.now(),
    player.speed, player.status === 'playing',
  );
}
const posTimer = setInterval(() => {
  if (!nativeBridge || player.status !== 'playing' || !player.track) return;
  const pos = extrapolatedPosition();
  if (player.duration > 0 && pos > player.duration) return;
  player.position = pos;
  emit('player:time', { position: pos, duration: player.duration });
}, 100);
posTimer.unref?.(); // Node 单测环境不因插值定时器挂起

/* 0.20 T5 睡眠：JS 侧双保险。ended 自动切歌前先查原生状态+本地规则，
 * 命中停止则不切歌/不单曲重播（P0-1）。 */
export function getSleepState() {
  if (!nativeBridge?.sleepState) return { supported: false, mode: 'off', latch: false };
  try { return JSON.parse(nativeBridge.sleepState()); } catch {
    return { supported: false, mode: 'off', latch: false };
  }
}
function sleepShouldStopAtEnd() {
  const st = getSleepState();
  if (st.latch) return true;
  if (st.mode === 'timer' && st.remainingMs <= 0 && st.deadlineMs > 0) return true;
  return sleepStopsAtTrackEnd({
    mode: st.mode,
    repeat: player.repeat,
    isLastInOrder: player.index >= 0 && player.index === player.queue.length - 1,
  });
}
function clearSleepLatchManual() {
  try { nativeBridge?.sleepClearLatch?.(); } catch { /* 忽略 */ }
}
export function setSleepTimer(mode, minutes = 0) {
  if (!nativeBridge?.sleepSet) {
    emit('toast', { type: 'warn', message: '睡眠定时仅 App 内可用' });
    return { supported: false, mode: 'off' };
  }
  const st = JSON.parse(nativeBridge.sleepSet(JSON.stringify({
    mode, minutes,
    repeat: player.repeat,
    isLast: player.index >= 0 && player.index === player.queue.length - 1,
    shuffle: player.shuffle,
  })));
  emit('player', snapshot());
  return st;
}
export function cancelSleepTimer() {
  if (!nativeBridge?.sleepCancel) return { supported: false, mode: 'off' };
  const st = JSON.parse(nativeBridge.sleepCancel());
  emit('player', snapshot());
  return st;
}
export function extendSleepTimer(minutes = 10) {
  if (!nativeBridge?.sleepExtend) return { supported: false, mode: 'off' };
  const st = JSON.parse(nativeBridge.sleepExtend(minutes));
  emit('player', snapshot());
  return st;
}
/** 0.20 T4 倍速：仅原生路径；web 如实提示不支持。回传实际速度。 */
export function setSpeed(rate) {
  const target = normalizeSpeed(rate);
  if (!nativeBridge?.setSpeed) {
    emit('toast', { type: 'warn', message: '倍速仅 App 内可用，网页版不支持' });
    return { supported: false, speed: 1 };
  }
  let st;
  try { st = JSON.parse(nativeBridge.setSpeed(target)); } catch {
    st = { supported: false, speed: player.speed };
  }
  player.speedSupported = Boolean(st.supported);
  if (st.supported && Number.isFinite(st.speed)) {
    player.speed = st.speed;
    calibratePosition(player.position);
    updateSettings({ playbackSpeed: st.speed });
  } else {
    emit('toast', { type: 'warn', message: st.error || '当前播放器不支持倍速' });
  }
  emitPlayer();
  return st;
}

async function nativeLoad(track, url, autoplay, seq, signal, startPosition = 0, auto = false, commitEntry = true) {
  let playUrl = url;
  if (url.startsWith('blob:')) {
    // Demo 合成曲与本地文件是 blob:，原生层无法访问，转 data: 传入。
    // 大文件本地音乐在第二阶段改走 MediaStore content://，不再走这条路。
    const buf = await (await fetch(url, signal ? { signal } : undefined)).arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    playUrl = `data:audio/wav;base64,${btoa(binary)}`;
  }
  nativeSeq = Math.max(nativeSeq, seq || 0);
  nativeBridge.load(JSON.stringify({
    seq: seq || 0, // 原生层按序号丢弃过期 load，事件回传 seq 供 JS 校验
    startPositionMs: Math.max(0, Math.round((startPosition || 0) * 1000)),
    url: playUrl,
    id: track.queueEntryId || track.id, // 0.44 mediaId=条目 id，重复曲目对齐不串位
    title: track.title,
    artist: track.artist,
    album: track.album || '',
    artwork: track.artwork && /^https?:/.test(track.artwork) ? upgradeArtworkUrl(track.artwork) : '',
    autoplay,
    auto, // 0.20：自动切歌标记，睡眠锁存只拦自动 load
    // 0.20 T3：volume 是用户基值（静音=0），实际音量=基值×渐弱系数（原生单写入点）
    volume: player.muted ? 0 : player.volume,
    repeat: player.repeat,
    isLast: player.index >= 0 && player.index === player.queue.length - 1,
    shuffle: player.shuffle,
    headers: track.headers || undefined,
    quality: track.qualityLabel || '',
    source: track.source || '',
    // 0.46 原生队列对齐/错误重试所需：条目内容、altUrls、降档计数、档位
    trackId: track.id || '',
    sourceId: track.sourceId != null ? String(track.sourceId) : '',
    mediaMid: track.mediaMid ?? null,
    access: track.access ?? null,
    artwork: track.artwork && /^https?:/.test(track.artwork) ? upgradeArtworkUrl(track.artwork) : '',
    altUrls: Array.isArray(track.altUrls) ? track.altUrls : [],
    altIndex: player.altIndex || 0,
    qualityCap: player.qualityCap || 0,
    tier: normalizeTier(state.settings.qualityTier),
    commitEntry,
    // 0.28 响度均衡：缓存键与时长（换源键不同，不复用原增益）
    loudnessKey: track.source && track.sourceId != null ? `${track.source}:${track.sourceId}` : '',
    durationMs: Math.round((track.duration || 0) * 1000),
  }));
}

if (nativeBridge) {
  window.__sonicNativeEvent = (ev) => {
    if (!ev) return;
    if (ev.type === 'sync') { alignNativeState(ev); return; }
    if (ev.type === 'route') { emit('audio:route', ev); return; } // 0.16 输出路由变化（诊断页实时刷新）
    if (ev.seq && ev.seq < nativeSeq) return; // 过期 load 的事件，丢弃
    if (!player.track) return;
    if (Number.isFinite(ev.duration) && ev.duration > 0) {
      player.duration = ev.duration;
      maybeValidateIntegrity(ev.duration, false);
    }
    if (Number.isFinite(ev.position)) {
      player.position = ev.position;
      calibratePosition(ev.position); // 0.20 事件校准插值锚点
    }
    if (Number.isFinite(ev.speed) && ev.speed > 0) player.speed = ev.speed;
    switch (ev.type) {
      case 'playing':
        player.status = 'playing';
        setPhase('playing');
        manualSourceLock = null;
        player.error = null;
        emitPlayer();
        recordPlaying(player.track);
        maybePrefetchNext();
        break;
      case 'paused':
        if (player.status !== 'error') {
          player.status = 'paused';
          setPhase('paused');
          emitPlayer();
        }
        break;
      case 'buffering':
        if (player.status === 'playing' || player.status === 'loading') {
          if (player.status === 'playing') player.status = 'loading';
          setPhase('buffering');
          emitPlayer();
        }
        break;
      case 'time':
        emit('player:time', { position: player.position, duration: player.duration });
        maybePersistPosition();
        maybePrefetchNext();
        break;
      case 'speed':
        emitPlayer();
        break;
      case 'ended':
        // 0.46 ENDED 由 Service 自动切歌（或委托事件回来），JS 不再抢切
        if (nativeQueueActive) break;
        if (maybeValidateIntegrity(player.duration, true)) break;
        // 0.20 P0-1 双保险：睡眠停止命中时不自动切歌、不单曲重播
        if (sleepShouldStopAtEnd()) {
          player.status = 'paused';
          setPhase('paused');
          emitPlayer();
          emit('toast', { type: 'info', message: '睡眠定时：已停止播放' });
          break;
        }
        next({ auto: true }).catch(fail);
        break;
      case 'error': {
        // 0.46 播放错误由 Service altUrls/降档/委托处理，JS 不双处理
        if (nativeQueueActive) break;
        clearResolveCache(player.track);
        const altIndex = player.altIndex || 0;
        const alts = player.track.altUrls || [];
        if (altIndex < alts.length) {
          // 同档备选 CDN host 重试（如 QQ sip 列表其一 404）
          loadTrack(player.track, {
            qualityCap: player.qualityCap || 0, altIndex: altIndex + 1,
          }).catch(fail);
          break;
        }
        const cap = player.qualityCap || 0;
        if (cap < maxDowngradeRetries(player.track.source, state.settings.qualityTier)) {
          emit('toast', { type: 'warn', message: '该档位播放失败，正在降档重试…' });
          loadTrack(player.track, { qualityCap: cap + 1 }).catch(fail);
        } else {
          const nativeCode = ['MEDIA_NETWORK', 'MEDIA_DECODE', 'MEDIA_UNSUPPORTED', 'MEDIA_ABORTED']
            .includes(ev.code) ? ev.code : 'MEDIA_ERROR';
          const err = new AppError(nativeCode, ev.message || '音频播放出错', {
            retriable: true, meta: { nativeCode: ev.nativeCode || '', causeClass: ev.causeClass || '' },
          });
          handleLoadFailure(player.track, err).catch(() => fail(err));
        }
        break;
      }
      default:
        break;
    }
  };
  // 0.46 原生切歌事件/委托：位置权威在 Service，JS 按 entryId 对齐渲染；
  // 不支持源与跨源 fallback 委托回 JS 执行（插件/LX/本地取链仍在这里）。
  window.__sonicNativeCommand = (command) => {
    if (command === 'next') { next().catch(fail); return; }
    if (command === 'prev') { prev().catch(fail); return; }
    if (command === 'sleepStopped') {
      player.status = 'paused';
      setPhase('paused');
      emitPlayer();
      emit('toast', { type: 'info', message: '睡眠定时：已停止播放' });
      return;
    }
    if (command === 'sleepCancelled') {
      emitPlayer();
      emit('toast', { type: 'info', message: '睡眠定时已取消' });
      return;
    }
    if (!command || typeof command !== 'object') return;
    nativeQueueActive = true;
    if (Number.isFinite(command.queueRev)) {
      nativeQueueRev = Math.max(nativeQueueRev, command.queueRev);
    }
    const align = () => {
      let idx = findQueueEntryIndex(player.queue, command.entryId, player.index);
      if (idx < 0 && nativeBridge.queueState) {
        // JS 队列与原生分叉（启动冲突等）：采纳原生条目表后重试对齐
        try {
          const st = JSON.parse(nativeBridge.queueState());
          if (st?.entries?.length) {
            player.queue = tracksFromNativeEntries(st.entries);
            idx = findQueueEntryIndex(player.queue, command.entryId, st.index);
          }
        } catch { /* 忽略 */ }
      }
      if (idx < 0) return false;
      player.index = idx;
      player.track = player.queue[idx];
      return true;
    };
    switch (command.type) {
      case 'nativeTransition': {
        if (!align()) return;
        restoredNeedsLoad = false;
        player.error = null;
        if (command.phase === 'loading') {
          // 原生已切歌：作废 JS 进行中的取链/换源，防旧 load 覆盖新曲
          loadToken += 1;
          fallbackChain += 1;
          resolveAbort?.abort();
          player.status = 'loading';
          setPhase('resolving');
          player.position = 0;
          player.duration = player.track.duration || 0;
          player.quality = '';
          player.qualityCap = 0;
          player.altIndex = 0;
        } else if (command.phase === 'loaded') {
          if (command.quality) player.quality = command.quality;
          player.status = 'loading';
          setPhase('buffering');
        } else if (command.phase === 'playing') {
          player.status = 'playing';
          setPhase('playing');
          recordPlaying(player.track);
        }
        emitPlayer();
        break;
      }
      case 'nativeReplay': {
        if (!align()) return;
        // 单曲循环重播 = 新一次逻辑播放（与旧 JS next auto 语义一致）
        playSession.reset();
        recordedTrackId = null;
        player.position = 0;
        player.status = 'loading';
        setPhase('buffering');
        emitPlayer();
        break;
      }
      case 'nativeRestart': {
        align();
        player.position = 0;
        calibratePosition(0);
        emit('player:time', { position: 0, duration: player.duration });
        break;
      }
      case 'nativeStopped': {
        align();
        player.status = 'paused';
        setPhase('paused');
        if (command.reason === 'end-of-queue' || command.reason === 'unsupported-only') {
          player.position = 0;
        }
        emitPlayer();
        if (command.reason === 'unsupported-only') {
          emit('toast', { type: 'info', message: '后续曲目不支持后台切歌，已停止播放' });
        } else if (command.reason === 'resolve-failed') {
          emit('toast', { type: 'error', message: command.message || '播放失败，已停止' });
        }
        break;
      }
      case 'delegateUnsupported': {
        // 原生不支持该源（插件/LX/本地等）：JS 取链载入，位置已由原生移动
        if (!align()) return;
        loadTrack(player.track, { auto: Boolean(command.auto) }).catch(fail);
        break;
      }
      case 'delegateFailure': {
        align();
        const track = player.track;
        if (!track) return;
        clearResolveCache(track);
        const err = new AppError(command.code || 'PLAYBACK_FAILED',
          command.message || '播放失败', { retriable: true });
        if (!command.exhaustedAltDowngrade) {
          // JS 载入曲目（插件等）alt/降档尚未试：沿用旧顺序先试
          const altIndex = player.altIndex || 0;
          const alts = track.altUrls || [];
          if (altIndex < alts.length) {
            loadTrack(track, { qualityCap: player.qualityCap || 0, altIndex: altIndex + 1 }).catch(fail);
            break;
          }
          const cap = player.qualityCap || 0;
          if (cap < maxDowngradeRetries(track.source, state.settings.qualityTier)) {
            loadTrack(track, { qualityCap: cap + 1 }).catch(fail);
            break;
          }
        }
        // 跨源 fallback（原生无此能力）：找同名同歌手完整版
        handleLoadFailure(track, err).catch(() => fail(err));
        break;
      }
      default:
        break;
    }
  };
}

let loadToken = 0;
/* 0.34 取链完整性校验：实际时长到达后判定，一次性标记防重复换源；
 * 确认试听/截断才进 handleLoadFailure 自动换源，可疑/码率只记录。 */
const integrityChecked = new Set();
function maybeValidateIntegrity(actualDuration, ended) {
  const track = player.track;
  if (!track || !(actualDuration > 0)) return false;
  const key = `${loadToken}:${track.id}:${ended ? 'ended' : 'play'}`;
  if (integrityChecked.has(key)) return false;
  integrityChecked.add(key);
  if (integrityChecked.size > 64) integrityChecked.clear();
  let bitrateKbps = 0;
  try {
    const fmt = JSON.parse(nativeBridge?.audioDiagnostics?.() || '{}').format || {};
    if (fmt.bitrate > 0) bitrateKbps = Math.round(fmt.bitrate / 1000);
  } catch { /* 读不到码率按未知，不误判 */ }
  const r = validateAudioIntegrity({
    expectedDuration: track.duration || 0,
    actualDuration,
    access: track.access || null,
    source: track.source || '',
    qualityLabel: player.quality || track.qualityLabel || '',
    bitrateKbps,
    ended,
  });
  if (r.status === 'VALID') {
    recordHealth({ source: track.source, stage: 'integrity', ok: true });
    return false;
  }
  if (r.status === 'UNKNOWN' || r.status === 'EXEMPT') return false;
  recordHealth({
    source: track.source, stage: 'integrity', ok: false,
    error: `${r.code} expected=${Math.round(r.expectedDuration)}s actual=${Math.round(r.actualDuration)}s`,
  });
  recordDiagnostic({
    code: r.code, source: track.source, title: track.title, artist: track.artist,
    message: `预期 ${Math.round(r.expectedDuration)}s，实际 ${Math.round(r.actualDuration)}s`,
  });
  if (!r.shouldFallback) return false;
  // 0.46 原生完整性校验已接管（委托 delegateFailure 或原生跳过），
  // JS 只记健康/诊断不双换源
  if (nativeQueueActive) return true;
  const err = new AppError(r.code, r.status === 'TRUNCATED' ? '音频内容提前截断' : '检测到试听片段', { retriable: true });
  handleLoadFailure(track, err).catch(() => fail(err));
  return true;
}
let recordedTrackId = null;
/* 0.23 逻辑播放会话：出声 begin 新事件，换源 update 沿用（不双计数）。
 * recordedTrackId 仍管历史去重；删当前曲历史后它保持不变，暂停/恢复
 * 不会把已删条目重新写回（T7 删当前播放不重写）。 */
const playSession = createPlaySession();
function recordPlaying(track) {
  if (!track) return;
  const r = playSession.begin(track);
  if (r.action === 'begin') {
    recordHealth({ source: track.source, stage: 'play', ok: true });
    statsBegin(track);
    if (recordedTrackId !== track.id) {
      recordedTrackId = track.id;
      addHistory(track);
    }
  }
}
const emitPlayerHooks = [];

function snapshot() {
  return {
    track: player.track,
    status: player.status,
    phase: player.phase,
    phaseMessage: player.phaseMessage,
    duration: player.duration,
    error: player.error,
    shuffle: player.shuffle,
    repeat: player.repeat,
    index: player.index,
    queueLength: player.queue.length,
    speed: player.speed,
  };
}

function emitPlayer() {
  persistQueue();
  emit('player', snapshot());
  for (const hook of emitPlayerHooks) {
    try {
      hook();
    } catch {
      /* 忽略可选增强（如媒体会话）的异常 */
    }
  }
}

let lastFailAttemptKey = '';
function fail(err) {
  const appErr = err instanceof AppError
    ? err
    : new AppError('PLAYBACK_FAILED', err?.message || '播放失败', { cause: err, retriable: true });
  player.status = 'error';
  setPhase('failed');
  const guide = guidanceFor(appErr.code);
  player.error = {
    code: appErr.code, message: appErr.message, retriable: appErr.retriable,
    reason: guide.reason, action: guide.action,
  };
  // 0.30 P0-2：彻底失败记一条 play 失败（此前只有成功，成功率被高估）。
  // 同一次尝试（loadToken+曲目+错误码）只记一次，多轮换源不重复计。
  const track = player.track;
  const attemptKey = `${loadToken}:${track?.id || ''}:${appErr.code}`;
  if (track && attemptKey !== lastFailAttemptKey) {
    lastFailAttemptKey = attemptKey;
    recordHealth({
      source: track.source, stage: 'play', ok: false,
      error: `${appErr.code} ${appErr.message}`,
    });
    recordDiagnostic({
      code: appErr.code, source: track.source,
      title: track.title, artist: track.artist, message: appErr.message,
    });
  }
  emitPlayer();
  emit('toast', {
    type: 'error',
    message: guide.known ? `${guide.reason}。${guide.action}` : appErr.message,
  });
}

async function maybePlay() {
  if (nativeBridge) {
    nativeBridge.play();
    return;
  }
  try {
    await audio.play();
  } catch (err) {
    if (err?.name === 'AbortError') return; // 快速切歌导致的取消，忽略
    if (err?.name === 'NotAllowedError') {
      player.status = 'paused';
      setPhase('paused');
      emitPlayer();
      emit('toast', { type: 'warn', message: '浏览器要求先与页面交互后才能自动播放' });
      return;
    }
    throw err;
  }
}

/* ---------------- 取链短期缓存 + 下一首预取（0.12） ----------------
 * 同一曲目重复点播/切回时复用未过期 URL，省一次取链往返。
 * TTL 按源：QQ 临时 URL 有效期最短（分钟级）取 120s；网易云 300s；
 * 波点/酷我 180s；插件/LX/自定义 120s；本地文件地址稳定 3600s。
 * 播放错误时清该曲缓存，走原备选 host/降档/换源链重新取链。
 * 预取：当前曲剩余 <60s 时预取队列下一首取链（太早取 QQ 链接会过期），
 * 队列变化后预取结果按曲目键入缓存、过期自动失效；预取失败静默，
 * 切歌时正常取链兜底。与多源自动切换兼容：预取只填缓存，不改队列。 */
const RESOLVE_TTL_MS = {
  qqmusic: 120_000, netease: 300_000, bodian: 180_000, kuwo: 180_000,
  local: 3_600_000, demo: 3_600_000,
};
const resolveCache = new Map();
const resolveInflight = new Map();

function resolveKey(track, qualityCap) {
  // 0.16：键含用户档位，切换档位后不命中旧档位缓存
  return `${track.source}:${track.sourceId || track.id}:${normalizeTier(state.settings.qualityTier)}:${qualityCap}`;
}
function resolveTtl(track) {
  if (track.source?.startsWith('plugin:') || track.source?.startsWith('lx:')) return 120_000;
  return RESOLVE_TTL_MS[track.source] ?? 180_000;
}

function applyResolveCache(track, key) {
  const hit = resolveCache.get(key);
  if (!hit) return;
  track.altUrls = hit.altUrls;
  track.qualityLabel = hit.qualityLabel;
  track.headers = hit.headers;
}

/**
 * 取链（带短期缓存 + 并发合并 + 取消，0.15）。
 * signal 取消时：该等待者立即放弃；无其他等待者（预取也算）时
 * 才真正 abort 底层请求，避免误杀共享的预取/同曲取链。
 */
async function resolveCached(track, qualityCap, signal) {
  const key = resolveKey(track, qualityCap);
  const hit = resolveCache.get(key);
  if (hit && hit.expires > Date.now()) {
    applyResolveCache(track, key);
    console.log(`[sonic] resolve cache hit ${track.source}`);
    return hit.url;
  }
  if (hit) resolveCache.delete(key);
  let entry = resolveInflight.get(key);
  if (!entry) {
    const ctrl = new AbortController();
    const task = (async () => {
      const tier = normalizeTier(state.settings.qualityTier);
      const url = await resolveUrl(track, {
        // qualityCap 在此换算为 effectiveCap（用户档位起始档+降档重试），
        // 音源层/原生层仍按原 cap 语义解释；tier/retryCap 供插件/LX 映射。
        qualityCap: effectiveCap(track.source, tier, qualityCap),
        qualityTier: tier,
        retryCap: qualityCap,
        signal: ctrl.signal,
      });
      if (/^https?:/.test(url)) {
        resolveCache.set(key, {
          url,
          altUrls: track.altUrls || [],
          qualityLabel: track.qualityLabel || '',
          headers: track.headers,
          expires: Date.now() + resolveTtl(track),
        });
        if (resolveCache.size > 60) {
          for (const k of [...resolveCache.keys()].slice(0, 20)) resolveCache.delete(k);
        }
      }
      return url;
    })();
    entry = { ctrl, waiters: 0, promise: task };
    resolveInflight.set(key, entry);
    task.catch(() => {}).finally(() => {
      if (resolveInflight.get(key) === entry) resolveInflight.delete(key);
    });
  }
  entry.waiters += 1;
  try {
    const url = signal
      ? await new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason
          ?? new DOMException('aborted', 'AbortError'));
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(
          (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
          (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
        );
      })
      : await entry.promise;
    applyResolveCache(track, key);
    return url;
  } finally {
    entry.waiters -= 1;
    if (entry.waiters <= 0 && resolveInflight.get(key) === entry) entry.ctrl.abort();
  }
}

function clearResolveCache(track) {
  if (!track) return;
  const prefix = `${track.source}:${track.sourceId || track.id}:`;
  for (const k of [...resolveCache.keys()]) {
    if (k.startsWith(prefix)) resolveCache.delete(k);
  }
}

/* 下一首预取：剩余 <60s 触发，每首只预取一次（键含队列位置与曲目） */
let prefetchedFor = '';
function maybePrefetchNext() {
  if (player.status !== 'playing' && player.status !== 'loading') return;
  if (player.shuffle || player.repeat === 'one') return;
  const dur = player.duration || player.track?.duration || 0;
  const remaining = dur > 0 ? dur - player.position : Infinity;
  if (remaining > 60) return;
  let nextIndex = player.index + 1;
  if (nextIndex >= player.queue.length) {
    if (player.repeat !== 'all' || !player.queue.length) return;
    nextIndex = 0;
  }
  const nextTrack = player.queue[nextIndex];
  if (!nextTrack || nextTrack.id === player.track?.id) return;
  const mark = `${player.index}:${player.track?.id}->${nextIndex}:${nextTrack.id}`;
  if (prefetchedFor === mark) return;
  prefetchedFor = mark;
  const key = resolveKey(nextTrack, 0);
  const hit = resolveCache.get(key);
  if (hit && hit.expires > Date.now()) return;
  console.log(`[sonic] prefetch next ${nextTrack.source} remaining=${Math.round(remaining)}s`);
  resolveCached({ ...nextTrack }, 0).catch(() => { /* 预取失败静默，切歌时正常取链 */ });
}

async function tryLoad(track, {
  autoplay = true, qualityCap = 0, altIndex = 0, token, signal, startPosition = 0, auto = false,
  phase = 'resolving', commitEntry = true,
} = {}) {
  player.track = track;
  player.status = 'loading';
  setPhase(phase, token);
  player.position = startPosition || 0;
  player.duration = track.duration || 0;
  player.error = null;
  player.qualityCap = qualityCap;
  player.altIndex = altIndex;
  if (!qualityCap && !altIndex) player.quality = '';
  emitPlayer();
  const resolveT0 = performance.now();
  const url = altIndex > 0 && track.altUrls?.[altIndex - 1]
    ? track.altUrls[altIndex - 1]
    : await resolveCached(track, qualityCap, signal);
  console.log(`[sonic] resolve ${track.source} cap=${qualityCap} ${Math.round(performance.now() - resolveT0)}ms`);
  player.quality = track.qualityLabel || '';
  if (token !== loadToken) return false; // 已切到其它曲目
  setPhase('buffering', token); // 取链完成，音频加载中（真实 playing 事件才算播放中）
  emitPlayer();
  if (nativeBridge) {
    await nativeLoad(track, url, autoplay, token, signal, startPosition, auto, commitEntry);
    return token === loadToken;
  }
  audio.dataset.loadToken = String(token ?? '');
  audio.src = url;
  audio.load();
  if (startPosition > 0) {
    const onMeta = () => { audio.currentTime = startPosition; };
    audio.addEventListener('loadedmetadata', onMeta, { once: true });
  }
  if (autoplay) await maybePlay();
  return true;
}

/* --------------------- 多源自动切换（0.10） ---------------------
 * 当前曲取链失败/仅试听/会员拦截/播放错误耗尽重试时，在其他已启用源
 * 找同名同歌手完整版自动切换；每首最多一轮、试过的源不重复试（防循环）。
 * 只切账号权益内/免费可播版本，不接任何解析/解锁接口。
 */
let fallbackChain = 0;
let resolveAbort = null;

/** 开始一次新的取链：取消上一次未完成的取链请求（0.15 切歌竞态）。 */
function beginResolve() {
  resolveAbort?.abort();
  resolveAbort = new AbortController();
  return resolveAbort.signal;
}

async function attemptFallback(origTrack, origErr, chain) {
  // 0.44 换源仍是同一队列条目：候选 tryLoad 与替换后条目都沿用原 entryId，
  // 否则原生 mediaId 变化会让对齐跳到同曲的另一条重复项。
  if (!origTrack.queueEntryId) origTrack.queueEntryId = newQueueEntryId();
  const entryId = origTrack.queueEntryId;
  const tried = new Set([...(origTrack.triedSources || []), origTrack.source]);
  const notes = [];
  setPhase('switching'); // 0.36 持续状态反馈，不再 toast 打断
  emitPlayer();
  // 1) 搜索折叠时已知的同名同歌手备选（免搜索、免费版优先）
  const knownRaw = (origTrack.altTracks || [])
    .filter((t) => t && !tried.has(t.source) && t.access !== 'preview')
    .sort((a, b) => (a.access ? 1 : 0) - (b.access ? 1 : 0));
  // 0.37 已知备选也按健康快照排序（免费优先为基序，冷却/低分降权）
  const known = sortByHealth(
    knownRaw.map((t, i) => ({ track: t, source: t.source, priority: i * 0.01 })),
    loadHealth(),
  ).map((x) => x.track);
  // 2) 其他源现搜同名同歌手完整版
  let searched = [];
  try {
    const found = await findFallbackTracks(origTrack, tried);
    searched = found.candidates;
    notes.push(...found.notes);
  } catch { /* 搜索本身失败时只用已知备选 */ }
  if (chain !== fallbackChain) return true; // 用户已切歌，放弃本轮换源
  const seen = new Set();
  const candidates = [];
  for (const cand of [...known, ...searched]) {
    const key = `${cand.source}:${cand.sourceId}`;
    if (seen.has(key) || tried.has(cand.source)) continue;
    seen.add(key);
    candidates.push(cand);
    if (candidates.length >= 6) break;
  }
  for (const cand of candidates) {
    if (chain !== fallbackChain) return true;
    tried.add(cand.source);
    const token = ++loadToken;
    try {
      const ok = await tryLoad({ ...cand, queueEntryId: entryId }, { token, signal: beginResolve(), phase: 'switching', commitEntry: false });
      if (!ok || chain !== fallbackChain) return true;
      // 切换成功：队列原位置替换为新源曲目，剩余备选留作下次换源
      const rest = candidates.filter((c) => c !== cand && !tried.has(c.source));
      const persisted = queueTrack({ ...cand, altTracks: rest, triedSources: [...tried] }, entryId);
      if (player.index >= 0 && player.index < player.queue.length) {
        player.queue[player.index] = persisted;
      }
      sendQueueCommand({
        type: 'replaceEntry', entryId, entry: queueEntryPayload(persisted),
      });
      player.track = persisted;
      // 0.23 修双计数：换源沿用同一历史条目与同一统计事件，只更新来源。
      // 原曲已出声（recordedTrackId=原曲）才替换；未出声则等新源出声时
      // 由 recordPlaying 新增。统计会话无条件 update/begin 对齐当前曲。
      if (recordedTrackId === origTrack.id) {
        replaceHistory(origTrack, persisted);
        recordedTrackId = persisted.id;
      }
      if (playSession.fallback(persisted).action === 'update') {
        statsUpdateTrack(persisted);
      } else {
        // 原曲从未出声：尚无事件可沿用，重置会话等新源出声时 begin
        playSession.reset();
      }
      emitPlayer();
      return true;
    } catch (err) {
      if (isAbortError(err)) {
        if (chain !== fallbackChain) return true; // 用户已切歌
        continue;
      }
      notes.push({ source: cand.source, message: err?.message || '播放失败' });
    }
  }
  // 全部失败：恢复原曲目展示，汇总各源结果报错
  player.track = origTrack;
  const detail = notes
    .map((n) => `${sourceName(n.source)}：${n.message}`)
    .slice(0, 4).join('；');
  fail(new AppError(
    origErr?.code || 'PLAYBACK_FAILED',
    `${origErr?.message || '播放失败'}（已尝试换源${detail ? `：${detail}` : ''}）`,
    { retriable: true },
  ));
  return false;
}

async function handleLoadFailure(track, err) {
  if (!track) { fail(err); return false; }
  // 0.36 手动选源锁：用户指定源失败不静默换源，直接报失败（重试/再选源在播放页）
  if (manualSourceLock && manualSourceLock.source === track.source
      && manualSourceLock.trackId === track.id) {
    fail(err);
    return false;
  }
  if (state.settings.autoFallback === false || track.source === 'demo'
      || (track.triedSources || []).length >= 4) {
    fail(err);
    return false;
  }
  const chain = ++fallbackChain;
  return attemptFallback(track, err, chain);
}

async function loadTrack(track, {
  autoplay = true, qualityCap = 0, altIndex = 0, startPosition = 0, auto = false, manual = false,
} = {}) {
  const token = ++loadToken;
  if (manual) manualSourceLock = { source: track.source, trackId: track.id };
  else if (!qualityCap && !altIndex
      && !(manualSourceLock && manualSourceLock.trackId === track.id)) {
    manualSourceLock = null; // 普通切歌解除手动锁；同曲重试保留
  }
  restoredNeedsLoad = false;
  if (!qualityCap && !altIndex) fallbackChain += 1; // 手动切歌作废进行中的换源
  // 0.46 位置权威同步：原生当前条目对齐到本次载入条目；服务此前未就绪
  // 导致队列未同步时补一次 replace 再对齐（不整份快照日常提交）
  if (nativeBridge && track.queueEntryId) {
    const r = sendQueueCommand({ type: 'setCurrent', entryId: track.queueEntryId });
    if (r?.supported && !r.accepted && player.queue.length) {
      syncReplaceQueue(true);
      sendQueueCommand({ type: 'setCurrent', entryId: track.queueEntryId });
    }
  }
  try {
    await tryLoad(track, {
      autoplay, qualityCap, altIndex, token, signal: beginResolve(), startPosition, auto,
    });
  } catch (err) {
    if (isAbortError(err) || token !== loadToken) return; // 已切歌，旧取链已取消
    // 降档/备选 host 重试走的是 qualityCap/altIndex 路径，不在这里换源；
    // 只有首试失败才进换源（原生播放错误在事件里单独处理）。
    if (qualityCap || altIndex) { fail(err); return; }
    await handleLoadFailure(track, err);
  }
}

/* 0.36 失败闭环：重试当前曲（新 loadToken，清失败态）/ 手动选源（上锁） */
export function retryCurrent() {
  if (!player.track) return;
  player.error = null;
  loadTrack(player.track).catch(fail);
}
export function manualCandidates() {
  return (player.track?.altTracks || []).filter((t) => t && t.source !== player.track.source);
}
export async function playManualSource(cand) {
  if (!cand || !player.track) return;
  const orig = player.track;
  // 0.44 手动换源仍是同一队列条目，保留原 entryId
  const persisted = queueTrack({
    ...cand,
    altTracks: [orig, ...(orig.altTracks || [])].filter((t) => t.source !== cand.source),
  }, orig.queueEntryId || newQueueEntryId());
  if (player.index >= 0 && player.index < player.queue.length) {
    player.queue[player.index] = persisted;
  }
  sendQueueCommand({
    type: 'replaceEntry', entryId: persisted.queueEntryId,
    entry: queueEntryPayload(persisted),
  });
  emitPlayer();
  await loadTrack(persisted, { manual: true });
}
export function isManualLocked() { return Boolean(manualSourceLock); }

/* ------------------------------ 队列控制 ------------------------------ */

/**
 * 队列内存形态：保留 audioUrl 供立即播放；落盘时 persistQueue 统一剥离 http 地址。
 * 0.44 每次入队生成新 queueEntryId（同曲可重复出现、互不串位）；
 * 仅换源替换当前条目时由调用方传入 preservedEntryId 沿用原条目身份。
 */
function queueTrack(t, preservedEntryId = null) {
  const p = toPersistedTrack(t);
  p.queueEntryId = preservedEntryId || newQueueEntryId();
  p.audioUrl = t.audioUrl ?? null;
  if (Array.isArray(t.altTracks)) {
    p.altTracks = t.altTracks.slice(0, 4).map((a) => ({
      ...toPersistedTrack(a), audioUrl: a.audioUrl ?? null, altTracks: null,
      queueEntryId: null, // 备选不是队列条目，不带条目身份
    }));
  }
  return p;
}

export async function playTracks(tracks, startIndex = 0) {
  if (!tracks?.length) return;
  clearSleepLatchManual(); // 手动选曲清睡眠锁存
  player.queue = tracks.map(queueTrack);
  player.index = Math.max(0, Math.min(startIndex, tracks.length - 1));
  syncReplaceQueue(true); // 用户点播新列表：replace 命令（force）
  emitPlayer();
  await loadTrack(player.queue[player.index]);
}

/* ------------------------- 队列编辑（0.9 交互） ------------------------- */

/** 下一首播放：插入到当前曲之后；无队列时直接播放 */
export async function playNext(track) {
  if (!player.queue.length || !player.track) { await playTracks([track], 0); return; }
  const entry = queueTrack(track);
  player.queue.splice(player.index + 1, 0, entry);
  sendQueueCommand({ type: 'enqueue', next: true, entry: queueEntryPayload(entry) });
  emitPlayer();
}

/** 加入队列尾部；无队列时直接播放 */
export async function enqueue(track) {
  if (!player.queue.length || !player.track) { await playTracks([track], 0); return; }
  const entry = queueTrack(track);
  player.queue.push(entry);
  sendQueueCommand({ type: 'enqueue', next: false, entry: queueEntryPayload(entry) });
  emitPlayer();
}

/** 跳到队列指定位置播放 */
export async function playQueueAt(i) {
  if (i < 0 || i >= player.queue.length) return;
  clearSleepLatchManual();
  player.index = i;
  sendQueueCommand({ type: 'setCurrent', entryId: player.queue[i].queueEntryId });
  emitPlayer();
  await loadTrack(player.queue[i]);
}

/** 拖拽排序：移动队列项，当前播放曲目跟随 */
export function moveInQueue(from, to) {
  const n = player.queue.length;
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return;
  const entryId = player.queue[from].queueEntryId;
  const [item] = player.queue.splice(from, 1);
  player.queue.splice(to, 0, item);
  if (player.index === from) player.index = to;
  else if (from < player.index && to >= player.index) player.index -= 1;
  else if (from > player.index && to <= player.index) player.index += 1;
  sendQueueCommand({ type: 'move', entryId, toIndex: to });
  emitPlayer();
}

/** 从队列移除；移除当前曲则播下一首（无则上一首，空队列停止） */
export async function removeFromQueue(i) {
  if (i < 0 || i >= player.queue.length) return;
  const wasCurrent = i === player.index;
  const entryId = player.queue[i].queueEntryId;
  player.queue.splice(i, 1);
  sendQueueCommand({ type: 'remove', entryId });
  if (!player.queue.length) {
    player.index = -1;
    player.track = null;
    restoredNeedsLoad = false;
    player.status = 'idle';
    setPhase('idle');
    manualSourceLock = null;
    player.position = 0;
    player.duration = 0;
    player.quality = '';
    if (nativeBridge) nativeBridge.pause();
    else { audio.pause(); audio.removeAttribute('src'); }
    emitPlayer();
    return;
  }
  if (i < player.index) player.index -= 1;
  if (wasCurrent) {
    player.index = Math.min(i, player.queue.length - 1);
    emitPlayer();
    await loadTrack(player.queue[player.index]);
    return;
  }
  emitPlayer();
}

/**
 * 0.46 备份导入后与 Service 权威对齐：导入队列补 entryId、写回落盘
 * 形态并 replace(force) 同步原生条目表，刷新后启动采纳同序只对齐
 * 下标，不被旧原生队列覆盖；当前载入曲目不中断（与旧导入刷新语义
 * 一致，下一首按导入队列位置走）。回滚路径不调用本函数，原生队列
 * 保持导入前状态，刷新后按原生权威对齐。
 */
export function applyImportedQueue(list, index = 0, position = 0) {
  const queue = ensureQueueEntryIds(
    (Array.isArray(list) ? list : [])
      .filter((t) => t && t.source && t.sourceId != null)
      .map(stripStoredAudioUrl),
  );
  player.queue = queue;
  player.index = queue.length
    ? Math.max(0, Math.min(Number(index) || 0, queue.length - 1)) : -1;
  player.track = queue[player.index] || null;
  player.position = Number(position) || 0;
  player.duration = player.track?.duration || 0;
  if (player.status !== 'playing' && player.status !== 'loading') {
    player.status = queue.length ? 'paused' : 'idle';
    setPhase(player.status);
    restoredNeedsLoad = queue.length > 0;
  }
  syncReplaceQueue(true);
  emitPlayer(); // persistQueue 落盘含 entryId 的导入队列
  return queue;
}

export async function playTrack(track) {
  await playTracks([track], 0);
}

export function toggle() {
  if (!player.track) return;
  if (player.status === 'playing' || player.status === 'loading') {
    if (nativeBridge) nativeBridge.pause();
    else audio.pause();
    player.status = 'paused';
    setPhase('paused');
    emitPlayer();
    return;
  }
  if (player.status === 'error') {
    retryCurrent();
    return;
  }
  if (restoredNeedsLoad) {
    // 队列恢复态：原生/音频元素尚无此曲，点播放才取链加载并跳回保存进度
    const pos = player.position;
    restoredNeedsLoad = false;
    // 起始位置随 load 下发（setMediaItem startPosition），避免 seek 时机太早被吞
    loadTrack(player.track, { startPosition: pos > 3 ? pos : 0 }).catch(fail);
    return;
  }
  if (!nativeBridge && !audio.src) {
    loadTrack(player.track);
    return;
  }
  clearSleepLatchManual(); // 手动点播放清睡眠锁存
  setPhase('buffering');
  emitPlayer();
  maybePlay().catch(fail);
}

function pickShuffleIndex() {
  const n = player.queue.length;
  if (n <= 1) return player.index;
  let next = player.index;
  while (next === player.index) next = Math.floor(Math.random() * n);
  return next;
}

export async function next({ auto = false } = {}) {
  if (!player.queue.length) return;
  // 0.46 切歌由 Service 执行（随机/循环/睡眠/不支持源委托都在原生规划）；
  // 队列未同步时补 replace 后重试一次，服务未就绪才走下方旧逻辑兜底
  if (nativeBridge) {
    let r = sendQueueCommand({ type: 'next', auto });
    if (r?.supported && !r.accepted && player.queue.length) {
      syncReplaceQueue(true);
      r = sendQueueCommand({ type: 'next', auto });
    }
    if (r?.accepted) {
      player.status = 'loading';
      setPhase('resolving');
      emitPlayer();
      return;
    }
  }
  if (!auto) clearSleepLatchManual();
  if (auto && sleepShouldStopAtEnd()) {
    // repeat one 本遍结束也停（播完当前曲语义），不 seek 重播
    player.status = 'paused';
    setPhase('paused');
    emitPlayer();
    return;
  }
  if (auto && player.repeat === 'one') {
    // 0.23 单曲循环重播 = 新一次逻辑播放：重置会话，出声时 begin 新事件
    playSession.reset();
    recordedTrackId = null;
    if (nativeBridge) nativeBridge.seekTo(0);
    else audio.currentTime = 0;
    maybePlay().catch(fail);
    return;
  }
  let nextIndex;
  if (player.shuffle) {
    nextIndex = pickShuffleIndex();
  } else {
    nextIndex = player.index + 1;
    if (nextIndex >= player.queue.length) {
      if (player.repeat === 'all') nextIndex = 0;
      else {
        player.status = 'paused';
        setPhase('paused');
        if (nativeBridge) {
          nativeBridge.pause();
          nativeBridge.seekTo(0);
        } else {
          audio.pause();
          audio.currentTime = 0;
        }
        player.position = 0;
        emitPlayer();
        return;
      }
    }
  }
  player.index = nextIndex;
  emitPlayer();
  await loadTrack(player.queue[nextIndex], { auto });
}

export async function prev() {
  clearSleepLatchManual();
  if (!player.queue.length) return;
  if (nativeBridge) {
    let r = sendQueueCommand({ type: 'prev', auto: false });
    if (r?.supported && !r.accepted && player.queue.length) {
      syncReplaceQueue(true);
      r = sendQueueCommand({ type: 'prev', auto: false });
    }
    if (r?.accepted) {
      if (player.position <= 3) {
        player.status = 'loading';
        setPhase('resolving');
        emitPlayer();
      }
      return;
    }
  }
  const currentPos = nativeBridge ? player.position : audio.currentTime;
  if (currentPos > 3) {
    if (nativeBridge) nativeBridge.seekTo(0);
    else audio.currentTime = 0;
    player.position = 0;
    return;
  }
  let prevIndex = player.index - 1;
  if (prevIndex < 0) prevIndex = player.repeat === 'all' ? player.queue.length - 1 : 0;
  player.index = prevIndex;
  emitPlayer();
  await loadTrack(player.queue[prevIndex]);
}

export function seekRatio(ratio) {
  const r = Math.max(0, Math.min(1, ratio));
  if (nativeBridge) {
    if (!player.duration) return;
    nativeBridge.seekTo(Math.round(r * player.duration * 1000));
    player.position = r * player.duration;
    calibratePosition(player.position);
    emit('player:time', { position: player.position, duration: player.duration });
    return;
  }
  if (!player.duration || !Number.isFinite(audio.duration)) return;
  audio.currentTime = r * audio.duration;
}

export function setVolume(value) {
  const v = Math.max(0, Math.min(1, value));
  // 0.20 T3：只下发用户基值，渐弱中拖动按比例变化不跳变
  if (nativeBridge) nativeBridge.setVolume(player.muted && v === 0 ? 0 : v);
  else audio.volume = v;
  player.volume = v;
  if (v > 0 && player.muted) {
    if (!nativeBridge) audio.muted = false;
    player.muted = false;
  }
  updateSettings({ volume: v, muted: player.muted });
  emit('player');
}

export function toggleMute() {
  player.muted = !player.muted;
  // 取消静音恢复的是基值，实际音量仍乘渐弱系数，不跳变
  if (nativeBridge) nativeBridge.setVolume(player.muted ? 0 : player.volume);
  else audio.muted = player.muted;
  updateSettings({ muted: player.muted });
  emit('player');
}

export function toggleShuffle() {
  player.shuffle = !player.shuffle;
  updateSettings({ shuffle: player.shuffle });
  syncNativeMode();
  emitPlayer();
  emit('toast', { type: 'info', message: player.shuffle ? '已开启随机播放' : '已关闭随机播放' });
}

export function cycleRepeat() {
  const order = ['off', 'all', 'one'];
  player.repeat = order[(order.indexOf(player.repeat) + 1) % order.length];
  updateSettings({ repeat: player.repeat });
  syncNativeMode();
  emitPlayer();
  const labels = { off: '循环关闭', all: '列表循环', one: '单曲循环' };
  emit('toast', { type: 'info', message: labels[player.repeat] });
}

/* ------------------------------ 音频事件 ------------------------------ */

audio.addEventListener('loadedmetadata', () => {
  if (Number.isFinite(audio.duration)) {
    player.duration = audio.duration;
    emitPlayer();
    maybeValidateIntegrity(audio.duration, false);
  }
});

audio.addEventListener('timeupdate', () => {
  player.position = audio.currentTime;
  emit('player:time', { position: player.position, duration: player.duration });
  maybePersistPosition();
  maybePrefetchNext();
});

audio.addEventListener('playing', () => {
  if (audio.dataset.loadToken && Number(audio.dataset.loadToken) !== loadToken) return;
  player.status = 'playing';
  setPhase('playing');
  manualSourceLock = null;
  player.error = null;
  emitPlayer();
  recordPlaying(player.track);
});

audio.addEventListener('pause', () => {
  if (player.status === 'error' || player.status === 'loading' || audio.ended) return;
  player.status = 'paused';
  setPhase('paused');
  emitPlayer();
});

audio.addEventListener('waiting', () => {
  if (audio.dataset.loadToken && Number(audio.dataset.loadToken) !== loadToken) return;
  if (player.status === 'playing' || player.status === 'loading') {
    if (player.status === 'playing') player.status = 'loading';
    setPhase('buffering');
    emitPlayer();
  }
});

audio.addEventListener('ended', () => {
  if (maybeValidateIntegrity(player.duration, true)) return;
  next({ auto: true }).catch(fail);
});

audio.addEventListener('error', () => {
  clearResolveCache(player.track);
  if (!audio.src || loadToken === 0 || !player.track) return;
  const [code, message] = MEDIA_ERRORS[audio.error?.code] ?? ['MEDIA_ERROR', '音频播放出错'];
  const err = new AppError(code, message, { retriable: true });
  handleLoadFailure(player.track, err).catch(() => fail(err));
});

/* ---------------- 队列持久化与恢复（0.15） ----------------
 * 队列元数据（不含 http 播放地址）+ 当前下标 + 进度落 localStorage；
 * 进程被杀/WebView 重建后恢复为暂停态，不自动出声，用户点播放才取链。
 * 原生层仍在播同一曲时（Activity 重建），经 sync 事件/getState 对齐
 * 下标/进度/播放态，避免 JS 与原生状态分裂。 */
let restoredNeedsLoad = false;
let lastQueuePersistJson = '';
let lastPersistedPositionBucket = -1;

function persistQueue() {
  try {
    // 0.44 窗口语义：内存队列全量；落盘最多 300 条，取当前曲附近窗口
    // （start=max(0,min(index-50,len-300))）；落盘 index 为窗口内下标；
    // 恢复后队列即该窗口，窗口外条目不再回来。见 queue-entry.js。
    const { queue, index } = persistedQueueWindow(player.queue, player.index);
    const data = {
      queue: queue.map((t) => ({ ...toPersistedTrack(t), queueEntryId: t.queueEntryId ?? null })),
      index,
      position: Math.floor(player.position || 0),
      savedAt: Date.now(),
    };
    const json = JSON.stringify(data);
    if (json === lastQueuePersistJson) return;
    lastQueuePersistJson = json;
    storage.write('queue', data);
  } catch { /* 存储配额等失败不阻断播放 */ }
}

function maybePersistPosition() {
  const bucket = Math.floor((player.position || 0) / 5);
  if (bucket === lastPersistedPositionBucket) return;
  lastPersistedPositionBucket = bucket;
  persistQueue();
}

function restoreQueue() {
  try {
    const data = storage.read('queue', null);
    if (!data || !Array.isArray(data.queue) || !data.queue.length) return;
    // 0.44 旧队列无 entryId 或 entryId 重复：补齐/修复，重复曲目各有身份
    const queue = ensureQueueEntryIds(data.queue
      .filter((t) => t && t.source && t.sourceId != null)
      .map(stripStoredAudioUrl));
    if (!queue.length) return;
    player.queue = queue;
    player.index = Math.max(0, Math.min(Number(data.index) || 0, queue.length - 1));
    player.track = queue[player.index];
    player.status = 'paused'; // 恢复不自动出声
    setPhase('paused');
    player.duration = player.track.duration || 0;
    const pos = Number(data.position) || 0;
    player.position = player.duration > 0
      ? Math.min(pos, Math.max(0, player.duration - 1)) : pos;
    restoredNeedsLoad = true;
    emitPlayer(); // 同时把剥离后的队列写回（清旧存量 http 地址）
  } catch { /* 恢复失败保持空队列，不阻断启动 */ }
}

/** 原生播放状态对齐：原生在播队列内曲目时，JS 下标/进度/状态跟随原生。 */
function alignNativeState(ev) {
  if (!ev?.hasItem || !ev.mediaId) return;
  const idx = findQueueEntryIndex(player.queue, ev.mediaId, player.index); // 0.44 entryId 精确对齐，旧 mediaId 优先当前下标
  if (idx < 0) return; // 原生在播队列外曲目：不打扰，用户点播时重新 load 对齐
  player.index = idx;
  player.track = player.queue[idx];
  if (Number.isFinite(ev.duration) && ev.duration > 0) player.duration = ev.duration;
  if (Number.isFinite(ev.position)) player.position = ev.position;
  player.status = ev.playing ? 'playing' : 'paused';
  setPhase(ev.playing ? 'playing' : 'paused');
  player.error = null;
  restoredNeedsLoad = false;
  if (ev.playing) recordPlaying(player.track);
  emitPlayer();
}

/**
 * 0.46 启动冲突闭环：原生已有载入曲目时位置权威在原生，JS 采纳原生
 * 条目表/下标/进度对齐渲染，绝不用恢复队列覆盖正在播的队列；
 * 原生无载入曲目时才把 JS 恢复队列 replace（非 force）同步过去。
 * 服务未就绪（controller 未连）时有限重试，用户已开始播放则放弃。
 */
let startupQueueIds = null; // 首次同步时（restoreQueue 之后）快照
function adoptNativeQueueState(st) {
  const adoption = nativeQueueAdoption(player.queue, st);
  if (!adoption.adopt) return false;
  if (!adoption.sameOrder) player.queue = tracksFromNativeEntries(st.entries);
  const idx = findQueueEntryIndex(
    player.queue, st.mediaId || st.currentEntryId, st.index,
  );
  if (idx >= 0) {
    player.index = idx;
    player.track = player.queue[idx];
  }
  if (Number.isFinite(st.position)) player.position = st.position;
  if (Number.isFinite(st.duration) && st.duration > 0) player.duration = st.duration;
  player.status = st.playing ? 'playing' : 'paused';
  setPhase(st.playing ? 'playing' : 'paused');
  player.error = null;
  restoredNeedsLoad = false;
  nativeQueueActive = true;
  if (st.playing) recordPlaying(player.track);
  emitPlayer();
  return true;
}
function syncNativeQueueOnStartup(attempt = 0) {
  if (!nativeBridge?.queueCommand) return;
  if (startupQueueIds === null) {
    startupQueueIds = player.queue.map((t) => t.queueEntryId).join(',');
  }
  if (player.status === 'playing' || player.status === 'loading') return;
  if (attempt > 0
      && player.queue.map((t) => t.queueEntryId).join(',') !== startupQueueIds) return;
  let st = null;
  try { st = JSON.parse(nativeBridge.queueState()); } catch { /* 重试 */ }
  if (!st?.supported) {
    if (attempt < 10) setTimeout(() => syncNativeQueueOnStartup(attempt + 1), 500);
    return;
  }
  nativeQueueActive = true;
  if (adoptNativeQueueState(st)) return;
  if (!player.queue.length && st.entries?.length) {
    // Service 有持久化队列而 JS 无恢复队列：采纳为恢复态（暂停待载入），
    // 不用空队列覆盖原生；Service 空时才走下方 replace/restoredNeedsLoad
    player.queue = tracksFromNativeEntries(st.entries);
    player.index = Math.max(0, Math.min(st.index || 0, player.queue.length - 1));
    player.track = player.queue[player.index];
    player.status = 'paused';
    setPhase('paused');
    player.duration = player.track?.duration || 0;
    restoredNeedsLoad = true;
    emitPlayer();
    return;
  }
  const r = syncReplaceQueue(false);
  if (r?.adopted && r.state) {
    adoptNativeQueueState(r.state);
  } else if (r?.state && player.queue.length
      && Number.isFinite(r.state.index) && r.state.index >= 0) {
    // 条目一致时原生下标权威（恢复窗口 index 可能与原生持久化不同）
    player.index = Math.min(r.state.index, player.queue.length - 1);
    player.track = player.queue[player.index];
    emitPlayer();
  }
}

restoreQueue();
if (nativeBridge?.getState) {
  try {
    const st = JSON.parse(nativeBridge.getState());
    if (!adoptNativeQueueState(st.queue)) alignNativeState(st);
    if (Number.isFinite(st.speed)) player.speed = st.speed;
    player.speedSupported = Boolean(st.speedSupported);
  } catch { /* 忽略 */ }
}
syncNativeQueueOnStartup();
// 0.20：恢复上次倍速（探测不可用时 setSpeed 如实提示并保持实际值）
if (nativeBridge && player.speed !== 1) {
  setTimeout(() => setSpeed(player.speed), 800);
}

/* --------------------------- Media Session --------------------------- */

if ('mediaSession' in navigator) {
  const sync = () => {
    if (!player.track) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: player.track.title,
      artist: player.track.artist,
      album: player.track.album || '',
      artwork: player.track.artwork ? [{ src: upgradeArtworkUrl(player.track.artwork), sizes: '480x480' }] : [],
    });
  };
  emitPlayerHooks.push(sync);
  navigator.mediaSession.setActionHandler('play', () => toggle());
  navigator.mediaSession.setActionHandler('pause', () => toggle());
  navigator.mediaSession.setActionHandler('previoustrack', () => prev());
  navigator.mediaSession.setActionHandler('nexttrack', () => next());
}
