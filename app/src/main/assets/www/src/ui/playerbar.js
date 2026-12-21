import { on } from '../core/bus.js';
import {
  player, toggle, next, prev, seekRatio, setVolume, toggleMute, toggleShuffle, cycleRepeat,
  extrapolatedPosition, getSleepState, setSleepTimer, cancelSleepTimer, extendSleepTimer, setSpeed,
  PHASE_LABELS, retryCurrent, manualCandidates, playManualSource,
} from '../core/player.js';
import { state, updateSettings } from '../core/state.js';
import {
  parseLrc, alignTranslation, activeLyricIndex, lyricFontPx, LYRIC_FONT_PX,
  clampOffsetMs, effectiveOffsetMs, lyricOffsetKey, SPEED_STEPS,
  LYRIC_OFFSET_DEFAULT_MS,
} from '../core/daily.js';
import { parseWordLyric, wordLyricMatchesDuration } from '../core/wordlyric.js';
import { openModal, promptDialog, toast } from './modals.js';
import { isFavorite, toggleFavorite } from '../core/library.js';
import { escapeHtml, formatTime, upgradeArtworkUrl } from '../core/utils.js';
import { coverHtml } from './render.js';
import { getSource, sourceName } from '../sources/index.js';
import { buzz } from '../core/haptics.js';

const $ = (id) => document.getElementById(id);

let seeking = false;
let lastCoverId = null;

/* ---------------- 歌词（QQ/网易云内置接口，插件源走 getLyric） ---------------- */
// 0.17.1：歌词缓存 LRU 上限（条数），长时间播放不无限涨 JS 堆
const LYRIC_CACHE_MAX = 60;
const lyricCache = new Map(); // trackId -> [{time,text}] | null
function lyricCacheGet(id) {
  if (!lyricCache.has(id)) return undefined;
  const v = lyricCache.get(id);
  lyricCache.delete(id);
  lyricCache.set(id, v); // 命中刷新为最近使用
  return v;
}
function lyricCacheSet(id, v) {
  lyricCache.delete(id);
  lyricCache.set(id, v);
  while (lyricCache.size > LYRIC_CACHE_MAX) {
    lyricCache.delete(lyricCache.keys().next().value);
  }
}
let lyricTrackId = null;
let lyricLines = [];
let lyricActive = -1;

let lyricPlain = [];
let lyricFollowPauseUntil = 0; // 0.47 手动滚动暂停跟随截止时间
let lyricScrollRaf = 0;
let lyricHasTrans = false;

function currentLyricOffsetMs() {
  const trackMs = player.track
    ? (state.settings.lyricOffsets || {})[lyricOffsetKey(player.track)] : undefined;
  return effectiveOffsetMs(state.settings.lyricOffsetMs, trackMs);
}

function applyLyricFont() {
  const box = $('sheetLyrics');
  if (box) box.style.setProperty('--lyric-px', `${lyricFontPx(state.settings.lyricFontIndex)}px`);
}

function renderLyrics(data, emptyText) {
  const box = $('sheetLyrics');
  if (!box) return;
  applyLyricFont();
  const lines = data?.lines || [];
  lyricLines = lines;
  lyricPlain = data?.plain || [];
  lyricHasTrans = lines.some((l) => l.trans);
  lyricActive = -1;
  const bilingual = state.settings.lyricBilingual !== false;
  const plainHtml = lyricPlain.map((t) =>
    `<div class="lyric-plain">${escapeHtml(t)}</div>`).join('');
  const linesHtml = lines.map((l, i) => {
    // 0.21 逐字行：每字一个 span，扫光由 rAF 更新 --p / done 类
    const body = l.words?.length
      ? l.words.map((w) => `<span class="lyric-w">${escapeHtml(w.text)}</span>`).join('')
      : `<span class="lyric-fill">${escapeHtml(l.text)}</span>`;
    return `<div class="lyric-line${l.words?.length ? ' word' : ''}" data-i="${i}">${body}` +
      (bilingual && l.trans
        ? `<span class="lyric-trans">${escapeHtml(l.trans)}</span>` : '') +
      '</div>';
  }).join('');
  box.innerHTML = (plainHtml || linesHtml)
    ? plainHtml + linesHtml
    : `<div class="lyric-empty">${escapeHtml(emptyText || '暂无歌词')}</div>`;
  box.scrollTop = 0;
  lyricFollowPauseUntil = 0;
  syncLyric(extrapolatedPosition(), true);
  ensureWordSweep();
}

