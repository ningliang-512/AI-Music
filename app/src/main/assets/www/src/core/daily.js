/**
 * 0.20 日常体验纯逻辑：音量公式 / 睡眠规则 / 倍速档位 / 歌词解析与翻译对齐 /
 * 偏移键 / 字号档位。无浏览器依赖，Node 单测直接 import（test/test-daily.mjs）。
 * 原生侧 PlaybackService.kt 有同名规则镜像，改一处须同步另一处。
 */

/* ---- T3 音量单写入点：final = userBase × fade（唯一公式） ---- */
export function finalVolume(userBase, fade) {
  const base = Math.max(0, Math.min(1, Number(userBase) || 0));
  const f = Math.max(0, Math.min(1, Number.isFinite(fade) ? fade : 1));
  return base * f;
}

/** 渐弱系数：剩余墙钟秒数 -> 0..1（fadeSecs 内线性降到 0） */
export function fadeFactor(remainingSecs, fadeSecs = 12) {
  if (!Number.isFinite(remainingSecs)) return 1;
  if (remainingSecs >= fadeSecs) return 1;
  if (remainingSecs <= 0) return 0;
  return remainingSecs / fadeSecs;
}

/* ---- T5 睡眠规则 ---- */
export const SLEEP_MODES = ['off', 'timer', 'endTrack', 'endQueue'];
export const SLEEP_PRESETS_MIN = [15, 30, 60];
export const SLEEP_FADE_SECS = 12;

/**
 * 当前曲自然结束时是否应停止（锁存，不自动切歌/不单曲重播）。
 * - endTrack：总是停（含 repeat one 的本遍结束、shuffle）。
 * - endQueue：仅当当前是播放顺序末首且 repeat=off 时停；
 *   repeat all/one 下队列永不结束，不停（UI 需明示）；shuffle 按队列顺序末首判断。
 * - timer：由截止墙钟决定，不在 ended 时停（除非已过截止，另行判断）。
 */
export function sleepStopsAtTrackEnd({ mode, repeat = 'off', isLastInOrder = false } = {}) {
  if (mode === 'endTrack') return true;
  if (mode === 'endQueue') return repeat === 'off' && Boolean(isLastInOrder);
  return false;
}

/** 是否应在当前曲尾段开始渐弱（endTrack，或 endQueue 且本曲即末首） */
export function sleepFadesAtTrackEnd(ctx = {}) {
  return sleepStopsAtTrackEnd(ctx);
}

/* ---- T4 倍速 ---- */
export const SPEED_STEPS = [0.75, 1, 1.25, 1.5, 2];
export function normalizeSpeed(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return SPEED_STEPS.reduce((best, s) =>
    (Math.abs(s - n) < Math.abs(best - n) ? s : best), 1);
}
/** 位置外推：锚点位置 + 经过墙钟 × 倍速（事件到达时校准锚点） */
export function extrapolatePosition(anchorPos, anchorAtMs, nowMs, speed, playing) {
  if (!playing) return anchorPos;
  const dt = Math.max(0, (nowMs - anchorAtMs) / 1000);
  return anchorPos + dt * (Number(speed) || 1);
}

/* ---- T2 歌词字号（CSS px 档位，非 sp） ---- */
export const LYRIC_FONT_PX = [13, 15, 17, 19, 21];
export const LYRIC_FONT_DEFAULT_INDEX = 1; // 15px，与 0.19 歌词页一致
export function lyricFontPx(index) {
  const i = Math.max(0, Math.min(LYRIC_FONT_PX.length - 1,
    Number.isFinite(index) ? Math.round(index) : LYRIC_FONT_DEFAULT_INDEX));
  return LYRIC_FONT_PX[i];
}

/* ---- T2 偏移：统一基线。有效偏移 = 全局 + 单曲；全局默认 +200ms
 * 即原硬编码 +0.2s 容差并入基线，不再双重补偿。
 * 正偏移 = 歌词提前高亮（time <= position + offset）。范围 ±5000ms，步进 100。 ---- */
