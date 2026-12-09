/**
 * 作品下载：B 站视频 + 抖音视频 / 图集（走 /note/{id} RSC 流解析无水印源地址）。
 */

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
  const stream = rscStream(html);
  const re = /"aweme"\s*:\s*\{/g;
  let m;
  while ((m = re.exec(stream)) !== null) {
    const chunk = extractBalanced(stream, m.index + m[0].length - 1);
    if (!chunk) continue;
    try {
      const aweme = JSON.parse(chunk);
      const detail = aweme.detail || {};
      if (String(detail.awemeId || detail.aweme_id) === ident) return detail;
    } catch {}
  }
  return null;
}

function srcList(node) {
  const out = [];
  if (typeof node === 'string' && node.startsWith('http')) out.push(node);
  else if (Array.isArray(node)) {
    for (const item of node) out.push(...srcList(item));
  } else if (node && typeof node === 'object') {
    for (const k of ['src', 'urlList', 'url_list', 'url', 'playAddr', 'play_addr']) {
      if (k in node) out.push(...srcList(node[k]));
    }
  }
  return out;
}

export async function downloadDouyinWork(kind, text, onLog = () => {}) {
  const id = await resolveDouyinId(text);
  // 无论图集还是视频，完整 RSC 数据都在 /note/{id}
  const pageUrl = `https://www.douyin.com/note/${id}`;
  onLog(`正在读取抖音作品页 /note/${id}…`);
  const r = await fetch(pageUrl, { credentials: 'include' });
  if (!r.ok) {
    throw new Error(`抖音返回 HTTP ${r.status}，请先在当前浏览器打开一次 douyin.com 刷新会话后重试`);
  }
  const html = await r.text();
  if (html.includes('_$jsvmprt') && html.length < 40000) {
    throw new Error('命中抖音风控壳，请先在当前浏览器新标签页打开一次 douyin.com 后重试');
  }
  const detail = findDouyinDetail(html, id);
  if (!detail) {
    throw new Error('未能解析到作品数据，请确认作品公开且当前浏览器已访问过 douyin.com');
  }

  const images = detail.images || [];
  const files = [];
  if (kind === 'note') {
    if (!images.length) throw new Error('该作品没有图集，请切换为「抖音视频」');
    onLog(`解析到 ${images.length} 张无水印原图，开始下载…`);
    for (let i = 0; i < images.length; i++) {
      const urls = srcList(
        images[i].downloadUrlList || images[i].download_url_list || images[i].urlList || images[i].url_list,
      );
      if (!urls.length) continue;
      const fname = `抖音图集/${id}/${id}_${String(i + 1).padStart(2, '0')}.jpg`;
      await downloadUrl(urls[0], fname);
      files.push(fname);
    }
  } else {
    if (images.length) throw new Error('该作品是图集，请切换为「抖音图集」');
    const video = detail.video || {};
    const urls = [
      ...srcList(video.playAddr || video.play_addr),
      ...((video.bitRateList || []).flatMap((g) => srcList(g.playAddr || g.play_addr))),
      ...srcList(video.downloadAddr || video.download_addr),
      ...(typeof video.playApi === 'string' && video.playApi.startsWith('http') ? [video.playApi] : []),
    ];
    if (!urls.length) throw new Error('未找到可下载的视频播放地址');
    const fname = `抖音视频/${id}_${safeName(detail.desc || 'video', 28)}.mp4`;
    onLog('已获取无水印视频地址，开始下载…');
    await downloadUrl(urls[0], fname);
    files.push(fname);
  }
  return { id, title: detail.desc || id, files };
}