async function loadLyrics(track) {
  lyricTrackId = track?.id || null;
  if (!track) { renderLyrics(null, '暂无歌词'); return; }
  const cachedLyrics = lyricCacheGet(track.id);
  if (cachedLyrics !== undefined) {
    renderLyrics(cachedLyrics, '该曲目暂无歌词');
    return;
  }
  renderLyrics(null, '歌词加载中…');
  try {
    const src = getSource(track.source);
    const got = src?.getLyric ? await src.getLyric(track) : null;
    // 0.20：getLyric 返回 {lrc,tlyric}（旧字符串兼容）；翻译同响应对齐
    const lrcText = typeof got === 'string' ? got : (got?.lrc || '');
    const transText = typeof got === 'string' ? '' : (got?.tlyric || '');
    const parsed = parseLrc(lrcText);
    const transParsed = parseLrc(transText);
    // 0.21 逐字：真实字时间才用；覆盖行数过少或版本不匹配则降级行级
    const wordParsed = parseWordLyric(typeof got === 'string' ? '' : (got?.word || ''));
    const useWord = wordParsed.wordLines >= 3 &&
      wordLyricMatchesDuration(wordParsed.lines, track.duration || player.duration);
    const baseLines = useWord ? wordParsed.lines : parsed.lines;
    const data = {
      lines: alignTranslation(baseLines, transParsed.lines),
      plain: useWord ? [] : parsed.plain,
      word: useWord,
    };
    const has = data.lines.length || data.plain.length;
    lyricCacheSet(track.id, has ? data : null);
    if (lyricTrackId === track.id) renderLyrics(has ? data : null, '该曲目暂无歌词');
  } catch {
    // 失败不缓存为「暂无歌词」，下次切回可重试
    if (lyricTrackId === track.id) renderLyrics(null, '歌词获取失败');
  }
}

function animateLyricScroll(box, target) {
  cancelAnimationFrame(lyricScrollRaf);
  const from = box.scrollTop;
  const delta = target - from;
  if (Math.abs(delta) < 1) return;
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / 450);
    box.scrollTop = from + delta * (1 - Math.pow(1 - p, 3)); // easeOutCubic
    if (p < 1) lyricScrollRaf = requestAnimationFrame(step);
  };
  lyricScrollRaf = requestAnimationFrame(step);
}

function syncLyric(position, force = false) {
  if (!lyricLines.length) return;
  const idx = activeLyricIndex(lyricLines, position, currentLyricOffsetMs() / 1000);
  const box = $('sheetLyrics');
  if (!box) return;
  if (idx === lyricActive && !force) return;
  lyricActive = idx;
  box.querySelectorAll('.lyric-line').forEach((el, i) => {
    el.classList.toggle('on', i === idx);
    el.classList.toggle('sung', i < idx);
    const d = Math.abs(i - idx);
    el.style.opacity = i === idx ? '1'
      : i < idx ? String(Math.max(0.18, 0.55 - d * 0.14))
        : String(Math.max(0.22, 1 - d * 0.22));
  });
  const active = box.querySelector('.lyric-line.on');
  if (active && (force || Date.now() >= lyricFollowPauseUntil)) {
    // 0.47 锚点 42%：滚动公式与 .sheet-lyrics padding 同批调整
    const target = Math.max(0, active.offsetTop - box.clientHeight * 0.42 + active.clientHeight / 2);
    if (force) { cancelAnimationFrame(lyricScrollRaf); box.scrollTop = target; }
    else animateLyricScroll(box, target);
  }
}

/* ---- 0.21 逐字扫光：rAF 只更新活动行字 span 的 --p/done ---- */
let wordRaf = 0;
function wordSweep() {
  wordRaf = 0;
  if (player.status !== 'playing' || document.hidden) return;
  const pos = extrapolatedPosition() + currentLyricOffsetMs() / 1000;
  syncLyric(extrapolatedPosition());
  const line = lyricLines[lyricActive];
  if (line && !line.words?.length) {
    // 0.47 行级填充：按本行起止连续推进 --p（QQ 行级不伪造逐字，只做行内填充）
    const box = $('sheetLyrics');
    const fill = box?.querySelector(`.lyric-line[data-i="${lyricActive}"] .lyric-fill`);
    if (fill) {
      const nextT = lyricLines[lyricActive + 1]?.time ?? (player.duration || line.time + 4);
      const span = Math.max(0.1, nextT - line.time);
      fill.style.setProperty('--p', String(Math.max(0, Math.min(1, (pos - line.time) / span))));
    }
  }
  if (line?.words?.length) {
    const box = $('sheetLyrics');
    const el = box?.querySelector(`.lyric-line[data-i="${lyricActive}"]`);
    const spans = el?.querySelectorAll('.lyric-w');
    if (spans && spans.length === line.words.length) {
      line.words.forEach((w, i) => {
        const span = spans[i];
        if (pos >= w.start + w.dur) {
          if (!span.classList.contains('done')) {
            span.classList.add('done');
            span.style.removeProperty('--p');
          }
        } else if (pos >= w.start) {
          span.classList.remove('done');
          span.style.setProperty('--p',
            String(w.dur > 0 ? Math.min(1, (pos - w.start) / w.dur) : 1));
        } else {
          span.classList.remove('done');
          span.style.removeProperty('--p');
        }
      });
    }
  }
  wordRaf = requestAnimationFrame(wordSweep);
}
function ensureWordSweep() {
  if (!wordRaf && lyricLines.length) {
    wordRaf = requestAnimationFrame(wordSweep);
  }
}

