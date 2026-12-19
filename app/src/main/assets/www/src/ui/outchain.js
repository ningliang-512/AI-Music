import { openModal } from './modals.js';
import { escapeHtml } from '../core/utils.js';

/**
 * 官方分享链接接入：解析各平台分享链接 → 使用平台官方外链播放器或跳转官方页面。
 * 这是各平台公开允许的分享形态，不涉及任何私有接口或音频提取。
 */

const RULES = [
  {
    platform: 'netease',
    name: '网易云音乐',
    match: /music\.163\.com\/(?:#\/)?song\?id=(\d+)/,
    page: (id) => `https://music.163.com/#/song?id=${id}`,
    embed: (id) => `https://music.163.com/outchain/player?type=2&id=${id}&auto=0&height=66`,
  },
  {
    platform: 'netease',
    name: '网易云音乐',
    match: /music\.163\.com\/song\?id=(\d+)/,
    page: (id) => `https://music.163.com/#/song?id=${id}`,
    embed: (id) => `https://music.163.com/outchain/player?type=2&id=${id}&auto=0&height=66`,
  },
  {
    platform: 'qqmusic',
    name: 'QQ 音乐',
    match: /y\.qq\.com\/n\/ryqq\/songDetail\/([A-Za-z0-9]+)/,
    page: (id) => `https://y.qq.com/n/ryqq/songDetail/${id}`,
    embed: () => null,
  },
  {
    platform: 'kugou',
    name: '酷狗音乐',
    match: /kugou\.com\/song\/#hash=([A-Za-z0-9]+)/,
    page: (id) => `https://www.kugou.com/song/#hash=${id}`,
    embed: () => null,
  },
  {
    platform: 'kugou',
    name: '酷狗音乐',
    match: /kugou\.com\/(?:m\/)?share\/song\/([A-Za-z0-9]+)/,
    page: (id) => `https://www.kugou.com/song/#hash=${id}`,
    embed: () => null,
  },
];

/**
 * @param {string} input 分享链接或含链接的整段分享文案
 * @returns {{platform:string,name:string,id:string,page:string,embed:string|null}|null}
 */
export function parseShareLink(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  for (const rule of RULES) {
    const m = text.match(rule.match);
    if (m) {
      const id = m[1];
      return {
        platform: rule.platform,
        name: rule.name,
        id,
        page: rule.page(id),
        embed: rule.embed(id),
      };
    }
  }
  return null;
}

export function openOutchainDialog(info) {
  if (!info) return;
  // 0.17.1 安全：第三方 iframe 不再进带 SonicNative 桥的主 WebView
  // （注入对象对所有 frame 可见且无法判断调用方）。安卓壳内改走独立
  // 无桥 Activity 打开官方外链播放器；网页版无原生桥，新标签打开。
  const embed = info.embed
    ? `<p class="modal-text">官方外链播放器将在独立窗口打开（与主界面隔离）。</p>
       <div class="modal-actions">
         <button type="button" class="btn" data-act="outchain-open">打开官方播放器</button>
       </div>`
    : `<p class="modal-text">该平台没有公开的网页外链播放器，可复制曲目 ID 后在官方 App 或网页中打开。</p>`;

  openModal(`
    <div class="modal-body">
      <h2 class="modal-title">${escapeHtml(info.name)} · 官方分享</h2>
      <p class="modal-text">曲目 ID：<code>${escapeHtml(info.id)}</code></p>
      ${embed}
      <div class="modal-actions">
        <a class="btn ghost" href="${escapeHtml(info.page)}" target="_blank" rel="noopener noreferrer">在官方页面打开</a>
        <button type="button" class="btn" data-act="modal-close">关闭</button>
      </div>
    </div>`, {
    onMount: (modal, close) => {
      modal.querySelector('[data-act="outchain-open"]')
        ?.addEventListener('click', () => {
          const bridge = window.SonicNative;
          if (bridge?.openOutchain) bridge.openOutchain(info.embed);
          else window.open(info.embed, '_blank', 'noopener,noreferrer');
          close();
        });
    },
  });
}
