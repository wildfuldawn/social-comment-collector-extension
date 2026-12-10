/**
 * 小红书页面 MAIN world 注入脚本（run_at: document_start）。
 * 1) 在页面脚本执行前 hook window.fetch / XMLHttpRequest，捕获页面自身的 x-s-common 等辅助头与响应（并持久化到 sessionStorage）；
 * 2) 接收侧边栏经由 bridge.js 发来的请求指令，直接调用页面自身的签名函数 window._webmsxyw(path, body)
 *    计算 x-s / x-t，补充 x-s-common / x-b3-traceid / x-xray-traceid 后在页面上下文发 fetch；
 * 3) 命中 461/471 安全验证时解析 verifytype/verifyuuid 并构造官方验证码页地址，方便侧边栏弹出给用户手动完成滑块验证。
 */
(() => {
  if (window.__SC_XHS_MAIN_READY__) return;
  window.__SC_XHS_MAIN_READY__ = true;

  const CHANNEL = 'SC_EXT_BRIDGE_V1';
  const EDITH_ORIGIN = 'https://edith.xiaohongshu.com';
  const XSC_STORAGE_KEY = '__sc_xhs_xsc';
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origXhrSend = XMLHttpRequest.prototype.send;

  let savedXsCommon = '';
  try {
    savedXsCommon = sessionStorage.getItem(XSC_STORAGE_KEY) || '';
  } catch {}

  const runtimeState = {
    xsCommon: savedXsCommon,
    captures: {
      search: [],
      feed: [],
      comment: [],
    },
  };

  function randHex(len) {
    let out = '';
    const chars = '0123456789abcdef';
    for (let i = 0; i < len; i++) {
      out += chars[Math.floor(Math.random() * 16)];
    }
    return out;
  }

  function classifyEndpoint(urlStr) {
    if (typeof urlStr !== 'string') return '';
    if (urlStr.includes('/api/sns/web/v1/search/notes')) return 'search';
    if (urlStr.includes('/api/sns/web/v1/feed')) return 'feed';
    if (urlStr.includes('/api/sns/web/v2/comment/page')) return 'comment';
    return '';
  }

  function recordCapture(kind, url, json, reqMeta = null) {
    const arr = runtimeState.captures[kind];
    if (!arr) return;
    arr.push({ ts: Date.now(), url, reqMeta, data: json });
    if (arr.length > 20) arr.shift();
    try {
      window.postMessage({
        __channel: CHANNEL,
        __dir: 'TO_EXT',
        kind: 'PASSIVE_CAPTURE',
        platform: 'xhs',
        endpoint: kind,
        url,
        data: json,
      }, '*');
    } catch {}
  }

  function captureHeader(name, value) {
    if (!name || !value) return;
    if (String(name).toLowerCase() === 'x-s-common') {
      runtimeState.xsCommon = String(value);
      try {
        sessionStorage.setItem(XSC_STORAGE_KEY, runtimeState.xsCommon);
      } catch {}
    }
  }

  function parseBodyMeta(body) {
    if (!body || typeof body !== 'string') return null;
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object') {
        return { keyword: parsed.keyword || '', page: parsed.page || 1 };
      }
    } catch {}
    return null;
  }

  // document_start 底层 hook：捕获 x-s-common 及页面响应
  if (origFetch) {
    window.fetch = function scXhsWrappedFetch(input, init) {
      const urlStr = typeof input === 'string' ? input : (input && input.url) || '';
      if (init && init.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => captureHeader(k, v));
        } else if (Array.isArray(init.headers)) {
          init.headers.forEach(([k, v]) => captureHeader(k, v));
        } else if (typeof init.headers === 'object') {
          Object.entries(init.headers).forEach(([k, v]) => captureHeader(k, v));
        }
      }
      const ep = classifyEndpoint(urlStr);
      const reqMeta = ep === 'search' && init ? parseBodyMeta(init.body) : null;
      const p = origFetch(input, init);
      if (ep) {
        p.then((resp) => {
          try {
            const clone = resp.clone();
            clone.json().then((j) => recordCapture(ep, urlStr, j, reqMeta)).catch(() => {});
          } catch {}
        }).catch(() => {});
      }
      return p;
    };
  }

  XMLHttpRequest.prototype.open = function scXhsOpen(method, url, ...rest) {
    this.__scUrl = String(url || '');
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.setRequestHeader = function scXhsSetHeader(name, value) {
    captureHeader(name, value);
    return origXhrSetHeader.call(this, name, value);
  };

  XMLHttpRequest.prototype.send = function scXhsSend(body) {
    const ep = classifyEndpoint(this.__scUrl || '');
    const reqMeta = ep === 'search' ? parseBodyMeta(body) : null;
    if (ep && !this.__scListenerBound) {
      this.__scListenerBound = true;
      this.addEventListener('load', () => {
        try {
          if (typeof this.responseText === 'string' && this.responseText.trim().startsWith('{')) {
            recordCapture(ep, this.__scUrl, JSON.parse(this.responseText), reqMeta);
          }
        } catch {}
      });
    }
    return origXhrSend.call(this, body);
  };

  function signWithPage(path, body) {
    if (typeof window._webmsxyw !== 'function') {
      return {
        ok: false,
        code: 'SIGNER_NOT_READY',
        error: '小红书签名函数 window._webmsxyw 尚未加载完成，请在浏览器打开 xiaohongshu.com 并等待页面完全加载后重试',
      };
    }
    try {
      const sig = window._webmsxyw(path, body);
      const xs = sig && (sig['X-s'] || sig['x-s'] || sig.xs);
      const xt = sig && (sig['X-t'] || sig['x-t'] || sig.xt);
      if (!xs || !xt) {
        return {
          ok: false,
          code: 'SIGN_FAILED',
          error: '调用小红书页面签名函数未返回有效 x-s / x-t，请刷新 xiaohongshu.com 页面后重试',
        };
      }
      return { ok: true, xs: String(xs), xt: String(xt) };
    } catch (err) {
      return {
        ok: false,
        code: 'SIGN_FAILED',
        error: `调用 window._webmsxyw 签名失败：${err.message || err}`,
      };
    }
  }

  function buildVerifyUrl(status, verifyType, verifyUuid) {
    if (!verifyUuid && !verifyType) return '';
    const qs = new URLSearchParams({
      redirectPath: location.href,
      verifyUuid: verifyUuid || '',
      verifyType: verifyType || '102',
      verifyBiz: String(status || 461),
    });
    return `https://www.xiaohongshu.com/website-login/captcha?${qs.toString()}`;
  }

  function inspectXhsResponse(status, headers, text) {
    const verifyType = headers ? (headers.get('verifytype') || '') : '';
    const verifyUuid = headers ? (headers.get('verifyuuid') || '') : '';
    if (status === 461 || status === 471 || verifyType || verifyUuid) {
      const verifyUrl = buildVerifyUrl(status, verifyType, verifyUuid);
      return {
        ok: false,
        status,
        code: 'CAPTCHA',
        data: { verifyUrl, verifyType, verifyUuid, hasXsCommon: Boolean(runtimeState.xsCommon) },
        error: `命中小红书安全验证（HTTP ${status}），请在新打开的验证页手动完成滑块验证后重试`,
      };
    }
    if (status === 401) {
      return {
        ok: false,
        status,
        code: 'LOGIN_REQUIRED',
        data: { hasXsCommon: Boolean(runtimeState.xsCommon) },
        error: '小红书未登录或登录态已失效（HTTP 401），请先在当前浏览器登录 xiaohongshu.com 后重试',
      };
    }
    if (status === 406) {
      return {
        ok: false,
        status,
        code: 'CAPTCHA',
        data: { hasXsCommon: Boolean(runtimeState.xsCommon) },
        error: '小红书接口拒绝访问（HTTP 406，签名校验未通过或触发风控），请按 F5 刷新 xiaohongshu.com 后重试',
      };
    }

    const trimmed = String(text || '').trim();
    if (!trimmed) {
      return {
        ok: false,
        status,
        code: 'EMPTY_RESPONSE',
        data: { hasXsCommon: Boolean(runtimeState.xsCommon) },
        error: `小红书接口返回空响应（HTTP ${status}），请确认已登录 xiaohongshu.com 并刷新页面`,
      };
    }
    if (trimmed.startsWith('<')) {
      return {
        ok: false,
        status,
        code: 'CAPTCHA',
        data: { hasXsCommon: Boolean(runtimeState.xsCommon) },
        error: '小红书返回了验证页面，请在浏览器打开 xiaohongshu.com 完成人机验证后重试',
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
        error: `小红书返回非 JSON 内容（HTTP ${status}）`,
      };
    }

    const code = Number(json.code);
    const msg = String(json.msg || json.message || '');
    if (code === -100 || code === -101 || /未登录|登录已过期|无登录|请登录/i.test(msg)) {
      return {
        ok: false,
        status,
        code: 'LOGIN_REQUIRED',
        data: { apiCode: code, apiMsg: msg, hasXsCommon: Boolean(runtimeState.xsCommon) },
        error: `小红书提示未登录（${msg || `code=${code}`}），请先在当前浏览器登录 xiaohongshu.com 后重试`,
      };
    }
    if (
      code === 300011 ||
      code === 300012 ||
      code === 300013 ||
      code === 300015 ||
      /验证|滑块|频繁|异常|安全限制|captcha/i.test(msg)
    ) {
      const jVerifyUuid = (json.data && (json.data.verifyUuid || json.data.verify_uuid)) || verifyUuid;
      const jVerifyType = (json.data && (json.data.verifyType || json.data.verify_type)) || verifyType;
      const verifyUrl = buildVerifyUrl(status, jVerifyType, jVerifyUuid);
      return {
        ok: false,
        status,
        code: 'CAPTCHA',
        data: { verifyUrl, apiCode: code, apiMsg: msg, hasXsCommon: Boolean(runtimeState.xsCommon) },
        error: `命中小红书风控/安全验证（${msg || `code=${code}`}），请在浏览器打开 xiaohongshu.com 完成滑块验证后重试`,
      };
    }
    if (json.success === false || (Number.isFinite(code) && code !== 0)) {
      return {
        ok: false,
        status,
        code: `API_${code}`,
        error: `小红书接口返回错误 (${code})：${msg || '未知错误'}`,
      };
    }

    return { ok: true, status, data: json };
  }

  function readNoteFromInitialState(noteId) {
    try {
      const st = window.__INITIAL_STATE__;
      const map = st && st.note && st.note.noteDetailMap;
      if (!map) return null;
      const entry = map[noteId] || (typeof map.value === 'object' && map.value[noteId]);
      const note = entry && (entry.note || entry);
      if (!note || (!note.title && !note.desc && !note.user)) return null;
      return {
        note_id: String(note.noteId || note.id || noteId),
        title: String(note.title || note.desc || '').replace(/\r?\n/g, ' ').trim(),
        author: String((note.user && (note.user.nickname || note.user.nickName)) || ''),
        time: note.time || note.lastUpdateTime || 0,
        comment_count: (note.interactInfo && note.interactInfo.commentCount) || 0,
      };
    } catch {
      return null;
    }
  }

  async function handleAction(action, payload = {}) {
    if (action === 'ping') {
      const isVerifyPage = /website-login\/captcha|captcha|verify/i.test(location.href);
      return {
        ok: true,
        data: {
          ready: true,
          href: location.href,
          isVerifyPage,
          hasSigner: typeof window._webmsxyw === 'function',
          hasXsCommon: Boolean(runtimeState.xsCommon),
        },
      };
    }

    if (action === 'getPageNoteMeta') {
      return { ok: true, data: readNoteFromInitialState(payload.noteId) };
    }

    if (action === 'request') {
      const method = (payload.method || 'GET').toUpperCase();
      const path = String(payload.path || '');
      const body = method === 'POST' ? (payload.body ?? {}) : undefined;

      const sig = signWithPage(path, body);
      if (!sig.ok) return sig;

      const headers = {
        accept: 'application/json, text/plain, */*',
        'x-s': sig.xs,
        'x-t': sig.xt,
        'x-b3-traceid': randHex(16),
        'x-xray-traceid': randHex(32),
      };
      if (runtimeState.xsCommon) {
        headers['x-s-common'] = runtimeState.xsCommon;
      }
      if (method === 'POST') {
        headers['content-type'] = 'application/json;charset=UTF-8';
      }

      const fetchFn = origFetch || window.fetch.bind(window);
      try {
        const resp = await fetchFn(`${EDITH_ORIGIN}${path}`, {
          method,
          credentials: 'include',
          headers,
          body: method === 'POST' ? JSON.stringify(body) : undefined,
        });
        const text = await resp.text();
        return inspectXhsResponse(resp.status, resp.headers, text);
      } catch (err) {
        return {
          ok: false,
          code: 'NETWORK_ERROR',
          error: `小红书请求失败：${err.message || err}`,
        };
      }
    }

    if (action === 'getCaptures') {
      const ep = payload.endpoint || 'search';
      return { ok: true, data: runtimeState.captures[ep] || [] };
    }

    return { ok: false, code: 'UNKNOWN_ACTION', error: `未知操作：${action}` };
  }

  // 同时暴露供 scripting.executeScript 兜底调用
  window.__SC_XHS_API__ = { handleAction };

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.__channel !== CHANNEL || msg.__dir !== 'TO_MAIN' || msg.platform !== 'xhs') return;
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