/* ---- 0.20 睡眠 / 倍速 / 歌词设置弹窗 ---- */

function sleepLabel(st) {
  if (!st?.supported) return '睡眠定时';
  if (st.latch) return '睡眠 · 已停止';
  if (st.mode === 'timer') {
    const mins = Math.max(1, Math.ceil((st.remainingMs || 0) / 60000));
    return `睡眠 · 剩${mins}分钟`;
  }
  if (st.mode === 'endTrack') return '睡眠 · 播完当前曲';
  if (st.mode === 'endQueue') return '睡眠 · 播完队列';
  return '睡眠定时';
}

function refreshDailyButtons() {
  // 睡眠入口在「我的→播放」设置（ning 修正：播放页不放睡眠按钮），
  // 这里只每秒刷新设置页的倒计时文案（元素存在时）。
  const sleepStatus = $('sleepStatus');
  if (sleepStatus) {
    const st = getSleepState();
    sleepStatus.textContent = window.SonicNative
      ? (st.mode && st.mode !== 'off' || st.latch ? sleepLabel(st) : '未开启')
      : '仅 App 内可用';
  }
  const speedBtn = $('sheetSpeed');
  if (speedBtn) {
    speedBtn.textContent = window.SonicNative
      ? `倍速 ${player.speed}x` : '倍速 · 仅 App 内可用';
    speedBtn.classList.toggle('is-on', player.speed !== 1);
  }
}

export function openSleepModal() {
  if (!window.SonicNative) { toast('睡眠定时仅 App 内可用', 'warn'); return; }
  const st = getSleepState();
  const active = st.mode && st.mode !== 'off';
  openModal(`
    <div class="modal-body">
      <h2 class="modal-title">睡眠定时</h2>
      <p class="daily-note">${active || st.latch ? `当前：${escapeHtml(sleepLabel(st))}。` : '到时音量渐弱后暂停，不会自动切歌。'}
      「播完队列」指当前播放顺序最后一首且循环关闭时停止；单曲循环下「播完当前曲」在本遍结束停止。</p>
      <div class="daily-grid" role="group" aria-label="睡眠定时选项">
        <button type="button" class="chip" data-sleep="15">15 分钟</button>
        <button type="button" class="chip" data-sleep="30">30 分钟</button>
        <button type="button" class="chip" data-sleep="60">60 分钟</button>
        <button type="button" class="chip" data-sleep="custom">自定义分钟</button>
        <button type="button" class="chip" data-sleep="endTrack">播完当前曲</button>
        <button type="button" class="chip" data-sleep="endQueue">播完队列</button>
      </div>
      ${st.mode === 'timer' ? '<div class="daily-grid"><button type="button" class="chip" data-sleep="extend">延长 10 分钟</button></div>' : ''}
      <div class="modal-actions">
        ${active || st.latch ? '<button type="button" class="btn ghost" data-sleep="cancel">取消定时</button>' : ''}
        <button type="button" class="btn ghost" data-act="modal-close">关闭</button>
      </div>
    </div>`, {
    onMount: (modal, close) => {
      modal.querySelectorAll('[data-sleep]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const v = btn.dataset.sleep;
          if (v === 'cancel') {
            cancelSleepTimer();
            toast('睡眠定时已取消', 'success');
          } else if (v === 'extend') {
            extendSleepTimer(10);
            toast('已延长 10 分钟', 'success');
          } else if (v === 'custom') {
            close();
            const text = await promptDialog({
              title: '自定义睡眠定时', label: '分钟数（1–1440）', confirmText: '开始', maxLength: 4,
            });
            const mins = Number.parseInt(text, 10);
            if (!Number.isFinite(mins) || mins < 1 || mins > 1440) {
              if (text != null) toast('请输入 1–1440 的分钟数', 'error');
              return;
            }
            setSleepTimer('timer', mins);
            toast(`睡眠定时 ${mins} 分钟`, 'success');
            refreshDailyButtons();
            return;
          } else if (v === 'endTrack' || v === 'endQueue') {
            if (v === 'endQueue' && player.repeat !== 'off') {
              toast('循环开启时队列不会结束，请先关闭循环或选「播完当前曲」', 'warn');
            }
            setSleepTimer(v, 0);
            toast(v === 'endTrack' ? '播完当前曲后停止' : '播完队列后停止', 'success');
          } else {
            setSleepTimer('timer', Number(v));
            toast(`睡眠定时 ${v} 分钟`, 'success');
          }
          refreshDailyButtons();
          close();
        });
      });
    },
  });
}

