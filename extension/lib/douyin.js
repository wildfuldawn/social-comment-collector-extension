/**
 * 抖音公开评论采集（参考 lib/comments.js 结构）：
 * - 模式 A：单视频（链接 / 分享短链 / aweme_id / 当前页）采集一级评论
 * - 模式 B：关键词搜索批量采集（按关键词找出前 N 个视频，逐个采集 M 条评论，支持评论数门槛与排序）
 * - 签名完全走页面 MAIN world（content/douyin_main.js），不复制 Cookie，不自研签名算法
 */
import { parseDouyinId } from './media.js';
import {
  PlatformError,
  StopRequestedError,
  callPlatformTab,
  createRateLimiter,
  ensurePlatformTab,
  fmtTimestamp,
  parseCount,
  sleepWithStop,
} from './page_bridge.js';

const MAX_PAGES = 40;
const MIN_REQ_INTERVAL_MS = 650;

async function hasDouyinLoginCookie() {
  try {
    const cookies = await chrome.cookies.getAll({ domain: 'douyin.com' });
    return cookies.some((c) => (c.name === 'sessionid' || c.name === 'sessionid_ss') && c.value);
  } catch {
    return false;
  }
}

export async function resolveDouyinAwemeId(text) {
  let id = parseDouyinId(text);
  if (id) return id;
  const u = String(text || '').match(/https?:\/\/(?:v\.douyin\.com|www\.iesdouyin\.com|www\.douyin\.com)\/[^\s]+/);
  if (u) {
    try {
      const r = await fetch(u[0], { credentials: 'include' });
      id = parseDouyinId(r.url);
      if (id) return id;
    } catch {}
  }
  throw new Error('未识别到抖音作品 ID 或链接，请粘贴抖音视频链接、分享文本或作品 ID');
}

async function douyinRequest(tabId, path, params, { shouldStop, waitTurn }) {
  await waitTurn(shouldStop);
  const resp = await callPlatformTab(tabId, 'douyin', 'request', {
    method: 'GET',
    path,
    params,
  }, { shouldStop });

  if (!resp.ok) {
    if (resp.code === 'CAPTCHA') {
      try {
        await chrome.tabs.update(tabId, { active: true });
      } catch {}
    }
    throw new PlatformError(resp.error || '抖音接口请求失败', resp.code || '', resp.status || 0);
  }
  const j = resp.data || {};
  if (j.status_code !== undefined && Number(j.status_code) !== 0) {
    const code = Number(j.status_code);
    const msg = String(j.status_msg || j.message || '未知错误');
    if (code === 8 || code === 2154 || /登录|login/i.test(msg)) {
      throw new PlatformError(`抖音提示需要登录（${msg}），请先在当前浏览器登录 douyin.com 后重试`, 'LOGIN_REQUIRED');
    }
    if (code === 10000 || /验证|滑块|captcha|verify/i.test(msg)) {
      throw new PlatformError(`命中抖音验证码（${msg}），请在 douyin.com 完成验证后重试`, 'CAPTCHA');
    }
    throw new PlatformError(`抖音接口返回错误 (${code})：${msg}`, `API_${code}`);
  }
  return j;
}

async function fetchVideoMeta(tabId, awemeId, { shouldStop, waitTurn }) {
  // 0) 优先复用页面已被动截获的作品详情（免多发请求）
  try {
    const capResp = await callPlatformTab(tabId, 'douyin', 'getCaptures', { endpoint: 'detail' }, { shouldStop, timeoutMs: 3000 });
    const caps = (capResp && capResp.ok && Array.isArray(capResp.data)) ? capResp.data : [];
    for (let i = caps.length - 1; i >= 0; i--) {
      const d = caps[i] && caps[i].data && caps[i].data.aweme_detail;
      if (d && String(d.aweme_id || d.awemeId) === awemeId) {
        const isNote = Boolean((d.images && d.images.length) || d.aweme_type === 68);
        return {
          id: String(d.aweme_id || awemeId),
          title: String(d.desc || '').replace(/\r?\n/g, ' ').trim() || awemeId,
          author: String((d.author && d.author.nickname) || ''),
          published_at: fmtTimestamp(d.create_time),
          total_comments: parseCount(d.statistics && d.statistics.comment_count),
          url: isNote
            ? `https://www.douyin.com/note/${d.aweme_id || awemeId}`
            : `https://www.douyin.com/video/${d.aweme_id || awemeId}`,
        };
      }
    }
  } catch (err) {
    if (err instanceof StopRequestedError) throw err;
  }

  try {
    const j = await douyinRequest(tabId, '/aweme/v1/web/aweme/detail/', {
      aweme_id: awemeId,
    }, { shouldStop, waitTurn });
    const d = j.aweme_detail;
    if (d && (d.aweme_id || d.desc)) {
      const isNote = Boolean((d.images && d.images.length) || d.aweme_type === 68);
      return {
        id: String(d.aweme_id || awemeId),
        title: String(d.desc || '').replace(/\r?\n/g, ' ').trim() || awemeId,
        author: String((d.author && d.author.nickname) || ''),
        published_at: fmtTimestamp(d.create_time),
        total_comments: parseCount(d.statistics && d.statistics.comment_count),
        url: isNote
          ? `https://www.douyin.com/note/${d.aweme_id || awemeId}`
          : `https://www.douyin.com/video/${d.aweme_id || awemeId}`,
      };
    }
  } catch (err) {
    if (err instanceof StopRequestedError) throw err;
    if (err instanceof PlatformError && (err.code === 'LOGIN_REQUIRED' || err.code === 'CAPTCHA')) {
      throw err;
    }
  }
  return {
    id: awemeId,
    title: awemeId,
    author: '',
    published_at: '',
    total_comments: 0,
    url: `https://www.douyin.com/video/${awemeId}`,
  };
}

