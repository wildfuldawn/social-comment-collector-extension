/**
 * B 站公开评论采集：
 * - 模式 A：单视频（支持链接/BV号/当前页）采集指定数量一级评论
 * - 模式 B：关键词搜索批量采集（按关键词找出前 N 个视频，逐个采集 M 条评论，可选年份与评论总数门槛）
 * - 自动 WBI 签名（走当前浏览器 B 站登录态）+ 可选 DeepSeek AI 评论整理摘要
 */
import { md5 } from './md5.js';
import { parseBiliBvid } from './media.js';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

let cachedWbi = { key: '', ts: 0 };

async function getMixinKey() {
  if (cachedWbi.key && Date.now() - cachedWbi.ts < 15 * 60 * 1000) {
    return cachedWbi.key;
  }
  const r = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' });
  const j = await r.json();
  const wbi = j.data && j.data.wbi_img;
  if (!wbi || !wbi.img_url || !wbi.sub_url) {
    throw new Error('获取 B 站 WBI 签名密钥失败，请确认网络畅通');
  }
  const stem = (u) => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'));
  const orig = stem(wbi.img_url) + stem(wbi.sub_url);
  const key = MIXIN_KEY_ENC_TAB.map((i) => orig[i] || '').join('').slice(0, 32);
  cachedWbi = { key, ts: Date.now() };
  return key;
}