function openSpeedModal() {
  if (!window.SonicNative) { toast('倍速仅 App 内可用，网页版不支持', 'warn'); return; }
  openModal(`
    <div class="modal-body">
      <h2 class="modal-title">播放倍速</h2>
      <p class="daily-note">当前实际倍速 ${player.speed}x。切歌保持倍速，歌词按倍速同步。</p>
      <div class="daily-grid" role="group" aria-label="倍速档位">
        ${SPEED_STEPS.map((sp) =>
          `<button type="button" class="chip ${player.speed === sp ? 'on' : ''}" data-speed="${sp}">${sp}x</button>`).join('')}
      </div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-act="modal-close">关闭</button>
      </div>
    </div>`, {
    onMount: (modal, close) => {
      modal.querySelectorAll('[data-speed]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const st = setSpeed(Number(btn.dataset.speed));
          if (st.supported) toast(`倍速 ${st.speed}x`, 'success');
          refreshDailyButtons();
          close();
        });
      });
    },
  });
}

function openLyricSettings() {
  const trackKey = player.track ? lyricOffsetKey(player.track) : '';
  const trackMs = trackKey ? ((state.settings.lyricOffsets || {})[trackKey] || 0) : 0;
  openModal(`
    <div class="modal-body">
      <h2 class="modal-title">歌词显示设置</h2>
      <div>
        <p class="modal-label">字号</p>
        <div class="daily-grid" role="group" aria-label="歌词字号">
          ${LYRIC_FONT_PX.map((px, i) =>
            `<button type="button" class="chip ${state.settings.lyricFontIndex === i ? 'on' : ''}" data-font="${i}">${px}px</button>`).join('')}
        </div>
      </div>
      <div class="daily-row">
        <span>双语歌词${lyricHasTrans ? '' : '（本曲无翻译）'}</span>
        <button type="button" class="chip ${state.settings.lyricBilingual !== false ? 'on' : ''}" data-lyric="bilingual" aria-pressed="${state.settings.lyricBilingual !== false}">${state.settings.lyricBilingual !== false ? '开' : '关'}</button>
      </div>
      <div class="daily-row">
        <span>全局偏移</span>
        <span>
          <button type="button" class="chip" data-lyric="global-minus" aria-label="全局偏移减 100 毫秒">−100ms</button>
          <span class="daily-val" data-val="global">${state.settings.lyricOffsetMs ?? LYRIC_OFFSET_DEFAULT_MS}ms</span>
          <button type="button" class="chip" data-lyric="global-plus" aria-label="全局偏移加 100 毫秒">+100ms</button>
        </span>
      </div>
      <div class="daily-row">
        <span>本曲偏移（换源沿用）</span>
        <span>
          <button type="button" class="chip" data-lyric="track-minus" aria-label="本曲偏移减 100 毫秒">−100ms</button>
          <span class="daily-val" data-val="track">${trackMs}ms</span>
          <button type="button" class="chip" data-lyric="track-plus" aria-label="本曲偏移加 100 毫秒">+100ms</button>
        </span>
      </div>
      <p class="daily-note">正偏移 = 歌词提前高亮。全局默认 +200ms 含原有同步基线；有效偏移 = 全局 + 本曲，范围 ±5000ms。</p>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-lyric="reset">恢复默认</button>
        <button type="button" class="btn ghost" data-act="modal-close">完成</button>
      </div>
    </div>`, {
    onMount: (modal) => {
      const rerender = () => {
        const cached = player.track ? lyricCacheGet(player.track.id) : undefined;
        if (cached) renderLyrics(cached, '该曲目暂无歌词');
        else applyLyricFont();
        lyricActive = -2;
        syncLyric(extrapolatedPosition());
      };
      modal.querySelectorAll('[data-font]').forEach((btn) => {
        btn.addEventListener('click', () => {
          updateSettings({ lyricFontIndex: Number(btn.dataset.font) });
          modal.querySelectorAll('[data-font]').forEach((b) =>
            b.classList.toggle('on', b === btn));
          applyLyricFont();
        });
      });
      modal.querySelectorAll('[data-lyric]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const act = btn.dataset.lyric;
          if (act === 'bilingual') {
            const on = state.settings.lyricBilingual === false;
            updateSettings({ lyricBilingual: on });
            btn.textContent = on ? '开' : '关';
            btn.classList.toggle('on', on);
            btn.setAttribute('aria-pressed', String(on));
            rerender();
          } else if (act.startsWith('global-')) {
            const delta = act.endsWith('plus') ? 100 : -100;
            const v = clampOffsetMs((state.settings.lyricOffsetMs ?? LYRIC_OFFSET_DEFAULT_MS) + delta);
            updateSettings({ lyricOffsetMs: v });
            modal.querySelector('[data-val="global"]').textContent = `${v}ms`;
            lyricActive = -2; syncLyric(extrapolatedPosition());
          } else if (act.startsWith('track-')) {
            if (!trackKey) { toast('先播放一首歌再设本曲偏移', 'warn'); return; }
            const delta = act.endsWith('plus') ? 100 : -100;
            const offsets = { ...(state.settings.lyricOffsets || {}) };
            const v = clampOffsetMs((offsets[trackKey] || 0) + delta);
            if (v === 0) delete offsets[trackKey]; else offsets[trackKey] = v;
            // 上限 200 首，超出删最旧键
            const keys = Object.keys(offsets);
            if (keys.length > 200) keys.slice(0, keys.length - 200).forEach((k) => delete offsets[k]);
            updateSettings({ lyricOffsets: offsets });
            modal.querySelector('[data-val="track"]').textContent = `${v}ms`;
            lyricActive = -2; syncLyric(extrapolatedPosition());
          } else if (act === 'reset') {
            const offsets = { ...(state.settings.lyricOffsets || {}) };
            if (trackKey) delete offsets[trackKey];
            updateSettings({
              lyricFontIndex: 1, lyricOffsetMs: LYRIC_OFFSET_DEFAULT_MS,
              lyricBilingual: true, lyricOffsets: offsets,
            });
            modal.querySelector('[data-val="global"]').textContent = `${LYRIC_OFFSET_DEFAULT_MS}ms`;
            modal.querySelector('[data-val="track"]').textContent = '0ms';
            rerender();
            toast('歌词设置已恢复默认', 'success');
          }
        });
      });
    },
  });
}