function sortCommentRows(rows, sortMode) {
  if (sortMode === 'digg') {
    return [...rows].sort((a, b) => Number(b.点赞数 || 0) - Number(a.点赞数 || 0));
  }
  if (sortMode === 'time') {
    return [...rows].sort((a, b) => String(b.评论时间 || '').localeCompare(String(a.评论时间 || '')));
  }
  return rows;
}

export async function collectDouyinVideoComments(idOrUrl, {
  limit = 50,
  sortMode = 'default',
  keywordTag = '',
  presetMeta = null,
  tabId = null,
  onLog = () => {},
  shouldStop = () => false,
  waitTurn = null,
} = {}) {
  const awemeId = presetMeta ? String(presetMeta.id) : await resolveDouyinAwemeId(idOrUrl);
  const limiter = waitTurn || createRateLimiter(MIN_REQ_INTERVAL_MS);

  let activeTabId = tabId;
  if (!activeTabId) {
    const tab = await ensurePlatformTab('douyin', { onLog, shouldStop });
    activeTabId = tab.id;
  }

  const meta = presetMeta || await fetchVideoMeta(activeTabId, awemeId, { shouldStop, waitTurn: limiter });
  onLog(`正在采集「${meta.title.slice(0, 28)}」(${meta.id}，公开评论约 ${meta.total_comments || '?'} 条)…`);

  const rows = [];
  const seen = new Set();
  let cursor = 0;
  let stopped = false;

  for (let page = 1; page <= MAX_PAGES && rows.length < limit; page++) {
    if (shouldStop()) {
      stopped = true;
      break;
    }

    let j;
    try {
      j = await douyinRequest(activeTabId, '/aweme/v1/web/comment/list/', {
        aweme_id: awemeId,
        cursor,
        count: 20,
        item_type: 0,
      }, { shouldStop, waitTurn: limiter });
    } catch (err) {
      if (err instanceof StopRequestedError) {
        stopped = true;
        break;
      }
      throw err;
    }

    let list = Array.isArray(j.comments) ? j.comments : [];
    // 若第 1 页接口意外返回空，尝试复用页面已被动截获的同视频评论响应
    if (page === 1 && !list.length) {
      try {
        const capResp = await callPlatformTab(activeTabId, 'douyin', 'getCaptures', { endpoint: 'comment' }, { shouldStop, timeoutMs: 3000 });
        const caps = (capResp && capResp.ok && Array.isArray(capResp.data)) ? capResp.data : [];
        const hit = [...caps].reverse().find(
          (c) => c && c.meta && c.meta.aweme_id === awemeId && c.data && Array.isArray(c.data.comments) && c.data.comments.length,
        );
        if (hit) {
          j = hit.data;
          list = j.comments;
          onLog(`  已复用当前视频页截获的评论数据（+${list.length} 条候选）`);
        }
      } catch (capErr) {
        if (capErr instanceof StopRequestedError) {
          stopped = true;
          break;
        }
      }
    }
    if (!list.length) {
      if (page === 1 && !rows.length) {
        const loggedIn = await hasDouyinLoginCookie();
        if (!loggedIn) {
          throw new PlatformError('评论接口返回空列表且未检测到抖音登录态，请先登录 douyin.com 后重试', 'LOGIN_REQUIRED');
        }
      }
      onLog(`  ${meta.id} 第 ${page} 页无更多评论，已翻页到底（共 ${rows.length} 条）`);
      break;
    }

    let added = 0;
    for (const item of list) {
      if (rows.length >= limit) break;
      const cid = String(item.cid || '');
      if (cid && seen.has(cid)) continue;
      if (cid) seen.add(cid);
      const text = String(item.text || '').replace(/\r?\n/g, ' ').trim();
      if (!text) continue;

      rows.push({
        关键词: keywordTag,
        平台: '抖音',
        标题: meta.title,
        作品ID: meta.id,
        作者: meta.author,
        发布时间: meta.published_at,
        评论者: String((item.user && item.user.nickname) || ''),
        评论内容: text,
        点赞数: parseCount(item.digg_count),
        回复数: parseCount(item.reply_comment_total),
        评论时间: fmtTimestamp(item.create_time),
        IP属地: String(item.ip_label || '').replace(/^IP属地：/, ''),
        链接: meta.url,
      });
      added++;
    }

    onLog(`  ${meta.id} 第 ${page} 页：+${added} 条，累计 ${rows.length}/${limit}`);

    const hasMore = Boolean(j.has_more);
    const nextCursor = Number(j.cursor ?? (cursor + list.length));
    if (!hasMore || !Number.isFinite(nextCursor) || nextCursor === cursor) {
      if (rows.length < limit) {
        onLog(`  ${meta.id} 已翻页到底，共采 ${rows.length} 条`);
      }
      break;
    }
    cursor = nextCursor;
  }

  return {
    meta,
    comments: sortCommentRows(rows, sortMode),
    stopped,
  };
}

