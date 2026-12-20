import assert from 'node:assert';
import { getWeekRange, getMonthRange, getPreviousComparableRange, aggregateReport }
  from '../app/src/main/assets/www/src/core/stats.js';
let n=0; const ok=(c,m)=>{assert(c,m);n++;};
// 2026-12-20 周日 -> 本周一 12-14
const now=new Date(2026,11,20,15,0).getTime();
const w=getWeekRange(now);
ok(new Date(w.startMs).getDay()===1 && new Date(w.startMs).getDate()===14,'week monday');
ok(w.endMs-w.startMs===7*864e5,'week len');
const m=getMonthRange(now);
ok(new Date(m.startMs).getDate()===1 && new Date(m.endMs).getMonth()===0,'month range');
const pw=getPreviousComparableRange('week',now);
ok(pw.endMs===now-7*864e5,'prev week same moment');
const pm=getPreviousComparableRange('month',new Date(2026,2,31,10).getTime());
ok(new Date(pm.endMs).getMonth()===1 && new Date(pm.endMs).getDate()===28,'prev month clamp');
const ev=[
 {trackKey:'qq:1',title:'旧名',artist:'A / B',artwork:'a',listenedMs:40000,counted:1,startedAtMs:w.startMs+1000},
 {trackKey:'qq:1',title:'新名',artist:'A / B',artwork:'b',listenedMs:20000,counted:0,startedAtMs:w.startMs+864e5},
 {trackKey:'wy:1',title:'新名',artist:'A',listenedMs:50000,counted:1,startedAtMs:w.startMs+2000},
 {trackKey:'qq:2',title:'删',artist:'C',listenedMs:99999,counted:1,deleted:1,startedAtMs:w.startMs+3000},
 {trackKey:'qq:3',title:'外',artist:'D',listenedMs:99999,counted:1,startedAtMs:w.endMs},
];
const r=aggregateReport(ev,w.startMs,w.endMs);
ok(r.totalListenedMs===110000 && r.totalPlays===2 && r.uniqueTracks===2,'totals dedup');
ok(r.topTracks.find(t=>t.trackKey==='qq:1').title==='新名','latest title');
ok(r.topArtists.length===2,'artist raw string');
ok(r.daily.length===2 && r.daily[0].listenedMs===90000,'daily start-day');
console.log(`test-listening-report ${n}/${n} pass`);
