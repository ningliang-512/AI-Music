// Sonic 0.13 安全单测：插件沙箱 P0 修复的回归用例。
// 密码不注入走真实 prelude；网络守卫规则与 PluginNetGuard.kt 对齐复刻
// （Kotlin 侧真机再验，与 test-lx.mjs 里扫描正则复刻同一做法）。
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

const prelude = fs.readFileSync(
  new URL('../app/src/main/assets/plugin-sandbox/prelude.js', import.meta.url), 'utf8');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};

/* ---------- 1) 密码类 userVariables 不注入脚本（真实 prelude） ---------- */
{
  const results = new Map();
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
    result: (id, ok, payload) => results.set(id, { ok, payload }),
    httpRequest: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(prelude, sandbox);
  // 模拟原生层误传全量（含密码）：prelude 必须剥掉密码类键，只留普通配置
  const code = `module.exports = {
    platform: '自建服务', version: '1.0.0',
    userVariables: [
      { key: 'serverUrl', name: '服务器' },
      { key: 'password', name: '密码', type: 'password' },
    ],
    search: async () => [{ id: '1', title: JSON.stringify(env.getUserVariables()) }],
  };`;
  sandbox.__sonicPluginLoad(code, JSON.stringify({
    serverUrl: 'https://nas.example.com', password: 'hunter2-secret',
    token: 'tok-123456', apiKey: 'key-abcdef',
  }), 'musicfree', '{}', 'load-sec');
  const load = results.get('load-sec');
  check('plugin loads', load?.ok && JSON.parse(load.payload).ok);
  sandbox.__sonicPluginCall('c-sec', 'search', JSON.stringify(['x', 1, 'music']));
  await new Promise((r) => setTimeout(r, 200));
  const call = results.get('c-sec');
  const seen = call?.ok ? JSON.parse(call.payload)[0].title : '';
  check('password not visible to script', !seen.includes('hunter2-secret'), seen);
  check('token/apiKey not visible to script',
    !seen.includes('tok-123456') && !seen.includes('key-abcdef'), seen);
  check('plain config still visible', seen.includes('nas.example.com'), seen);
}

/* ---------- 2) 网络守卫规则（与 PluginNetGuard.kt 对齐） ---------- */
const secretKey = (k) => /password|passwd|pwd|secret|token|cookie|credential|api[_-]?key|auth/i.test(k);
// 0.16.1 端口严格化镜像（PluginNetGuard.endpointAllowed）
const endpointAllowed = (urlStr, allowlist) => {
  const u = new URL(urlStr);
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  const def = u.protocol === 'https:' ? 443 : 80;
  const eff = u.port ? Number(u.port) : def;
  return allowlist.some((raw) => {
    const e = raw.toLowerCase().trim();
    const eh = e.split(':')[0].replace(/\.$/, '');
    const ep = e.includes(':') ? Number(e.split(':')[1]) : null;
    return eh && (h === eh || h.endsWith('.' + eh)) &&
      (ep !== null && !Number.isNaN(ep) ? eff === ep : eff === def);
  });
};
const hostAllowed = (host, allowlist) => endpointAllowed(`https://${host}/`, allowlist);
const isDowngrade = (from, to) =>
  from.startsWith('https://') && to.startsWith('http://');
const containsSecret = (text, secrets) =>
  !!text && secrets.some((s) => s.length >= 4 && text.includes(s));
function isPrivateIp(ip) {
  if (ip.includes(':')) { // IPv6 粗判：::1 / fc00::/7 / fe80::/10
    const low = ip.toLowerCase();
    return low === '::1' || low.startsWith('fc') || low.startsWith('fd') ||
      /^fe[89ab]/.test(low);
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 240;
}

check('secret key detection',
  secretKey('password') && secretKey('api_token') && secretKey('apiKey') &&
  !secretKey('serverUrl') && !secretKey('username'));

const wl = ['api.bilibili.com', 'www.missevan.com'];
check('allowlist exact', hostAllowed('api.bilibili.com', wl));
check('allowlist subdomain', hostAllowed('v2.api.bilibili.com', wl));
check('allowlist rejects other domain', !hostAllowed('evil.example.com', wl));
check('allowlist rejects suffix trick', !hostAllowed('api.bilibili.com.evil.com', wl));
check('allowlist rejects parent of listed', !hostAllowed('bilibili.com', wl));
check('port: unspecified allows https default', endpointAllowed('https://api.bilibili.com/x', wl));
check('port: unspecified rejects non-default', !endpointAllowed('https://api.bilibili.com:8443/x', wl));
check('port: unspecified rejects http non-default', !endpointAllowed('http://api.bilibili.com:8080/x', wl));
check('port: unspecified allows http default', endpointAllowed('http://api.bilibili.com/x', wl));
check('port: specified strict match', endpointAllowed('https://nas.example.com:8443/x', ['nas.example.com:8443']));
check('port: specified rejects other port', !endpointAllowed('https://nas.example.com/x', ['nas.example.com:8443']));
check('port: specified rejects http alt', !endpointAllowed('http://nas.example.com:8080/x', ['nas.example.com:8443']));

for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.1.1', '172.31.255.1',
  '192.168.1.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1']) {
  check(`private blocked ${ip}`, isPrivateIp(ip));
}
for (const ip of ['8.8.8.8', '172.32.0.1', '192.169.1.1', '100.128.0.1', '1.1.1.1']) {
  check(`public allowed ${ip}`, !isPrivateIp(ip));
}

check('https->http downgrade blocked',
  isDowngrade('https://api.example.com/a', 'http://api.example.com/a'));
check('http->https upgrade ok',
  !isDowngrade('http://api.example.com/a', 'https://api.example.com/a'));

const secrets = ['hunter2-secret'];
check('credential in URL blocked',
  containsSecret('https://x.example.com/?p=hunter2-secret', secrets));
check('credential in body blocked',
  containsSecret('user=a&password=hunter2-secret', secrets));
check('clean request passes',
  !containsSecret('https://api.bilibili.com/x?kw=test', secrets));
check('short secret ignored (no false positive)',
  !containsSecret('https://x.example.com/?a=abc', ['abc']));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
