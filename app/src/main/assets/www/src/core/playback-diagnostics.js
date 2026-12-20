/**
 * 播放故障诊断（0.30）：不新建错误码体系，把现有约 40 个错误码
 * 映射为用户可读原因 + 建议动作（Claude 审查 P1-1）。
 * 诊断记录纯本地存储键 playbackDiagnostics（上限 100 条），不进备份；
 * 文案落盘前经 sanitizeHealthError 脱敏，不存带签名 URL。
 * 覆盖测试扫描源码错误码字面量，新增码未映射则测试失败。
 */
import * as storage from './storage.js';
import { sanitizeHealthError } from './source-health.js';

export const DIAGNOSTICS_KEY = 'playbackDiagnostics';
export const DIAGNOSTICS_MAX = 100;

/** code -> [原因, 建议动作]。试听（access=preview）与权益不足分开文案。 */
export const ERROR_GUIDANCE = {
  PLATFORM_PREVIEW_ONLY: ['该曲目在当前账号下只有试听片段', '已尝试换源找完整版；也可开通会员或换一首'],
  PLATFORM_AUTH_REQUIRED: ['该音源需要登录', '去「我的→账号与音源」登录后重试'],
  PLATFORM_NOT_CONFIGURED: ['该音源尚未配置', '去「我的→账号与音源」完成配置'],
  PLATFORM_RATE_LIMITED: ['音源请求过于频繁被限流', '稍等一会儿再试'],
  PLATFORM_BAD_BASE: ['音源接口地址配置不正确', '检查「我的→账号与音源」的接口地址'],
  PLATFORM_BAD_RESPONSE: ['音源返回了无法解析的数据', '稍后重试，或换个音源'],
  PLATFORM_ENDPOINT_MISSING: ['该音源缺少播放接口', '换个音源播放'],
  PLATFORM_NO_STREAM: ['该音源没有返回播放地址', '已尝试换源；也可稍后重试'],
  PLATFORM_ERROR: ['音源接口出错', '稍后重试，或换个音源'],
  SOURCE_TIMEOUT: ['音源响应超时', '检查网络后重试'],
  SOURCE_NETWORK: ['无法连接音源', '检查网络/代理后重试'],
  SOURCE_HTTP: ['音源服务器返回错误', '稍后重试'],
  SOURCE_NOT_FOUND: ['该音源找不到这首歌', '已尝试换源找同名歌曲'],
  SOURCE_NO_STREAM: ['取不到播放地址', '已尝试换源；也可稍后重试'],
  SOURCE_NOT_CONFIGURED: ['该音源尚未配置', '去「我的→账号与音源」完成配置'],
  SOURCE_UNAVAILABLE: ['该音源当前不可用', '稍后重试，或换个音源'],
  SOURCE_UNKNOWN: ['音源返回未知错误', '稍后重试'],
  SOURCE_UNKNOWN_ERROR: ['音源返回未知错误', '稍后重试'],
  PLUGIN_NO_STREAM: ['插件源没有返回播放地址', '检查插件是否可用，或换个音源'],
  PLUGIN_ERROR: ['插件源执行出错', '检查插件，或换个音源'],
  LX_NO_SOURCE: ['没有可用的 LX 音源', '导入 LX 音源后重试'],
  LX_NO_STREAM: ['LX 音源没有返回播放地址', '换个音源播放'],
  CUSTOM_NO_STREAM: ['自定义音源没有返回播放地址', '检查自定义音源配置'],
  LOCAL_FILE_MISSING: ['本地文件已不存在', '重新扫描曲库'],
  LOCAL_NOT_MOUNTED: ['本地曲库未挂载', '去本地页重新扫描/挂载'],
  LOCAL_SCAN_FAILED: ['本地曲库扫描失败', '检查存储权限后重试'],
  AUDIO_PREVIEW_DETECTED: ['检测到试听片段，不是完整曲目', '已尝试换源找完整版；也可开通会员或换一首'],
  AUDIO_TRUNCATED: ['音频内容提前截断', '已尝试换源找完整版'],
  AUDIO_DURATION_MISMATCH: ['实际时长与标注明显不符，疑似试听/截断', '继续播放观察；反复出现可换源'],
  AUDIO_QUALITY_MISMATCH: ['实际码率低于音质标注', '不影响完整播放；可在设置调整音质档位'],
  MEDIA_NETWORK: ['播放中网络中断或地址失效', '检查网络后重新播放'],
  MEDIA_DECODE: ['音频解码失败，文件可能损坏或格式不受支持', '换个音源或音质档位重试'],
  MEDIA_UNSUPPORTED: ['当前格式不受支持，或音源拒绝访问', '换个音源重试'],
  MEDIA_ABORTED: ['播放被中断', '重新点击播放'],
  MEDIA_ERROR: ['播放器出错', '已尝试降档/换源；也可重新点击播放'],
  PLAYBACK_FAILED: ['播放失败', '已尝试换源；也可稍后重试'],
  NOT_FOUND: ['找不到该曲目', '换个音源搜索'],
  PERMISSION_DENIED: ['缺少所需权限', '在系统设置里授予权限后重试'],
  NO_AUDIO_FILES: ['没有找到音频文件', '换个目录重新扫描'],
  INVALID_INPUT: ['输入不合法', '检查后重试'],
  DUPLICATE_NAME: ['名称已存在', '换个名称'],
  IMPORT_FETCH: ['导入文件获取失败', '检查链接/网络后重试'],
  IMPORT_INVALID: ['导入内容不合法', '确认文件来源后重试'],
  IMPORT_LIMIT: ['导入超出大小/数量上限', '拆分后重试'],
  IMPORT_PARSE: ['导入文件解析失败', '确认文件格式后重试'],
  IMPORT_PLUGIN: ['插件导入失败', '确认插件文件后重试'],
  IMPORT_TOKEN_STORE: ['令牌无法存入加密存储', '导入已取消，检查设备存储后重试'],
  STORAGE_QUOTA: ['本地存储空间不足', '清理数据后重试'],
  STORAGE_UNAVAILABLE: ['本地存储不可用', '重启应用后重试'],
  STORAGE_WRITE: ['本地数据写入失败', '重启应用后重试'],
  UNSUPPORTED: ['当前环境不支持该功能', '在安卓应用内使用'],
};

