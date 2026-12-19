/**
 * 插件音源适配（MusicFree + LX 协议兼容层，安卓壳内）。
 * LX 只做播放器侧协议兼容：不预置任何 LX 音源脚本；LX 源仅取链
 * （musicUrl，local 另含 lyric/pic），不提供搜索，取链时作为候选源参与换源。
 *
 * 插件脚本在原生隔离沙箱里运行（见 PluginRuntime.kt），UI 只通过
 * /api/plugin/{id}/search|media|lyric 与之通信，不直接执行插件代码。
 * 导入/启停/移除走 SonicNative 桥（扫描结果确认后才安装）。
 */
import { sourceList } from './index.js';
import { AppError, upgradeArtworkUrl } from '../core/utils.js';
import { pluginQuality, lxQuality } from '../core/quality.js';

const nativeBridge =
  typeof window !== 'undefined' && window.SonicNative?.pluginList
    ? window.SonicNative
    : null;

export function pluginBridgeAvailable() {
  return Boolean(nativeBridge);
}

/** 已安装插件清单（原生侧存储，含启用状态/域名/哈希）。 */
export function listPlugins() {
  if (!nativeBridge) return [];
  try {
    return JSON.parse(nativeBridge.pluginList()) || [];
  } catch {
    return [];
  }
}

async function pluginApi(pluginId, action, params, signal) {
  const qs = new URLSearchParams(params || {}).toString();
  const res = await fetch(
    `https://appassets.androidplatform.net/api/plugin/${pluginId}/${action}?${qs}`,
    signal ? { signal } : undefined, // 0.15：切歌取消旧取链（原生侧调用仍会跑完，结果丢弃）
  );
  const json = await res.json().catch(() => null);
  if (!json?.ok) {
    throw new AppError(
      json?.error?.code || 'PLUGIN_ERROR',
      json?.error?.message || '插件调用失败',
      { retriable: true },
    );
  }
  return json.data;
}

/* ------------- 插件返回值 schema 校验（0.15） -------------
 * 插件是第三方代码，返回值按不可信数据处理：字段类型/长度/URL 协议
 * 逐项校验，非法条目直接丢弃（不崩、不进队列/持久化）。
 * pluginItem 原始条目会随队列/收藏落盘，故限制序列化大小。 */
