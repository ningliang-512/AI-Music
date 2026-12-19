/**
 * 音质档位（0.16）：用户优先档位 -> 各音源取链起始档。
 *
 * 现有机制是 qualityCap「降档重试计数」：播放失败时 cap+1 跳过更高档。
 * 用户档位不直接改 cap 语义（否则手动点播会被误判为降档重试、破坏自动换源），
 * 而是换算成 baseCap，与重试计数相加得到 effectiveCap 传给音源层：
 *   effectiveCap = baseCap(source, tier) + retryCap
 * 原生层按源解释 cap（跳过最高 cap 个档位），实际档位以取链响应为准如实标注，
 * 无权益/无该档时原生层自动落到可播档，不越权益、不虚标。
 */

export const QUALITY_TIERS = [
  { id: 'lossless', label: '无损优先', desc: '优先 FLAC/无损，无权益自动降档' },
  { id: 'high', label: '高品质', desc: '优先 320k，省流量与无损的折中' },
  { id: 'standard', label: '标准', desc: '优先 128k，弱网/省流量' },
];

export function normalizeTier(tier) {
  return QUALITY_TIERS.some((t) => t.id === tier) ? tier : 'lossless';
}

export function tierLabel(tier) {
  return QUALITY_TIERS.find((t) => t.id === normalizeTier(tier)).label;
}

/* 各内置源档位梯队（原生层 cap 语义：跳过最高 cap 档）：
 * qqmusic: FLAC无损 / 320k / 192k / 128k
 * netease: 无损(br999k) / 320k / 128k
 * bodian : FLAC无损 / 320k / 192k / 128k（0.24 登录后按权益，无权益上游自动落档）
 * kuwo   : 128k mp3 / 96k aac（无更高档） */
const BASE_CAP = {
  qqmusic: { lossless: 0, high: 1, standard: 3 },
  netease: { lossless: 0, high: 1, standard: 2 },
  bodian: { lossless: 0, high: 1, standard: 3 },
  kuwo: { lossless: 0, high: 0, standard: 1 },
};

/** 梯队总档数（判断还能不能继续降档重试）。 */
const TIER_COUNT = { qqmusic: 4, netease: 3, bodian: 4, kuwo: 2 };

export function baseCap(source, tier) {
  return BASE_CAP[source]?.[normalizeTier(tier)] ?? 0;
}

export function effectiveCap(source, tier, retryCap = 0) {
  return baseCap(source, tier) + Math.max(0, retryCap || 0);
}

/** 从用户档位起步、播放失败时最多还能降几档（0 = 已在最低档，不再重试）。 */
export function maxDowngradeRetries(source, tier) {
  const count = TIER_COUNT[source];
  if (!count) return 0;
  return Math.max(0, count - 1 - baseCap(source, tier));
}

/**
 * MusicFree 插件 getMediaSource 的 quality 参数。
 * 0.16.1 真机回归：预置插件对高档位兼容不一（bilibili 'super' 报
 * baseUrl、猫耳FM 'super'/'high' 返回 null，'standard' 两者都可用），
 * 且插件源无退档重试，故统一封顶 'standard'，实际档位仍如实标注。
 */
export function pluginQuality(tier, retryCap = 0) {
  const ladder = ['standard', 'low'];
  const start = 0;
  return ladder[Math.min(ladder.length - 1, start + Math.max(0, retryCap || 0))];
}

const LX_LADDER = ['flac24bit', 'flac', '320k', '128k'];
const LX_CEILING = { lossless: 'flac24bit', high: '320k', standard: '128k' };

/**
 * LX 取链音质：在脚本声明的 qualities 里选不超过用户档位上限的最高档；
 * 声明档全部高于上限时取其最低档（唯一可播选项）；retryCap 再往下退一档。
 * 未声明任何档时返回 '128k'（协议默认，与 0.11 行为一致）。
 */
export function lxQuality(declared, tier, retryCap = 0) {
  const have = LX_LADDER.filter((q) => (declared || []).includes(q));
  if (!have.length) return '128k';
  const ceilingIdx = LX_LADDER.indexOf(LX_CEILING[normalizeTier(tier)]);
  let idx = have.findIndex((q) => LX_LADDER.indexOf(q) >= ceilingIdx);
  if (idx < 0) idx = have.length - 1;
  return have[Math.min(have.length - 1, idx + Math.max(0, retryCap || 0))];
}
