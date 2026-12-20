import { AppError } from '../core/utils.js';
import { state, updateSettings, updatePlatform } from '../core/state.js';
import { sourceList } from './index.js';
import { createPlatformSource } from './platform/sdk.js';
import { tokenSet, tokenGet, tokenClear } from '../core/token-store.js';

/**
 * 自定义音源导入。
 *
 * 支持的配置是一份「HTTP 接口描述」：
 *   baseUrl + 搜索路径 + 取流路径 + 字段映射，
 * 由 platform/sdk.js 的 createPlatformSource 统一执行。
 *
 * 不执行任何远程 JS。MusicFree / LX Music 插件脚本、青听启用清单
 * 都会在导入阶段被识别并给出明确原因。
 */

const MAX_SOURCES = 8;
const ID_RE = /^[a-z0-9_-]{1,24}$/i;
const PREFIX = 'custom_';

function uid() {
  return `src_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 去掉 BOM、块注释、行注释与尾逗号后再解析 */
function parseLoose(text) {
  const clean = String(text)
    .replace(/^\uFEFF/, '')
    .replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1')
    .trim();
  return JSON.parse(clean);
}

function pickString(obj, key) {
  const v = obj?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function normalizeHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  Object.entries(raw).slice(0, 12).forEach(([k, v]) => {
    if (typeof k !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(k)) return;
    if (typeof v !== 'string' || v.length > 512) return;
    out[k] = v;
  });
  return out;
}

/**
 * 校验并规范化配置。
 * @returns {{ id:string, name:string, baseUrl:string, token:string, authMode:string,
 *   headers:Record<string,string>, search:object, stream:object|null }}
 */
export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AppError('IMPORT_INVALID', '配置必须是一个 JSON 对象', { retriable: false });
  }

  const name = pickString(raw, 'name');
  if (!name) throw new AppError('IMPORT_INVALID', '配置缺少 name', { retriable: false });

  const baseUrl = pickString(raw, 'baseUrl') || pickString(raw, 'apiBase');
  if (!baseUrl) throw new AppError('IMPORT_INVALID', '配置缺少 baseUrl', { retriable: false });
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new AppError('IMPORT_INVALID', 'baseUrl 不是合法的 URL', { retriable: false });
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new AppError('IMPORT_INVALID', 'baseUrl 只支持 http / https', { retriable: false });
  }

  const search = raw.search && typeof raw.search === 'object' ? raw.search : null;
  if (!search || !pickString(search, 'path')) {
    throw new AppError('IMPORT_INVALID', '配置缺少 search.path', { retriable: false });
  }

  const pickSrc = raw.pick && typeof raw.pick === 'object' ? raw.pick : search;
  const list = pickString(pickSrc, 'list');
  const idField = pickString(pickSrc, 'id');
  if (!list) throw new AppError('IMPORT_INVALID', '配置缺少结果列表路径（search.list）', { retriable: false });
  if (!idField) throw new AppError('IMPORT_INVALID', '配置缺少唯一标识字段（search.id）', { retriable: false });

  const stream = raw.stream && typeof raw.stream === 'object' && pickString(raw.stream, 'path')
    ? {
      path: pickString(raw.stream, 'path'),
      idParam: pickString(raw.stream, 'idParam') || 'id',
      url: pickString(raw.stream, 'url') || 'url',
    }
    : null;

  const audioUrl = pickString(pickSrc, 'audioUrl');
  if (!stream && !audioUrl) {
    throw new AppError(
      'IMPORT_INVALID',
      '配置既没有 stream.path，也没有 search.audioUrl，无法获得播放地址',
      { retriable: false },
    );
  }

  const rawId = pickString(raw, 'id');
  const id = rawId && ID_RE.test(rawId) ? rawId.toLowerCase() : uid();

  return {
    id,
    name: name.slice(0, 40),
    baseUrl,
    token: pickString(raw, 'token') || '',
    authMode: raw.auth === 'query' ? 'query' : 'header',
    headers: normalizeHeaders(raw.headers),
    search: {
      path: search.path,
      queryParam: pickString(search, 'queryParam') || 'q',
      limitParam: pickString(search, 'limitParam') || 'limit',
      pick: {
        list,
        id: idField,
        title: pickString(pickSrc, 'title') || 'title',
        artist: pickString(pickSrc, 'artist') || null,
        album: pickString(pickSrc, 'album') || null,
        duration: pickString(pickSrc, 'duration') || null,
        durationUnit: pickSrc.durationUnit === 'ms' ? 'ms' : 's',
        artwork: pickString(pickSrc, 'artwork') || null,
        audioUrl,
      },
    },
    stream,
  };
}

function buildSource(cfg) {
  const fullId = `${PREFIX}${cfg.id}`;
  const src = createPlatformSource({
    id: fullId,
    name: cfg.name,
    requiresAuth: Boolean(cfg.tokenConfigured),
    auth: { mode: cfg.authMode },
    headers: cfg.headers,
    creds: () => ({ apiBase: cfg.baseUrl, token: tokenGet(fullId) }),
    endpoints: { search: cfg.search.path, stream: cfg.stream?.path || null, featured: null },
    queryParam: cfg.search.queryParam,
    limitParam: cfg.search.limitParam,
    idParam: cfg.stream?.idParam || 'id',
    pick: { ...cfg.search.pick, stream: cfg.stream?.url || null },
  });

  const originalResolve = src.resolveUrl.bind(src);
  src.resolveUrl = async (track, opts = {}) => {
    if (!cfg.stream && !track.audioUrl) {
      throw new AppError('CUSTOM_NO_STREAM', `${cfg.name} 未配置取流接口`, { retriable: false });
    }
    return originalResolve(track, opts);
  };
  return src;
}

/** 按当前设置重建自定义音源（幂等，可反复调用） */
export function registerCustomSources() {
  for (let i = sourceList.length - 1; i >= 0; i -= 1) {
    if (sourceList[i].id.startsWith(PREFIX)) sourceList.splice(i, 1);
  }
  (state.settings.customSources || []).forEach((cfg) => {
    try {
      sourceList.push(buildSource(cfg));
    } catch (err) {
      console.warn('[custom] 音源构建失败', cfg?.id, err);
    }
  });
}

function persist(list) {
  const stored = list.map((cfg) => {
    const { token, ...rest } = cfg;
    // 只有本次导入的 cfg 带 token 字段才动加密存储；存量 cfg 保留原状态
    const tokenConfigured = 'token' in cfg
      ? (token ? tokenSet(`${PREFIX}${cfg.id}`, token) : (tokenClear(`${PREFIX}${cfg.id}`), false))
      : Boolean(cfg.tokenConfigured);
    return { ...rest, tokenConfigured };
  });
  updateSettings({ customSources: stored });
  stored.forEach((cfg) => {
    updatePlatform(`${PREFIX}${cfg.id}`, { apiBase: cfg.baseUrl, tokenConfigured: cfg.tokenConfigured });
  });
  registerCustomSources();
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) {
      throw new AppError('IMPORT_FETCH', `配置下载失败（HTTP ${res.status}）`, { retriable: false });
    }
    return await res.text();
  } catch (err) {
    if (err instanceof AppError) throw err;
    const aborted = err?.name === 'AbortError';
    throw new AppError(
      'IMPORT_FETCH',
      aborted ? '配置下载超时' : '配置下载失败，可能是网络或跨域限制',
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
  }
}

/** 解析文本并识别已知的不可执行格式 */
export function importConfig(text) {
  let raw;
  try {
    raw = parseLoose(text);
  } catch {
    if (/module\.exports|@name\s|require\(['"]axios|musicfree|lx-music/i.test(text)) {
      throw new AppError(
        'IMPORT_PLUGIN',
        '这是 MusicFree / LX Music 插件脚本，需要 Node 侧插件运行时；当前版本只接受 JSON 接口配置',
        { retriable: false },
      );
    }
    throw new AppError('IMPORT_PARSE', '内容不是合法的 JSON 配置', { retriable: false });
  }

  if (Array.isArray(raw?.lines)) {
    throw new AppError(
      'IMPORT_APP_CONFIG',
      `这是青听（QingMusic）的启用清单，共 ${raw.lines.length} 个源；文件里只有函数名，没有接口地址，无法直接导入`,
      { retriable: false },
    );
  }

  const cfg = normalizeConfig(raw);
  if (cfg.token && !tokenSet(`${PREFIX}${cfg.id}`, cfg.token)) {
    throw new AppError('IMPORT_TOKEN_STORE', '令牌无法存入本机加密存储，导入已取消（配置未保存）', { retriable: false });
  }
  const list = [...(state.settings.customSources || [])];
  if (list.length >= MAX_SOURCES) {
    throw new AppError('IMPORT_LIMIT', `最多导入 ${MAX_SOURCES} 个自定义音源`, { retriable: false });
  }
  const idx = list.findIndex((c) => c.id === cfg.id);
  if (idx >= 0) list[idx] = cfg;
  else list.push(cfg);

  persist(list);
  return cfg;
}

export async function importFromUrl(url) {
  const text = await fetchText(url);
  return importConfig(text);
}

export function removeCustomSource(id) {
  const list = (state.settings.customSources || []).filter((c) => c.id !== id);
  updateSettings({ customSources: list });
  tokenClear(`${PREFIX}${id}`);
  updatePlatform(`${PREFIX}${id}`, { apiBase: '', tokenConfigured: false });
  registerCustomSources();
}

/** 供 UI 展示：配置示例 */
export const CUSTOM_SCHEMA_SAMPLE = {
  name: '我的 NAS',
  baseUrl: 'https://nas.example.com/api',
  token: '',
  search: {
    path: '/search',
    queryParam: 'q',
    list: 'data.songs',
    id: 'id',
    title: 'name',
    artist: 'artist',
    album: 'album',
    duration: 'duration',
    artwork: 'cover',
    audioUrl: 'url',
  },
};

/**
 * 可直接使用的示例：自建 Binaryify/NeteaseCloudMusicApi
 *   npm i NeteaseCloudMusicApi@4.34.1 && node node_modules/NeteaseCloudMusicApi/app.js
 * 默认监听 http://localhost:3000
 */
export const NETEASE_SELF_HOST_SAMPLE = {
  name: '网易云（本地 API）',
  baseUrl: 'http://localhost:3000',
  search: {
    path: '/search',
    queryParam: 'keywords',
    limitParam: 'limit',
    list: 'result.songs',
    id: 'id',
    title: 'name',
    artist: 'artists.0.name',
    album: 'album.name',
    duration: 'duration',
    durationUnit: 'ms',
  },
  stream: { path: '/song/url', idParam: 'id', url: 'data.0.url' },
};
