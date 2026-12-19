import { fetchJson, makeTrack, AppError } from '../core/utils.js';

/**
 * Audius 公开 API 音源（只读、无需 API Key）。
 * 文档：https://docs.audius.org/api
 * 节点地址通过 https://api.audius.co 动态获取。
 */
const APP_NAME = 'SonicPlayer';
let node = null;
let nodeInflight = null;

async function getNode(signal) {
  if (node) return node;
  if (!nodeInflight) {
    nodeInflight = fetchJson('https://api.audius.co', { signal })
      .then((json) => {
        const first = json?.data?.[0];
        if (!first) throw new AppError('SOURCE_UNAVAILABLE', 'Audius 无可用节点');
        node = first;
        return first;
      })
      .finally(() => { nodeInflight = null; });
  }
  return nodeInflight;
}

function mapTrack(raw, host) {
  return makeTrack({
    source: 'audius',
    sourceId: raw.id,
    title: raw.title,
    artist: raw.user?.name || raw.user?.handle || '未知艺人',
    album: null,
    duration: raw.duration ?? null,
    artwork: raw.artwork?.['480x480'] || raw.artwork?.['150x150'] || null,
    audioUrl: `${host}/v1/tracks/${raw.id}/stream?app_name=${APP_NAME}`,
  });
}

export const audiusSource = {
  id: 'audius',
  name: 'Audius',
  requiresAuth: false,
  hint: '去中心化公开音乐库，无需登录',

  isReady() {
    return true;
  },

  async search(query, { signal, limit = 20 } = {}) {
    const host = await getNode(signal);
    const url = `${host}/v1/tracks/search?query=${encodeURIComponent(query)}&limit=${limit}&app_name=${APP_NAME}`;
    const json = await fetchJson(url, { signal });
    return (json?.data ?? []).map((t) => mapTrack(t, host));
  },

  async featured({ signal, limit = 12 } = {}) {
    const host = await getNode(signal);
    const url = `${host}/v1/tracks/trending?limit=${limit}&app_name=${APP_NAME}`;
    const json = await fetchJson(url, { signal });
    return (json?.data ?? []).map((t) => mapTrack(t, host));
  },

  async resolveUrl(track, { signal } = {}) {
    if (track.audioUrl && /^https?:/i.test(track.audioUrl)) return track.audioUrl;
    const host = await getNode(signal);
    return `${host}/v1/tracks/${track.sourceId}/stream?app_name=${APP_NAME}`;
  },
};
