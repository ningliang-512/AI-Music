/**
 * 音源健康统计（0.27）。纯本地、独立存储键 sourceHealth，不进备份白名单。
 * 采集：用户搜索 / 自动换源搜索（分开计数）/ 取链 / 播放成功（recordPlaying）。
 * 错误文案落盘前脱敏：去掉 URL、查询串与 token 类字符串。
 */
import * as storage from './storage.js';

export function sanitizeHealthError(msg) {
  let s = String(msg ?? '').slice(0, 300);
  s = s.replace(/https?:\/\/\S+/gi, '[url]');
  s = s.replace(/(content|file|blob):\/\/\S+/gi, '[url]');
  s = s.replace(/\b(token|key|secret|auth|sign|credential|password|cookie|client_id)\b\s*[=:]\s*\S+/gi, '$1=[redacted]');
  s = s.replace(/\?[^\s]*/g, '');
  return s.slice(0, 160);
}

const blankStage = () => ({ ok: 0, fail: 0, totalMs: 0, lastOkAt: 0, lastFailAt: 0, lastError: '' });

/** 纯函数：把一次事件记入健康表，返回新表（不改入参）。 */
const NON_HARD_RE = /SOURCE_NOT_CONFIGURED|PREVIEW|VIP|PAID|试听|会员|无权益|未登录|登录失效|AbortError|aborted|取消/i;
export function isHardFailure(error, hard) {
  if (typeof hard === 'boolean') return hard;
  return !NON_HARD_RE.test(String(error || ''));
}

export function recordHealthEvent(table, { source, stage, ok, ms = 0, error = '', origin = 'user', now = Date.now(), hard } = {}) {
  if (!source || !stage) return table || {};
  const out = JSON.parse(JSON.stringify(table || {}));
  const key = origin === 'fallback' && stage === 'search' ? 'searchFallback' : stage;
  out[source] = out[source] || {};
  const st = out[source][key] || blankStage();
  if (ok) { st.ok += 1; st.lastOkAt = now; } else {
    st.fail += 1; st.lastFailAt = now; st.lastError = sanitizeHealthError(error);
  }
  if (Number.isFinite(ms) && ms > 0) st.totalMs += Math.round(ms);
  out[source][key] = st;
  updateScheduling(out[source], { stage: key, ok, error, now, hard });
  return out;
}

export function summarizeHealth(entry) {
  if (!entry) return null;
  let ok = 0; let fail = 0; let totalMs = 0; let lastOkAt = 0; let lastError = ''; let lastFailAt = 0;
  // 0.34：完整性校验独立计数，不混入取链/播放成功率。
  const integrity = entry.integrity || {};
  for (const [stage, st] of Object.entries(entry)) {
    if (stage === 'integrity' || stage === 'sched') continue;
    ok += st.ok || 0; fail += st.fail || 0; totalMs += st.totalMs || 0;
    lastOkAt = Math.max(lastOkAt, st.lastOkAt || 0);
    if ((st.lastFailAt || 0) > lastFailAt) { lastFailAt = st.lastFailAt; lastError = st.lastError || ''; }
  }
  const total = ok + fail;
  if (!total) return null;
  return {
    ok, fail, total,
    rate: Math.round((ok / total) * 100),
    avgMs: totalMs ? Math.round(totalMs / total) : 0,
    lastOkAt, lastFailAt, lastError,
    down: fail >= 3 && lastFailAt > lastOkAt,
    integrityOk: integrity.ok || 0,
    integrityFail: integrity.fail || 0,
  };
}

let cache = null;
export function loadHealth() {
  if (!cache) cache = storage.read('sourceHealth', {}) || {};
  return cache;
}

export function recordHealth(ev) {
  try {
    cache = recordHealthEvent(loadHealth(), ev);
    storage.write('sourceHealth', cache);
  } catch { /* 健康统计失败不影响播放/搜索 */ }
}

/* ---------------- 0.37 健康动态调度 ----------------
 * 累计统计继续展示；调度用独立近期衰减数据（半衰期 24h）：
 * 搜索 15% / 取链 35% / 播放 50% 分开计权，平滑成功率；
 * 连续硬失败短时降权冷却（2次2min/3次5min/4次+10min，上限15min），
 * 冷却结束自动恢复，成功清连续失败；完整性确认试听/截断独立有限惩罚，
 * 不重复计入 play.fail；权限/未登录/取消不算硬失败。 */
