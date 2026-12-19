import { makeTrack, AppError } from '../core/utils.js';
import { isAudioFile, parseFileName, getExtension } from './base.js';
import { emit } from '../core/bus.js';

/**
 * 本地音源：通过 File System Access API 挂载目录（Chrome/Edge），
 * 目录句柄持久化在 IndexedDB，重启后可恢复授权；不支持时降级为 <input type=file> 选文件。
 * 音频文件只在本机解析为 blob URL 播放，不上传任何数据。
 */

const DB_NAME = 'sonic-local';
const STORE_NAME = 'root';
const MAX_FILES = 3000;
const MAX_DEPTH = 4;

let rootHandle = null;
let mediaTracks = []; // 安卓 MediaStore 扫描结果（与挂载目录共存合并）
let mediaPermission = 'unknown'; // granted | denied | unknown（非安卓壳）

const nativeBridge = typeof window !== 'undefined' && window.SonicNative?.localMediaScan
  ? window.SonicNative : null;

export function localMediaPermission() {
  if (!nativeBridge) return 'unknown';
  try {
    mediaPermission = JSON.parse(nativeBridge.localMediaStatus()).permission;
  } catch { /* keep */ }
  return mediaPermission;
}

export function requestLocalMediaPermission() {
  nativeBridge?.requestLocalMediaPermission?.();
}

/** 扫描手机 MediaStore 音乐并合并进本地列表。返回扫描到的首数。 */
export function scanLocalMedia() {
  if (!nativeBridge) throw new AppError('UNSUPPORTED', 'MediaStore 扫描仅在安卓 App 内可用');
  const result = JSON.parse(nativeBridge.localMediaScan());
  if (!result.ok) {
    mediaPermission = 'denied';
    throw new AppError('PERMISSION_DENIED', result.error || '未授予音乐读取权限');
  }
  mediaPermission = 'granted';
  mediaTracks = (result.tracks || []).map((t) => ({
    ...makeTrack({
      source: 'local',
      sourceId: `media/${t.id}`,
      title: t.title,
      artist: t.artist === '<unknown>' ? '未知艺人' : t.artist,
      album: t.album || null,
      duration: Number(t.duration) || null,
      artwork: null,
      audioUrl: t.uri,
    }),
    fileName: t.title,
  }));
  emitLocalChange();
  return mediaTracks.length;
}

