import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

const prelude = fs.readFileSync(new URL('../app/src/main/assets/plugin-sandbox/prelude.js', import.meta.url), 'utf8');
const lxCode = fs.readFileSync(new URL('./lx-test-source.js', import.meta.url), 'utf8');

function makeSandbox(httpImpl) {
  const results = new Map();
  const waiters = new Map();
  const sandbox = {
    console, setTimeout, clearTimeout, Promise, JSON, Math, Date,
    TextEncoder, TextDecoder, URLSearchParams, atob, btoa,
    crypto: globalThis.crypto, navigator: {},
    DOMParser: class { parseFromString() { return { querySelectorAll: () => [], documentElement: {}, body: null }; } },
    document: { createElement: () => ({}) },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PluginHost = {
    log: () => {},
    crypto: (op, key, msg) => crypto.createHash(op.replace('-', '')).update(msg).digest('hex'),
    result: (id, ok, payload) => {
      results.set(id, { ok, payload });
      waiters.get(id)?.();
    },
    httpRequest: (id, reqJson) => {
      const req = JSON.parse(reqJson);
      httpImpl(req).then((res) => sandbox.__sonicHttpResult(id, JSON.stringify(res)));
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(prelude, sandbox);
  const waitResult = (id) => new Promise((resolve) => {
    if (results.has(id)) return resolve(results.get(id));
    waiters.set(id, () => resolve(results.get(id)));
    setTimeout(() => resolve(results.get(id) || null), 3000);
  });
  return { sandbox, waitResult };
}

let pass = 0, fail = 0;
const check = (name, cond, extra='') => { console.log(`${cond?'PASS':'FAIL'} ${name} ${extra}`); cond?pass++:fail++; };

// 1) 握手 + musicUrl + lyric + pic + 未声明源拒绝
{
  const { sandbox, waitResult } = makeSandbox(async () => ({ ok:true, status:200, headers:{}, body:'<html>ok</html>', bodyBase64:false }));
  sandbox.__sonicPluginLoad(lxCode, '{}', 'lx', JSON.stringify({name:'Sonic LX 自测源',version:'1.0.0'}), 'load1');
  const load = await waitResult('load1');
  const loadJson = JSON.parse(load.payload);
  check('inited handshake', load.ok && loadJson.ok && loadJson.protocol==='lx', JSON.stringify(loadJson.lxSources));
  check('declared sources intersect', !!loadJson.lxSources.tx && !!loadJson.lxSources.local && !loadJson.lxSources.kw);

  sandbox.__sonicPluginCall('c1','lxRequest', JSON.stringify([{source:'tx',action:'musicUrl',info:{type:'320k',musicInfo:{name:'测试',singer:'歌手',source:'tx',songmid:'abc',strMediaMid:'m1'}}}]));
  const c1 = await waitResult('c1');
  check('musicUrl via lx.request', c1.ok && JSON.parse(c1.payload).includes('SoundHelix'), c1.payload);

  sandbox.__sonicPluginCall('c2','lxRequest', JSON.stringify([{source:'local',action:'lyric',info:{type:'music',musicInfo:{name:'本地歌',source:'local',filePath:'/x.mp3'}}}]));
  const c2 = await waitResult('c2');
  check('lyric local', c2.ok && JSON.parse(c2.payload).lyric.includes('LX 自测歌词'), c2.payload);

  sandbox.__sonicPluginCall('c3','lxRequest', JSON.stringify([{source:'kw',action:'musicUrl',info:{type:'128k',musicInfo:{name:'x',source:'kw',songmid:'1'}}}]));
  const c3 = await waitResult('c3');
  check('undeclared source rejected', !c3.ok && c3.payload.includes('未声明源'), c3.payload);

  sandbox.__sonicPluginCall('c4','search', JSON.stringify(['x']));
  const c4 = await waitResult('c4');
  check('no search action', !c4.ok, c4.payload);
}

// 2) 异步 inited
{
  const code = `/**\n * @name 异步源\n * @version 0.1\n */\nconst {EVENT_NAMES,on,send}=globalThis.lx; on(EVENT_NAMES.request, async()=> 'https://example.com/a.mp3'); setTimeout(()=>send(EVENT_NAMES.inited,{sources:{wy:{type:'music',actions:['musicUrl'],qualitys:['128k']}}}), 300);`;
  const { sandbox, waitResult } = makeSandbox(async () => ({ok:true,status:200,headers:{},body:'',bodyBase64:false}));
  const ret = sandbox.__sonicPluginLoad(code, '{}', 'lx', '{}', 'load2');
  check('async init pending', JSON.parse(ret).pending === true);
  const load = await waitResult('load2');
  check('async inited completes', load.ok && JSON.parse(load.payload).ok);
}

// 3) 未 inited 超时（缩短等待：只验证 pending 且不误报成功；15s 超时逻辑在 prelude 内）
{
  const code = `/**\n * @name 沉默源\n */\nconst {EVENT_NAMES,on}=globalThis.lx; on(EVENT_NAMES.request, async()=> 'https://example.com/a.mp3');`;
  const { sandbox, waitResult } = makeSandbox(async () => ({ok:true,status:200,headers:{},body:'',bodyBase64:false}));
  sandbox.__sonicPluginLoad(code, '{}', 'lx', '{}', 'load3');
  const load = await waitResult('load3');
  check('no inited -> not loaded yet (timeout path armed)', load === null);
}

// 4) 非法返回拒绝（非 URL）
{
  const code = `/**\n * @name 坏源\n */\nconst {EVENT_NAMES,on,send}=globalThis.lx; on(EVENT_NAMES.request, async()=> 'not-a-url'); send(EVENT_NAMES.inited,{sources:{tx:{type:'music',actions:['musicUrl'],qualitys:['128k']}}});`;
  const { sandbox, waitResult } = makeSandbox(async () => ({ok:true,status:200,headers:{},body:'',bodyBase64:false}));
  sandbox.__sonicPluginLoad(code, '{}', 'lx', '{}', 'load4');
  await waitResult('load4');
  sandbox.__sonicPluginCall('c5','lxRequest', JSON.stringify([{source:'tx',action:'musicUrl',info:{type:'128k',musicInfo:{name:'x',source:'tx',songmid:'1'}}}]));
  const c5 = await waitResult('c5');
  check('invalid url rejected', !c5.ok && c5.payload.includes('合法'), c5.payload);
}

// 5) 扫描拒绝特征（与 PluginStore.rejectPatterns 对齐的正则复刻，Kotlin 侧真机再验）
{
  const reject = [/\beval\s*\(/, /new\s+Function\s*\(/, /\bimportScripts\s*\(/, /\bWebSocket\b/, /sendBeacon/, /localStorage|sessionStorage|indexedDB/, /SonicNative|PluginHost/];
  const obfuscated = `/**\n * @name 混淆源\n */\nconst x=eval(atob('...'));`;
  check('scan rejects eval', reject.some((r) => r.test(obfuscated)));
  check('test source passes scan patterns', !reject.some((r) => r.test(lxCode)));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
