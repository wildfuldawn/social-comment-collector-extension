/**
 * 抖音页面 MAIN world 注入脚本（run_at: document_start）。
 * 1) 在页面脚本执行前 hook window.fetch / XMLHttpRequest，捕获签名后的请求参数（msToken 等）与接口响应；
 * 2) 接收侧边栏经由 bridge.js 发来的请求指令，在页面上下文内直接发起 XHR/fetch，
 *    自动触发抖音页面自身的 bdms / byted_acrawler 签名拦截器补充 a_bogus + msToken。
 */
(() => {
  if (window.__SC_DY_MAIN_READY__) return;
  window.__SC_DY_MAIN_READY__ = true;

  const CHANNEL = 'SC_EXT_BRIDGE_V1';
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  const runtimeState = {
    msToken: '',
    lastSignedSeen: false,
    captures: {
      search: [],
      comment: [],
      detail: [],
    },
  };

  function classifyEndpoint(urlStr) {
    if (typeof urlStr !== 'string') return '';
    if (urlStr.includes('/aweme/v1/web/general/search') || urlStr.includes('/aweme/v1/web/search/item')) return 'search';
    if (urlStr.includes('/aweme/v1/web/comment/list')) return 'comment';
    if (urlStr.includes('/aweme/v1/web/aweme/detail')) return 'detail';
    return '';
  }

  function extractQueryMeta(urlStr) {
    try {
      const u = new URL(urlStr, location.origin);
      return {
        keyword: u.searchParams.get('keyword') || '',
        aweme_id: u.searchParams.get('aweme_id') || '',
        cursor: u.searchParams.get('cursor') || '',
      };
    } catch {
      return {};
    }
  }

  function recordCapture(kind, url, json) {
    const arr = runtimeState.captures[kind];
    if (!arr) return;
    arr.push({ ts: Date.now(), url, meta: extractQueryMeta(url), data: json });
    if (arr.length > 25) arr.shift();
    try {
      window.postMessage({
        __channel: CHANNEL,
        __dir: 'TO_EXT',
        kind: 'PASSIVE_CAPTURE',
        platform: 'douyin',
        endpoint: kind,
        url,
        data: json,
      }, '*');
    } catch {}
  }

  function inspectUrl(urlStr) {
    if (typeof urlStr !== 'string') return;
    try {
      const u = new URL(urlStr, location.origin);
      const ms = u.searchParams.get('msToken');
      if (ms && ms.length > 10) runtimeState.msToken = ms;
      if (u.searchParams.has('a_bogus') || u.searchParams.has('X-Bogus')) {
        runtimeState.lastSignedSeen = true;
      }
    } catch {}
  }

  // 在 document_start 先挂底层 hook，bdms 后续会包在更外层，因此我们既能截获页面请求，也能观测 bdms 是否已补签名
  if (origFetch) {
    window.fetch = function scWrappedFetch(input, init) {
      const urlStr = typeof input === 'string' ? input : (input && input.url) || '';
      inspectUrl(urlStr);
      const ep = classifyEndpoint(urlStr);
      const p = origFetch(input, init);
      if (ep) {
        p.then((resp) => {
          try {
            const clone = resp.clone();
            clone.json().then((j) => recordCapture(ep, urlStr, j)).catch(() => {});
          } catch {}
        }).catch(() => {});
      }
      return p;
    };
  }

  XMLHttpRequest.prototype.open = function scWrappedOpen(method, url, ...rest) {
    const urlStr = String(url || '');
    this.__scUrl = urlStr;
    this.__scWasSigned = urlStr.includes('a_bogus=') || urlStr.includes('X-Bogus=');
    inspectUrl(urlStr);
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function scWrappedSend(body) {
    const ep = classifyEndpoint(this.__scUrl || '');
    if (ep && !this.__scListenerBound) {
      this.__scListenerBound = true;
      this.addEventListener('load', () => {
        try {
          if (typeof this.responseText === 'string' && this.responseText.trim().startsWith('{')) {
            recordCapture(ep, this.__scUrl, JSON.parse(this.responseText));
          }
        } catch {}
      });
    }
    return origXhrSend.call(this, body);
  };

  function getMsToken() {
    if (runtimeState.msToken) return runtimeState.msToken;
    try {
      const m = document.cookie.match(/(?:^|;\s*)msToken=([^;]+)/);
      if (m && m[1]) return decodeURIComponent(m[1]);
    } catch {}
    try {
      const ls = localStorage.getItem('xmst') || localStorage.getItem('msToken');
      if (ls && ls.length > 10) return ls;
    } catch {}
    return '';
  }

  function buildDouyinUrl(path, params = {}) {
    const u = new URL(path, 'https://www.douyin.com');
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        u.searchParams.set(k, String(v));
      }
    }
    // 补充 Web 端基础标识参数（不覆盖调用方传入的业务参数）
    if (!u.searchParams.has('device_platform')) u.searchParams.set('device_platform', 'webapp');
    if (!u.searchParams.has('aid')) u.searchParams.set('aid', '6383');
    if (!u.searchParams.has('channel')) u.searchParams.set('channel', 'channel_pc_web');
    if (!u.searchParams.has('pc_client_type')) u.searchParams.set('pc_client_type', '1');
    const ms = getMsToken();
    if (ms && !u.searchParams.has('msToken')) u.searchParams.set('msToken', ms);
    return u.toString();
  }

  function inspectDouyinResponse(status, text) {
    const trimmed = String(text || '').trim();
    if (status === 401 || status === 403) {
      return {
        ok: false,
        status,
        code: 'LOGIN_REQUIRED',
        error: `抖音返回 HTTP ${status}，请先在当前浏览器登录 douyin.com 并刷新页面后重试`,
      };
    }
    if (!trimmed) {
      return {
        ok: false,
        status,
        code: 'EMPTY_OR_BLOCKED',
        error: '抖音接口返回空响应（未登录、命中风控或页面签名未就绪），请在浏览器打开并登录 douyin.com 后重试',
      };
    }
    if (trimmed.startsWith('<') || trimmed.includes('_$jsvmprt') || trimmed.includes('verifycenter')) {
      return {
        ok: false,
        status,
        code: 'CAPTCHA',
        error: '命中抖音安全验证/验证码页，请在浏览器中打开 douyin.com 完成验证后重试',
      };
    }

    let json;
    try {
      json = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        status,
        code: 'INVALID_JSON',
        error: `抖音返回非 JSON 内容（HTTP ${status}），可能触发验证码，请刷新 douyin.com 后重试`,
      };
    }

    // 检查风控/验证码字段
    if (json.verify_data || json.verify_check || json.captcha || json.status_code === 10000) {
      return {
        ok: false,
        status,
        code: 'CAPTCHA',
        error: '命中抖音滑块/人机验证码，请在浏览器打开 douyin.com 完成验证后重试',
      };
    }
    const msg = String(json.status_msg || json.message || '');
    if (
      json.status_code === 8 ||
      json.status_code === 2154 ||
      /登录|login/i.test(msg)
    ) {
      return {
        ok: false,
        status,
        code: 'LOGIN_REQUIRED',
        error: `抖音提示需要登录（${msg || `code=${json.status_code}`}），请先在当前浏览器登录 douyin.com 后重试`,
      };
    }
    if (/验证|滑块|captcha|verify|频繁/i.test(msg)) {
      return {
        ok: false,
        status,
        code: 'CAPTCHA',
        error: `抖音触发风控验证（${msg}），请在 douyin.com 完成验证后重试`,
      };
    }

    return { ok: true, status, data: json };
  }

  function xhrRequest(url, method = 'GET', timeoutMs = 15000) {
    return new Promise((resolve) => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url, true);
        xhr.withCredentials = true;
        xhr.timeout = timeoutMs;
        xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
        xhr.onload = () => {
          resolve({
            transport: 'xhr',
            status: xhr.status,
            text: xhr.responseText || '',
            wasSigned: Boolean(xhr.__scWasSigned),
          });
        };
        xhr.onerror = () => resolve({ transport: 'xhr', status: 0, text: '', networkError: '网络请求失败' });
        xhr.ontimeout = () => resolve({ transport: 'xhr', status: 0, text: '', networkError: '请求超时' });
        xhr.send();
      } catch (err) {
        resolve({ transport: 'xhr', status: 0, text: '', networkError: err.message || 'XHR 异常' });
      }
    });
  }

  async function fetchRequest(url, method = 'GET') {
    try {
      const resp = await window.fetch(url, {
        method,
        credentials: 'include',
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      const text = await resp.text();
      return { transport: 'fetch', status: resp.status, text };
    } catch (err) {
      return { transport: 'fetch', status: 0, text: '', networkError: err.message || 'fetch 异常' };
    }
  }

  async function handleAction(action, payload = {}) {
    if (action === 'ping') {
      const pageText = (document.title || '') + ' ' + (location.href || '');
      const isVerifyPage = /verify|captcha|安全验证/i.test(pageText);
      return {
        ok: true,
        data: {
          ready: true,
          href: location.href,
          isVerifyPage,
          hasBdms: Boolean(window.bdms || window.byted_acrawler || runtimeState.lastSignedSeen),
          hasMsToken: Boolean(getMsToken()),
        },
      };
    }

    if (action === 'request') {
      const url = buildDouyinUrl(payload.path, payload.params || {});
      const method = payload.method || 'GET';

      // 优先通过 XHR 发起（抖音页面 bdms 默认 hook XMLHttpRequest 自动注入 a_bogus）
      let raw = await xhrRequest(url, method);
      if (raw.networkError) {
        raw = await fetchRequest(url, method);
      } else if (!raw.text.trim() && !raw.wasSigned) {
        // 若 XHR 未被签名导致空响应，尝试通过 window.fetch 走另一条 bdms 拦截链
        const retry = await fetchRequest(url, method);
        if (!retry.networkError && retry.text.trim()) raw = retry;
      }

      if (raw.networkError) {
        return { ok: false, code: 'NETWORK_ERROR', error: `抖音请求失败：${raw.networkError}` };
      }
      return inspectDouyinResponse(raw.status, raw.text);
    }

    if (action === 'getCaptures') {
      const ep = payload.endpoint || 'search';
      return { ok: true, data: runtimeState.captures[ep] || [] };
    }

    if (action === 'getPageVideoSrc') {
      const urls = [];
      try {
        document.querySelectorAll('video, video source').forEach((el) => {
          const s = el.currentSrc || el.src || el.getAttribute('src') || '';
          if (typeof s === 'string' && /^https?:\/\//i.test(s) && !urls.includes(s)) {
            urls.push(s);
          }
        });
      } catch {}
      return {
        ok: true,
        data: {
          href: location.href,
          title: document.title || '',
          urls,
        },
      };
    }

    return { ok: false, code: 'UNKNOWN_ACTION', error: `未知操作：${action}` };
  }

  // 同时暴露供 scripting.executeScript 兜底调用
  window.__SC_DY_API__ = { handleAction };

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.__channel !== CHANNEL || msg.__dir !== 'TO_MAIN' || msg.platform !== 'douyin') return;
    try {
      const res = await handleAction(msg.action, msg.payload);
      window.postMessage({
        __channel: CHANNEL,
        __dir: 'TO_EXT',
        reqId: msg.reqId,
        ...res,
      }, '*');
    } catch (err) {
      window.postMessage({
        __channel: CHANNEL,
        __dir: 'TO_EXT',
        reqId: msg.reqId,
        ok: false,
        code: 'MAIN_ERROR',
        error: err && err.message ? err.message : String(err),
      }, '*');
    }
  });
})();