/* 伪波形进度（0.9，Namida 式）：由曲目 id 稳定派生柱高，不解码音频 */
function buildWaveform(track) {
  const wave = $('sheetWave');
  if (!wave) return;
  let seed = 0;
  const id = track?.id || 'sonic';
  for (let i = 0; i < id.length; i++) seed = (seed * 31 + id.charCodeAt(i)) >>> 0;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const bars = Array.from({ length: 56 }, (_, i) => {
    const env = 0.45 + 0.55 * Math.sin((i / 55) * Math.PI); // 中段更高，像真实波形包络
    const h = Math.round((0.22 + rand() * 0.78 * env) * 100);
    return `<i style="height:${h}%"></i>`;
  }).join('');
  wave.querySelectorAll('.wave-bars').forEach((el) => { el.innerHTML = bars; });
  wave.style.setProperty('--wave-pct', '0%');
}

function setRangeFill(el) {
  const min = Number(el.min) || 0;
  const max = Number(el.max) || 100;
  const pct = ((Number(el.value) - min) / (max - min)) * 100;
  el.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
}

const LOADING_PHASES = new Set(['resolving', 'switching', 'buffering']);
function playButtons() {
  // 0.36：只有真实 playing 才显示暂停图标；取链/换源/缓冲显示加载态
  const playing = player.phase === 'playing';
  const loading = LOADING_PHASES.has(player.phase);
  document.querySelectorAll('.play-btn').forEach((btn) => {
    btn.classList.toggle('is-loading', loading);
    btn.querySelector('.play-icon')?.toggleAttribute('hidden', playing || loading);
    btn.querySelector('.pause-icon')?.toggleAttribute('hidden', !playing);
    btn.setAttribute('aria-label', loading ? (PHASE_LABELS[player.phase] || '加载中') : playing ? '暂停' : '播放');
  });
}

function renderPhase() {
  const label = PHASE_LABELS[player.phase] || '';
  const pb = $('pbPhase');
  if (pb) {
    // 迷你条只在非播放阶段显示，避免日常 clutter；失败显示原因摘要
    const show = player.track && !['playing', 'idle'].includes(player.phase);
    pb.hidden = !show;
    pb.textContent = show
      ? (player.phase === 'failed' && player.error ? `${label}：${player.error.reason || player.error.message}` : label)
      : '';
    pb.classList.toggle('is-failed', player.phase === 'failed');
  }
  const sp = $('sheetPhase');
  if (sp) {
    sp.hidden = !player.track || player.phase === 'idle';
    sp.textContent = player.phase === 'failed' && player.error
      ? `${label}：${player.error.reason || player.error.message}${player.error.action ? `。${player.error.action}` : ''}`
      : label;
    sp.classList.toggle('is-failed', player.phase === 'failed');
  }
  const failBox = $('sheetFail');
  if (failBox) {
    const failed = player.phase === 'failed' && player.track;
    failBox.hidden = !failed;
    if (failed) {
      const alts = manualCandidates();
      failBox.innerHTML = '<button type="button" class="fail-act" data-fail="retry">重试</button>' +
        alts.map((a, i) => `<button type="button" class="fail-act" data-fail="alt" data-i="${i}">换${escapeHtml(sourceName(a.source))}源${a.access === 'preview' ? '（试听）' : ''}</button>`).join('');
    } else {
      failBox.innerHTML = '';
    }
  }
}

