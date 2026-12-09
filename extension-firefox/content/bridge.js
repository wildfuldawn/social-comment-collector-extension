/**
 * ISOLATED world 消息桥接脚本（注入到 douyin.com 与 xiaohongshu.com）。
 * 负责在侧边栏（chrome.tabs.sendMessage）与页面 MAIN world（window.postMessage）之间安全中继请求与响应。
 */
(() => {
  if (window.__SC_EXT_BRIDGE_READY__) return;
  window.__SC_EXT_BRIDGE_READY__ = true;

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const CHANNEL = 'SC_EXT_BRIDGE_V1';
  const pending = new Map();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.__channel !== CHANNEL || msg.__dir !== 'TO_EXT') return;

    // 被动截获响应通知（供调试或侧边栏监听，不阻断主请求）
    if (msg.kind === 'PASSIVE_CAPTURE') {
      try {
        api.runtime.sendMessage({
          type: 'SC_PASSIVE_CAPTURE',
          platform: msg.platform,
          endpoint: msg.endpoint,
          url: msg.url,
          data: msg.data,
        }, () => { void api.runtime.lastError; });
      } catch {}
      return;
    }

    const reqId = msg.reqId;
    if (!reqId || !pending.has(reqId)) return;
    const entry = pending.get(reqId);
    pending.delete(reqId);
    clearTimeout(entry.timer);
    entry.sendResponse({
      ok: Boolean(msg.ok),
      data: msg.data,
      error: msg.error || '',
      code: msg.code || '',
      status: msg.status || 0,
    });
  });

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'SC_BRIDGE_CALL') return false;

    const reqId = msg.reqId || `sc_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const timeoutMs = Number(msg.timeoutMs) || 20000;

    const timer = setTimeout(() => {
      if (pending.has(reqId)) {
        pending.delete(reqId);
        sendResponse({
          ok: false,
          code: 'BRIDGE_TIMEOUT',
          error: '页面 MAIN world 响应超时，请刷新目标站点标签页后重试',
          status: 0,
        });
      }
    }, timeoutMs);

    pending.set(reqId, { sendResponse, timer });

    window.postMessage({
      __channel: CHANNEL,
      __dir: 'TO_MAIN',
      reqId,
      platform: msg.platform,
      action: msg.action,
      payload: msg.payload || {},
    }, '*');

    return true;
  });
})();
