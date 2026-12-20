/**
 * 通用错误类型与工具函数。
 */

/** 统一应用错误：所有可预期错误都必须带上 code，便于 UI 分类处理 */
export class AppError extends Error {
  /**
   * @param {string} code 见 README「错误码表」
   * @param {string} message 面向用户的中文提示
   * @param {{ cause?: any, retriable?: boolean, meta?: object }} [opts]
   */
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.cause = opts.cause;
    this.retriable = opts.retriable ?? false;
    this.meta = opts.meta;
  }
}

export const isAbortError = (err) =>
  err && (err.name === 'AbortError' || err.code === 20 || err.code === 'ABORT_ERR');

/**
 * 带超时的 JSON 请求。超时/网络错误统一转换为 AppError。
 * @param {string} url
 * @param {{ signal?: AbortSignal, timeout?: number, headers?: Record<string,string> }} [opts]
 */
export async function fetchJson(url, opts = {}) {
  const { signal, timeout = 8000, headers } = opts;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), timeout);
  const onAbort = () => ctrl.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json', ...headers },
      mode: 'cors',
      credentials: 'omit',
    });
    if (!res.ok) {
      throw new AppError('SOURCE_HTTP', `音源返回 HTTP ${res.status}`, {
        retriable: res.status >= 500 || res.status === 429,
        meta: { status: res.status, url },
      });
    }
    return await res.json();
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err?.name === 'TimeoutError') {
      throw new AppError('SOURCE_TIMEOUT', '音源响应超时', { cause: err, retriable: true, meta: { url } });
    }
    if (isAbortError(err)) throw err; // 主动取消，交由调用方忽略
    throw new AppError('SOURCE_NETWORK', '无法连接音源（网络或跨域限制）', {
      cause: err,
      retriable: true,
      meta: { url },
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** 秒 -> m:ss */
export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const s = Math.floor(seconds % 60);
  const m = Math.floor(seconds / 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 歌手归一键（0.30 统一口径）：画像/反馈/过滤共用，避免各模块规则不一致。 */
export const normArtistKey = (v) => String(v || '').toLowerCase()
  .replace(/[\s\-_·・,，.。'’"“”()（）[\]/\\:：;；!！?？&+*]+/g, '');

/** 曲目唯一键：source + sourceId */
export const trackKey = (t) => `${t.source}:${t.sourceId}`;

/** 去重用的归一化键（忽略大小写、空格、括号后缀） */
export function dedupeKey(t) {
  const norm = (v) =>
    String(v || '')
      .toLowerCase()
      .replace(/[（(].*?[)）]/g, '')
      .replace(/[\s\-_·.]+/g, '');
  return `${norm(t.title)}|${norm(t.artist)}`;
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function escapeHtml(input) {
  return String(input ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** 封面 URL 升级 https：0.13 起混合内容/cleartext 全禁，http 封面（如 bilibili 插件拼的
 *  http://i*.hdslb.com、猫耳FM front_cover）会被直接拦截成空白。映射/持久化/渲染层统一升级，
 *  覆盖新搜索结果与历史/收藏/队列里已存的旧 http 封面。不动预置插件（哈希固定）。 */
export function upgradeArtworkUrl(url) {
  if (typeof url !== 'string') return url ?? null;
  if (url.startsWith('//')) return 'https:' + url;
  return url.replace(/^http:\/\//i, 'https://');
}

/**
 * 可落盘的播放地址（0.15）：http/https 临时播放地址一律不持久化——
 * 会过期，查询串里还可能带 token。恢复播放时重新 resolveUrl 取链。
 * 本地 content:// / file:// 是稳定地址且无凭证，保留。
 */
export function persistedAudioUrl(t) {
  const url = t?.audioUrl;
  return typeof url === 'string' && /^(content|file):\/\//i.test(url) ? url : null;
}

/** 读旧存量数据时剥离已落盘的 http/https 播放地址（0.15 前写入的队列/收藏/历史/歌单）。 */
export function stripStoredAudioUrl(t) {
  if (!t || typeof t !== 'object') return t;
  const clean = { ...t, audioUrl: persistedAudioUrl(t) };
  if (Array.isArray(t.altTracks)) {
    clean.altTracks = t.altTracks.map((a) => (a && typeof a === 'object'
      ? { ...a, audioUrl: persistedAudioUrl(a), altTracks: null }
      : a));
  }
  return clean;
}

/** 把曲目裁剪成可持久化的纯数据（去掉运行时字段） */
export function toPersistedTrack(t) {
  return {
    id: t.id,
    source: t.source,
    sourceId: t.sourceId,
    title: t.title,
    artist: t.artist,
    album: t.album ?? null,
    duration: Number.isFinite(t.duration) ? t.duration : null,
    artwork: t.artwork && !t.artwork.startsWith('blob:') ? upgradeArtworkUrl(t.artwork) : null,
    audioUrl: persistedAudioUrl(t),
    ext: t.ext ?? null,
    fileName: t.fileName ?? null,
    // 插件源取链靠原始条目定位（bvid/cid 等），队列/收藏/历史都必须保留
    pluginItem: t.pluginItem ?? null,
    mediaMid: t.mediaMid ?? null,
    // LX 取链候选：原平台与 LX 源键（队列/收藏/历史保留）
    origSource: t.origSource ?? null,
    lxSourceKey: t.lxSourceKey ?? null,
    // 权益标注（vip/paid/preview/null）：搜索徽章与换源排序用
    access: t.access ?? null,
    triedSources: Array.isArray(t.triedSources) ? t.triedSources.slice(0, 8) : null,
    // 同名同歌手备选源曲目（0.10 换源）：只留一层、最多 4 条，避免嵌套膨胀
    altTracks: Array.isArray(t.altTracks)
      ? t.altTracks.slice(0, 4).map((a) => ({ ...toPersistedTrack(a), altTracks: null }))
      : null,
  };
}

/** 统一的曲目对象工厂 */
export function makeTrack(partial) {
  const source = partial.source;
  const sourceId = String(partial.sourceId);
  return {
    id: `${source}:${sourceId}`,
    source,
    sourceId,
    title: partial.title?.trim() || '未知曲目',
    artist: partial.artist?.trim() || '未知艺人',
    album: partial.album ?? null,
    duration: Number.isFinite(partial.duration) ? partial.duration : null,
    artwork: upgradeArtworkUrl(partial.artwork ?? null),
    audioUrl: partial.audioUrl ?? null,
    ext: partial.ext ?? null,
    fileName: partial.fileName ?? null,
    mediaMid: partial.mediaMid ?? null,
    access: partial.access ?? null,
  };
}
