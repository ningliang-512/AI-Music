import { AppError } from './utils.js';

/**
 * localStorage 封装。
 * - 统一前缀与 schema 版本；
 * - 读损坏数据时回退默认值并记录，不抛出；
 * - 写配额溢出时抛出可识别的 StorageError（code = STORAGE_QUOTA），由调用方降级提示。
 */
const PREFIX = 'sonic.v1.';
export const SCHEMA_VERSION = 1;

function backend() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function read(key, fallback) {
  const ls = backend();
  if (!ls) return fallback;
  const raw = ls.getItem(PREFIX + key);
  if (raw == null) return fallback;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return fallback;
    if (parsed.v !== SCHEMA_VERSION) {
      console.warn(`[storage] schema mismatch for "${key}", fallback used`);
      return fallback;
    }
    return parsed.data ?? fallback;
  } catch (err) {
    console.warn(`[storage] corrupted entry "${key}"`, err);
    return fallback;
  }
}

export function write(key, data) {
  const ls = backend();
  if (!ls) {
    throw new AppError('STORAGE_UNAVAILABLE', '浏览器禁用了本地存储，数据不会被保存');
  }
  try {
    ls.setItem(PREFIX + key, JSON.stringify({ v: SCHEMA_VERSION, data, t: Date.now() }));
  } catch (err) {
    const quota = err && (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014);
    if (quota) {
      throw new AppError('STORAGE_QUOTA', '本地存储空间已满，请清理播放历史后重试', { cause: err });
    }
    throw new AppError('STORAGE_WRITE', '本地数据写入失败', { cause: err });
  }
}

export function remove(key) {
  backend()?.removeItem(PREFIX + key);
}

/** 清空本应用全部数据（用于「重置」入口） */
export function clearAll() {
  const ls = backend();
  if (!ls) return;
  const keys = [];
  for (let i = 0; i < ls.length; i += 1) {
    const k = ls.key(i);
    if (k && k.startsWith(PREFIX)) keys.push(k);
  }
  keys.forEach((k) => ls.removeItem(k));
}
