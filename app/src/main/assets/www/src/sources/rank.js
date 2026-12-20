/**
* 聚合搜索相关性排序（0.9.2）：让原唱排在最前面。
*
* 打分构成（每条结果挂 track._rank = { score, parts}，长按菜单可看）：
* 1. 字段匹配：查询按空格/分隔符拆词，逐词对标题/歌手/专辑打分
* （标题完全相等 > 标题前缀 > 标题包含；歌手完全相等 > 歌手包含）。
* 「歌名 歌手」「歌手 歌名」「歌名」三种形态都靠逐词字段匹配覆盖，
* 不需要猜哪个词是歌名哪个是歌手——原唱两项都中，自然最高。
* 2. 官方源权重：QQ/网易云/波点/酷狗 > 本地 > iTunes > Jamendo/Audiomack
* > Audius/Archive > bilibili/猫耳FM 等 UGC 源。
* 3. 源内原序：官方源内部排序本身是相关性信号，靠前加分（衰减）。
* 4. 降权词：翻唱/cover/live/伴奏/remix 等出现在标题或歌手里大幅降权；
* 查询本身含该词时不降（用户就是在找翻唱版）。
* 5. 同名同歌手多源折叠：保留得分最高的一条，其余记入 altSources
* 并在徽章上标「+N源」；带降权词的版本（Live/Remix 等）不与
* 录音室版折叠，单独成组保留。
*/

/** 降权词：[词, 扣分]。出现在标题/歌手（小写）里且查询不含该词时扣分，只扣最重的一个。 */
const PENALTY_WORDS = [
['翻唱', 55], ['翻自', 55], ['cover', 50],
['伴奏', 55], ['karaoke', 55], ['ktv', 40], ['消音', 50], ['无人声', 50],
['live', 38], ['现场', 38], ['演唱会', 34],
['remix', 42], ['dj', 40], ['串烧', 45], ['合集', 42], ['medley', 42],
['钢琴版', 42], ['吉他版', 42], ['纯音乐', 36], ['instrumental', 40],
['加速', 42], ['减速', 42], ['变速', 42], ['sped up', 42], ['slowed', 42],
['剪辑', 40], ['片段', 36], ['铃声', 48], ['教学', 45], ['教程', 45],
['翻弹', 48], ['弹唱', 34], ['清唱', 36], ['demo', 26], ['试听', 30],
['抖音', 26], ['网红', 22], ['致敬', 26],
];

/** 官方/UGC 源权重。插件源按源名识别（bilibili/猫耳FM 是 UGC，权重最低）。 */
function sourceWeight(track, srcName) {
switch (track.source) {
case 'qqmusic': return 26;
case 'netease': return 26;
case 'bodian': return 22;
case 'kugou': return 22;
case 'local': return 20;
case 'itunes': return 14;
case 'jamendo': return 8;
case 'audius': return 4;
case 'archive': return 2;
case 'demo': return -60;
default: break;
}
if (String(track.source).startsWith('plugin:')) {
const name = `${srcName || ''} ${track.source}`.toLowerCase();
if (name.includes('bilibili') || name.includes('猫耳')) return 0;
if (name.includes('audiomack')) return 6;
return 8;
}
if (String(track.source).startsWith('custom')) return 10;
return 8;
}

