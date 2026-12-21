import { fetchJson, makeTrack, AppError } from '../../core/utils.js';
import { state } from '../../core/state.js';
import { tokenGet } from '../../core/token-store.js';

/**
 * 平台接入 SDK（网易云 / QQ 音乐 / 酷狗）。
 *
 * 定位：面向已获得平台官方开放平台（合作方 / 内容方）凭证的接入场景。
 * 每个平台只需提供一份「配置」描述：接口路径 + 返回字段路径 + 参数名，
 * 由本文件统一完成鉴权、限流、错误映射与 Track 归一化。
 *
 * 平台开放能力、接口路径、字段名以你申请到的官方文档为准，替换 CONFIG 中对应值即可。
 * 本 SDK 不包含任何加密/签名实现：若你的合作接口要求自定义签名，在 `sign()` 中注入。
 */

const MIN_INTERVAL_MS = 220;
const lastCallAt = new Map();

export function getCreds(platformId) {
  const entry = state.settings.platform?.[platformId] || {};
  return { apiBase: entry.apiBase || '', token: tokenGet(platformId) };
}

export function hasCreds(platformId) {
  const entry = state.settings.platform?.[platformId] || {};
  return Boolean(entry.apiBase && entry.tokenConfigured);
}

/** 按 'a.b.0.c' 形式的路径取值，兼容数组下标 */
export function getPath(obj, path) {
  if (!path) return undefined;
  return String(path).split('.').reduce((acc, key) => {
    if (acc == null) return undefined;
    const idx = Number(key);
    return Number.isInteger(idx) && Array.isArray(acc) ? acc[idx] : acc[key];
  }, obj);
}

/** 可选：为特定平台追加签名头。默认不签名 */
export function sign(/* platformId, url, query */) {
  return {};
}

async function throttle(platformId) {
  const now = Date.now();
  const last = lastCallAt.get(platformId) || 0;
  const wait = MIN_INTERVAL_MS - (now - last);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastCallAt.set(platformId, Date.now());
}

/** {error:{code,message}} 业务错误透传（0.45 抽纯函数与原生 parity 对比）。 */
export function throwIfApiError(json) {
  if (json?.error?.message) {
    throw new AppError(json.error.code || 'PLATFORM_ERROR', json.error.message, { retriable: false });
  }
}

/**
 * 发起一次平台 API 请求。
 * @param {string} platformId
 * @param {string} path 相对 API Base 的路径
 * @param {{ query?: Record<string, any>, signal?: AbortSignal, name?: string, timeout?: number, auth?: { mode?: 'header'|'query', param?: string } }} opts
 */
export async function apiRequest(platformId, path, opts = {}) {
  const {
    query = {}, signal, name = platformId, timeout = 8000, auth = {},
    headers: extraHeaders = {}, allowEmptyToken = false, creds,
  } = opts;
  const provided = typeof creds === 'function' ? creds() : creds;
  const { apiBase, token } = provided || getCreds(platformId);
  if (!apiBase || (!token && !allowEmptyToken)) {
    throw new AppError('PLATFORM_NOT_CONFIGURED', `${name} 尚未配置 API Base 与访问令牌`, { retriable: false });
  }

  let url;
  try {
    const base = apiBase.endsWith('/') ? apiBase : `${apiBase}/`;
    url = new URL(path.replace(/^\//, ''), base);
  } catch (err) {
    throw new AppError('PLATFORM_BAD_BASE', `${name} 的 API Base 不是合法 URL`, { cause: err });
  }
  Object.entries(query).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  });

  // 鉴权位置：多数平台用 Authorization: Bearer；部分平台要求 token 作为查询参数
  const mode = auth.mode === 'query' ? 'query' : 'header';
  const headers = { ...(extraHeaders || {}), ...sign(platformId, url.toString(), query) };
  if (token && mode === 'query') {
    url.searchParams.set(auth.param || 'access_token', token);
  } else if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  await throttle(platformId);

  try {
    const json = await fetchJson(url.toString(), {
      signal,
      timeout,
      headers,
    });
    // 原生音源层/本地代理以 {error:{code,message}} 返回业务错误，透传给 UI
    throwIfApiError(json);
    return json;
  } catch (err) {
    if (err instanceof AppError && err.code === 'SOURCE_HTTP') {
      const status = err.meta?.status;
      if (status === 401 || status === 403) {
        throw new AppError('PLATFORM_AUTH_REQUIRED', `${name} 访问令牌无效或无该接口权限`, { cause: err, retriable: false });
      }
      if (status === 429) {
        throw new AppError('PLATFORM_RATE_LIMITED', `${name} 请求过于频繁，请稍后再试`, { cause: err, retriable: true });
      }
      if (status === 404) {
        throw new AppError('PLATFORM_ENDPOINT_MISSING', `${name} 接口路径不存在，请检查端配置`, { cause: err, retriable: false });
      }
    }
    throw err;
  }
}

