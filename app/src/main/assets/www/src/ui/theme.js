import { state, updateSettings } from '../core/state.js';
import { normalizeThemeMode, resolveTheme } from '../core/ux-prefs.js';

/**
 * 深浅色三档（0.41）：浅色 / 深色 / 跟随系统，默认保持原手动选择。
 * settings.theme 存模式（light/dark/system），data-theme 存解析结果；
 * index.html 头部内联脚本同源判定，避免闪屏；system 时监听系统切换。
 */
const media = () => window.matchMedia?.('(prefers-color-scheme: dark)');
// 0.41.1：matchMedia 会被页面 color-scheme:dark 自我强化（切深色后选跟随系统仍报深色），原生 uiMode 优先
const systemDark = () => {
  try {
    const v = window.SonicNative?.isSystemDark?.();
    if (typeof v === 'boolean') return v;
  } catch { /* Web 版无桥 */ }
  return !!media()?.matches;
};

export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}
export function themeMode() {
  return normalizeThemeMode(state.settings.theme);
}

export function applyTheme(mode, { persist = true } = {}) {
  const m = normalizeThemeMode(mode);
  const next = resolveTheme(m, systemDark());
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'dark' ? '#0b0d0e' : '#f6f6f4');
  const btn = document.getElementById('themeBtn');
  if (btn) {
    btn.innerHTML = next === 'dark' ? SUN_ICON : MOON_ICON;
    btn.title = m === 'system' ? '跟随系统（点按切手动）' : (next === 'dark' ? '切换到浅色' : '切换到深色');
    btn.setAttribute('aria-label', btn.title);
  }
  document.querySelectorAll('[data-act="set-theme"]').forEach((el) => {
    el.classList.toggle('on', el.dataset.theme === m);
  });
  try { window.SonicNative?.setThemeMode?.(m) ?? window.SonicNative?.setTheme?.(next === 'dark'); } catch { /* Web 版无桥 */ }
  if (persist && state.settings.theme !== m) updateSettings({ theme: m });
  return next;
}

export function toggleTheme() {
  // 顶栏快速切换切到手动档（与当前解析结果相反）
  return applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}

export function initTheme() {
  applyTheme(themeMode(), { persist: false });
  document.getElementById('themeBtn')?.addEventListener('click', toggleTheme);
  media()?.addEventListener?.('change', () => {
    if (themeMode() === 'system') applyTheme('system', { persist: false });
  });
  // 原生 uiMode 变化通知（configChanges 含 uiMode，Activity 不重建）
  window.__sonicSystemTheme = () => {
    if (themeMode() === 'system') applyTheme('system', { persist: false });
  };
}

const MOON_ICON =
  '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true">' +
  '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/></svg>';
const SUN_ICON =
  '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2' +
  'M5 5l1.4 1.4M17.6 17.6L19 19M19 5l-1.4 1.4M6.4 17.6L5 19"/></svg>';
