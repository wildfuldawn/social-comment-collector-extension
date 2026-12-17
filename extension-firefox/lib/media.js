/**
 * 作品下载：B 站视频 + 抖音视频 / 图集（支持 /note/{id} RSC/RENDER_DATA 解析 + 抖音页面签名接口 /aweme/v1/web/aweme/detail/ 自动回退）。
 */
import { callPlatformTab, ensurePlatformTab } from './page_bridge.js';

function safeName(s, max = 42) {
  return String(s || 'media')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .trim()
    .slice(0, max) || 'media';
}

function downloadUrl(url, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, saveAs: false, conflictAction: 'uniquify' },
      (id) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(id);
      },
    );
  });
}

// ---------------- B 站视频 ----------------
export function parseBiliBvid(text) {
  const m = String(text || '').match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : '';
}

async function resolveBiliBvid(text) {
  let bvid = parseBiliBvid(text);
  if (bvid) return bvid;
  const u = String(text || '').match(/https?:\/\/(?:b23\.tv|bili2233\.cn)\/[^\s]+/);
  if (u) {
    const r = await fetch(u[0], { credentials: 'include' });
    bvid = parseBiliBvid(r.url);
    if (bvid) return bvid;
  }
  throw new Error('未识别到 B 站 BV 号或短链，请粘贴 B 站视频链接或 BV 号');
}

