// 0.41 UX 纯逻辑：主题模式判定 / 一次性提示 / 批量计数（可单测）
export function normalizeThemeMode(mode) {
  return mode === 'dark' || mode === 'system' ? mode : 'light';
}
export function resolveTheme(mode, systemDark) {
  const m = normalizeThemeMode(mode);
  if (m === 'system') return systemDark ? 'dark' : 'light';
  return m;
}
// 一次性提示：settings.hintsSeen[key] 未标记才显示，显示后由调用方持久化
export function shouldShowHint(settings, key) {
  return !settings?.hintsSeen?.[key];
}
export function markHintSeen(settings, key) {
  return { ...(settings?.hintsSeen || {}), [key]: true };
}
// 批量计数：同一 key 在窗口内连续触发合并计数，超窗重置
export function nextBatchCount(prev, key, now, windowMs = 2500) {
  if (prev && prev.key === key && now - prev.at <= windowMs) {
    return { key, count: prev.count + 1, at: now };
  }
  return { key, count: 1, at: now };
}
export function batchMessage(label, count) {
  return count > 1 ? `${label} ×${count}` : label;
}
