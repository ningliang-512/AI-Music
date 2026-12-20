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
export function recordHealthEvent(table, { source, stage, ok, ms = 0, error = '', origin = 'user', now = Date.now() } = {}) {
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
  return out;
}

export function summarizeHealth(entry) {
  if (!entry) return null;
  let ok = 0; let fail = 0; let totalMs = 0; let lastOkAt = 0; let lastError = ''; let lastFailAt = 0;
  // 0.34：完整性校验独立计数，不混入取链/播放成功率。
  const integrity = entry.integrity || {};
  for (const [stage, st] of Object.entries(entry)) {
    if (stage === 'integrity') continue;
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
