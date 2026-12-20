/**
 * 配置备份恢复（0.22.0）。纯逻辑：白名单导出 / 校验 / 合并，供 Node 单测。
 *
 * 红线（Claude 审查 P0-1/P0-2 + 豆包敏感审计）：
 * - settings.platform 整体、jamendoClientId、customSources 的凭证与 headers
 *   永不导出（导出文件搜 token/apiBase/client_id 必须为空）；
 * - 曲目只导出白名单字段：剥 audioUrl（含 content:// / file://）、
 *   pluginItem、triedSources、fileName、altTracks；
 * - 插件只导出清单（可选脚本），enabled/allowPrivateNetwork/domains/
 *   srcUrl/sourceUrl/userVariableValues 永不作为生效状态导出，
 *   导入强制禁用+私网关+重扫（原生层执行）。
 */
export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_MAX_BYTES = 10 * 1024 * 1024;
export const BACKUP_APP = 'sonic';

const SETTINGS_WHITELIST = [
  'theme', 'searchExcludePreview', 'hintsSeen', 'volume', 'muted', 'shuffle', 'repeat', 'autoFallback',
  'qualityTier', 'playbackSpeed', 'lyricFontIndex', 'lyricOffsetMs',
  'lyricBilingual', 'lyricOffsets', 'loudnessEnabled', 'loudnessStrength',
  'localRecommendEnabled', 'jamendoEnabled', 'archiveEnabled',
];

const TRACK_WHITELIST = [
  'id', 'source', 'sourceId', 'title', 'artist', 'album', 'duration',
  'artwork', 'ext', 'mediaMid', 'origSource', 'lxSourceKey', 'access',
];

const str = (v, max = 500) => (typeof v === 'string' ? v.slice(0, max) : null);

/** 权益标注合法枚举（0.44）：只有这四种，伪造 'free' 等一律归一为 null。 */
export const TRACK_ACCESS_VALUES = [null, 'vip', 'paid', 'preview'];
export const normalizeTrackAccess = (v) => (TRACK_ACCESS_VALUES.includes(v) ? v : null);
const num = (v) => (Number.isFinite(v) ? v : null);

