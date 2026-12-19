/** 0.25 更新纯逻辑（与原生 UpdateManager.compareVersion 对齐，Node 单测覆盖）。 */
export function compareVersion(a, b) {
  const parts = (s) => String(s || '').trim().replace(/^v/, '').split('-')[0]
    .split('.').map((x) => parseInt(x, 10) || 0);
  const pa = parts(a); const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}
export function isRateLimited(code) { return code === 403 || code === 429; }
export function pickApkAsset(assets) {
  return (assets || []).find((a) => String(a?.name || '').endsWith('.apk')) || null;
}
