import { fetchJson, makeTrack, AppError } from '../core/utils.js';
import { state } from '../core/state.js';

/**
 * Jamendo 音源：CC 授权音乐库，需在 https://devportal.jamendo.com 免费申请 client_id。
 * client_id 由用户在设置页填写，仅保存在本机 localStorage。
 */
const BASE = 'https://api.jamendo.com/v3.0';

function clientId() {
  return (state.settings.jamendoClientId || '').trim();
}

function mapTrack(raw) {
  return makeTrack({
    source: 'jamendo',
    sourceId: raw.id,
    title: raw.name,
    artist: raw.artist_name || '未知艺人',
    album: raw.album_name || null,
    duration: Number(raw.duration) || null,
    artwork: raw.image || raw.album_image || null,
    audioUrl: raw.audio || null,
  });
}

export const jamendoSource = {
  id: 'jamendo',
  name: 'Jamendo',
  requiresAuth: true,
  hint: '在设置中填写免费 client_id 后可用（CC 授权音乐）',

  isReady() {
    return Boolean(clientId());
  },

  async search(query, { signal, limit = 20 } = {}) {
    const id = clientId();
    if (!id) {
      throw new AppError('SOURCE_NOT_CONFIGURED', '未配置 Jamendo client_id，请到设置页填写', { retriable: false });
    }
    const url = `${BASE}/tracks/?client_id=${encodeURIComponent(id)}&format=json&limit=${limit}`
      + `&search=${encodeURIComponent(query)}&audioformat=mp32&include=musicinfo`;
    const json = await fetchJson(url, { signal });
    if (json?.headers?.status && json.headers.status !== 'success') {
      throw new AppError('SOURCE_HTTP', `Jamendo: ${json.headers.error_message || '请求失败'}`);
    }
    return (json?.results ?? []).map(mapTrack);
  },

  async featured({ signal, limit = 12 } = {}) {
    const id = clientId();
    if (!id) return [];
    const url = `${BASE}/tracks/?client_id=${encodeURIComponent(id)}&format=json&limit=${limit}`
      + '&featured=1&audioformat=mp32';
    const json = await fetchJson(url, { signal });
    return (json?.results ?? []).map(mapTrack);
  },

  async resolveUrl(track, { signal } = {}) {
    if (track.audioUrl && /^https?:/i.test(track.audioUrl)) return track.audioUrl;
    // 0.15 起播放地址不落盘：收藏/历史/恢复队列按 id 重新取链
    const id = clientId();
    if (!id) {
      throw new AppError('SOURCE_NOT_CONFIGURED', '未配置 Jamendo client_id，请到设置页填写', { retriable: false });
    }
    const url = `${BASE}/tracks/?client_id=${encodeURIComponent(id)}&format=json`
      + `&id=${encodeURIComponent(track.sourceId)}&audioformat=mp32`;
    const json = await fetchJson(url, { signal });
    const audio = json?.results?.[0]?.audio;
    if (audio && /^https?:/i.test(audio)) return audio;
    throw new AppError('SOURCE_UNAVAILABLE', '该 Jamendo 曲目没有可播放地址');
  },
};