function buildArtwork(raw, pick) {
  if (!pick.artwork) return null;
  const value = getPath(raw, pick.artwork);
  if (!value) return null;
  if (pick.artworkTemplate) {
    return pick.artworkTemplate.replace(/\{(\w+)\}/g, (_, key) => {
      const v = key === 'value' ? value : getPath(raw, key);
      return v == null ? '' : encodeURIComponent(String(v));
    });
  }
  return String(value);
}

/**
 * 权益标注（0.10）：只标能从源数据确定的，判断不了返回 null 不乱标。
 * 网易云 fee：0 免费 / 1 VIP / 4 付费专辑 / 8 低音质免费（不标）。
 * 波点 fee>0 为付费曲；QQ fee 由原生层从 pay 字段归一（1=需会员）。
 */
function accessOf(platformId, raw) {
  const fee = Number(raw?.fee);
  if (!Number.isFinite(fee) || fee <= 0) return null;
  if (platformId === 'netease') return fee === 1 ? 'vip' : fee === 4 ? 'paid' : null;
  if (platformId === 'bodian') return 'paid';
  if (platformId === 'qqmusic') return 'vip';
  return null;
}

function mapRaw(raw, pick, platformId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = getPath(raw, pick.id);
  if (id === undefined || id === null || id === '') return null;

  let duration = Number(getPath(raw, pick.duration));
  if (!Number.isFinite(duration)) duration = null;
  else if (pick.durationUnit === 'ms') duration = duration / 1000;

  const track = makeTrack({
    source: platformId,
    sourceId: id,
    title: getPath(raw, pick.title) ?? '未知曲目',
    artist: pick.artist ? getPath(raw, pick.artist) : '未知艺人',
    album: pick.album ? getPath(raw, pick.album) : null,
    duration,
    artwork: buildArtwork(raw, pick),
    audioUrl: pick.audioUrl ? getPath(raw, pick.audioUrl) : undefined,
    mediaMid: pick.mediaMid ? getPath(raw, pick.mediaMid) : undefined,
    access: accessOf(platformId, raw),
  });
  return track;
}

/**
 * 取链参数组装（0.45 抽为纯函数，与原生 NativeResolver.buildParams 双端
 * fixture 对比锁定）：id 参数名按源（QQ songmid / 其余 id），mediamid 透传，
 * cap 为 effectiveCap（档位 baseCap + 降档重试），0 时不下发。
 */
export function streamQueryParams(track, idParam, qualityCap) {
  const query = { [idParam]: track.sourceId };
  if (track.mediaMid) query.mediamid = track.mediaMid;
  // 降档重试：cap=1 跳过无损档，cap=2 再降一档（原生层按源解释）
  if (qualityCap) query.cap = qualityCap;
  return query;
}

/**
 * 取链响应加工（0.45 抽为纯函数，与原生 NativeResolver.processResponse
 * 双端 fixture 对比锁定）：quality/altUrls/headers 挂到 track（preview
 * 抛错前已挂载，与原行为一致）；preview 不冒充、无地址明确报错。
 * error 响应在 apiRequest 层已透传抛出，不进这里。
 */
export function processStreamResponse(config, json, track, streamPath = 'data.url') {
  const name = config.name || config.id;
  if (json?.data?.quality) track.qualityLabel = String(json.data.quality);
  if (Array.isArray(json?.data?.altUrls)) track.altUrls = json.data.altUrls;
  // 部分 CDN 防盗链校验 Referer/UA（网易云 music.126.net 实测 403），
  // 取链时把播放请求头挂到曲目上，原生层按 URL 注入 ExoPlayer。
  if (config.streamHeaders) track.headers = { ...config.streamHeaders };
  if (json?.data?.preview) {
    throw new AppError(
      'PLATFORM_PREVIEW_ONLY',
      `${name} 仅返回试听片段：当前账号无该曲目完整播放权益`,
      { retriable: false },
    );
  }
  const url = getPath(json, streamPath);
  if (!url || !/^https?:/i.test(String(url))) {
    throw new AppError(
      'PLATFORM_NO_STREAM',
      `${name} 未返回可播放地址：该曲目可能需要有效会员授权，或不在你申请到的接口范围内`,
      { retriable: false },
    );
  }
  return String(url);
}

