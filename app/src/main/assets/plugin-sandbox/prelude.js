/**
 * Sonic 插件沙箱 prelude（MusicFree 协议兼容层 v1）。
 *
 * 运行在隔离 WebView 中：无 SonicNative 桥、无 domStorage、网络被原生层拦截，
 * 插件联网只能经 axios 垫片 -> PluginHost.httpRequest 原生转发（域名记日志）。
 * 内置模块子集：axios / cheerio(load) / crypto-js(MD5/SHA/Hmac) / dayjs / he / qs。
 * 未支持的模块在 require 时明确抛错，不静默降级。
 */
(function () {
  'use strict';

  // 关闭一切直连通道（原生层还会再拦一遍，双保险）
  try { delete window.fetch; } catch (e) { window.fetch = undefined; }
  try { delete window.XMLHttpRequest; } catch (e) { window.XMLHttpRequest = undefined; }
  try { delete window.WebSocket; } catch (e) { window.WebSocket = undefined; }
  try { delete window.EventSource; } catch (e) { window.EventSource = undefined; }
  if (navigator && navigator.sendBeacon) {
    try { navigator.sendBeacon = undefined; } catch (e) { /* ignore */ }
  }

  var host = window.PluginHost;
  // 插件代码不应直接拿到桥：捕获后删除全局引用（扫描层也会拒绝引用 PluginHost 的脚本）
  try { delete window.PluginHost; } catch (e) { window.PluginHost = undefined; }

  function hostLog(level, args) {
    try {
      var msg = Array.prototype.map.call(args, function (a) {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (e) { return String(a); }
      }).join(' ');
      host.log(level, msg);
    } catch (e) { /* ignore */ }
  }
  var sandboxConsole = {
    log: function () { hostLog('log', arguments); },
    info: function () { hostLog('info', arguments); },
    warn: function () { hostLog('warn', arguments); },
    error: function () { hostLog('error', arguments); },
    debug: function () { hostLog('debug', arguments); },
  };

  /* ---------------- axios 垫片 ---------------- */

  var httpSeq = 0;
  var httpPending = {};

  window.__sonicHttpResult = function (id, jsonText) {
    var pending = httpPending[id];
    if (!pending) return;
    delete httpPending[id];
    var res;
    try { res = JSON.parse(jsonText); } catch (e) {
      pending.reject(new Error('原生网络层返回异常'));
      return;
    }
    if (!res.ok) {
      pending.reject(new Error(res.error || '网络请求失败'));
      return;
    }
    var data = res.body;
    if (!res.bodyBase64 && typeof data === 'string') {
      var trimmed = data.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try { data = JSON.parse(trimmed); } catch (e) { /* 保持文本 */ }
      }
    }
    if (pending.raw) {
      pending.resolve({
        status: res.status, headers: res.headers || {},
        body: data, bodyText: typeof res.body === 'string' ? res.body : '',
        bodyBase64: !!res.bodyBase64,
      });
      return;
    }
    var response = {
      data: data,
      status: res.status,
      statusText: '',
      headers: res.headers || {},
      config: pending.config,
    };
    if (res.status >= 200 && res.status < 300) {
      pending.resolve(response);
    } else {
      var err = new Error('Request failed with status code ' + res.status);
      err.response = response;
      err.config = pending.config;
      pending.reject(err);
    }
  };

  function buildUrl(url, params) {
    if (!params || typeof params !== 'object') return url;
    var pairs = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v === undefined || v === null) return;
      pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    });
    if (!pairs.length) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + pairs.join('&');
  }

  function axiosRequest(config) {
    config = config || {};
    var method = (config.method || 'get').toUpperCase();
    var url = buildUrl(config.url || '', config.params);
    var headers = {};
    if (config.headers) {
      Object.keys(config.headers).forEach(function (k) {
        headers[k] = String(config.headers[k]);
      });
    }
    var body = null;
    if (config.data !== undefined && config.data !== null) {
      if (typeof config.data === 'string') {
        body = config.data;
      } else if (typeof URLSearchParams !== 'undefined' &&
                 config.data instanceof URLSearchParams) {
        body = config.data.toString();
        if (!headers['Content-Type']) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
        }
      } else {
        body = JSON.stringify(config.data);
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      }
    }
    return new Promise(function (resolve, reject) {
      var id = 'h' + (++httpSeq);
      httpPending[id] = { resolve: resolve, reject: reject, config: config };
      host.httpRequest(id, JSON.stringify({
        method: method,
        url: url,
        headers: headers,
        body: body,
        timeoutMs: config.timeout || 15000,
      }));
    });
  }

  // 原始 HTTP（LX request 用）：任何状态码都 resolve，网络错误才 reject
  function httpRaw(config) {
    return new Promise(function (resolve, reject) {
      var id = 'h' + (++httpSeq);
      httpPending[id] = { resolve: resolve, reject: reject, config: config, raw: true };
      host.httpRequest(id, JSON.stringify({
        method: (config.method || 'GET').toUpperCase(),
        url: config.url, headers: config.headers || {},
        body: config.body === undefined ? null : config.body,
        timeoutMs: config.timeout || 20000,
      }));
    });
  }

  function axios(configOrUrl, maybeConfig) {
    if (typeof configOrUrl === 'string') {
      var cfg = maybeConfig || {};
      cfg.url = configOrUrl;
      return axiosRequest(cfg);
    }
    return axiosRequest(configOrUrl);
  }
  ['get', 'delete', 'head', 'options'].forEach(function (m) {
    axios[m] = function (url, config) {
      var cfg = config || {};
      cfg.method = m;
      cfg.url = url;
      return axiosRequest(cfg);
    };
  });
  ['post', 'put', 'patch'].forEach(function (m) {
    axios[m] = function (url, data, config) {
      var cfg = config || {};
      cfg.method = m;
      cfg.url = url;
      cfg.data = data;
      return axiosRequest(cfg);
    };
  });
  axios.create = function (defaults) {
    defaults = defaults || {};
    function instance(configOrUrl, maybeConfig) {
      var cfg = typeof configOrUrl === 'string'
        ? Object.assign({}, maybeConfig, { url: configOrUrl })
        : Object.assign({}, configOrUrl);
      if (defaults.baseURL && cfg.url && !/^https?:\/\//.test(cfg.url)) {
        cfg.url = defaults.baseURL.replace(/\/$/, '') + '/' + cfg.url.replace(/^\//, '');
      }
      cfg.headers = Object.assign({}, defaults.headers, cfg.headers);
      return axiosRequest(cfg);
    }
    ['get', 'delete', 'head'].forEach(function (m) {
      instance[m] = function (url, config) {
        return instance(Object.assign({}, config, { method: m, url: url }));
      };
    });
    ['post', 'put', 'patch'].forEach(function (m) {
      instance[m] = function (url, data, config) {
        return instance(Object.assign({}, config, { method: m, url: url, data: data }));
      };
    });
    return instance;
  };
  axios.defaults = { headers: { common: {} } };

  /* ---------------- cheerio 子集（原生 DOM） ---------------- */

  function wrapElements(elements) {
    var list = Array.prototype.slice.call(elements || []);
    var wrapper = {
      length: list.length,
      text: function () {
        return list.map(function (el) { return el.textContent || ''; }).join('');
      },
      html: function () {
        return list.length ? list[0].innerHTML : null;
      },
      attr: function (name) {
        return list.length ? list[0].getAttribute(name) : undefined;
      },
      each: function (cb) {
        list.forEach(function (el, i) { cb(i, el); });
        return wrapper;
      },
      map: function (cb) {
        var out = list.map(function (el, i) { return cb(i, el); });
        return {
          get: function () { return out; },
          toArray: function () { return out; },
          length: out.length,
        };
      },
      find: function (selector) {
        var found = [];
        list.forEach(function (el) {
          if (el.querySelectorAll) {
            found = found.concat(Array.prototype.slice.call(el.querySelectorAll(selector)));
          }
        });
        return wrapElements(found);
      },
      first: function () { return wrapElements(list.slice(0, 1)); },
      eq: function (i) { return wrapElements(list.slice(i, i + 1)); },
      parent: function () {
        return wrapElements(list.map(function (el) { return el.parentElement; })
          .filter(Boolean));
      },
      children: function (selector) {
        var found = [];
        list.forEach(function (el) {
          Array.prototype.forEach.call(el.children || [], function (child) {
            if (!selector || child.matches(selector)) found.push(child);
          });
        });
        return wrapElements(found);
      },
      get: function (i) { return list[i]; },
      toArray: function () { return list.slice(); },
    };
    list.forEach(function (el, i) { wrapper[i] = el; });
    return wrapper;
  }

  function cheerioLoad(html) {
    var doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    function $(selector) {
      if (typeof selector === 'string') {
        return wrapElements(doc.querySelectorAll(selector));
      }
      if (selector && selector.nodeType) return wrapElements([selector]);
      return wrapElements([]);
    }
    $.html = function () { return doc.documentElement.outerHTML; };
    $.text = function () { return doc.body ? doc.body.textContent : ''; };
    return $;
  }

  /* ---------------- crypto-js 子集（原生原语） ---------------- */

  function wordArray(hex) {
    return {
      _hex: hex,
      toString: function (enc) {
        if (enc && enc._name === 'Base64') {
          var bytes = hex.match(/.{2}/g).map(function (h) { return parseInt(h, 16); });
          var binary = String.fromCharCode.apply(null, bytes);
          return btoa(binary);
        }
        return hex;
      },
    };
  }
  var cryptoJs = {
    enc: {
      Hex: { _name: 'Hex' },
      Base64: { _name: 'Base64' },
      Utf8: { _name: 'Utf8' },
      parse: function (s) { return s; },
    },
    MD5: function (msg) { return wordArray(host.crypto('md5', '', String(msg))); },
    SHA1: function (msg) { return wordArray(host.crypto('sha1', '', String(msg))); },
    SHA256: function (msg) { return wordArray(host.crypto('sha256', '', String(msg))); },
    HmacSHA1: function (msg, key) {
      return wordArray(host.crypto('hmac-sha1', String(key), String(msg)));
    },
    HmacSHA256: function (msg, key) {
      return wordArray(host.crypto('hmac-sha256', String(key), String(msg)));
    },
    AES: {
      encrypt: function () { throw new Error('crypto-js AES 未在 Sonic 沙箱中支持'); },
      decrypt: function () { throw new Error('crypto-js AES 未在 Sonic 沙箱中支持'); },
    },
  };

  /* ---------------- dayjs / he / qs 子集 ---------------- */

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function dayjsWrap(date) {
    return {
      format: function (fmt) {
        fmt = fmt || 'YYYY-MM-DD HH:mm:ss';
        return fmt
          .replace('YYYY', String(date.getFullYear()))
          .replace('MM', pad(date.getMonth() + 1))
          .replace('DD', pad(date.getDate()))
          .replace('HH', pad(date.getHours()))
          .replace('mm', pad(date.getMinutes()))
          .replace('ss', pad(date.getSeconds()));
      },
      unix: function () { return Math.floor(date.getTime() / 1000); },
      valueOf: function () { return date.getTime(); },
      toDate: function () { return date; },
    };
  }
  function dayjs(input) {
    if (input === undefined || input === null) return dayjsWrap(new Date());
    if (typeof input === 'number') return dayjsWrap(new Date(input));
    return dayjsWrap(new Date(input));
  }
  dayjs.unix = function (sec) { return dayjsWrap(new Date(sec * 1000)); };

  var he = {
    decode: function (html) {
      var ta = document.createElement('textarea');
      ta.innerHTML = String(html || '');
      return ta.value;
    },
    encode: function (text) {
      var div = document.createElement('div');
      div.textContent = String(text || '');
      return div.innerHTML;
    },
  };

  var qs = {
    stringify: function (obj) {
      if (!obj) return '';
      return Object.keys(obj)
        .filter(function (k) { return obj[k] !== undefined && obj[k] !== null; })
        .map(function (k) {
          return encodeURIComponent(k) + '=' + encodeURIComponent(String(obj[k]));
        })
        .join('&');
    },
    parse: function (str) {
      var out = {};
      String(str || '').replace(/^\?/, '').split('&').forEach(function (pair) {
        if (!pair) return;
        var idx = pair.indexOf('=');
        var k = idx >= 0 ? pair.slice(0, idx) : pair;
        var v = idx >= 0 ? pair.slice(idx + 1) : '';
        out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
      });
      return out;
    },
  };

  var builtinModules = {
    'axios': axios,
    'cheerio': { load: cheerioLoad },
    'crypto-js': cryptoJs,
    'dayjs': dayjs,
    'he': he,
    'qs': qs,
  };

  function sandboxRequire(name) {
    if (Object.prototype.hasOwnProperty.call(builtinModules, name)) {
      return builtinModules[name];
    }
    throw new Error('Sonic 沙箱未支持的模块：' + name);
  }

  /* ---------------- 插件加载与调用 ---------------- */

  var pluginExports = null;
  var userVariables = {};
  var pluginProtocol = 'musicfree';
  var lxHandler = null;
  var lxInit = null; // {sources:{kw:{actions,qualitys},...}}
  var lxUpdateAlertSent = false;

  /* ---------------- LX 协议兼容层（0.11） ----------------
   * 播放器侧兼容：globalThis.lx 的 EVENT_NAMES/request/on/send/utils。
   * 只做协议握手与取链转发；不预置任何 LX 音源脚本。
   * 网络仍经原生转发（域名日志/限大小/超时），updateAlert 只记日志不展示不跟随。
   */
  var LX_SOURCES = ['kw', 'kg', 'tx', 'wy', 'mg', 'local'];
  var LX_ACTIONS = { kw: ['musicUrl'], kg: ['musicUrl'], tx: ['musicUrl'],
    wy: ['musicUrl'], mg: ['musicUrl'], local: ['musicUrl', 'lyric', 'pic'] };
  var LX_QUALITYS = ['128k', '320k', 'flac', 'flac24bit'];

  function lxBufferFrom(value, encoding) {
    var bytes;
    if (typeof value === 'string') {
      var enc = String(encoding || 'utf8').toLowerCase();
      if (enc === 'base64') {
        var bin = atob(value);
        bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else if (enc === 'hex') {
        bytes = new Uint8Array(Math.floor(value.length / 2));
        for (var j = 0; j < bytes.length; j++) bytes[j] = parseInt(value.substr(j * 2, 2), 16);
      } else if (enc === 'binary' || enc === 'latin1') {
        bytes = new Uint8Array(value.length);
        for (var k = 0; k < value.length; k++) bytes[k] = value.charCodeAt(k) & 0xff;
      } else {
        bytes = new TextEncoder().encode(value);
      }
    } else if (Array.isArray(value)) {
      bytes = new Uint8Array(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else {
      throw new Error('lx.utils.buffer.from: 不支持的输入类型');
    }
    // Buffer 风格 toString(encoding)
    bytes.toString = function (enc2) {
      var e = String(enc2 || 'utf8').toLowerCase();
      if (e === 'hex') {
        return Array.prototype.map.call(bytes, function (b) {
          return ('0' + b.toString(16)).slice(-2);
        }).join('');
      }
      if (e === 'base64') {
        var bin2 = '';
        bytes.forEach(function (b) { bin2 += String.fromCharCode(b); });
        return btoa(bin2);
      }
      if (e === 'binary' || e === 'latin1') {
        var out = '';
        bytes.forEach(function (b) { out += String.fromCharCode(b); });
        return out;
      }
      return new TextDecoder().decode(bytes);
    };
    return bytes;
  }

  function makeLx(scriptInfo) {
    var EVENT_NAMES = Object.freeze({
      request: 'request', inited: 'inited', updateAlert: 'updateAlert',
    });
    var lx = {
      EVENT_NAMES: EVENT_NAMES,
      version: '2.0.0',
      env: 'mobile',
      currentScriptInfo: scriptInfo || {},
      on: function (eventName, handler) {
        if (eventName !== EVENT_NAMES.request) {
          return Promise.reject(new Error('The event is not supported: ' + eventName));
        }
        lxHandler = handler;
        return Promise.resolve();
      },
      send: function (eventName, data) {
        if (eventName === EVENT_NAMES.inited) {
          if (lxInit) return Promise.reject(new Error('Script is inited'));
          try {
            lxInit = normalizeLxInit(data);
          } catch (e) {
            return Promise.reject(e);
          }
          if (lxInitWaiter) { var w = lxInitWaiter; lxInitWaiter = null; w(lxInit); }
          return Promise.resolve();
        }
        if (eventName === EVENT_NAMES.updateAlert) {
          if (lxUpdateAlertSent) {
            return Promise.reject(new Error('The update alert can only be called once.'));
          }
          lxUpdateAlertSent = true;
          // 只记日志：不展示、不打开更新链接、不跟随更新（版本哈希固定）
          hostLog('warn', ['LX updateAlert（已忽略）:',
            String(data && data.log || '').slice(0, 200)]);
          return Promise.resolve();
        }
        return Promise.reject(new Error('The event is not supported: ' + eventName));
      },
      request: function (url, options, callback) {
        if (typeof options === 'function') { callback = options; options = {}; }
        options = options || {};
        var cancelled = false;
        var method = String(options.method || 'get').toLowerCase();
        var headers = {};
        if (options.headers) {
          Object.keys(options.headers).forEach(function (k) {
            headers[k] = String(options.headers[k]);
          });
        }
        var body = null;
        var data = options.body !== undefined ? options.body
          : (options.form !== undefined ? options.form : options.formData);
        var isForm = options.body === undefined &&
          (options.form !== undefined || options.formData !== undefined);
        if (data !== undefined && data !== null) {
          if (typeof data === 'string') {
            body = data;
          } else if (isForm) {
            body = qs.stringify(data);
            if (!headers['Content-Type'] && !headers['content-type']) {
              headers['Content-Type'] = 'application/x-www-form-urlencoded';
            }
          } else if (method === 'get' &&
              !/application\/json/i.test(headers['Content-Type'] || headers['content-type'] || '')) {
            url = buildUrl(url, data);
          } else if (/application\/json/i.test(headers['Content-Type'] || headers['content-type'] || '')) {
            body = JSON.stringify(data);
          } else {
            body = qs.stringify(data);
            if (!headers['Content-Type'] && !headers['content-type']) {
              headers['Content-Type'] = 'application/x-www-form-urlencoded';
            }
          }
        }
        httpRaw({
          method: method, url: String(url), headers: headers, body: body,
          timeout: Math.min(Number(options.timeout) || 20000, 60000),
        }).then(function (res) {
          if (cancelled) return;
          var resp = {
            statusCode: res.status, statusMessage: '', headers: res.headers,
            body: res.body, bytes: res.bodyText ? res.bodyText.length : 0,
          };
          try { callback.call(lx, null, resp, resp.body); }
          catch (e) { hostLog('error', ['LX request callback error:', String(e && e.message || e)]); }
        }).catch(function (err) {
          if (cancelled) return;
          try { callback.call(lx, err, null, null); }
          catch (e) { hostLog('error', ['LX request callback error:', String(e && e.message || e)]); }
        });
        return function () { cancelled = true; };
      },
      utils: {
        crypto: {
          md5: function (str) { return host.crypto('md5', '', String(str)); },
          randomBytes: function (size) {
            var buf = new Uint8Array(Number(size) || 0);
            crypto.getRandomValues(buf);
            return lxBufferFrom(buf);
          },
          aesEncrypt: function () {
            throw new Error('lx.utils.crypto.aesEncrypt 未在 Sonic 沙箱中支持');
          },
          rsaEncrypt: function () {
            throw new Error('lx.utils.crypto.rsaEncrypt 未在 Sonic 沙箱中支持');
          },
        },
        buffer: {
          from: lxBufferFrom,
          bufToString: function (buf, format) {
            return lxBufferFrom(buf).toString(format || 'utf8');
          },
        },
        zlib: {
          inflate: function () {
            return Promise.reject(new Error('lx.utils.zlib.inflate 未在 Sonic 沙箱中支持'));
          },
          deflate: function () {
            return Promise.reject(new Error('lx.utils.zlib.deflate 未在 Sonic 沙箱中支持'));
          },
        },
      },
    };
    return lx;
  }

  function normalizeLxInit(data) {
    if (!data || typeof data !== 'object' || !data.sources ||
        typeof data.sources !== 'object') {
      throw new Error('LX inited 缺少 sources 声明');
    }
    var sources = {};
    LX_SOURCES.forEach(function (key) {
      var s = data.sources[key];
      if (!s || s.type !== 'music') return;
      var actions = (Array.isArray(s.actions) ? s.actions : [])
        .filter(function (a) { return LX_ACTIONS[key].indexOf(a) >= 0; });
      var qualitys = (Array.isArray(s.qualitys) ? s.qualitys : [])
        .filter(function (q) { return LX_QUALITYS.indexOf(q) >= 0; });
      if (actions.length) sources[key] = { type: 'music', actions: actions, qualitys: qualitys };
    });
    if (!Object.keys(sources).length) {
      throw new Error('LX 脚本未声明任何受支持的源（kw/kg/tx/wy/mg/local）');
    }
    return { sources: sources };
  }

  var lxInitWaiter = null;

  function lxCall(payload) {
    if (!lxInit) return Promise.reject(new Error('LX 脚本未完成初始化（未发送 inited）'));
    if (!lxHandler) return Promise.reject(new Error('LX 脚本未注册 request 处理器'));
    var source = payload && payload.source;
    var action = payload && payload.action;
    var declared = lxInit.sources[source];
    if (!declared) return Promise.reject(new Error('LX 脚本未声明源：' + source));
    if (declared.actions.indexOf(action) < 0) {
      return Promise.reject(new Error('LX 脚本未声明动作：' + source + '/' + action));
    }
    return Promise.resolve()
      .then(function () { return lxHandler.call(window.lx, payload); })
      .then(function (value) {
        if (action === 'musicUrl' || action === 'pic') {
          if (typeof value !== 'string' || value.length > 2048 ||
              !/^https?:\/\//.test(value)) {
            throw new Error('LX ' + action + ' 未返回合法 http(s) 地址');
          }
          return value;
        }
        if (action === 'lyric') {
          if (!value || typeof value !== 'object' ||
              typeof value.lyric !== 'string' || value.lyric.length > 51200) {
            throw new Error('LX lyric 未返回合法歌词对象');
          }
          return {
            lyric: value.lyric,
            tlyric: typeof value.tlyric === 'string' && value.tlyric.length <= 200 * 1024 ? value.tlyric : null, // 0.20 与歌词 200KB 上限一致，原 5120 会截掉整段翻译
            rlyric: typeof value.rlyric === 'string' && value.rlyric.length <= 200 * 1024 ? value.rlyric : null,
            lxlyric: typeof value.lxlyric === 'string' && value.lxlyric.length < 8192 ? value.lxlyric : null,
          };
        }
        throw new Error('未知 LX 动作：' + action);
      });
  }

  window.__sonicPluginLoad = function (code, userVarsJson, protocol, infoJson, loadCallId) {
    try {
      userVariables = JSON.parse(userVarsJson || '{}');
      // 纵深防御（0.13）：原生层已不注入密码类值，这里再剥一层，
      // 即使上层误传，脚本也拿不到 password/token/secret 类配置。
      Object.keys(userVariables).forEach(function (k) {
        if (/password|passwd|pwd|secret|token|cookie|credential|api[_-]?key|auth/i.test(k)) {
          delete userVariables[k];
        }
      });
    } catch (e) { userVariables = {}; }
    pluginProtocol = protocol === 'lx' ? 'lx' : 'musicfree';
    var scriptInfo = {};
    try { scriptInfo = JSON.parse(infoJson || '{}'); } catch (e) { scriptInfo = {}; }
    scriptInfo.rawScript = code;
    var moduleObj = { exports: {} };
    var env = {
      getUserVariables: function () { return userVariables; },
      os: 'android',
      appVersion: '0.13.0',
    };
    function done(payload) {
      var text = JSON.stringify(payload);
      if (loadCallId) host.result(loadCallId, !!payload.ok, text);
      return text;
    }
    try {
      if (pluginProtocol === 'lx') {
        lxHandler = null;
        lxInit = null;
        lxUpdateAlertSent = false;
        window.lx = makeLx(scriptInfo);
      }
      // 插件代码在函数作用域内执行：只能看到 module/exports/require/env/console
      // （LX 脚本经 globalThis.lx / window.lx 握手）
      var factory = new Function(
        'module', 'exports', 'require', 'env', 'console',
        code + '\n;return module.exports;'
      );
      pluginExports = factory(
        moduleObj, moduleObj.exports, sandboxRequire, env, sandboxConsole
      ) || moduleObj.exports;
      if (pluginProtocol === 'lx') {
        var finish = function () {
          var caps = [];
          Object.keys(lxInit.sources).forEach(function (k) {
            lxInit.sources[k].actions.forEach(function (a) {
              if (caps.indexOf(a) < 0) caps.push(a);
            });
          });
          done({ ok: true, protocol: 'lx', capabilities: caps, lxSources: lxInit.sources });
        };
        if (lxInit) { finish(); return JSON.stringify({ ok: true, pending: false }); }
        // 异步初始化：等 inited（最长 15s），超时明确失败
        var timer = setTimeout(function () {
          if (lxInitWaiter) {
            lxInitWaiter = null;
            done({ ok: false, error: 'LX 脚本初始化超时（15s 内未发送 inited）' });
          }
        }, 15000);
        lxInitWaiter = function () { clearTimeout(timer); finish(); };
        return JSON.stringify({ ok: true, pending: true });
      }
      var caps2 = Object.keys(pluginExports).filter(function (k) {
        return typeof pluginExports[k] === 'function';
      });
      return done({ ok: true, protocol: 'musicfree', capabilities: caps2 });
    } catch (e) {
      return done({ ok: false, error: String(e && e.message || e) });
    }
  };

  window.__sonicPluginCall = function (callId, method, argsJson) {
    function fail(message) { host.result(callId, false, String(message)); }
    var args;
    try { args = JSON.parse(argsJson || '[]'); } catch (e) { args = []; }
    if (pluginProtocol === 'lx') {
      if (method !== 'lxRequest') { fail('LX 脚本不支持能力：' + method); return; }
      lxCall(args[0]).then(function (value) {
        host.result(callId, true, JSON.stringify(value === undefined ? null : value));
      }).catch(function (e) {
        fail(e && e.message ? e.message : String(e));
      });
      return;
    }
    if (!pluginExports) { fail('插件未加载'); return; }
    var fn = pluginExports[method];
    if (typeof fn !== 'function') {
      fail('插件不支持能力：' + method);
      return;
    }
    Promise.resolve()
      .then(function () { return fn.apply(pluginExports, args); })
      .then(function (value) {
        host.result(callId, true, JSON.stringify(value === undefined ? null : value));
      })
      .catch(function (e) {
        fail(e && e.message ? e.message : String(e));
      });
  };
})();