const MAX_TITLE_LEN = 300;
const MAX_ID_LEN = 256;
const MAX_URL_LEN = 4096;
const MAX_ITEM_JSON_LEN = 64 * 1024;
const MAX_LYRIC_LEN = 200 * 1024;
const SAFE_STREAM_HEADERS = new Set(['referer', 'user-agent', 'origin', 'accept', 'range']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const cleanText = (v, max = MAX_TITLE_LEN) =>
  (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** 播放地址协议校验：只许 http/https（拒 javascript:/data:/file:/blob:/content:）。 */
export function validStreamUrl(url) {
  return typeof url === 'string' && url.length <= MAX_URL_LEN && /^https?:\/\//i.test(url);
}

function validArtwork(url) {
  if (typeof url !== 'string' || url.length > 2048) return null;
  if (url.startsWith('//')) return upgradeArtworkUrl(url);
  return /^https?:\/\//i.test(url) ? upgradeArtworkUrl(url) : null;
}

/** 校验单条搜索结果；非法返回 null（调用方丢弃）。 */
export function sanitizePluginItem(item) {
  if (!isPlainObject(item)) return null;
  const rawId = item.id ?? item.songmid ?? item.hash;
  if ((typeof rawId !== 'string' && typeof rawId !== 'number')
      || String(rawId).length === 0 || String(rawId).length > MAX_ID_LEN) return null;
  const title = cleanText(item.title ?? item.name);
  if (!title) return null;
  let itemJsonLen = 0;
  try { itemJsonLen = JSON.stringify(item).length; } catch { return null; }
  if (itemJsonLen > MAX_ITEM_JSON_LEN) return null;
  const duration = Number(item.duration);
  return {
    rawId: String(rawId),
    title,
    artist: cleanText(item.artist ?? item.singer) || '未知艺人',
    album: cleanText(item.album),
    duration: Number.isFinite(duration) && duration > 0 && duration <= 86400 ? duration : null,
    artwork: validArtwork(item.artwork || item.cover || item.pic || null),
    item,
  };
}

/** 搜索结果列表校验：非数组/非法条目丢弃，封顶 limit。 */
export function sanitizePluginSearchItems(plugin, data, limit = 20) {
  const items = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : []);
  const out = [];
  for (const item of items) {
    if (out.length >= limit) break;
    const clean = sanitizePluginItem(item);
    if (clean) out.push(toTrack(plugin, clean));
  }
  return out;
}

/** 取链请求头校验：只放行播放必需的安全头，拒 Authorization/Cookie 与 CRLF 注入。 */
export function sanitizeStreamHeaders(headers) {
  if (!isPlainObject(headers)) return null;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SAFE_STREAM_HEADERS.has(String(k).toLowerCase())) continue;
    if (typeof v !== 'string' || v.length > 1024 || /[\r\n]/.test(v)) continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** 歌词校验：只收字符串并封顶长度，非法返回 null。
 * 0.20：翻译轨 tlyric/translation/trans 一并保留到 UI，不再丢弃（T1）。 */
export function sanitizeLyric(data) {
  const pick = (v) => (typeof v === 'string' && v.length <= MAX_LYRIC_LEN ? v : '');
  const text = typeof data === 'string' ? pick(data)
    : pick(data?.rawLrc || data?.lrc || data?.lyric || '');
  if (!text) return null;
  const tlyric = typeof data === 'string' ? ''
    : pick(data?.tlyric || data?.translation || data?.trans || '');
  // 0.21 逐字轨可选字段（插件自愿提供，格式由解析层探测校验）
  const word = typeof data === 'string' ? ''
    : pick(data?.wordLrc || data?.yrc || data?.lxlyric || '');
  return { lrc: text, tlyric, word };
}

function toTrack(plugin, clean) {
  return {
    id: `plugin:${plugin.id}:${clean.rawId}`,
    source: `plugin:${plugin.id}`,
    sourceId: clean.rawId,
    title: clean.title,
    artist: clean.artist,
    album: clean.album,
    duration: clean.duration,
    artwork: clean.artwork,
    audioUrl: null,
    // 原始条目透传给 getMediaSource/getLyric（插件靠它定位歌曲，已过大小校验）
    pluginItem: clean.item,
  };
}

function createPluginSource(plugin) {
  return {
    id: `plugin:${plugin.id}`,
    name: plugin.platform || plugin.id,
    requiresAuth: false,
    isReady: () => Boolean(plugin.enabled),
    hint: plugin.enabled ? '' : '插件已禁用，在设置里启用',
    async search(query, { limit = 20, signal } = {}) {
      const data = await pluginApi(plugin.id, 'search', {
        q: query, page: 1, type: 'music',
      }, signal);
      return sanitizePluginSearchItems(plugin, data, limit);
    },
    async resolveUrl(track, { signal, qualityTier, retryCap } = {}) {
      const data = await pluginApi(plugin.id, 'media', {
        item: JSON.stringify(track.pluginItem || { id: track.sourceId }),
        // 0.16：按用户档位映射 MusicFree quality；插件可忽略，实际档位不虚标
        quality: pluginQuality(qualityTier, retryCap),
      }, signal);
      const url = typeof data === 'string' ? data : data?.url;
      if (!validStreamUrl(url)) {
        throw new AppError('PLUGIN_NO_STREAM', '插件未返回可用播放地址', { retriable: true });
      }
      // B站等源需要 Referer 等请求头：校验后挂到 track 上，player.js 原生 load 时透传
      track.headers = sanitizeStreamHeaders(isPlainObject(data) ? data.headers : null);
      // 插件自报实际音质才标注（限长防污染 UI），未报则留空显示未知
      const reported = isPlainObject(data) ? data.quality : null;
      // 0.17.1：音质标签只留纯文本字符，渲染层另有 escapeHtml 双保险
      track.qualityLabel = typeof reported === 'string' && reported.length <= 32
        ? reported.replace(/[<>"'&]/g, '') : '';
      return url;
    },
    async getLyric(track) {
      const data = await pluginApi(plugin.id, 'lyric', {
        item: JSON.stringify(track.pluginItem || { id: track.sourceId }),
      });
      return sanitizeLyric(data);
    },
  };
}

/* ---------------- LX 协议（仅取链） ---------------- */

/** Sonic 音源 id -> LX 源键（kw 酷我/kg 酷狗/tx QQ/wy 网易云/mg 咪咕/local 本地） */
export const LX_SOURCE_KEY = {
  kuwo: 'kw', bodian: 'kw', kugou: 'kg', qqmusic: 'tx', netease: 'wy', local: 'local',
};

function formatInterval(duration) {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const m = Math.floor(duration / 60);
  const sec = Math.floor(duration % 60);
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** Sonic 曲目 -> LX musicInfo（旧形状，见 LX 自定义源协议） */
export function toLxMusicInfo(track, lxKey) {
  const info = {
    name: track.title || '',
    singer: track.artist || '',
    source: lxKey,
    songmid: track.sourceId ?? '',
    interval: formatInterval(track.duration),
    albumName: track.album || '',
    img: track.artwork || '',
    typeUrl: {},
    albumId: track.albumId ?? '',
    types: [],
    _types: {},
  };
  if (lxKey === 'tx') {
    info.strMediaMid = track.mediaMid || '';
    if (track.songId !== undefined) info.songId = track.songId;
    info.albumMid = track.albumMid || '';
  }
  if (lxKey === 'kg') {
    info.hash = track.hash || track.sourceId || '';
    info.albumAudioId = track.albumAudioId || '';
  }
  if (lxKey === 'mg') info.copyrightId = track.copyrightId || track.sourceId || '';
  if (lxKey === 'local') {
    info.filePath = track.filePath || String(track.sourceId || '');
    info.songmid = info.filePath;
    info.ext = track.ext || '';
  }
  return info;
}

async function lxRequest(plugin, source, action, info, signal) {
  return pluginApi(plugin.id, 'lx', {
    payload: JSON.stringify({ source, action, info }),
  }, signal);
}

function createLxSource(plugin) {
  return {
    id: `lx:${plugin.id}`,
    name: `${plugin.platform || plugin.id}（LX·仅取链）`,
    requiresAuth: false,
    noSearch: true, // LX 协议无搜索动作，不参与聚合搜索
    lxPlugin: plugin,
    isReady: () => Boolean(plugin.enabled),
    hint: plugin.enabled ? 'LX 源仅取链，不提供搜索' : '插件已禁用，在设置里启用',
    async search() { return []; },
    async resolveUrl(track, { signal, qualityTier, retryCap } = {}) {
      const lxKey = track.lxSourceKey || LX_SOURCE_KEY[track.origSource || track.source];
      if (!lxKey) throw new AppError('LX_NO_SOURCE', '该曲目来源无对应 LX 源键', { retriable: true });
      // 音质（0.16）：声明档内选不超过用户档位上限的最高档，降档重试再退一档；local 传 null
      const quality = lxKey === 'local' ? null
        : lxQuality(plugin.lxQualitys || [], qualityTier, retryCap);
      const url = await lxRequest(plugin, lxKey, 'musicUrl', {
        type: quality,
        musicInfo: toLxMusicInfo(track, lxKey),
      }, signal);
      if (!validStreamUrl(url)) {
        throw new AppError('LX_NO_STREAM', 'LX 源未返回可用播放地址', { retriable: true });
      }
      track.qualityLabel = quality || track.qualityLabel || '';
      return url;
    },
    async getLyric(track) {
      // LX 协议 lyric 仅 local 源；其余源如实返回 null，不假装
      const lxKey = track.lxSourceKey || LX_SOURCE_KEY[track.origSource || track.source];
      if (lxKey !== 'local') return null;
      const data = await lxRequest(plugin, 'local', 'lyric', {
        type: 'music',
        musicInfo: toLxMusicInfo(track, 'local'),
      });
      return sanitizeLyric(data);
    },
    async getPic(track) {
      const data = await lxRequest(plugin, 'local', 'pic', {
        type: 'music',
        musicInfo: toLxMusicInfo(track, 'local'),
      });
      return validArtwork(data);
    },
  };
}

/** 把已启用插件注册进音源表（重复调用先清旧注册）。 */
export function registerPluginSources() {
  for (let i = sourceList.length - 1; i >= 0; i--) {
    const id = String(sourceList[i].id);
    if (id.startsWith('plugin:') || id.startsWith('lx:')) sourceList.splice(i, 1);
  }
  if (!nativeBridge) return [];
  const plugins = listPlugins();
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    if (plugin.protocol === 'lx') {
      sourceList.push(createLxSource(plugin));
      continue;
    }
    // 歌词专用插件（无 getMediaSource，如歌词千寻）不注册为音乐搜索源，
    // 避免聚合搜索被歌词结果/空结果污染；歌词能力经 lyric 接口单独用。
    const caps = plugin.capabilities || [];
    if (caps.includes('getMediaSource')) {
      sourceList.push(createPluginSource(plugin));
    }
  }
  return plugins;
}

/* ---------------- 导入与管理（设置页调用） ---------------- */

/** 扫描待导入脚本（粘贴/文件文本），返回扫描结果 + pendingId。 */
export function scanPluginImport(text, sourceLabel, sourceUrl = '') {
  if (!nativeBridge) throw new Error('插件导入仅在安卓 App 内可用');
  return JSON.parse(nativeBridge.pluginScanImport(JSON.stringify({
    text, sourceLabel, sourceUrl,
  })));
}

/** 从链接导入：原生下载+扫描后经 window.__sonicPluginImportScanned 回调结果。 */
export function importPluginFromUrl(url) {
  if (!nativeBridge) throw new Error('插件导入仅在安卓 App 内可用');
  nativeBridge.pluginImportUrl(url);
}

export function confirmPluginInstall(pendingId) {
  const result = JSON.parse(nativeBridge.pluginConfirmInstall(pendingId));
  if (!result.ok) throw new Error(result.error?.message || '安装失败');
  registerPluginSources();
  return result.plugin;
}

export function setPluginEnabled(id, enabled) {
  const result = JSON.parse(nativeBridge.pluginSetEnabled(id, enabled));
  if (!result.ok) throw new Error(result.error?.message || '操作失败');
  registerPluginSources();
  return result.plugin;
}

export function setPluginAllowPrivate(id, allow) {
  const result = JSON.parse(nativeBridge.pluginSetAllowPrivate(id, allow));
  if (!result.ok) throw new Error(result.error?.message || '操作失败');
  return result.plugin;
}

export function removePlugin(id) {
  const result = JSON.parse(nativeBridge.pluginRemove(id));
  if (!result.ok) throw new Error(result.error?.message || '移除失败');
  registerPluginSources();
}