async function signWbi(params) {
  const mixinKey = await getMixinKey();
  const all = { ...params, wts: Math.floor(Date.now() / 1000) };
  const query = Object.keys(all)
    .sort()
    .map((k) => {
      const v = String(all[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    })
    .join('&');
  const w_rid = md5(query + mixinKey);
  return `${query}&w_rid=${w_rid}`;
}

function fmtTime(sec) {
  if (!sec) return '';
  const d = new Date(Number(sec) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function getVideoMeta(bvid) {
  const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { credentials: 'include' });
  const j = await r.json();
  if (j.code !== 0 || !j.data) throw new Error(j.message || `读取视频 ${bvid} 信息失败`);
  const d = j.data;
  return {
    bvid: d.bvid,
    aid: d.aid,
    title: String(d.title || ''),
    creator: String((d.owner && d.owner.name) || ''),
    published_at: fmtTime(d.pubdate),
    total_comments: Number((d.stat && d.stat.reply) || 0),
    url: `https://www.bilibili.com/video/${d.bvid}/`,
  };
}

export async function collectVideoComments(bvidOrUrl, {
  limit = 50,
  sortMode = 3, // 3=按热度, 2=按时间
  keywordTag = '',
  onLog = () => {},
  shouldStop = () => false,
} = {}) {
  const bvid = parseBiliBvid(bvidOrUrl);
  if (!bvid) throw new Error('未识别到 B 站 BV 号，请粘贴视频链接或 BV 号');
  const meta = await getVideoMeta(bvid);
  onLog(`正在采集「${meta.title.slice(0, 28)}」(${meta.bvid}，公开评论约 ${meta.total_comments} 条)…`);

  const rows = [];
  const seen = new Set();
  let nextCursor = 0;
  let paginationStr = JSON.stringify({ offset: '' });

  for (let page = 1; page <= 40 && rows.length < limit; page++) {
    if (shouldStop()) break;
    const qs = await signWbi({
      oid: meta.aid,
      type: 1,
      mode: sortMode,
      pagination_str: paginationStr,
      plat: 1,
      seek_rpid: '',
      web_location: 1315875,
    });
    const r = await fetch(`https://api.bilibili.com/x/v2/reply/wbi/main?${qs}`, { credentials: 'include' });
    const j = await r.json();
    if (j.code !== 0) {
      if (j.code === -352 || j.code === -412) {
        throw new Error('触发 B 站风控校验，请先在当前浏览器登录 B 站并刷新一次视频页后重试');
      }
      throw new Error(`评论接口返回错误 (${j.code})：${j.message || '未知错误'}`);
    }

    const data = j.data || {};
    const replies = data.replies || [];
    if (!replies.length) break;

    let added = 0;
    for (const item of replies) {
      if (rows.length >= limit) break;
      const rpid = String(item.rpid_str || item.rpid || '');
      if (!rpid || seen.has(rpid)) continue;
      seen.add(rpid);
      const content = String((item.content && item.content.message) || '').replace(/\r?\n/g, ' ').trim();
      if (!content) continue;
      const loc = String((item.reply_control && item.reply_control.location) || '').replace(/^IP属地：/, '');
      rows.push({
        关键词: keywordTag,
        视频标题: meta.title,
        BV号: meta.bvid,
        UP主: meta.creator,
        发布时间: meta.published_at,
        视频链接: meta.url,
        评论ID: rpid,
        评论者: String((item.member && item.member.uname) || ''),
        评论内容: content,
        点赞数: Number(item.like || 0),
        回复数: Number(item.rcount || 0),
        评论时间: fmtTime(item.ctime),
        IP属地: loc,
      });
      added++;
    }

    onLog(`  ${meta.bvid} 第 ${page} 页：+${added} 条，累计 ${rows.length}/${limit}`);
    const cursor = data.cursor || {};
    const nextOff = cursor.pagination_reply && cursor.pagination_reply.next_offset;
    if (cursor.is_end || !nextOff) break;
    paginationStr = JSON.stringify({ offset: nextOff });
    nextCursor = cursor.next || nextCursor + 1;
    await sleep(600);
  }

  return { meta, comments: rows };
}

export async function searchBiliVideosByKeyword(keyword, {
  maxCandidates = 20,
  order = 'totalrank', // totalrank=综合, pubdate=最新发布, click=最多播放, scores=最多评论, stow=最多收藏, dm=最多弹幕
  publishDays = 0,     // 0=不限, 1=一天内, 7=一周内, 30=一月内, 180=半年内
  shouldStop = () => false,
} = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const days = Number(publishDays) || 0;
  const pubBegin = days > 0 ? nowSec - days * 86400 : 0;
  const pubEnd = days > 0 ? nowSec : 0;

  const out = [];
  const seen = new Set();
  const pageSize = Math.min(40, Math.max(20, maxCandidates));

  for (let page = 1; page <= 5 && out.length < maxCandidates; page++) {
    if (shouldStop()) break;
    const params = {
      search_type: 'video',
      keyword,
      order: order || 'totalrank',
      page,
      page_size: pageSize,
    };
    if (pubBegin > 0) {
      params.pubtime_begin_s = pubBegin;
      params.pubtime_end_s = pubEnd;
    }
    const qs = await signWbi(params);
    const r = await fetch(`https://api.bilibili.com/x/web-interface/wbi/search/type?${qs}`, { credentials: 'include' });
    const j = await r.json();
    if (j.code !== 0) {
      throw new Error(`B 站搜索接口返回 (${j.code})：${j.message || '请确认已登录 B 站'}`);
    }
    const list = (j.data && j.data.result) || [];
    if (!list.length) break;

    for (const x of list) {
      if (!x || !x.bvid || seen.has(x.bvid)) continue;
      const pubdate = Number(x.pubdate || 0);
      if (pubBegin > 0 && pubdate > 0 && pubdate < pubBegin) continue;
      seen.add(x.bvid);
      out.push({
        bvid: x.bvid,
        title: String(x.title || '').replace(/<[^>]+>/g, '').trim(),
        author: String(x.author || ''),
        review: Number(x.review || 0),
        pubdate,
      });
      if (out.length >= maxCandidates) break;
    }
    const numPages = Number((j.data && j.data.numPages) || 1);
    if (page >= numPages) break;
    await sleep(650);
  }
  return out;
}

const BILI_ORDER_LABELS = {
  totalrank: '综合排序',
  pubdate: '最新发布',
  click: '最多播放',
  scores: '最多评论',
  stow: '最多收藏',
  dm: '最多弹幕',
};
const PUB_TIME_LABELS = {
  0: '不限',
  1: '一天内',
  7: '一周内',
  30: '一个月内',
  180: '半年内',
};

export async function collectKeywordComments(keyword, {
  videoCount = 5,
  commentsPerVideo = 20,
  minTotalComments = 0,
  sortMode = 3,
  searchOrder = 'totalrank',
  publishDays = 0,
  onLog = () => {},
  shouldStop = () => false,
} = {}) {
  const orderLabel = BILI_ORDER_LABELS[searchOrder] || '综合排序';
  const timeLabel = PUB_TIME_LABELS[Number(publishDays) || 0] || '不限';
  onLog(`正在 B 站搜索关键词「${keyword}」（排序：${orderLabel}，发布时间：${timeLabel}）…`);
  const candidates = await searchBiliVideosByKeyword(keyword, {
    maxCandidates: Math.max(20, videoCount * 3),
    order: searchOrder,
    publishDays,
    shouldStop,
  });
  if (!candidates.length) {
    throw new Error(`未在 B 站搜索到符合条件的「${keyword}」相关视频（可尝试放宽发布时间或换排序）`);
  }
  onLog(`搜到 ${candidates.length} 个候选视频，开始按条件筛选并采集前 ${videoCount} 个…`);

  const allComments = [];
  let doneVideos = 0;

  for (const cand of candidates) {
    if (doneVideos >= videoCount || shouldStop()) break;
    if (minTotalComments > 0 && cand.review < minTotalComments) {
      onLog(`跳过 ${cand.bvid}（评论数 ${cand.review} < 门槛 ${minTotalComments}）`);
      continue;
    }
    try {
      const res = await collectVideoComments(cand.bvid, {
        limit: commentsPerVideo,
        sortMode,
        keywordTag: keyword,
        onLog,
        shouldStop,
      });
      if (res.comments.length) {
        allComments.push(...res.comments);
        doneVideos++;
      }
      await sleep(800);
    } catch (err) {
      onLog(`跳过 ${cand.bvid}：${err.message}`);
    }
  }
  return { videoDone: doneVideos, comments: allComments };
}

export const DEFAULT_AI_PROMPT =
  '请基于给定评论样本输出：1) 主要观点分类与占比估计；2) 高频痛点或槽点；3) 代表性原话摘录（3~5条）。';

export async function summarizeCommentsWithAI(comments, { apiBase, apiKey, model, prompt = '' }) {
  if (!apiKey) throw new Error('请先在顶部「AI 设置」填写 DeepSeek 或兼容 API Key');
  const base = (apiBase || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const sample = comments.slice(0, 80).map((c, i) => `${i + 1}. [赞${c.点赞数}] ${c.评论内容}`).join('\n');
  const taskPrompt = String(prompt || '').trim() || DEFAULT_AI_PROMPT;
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || 'deepseek-chat',
      temperature: 0.2,
      max_tokens: 1500,
      messages: [
        {
          role: 'system',
          content: '你是严谨的公开评论分析助手。请严格基于用户提供的真实评论样本按要求进行分析，禁止编造样本中未出现的观点或数据。',
        },
        {
          role: 'user',
          content: `分析要求：\n${taskPrompt}\n\n共采集 ${comments.length} 条评论，以下为前 ${Math.min(80, comments.length)} 条样本：\n${sample}`,
        },
      ],
    }),
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error(`AI 接口返回 HTTP ${r.status}：${t.slice(0, 180)}`);
  }
  const j = await r.json();
  return String(j.choices?.[0]?.message?.content || '').trim();
}
