/**
 * 音源适配器接口约定（运行时为鸭子类型，无需继承）。
 *
 * @typedef {Object} Track
 * @property {string} id          `${source}:${sourceId}` 全局唯一
 * @property {string} source      音源标识
 * @property {string} sourceId    音源内唯一 ID
 * @property {string} title
 * @property {string} artist
 * @property {string|null} album
 * @property {number|null} duration 秒；未知为 null
 * @property {string|null} artwork 封面 URL
 * @property {string|null} audioUrl 可直接播放的 URL（演示/本地音源可为 null，由 resolveUrl 生成）
 * @property {string|null} ext
 * @property {string|null} fileName
 *
 * @typedef {Object} SourceAdapter
 * @property {string} id
 * @property {string} name
 * @property {boolean} requiresAuth   是否依赖用户配置（如 API Key / 目录授权）
 * @property {boolean} isReady()      当前是否可发起请求
 * @property {(query: string, opts: {signal?: AbortSignal, limit?: number}) => Promise<Track[]>} search
 * @property {(track: Track) => Promise<string>} resolveUrl  返回可直接赋给 <audio> 的 URL
 * @property {() => Promise<Track[]>} [featured]             发现页推荐（可选）
 * @property {string} [hint]          未就绪时给用户看的说明
 */

export const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'flac', 'opus', 'webm'];

export function getExtension(name) {
  const idx = String(name).lastIndexOf('.');
  return idx >= 0 ? String(name).slice(idx + 1).toLowerCase() : '';
}

export function isAudioFile(name) {
  return AUDIO_EXTENSIONS.includes(getExtension(name));
}

/** 从文件名推断 "艺人 - 曲名"（也兼容 "曲名 - 艺人" 之外的常见命名） */
export function parseFileName(fileName) {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const m = base.match(/^(.{1,60}?)\s*[-–—]\s*(.{1,80})$/);
  if (m) return { artist: m[1].trim(), title: m[2].trim() };
  return { artist: '未知艺人', title: base || fileName };
}