export async function downloadBiliVideo(text, part = 1, onLog = () => {}) {
  const bvid = await resolveBiliBvid(text);
  onLog(`解析到 B 站视频：${bvid}`);
  const infoRes = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { credentials: 'include' });
  const infoJson = await infoRes.json();
  if (infoJson.code !== 0 || !infoJson.data) {
    throw new Error(infoJson.message || '获取 B 站视频信息失败');
  }
  const info = infoJson.data;
  const pages = info.pages || [{ cid: info.cid, part: info.title }];
  const idx = Math.max(1, Number(part) || 1);
  if (idx > pages.length) throw new Error(`该视频共有 ${pages.length} 个分 P`);
  const cid = pages[idx - 1].cid;

  onLog(`正在获取播放地址（${info.title.slice(0, 32)}）…`);
  const playRes = await fetch(
    `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
    { credentials: 'include' },
  );
  const playJson = await playRes.json();
  const durl = playJson.data && playJson.data.durl;
  if (!Array.isArray(durl) || durl.length === 0) {
    throw new Error('未获取到可下载的公开 MP4 播放流，请确认已在当前浏览器登录 B 站');
  }

  const stem = safeName(`${bvid}_P${idx}_${info.title}`);
  const files = [];
  for (let i = 0; i < durl.length; i++) {
    const suffix = durl.length > 1 ? `_片段${String(i + 1).padStart(2, '0')}` : '';
    const fname = `B站视频/${stem}${suffix}.mp4`;
    await downloadUrl(durl[i].url, fname);
    files.push(fname);
  }
  return { id: bvid, title: info.title, files };
}

// ---------------- 抖音视频 / 图集 ----------------
export function parseDouyinId(text) {
  const s = String(text || '');
  const qm = s.match(/[?&](?:modal_id|aweme_id|item_id|modalId)=(\d{10,25})/);
  if (qm) return qm[1];
  const pm = s.match(/\/(?:video|note|slides)\/(\d{10,25})(?:[/?#]|$)/);
  if (pm) return pm[1];
  const bare = s.match(/(?<!\d)(\d{15,25})(?!\d)/);
  return bare ? bare[1] : '';
}

async function resolveDouyinId(text) {
  let id = parseDouyinId(text);
  if (id) return id;
  const u = String(text || '').match(/https?:\/\/(?:v\.douyin\.com|www\.iesdouyin\.com|www\.douyin\.com)\/[^\s]+/);
  if (u) {
    const r = await fetch(u[0], { credentials: 'include' });
    id = parseDouyinId(r.url);
    if (id) return id;
  }
  throw new Error('未识别到抖音作品编号或分享短链');
}

function rscStream(html) {
  const parts = [];
  const re = /self\.__pace_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      parts.push(JSON.parse(`"${m[1]}"`));
    } catch {}
  }
  return parts.join('');
}

function extractBalanced(str, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return str.slice(start, i + 1);
      }
    }
  }
  return '';
}

function findDouyinDetail(html, ident) {
  // 1) RSC __pace_f 流
  const stream = rscStream(html);
  const re = /"aweme"\s*:\s*\{/g;
  let m;
  while ((m = re.exec(stream)) !== null) {
    const chunk = extractBalanced(stream, m.index + m[0].length - 1);
    if (!chunk) continue;
    try {
      const aweme = JSON.parse(chunk);
      const detail = aweme.detail || aweme;
      if (detail && String(detail.awemeId || detail.aweme_id) === ident) return detail;
    } catch {}
  }
  // 2) RENDER_DATA 兜底
  const rd = html.match(/<script[^>]+id="RENDER_DATA"[^>]*>([\s\S]*?)<\/script>/i);
  if (rd && rd[1]) {
    try {
      const decoded = decodeURIComponent(rd[1]);
      const obj = JSON.parse(decoded);
      const stack = [obj];
      while (stack.length) {
        const cur = stack.pop();
        if (!cur || typeof cur !== 'object') continue;
        if (String(cur.awemeId || cur.aweme_id) === ident && (cur.video || cur.images)) {
          return cur;
        }
        for (const v of Object.values(cur)) {
          if (v && typeof v === 'object') stack.push(v);
        }
      }
    } catch {}
  }
  return null;
}

function normalizeUrl(u) {
  if (typeof u !== 'string') return '';
  const s = u.trim();
  if (s.startsWith('//')) return 'https:' + s;
  return s.startsWith('http://') || s.startsWith('https://') ? s : '';
}

function srcList(node) {
  const out = [];
  if (typeof node === 'string') {
    const u = normalizeUrl(node);
    if (u) out.push(u);
  } else if (Array.isArray(node)) {
    for (const item of node) out.push(...srcList(item));
  } else if (node && typeof node === 'object') {
    for (const k of ['src', 'urlList', 'url_list', 'url', 'playAddr', 'play_addr']) {
      if (k in node) out.push(...srcList(node[k]));
    }
  }
  return out;
}

function rankImageUrl(u) {
  const lower = u.toLowerCase();
  const isWater = lower.includes('tplv-dy-water') ? 1 : 0;
  const pathPart = lower.split('?')[0];
  const extScore = /\.(jpe?g)$/.test(pathPart) ? 0 : /\.webp$/.test(pathPart) ? 1 : 2;
  return isWater * 10 + extScore;
}

function rankVideoUrl(u) {
  const lower = u.toLowerCase();
  const isWm = lower.includes('playwm') ? 10 : 0;
  const isDirectVod = /douyinvod\.com|zjcdn\.com|bytevcloudcdn|volccdn/.test(lower) ? 0 : 2;
  return isWm + isDirectVod;
}

async function fetchDouyinDetailViaTab(id, onLog) {
  onLog(`页面直连未解析到作品数据，切换通过抖音标签页签名接口获取 ${id}…`);
  const tab = await ensurePlatformTab('douyin', { onLog });

  // 先看页面是否已经被动截获过该作品详情
  try {
    const capResp = await callPlatformTab(tab.id, 'douyin', 'getCaptures', { endpoint: 'detail' }, { timeoutMs: 3000 });
    const caps = (capResp && capResp.ok && Array.isArray(capResp.data)) ? capResp.data : [];
    for (let i = caps.length - 1; i >= 0; i--) {
      const d = caps[i] && caps[i].data && caps[i].data.aweme_detail;
      if (d && String(d.aweme_id || d.awemeId) === id) {
        return { detail: d, tabId: tab.id };
      }
    }
  } catch {}

  const resp = await callPlatformTab(tab.id, 'douyin', 'request', {
    method: 'GET',
    path: '/aweme/v1/web/aweme/detail/',
    params: { aweme_id: id },
  }, { timeoutMs: 18000 });

  if (resp && resp.ok && resp.data && resp.data.aweme_detail) {
    return { detail: resp.data.aweme_detail, tabId: tab.id };
  }
  const errMsg = (resp && resp.error) || '签名接口未返回作品详情';
  return { detail: null, tabId: tab.id, error: errMsg };
}

export async function downloadDouyinWork(kind, text, onLog = () => {}) {
  const id = await resolveDouyinId(text);
  let detail = null;
  let tabId = null;
  let apiError = '';

  // 1) 优先尝试 /note/{id} 页面直连解析（最快，无需切换标签页）
  const pageUrl = `https://www.douyin.com/note/${id}`;
  onLog(`正在读取抖音作品页 /note/${id}…`);
  try {
    const r = await fetch(pageUrl, { credentials: 'include' });
    if (r.ok) {
      const html = await r.text();
      if (!(html.includes('_$jsvmprt') && html.length < 40000)) {
        detail = findDouyinDetail(html, id);
      }
    }
  } catch {}

  // 2) 若 /note/{id} 未解析到（例如合集视频/页面改版/风控壳），自动回退到页面 MAIN world 签名接口
  if (!detail) {
    const viaTab = await fetchDouyinDetailViaTab(id, onLog);
    detail = viaTab.detail;
    tabId = viaTab.tabId;
    apiError = viaTab.error || '';
  }

  // 3) 若仍未取到且当前打开的视频页正在播放该作品，尝试直接读取页面 <video> 播放流兜底
  if (!detail && kind === 'video' && tabId) {
    try {
      const pv = await callPlatformTab(tabId, 'douyin', 'getPageVideoSrc', {}, { timeoutMs: 3000 });
      if (pv && pv.ok && pv.data && pv.data.href && pv.data.href.includes(id) && pv.data.urls && pv.data.urls.length) {
        const fname = `抖音视频/${id}_${safeName(pv.data.title.replace(/\s*-\s*抖音.*$/, '') || 'video', 28)}.mp4`;
        onLog('已从当前播放页提取视频流地址，开始下载…');
        await downloadUrl(pv.data.urls[0], fname);
        return { id, title: pv.data.title || id, files: [fname] };
      }
    } catch {}
  }

  if (!detail) {
    throw new Error(
      apiError
        ? `未能解析到作品数据（${apiError}），请确认作品公开且当前浏览器已登录 douyin.com`
        : '未能解析到作品数据，请确认作品公开且当前浏览器已访问并登录 douyin.com',
    );
  }

  const images = Array.isArray(detail.images) ? detail.images : [];
  const files = [];
  if (kind === 'note') {
    if (!images.length) throw new Error('该作品没有图集，请切换为「抖音视频」');
    onLog(`解析到 ${images.length} 张无水印原图，开始下载…`);
    for (let i = 0; i < images.length; i++) {
      const urls = [
        ...srcList(images[i].urlList || images[i].url_list),
        ...srcList(images[i].downloadUrlList || images[i].download_url_list),
      ].sort((a, b) => rankImageUrl(a) - rankImageUrl(b));
      if (!urls.length) continue;
      const fname = `抖音图集/${id}/${id}_${String(i + 1).padStart(2, '0')}.jpg`;
      await downloadUrl(urls[0], fname);
      files.push(fname);
    }
  } else {
    if (images.length) throw new Error('该作品是图集，请切换为「抖音图集」');
    const video = detail.video || {};
    const bitRates = Array.isArray(video.bitRateList)
      ? video.bitRateList
      : (Array.isArray(video.bit_rate) ? video.bit_rate : []);
    const urls = [
      ...srcList(video.playAddr || video.play_addr),
      ...bitRates.flatMap((g) => srcList(g && (g.playAddr || g.play_addr))),
      ...srcList(video.downloadAddr || video.download_addr),
      ...(normalizeUrl(video.playApi || video.play_api) ? [normalizeUrl(video.playApi || video.play_api)] : []),
    ].sort((a, b) => rankVideoUrl(a) - rankVideoUrl(b));
    if (!urls.length) throw new Error('未找到可下载的视频播放地址');
    const fname = `抖音视频/${id}_${safeName(detail.desc || 'video', 28)}.mp4`;
    onLog('已获取无水印视频地址，开始下载…');
    await downloadUrl(urls[0], fname);
    files.push(fname);
  }
  return { id, title: detail.desc || id, files };
}
