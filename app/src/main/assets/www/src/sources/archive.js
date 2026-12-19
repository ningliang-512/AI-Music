import { fetchJson, makeTrack, AppError } from '../core/utils.js';

/**
 * Internet Archive 公开音源（无需凭证）。
 * - 搜索：Advanced Search API，条目粒度为 item（专辑/录音集）
 * - 播放：取该 item 的首个 MP3 文件，经 /download/ 直链播放
 * - 覆盖：公版录音、现场实录、netlabel 合集，百万级
 */

const SEARCH_API = 'https://archive.org/advancedsearch.php';
const META_API = 'https://archive.org/metadata/';
const DOWNLOAD_API = 'https://archive.org/download/';

const resolvedCache = new Map();

function imageOf(identifier) {
  return `https://archive.org/services/img/${encodeURIComponent(identifier)}`;
}

function firstOf(value) {
  return Array.isArray(value) ? value[0] : value;
}

function mapDoc(doc) {
  const identifier = doc?.identifier;
  if (!identifier) return null;
  return makeTrack({
    source: 'archive',
    sourceId: identifier,
    title: firstOf(doc.title) || identifier,
    artist: firstOf(doc.creator) || 'Internet Archive',
    album: firstOf(doc.collection) || null,
    duration: null,
    artwork: imageOf(identifier),
  });
}

function encodePath(name) {
  return String(name).split('/').map(encodeURIComponent).join('/');
}

export const archiveSource = {
  id: 'archive',
  name: 'Internet Archive',
  requiresAuth: false,
  hint: '公版与 CC 授权录音，无需凭证',

  isReady() {
    return true;
  },

  async search(query, { signal, limit = 20 } = {}) {
    const params = new URLSearchParams();
    params.set('q', `${query} AND mediatype:(audio)`);
    ['identifier', 'title', 'creator', 'collection', 'downloads'].forEach((f) => params.append('fl[]', f));
    // Archive 接口在部分网络路由下连不上/极慢：少取条数、按下载量排序、
    // 5s 快速失败，不拖垮聚合搜索（其它源结果先出）。
    params.set('rows', String(Math.min(limit, 10)));
    params.set('page', '1');
    params.append('sort[]', 'downloads desc');
    params.set('output', 'json');

    const json = await fetchJson(`${SEARCH_API}?${params.toString()}`, { signal, timeout: 5000 });
    const docs = json?.response?.docs;
    if (!Array.isArray(docs)) {
      throw new AppError('PLATFORM_BAD_RESPONSE', 'Internet Archive 返回结构异常');
    }
    return docs.map(mapDoc).filter(Boolean);
  },

  async featured({ signal, limit = 12 } = {}) {
    return this.search('collection:(netlabels)', { signal, limit });
  },

  async resolveUrl(track, { signal } = {}) {
    const id = track.sourceId;
    if (resolvedCache.has(id)) return resolvedCache.get(id);

    const json = await fetchJson(`${META_API}${encodeURIComponent(id)}`, { timeout: 8000, signal });
    const files = Array.isArray(json?.files) ? json.files : [];
    const audio = files.find((f) => /\.mp3$/i.test(f.name || ''))
      || files.find((f) => /\.(ogg|m4a|flac)$/i.test(f.name || ''));

    if (!audio) {
      throw new AppError('SOURCE_NO_STREAM', '该条目没有可直接播放的音频文件', { retriable: false });
    }
    const url = `${DOWNLOAD_API}${encodeURIComponent(id)}/${encodePath(audio.name)}`;
    resolvedCache.set(id, url);
    return url;
  },
};
