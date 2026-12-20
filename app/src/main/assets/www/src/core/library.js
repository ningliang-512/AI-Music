import { emit } from './bus.js';
import { state, savePlaylists, saveFavorites, saveHistory } from './state.js';
import { uid, toPersistedTrack, trackKey, AppError } from './utils.js';
import { whitelistPlaylistTrack } from './playlist-exchange.js';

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
  if (trimmed.length > 40) throw new AppError('INVALID_INPUT', '歌单名称最多 40 个字符');
  if (state.playlists.some((x) => x.id !== id && x.name === trimmed)) {
    throw new AppError('DUPLICATE_NAME', `已存在名为「${trimmed}」的歌单`);
  }
  pl.name = trimmed;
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
  pl.tracks.push(whitelistPlaylistTrack(track));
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

/* ---------------- 0.27 批量 / 队列存歌单 / 导入 ---------------- */

/** 批量加入（去重），返回 {added, skipped}。 */
export function addTracksToPlaylist(playlistId, tracks) {
  const pl = getPlaylist(playlistId);
  if (!pl) throw new AppError('NOT_FOUND', '歌单不存在');
  const seen = new Set(pl.tracks.map((t) => t.id));
  let added = 0; let skipped = 0;
  for (const t of tracks || []) {
    const clean = whitelistPlaylistTrack(t);
    if (!clean || seen.has(clean.id)) { skipped += 1; continue; }
    seen.add(clean.id); pl.tracks.push(clean); added += 1;
  }
  if (added) { touch(pl); persist(savePlaylists); emit('library'); }
  return { added, skipped };
}

export function removeTracksFromPlaylist(playlistId, trackIds) {
  const pl = getPlaylist(playlistId);
  if (!pl) return 0;
  const ids = new Set(trackIds || []);
  const before = pl.tracks.length;
  pl.tracks = pl.tracks.filter((t) => !ids.has(t.id));
  const removed = before - pl.tracks.length;
  if (removed) { touch(pl); persist(savePlaylists); emit('library'); }
  return removed;
}

/** 批量移动：内存改完两歌单后单次 persist（天然原子）。 */
export function moveTracksBetweenPlaylists(fromId, toId, trackIds) {
  const from = getPlaylist(fromId); const to = getPlaylist(toId);
  if (!from || !to || from === to) throw new AppError('NOT_FOUND', '歌单不存在');
  const ids = new Set(trackIds || []);
  const moving = from.tracks.filter((t) => ids.has(t.id));
  from.tracks = from.tracks.filter((t) => !ids.has(t.id));
  const seen = new Set(to.tracks.map((t) => t.id));
  let added = 0;
  for (const t of moving) if (!seen.has(t.id)) { to.tracks.push(t); added += 1; }
  touch(from); touch(to); persist(savePlaylists); emit('library');
  return { moved: moving.length, added };
}

/** 按字段排序（title/artist），稳定排序后单次 persist。 */
export function sortPlaylist(playlistId, by = 'title') {
  const pl = getPlaylist(playlistId);
  if (!pl) return false;
  const key = by === 'artist' ? 'artist' : 'title';
  pl.tracks = pl.tracks.map((t, i) => [t, i])
    .sort((a, b) => String(a[0][key] || '').localeCompare(String(b[0][key] || ''), 'zh') || a[1] - b[1])
    .map(([t]) => t);
  touch(pl); persist(savePlaylists); emit('library');
  return true;
}

function uniquePlaylistName(name) {
  const base = String(name || '导入歌单').trim().slice(0, 40) || '导入歌单';
  if (!state.playlists.some((p) => p.name === base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const cand = `${base.slice(0, 36)} (${i})`;
    if (!state.playlists.some((p) => p.name === cand)) return cand;
  }
  return base;
}

/** 队列快照存为新歌单（不改播放状态）；重名自动加后缀。 */
export function saveQueueAsPlaylist(name, tracks) {
  const pl = createPlaylist(uniquePlaylistName(name));
  const res = addTracksToPlaylist(pl.id, tracks);
  return { playlist: pl, ...res };
}

/** 导入歌单为新歌单（重名自动加后缀）。 */
export function importPlaylist(name, tracks) {
  return saveQueueAsPlaylist(name, tracks);
}