/** 查映射；未知码给通用文案，不编造具体原因。 */
export function guidanceFor(code) {
  const g = ERROR_GUIDANCE[code];
  if (g) return { code: code || 'PLAYBACK_FAILED', reason: g[0], action: g[1], known: true };
  return { code: code || 'PLAYBACK_FAILED', reason: '播放失败', action: '稍后重试，或换个音源', known: false };
}

/** 纯函数：追加一条诊断（脱敏+上限），返回新数组。 */
export function appendDiagnostic(list, { code, source, title, artist, message, at = Date.now() } = {}) {
  const g = guidanceFor(code);
  const entry = {
    at,
    code: g.code,
    reason: g.reason,
    action: g.action,
    source: String(source || ''),
    title: String(title || '').slice(0, 80),
    artist: String(artist || '').slice(0, 80),
    detail: sanitizeHealthError(message || ''),
  };
  return [...(Array.isArray(list) ? list : []), entry].slice(-DIAGNOSTICS_MAX);
}

let cache = null;
export function loadDiagnostics() {
  if (!cache) cache = storage.read(DIAGNOSTICS_KEY, []) || [];
  return cache;
}

export function recordDiagnostic(ev) {
  try {
    cache = appendDiagnostic(loadDiagnostics(), ev);
    storage.write(DIAGNOSTICS_KEY, cache);
  } catch { /* 诊断记录失败不影响播放 */ }
}

export function clearDiagnostics() {
  cache = [];
  try { storage.write(DIAGNOSTICS_KEY, cache); } catch { /* ignore */ }
}
