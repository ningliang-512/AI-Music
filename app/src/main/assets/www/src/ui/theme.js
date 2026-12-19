import { state, updateSettings } from '../core/state.js';

/**
 * 深浅色手动切换（方案 A）：默认浅色，选择持久化到 settings.theme。
 * index.html 头部有内联脚本在 CSS 生效前先设 data-theme，避免闪屏；
 * 本模块负责运行时切换、顶栏按钮图标与原生状态栏同步。
 */

export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function applyTheme(theme, { persist = true } = {}) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'dark' ? '#0b0d0e' : '#f6f6f4');
  const btn = document.getElementById('themeBtn');
  if (btn) {
    btn.innerHTML = next === 'dark' ? SUN_ICON : MOON_ICON;
    btn.title = next === 'dark' ? '切换到浅色' : '切换到深色';
    btn.setAttribute('aria-label', btn.title);
  }
  document.querySelectorAll('[data-act="set-theme"]').forEach((el) => {
    el.classList.toggle('on', el.dataset.theme === next);
  });
  try { window.SonicNative?.setTheme?.(next === 'dark'); } catch { /* Web 版无桥 */ }
  if (persist && state.settings.theme !== next) {
    updateSettings({ theme: next });
  }
  return next;
}

export function toggleTheme() {
  return applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}

export function initTheme() {
  const saved = state.settings.theme === 'dark' ? 'dark' : 'light';
  applyTheme(saved, { persist: false });
  document.getElementById('themeBtn')?.addEventListener('click', toggleTheme);
}

const MOON_ICON =
  '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true">' +
  '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/></svg>';
const SUN_ICON =
  '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2' +
  'M5 5l1.4 1.4M17.6 17.6L19 19M19 5l-1.4 1.4M6.4 17.6L5 19"/></svg>';
