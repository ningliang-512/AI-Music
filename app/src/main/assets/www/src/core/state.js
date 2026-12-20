import { emit } from './bus.js';
import * as storage from './storage.js';
import { stripStoredAudioUrl } from './utils.js';
import { migrateLegacyTokens, tokenSet, tokenClear } from './token-store.js';

// 0.34.1：令牌不进 settings/localStorage，只留 tokenConfigured 状态位
const defaultPlatform = {
  netease: { apiBase: '', tokenConfigured: false },
  qq: { apiBase: '', tokenConfigured: false },
  kugou: { apiBase: '', tokenConfigured: false },
};

const defaultSettings = {
  theme: 'light',
  jamendoClientId: '',
  jamendoEnabled: false, // 0.31.2 默认隐藏（CC 曲库与日常听歌不匹配），账号页可开回
  archiveEnabled: false, // 0.31.2 默认隐藏（公版录音、当前网络不可达），账号页可开回
  volume: 0.8,
  muted: false,
  shuffle: false,
  repeat: 'off',
  autoFallback: true, // 播不了（会员/试听/取链失败）时自动换源
  qualityTier: 'lossless', // 0.16 音质优先档位 lossless/high/standard
  playbackSpeed: 1, // 0.20 倍速档位（仅原生路径）
  lyricFontIndex: 1, // 0.20 歌词字号档位下标（CSS px 13/15/17/19/21）
  lyricOffsetMs: 200, // 0.20 全局歌词偏移，默认含原 +0.2s 基线
  lyricBilingual: true, // 0.20 双语副行开关
  lyricOffsets: {}, // 0.20 单曲偏移 {标准化键: ms}，换源沿用
  loudnessEnabled: true, // 0.28 响度均衡开关（原生为准，JS 镜像供备份）
  loudnessStrength: 'standard', // 0.28 轻柔/标准/强力
  localRecommendEnabled: true, // 0.29 本地每日推荐/相似歌曲（关后不发偏好搜索）
  searchExcludePreview: false, // 0.41 搜索排除试听持久化
  hintsSeen: {}, // 0.41 一次性提示标记
  platform: defaultPlatform,
};

const savedSettings = storage.read('settings', {});
const savedPlatform = savedSettings.platform || {};

/** 应用级 UI / 业务状态（播放器实时状态单独在 player.js 中） */
export const state = {
  route: 'discover',
  routeParam: null,
  query: '',
  sourceFilter: 'all',
  searchFilters: { excludePreview: !!savedSettings.searchExcludePreview }, // 0.41 持久化到 settings
  reportPeriod: 'week', // 0.33 听歌报告周期 week/month（仅内存）
  search: { status: 'idle', tracks: [], errors: [], seq: 0 },
  discover: { status: 'idle', tracks: [], errors: [] },
  // 0.29 本地每日推荐：status idle/loading/ok/empty/cold/error/off
  dailyRec: { status: 'idle', tracks: [], date: '' },
  // 0.15：读旧存量时剥离已落盘的 http/https 播放地址（过期/token 隐患），
  // 下次保存即以剥离后的形态写回；播放时重新 resolveUrl 取链。
  playlists: (storage.read('playlists', []) || []).map((pl) => ({
    ...pl,
    tracks: (pl?.tracks || []).map(stripStoredAudioUrl),
  })),
  favorites: (storage.read('favorites', []) || []).map(stripStoredAudioUrl),
  history: (storage.read('history', []) || []).map(stripStoredAudioUrl),
  settings: {
    ...defaultSettings,
    ...savedSettings,
    platform: {
      ...savedPlatform,
      netease: { ...defaultPlatform.netease, ...(savedPlatform.netease || {}) },
      qq: { ...defaultPlatform.qq, ...(savedPlatform.qq || {}) },
      kugou: { ...defaultPlatform.kugou, ...(savedPlatform.kugou || {}) },
    },
  },
  local: { mounted: false, count: 0, name: '', mediaCount: 0, mediaPermission: 'unknown' },
};

// 0.34.1：旧版明文令牌迁入加密存储并从落盘 settings 剥离（一次性）
if (migrateLegacyTokens(state.settings)) {
  try { storage.write('settings', state.settings); } catch { /* 下次保存再剥离 */ }
}

/** 浅合并状态并广播 */
export function patch(partial) {
  Object.assign(state, partial);
  emit('state', partial);
}

export function savePlaylists() {
  storage.write('playlists', state.playlists);
}

export function saveFavorites() {
  storage.write('favorites', state.favorites);
}

export function saveHistory() {
  storage.write('history', state.history);
}

export function saveSettings() {
  migrateLegacyTokens(state.settings); // 兜底：token 永不落盘
  storage.write('settings', state.settings);
}

export function updateSettings(partial) {
  Object.assign(state.settings, partial);
  try {
    saveSettings();
  } catch (err) {
    emit('storage:error', err);
  }
  emit('settings', state.settings);
}

/** 平台凭证按音源局部更新，避免浅合并把整个 platform 覆盖掉 */
export function updatePlatform(id, partial) {
  const current = state.settings.platform[id] || { apiBase: '', tokenConfigured: false };
  const next = { ...current, ...partial };
  if ('token' in next) {
    next.tokenConfigured = next.token ? tokenSet(id, next.token) : (tokenClear(id), false);
    delete next.token;
  }
  state.settings.platform[id] = next;
  try {
    saveSettings();
  } catch (err) {
    emit('storage:error', err);
  }
  emit('settings', state.settings);
}
