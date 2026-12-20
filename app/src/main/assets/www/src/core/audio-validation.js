/**
 * 取链完整性校验（0.34 一期）：用 Media3/浏览器已报的实际时长与码率判定，
 * 不额外发 Range 请求、不挡起播。纯函数，player.js 负责异步调用与换源。
 *
 * 判定分级（审查结论）：
 * - VALID：时长正常（误差<15s 或实际>=预期80%）。
 * - SUSPECT_PREVIEW：实际<预期80% 且短>=15s，只记录不换源。
 * - PREVIEW_CONFIRMED：已标记 access=preview 且实际明显短，或实际<=45s
 *   而预期>=120s（典型试听片段），确认后进自动换源。
 * - TRUNCATED：播放已 ended 但实际明显短于预期，确认截断，进自动换源。
 * - QUALITY_MISMATCH：实际码率明显低于标注，只警告不换源。
 * - UNKNOWN/EXEMPT：未知时长、本地/demo/插件/LX/自定义源保守豁免，不误杀。
 */
const EXEMPT_SOURCES = new Set(['local', 'demo']);
const EXEMPT_PREFIXES = ['plugin:', 'lx:', 'custom'];

export function isExemptSource(source) {
  const s = String(source || '');
  return EXEMPT_SOURCES.has(s) || EXEMPT_PREFIXES.some((p) => s.startsWith(p));
}

/** 标注音质 -> 参考码率下限 kbps（无损/FLAC 不设下限，编码差异大）。 */
export function labeledBitrateFloor(qualityLabel) {
  const q = String(qualityLabel || '');
  if (/320/.test(q)) return 256;
  if (/192/.test(q)) return 160;
  if (/128/.test(q)) return 96;
  return 0;
}

export function validateAudioIntegrity({
  expectedDuration = 0, actualDuration = 0, access = null, source = '',
  qualityLabel = '', bitrateKbps = 0, ended = false,
} = {}) {
  const expected = Number(expectedDuration) || 0;
  const actual = Number(actualDuration) || 0;
  const base = { expectedDuration: expected, actualDuration: actual, shouldFallback: false };
  if (isExemptSource(source)) return { ...base, status: 'EXEMPT', code: '' };
  if (!(expected > 0) || !(actual > 0) || !Number.isFinite(actual)) {
    return { ...base, status: 'UNKNOWN', code: '' };
  }
  const shortBy = expected - actual;
  const ratio = actual / expected;
  const clearlyShort = ratio < 0.8 && shortBy >= 15;
  if (clearlyShort) {
    if (ended) {
      return { ...base, status: 'TRUNCATED', code: 'AUDIO_TRUNCATED', shouldFallback: true };
    }
    if (access === 'preview' || (actual <= 45 && expected >= 120)) {
      return { ...base, status: 'PREVIEW_CONFIRMED', code: 'AUDIO_PREVIEW_DETECTED', shouldFallback: true };
    }
    return { ...base, status: 'SUSPECT_PREVIEW', code: 'AUDIO_DURATION_MISMATCH' };
  }
  const floor = labeledBitrateFloor(qualityLabel);
  const kbps = Number(bitrateKbps) || 0;
  if (floor > 0 && kbps > 0 && kbps < floor) {
    return { ...base, status: 'QUALITY_MISMATCH', code: 'AUDIO_QUALITY_MISMATCH' };
  }
  return { ...base, status: 'VALID', code: '' };
}