/** 去掉 URL 里可能带凭证的查询参数；非 http(s) 一律丢弃。 */
export function sanitizeUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  if (/^(content|file|blob):/i.test(url)) return null;
  try {
    const u = new URL(url.startsWith('//') ? `https:${url}` : url);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (/token|key|secret|auth|sign|credential|password|cookie/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    return u.toString().replace(/^http:\/\//i, 'https://');
  } catch {
    return null;
  }
}

export function sanitizeTrack(t) {
  if (!t || typeof t !== 'object') return null;
  const source = str(t.source, 64);
  const sourceId = t.sourceId == null ? null : String(t.sourceId).slice(0, 256);
  if (!source || !sourceId) return null;
  const out = {};
  for (const k of TRACK_WHITELIST) {
    if (k === 'duration') out.duration = num(t.duration);
    else if (k === 'artwork') out.artwork = sanitizeUrl(t.artwork);
    else out[k] = str(t[k], k === 'title' || k === 'artist' || k === 'album' ? 300 : 256);
  }
  out.access = normalizeTrackAccess(t.access); // 0.44 非枚举（含伪造 free）→ null
  out.source = source;
  out.sourceId = sourceId;
  out.id = `${source}:${sourceId}`;
  out.audioUrl = null;
  if (Number.isFinite(t.playedAt)) out.playedAt = t.playedAt;
  return out;
}

const sanitizeTracks = (list, cap) => (Array.isArray(list) ? list : [])
  .slice(0, cap).map(sanitizeTrack).filter(Boolean);

export function sanitizeSettings(settings) {
  const out = {};
  const s = settings && typeof settings === 'object' ? settings : {};
  for (const k of SETTINGS_WHITELIST) {
    if (s[k] === undefined) continue;
    if (k === 'lyricOffsets') {
      const map = {};
      if (s.lyricOffsets && typeof s.lyricOffsets === 'object') {
        for (const [key, v] of Object.entries(s.lyricOffsets).slice(0, 200)) {
          if (Number.isFinite(v)) map[String(key).slice(0, 200)] = Math.max(-5000, Math.min(5000, Math.round(v)));
        }
      }
      out.lyricOffsets = map;
    } else if (typeof s[k] === 'boolean' || Number.isFinite(s[k])) {
      out[k] = s[k];
    } else if (typeof s[k] === 'string') {
      out[k] = s[k].slice(0, 64);
    }
  }
  // 自定义音源：只留接口描述，凭证与 headers 剥离（恢复后重填）
  out.customSources = (Array.isArray(s.customSources) ? s.customSources : [])
    .slice(0, 8).map(sanitizeCustomSource).filter(Boolean);
  return out;
}

export function sanitizeCustomSource(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  const name = str(cfg.name, 40);
  const baseUrl = sanitizeUrl(cfg.baseUrl);
  if (!name || !baseUrl || !cfg.search?.path) return null;
  const pick = cfg.search.pick || {};
  const pickOut = {};
  for (const k of ['list', 'id', 'title', 'artist', 'album', 'duration', 'artwork']) {
    pickOut[k] = str(pick[k], 128);
  }
  pickOut.durationUnit = pick.durationUnit === 'ms' ? 'ms' : 's';
  // pick.audioUrl 是字段路径名而非地址，但含敏感词串会触发导出自检，统一不导出，
  // 恢复时由 stream 接口取链；无 stream 的源恢复后需用户补配置（预览会提示）。
  return {
    id: str(cfg.id, 24) || 'src',
    name,
    baseUrl,
    authMode: cfg.authMode === 'query' ? 'query' : 'header',
    search: {
      path: str(cfg.search.path, 256),
      queryParam: str(cfg.search.queryParam, 64) || 'q',
      limitParam: str(cfg.search.limitParam, 64) || 'limit',
      pick: pickOut,
    },
    stream: cfg.stream?.path ? {
      path: str(cfg.stream.path, 256),
      idParam: str(cfg.stream.idParam, 64) || 'id',
      url: str(cfg.stream.url, 128) || 'url',
    } : null,
  };
}

export function sanitizeEq(eq) {
  if (!eq || typeof eq !== 'object') return null;
  const bands = (list) => (Array.isArray(list) ? list : []).slice(0, 32)
    .map((b) => ({
      centerMilliHz: Math.round(num(b?.centerMilliHz) || 0),
      levelMb: Math.max(-3000, Math.min(3000, Math.round(num(b?.levelMb) || 0))),
    })).filter((b) => b.centerMilliHz > 0);
  const custom = {};
  if (eq.customPresets && typeof eq.customPresets === 'object' && !Array.isArray(eq.customPresets)) {
    for (const [name, curve] of Object.entries(eq.customPresets).slice(0, 20)) {
      const c = bands(curve);
      if (c.length && name.trim()) custom[name.slice(0, 20)] = c;
    }
  }
  const profile = (o) => ({
    enabled: Boolean(o?.enabled),
    preset: str(o?.preset, 20) || '平直',
    basePreset: str(o?.basePreset, 20) || '',
    bands: bands(o?.bands),
  });
  const out = { ...profile(eq), customPresets: custom };
  // 0.26 多设备套：只认基础键与匿名 bt_profile_N，硬件标识一律剥离
  if (eq.deviceProfiles && typeof eq.deviceProfiles === 'object' && !Array.isArray(eq.deviceProfiles)) {
    const ps = {};
    for (const [k, v] of Object.entries(eq.deviceProfiles).slice(0, 32)) {
      if (['speaker', 'wired', 'usb', 'bluetooth', 'unknown'].includes(k) || /^bt_profile_\d+$/.test(k)) ps[k] = profile(v);
    }
    if (Object.keys(ps).length) { out.schemaVersion = 2; out.deviceProfiles = ps; }
  }
  return out;
}

export function sanitizePlugin(p, includeScripts) {
  if (!p || typeof p !== 'object') return null;
  const out = {
    id: str(p.id, 96),
    platform: str(p.platform, 96),
    version: str(p.version, 32) || '',
    author: str(p.author, 96) || '',
    hash: /^[0-9a-f]{64}$/i.test(p.hash || '') ? p.hash.toLowerCase() : '',
    protocol: p.protocol === 'lx' ? 'lx' : 'musicfree',
    description: str(p.description, 500) || '',
    homepage: sanitizeUrl(p.homepage) || '',
    preset: Boolean(p.preset),
  };
  if (!out.id || !out.platform) return null;
  if (includeScripts && typeof p.code === 'string' && p.code && p.code.length <= 1024 * 1024) {
    out.code = p.code;
  }
  return out;
}

/** 组装备份对象（导出前最后一道自检在 assertNoSensitive）。 */
export function buildBackup(data, { includeScripts = false, appVersion = '', now = Date.now() } = {}) {
  const queue = data.queue && typeof data.queue === 'object' ? data.queue : {};
  return {
    app: BACKUP_APP,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appVersion,
    exportedAt: new Date(now).toISOString(),
    settings: sanitizeSettings(data.settings),
    playlists: (Array.isArray(data.playlists) ? data.playlists : []).slice(0, 200).map((pl) => ({
      id: str(pl?.id, 64) || `pl_${Math.random().toString(36).slice(2, 8)}`,
      name: str(pl?.name, 80) || '未命名歌单',
      createdAt: num(pl?.createdAt),
      updatedAt: num(pl?.updatedAt),
      tracks: sanitizeTracks(pl?.tracks, 1000),
    })),
    favorites: sanitizeTracks(data.favorites, 2000),
    history: sanitizeTracks(data.history, 200),
    queue: {
      list: sanitizeTracks(queue.list ?? queue.queue, 300),
      index: Math.max(0, Math.floor(num(queue.index) || 0)),
      position: Math.max(0, Math.floor(num(queue.position) || 0)),
    },
    eq: sanitizeEq(data.eq),
    plugins: (Array.isArray(data.plugins) ? data.plugins : []).slice(0, 64)
      .map((p) => sanitizePlugin(p, includeScripts)).filter(Boolean),
  };
}

const SENSITIVE_RE = /token|apiBase|client_id|content:\/\/|file:\/\/|(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}|bluetooth:[0-9a-f]{8,}/i;

/** 导出自检：敏感串出现即拒绝导出（插件脚本本体除外，其为用户自选打包）。 */
export function assertNoSensitive(backup) {
  const { plugins, ...rest } = backup;
  const manifest = (plugins || []).map(({ code, ...p }) => p);
  const text = JSON.stringify({ ...rest, plugins: manifest });
  const hit = text.match(SENSITIVE_RE);
  if (hit) throw new Error(`备份含敏感字段「${hit[0]}」，已拒绝导出`);
  return true;
}

/** 解析+校验导入文本。返回规范化备份对象，非法抛 Error（中文提示）。 */
export function parseBackup(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('备份文件为空');
  if (new Blob([text]).size > BACKUP_MAX_BYTES) throw new Error('备份文件超过 10MB 上限');
  let raw;
  try { raw = JSON.parse(text); } catch { throw new Error('备份文件不是合法 JSON'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('备份格式不正确');
  if (raw.app !== BACKUP_APP) throw new Error('这不是 Sonic 备份文件');
  if (!Number.isInteger(raw.schemaVersion) || raw.schemaVersion < 1) {
    throw new Error('备份缺少 schemaVersion');
  }
  if (raw.schemaVersion > BACKUP_SCHEMA_VERSION) {
    throw new Error(`备份版本 v${raw.schemaVersion} 高于当前支持的 v${BACKUP_SCHEMA_VERSION}，请先升级 Sonic`);
  }
  // 导入同样过白名单：恶意/手改备份里的凭证与信任字段在此被剥离
  const clean = buildBackup(raw, {
    includeScripts: true,
    appVersion: str(raw.appVersion, 32) || '',
    now: Date.parse(raw.exportedAt) || Date.now(),
  });
  clean.exportedAt = str(raw.exportedAt, 40) || clean.exportedAt;
  const rawPlatform = raw.settings?.platform || {};
  const rawCustom = Array.isArray(raw.settings?.customSources) ? raw.settings.customSources : [];
  clean.ignoredCredentials = Boolean(
    Object.values(rawPlatform).some((e) => e && typeof e.token === 'string' && e.token)
    || rawCustom.some((c) => c && typeof c.token === 'string' && c.token),
  );
  return clean;
}

export function backupSummary(b) {
  return {
    exportedAt: b.exportedAt,
    appVersion: b.appVersion,
    playlists: b.playlists.length,
    playlistTracks: b.playlists.reduce((n, p) => n + p.tracks.length, 0),
    favorites: b.favorites.length,
    history: b.history.length,
    queue: b.queue.list.length,
    customSources: b.settings.customSources?.length || 0,
    eqCustom: b.eq ? Object.keys(b.eq.customPresets).length : 0,
    plugins: b.plugins.length,
    pluginScripts: b.plugins.filter((p) => p.code).length,
    ignoredCredentials: Boolean(b.ignoredCredentials),
  };
}

const trackId = (t) => `${t.source}:${t.sourceId}`;

/**
 * 合并/覆盖计算（纯函数）。current 与 incoming 均为规范化结构
 * {settings, playlists, favorites, history, queue}。
 * merge：收藏/历史/队列按曲目去重合并，歌单同 id 合并曲目、同名不同 id 保留两份，
 * 设置以备份为准（凭证字段不在备份内，调用方保留现值）。
 * overwrite：整体替换。
 */
export function mergeBackupData(current, incoming, mode = 'merge') {
  if (mode === 'overwrite') {
    return {
      settings: incoming.settings,
      playlists: incoming.playlists,
      favorites: incoming.favorites,
      history: incoming.history,
      queue: incoming.queue,
    };
  }
  const mergeTracks = (cur, inc, cap) => {
    const seen = new Set(cur.map(trackId));
    return [...cur, ...inc.filter((t) => !seen.has(trackId(t)))].slice(0, cap);
  };
  const playlists = current.playlists.map((pl) => ({ ...pl, tracks: [...pl.tracks] }));
  for (const inc of incoming.playlists) {
    const hit = playlists.find((p) => p.id === inc.id);
    if (hit) hit.tracks = mergeTracks(hit.tracks, inc.tracks, 1000);
    else playlists.push(inc);
  }
  const history = mergeTracks(incoming.history, current.history, 200)
    .sort((a, b) => (b.playedAt || 0) - (a.playedAt || 0)).slice(0, 200);
  // current.queue 可能是落盘形态 {queue,index,position}，归一为 {list,index,position}
  const cq = current.queue && typeof current.queue === 'object' ? current.queue : {};
  const curQueue = {
    list: Array.isArray(cq.list) ? cq.list : (Array.isArray(cq.queue) ? cq.queue : []),
    index: cq.index || 0,
    position: cq.position || 0,
  };
  return {
    settings: { ...current.settings, ...incoming.settings },
    playlists: playlists.slice(0, 200),
    favorites: mergeTracks(current.favorites, incoming.favorites, 2000),
    history,
    queue: curQueue.list.length ? curQueue : incoming.queue,
  };
}
