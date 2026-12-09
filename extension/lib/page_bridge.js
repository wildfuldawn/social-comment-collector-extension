/**
 * 侧边栏 ↔ 目标站点标签页（MAIN world）通信与限速公共模块。
 * - 自动查找或后台打开目标站点标签页；
 * - 若标签页早于插件加载而未注入 content_scripts，通过 chrome.scripting.executeScript 自动补注入；
 * - 所有等待均支持 shouldStop() 秒级中断（< 150ms 响应停止按钮）；
 * - 统一保证两次请求间隔 ≥ 600ms。
 */

const PLATFORM_CFG = {
  douyin: {
    label: '抖音',
    homeUrl: 'https://www.douyin.com/',
    urlPatterns: ['https://www.douyin.com/*', 'https://*.douyin.com/*'],
    mainScript: 'content/douyin_main.js',
    globalApiKey: '__SC_DY_API__',
  },
  xhs: {
    label: '小红书',
    homeUrl: 'https://www.xiaohongshu.com/explore',
    urlPatterns: ['https://www.xiaohongshu.com/*', 'https://*.xiaohongshu.com/*'],
    mainScript: 'content/xhs_main.js',
    globalApiKey: '__SC_XHS_API__',
  },
};

export class StopRequestedError extends Error {
  constructor() {
    super('已停止采集');
    this.name = 'StopRequestedError';
    this.code = 'STOPPED';
  }
}

export class PlatformError extends Error {
  constructor(message, code = '', status = 0) {
    super(message);
    this.name = 'PlatformError';
    this.code = code;
    this.status = status;
  }
}

export function sleepWithStop(ms, shouldStop = () => false) {
  return new Promise((resolve) => {
    if (ms <= 0 || shouldStop()) {
      resolve();
      return;
    }
    const end = Date.now() + ms;
    const tick = () => {
      if (shouldStop() || Date.now() >= end) {
        resolve();
        return;
      }
      setTimeout(tick, Math.min(60, end - Date.now()));
    };
    setTimeout(tick, Math.min(60, ms));
  });
}

function raceWithStop(promise, shouldStop = () => false) {
  if (shouldStop()) return Promise.reject(new StopRequestedError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setInterval(() => {
      if (!settled && shouldStop()) {
        settled = true;
        clearInterval(timer);
        reject(new StopRequestedError());
      }
    }, 80);

    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        reject(err);
      },
    );
  });
}

export function fmtTimestamp(ts) {
  if (!ts) return '';
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  // 兼容 10 位秒级与 13 位毫秒级时间戳
  const ms = n > 1e12 ? n : n * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseCount(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const s = String(val ?? '').trim();
  if (!s) return 0;
  const m = s.match(/^([\d.]+)\s*([万wW千kK])?$/);
  if (m) {
    const base = parseFloat(m[1]);
    if (!Number.isFinite(base)) return 0;
    const unit = (m[2] || '').toLowerCase();
    if (unit === '万' || unit === 'w') return Math.round(base * 10000);
    if (unit === '千' || unit === 'k') return Math.round(base * 1000);
    return Math.round(base);
  }
  const n = Number(s.replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function sendTabMessageRaw(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (resp) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(resp);
      }
    });
  });
}

async function injectScriptsToTab(tabId, platform) {
  const cfg = PLATFORM_CFG[platform];
  if (!chrome.scripting || !chrome.scripting.executeScript) return;
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [cfg.mainScript],
    world: 'MAIN',
  });
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/bridge.js'],
    world: 'ISOLATED',
  });
}

async function execMainDirect(tabId, platform, action, payload) {
  const cfg = PLATFORM_CFG[platform];
  if (!chrome.scripting || !chrome.scripting.executeScript) {
    return null;
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [cfg.globalApiKey, action, payload || {}],
    func: async (apiKey, act, pl) => {
      const api = window[apiKey];
      if (!api || typeof api.handleAction !== 'function') {
        return { ok: false, code: 'MAIN_NOT_INJECTED', error: '页面签名脚本尚未注入' };
      }
      return await api.handleAction(act, pl);
    },
  });
  return (results && results[0] && results[0].result) || null;
}

async function waitTabComplete(tabId, shouldStop, maxWaitMs = 15000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (shouldStop()) throw new StopRequestedError();
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.status === 'complete') return tab;
    } catch {
      return null;
    }
    await sleepWithStop(200, shouldStop);
  }
  return null;
}

/**
 * 查找或后台打开指定平台的标签页，并确保 MAIN world 签名脚本与 bridge 就绪。
 */