function allTracks() {
  const seen = new Set();
  return [...mediaTracks, ...tracks].filter((t) => {
    if (seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
}

function emitLocalChange() {
  const all = allTracks();
  emit('local:change', {
    mounted: all.length > 0,
    count: all.length,
    name: mediaTracks.length ? `手机曲库 ${mediaTracks.length} 首` : (rootHandle?.name || ''),
    mediaCount: mediaTracks.length,
    mediaPermission,
  });
}
let pendingHandle = null;
let fileTracks = []; // 降级模式：来自 <input> 的 File 列表
const fileCache = new Map(); // trackId -> File
const urlCache = new Map(); // trackId -> blob URL
let tracks = [];

/* ------------------------------ IndexedDB ------------------------------ */

function openDB() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new AppError('UNSUPPORTED', '浏览器不支持 IndexedDB'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveHandle(handle) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(handle, 'root');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[local] 目录句柄保存失败', err);
  }
}

async function loadHandle() {
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('root');
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

/* -------------------------------- 扫描 -------------------------------- */

async function walkDirectory(dir, prefix, depth, acc) {
  for await (const [name, handle] of dir.entries()) {
    if (acc.length >= MAX_FILES) return;
    if (name.startsWith('.')) continue;
    const path = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') {
      if (depth < MAX_DEPTH) await walkDirectory(handle, path, depth + 1, acc);
    } else if (isAudioFile(name)) {
      acc.push({ path, name });
    }
  }
}

function toLocalTrack(path, name) {
  const { artist, title } = parseFileName(name);
  return makeTrack({
    source: 'local',
    sourceId: path,
    title,
    artist,
    album: null,
    duration: null,
    artwork: null,
    ext: getExtension(name),
    fileName: path,
  });
}

async function scan() {
  if (!rootHandle) return;
  const acc = [];
  try {
    await walkDirectory(rootHandle, '', 0, acc);
  } catch (err) {
    throw new AppError('LOCAL_SCAN_FAILED', '读取本地目录失败，请重新授权目录', { cause: err });
  }
  revokeUrls();
  tracks = acc.map((f) => toLocalTrack(f.path, f.name));
  emitLocalChange();
}

function revokeUrls() {
  for (const url of urlCache.values()) URL.revokeObjectURL(url);
  urlCache.clear();
}

/* -------------------------------- 挂载 -------------------------------- */

export async function mountDirectory() {
  if (!window.showDirectoryPicker) {
    throw new AppError('UNSUPPORTED', '当前浏览器不支持目录选择，请使用 Chrome / Edge，或改用「选择文件」');
  }
  let handle;
  try {
    handle = await window.showDirectoryPicker({ id: 'sonic-music', mode: 'read' });
  } catch (err) {
    if (err?.name === 'AbortError') return false;
    throw new AppError('PERMISSION_DENIED', '未能获取目录读取权限', { cause: err });
  }
  rootHandle = handle;
  pendingHandle = null;
  fileTracks = [];
  fileCache.clear();
  await saveHandle(handle);
  await scan();
  return true;
}

/** 恢复上次目录：已授权则直接扫描，否则返回 'needs-permission' */
export async function restore() {
  const handle = await loadHandle();
  if (!handle) return 'none';
  try {
    const perm = await handle.queryPermission({ mode: 'read' });
    if (perm === 'granted') {
      rootHandle = handle;
      await scan();
      return 'mounted';
    }
    pendingHandle = handle;
    return 'needs-permission';
  } catch {
    return 'none';
  }
}

/** 用户手势中恢复授权并扫描 */
export async function resumePending() {
  if (!pendingHandle) return false;
  try {
    const perm = await pendingHandle.requestPermission({ mode: 'read' });
    if (perm !== 'granted') return false;
    rootHandle = pendingHandle;
    pendingHandle = null;
    await scan();
    return true;
  } catch {
    return false;
  }
}

/** 降级：<input type=file multiple> 选中的文件 */
export function mountFiles(fileList) {
  const files = [...fileList].filter((f) => isAudioFile(f.name));
  if (!files.length) throw new AppError('NO_AUDIO_FILES', '选中的文件里没有可识别的音频格式');
  revokeUrls();
  tracks = files.map((file, i) => {
    const track = toLocalTrack(`input/${i}/${file.name}`, file.name);
    fileCache.set(track.id, file);
    return track;
  });
  emitLocalChange();
  return tracks.length;
}

/* -------------------------------- 音源 -------------------------------- */

async function fileForTrack(track) {
  if (fileCache.has(track.id)) return fileCache.get(track.id);
  if (!rootHandle) {
    throw new AppError('LOCAL_NOT_MOUNTED', '本地目录未挂载，请重新选择音乐目录', { retriable: true });
  }
  const parts = String(track.sourceId).split('/');
  let dir = rootHandle;
  try {
    for (let i = 0; i < parts.length - 1; i += 1) {
      dir = await dir.getDirectoryHandle(parts[i]);
    }
    const fileHandle = await dir.getFileHandle(parts[parts.length - 1]);
    return await fileHandle.getFile();
  } catch (err) {
    throw new AppError('LOCAL_FILE_MISSING', `找不到文件：${track.fileName || track.title}`, { cause: err });
  }
}

export const localSource = {
  id: 'local',
  name: '本地音乐',
  requiresAuth: true,
  hint: '挂载本机音乐目录后即可离线播放',

  isReady() {
    return allTracks().length > 0;
  },

  list() {
    return allTracks();
  },

  async search(query, { signal } = {}) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const q = String(query || '').trim().toLowerCase();
    const all = allTracks();
    if (!q) return all.slice(0, 100);
    return all
      .filter((t) => `${t.title} ${t.artist} ${t.album || ''} ${t.fileName || ''}`.toLowerCase().includes(q))
      .slice(0, 100);
  },

  async featured() {
    return allTracks().slice(0, 12);
  },

  async resolveUrl(track) {
    // MediaStore 曲目：content:// URI 直达 ExoPlayer；
    // 收藏/历史持久化会剥掉 audioUrl，按 sourceId 重建。
    if (track.audioUrl && track.audioUrl.startsWith('content://')) return track.audioUrl;
    if (String(track.sourceId).startsWith('media/')) {
      return `content://media/external/audio/media/${String(track.sourceId).slice(6)}`;
    }
    if (urlCache.has(track.id)) return urlCache.get(track.id);
    const file = await fileForTrack(track);
    const url = URL.createObjectURL(file);
    urlCache.set(track.id, url);
    return url;
  },

  getState() {
    const all = allTracks();
    return {
      mounted: all.length > 0,
      count: all.length,
      name: mediaTracks.length ? `手机曲库 ${mediaTracks.length} 首` : (rootHandle?.name || ''),
      mediaCount: mediaTracks.length,
      mediaPermission: localMediaPermission(),
    };
  },

  hasPendingPermission() {
    return Boolean(pendingHandle);
  },
};
