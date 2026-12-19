/** 触感反馈（0.9）：原生桥优先，Web 退 navigator.vibrate，失败静默 */
export function buzz(ms = 12) {
  try {
    if (window.SonicNative?.vibrate) { window.SonicNative.vibrate(ms); return; }
  } catch { /* 静默 */ }
  try { navigator.vibrate?.(ms); } catch { /* 静默 */ }
}
