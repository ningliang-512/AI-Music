/**
 * 自定义/平台音源令牌存储（0.34.1 审计整改）。
 * 原生壳内经桥存 Android Keystore 加密存储（CredentialStore），
 * 永不写 WebView localStorage / settings / 备份；UI 只看 tokenConfigured。
 * Web 版无原生桥：只放内存，刷新即失效，同样不落盘。
 * 取用时短暂回 JS 拼请求头（与旧行为一致），但不持久化、不进日志。
 */
const memory = new Map();
const bridge = () => (typeof window !== 'undefined' ? window.SonicNative : null);

export function tokenSet(id, token) {
  if (!id) return false;
  if (!token) return tokenClear(id);
  const b = bridge();
  if (b?.customTokenSet) {
    try { return b.customTokenSet(id, token) === true; } catch { return false; }
  }
  memory.set(id, token);
  return true;
}

export function tokenGet(id) {
  const b = bridge();
  if (b?.customTokenGet) {
    try { return b.customTokenGet(id) || ''; } catch { return ''; }
  }
  return memory.get(id) || '';
}

export function tokenHas(id) {
  const b = bridge();
  if (b?.customTokenHas) {
    try { return b.customTokenHas(id) === true; } catch { return false; }
  }
  return memory.has(id);
}

export function tokenClear(id) {
  memory.delete(id);
  const b = bridge();
  if (b?.customTokenClear) {
    try { return b.customTokenClear(id) === true; } catch { return false; }
  }
  return true;
}

/**
 * 旧存量迁移：settings.platform[].token 与 customSources[].token
 * 迁入加密存储后从 settings 剥离，只留 tokenConfigured。返回是否有改动。
 */
export function migrateLegacyTokens(settings) {
  if (!settings || typeof settings !== 'object') return false;
  let changed = false;
  const platform = settings.platform || {};
  for (const [id, entry] of Object.entries(platform)) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.token === 'string' && entry.token) {
      entry.tokenConfigured = tokenSet(id, entry.token);
      changed = true;
    } else if (entry.tokenConfigured === undefined) {
      entry.tokenConfigured = tokenHas(id);
    }
    if ('token' in entry) { delete entry.token; changed = true; }
  }
  for (const cfg of settings.customSources || []) {
    if (!cfg || typeof cfg !== 'object') continue;
    const fullId = `custom_${cfg.id}`;
    if (typeof cfg.token === 'string' && cfg.token) {
      cfg.tokenConfigured = tokenSet(fullId, cfg.token);
      changed = true;
    } else if (cfg.tokenConfigured === undefined) {
      cfg.tokenConfigured = tokenHas(fullId);
    }
    if ('token' in cfg) { delete cfg.token; changed = true; }
    const slot = platform[fullId];
    if (slot && cfg.tokenConfigured) slot.tokenConfigured = true;
  }
  return changed;
}
