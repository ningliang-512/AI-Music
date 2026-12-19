import { emit } from './bus.js';
import { state, savePlaylists, saveFavorites, saveHistory } from './state.js';
import { uid, toPersistedTrack, trackKey, AppError } from './utils.js';

const HISTORY_LIMIT = 200;

/** 持久化失败不阻断内存操作，只提示用户 */
function persist(fn) {
  try {
    fn();
  } catch (err) {
    emit('storage:error', err);
  }
}

function touch(pl) {
  pl.updatedAt = Date.now();
}

/* ------------------------------- 歌单 ------------------------------- */

export function createPlaylist(name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new AppError('INVALID_INPUT', '歌单名称不能为空');
  if (trimmed.length > 40) throw new AppError('INVALID_INPUT', '歌单名称最多 40 个字符');
  if (state.playlists.some((p) => p.name === trimmed)) {
    throw new AppError('DUPLICATE_NAME', `已存在名为「${trimmed}」的歌单`);
  }
  const playlist = { id: uid('pl'), name: trimmed, tracks: [], createdAt: Date.now(), updatedAt: Date.now() };
  state.playlists.unshift(playlist);
  persist(savePlaylists);
  emit('library');
  return playlist;
}

export function getPlaylist(id) {
  return state.playlists.find((p) => p.id === id) ?? null;
}

export function renamePlaylist(id, name) {
  const pl = getPlaylist(id);
  if (!pl) throw new AppError('NOT_FOUND', '歌单不存在');
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new AppError('INVALID_INPUT', '歌单名称不能为空');
  pl.name = trimmed.slice(0, 40);
  touch(pl);
  persist(savePlaylists);
  emit('library');
}

export function deletePlaylist(id) {
  const idx = state.playlists.findIndex((p) => p.id === id);
  if (idx === -1) return false;
  state.playlists.splice(idx, 1);
  persist(savePlaylists);
  emit('library');
  return true;
}

export function addTrackToPlaylist(playlistId, track) {
  const pl = getPlaylist(playlistId);
  if (!pl) throw new AppError('NOT_FOUND', '歌单不存在');
  if (pl.tracks.some((t) => t.id === track.id)) return 'exists';
  pl.tracks.push(toPersistedTrack(track));
  touch(pl);
  persist(savePlaylists);
  emit('library');
  return 'added';
}

export function removeTrackFromPlaylist(playlistId, trackId) {
  const pl = getPlaylist(playlistId);
  if (!pl) return false;
  const before = pl.tracks.length;
  pl.tracks = pl.tracks.filter((t) => t.id !== trackId);
  if (pl.tracks.length === before) return false;
  touch(pl);
  persist(savePlaylists);
  emit('library');
  return true;
}

/* ------------------------------- 收藏 ------------------------------- */

export function isFavorite(track) {
  const key = trackKey(track);
  return state.favorites.some((t) => trackKey(t) === key);
}

/** @returns {boolean} 操作后是否处于已收藏状态 */
export function toggleFavorite(track) {
  const key = trackKey(track);
  const idx = state.favorites.findIndex((t) => trackKey(t) === key);
  if (idx >= 0) {
    state.favorites.splice(idx, 1);
    persist(saveFavorites);
    emit('library');
    return false;
  }
  state.favorites.unshift(toPersistedTrack(track));
  persist(saveFavorites);
  emit('library');
  return true;
}

/* ------------------------------- 历史 ------------------------------- */

export function addHistory(track) {
  const key = trackKey(track);
  const idx = state.history.findIndex((t) => trackKey(t) === key);
  if (idx >= 0) state.history.splice(idx, 1);
  state.history.unshift({ ...toPersistedTrack(track), playedAt: Date.now() });
  if (state.history.length > HISTORY_LIMIT) state.history.length = HISTORY_LIMIT;
  persist(saveHistory);
  emit('history');
}

/**
 * 换源沿用同一条历史（0.23 修双计数）：原曲条目原位替换为新源曲目，
 * playedAt 保留首次出声时间；原曲不在历史（出声前就失败）则新增一条。
 */
export function replaceHistory(oldTrack, newTrack) {
  const oldKey = trackKey(oldTrack);
  const newKey = trackKey(newTrack);
  const idx = state.history.findIndex((t) => trackKey(t) === oldKey);
  // 新源若已有旧条目先移除，避免同曲两条
  const dup = state.history.findIndex((t) => trackKey(t) === newKey);
  if (dup >= 0 && dup !== idx) state.history.splice(dup, 1);
  const at = idx >= 0 ? state.history.findIndex((t) => trackKey(t) === oldKey) : -1;
  if (at >= 0) {
    state.history[at] = {
      ...toPersistedTrack(newTrack),
      playedAt: state.history[at].playedAt || Date.now(),
    };
  } else {
    state.history.unshift({ ...toPersistedTrack(newTrack), playedAt: Date.now() });
    if (state.history.length > HISTORY_LIMIT) state.history.length = HISTORY_LIMIT;
  }
  persist(saveHistory);
  emit('history');
}

/** 历史单条删除（0.23）：返回 {track,index} 供撤销，找不到返回 null。 */
export function removeHistory(track) {
  const key = trackKey(track);
  const idx = state.history.findIndex((t) => trackKey(t) === key);
  if (idx < 0) return null;
  const [removed] = state.history.splice(idx, 1);
  persist(saveHistory);
  emit('history');
  return { track: removed, index: idx };
}

/** 撤销单删：原位插回（已存在同曲则不重复）。 */
export function restoreHistory(entry) {
  if (!entry?.track) return false;
  const key = trackKey(entry.track);
  if (state.history.some((t) => trackKey(t) === key)) return false;
  const idx = Math.max(0, Math.min(entry.index ?? 0, state.history.length));
  state.history.splice(idx, 0, entry.track);
  persist(saveHistory);
  emit('history');
  return true;
}

export function clearHistory() {
  state.history = [];
  persist(saveHistory);
  emit('history');
  emit('library');
}