/** 归一化：小写、全角转半角、去空白与标点。keepBrackets=false 时先去掉括号修饰段。 */
function norm(value, { stripBrackets = false} = {}) {
let s = String(value || '').toLowerCase()
.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
.replace(/　/g, ' ');
if (stripBrackets) s = s.replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|]*】/g, '');
return s.replace(/[\s\-_·.,!?~'"“”‘’、：:;；/\\|&+*()（）[\]<>《》]+/g, '');
}

/** 查询拆词：按空白和常见分隔符拆，保留原词小写形式供降权词豁免判断。 */
function queryTokens(query) {
return String(query || '')
.toLowerCase()
.split(/[\s\-_·/\\|,，、;；:：]+/)
.map((t) => t.trim())
.filter(Boolean);
}

function scoreTrack(track, ctx) {
const parts = [];
let score = 0;
const add = (label, pts) => { if (pts) { score += pts; parts.push([label, pts]);}};

const titleCore = norm(track.title, { stripBrackets: true});
const titleFull = norm(track.title);
const artistNorm = norm(track.artist);
const artistParts = String(track.artist || '')
.split(/[/、,&]|feat\.?|ft\.?/i)
.map((p) => norm(p))
.filter(Boolean);
const albumNorm = norm(track.album, { stripBrackets: true});

// 1) 逐词字段匹配
for (const raw of ctx.tokens) {
const t = norm(raw);
if (!t) continue;
if (titleCore === t) add(`标题=${raw}`, 60);
else if (titleCore.startsWith(t)) add(`标题前缀:${raw}`, 42);
else if (titleCore.includes(t) || titleFull.includes(t)) add(`标题含:${raw}`, 30);

if (artistNorm === t || artistParts.includes(t)) add(`歌手=${raw}`, 55);
else if (artistNorm.includes(t)) add(`歌手含:${raw}`, 28);

if (albumNorm && albumNorm.includes(t)) add(`专辑含:${raw}`, 8);
}

// 整串查询命中（多词时额外奖励，避免与单 token 重复计分）
if (ctx.tokens.length > 1 && ctx.queryNorm) {
if (titleCore === ctx.queryNorm) add('标题=整串查询', 50);
if (artistNorm === ctx.queryNorm) add('歌手=整串查询', 45);
if ((titleCore + artistNorm).includes(ctx.queryNorm)
|| (artistNorm + titleCore).includes(ctx.queryNorm)) add('标题+歌手含整串', 20);
}

// 2) 官方源权重 + 3) 源内原序（衰减，官方源内部排序是相关性信号）
add('源权重', sourceWeight(track, ctx.srcName));
const rankBonus = Math.max(0, 18 - ctx.srcRank * 1.6);
add(`源内第${ctx.srcRank + 1}`, Math.round(rankBonus * 10) / 10);

// 4) 完整信息加分：有专辑/封面/时长更像正式发行版
if (track.album) add('有专辑', 5);
if (track.artwork) add('有封面', 2);
if (track.qualityLabel) add('有音质档', 4);
if (Number.isFinite(track.duration) && track.duration > 0) {
add('有时长', 2);
if (track.duration < 60) add('时长<1分钟', -18);
else if (track.duration > 900) add('时长>15分钟', -14);
}

// 5) 降权词（只扣最重一个；查询本身含该词则豁免）
const haystack = `${String(track.title || '').toLowerCase()} ${String(track.artist || '').toLowerCase()}`;
let worst = null;
for (const [word, pts] of PENALTY_WORDS) {
if (ctx.queryLower.includes(word)) continue;
if (haystack.includes(word) && (!worst || pts > worst[1])) worst = [word, pts];
}
if (worst) add(`降权:${worst[0]}`, -worst[1]);

// 6) 权益：会员/付费版小幅降权、试听版大幅降权，同名同歌手时免费完整版排前
if (track.access === 'preview') add('试听版', -30);
else if (track.access === 'vip' || track.access === 'paid') add('会员/付费版', -6);

return { score: Math.round(score * 10) / 10, parts};
}

/** 折叠键：标题核心+歌手；带降权词的版本单独成组，不与录音室版互相吞掉。 */
/** 版本感知曲目键（0.30 推荐反馈）：与折叠同规则，Live/Remix/翻唱单独成组，
 *  不喜欢录音室版不误伤其他版本。 */
export function versionAwareTrackKey(track) { return collapseKey(track || {}, ''); }

function collapseKey(track, queryLower) {
  // 标题太短/缺失时不折叠，避免把无关曲目误并成一组
  if (norm(track.title, { stripBrackets: true }).length < 2) {
    return `__id:${track.source}:${track.sourceId}`;
  }
const haystack = `${String(track.title || '').toLowerCase()} ${String(track.artist || '').toLowerCase()}`;
const tag = PENALTY_WORDS
.filter(([w]) =>!queryLower.includes(w) && haystack.includes(w))
.map(([w]) => w)
.sort()
.join(',');
return `${norm(track.title, { stripBrackets: true})}|${norm(track.artist)}|${tag}`;
}

/**
* 对聚合搜索结果排序并折叠同名同歌手多源重复。
* @param {{track:object, srcName:string, srcRank:number}[]} entries
* @param {string} query
* @returns {object[]} 排序后的 tracks（挂 _rank 与 altSources）
*/
export function rankTracks(entries, query) {
const tokens = queryTokens(query);
const queryLower = String(query || '').toLowerCase();
const queryNorm = norm(query);

const scored = entries.map((e, i) => {
const rank = scoreTrack(e.track, {
tokens, queryLower, queryNorm, srcName: e.srcName, srcRank: e.srcRank,
});
return { track: e.track, srcName: e.srcName, rank, seq: i};
});

// 同源同 id 先去重（同一首在同一源出现两次只留靠前的一条）
const seenId = new Set();
const unique = scored.filter(({ track}) => {
const k = `${track.source}:${track.sourceId}`;
if (seenId.has(k)) return false;
seenId.add(k);
return true;
});

// 折叠：同组保留最高分，其余记 altSources（不丢信息，徽章标 +N源）
const groups = new Map();
for (const item of unique) {
const key = collapseKey(item.track, queryLower);
if (!groups.has(key)) groups.set(key, []);
groups.get(key).push(item);
}
const kept = [];
for (const group of groups.values()) {
group.sort((a, b) => b.rank.score - a.rank.score || a.seq - b.seq);
const [best,...rest] = group;
best.track._rank = best.rank;
best.track.altSources = rest.map((r) => r.srcName || r.track.source);
best.track.altTracks = rest.map((r) => r.track);
kept.push(best);
}

kept.sort((a, b) => b.rank.score - a.rank.score || a.seq - b.seq);
return kept.map((k) => k.track);
}