export async function ensurePlatformTab(platform, {
  onLog = () => {},
  shouldStop = () => false,
} = {}) {
  const cfg = PLATFORM_CFG[platform];
  if (!cfg) throw new Error(`不支持的平台：${platform}`);

  const tabs = await chrome.tabs.query({ url: cfg.urlPatterns });
  let tab =
    tabs.find((t) => t.active && t.url && !/verify|captcha/i.test(t.url)) ||
    tabs.find((t) => t.url && /^https:\/\/www\./.test(t.url) && !/verify|captcha/i.test(t.url)) ||
    tabs[0];

  if (!tab) {
    onLog(`未检测到已打开的${cfg.label}标签页，正在后台打开 ${cfg.homeUrl} 以初始化签名环境…`);
    tab = await chrome.tabs.create({ url: cfg.homeUrl, active: false });
    await waitTabComplete(tab.id, shouldStop, 15000);
    await sleepWithStop(1200, shouldStop);
  } else if (tab.status !== 'complete') {
    await waitTabComplete(tab.id, shouldStop, 10000);
  }

  if (shouldStop()) throw new StopRequestedError();

  // 测试 bridge 连通性，若标签页早于插件安装则自动补注入
  let pingResp = null;
  try {
    pingResp = await raceWithStop(
      sendTabMessageRaw(tab.id, {
        type: 'SC_BRIDGE_CALL',
        platform,
        action: 'ping',
        payload: {},
        timeoutMs: 4000,
      }),
      shouldStop,
    );
  } catch (err) {
    if (err instanceof StopRequestedError) throw err;
    try {
      await injectScriptsToTab(tab.id, platform);
      await sleepWithStop(300, shouldStop);
      pingResp = await raceWithStop(
        sendTabMessageRaw(tab.id, {
          type: 'SC_BRIDGE_CALL',
          platform,
          action: 'ping',
          payload: {},
          timeoutMs: 4000,
        }),
        shouldStop,
      );
    } catch (e2) {
      if (e2 instanceof StopRequestedError) throw e2;
      pingResp = await raceWithStop(execMainDirect(tab.id, platform, 'ping', {}), shouldStop);
    }
  }

  if (!pingResp || !pingResp.ok) {
    throw new PlatformError(
      `无法连接${cfg.label}页面签名脚本，请在浏览器中打开并刷新 ${cfg.homeUrl} 后重试`,
      'BRIDGE_UNAVAILABLE',
    );
  }

  if (pingResp.data && pingResp.data.isVerifyPage) {
    throw new PlatformError(
      `当前${cfg.label}标签页停留在人机验证页，请先切换到该标签页完成验证后重试`,
      'CAPTCHA',
    );
  }

  // 小红书需等待 window._webmsxyw 初始化完成
  if (platform === 'xhs' && pingResp.data && !pingResp.data.hasSigner) {
    onLog('正在等待小红书页面签名函数就绪…');
    for (let i = 0; i < 12; i++) {
      await sleepWithStop(500, shouldStop);
      if (shouldStop()) throw new StopRequestedError();
      const check = await callPlatformTab(tab.id, platform, 'ping', {}, { shouldStop, timeoutMs: 4000 });
      if (check.ok && check.data && check.data.hasSigner) return tab;
    }
    throw new PlatformError(
      '小红书签名函数 window._webmsxyw 尚未就绪，请切换到 xiaohongshu.com 标签页刷新并确认登录状态后重试',
      'SIGNER_NOT_READY',
    );
  }

  return tab;
}

/**
 * 向目标标签页 MAIN world 发起一次调用（支持 shouldStop 秒级中断）。
 */
export async function callPlatformTab(tabId, platform, action, payload = {}, {
  shouldStop = () => false,
  timeoutMs = 18000,
} = {}) {
  if (shouldStop()) throw new StopRequestedError();
  try {
    const resp = await raceWithStop(
      sendTabMessageRaw(tabId, {
        type: 'SC_BRIDGE_CALL',
        platform,
        action,
        payload,
        timeoutMs,
      }),
      shouldStop,
    );
    if (resp) return resp;
  } catch (err) {
    if (err instanceof StopRequestedError) throw err;
    // 尝试补注入后走 executeScript 兜底
    try {
      await injectScriptsToTab(tabId, platform);
      const fallback = await raceWithStop(execMainDirect(tabId, platform, action, payload), shouldStop);
      if (fallback) return fallback;
    } catch (e2) {
      if (e2 instanceof StopRequestedError) throw e2;
    }
    return {
      ok: false,
      code: 'TAB_COMM_ERROR',
      error: `与页面通信失败（${err.message || err}），请确认目标标签页未关闭`,
    };
  }
  return { ok: false, code: 'EMPTY_BRIDGE_RESP', error: '未收到页面返回结果' };
}

/**
 * 创建带最小请求间隔保障的限速器（默认每次请求间隔 ≥ 650ms，严格满足 ≥ 600ms 硬性要求）。
 */
export function createRateLimiter(minIntervalMs = 650) {
  let lastTs = 0;
  return async function waitTurn(shouldStop = () => false) {
    if (shouldStop()) throw new StopRequestedError();
    const now = Date.now();
    const wait = lastTs ? Math.max(0, minIntervalMs - (now - lastTs)) : 0;
    if (wait > 0) {
      await sleepWithStop(wait, shouldStop);
      if (shouldStop()) throw new StopRequestedError();
    }
    lastTs = Date.now();
  };
}