function extractSearchVideos(dataList) {
  const out = [];
  const seen = new Set();
  for (const entry of dataList || []) {
    if (!entry) continue;
    const infos = [];
    if (entry.aweme_info) infos.push(entry.aweme_info);
    if (entry.aweme_mix_info && Array.isArray(entry.aweme_mix_info.aweme_list)) {
      infos.push(...entry.aweme_mix_info.aweme_list);
    }
    if (Array.isArray(entry.sub_card_list)) {
      for (const sub of entry.sub_card_list) {
        if (sub && sub.aweme_info) infos.push(sub.aweme_info);
      }
    }
    for (const info of infos) {
      const id = String(info.aweme_id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const isNote = Boolean((info.images && info.images.length) || info.aweme_type === 68);
      out.push({
        id,
        title: String(info.desc || '').replace(/\r?\n/g, ' ').trim() || id,
        author: String((info.author && info.author.nickname) || ''),
        create_time: Number(info.create_time || 0),
        published_at: fmtTimestamp(info.create_time),
        total_comments: parseCount(info.statistics && info.statistics.comment_count),
        digg_count: parseCount(info.statistics && info.statistics.digg_count),
        collect_count: parseCount(info.statistics && info.statistics.collect_count),
        url: isNote
          ? `https://www.douyin.com/note/${id}`
          : `https://www.douyin.com/video/${id}`,
      });
    }
  }
  return out;
}

const DY_SORT_LABELS = {
  0: '综合排序',
  1: '最多点赞',
  2: '最新发布',
  comment: '最多评论',
  collect: '最多收藏',
};
const DY_TIME_LABELS = {
  0: '不限',
  1: '一天内',
  7: '一周内',
  180: '半年内',
};

async function captureSearchFromRealPage(tabId, keyword, apiSort, pubKey, { onLog, shouldStop }) {
  const qs = new URLSearchParams({ type: 'video' });
  if (apiSort && apiSort !== '0') qs.set('sort_type', apiSort);
  if (pubKey && pubKey !== '0') qs.set('publish_time', pubKey);
  const searchUrl = `https://www.douyin.com/search/${encodeURIComponent(keyword)}?${qs.toString()}`;
  onLog('直连搜索接口返回空，正在通过抖音真实搜索页截获搜索结果…');
  const startTs = Date.now();
  await chrome.tabs.update(tabId, { url: searchUrl });

  // 等待真实搜索页加载并触发页面自身签名请求（最长 9 秒，随时可中止）
  for (let i = 0; i < 18; i++) {
    await sleepWithStop(500, shouldStop);
    if (shouldStop()) throw new StopRequestedError();
    try {
      const capResp = await callPlatformTab(tabId, 'douyin', 'getCaptures', { endpoint: 'search' }, {
        shouldStop,
        timeoutMs: 3000,
      });
      const caps = (capResp && capResp.ok && Array.isArray(capResp.data)) ? capResp.data : [];
      const fresh = [...caps].reverse().find(
        (c) => c && c.ts >= startTs - 2000 && c.data && Array.isArray(c.data.data) && c.data.data.length,
      );
      if (fresh) {
        return fresh.data;
      }
    } catch (err) {
      if (err instanceof StopRequestedError) throw err;
    }
  }
  return null;
}

export async function searchDouyinVideosByKeyword(keyword, {
  maxCandidates = 20,
  sortType = '0',     // '0'=综合, '1'=最多点赞, '2'=最新发布, 'comment'=最多评论, 'collect'=最多收藏
  publishTime = '0',  // '0'=不限, '1'=一天内, '7'=一周内, '180'=半年内
  tabId = null,
  onLog = () => {},
  shouldStop = () => false,
  waitTurn = null,
} = {}) {
  const limiter = waitTurn || createRateLimiter(MIN_REQ_INTERVAL_MS);
  let activeTabId = tabId;
  if (!activeTabId) {
    const tab = await ensurePlatformTab('douyin', { onLog, shouldStop });
    activeTabId = tab.id;
  }

  const sortKey = String(sortType || '0');
  const apiSort = (sortKey === '1' || sortKey === '2') ? sortKey : '0';
  const pubDays = Number(publishTime) || 0;
  const pubKey = String(pubDays);
  const hasFilter = apiSort !== '0' || pubDays > 0;
  const cutoffSec = pubDays > 0 ? Math.floor(Date.now() / 1000) - pubDays * 86400 : 0;

  // 若用户选择“最多评论/最多收藏”客户端重排，多取一些候选以提高排序质量
  const targetPool = (sortKey === 'comment' || sortKey === 'collect')
    ? Math.max(maxCandidates, 40)
    : maxCandidates;

  const candidates = [];
  const seen = new Set();
  let offset = 0;
  let filteredOutByTime = 0;
  let searchRoute = { path: '/aweme/v1/web/general/search/', channel: 'aweme_video_web', source: 'tab_search' };

  const buildSearchParams = (route, curOffset) => {
    const params = {
      keyword,
      search_channel: route.channel,
      count: 20,
      offset: curOffset,
      sort_type: apiSort,
      publish_time: pubKey,
    };
    if (route.source) params.search_source = route.source;
    if (hasFilter) {
      params.query_correct_type = '1';
      params.is_filter_search = '1';
      params.filter_selected = JSON.stringify({
        sort_type: apiSort,
        publish_time: pubKey,
      });
    }
    return params;
  };

  // 第 1 页依次探测 3 个抖音搜索端点（兼容筛选模式与不同账号灰度）
  const fallbackRoutes = [
    { path: '/aweme/v1/web/search/item/', channel: 'aweme_video_web', source: 'tab_search' },
    { path: '/aweme/v1/web/general/search/single/', channel: 'aweme_general', source: 'normal_search' },
  ];

  for (let page = 1; page <= MAX_PAGES && candidates.length < targetPool; page++) {
    if (shouldStop()) break;
    let params = buildSearchParams(searchRoute, offset);

    let j = null;
    let items = [];
    try {
      j = await douyinRequest(activeTabId, searchRoute.path, params, { shouldStop, waitTurn: limiter });
      items = extractSearchVideos(j.data);
    } catch (err) {
      if (err instanceof StopRequestedError) break;
      if (err instanceof PlatformError && (err.code === 'LOGIN_REQUIRED' || err.code === 'CAPTCHA')) {
        throw err;
      }
      if (page > 1) throw err;
    }

    // 第 1 页返回空时，自动依次回退到 /search/item/ 和 /general/search/single/
    if (page === 1 && !items.length && !shouldStop()) {
      for (const alt of fallbackRoutes) {
        if (shouldStop()) break;
        try {
          const altParams = buildSearchParams(alt, offset);
          const jAlt = await douyinRequest(activeTabId, alt.path, altParams, { shouldStop, waitTurn: limiter });
          const altItems = extractSearchVideos(jAlt.data);
          if (altItems.length) {
            searchRoute = alt;
            j = jAlt;
            items = altItems;
            break;
          }
        } catch (altErr) {
          if (altErr instanceof StopRequestedError) break;
          if (altErr instanceof PlatformError && (altErr.code === 'LOGIN_REQUIRED' || altErr.code === 'CAPTCHA')) {
            throw altErr;
          }
        }
      }
    }

    // 若 3 个直连搜索接口都返回空，最后通过抖音真实搜索页触发页面自身搜索并截获响应
    if (page === 1 && !items.length && !shouldStop()) {
      const captured = await captureSearchFromRealPage(activeTabId, keyword, apiSort, pubKey, { onLog, shouldStop });
      if (captured) {
        j = captured;
        items = extractSearchVideos(captured.data);
      }
    }

    if (!items.length) break;
    for (const it of items) {
      if (seen.has(it.id)) continue;
      if (cutoffSec > 0 && it.create_time > 0 && it.create_time < cutoffSec) {
        filteredOutByTime++;
        continue;
      }
      seen.add(it.id);
      candidates.push(it);
      if (candidates.length >= targetPool) break;
    }

    const hasMore = Boolean(j && j.has_more);
    const nextOffset = Number((j && j.cursor) ?? (offset + 20));
    if (!hasMore || !Number.isFinite(nextOffset) || nextOffset <= offset) break;
    offset = nextOffset;
  }

  if (sortKey === 'comment') {
    candidates.sort((a, b) => (b.total_comments || 0) - (a.total_comments || 0));
  } else if (sortKey === 'collect') {
    candidates.sort((a, b) => (b.collect_count || 0) - (a.collect_count || 0));
  }

  if (!candidates.length && !shouldStop()) {
    if (filteredOutByTime > 0) {
      throw new Error(`搜到 ${filteredOutByTime} 条候选视频，但发布时间均早于所选范围，请放宽「发布时间」后重试`);
    }
    const loggedIn = await hasDouyinLoginCookie();
    if (!loggedIn) {
      throw new PlatformError('未检测到抖音登录态，搜索结果为空；请先在当前浏览器登录 douyin.com 后重试', 'LOGIN_REQUIRED');
    }
  }

  return { tabId: activeTabId, candidates: candidates.slice(0, maxCandidates) };
}

export async function collectDouyinKeywordComments(keyword, {
  videoCount = 3,
  commentsPerVideo = 20,
  minTotalComments = 0,
  sortType = '0',
  publishTime = '0',
  onLog = () => {},
  shouldStop = () => false,
} = {}) {
  const limiter = createRateLimiter(MIN_REQ_INTERVAL_MS);
  const tab = await ensurePlatformTab('douyin', { onLog, shouldStop });

  const sortLabel = DY_SORT_LABELS[String(sortType || '0')] || '综合排序';
  const timeLabel = DY_TIME_LABELS[Number(publishTime) || 0] || '不限';
  onLog(`正在抖音搜索关键词「${keyword}」（排序：${sortLabel}，发布时间：${timeLabel}）…`);
  const { candidates } = await searchDouyinVideosByKeyword(keyword, {
    maxCandidates: Math.max(20, videoCount * 4),
    sortType,
    publishTime,
    tabId: tab.id,
    onLog,
    shouldStop,
    waitTurn: limiter,
  });

  if (shouldStop()) return { videoDone: 0, comments: [], stopped: true };
  if (!candidates.length) {
    throw new Error(`未在抖音搜索到符合条件的「${keyword}」相关视频（请确认已登录 douyin.com 或放宽发布时间）`);
  }
  onLog(`搜到 ${candidates.length} 个候选视频，开始按条件筛选并采集前 ${videoCount} 个…`);

  const allComments = [];
  let doneVideos = 0;

  for (const cand of candidates) {
    if (doneVideos >= videoCount || shouldStop()) break;
    if (minTotalComments > 0 && cand.total_comments < minTotalComments) {
      onLog(`跳过 ${cand.id}：评论数 ${cand.total_comments} < 门槛 ${minTotalComments}`);
      continue;
    }
    try {
      const res = await collectDouyinVideoComments(cand.id, {
        limit: commentsPerVideo,
        sortMode: 'default',
        keywordTag: keyword,
        presetMeta: cand,
        tabId: tab.id,
        onLog,
        shouldStop,
        waitTurn: limiter,
      });
      if (res.comments.length) {
        allComments.push(...res.comments);
        doneVideos++;
        onLog(`  完成 ${cand.id}（+${res.comments.length} 条），总累计 ${allComments.length} 条`);
      } else if (!res.stopped) {
        onLog(`跳过 ${cand.id}：未获取到公开一级评论`);
      }
      if (res.stopped || shouldStop()) break;
      await sleepWithStop(200, shouldStop);
    } catch (err) {
      if (err instanceof StopRequestedError) break;
      onLog(`跳过 ${cand.id}：${err.message}`);
      if (err instanceof PlatformError && (err.code === 'LOGIN_REQUIRED' || err.code === 'CAPTCHA')) {
        if (!allComments.length) throw err;
        onLog(`因触发登录/验证限制提前结束批量任务，已保留已采 ${allComments.length} 条评论`);
        break;
      }
    }
  }

  return { videoDone: doneVideos, comments: allComments, stopped: shouldStop() };
}
