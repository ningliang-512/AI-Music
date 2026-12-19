// 桩：Audio / window / navigator / localStorage
class FakeAudio{ constructor(){this.listeners={};} addEventListener(t,f){this.listeners[t]=f;} load(){} pause(){} async play(){} removeAttribute(){} }
globalThis.Audio=FakeAudio;
globalThis.window={ localStorage:{getItem:()=>null,setItem:()=>{},removeItem:()=>{},length:0,key:()=>null} };
const base='../app/src/main/assets/www/src';
const { sourceList } = await import(`${base}/sources/index.js`);
const { AppError } = await import(`${base}/core/utils.js`);
const { on } = await import(`${base}/core/bus.js`);
const toasts=[]; on('toast',(t)=>toasts.push(t.message));
// 清空真实源，注入假源：qq 会员拦截、netease 免费完整、bodian 无匹配、bilibili 翻唱不冒充
sourceList.length=0;
const mk=(source,id,title='麻雀',artist='李荣浩',access=null)=>({id:`${source}:${id}`,source,sourceId:id,title,artist,album:'麻雀',duration:242,artwork:null,access});
sourceList.push(
 {id:'qqmusic',name:'QQ 音乐',requiresAuth:false,isReady:()=>true,
  search:async()=>[mk('qqmusic','q1','麻雀','李荣浩','vip')],
  resolveUrl:async()=>{throw new AppError('QQ_PREVIEW_ONLY','QQ 音乐仅返回试听片段');}},
 {id:'netease',name:'网易云音乐',requiresAuth:false,isReady:()=>true,
  search:async()=>[mk('netease','n1')],
  resolveUrl:async()=>'https://example.com/n1.mp3'},
 {id:'bodian',name:'波点音乐',requiresAuth:false,isReady:()=>true,
  search:async()=>[mk('bodian','b1','别的歌','别人')],
  resolveUrl:async()=>'https://example.com/b1.mp3'},
 {id:'plugin:bilibili',name:'bilibili',requiresAuth:false,isReady:()=>true,
  search:async()=>[mk('plugin:bilibili','v1','麻雀 翻唱','李荣浩')],
  resolveUrl:async()=>'https://example.com/v1.mp3'},
);
const { player, playTracks } = await import(`${base}/core/player.js`);
// 场景1：QQ 会员曲 -> 自动切网易云，队列位置保留
const qq=mk('qqmusic','q1','麻雀','李荣浩','vip');
const other=mk('netease','n9','年少有为','李荣浩');
await playTracks([other,qq],1);
console.log('track=',player.track.source,'index=',player.index,'queue1=',player.queue[1].source,'tried=',player.queue[1].triedSources);
console.log('toasts=',toasts);
console.assert(player.track.source==='netease','switched to netease');
console.assert(player.index===1 && player.queue[1].source==='netease','queue slot replaced');
console.assert(toasts.some(m=>m.includes('已切换到网易云音乐源')),'toast switch');
// 场景2：全部失败 -> 汇总报错，不循环
// 0.12 起有取链短期缓存：换一首网易云曲目 id，避免命中场景1 的缓存 URL
const neSrc=sourceList.find(s=>s.id==='netease');
neSrc.search=async()=>[mk('netease','n2')];
neSrc.resolveUrl=async()=>{throw new AppError('NETEASE_PREVIEW_ONLY','网易云仅返回试听片段');};
toasts.length=0;
await playTracks([mk('qqmusic','q1','麻雀','李荣浩','vip')],0);
console.log('status=',player.status,'error=',player.error?.message);
console.assert(player.status==='error','error status');
console.assert(player.error.message.includes('已尝试换源'),'summary in error');
console.log('FALLBACK TEST PASS');