function renderState() {
  const t = player.track;

  $('pbTitle').textContent = t ? t.title : '未在播放';
  $('pbArtist').textContent = t ? t.artist : '选择一首歌曲开始';

  if (t && lastCoverId !== t.id) {
    lastCoverId = t.id;
    const cover = coverHtml(t, 'pb-cover-inner');
    $('pbCover').innerHTML = cover;
    $('sheetArt').innerHTML = `<div class="sheet-art-inner">${cover}</div>`;
    applyArtworkTheme(t);
    buildWaveform(t);
    $('sheetTitle').textContent = t.title;
    $('sheetArtist').textContent = `${t.artist}${t.album ? ` · ${t.album}` : ''}`;
    loadLyrics(t);
  } else if (!t) {
    applyArtworkTheme(null);
    $('pbCover').innerHTML = '';
    $('sheetArt').innerHTML = '';
    $('sheetTitle').textContent = '未在播放';
    $('sheetArtist').textContent = '—';
    lastCoverId = null;
    loadLyrics(null);
  }

  // 0.8：播放页封面取色氛围背景（见 applyArtworkTheme）
  const srcBox = $('sheetSource');
  if (srcBox) {
    // 0.17.1：来源名/音质可能来自插件元数据，进 innerHTML 前必须转义
    srcBox.innerHTML = t
      ? `<span class="badge">${escapeHtml(sourceName(t.source))}</span>` +
        (player.quality ? `<span class="badge">${escapeHtml(player.quality)}</span>` : '')
      : '';
  }

  // 0.19 播放页音效轻量入口：读原生实际状态（2s 缓存防频繁桥调用）
  const eqBtn = $('sheetEq');
  if (eqBtn && Date.now() - (eqBtn._eqAt || 0) > 2000) {
    eqBtn._eqAt = Date.now();
    // N5：无原生桥（网页版）如实显示仅 App 内可用
    let label = window.SonicNative ? '音效 · 未知' : '音效 · 仅 App 内可用';
    try {
      const eq = JSON.parse(window.SonicNative?.eqState?.() || 'null');
      if (eq && !eq.supported) label = '音效 · 不支持';
      else if (eq && !eq.hasControl && eq.attached) label = '音效 · 控制权丢失';
      else if (eq) label = eq.enabled ? `音效 · 已启用 · ${eq.preset || '平直'}` : '音效 · 已关闭';
    } catch { /* 保持未知 */ }
    eqBtn.textContent = label;
  }
  refreshDailyButtons();

  playButtons();
  renderPhase();

  const fav = t ? isFavorite(t) : false;
  $('pbFav').classList.toggle('is-fav', fav);
  $('pbFav').style.opacity = t ? '1' : '0.35';

  $('shuffleBtn').classList.toggle('is-on', player.shuffle);
  $('sheetShuffle').classList.toggle('is-on', player.shuffle);
  $('repeatBtn').classList.toggle('is-on', player.repeat !== 'off');
  $('sheetRepeat').classList.toggle('is-on', player.repeat !== 'off');
  $('repeatBtn').querySelector('.repeat-one').hidden = player.repeat !== 'one';

  if (!seeking) {
    const ratio = player.duration ? player.position / player.duration : 0;
    $('seekBar').value = String(Math.round(ratio * 1000));
    $('sheetSeek').value = String(Math.round(ratio * 1000));
  }
  $('curTime').textContent = formatTime(player.position);
  $('durTime').textContent = formatTime(player.duration);
  $('sheetCur').textContent = formatTime(player.position);
  $('sheetDur').textContent = formatTime(player.duration);
  setRangeFill($('seekBar'));
  setRangeFill($('sheetSeek'));

  document.body.classList.toggle('is-playing', player.status === 'playing');
  document.title = t
    ? `${player.status === 'playing' ? '▶ ' : ''}${t.title} · ${t.artist} — Sonic`
    : 'Sonic · 多音源音乐播放器';

  // 音量
  const vol = Math.round(player.volume * 100);
  $('volumeBar').value = String(vol);
  $('sheetVolume').value = String(vol);
  setRangeFill($('volumeBar'));
  setRangeFill($('sheetVolume'));
  $('muteBtn').classList.toggle('is-off', player.muted || vol === 0);
}

function renderTime() {
  const ratio = player.duration ? player.position / player.duration : 0;
  if (!seeking) {
    $('seekBar').value = String(Math.round(ratio * 1000));
    $('sheetSeek').value = String(Math.round(ratio * 1000));
    setRangeFill($('seekBar'));
    setRangeFill($('sheetSeek'));
  }
  $('curTime').textContent = formatTime(player.position);
  $('sheetCur').textContent = formatTime(player.position);
  $('durTime').textContent = formatTime(player.duration);
  $('sheetDur').textContent = formatTime(player.duration);
  $('playerbar').style.setProperty('--pb-progress', `${Math.max(0, Math.min(100, ratio * 100))}%`);
  const wave = $('sheetWave');
  if (wave) wave.style.setProperty('--wave-pct', `${Math.max(0, Math.min(100, ratio * 100))}%`);
  syncLyric(extrapolatedPosition());
  ensureWordSweep();
}

