/**
 * 搜索高级筛选（0.32.0，纯逻辑）。
 * 来源筛选基于完整来源列表（主曲目 + altTracks 折叠版本）：
 * 选中某来源时把该来源版本提升为展示代表，其余版本仍挂 altTracks 供自动换源。
 * 「排除已标记试听」只过滤 access==='preview'：主流源（QQ/网易云/波点）
 * 搜索阶段不标记试听（preview 仅取流时出现且原生固定 false），
 * 实际只对 iTunes 等已标记来源生效；插件等 access 未知一律保留不误删。
 * 音质筛选不开放：搜索阶段无 qualityLabel（仅取流写入）。
 * 原唱优先沿用 rank.js 排序，本模块不改权重。
 */
export function trackVariants(track) {
  if (!track) return [];
  const alts = Array.isArray(track.altTracks) ? track.altTracks.filter(Boolean) : [];
  return [track, ...alts];
}

/** 每首歌按其拥有的来源各计一次（同源多版本不重复计）。 */
export function countBySource(tracks) {
  const counts = new Map();
  for (const t of tracks || []) {
    const seen = new Set();
    for (const v of trackVariants(t)) {
      if (!v.source || seen.has(v.source)) continue;
      seen.add(v.source);
      counts.set(v.source, (counts.get(v.source) || 0) + 1);
    }
  }
  return counts;
}

/** 把指定来源版本提升为代表；无该来源返回 null。 */
export function projectToSource(track, source) {
  if (!source || source === 'all') return track;
  const variants = trackVariants(track);
  const chosen = variants.find((v) => v.source === source);
  if (!chosen) return null;
  if (chosen === track) return track;
  const rest = variants.filter((v) => v !== chosen)
    .map((v) => ({ ...v, altTracks: null, altSources: null }));
  return {
    ...chosen,
    _rank: track._rank,
    altTracks: rest,
    altSources: rest.map((v) => v.source),
  };
}

export function filterSearchResults(tracks, sourceFilter = 'all', filters = {}) {
  const excludePreview = !!filters.excludePreview;
  const out = [];
  for (const t of tracks || []) {
    const projected = projectToSource(t, sourceFilter);
    if (!projected) continue;
    // 只排除已明确标记的试听；access 未知（插件等）保留
    if (excludePreview && projected.access === 'preview') continue;
    out.push(projected);
  }
  return out;
}
