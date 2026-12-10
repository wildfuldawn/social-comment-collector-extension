/**
 * 小红书公开评论采集（参考 lib/comments.js 结构）：
 * - 模式 A：单笔记（链接 / 笔记ID / 当前页）采集一级评论
 * - 模式 B：关键词搜索批量采集（按关键词找出前 N 篇笔记，逐篇采集 M 条评论，支持评论数门槛与排序）
 * - 签名完全走页面 MAIN world（content/xhs_main.js 调用 window._webmsxyw），不复制 Cookie，不自研签名算法
 */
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

async function hasXhsLoginCookie() {
  try {
    const cookies = await chrome.cookies.getAll({ domain: 'xiaohongshu.com' });
    return cookies.some((c) => c.name === 'web_session' && c.value);
  } catch {
    return false;
  }
}

function genSearchId() {
  try {
    const ts = BigInt(Date.now()) << 64n;
    const rnd = BigInt(Math.floor(Math.random() * 2147483646));
    return (ts + rnd).toString(36);
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }
}

export function parseXhsNoteInput(text) {
  const s = String(text || '').trim();
  let noteId = '';
  let xsecToken = '';
  let xsecSource = '';

  const urlMatch = s.match(/https?:\/\/[^\s"'<>]+/);
  if (urlMatch) {
    try {
      const u = new URL(urlMatch[0]);
      xsecToken = u.searchParams.get('xsec_token') || '';
      xsecSource = u.searchParams.get('xsec_source') || '';
      const pathMatch =
        u.pathname.match(/\/(?:explore|discovery\/item)\/([0-9a-fA-F]{24})/) ||
        u.pathname.match(/\/user\/profile\/[^/]+\/([0-9a-fA-F]{24})/);
      if (pathMatch) noteId = pathMatch[1];
      if (!noteId) noteId = u.searchParams.get('note_id') || '';
    } catch {}
  }

  if (!noteId) {
    const m =
      s.match(/\/(?:explore|discovery\/item)\/([0-9a-fA-F]{24})/) ||
      s.match(/[?&]note_id=([0-9a-fA-F]{24})/) ||
      s.match(/(?<![0-9a-fA-F])([0-9a-fA-F]{24})(?![0-9a-fA-F])/);
    if (m) noteId = m[1];
  }
  if (!xsecToken) {
    const tm = s.match(/[?&]xsec_token=([^&#\s]+)/);
    if (tm) {
      try {
        xsecToken = decodeURIComponent(tm[1]);
      } catch {
        xsecToken = tm[1];
      }
    }
  }
  if (!xsecSource) {
    const sm = s.match(/[?&]xsec_source=([^&#\s]+)/);
    if (sm) xsecSource = sm[1];
  }

  return { noteId, xsecToken, xsecSource };
}

async function xhsRequest(tabId, method, path, body, { shouldStop, waitTurn, onLog = () => {} }) {
  await waitTurn(shouldStop);
  const resp = await callPlatformTab(tabId, 'xhs', 'request', {
    method,
    path,
    body,
  }, { shouldStop });

  if (!resp.ok) {
    // 命中 461/471 安全验证且拿到官方验证页地址时，主动打开验证页让用户手动滑块
    if (resp.code === 'CAPTCHA') {
      const verifyUrl = resp.data && resp.data.verifyUrl;
      if (verifyUrl) {
        try {
          await chrome.tabs.create({ url: verifyUrl, active: true });
          onLog('已自动打开小红书安全验证页，请手动完成滑块验证后重新点击「开始采集」');
        } catch {}
      } else {
        try {
          await chrome.tabs.update(tabId, { active: true });
        } catch {}
      }
    }

    // 区分“真未登录”与“刚重载插件未刷新页面缺少 x-s-common 导致的 -100”
    if (resp.code === 'LOGIN_REQUIRED') {
      const loggedIn = await hasXhsLoginCookie();
      const hasXsCommon = Boolean(resp.data && resp.data.hasXsCommon);
      if (loggedIn && !hasXsCommon) {
        throw new PlatformError(
          '小红书返回「登录已过期(-100)」，但检测到浏览器已有登录态；原因是刚安装/重载插件后未刷新小红书页面，缺少 x-s-common 签名头。请先按 F5 刷新一次 xiaohongshu.com 页面后再点「开始采集」',
          'LOGIN_REQUIRED',
          resp.status || 0,
        );
      }
      if (loggedIn) {
        throw new PlatformError(
          '小红书返回「登录已过期(-100)」，可能是当前网页登录态已失效或触发风控。请在小红书页面按 F5 刷新，或在顶部搜索框手动搜索一次（若弹出登录/滑块请先完成）后再重试',
          'LOGIN_REQUIRED',
          resp.status || 0,
        );
      }
    }

    throw new PlatformError(resp.error || '小红书接口请求失败', resp.code || '', resp.status || 0);
  }
  return resp.data || {};
}

async function fetchNoteMeta(tabId, noteId, { xsecToken = '', xsecSource = '', shouldStop, waitTurn }) {
  // 1) 优先检查当前标签页 __INITIAL_STATE__（免额外请求）
  try {
    const pageMetaResp = await callPlatformTab(tabId, 'xhs', 'getPageNoteMeta', { noteId }, {
      shouldStop,
      timeoutMs: 3000,
    });
    if (pageMetaResp && pageMetaResp.ok && pageMetaResp.data) {
      const p = pageMetaResp.data;
      return {
        id: noteId,
        title: p.title || noteId,
        author: p.author || '',
        published_at: fmtTimestamp(p.time),
        total_comments: parseCount(p.comment_count),
        xsec_token: xsecToken,
        url: `https://www.xiaohongshu.com/explore/${noteId}`,
      };
    }
  } catch (err) {
    if (err instanceof StopRequestedError) throw err;
  }

  // 2) 调用 /api/sns/web/v1/feed 获取笔记详情
  try {
    const feedBody = {
      source_note_id: noteId,
      image_formats: ['jpg', 'webp', 'avif'],
      extra: { need_body_topic: '1' },
    };
    if (xsecToken) {
      feedBody.xsec_source = xsecSource || 'pc_feed';
      feedBody.xsec_token = xsecToken;
    }
    let j;
    try {
      j = await xhsRequest(tabId, 'POST', '/api/sns/web/v1/feed', feedBody, { shouldStop, waitTurn });
    } catch (postErr) {
      if (postErr instanceof StopRequestedError) throw postErr;
      if (postErr instanceof PlatformError && postErr.status === 405) {
        const qs = new URLSearchParams({ source_note_id: noteId });
        if (xsecToken) qs.set('xsec_token', xsecToken);
        j = await xhsRequest(tabId, 'GET', `/api/sns/web/v1/feed?${qs.toString()}`, undefined, {
          shouldStop,
          waitTurn,
        });
      } else {
        throw postErr;
      }
    }

    const item = j.data && Array.isArray(j.data.items) && j.data.items[0];
    const card = item && (item.note_card || item);
    if (card) {
      return {
        id: String(card.note_id || noteId),
        title: String(card.title || card.desc || '').replace(/\r?\n/g, ' ').trim() || noteId,
        author: String((card.user && (card.user.nickname || card.user.nick_name)) || ''),
        published_at: fmtTimestamp(card.time || card.last_update_time),
        total_comments: parseCount(card.interact_info && card.interact_info.comment_count),
        xsec_token: xsecToken,
        url: `https://www.xiaohongshu.com/explore/${noteId}`,
      };
    }
  } catch (err) {
    if (err instanceof StopRequestedError) throw err;
    if (err instanceof PlatformError && (err.code === 'LOGIN_REQUIRED' || err.code === 'CAPTCHA')) {
      throw err;
    }
  }

  return {
    id: noteId,
    title: noteId,
    author: '',
    published_at: '',
    total_comments: 0,
    xsec_token: xsecToken,
    url: `https://www.xiaohongshu.com/explore/${noteId}`,
  };
}

function sortCommentRows(rows, sortMode) {
  if (sortMode === 'like') {
    return [...rows].sort((a, b) => Number(b.点赞数 || 0) - Number(a.点赞数 || 0));
  }
  if (sortMode === 'time') {
    return [...rows].sort((a, b) => String(b.评论时间 || '').localeCompare(String(a.评论时间 || '')));
  }
  return rows;
}

export async function collectXhsNoteComments(idOrUrl, {
  limit = 50,
  sortMode = 'default',
  keywordTag = '',
  presetMeta = null,
  tabId = null,
  onLog = () => {},
  shouldStop = () => false,
  waitTurn = null,
} = {}) {
  const parsed = presetMeta
    ? { noteId: String(presetMeta.id), xsecToken: presetMeta.xsec_token || '', xsecSource: 'pc_search' }
    : parseXhsNoteInput(idOrUrl);

  if (!parsed.noteId) {
    throw new Error('未识别到小红书笔记 ID，请粘贴小红书笔记链接（/explore/...）或 24 位笔记 ID');
  }

  const limiter = waitTurn || createRateLimiter(MIN_REQ_INTERVAL_MS);

  let activeTabId = tabId;
  if (!activeTabId) {
    const tab = await ensurePlatformTab('xhs', { onLog, shouldStop });
    activeTabId = tab.id;
  }

  let meta = presetMeta;
  if (!meta) {
    meta = await fetchNoteMeta(activeTabId, parsed.noteId, {
      xsecToken: parsed.xsecToken,
      xsecSource: parsed.xsecSource,
      shouldStop,
      waitTurn: limiter,
    });
  } else if (!meta.published_at || !meta.title || meta.title === meta.id) {
    // 搜索卡片有时缺少发布时间或完整标题，尝试补一次详情（失败则保留卡片信息）
    const detail = await fetchNoteMeta(activeTabId, parsed.noteId, {
      xsecToken: parsed.xsecToken,
      xsecSource: parsed.xsecSource,
      shouldStop,
      waitTurn: limiter,
    });
    meta = {
      ...meta,
      title: detail.title && detail.title !== detail.id ? detail.title : meta.title,
      author: detail.author || meta.author,
      published_at: detail.published_at || meta.published_at,
      total_comments: detail.total_comments || meta.total_comments,
    };
  }

  onLog(`正在采集「${meta.title.slice(0, 28)}」(${meta.id}，公开评论约 ${meta.total_comments || '?'} 条)…`);

  const rows = [];
  const seen = new Set();
  let cursor = '';
  let stopped = false;

  for (let page = 1; page <= MAX_PAGES && rows.length < limit; page++) {
    if (shouldStop()) {
      stopped = true;
      break;
    }

    const qs = new URLSearchParams({
      note_id: meta.id,
      cursor,
      top_comment_id: '',
      image_formats: 'jpg,webp,avif',
    });
    if (parsed.xsecToken) {
      qs.set('xsec_token', parsed.xsecToken);
    }

    let j;
    try {
      j = await xhsRequest(
        activeTabId,
        'GET',
        `/api/sns/web/v2/comment/page?${qs.toString()}`,
        undefined,
        { shouldStop, waitTurn: limiter, onLog },
      );
    } catch (err) {
      if (err instanceof StopRequestedError) {
        stopped = true;
        break;
      }
      throw err;
    }

    const data = j.data || {};
    const list = Array.isArray(data.comments) ? data.comments : [];
    if (!list.length) {
      if (page === 1 && !rows.length) {
        const loggedIn = await hasXhsLoginCookie();
        if (!loggedIn) {
          throw new PlatformError('评论接口返回空列表且未检测到小红书登录态，请先登录 xiaohongshu.com 后重试', 'LOGIN_REQUIRED');
        }
      }
      onLog(`  ${meta.id} 第 ${page} 页无更多评论，已翻页到底（共 ${rows.length} 条）`);
      break;
    }

    let added = 0;
    for (const item of list) {
      if (rows.length >= limit) break;
      const cid = String(item.id || '');
      if (cid && seen.has(cid)) continue;
      if (cid) seen.add(cid);
      const content = String(item.content || '').replace(/\r?\n/g, ' ').trim();
      if (!content) continue;

      const nickname = String(
        (item.user_info && (item.user_info.nickname || item.user_info.nick_name)) ||
        item.nickname ||
        '',
      );

      rows.push({
        关键词: keywordTag,
        平台: '小红书',
        标题: meta.title,
        作品ID: meta.id,
        作者: meta.author,
        发布时间: meta.published_at,
        评论者: nickname,
        评论内容: content,
        点赞数: parseCount(item.like_count),
        回复数: parseCount(item.sub_comment_count),
        评论时间: fmtTimestamp(item.create_time),
        IP属地: String(item.ip_location || '').replace(/^IP属地：/, ''),
        链接: meta.url,
      });
      added++;
    }

    onLog(`  ${meta.id} 第 ${page} 页：+${added} 条，累计 ${rows.length}/${limit}`);

    const hasMore = Boolean(data.has_more);
    const nextCursor = String(data.cursor || '');
    if (!hasMore || !nextCursor || nextCursor === cursor) {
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

export async function searchXhsNotesByKeyword(keyword, {
  maxCandidates = 20,
  sortMode = 'general',
  tabId = null,
  onLog = () => {},
  shouldStop = () => false,
  waitTurn = null,
} = {}) {
  const limiter = waitTurn || createRateLimiter(MIN_REQ_INTERVAL_MS);
  let activeTabId = tabId;
  if (!activeTabId) {
    const tab = await ensurePlatformTab('xhs', { onLog, shouldStop });
    activeTabId = tab.id;
  }

  const candidates = [];
  const seen = new Set();
  const searchId = genSearchId();

  for (let page = 1; page <= MAX_PAGES && candidates.length < maxCandidates; page++) {
    if (shouldStop()) break;
    const body = {
      keyword,
      page,
      page_size: 20,
      search_id: searchId,
      sort: sortMode || 'general',
      note_type: 0,
      ext_flags: [],
      geo: '',
      image_formats: ['jpg', 'webp', 'avif'],
    };

    let j;
    try {
      j = await xhsRequest(activeTabId, 'POST', '/api/sns/web/v1/search/notes', body, {
        shouldStop,
        waitTurn: limiter,
        onLog,
      });
    } catch (err) {
      if (err instanceof StopRequestedError) break;
      // 若直接请求返回 -100/风控，检查页面被动截获缓存中是否已有该关键词近 5 分钟的真实搜索响应
      if (page === 1 && err instanceof PlatformError && (err.code === 'LOGIN_REQUIRED' || err.code === 'CAPTCHA')) {
        try {
          const capResp = await callPlatformTab(activeTabId, 'xhs', 'getCaptures', { endpoint: 'search' }, { shouldStop, timeoutMs: 3000 });
          const caps = (capResp && capResp.ok && Array.isArray(capResp.data)) ? capResp.data : [];
          const fresh = [...caps].reverse().find(
            (c) => c && Date.now() - c.ts < 5 * 60 * 1000 &&
              c.data && c.data.data && Array.isArray(c.data.data.items) && c.data.data.items.length &&
              (!c.reqMeta || !c.reqMeta.keyword || c.reqMeta.keyword === keyword),
          );
          if (fresh) {
            onLog(`检测到页面刚截获的「${keyword}」搜索结果，自动复用该结果继续采集…`);
            j = fresh.data;
          } else {
            throw err;
          }
        } catch (capErr) {
          if (capErr === err) throw err;
          throw err;
        }
      } else {
        throw err;
      }
    }

    const data = j.data || {};
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) break;

    for (const item of items) {
      if (!item || !item.id) continue;
      if (item.model_type && item.model_type !== 'note') continue;
      const id = String(item.id);
      if (seen.has(id)) continue;
      seen.add(id);

      const card = item.note_card || {};
      const interact = card.interact_info || {};
      const hasCommentCount = interact.comment_count !== undefined && interact.comment_count !== null;
      candidates.push({
        id,
        title: String(card.display_title || card.title || '').replace(/\r?\n/g, ' ').trim() || id,
        author: String((card.user && (card.user.nickname || card.user.nick_name)) || ''),
        published_at: fmtTimestamp(card.time || 0),
        total_comments: hasCommentCount ? parseCount(interact.comment_count) : null,
        xsec_token: String(item.xsec_token || ''),
        url: `https://www.xiaohongshu.com/explore/${id}`,
      });
      if (candidates.length >= maxCandidates) break;
    }

    if (!data.has_more) break;
  }

  if (!candidates.length && !shouldStop()) {
    const loggedIn = await hasXhsLoginCookie();
    if (!loggedIn) {
      throw new PlatformError('未检测到小红书登录态，搜索结果为空；请先在当前浏览器登录 xiaohongshu.com 后重试', 'LOGIN_REQUIRED');
    }
  }

  return { tabId: activeTabId, candidates };
}

export async function collectXhsKeywordComments(keyword, {
  noteCount = 5,
  commentsPerNote = 20,
  minTotalComments = 0,
  sortMode = 'general',
  onLog = () => {},
  shouldStop = () => false,
} = {}) {
  const limiter = createRateLimiter(MIN_REQ_INTERVAL_MS);
  const tab = await ensurePlatformTab('xhs', { onLog, shouldStop });

  onLog(`正在小红书搜索关键词「${keyword}」…`);
  const { candidates } = await searchXhsNotesByKeyword(keyword, {
    maxCandidates: Math.max(20, noteCount * 4),
    sortMode,
    tabId: tab.id,
    onLog,
    shouldStop,
    waitTurn: limiter,
  });

  if (shouldStop()) return { noteDone: 0, comments: [], stopped: true };
  if (!candidates.length) {
    throw new Error(`未在小红书搜索到关键词「${keyword}」相关笔记（请确认已登录 xiaohongshu.com 或更换关键词）`);
  }
  onLog(`搜到 ${candidates.length} 篇候选笔记，开始按条件筛选并采集前 ${noteCount} 篇…`);

  const allComments = [];
  let doneNotes = 0;

  for (const cand of candidates) {
    if (doneNotes >= noteCount || shouldStop()) break;

    let meta = cand;
    // 若设置了评论数门槛且搜索卡片未返回评论数，先拉一次详情校验门槛
    if (minTotalComments > 0) {
      if (meta.total_comments === null) {
        try {
          const detail = await fetchNoteMeta(tab.id, cand.id, {
            xsecToken: cand.xsec_token,
            xsecSource: 'pc_search',
            shouldStop,
            waitTurn: limiter,
          });
          meta = {
            ...cand,
            title: detail.title && detail.title !== detail.id ? detail.title : cand.title,
            author: detail.author || cand.author,
            published_at: detail.published_at || cand.published_at,
            total_comments: detail.total_comments,
          };
        } catch (err) {
          if (err instanceof StopRequestedError) break;
          onLog(`跳过 ${cand.id}：${err.message}`);
          if (err instanceof PlatformError && (err.code === 'LOGIN_REQUIRED' || err.code === 'CAPTCHA')) {
            if (!allComments.length) throw err;
            break;
          }
          continue;
        }
      }
      if (Number(meta.total_comments || 0) < minTotalComments) {
        onLog(`跳过 ${cand.id}：评论数 ${meta.total_comments || 0} < 门槛 ${minTotalComments}`);
        continue;
      }
    }

    try {
      const res = await collectXhsNoteComments(cand.id, {
        limit: commentsPerNote,
        sortMode: 'default',
        keywordTag: keyword,
        presetMeta: meta,
        tabId: tab.id,
        onLog,
        shouldStop,
        waitTurn: limiter,
      });
      if (res.comments.length) {
        allComments.push(...res.comments);
        doneNotes++;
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

  return { noteDone: doneNotes, comments: allComments, stopped: shouldStop() };
}