const HALF_LIFE_MS = 24 * 3600 * 1000;
const STAGE_WEIGHTS = { search: 0.15, resolve: 0.35, play: 0.50 };
const blankBucket = () => ({ wOk: 0, wFail: 0, lastAt: 0 });
const blankSched = () => ({
  search: blankBucket(), resolve: blankBucket(), play: blankBucket(),
  consecutiveFail: 0, lastHardFailAt: 0, cooldownUntil: 0,
  qualityPenalty: 0, qualityAt: 0,
});
function decayFactor(from, now) {
  if (!from || now <= from) return 1;
  return Math.pow(0.5, (now - from) / HALF_LIFE_MS);
}
function decayBucket(b, now) {
  const f = decayFactor(b.lastAt, now);
  return { wOk: b.wOk * f, wFail: b.wFail * f };
}
function updateScheduling(entry, { stage, ok, error, now, hard }) {
  try {
    const sched = entry.sched || blankSched();
    entry.sched = sched;
    if (stage === 'integrity') {
      // 仅确认试听/截断（触发换源）独立有限惩罚；可疑/码率/VALID 不评分
      if (!ok && /AUDIO_PREVIEW_DETECTED|AUDIO_TRUNCATED/.test(String(error || ''))) {
        sched.qualityPenalty = sched.qualityPenalty * decayFactor(sched.qualityAt, now) + 1;
        sched.qualityAt = now;
      }
      return;
    }
    const bucketName = stage === 'searchFallback' ? 'search' : stage;
    if (!STAGE_WEIGHTS[bucketName]) return;
    const b = sched[bucketName] || blankBucket();
    const d = decayBucket(b, now);
    b.wOk = d.wOk; b.wFail = d.wFail; b.lastAt = now;
    if (ok) b.wOk += 1; else b.wFail += 1;
    sched[bucketName] = b;
    // 连续硬失败只看取链/播放；搜索失败不触发冷却
    if (bucketName === 'resolve' || bucketName === 'play') {
      if (ok) {
        sched.consecutiveFail = 0;
        if (sched.cooldownUntil && now >= sched.cooldownUntil) sched.cooldownUntil = 0;
        else if (sched.cooldownUntil) sched.cooldownUntil = 0; // 冷却中成功（手动源）即恢复
      } else if (isHardFailure(error, hard)) {
        sched.consecutiveFail = (now - (sched.lastHardFailAt || 0) <= 10 * 60 * 1000)
          ? (sched.consecutiveFail || 0) + 1 : 1;
        sched.lastHardFailAt = now;
        const mins = sched.consecutiveFail >= 4 ? 10
          : sched.consecutiveFail === 3 ? 5
            : sched.consecutiveFail === 2 ? 2 : 0;
        if (mins) sched.cooldownUntil = now + Math.min(15, mins) * 60 * 1000;
      }
    }
  } catch { /* 调度统计异常不影响播放 */ }
}

/** 近期综合评分 0~1；无调度数据返回 null（冷启动走固定优先级）。 */
export function healthScore(entry, now = Date.now()) {
  const sched = entry?.sched;
  if (!sched) return null;
  let weighted = 0; let totalWeight = 0;
  for (const [stage, weight] of Object.entries(STAGE_WEIGHTS)) {
    const b = sched[stage];
    if (!b || !b.lastAt) continue;
    const d = decayBucket(b, now);
    if (d.wOk + d.wFail < 0.01) continue;
    const rate = (d.wOk + 1) / (d.wOk + d.wFail + 2); // 平滑先验，单次失败不骤降
    weighted += rate * weight; totalWeight += weight;
  }
  if (!totalWeight) return null;
  let score = weighted / totalWeight;
  const penalty = (sched.qualityPenalty || 0) * decayFactor(sched.qualityAt, now);
  score -= Math.min(0.15, penalty * 0.05);
  return Math.max(0, Math.min(1, score));
}

export function isCoolingDown(entry, now = Date.now()) {
  return Boolean(entry?.sched?.cooldownUntil && now < entry.sched.cooldownUntil);
}

/**
 * 换源候选排序快照：固定优先级为基，健康评分差达阈值（|score-0.5|>=0.15）
 * 才调整，冷却中降权；每轮调用一次生成快照，中途不重排。
 * items: [{track|source, priority, score?}] 返回排序后新数组。
 */
export function sortByHealth(items, table, now = Date.now()) {
  return [...items].map((item, i) => {
    const source = item.source || item.track?.source || item.src?.id;
    const entry = table?.[source];
    const score = healthScore(entry, now);
    let eff = item.priority ?? 5;
    // 只降权不奖励：健康源保持固定优先级，避免高分源来回换序（防抖）
    if (score != null && score < 0.35) eff += (0.35 - score) * 2;
    if (isCoolingDown(entry, now)) eff += 1.5;
    return { item, eff, i };
  }).sort((a, b) => a.eff - b.eff || (b.item.score || 0) - (a.item.score || 0) || a.i - b.i)
    .map((x) => x.item);
}
