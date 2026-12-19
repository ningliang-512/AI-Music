import { fetchJson, makeTrack, AppError } from '../core/utils.js';

/**
 * iTunes Search 公开音源（无需凭证，30 秒试听片段）。
 * 覆盖主流曲库，适合「先搜到、听片段、再决定是否购买/收藏」的场景。
 * 文档：https://performance-partners.apple.com/search-api
 *
 * 注意：返回的 previewUrl 是平台公开提供的试听音频，不是完整曲目。
 */

const ENDPOINT = 'https://itunes.apple.com/search';

function artwork(url) {
  if (!url) return null;
  return String(url).replace('100x100', '600x600');
}

function https(url) {
  return String(url || '').replace(/^http:/i, 'https:');
}

function mapResult(r) {
  if (!r?.trackId || !r?.previewUrl) return null;
  return makeTrack({
    source: 'itunes',
    sourceId: String(r.trackId),
    title: r.trackName,
    artist: r.artistName,
    album: r.collectionName || '30 秒试听',
    duration: 30,
    artwork: artwork(r.artworkUrl100),
    audioUrl: https(r.previewUrl),
    access: 'preview',
  });
}

export const itunesSource = {
  id: 'itunes',
  name: 'iTunes 试听',
  requiresAuth: false,
  hint: '主流曲库 30 秒试听片段，无需凭证',

  isReady() {
    return true;
  },

  async search(query, { signal, limit = 20 } = {}) {
    const params = new URLSearchParams({
      term: query,
      media: 'music',
      entity: 'song',
      limit: String(limit),
      country: 'US',
    });
    const json = await fetchJson(`${ENDPOINT}?${params.toString()}`, { signal });
    const results = json?.results;
    if (!Array.isArray(results)) {
      throw new AppError('PLATFORM_BAD_RESPONSE', 'iTunes 返回结构异常');
    }
    return results.map(mapResult).filter(Boolean);
  },

  async featured({ signal, limit = 12 } = {}) {
    return this.search('top hits', { signal, limit });
  },

  async resolveUrl(track, { signal } = {}) {
    if (track.audioUrl && /^https?:/i.test(track.audioUrl)) return track.audioUrl;
    // 0.15 起播放地址不落盘：收藏/历史/恢复队列按 trackId lookup 重新取试听地址
    const params = new URLSearchParams({ id: String(track.sourceId), entity: 'song', country: 'US' });
    const json = await fetchJson(`https://itunes.apple.com/lookup?${params.toString()}`, { signal });
    const hit = (json?.results || []).find((r) => r?.previewUrl);
    if (hit) return https(hit.previewUrl);
    throw new AppError('SOURCE_NO_STREAM', '该曲目没有可用的试听片段', { retriable: false });
  },
};