export const LYRIC_OFFSET_DEFAULT_MS = 200;
export const LYRIC_OFFSET_LIMIT_MS = 5000;
export const LYRIC_OFFSET_STEP_MS = 100;
export function clampOffsetMs(v) {
  const n = Math.round((Number(v) || 0) / LYRIC_OFFSET_STEP_MS) * LYRIC_OFFSET_STEP_MS;
  return Math.max(-LYRIC_OFFSET_LIMIT_MS, Math.min(LYRIC_OFFSET_LIMIT_MS, n));
}
export function effectiveOffsetMs(globalMs, trackMs) {
  const g = Number.isFinite(globalMs) ? globalMs : LYRIC_OFFSET_DEFAULT_MS;
  const t = Number.isFinite(trackMs) ? trackMs : 0;
  return g + t;
}

/**
 * 单曲偏移标准化键：歌名+歌手+时长区间（30s 桶），换源沿用。
 * 标准化：小写、去空白与常见标点、去 feat. 后缀段。
 */
export function lyricOffsetKey(track) {
  const norm = (s) => String(s || '')
    .toLowerCase()
    .replace(/\b(feat\.?|ft\.?)\b.*$/, '')
    .replace(/[\s\-_·・,，.。'’"“”()（）[\]【】/\\:：;；!！?？]+/g, '');
  const dur = Number(track?.duration) || 0;
  const bucket = dur > 0 ? Math.round(dur / 30) * 30 : 0;
  return `${norm(track?.title)}|${norm(track?.artist)}|${bucket}`;
}

/* ---- T1/T6 歌词解析与翻译对齐 ---- */
const STAMP_RE = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
const META_RE = /^\[(ti|ar|al|by|offset|re|ve|length|id|hash|sign|qq|total|language|trans|tlyric|romalrc):/i;

/**
 * 解析 LRC：返回 { lines:[{time,text}], plain:[string] }。
 * 无时间戳的非元数据行保留为静态文本（plain），不再丢弃（P1-3）。
 */
export function parseLrc(lrc) {
  const lines = [];
  const plain = [];
  for (const raw of String(lrc || '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(STAMP_RE)];
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!stamps.length) {
      if (text && !META_RE.test(raw.trim())) plain.push(text);
      continue;
    }
    if (!text) continue;
    for (const m of stamps) {
      const frac = m[3] ? Number(m[3].padEnd(3, '0')) / 1000 : 0;
      lines.push({ time: Number(m[1]) * 60 + Number(m[2]) + frac, text });
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return { lines, plain };
}

/**
 * 翻译对齐：每条翻译行找容差内最近的原文行（每条翻译只用一次，
 * 每行原文至多一条翻译）；无法匹配的翻译丢弃，不另起一行（P2-3）。
 * 返回新数组，原文行附 trans（无翻译为 ''，UI 不渲染空副行）。
 */
export function alignTranslation(lines, transLines, toleranceSecs = 0.5) {
  const out = (lines || []).map((l) => ({ ...l, trans: '' }));
  const usedTrans = new Set();
  const trans = (transLines || []).filter((t) => t && t.text && t.text.trim());
  for (const line of out) {
    let best = -1;
    let bestDiff = Infinity;
    trans.forEach((t, i) => {
      if (usedTrans.has(i)) return;
      const d = Math.abs(t.time - line.time);
      if (d <= toleranceSecs && d < bestDiff) { bestDiff = d; best = i; }
    });
    if (best >= 0) {
      usedTrans.add(best);
      line.trans = trans[best].text.trim();
    }
  }
  return out;
}

/** 当前高亮行下标：time <= position + offset（offset 秒） */
export function activeLyricIndex(lines, position, offsetSecs) {
  let idx = -1;
  for (let i = 0; i < (lines || []).length; i++) {
    if (lines[i].time <= position + offsetSecs) idx = i; else break;
  }
  return idx;
}
