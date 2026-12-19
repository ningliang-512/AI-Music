import { rankTracks } from '../app/src/main/assets/www/src/sources/rank.js';
const mk=(source,id,title,artist,access=null,duration=240)=>({id:`${source}:${id}`,source,sourceId:id,title,artist,album:'专辑',duration,artwork:'x',access});
const entries=[
 {track:mk('qqmusic','1','麻雀','李荣浩','vip'),srcName:'QQ 音乐',srcRank:0},
 {track:mk('netease','2','麻雀','李荣浩'),srcName:'网易云音乐',srcRank:0},
 {track:mk('bodian','3','麻雀','李荣浩','paid'),srcName:'波点音乐',srcRank:1},
 {track:mk('plugin:bilibili','4','麻雀 翻唱','某UP主'),srcName:'bilibili',srcRank:0},
 {track:mk('itunes','5','麻雀','李荣浩','preview',30),srcName:'iTunes 试听',srcRank:0},
];
const out=rankTracks(entries,'李荣浩 麻雀');
console.log(out.map(t=>[t.source,t.access,t._rank.score,(t.altTracks||[]).map(a=>a.source)]));
const first=out[0];
console.assert(first.source==='netease','free netease should be first, got '+first.source);
console.assert(first.altTracks.length>=2,'altTracks kept');
console.assert(out[out.length-1].title.includes('翻唱'),'cover last');
console.log('RANK TEST PASS');