/**
 * 由配置生成一个标准音源适配器（符合 sources/base.js 的 SourceAdapter 约定）。
 */
export function createPlatformSource(config) {
  const {
    id, name, docUrl, endpoints, pick,
    queryParam = 'keyword', idParam = 'id', limitParam = 'limit',
    allowEmptyToken, readyCheck,
  } = config;
  const auth = config.auth || {};
  const requiresAuth = config.requiresAuth !== false;
  const extraHeaders = config.headers || {};
  const credsProvider = typeof config.creds === 'function' ? config.creds : null;
  const baseOpts = { name, auth, headers: extraHeaders, allowEmptyToken: allowEmptyToken ?? !requiresAuth, creds: credsProvider };

  return {
    id,
    name,
    platform: true,
    docUrl,
    requiresAuth,
    get hint() {
      return requiresAuth
        ? `${name}：需在官方开放平台申请凭证后，在设置页填写 API Base 与令牌`
        : `${name}：公开接口，无需凭证`;
    },

    isReady() {
      if (typeof readyCheck === 'function') return Boolean(readyCheck());
      if (credsProvider) return Boolean(credsProvider().apiBase);
      return requiresAuth ? hasCreds(id) : Boolean(getCreds(id).apiBase);
    },

    /** 连通性自检：发一次最小搜索请求，返回条数；鉴权/路径错误会抛出对应错误码 */
    async test() {
      const json = await apiRequest(id, endpoints.search, {
        ...baseOpts,
        query: { [queryParam]: 'test', [limitParam]: 1 },
        timeout: 6000,
      });
      const list = getPath(json, pick.list);
      if (!Array.isArray(list)) {
        throw new AppError('PLATFORM_BAD_RESPONSE', `${name} 返回结构不符合配置（list 路径）`);
      }
      return list.length;
    },

    async search(query, { signal, limit = 20 } = {}) {
      const json = await apiRequest(id, endpoints.search, {
        ...baseOpts,
        signal,
        query: { [queryParam]: query, [limitParam]: limit },
      });
      const list = getPath(json, pick.list) ?? [];
      if (!Array.isArray(list)) {
        throw new AppError('PLATFORM_BAD_RESPONSE', `${name} 返回结构不符合配置（list 路径）`);
      }
      return list.map((raw) => mapRaw(raw, pick, id)).filter(Boolean);
    },

    async featured({ signal, limit = 12 } = {}) {
      if (!endpoints.featured) return [];
      const json = await apiRequest(id, endpoints.featured, {
        ...baseOpts,
        signal,
        query: { [limitParam]: limit },
      });
      const list = getPath(json, pick.list) ?? [];
      return Array.isArray(list) ? list.map((raw) => mapRaw(raw, pick, id)).filter(Boolean) : [];
    },

    async getLyric(track) {
      if (!endpoints.lyric) return null;
      const json = await apiRequest(id, endpoints.lyric, {
        ...baseOpts,
        query: { [idParam]: track.sourceId },
        timeout: 8000,
      });
      // 0.20：原文+翻译同响应返回 {lrc,tlyric}，各自 200KB 上限
      const cap = (v) => (typeof v === 'string' && v.trim() ? v.slice(0, 200 * 1024) : '');
      const lrc = cap(getPath(json, pick.lyric || 'data.lrc'));
      const tlyric = cap(getPath(json, pick.tlyric || 'data.tlyric'));
      // 0.21 逐字轨：网易云 yrc / 波点 wordLrc（真实字时间，解析层校验）
      const word = cap(getPath(json, 'data.yrc')) || cap(getPath(json, 'data.wordLrc'));
      return lrc || word ? { lrc, tlyric, word } : null;
    },

    async resolveUrl(track, opts = {}) {
      if (track.audioUrl && /^https?:/i.test(track.audioUrl)) return track.audioUrl;
      const query = streamQueryParams(track, idParam, opts.qualityCap);
      const json = await apiRequest(id, endpoints.stream, {
        ...baseOpts,
        query,
        signal: opts.signal, // 0.15：切歌取消旧取链请求
      });
      return processStreamResponse(config, json, track, pick.stream);
    },
  };
}