function bindSeek(el) {
  el.addEventListener('pointerdown', () => { seeking = true; });
  el.addEventListener('input', () => {
    const ratio = Number(el.value) / 1000;
    setRangeFill(el);
    $('curTime').textContent = formatTime(ratio * (player.duration || 0));
    $('sheetCur').textContent = formatTime(ratio * (player.duration || 0));
  });
  el.addEventListener('change', () => {
    seeking = false;
    seekRatio(Number(el.value) / 1000);
  });
  el.addEventListener('pointerup', () => { seeking = false; });
}

export function isLyricFull() {
  return $('sheet')?.classList.contains('lyric-full') || false;
}
export function exitLyricFull() {
  $('sheet')?.classList.remove('lyric-full');
  const btn = $('lyricFullBtn');
  if (btn) btn.textContent = '全屏歌词 ↑';
  syncLyric(extrapolatedPosition(), true);
}
function toggleLyricFull() {
  const sheet = $('sheet');
  if (!sheet) return;
  if (isLyricFull()) { exitLyricFull(); return; }
  sheet.classList.add('lyric-full');
  const btn = $('lyricFullBtn');
  if (btn) btn.textContent = '返回分屏 ↓';
  buzz(8);
  syncLyric(extrapolatedPosition(), true);
}

export function openSheet() {
  if (window.matchMedia('(min-width: 900px)').matches) return;
  exitLyricFull();
  $('sheet').hidden = false;
  requestAnimationFrame(() => document.body.classList.add('sheet-open'));
}

export function isSheetOpen() {
  return document.body.classList.contains('sheet-open');
}

export function closeSheet() {
  $('sheet')?.classList.remove('lyric-full');
  document.body.classList.remove('sheet-open');
  setTimeout(() => { $('sheet').hidden = true; }, 220);
}

export function initPlayerbar() {
  // 控制按钮（桌面 + 移动两套）
  const wire = (id, fn) => $(id)?.addEventListener('click', fn);
  wire('playBtn', toggle);
  wire('sheetPlay', toggle);
  wire('prevBtn', () => prev());
  wire('sheetPrev', () => prev());
  wire('nextBtn', () => next());
  wire('sheetNext', () => next());
  wire('shuffleBtn', toggleShuffle);
  wire('sheetShuffle', toggleShuffle);
  wire('repeatBtn', cycleRepeat);
  wire('sheetRepeat', cycleRepeat);
  wire('muteBtn', toggleMute);
  wire('sheetSpeed', openSpeedModal);
  $('sheetFail')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-fail]');
    if (!btn) return;
    if (btn.dataset.fail === 'retry') retryCurrent();
    else {
      const cand = manualCandidates()[Number(btn.dataset.i)];
      if (cand) playManualSource(cand).catch(() => {});
    }
  });
  wire('lyricSettingsBtn', openLyricSettings);
  wire('lyricFullBtn', toggleLyricFull);
  // 睡眠剩余时间每秒刷新（仅按钮文案，轻量）
  setInterval(refreshDailyButtons, 1000);
  wire('pbFav', () => {
    if (player.track) { toggleFavorite(player.track); buzz(12); }
  });

  bindSeek($('seekBar'));
  bindSeek($('sheetSeek'));

  const volumeHandler = (e) => setVolume(Number(e.target.value) / 100);
  $('volumeBar').addEventListener('input', volumeHandler);
  $('sheetVolume').addEventListener('input', volumeHandler);

  $('sheetLyrics')?.addEventListener('click', (e) => {
    const line = e.target.closest('.lyric-line');
    if (!line || !player.duration) return;
    const t = lyricLines[Number(line.dataset.i)]?.time;
    if (Number.isFinite(t)) {
      lyricFollowPauseUntil = 0; // 点行 seek 立即恢复跟随
      seekRatio(Math.min(1, t / player.duration));
    }
  });

  // 0.47 手动滚动暂停跟随 3 秒（滚轮/触摸拖动），不抢用户浏览
  const lyricBox = $('sheetLyrics');
  lyricBox?.addEventListener('wheel', () => { lyricFollowPauseUntil = Date.now() + 3000; }, { passive: true });
  let lyricTouchY = null;
  lyricBox?.addEventListener('pointerdown', (e) => { lyricTouchY = e.clientY; });
  lyricBox?.addEventListener('pointermove', (e) => {
    if (lyricTouchY !== null && Math.abs(e.clientY - lyricTouchY) > 8) {
      lyricFollowPauseUntil = Date.now() + 3000;
    }
  });
  lyricBox?.addEventListener('pointerup', () => { lyricTouchY = null; });

  $('expandBtn').addEventListener('click', openSheet);
  $('sheetClose').addEventListener('click', closeSheet);
  // sheetMore 由 gestures.js 打开长按同款菜单（0.9）
  document.querySelector('.pb-track').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (!player.track) return;
    openSheet();
  });

  // 键盘：空格播放/暂停，左右方向键快进
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A') return;
    if (e.code === 'Space') {
      e.preventDefault();
      toggle();
    } else if (e.code === 'ArrowRight' && player.duration) {
      seekRatio(Math.min(1, (player.position + 5) / player.duration));
    } else if (e.code === 'ArrowLeft' && player.duration) {
      seekRatio(Math.max(0, (player.position - 5) / player.duration));
    }
  });

  on('player', renderState);
  on('player:time', renderTime);
  on('library', renderState);
  renderState();
  setRangeFill($('volumeBar'));
  setRangeFill($('sheetVolume'));
  bindSheetGestures();
}

/** 移动端：播放页下拉关闭（0.9：仅顶部/封面/标题区，纵向占优才接管，不抢歌词滚动与横滑） */
function bindSheetGestures() {
  const sheet = $('sheet');
  if (!sheet) return;
  let g = null;

  sheet.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button, input, .sheet-lyrics, .sheet-controls, .sheet-progress, .sheet-volume, .lyric-tools')) return;
    if (!e.target.closest('.sheet-grab, .sheet-head, .sheet-cover-zone')) return;
    g = { x: e.clientX, y: e.clientY, dy: 0, axis: null, id: e.pointerId };
  });

  sheet.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.axis && Math.hypot(dx, dy) > 14) {
      g.axis = dy > 0 && dy > Math.abs(dx) * 1.2 ? 'y' : 'other';
      if (g.axis === 'y') sheet.classList.add('dragging');
    }
    if (g.axis !== 'y') return;
    g.dy = Math.max(0, dy);
    e.preventDefault();
    sheet.style.transform = `translateY(${g.dy}px)`;
  });

  const end = () => {
    if (!g) return;
    const dy = g.dy;
    g = null;
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    if (dy > 110) { buzz(10); closeSheet(); }
  };
  sheet.addEventListener('pointerup', end);
  sheet.addEventListener('pointercancel', end);

  // 0.47 全屏歌词下滑退出：歌词区顶部下拉优先退出全屏，不收起播放页
  const lyricBox = $('sheetLyrics');
  let fg = null;
  lyricBox?.addEventListener('pointerdown', (e) => {
    if (!isLyricFull() || lyricBox.scrollTop > 2) return;
    fg = { y: e.clientY, dy: 0, id: e.pointerId };
  });
  lyricBox?.addEventListener('pointermove', (e) => {
    if (!fg || e.pointerId !== fg.id) return;
    fg.dy = Math.max(0, e.clientY - fg.y);
  });
  const fend = () => {
    if (!fg) return;
    const dy = fg.dy;
    fg = null;
    if (dy > 110 && isLyricFull()) { buzz(8); exitLyricFull(); }
  };
  lyricBox?.addEventListener('pointerup', fend);
  lyricBox?.addEventListener('pointercancel', fend);
}

/* ---------------- 封面取色（0.8 Oto 骨架） ----------------
   sheetBg 直接用封面图模糊做氛围背景（不依赖 CORS）；
   另尝试 canvas 采样主色设 --art 强调色，跨域污染时静默回退主题强调色。 */
let artThemeId = null;
function applyArtworkTheme(track) {
  const sheet = $('sheet');
  const bg = $('sheetBg');
  if (!sheet || !bg) return;
  artThemeId = track?.id || null;
  if (!track?.artwork) {
    bg.style.backgroundImage = '';
    sheet.classList.remove('has-art');
    document.documentElement.style.removeProperty('--art');
    return;
  }
  bg.style.backgroundImage = `url("${upgradeArtworkUrl(track.artwork).replace(/"/g, '%22')}")`;
  sheet.classList.add('has-art');
  const img = new Image();
  img.referrerPolicy = 'no-referrer'; // hdslb/maoercdn 防盗链
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (artThemeId !== track.id) return;
    try {
      const c = document.createElement('canvas');
      c.width = 24; c.height = 24;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, 24, 24);
      const data = ctx.getImageData(0, 0, 24, 24).data;
      let r = 0, g = 0, b = 0, w = 0;
      for (let i = 0; i < data.length; i += 4) {
        const R = data[i], G = data[i + 1], B = data[i + 2];
        const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
        const sat = mx ? (mx - mn) / mx : 0;
        const weight = 0.25 + sat * 1.6; // 偏向鲜艳像素
        r += R * weight; g += G * weight; b += B * weight; w += weight;
      }
      if (w > 0) {
        document.documentElement.style.setProperty('--art',
          `rgb(${Math.round(r / w)}, ${Math.round(g / w)}, ${Math.round(b / w)})`);
      }
    } catch { /* 跨域污染：保留模糊背景，强调色回退主题色 */ }
  };
  img.src = upgradeArtworkUrl(track.artwork);
}
