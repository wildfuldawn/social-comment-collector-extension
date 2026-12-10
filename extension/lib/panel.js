import { downloadBiliVideo, downloadDouyinWork } from './media.js';
import { collectVideoComments, collectKeywordComments, summarizeCommentsWithAI } from './comments.js';
import { collectDouyinVideoComments, collectDouyinKeywordComments } from './douyin.js';
import { collectXhsNoteComments, collectXhsKeywordComments } from './xhs.js';
import { exportCsv, exportJson } from './export.js';

const $ = (id) => document.getElementById(id);

function tsName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function appendLog(boxId, text, cls = '') {
  const box = $(boxId);
  if (!box) return;
  const div = document.createElement('div');
  if (cls) div.className = cls;
  const t = new Date().toTimeString().slice(0, 8);
  div.textContent = `[${t}] ${text}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

async function getActiveTabUrl() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return (tabs[0] && tabs[0].url) || '';
}

// ---------------- 顶栏与 Tab 切换 ----------------
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

$('btnOpenTab').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') });
});

// ---------------- AI 设置与提示词持久化 ----------------
const AI_PROMPT_IDS = ['cmAiPrompt', 'dyAiPrompt', 'xhsAiPrompt'];

async function loadAiConfig() {
  const r = await chrome.storage.local.get(['ai_base_url', 'ai_api_key', 'ai_model', 'ai_custom_prompt']);
  return {
    apiBase: r.ai_base_url || 'https://api.deepseek.com/v1',
    apiKey: r.ai_api_key || '',
    model: r.ai_model || 'deepseek-chat',
    prompt: r.ai_custom_prompt || '',
  };
}

function syncPromptInputs(val, sourceId = '') {
  AI_PROMPT_IDS.forEach((id) => {
    const el = $(id);
    if (el && id !== sourceId) el.value = val;
  });
}

async function initAiPromptInputs() {
  const cfg = await loadAiConfig();
  syncPromptInputs(cfg.prompt);
  AI_PROMPT_IDS.forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', () => {
      const val = el.value;
      syncPromptInputs(val, id);
      chrome.storage.local.set({ ai_custom_prompt: val });
    });
  });
  ['btnCmPromptClear', 'btnDyPromptClear', 'btnXhsPromptClear'].forEach((btnId) => {
    const btn = $(btnId);
    if (!btn) return;
    btn.addEventListener('click', () => {
      syncPromptInputs('');
      chrome.storage.local.set({ ai_custom_prompt: '' });
    });
  });
}
initAiPromptInputs();

$('btnAiSettings').addEventListener('click', async () => {
  const cfg = await loadAiConfig();
  $('aiBaseUrl').value = cfg.apiBase;
  $('aiApiKey').value = cfg.apiKey;
  $('aiModel').value = cfg.model;
  $('aiModal').hidden = false;
});
$('btnAiClose').addEventListener('click', () => { $('aiModal').hidden = true; });
$('btnAiSave').addEventListener('click', async () => {
  await chrome.storage.local.set({
    ai_base_url: $('aiBaseUrl').value.trim() || 'https://api.deepseek.com/v1',
    ai_api_key: $('aiApiKey').value.trim(),
    ai_model: $('aiModel').value.trim() || 'deepseek-chat',
  });
  $('aiModal').hidden = true;
});

// ---------------- 2. 作品下载 ----------------
$('mediaKind').addEventListener('change', () => {
  $('biliPartWrap').hidden = $('mediaKind').value !== 'bili';
});

$('btnMediaCurrentTab').addEventListener('click', async () => {
  const url = await getActiveTabUrl();
  if (!url) return;
  $('mediaInput').value = url;
  if (url.includes('bilibili.com')) $('mediaKind').value = 'bili';
  else if (url.includes('douyin.com/note/')) $('mediaKind').value = 'dy_note';
  else if (url.includes('douyin.com')) $('mediaKind').value = 'dy_video';
  $('biliPartWrap').hidden = $('mediaKind').value !== 'bili';
});

$('btnMediaDownload').addEventListener('click', async () => {
  const kind = $('mediaKind').value;
  const text = $('mediaInput').value.trim();
  if (!text) { appendLog('mediaLog', '请先粘贴作品链接或点「读取当前页」', 'log-err'); return; }
  $('btnMediaDownload').disabled = true;
  $('mediaBadge').textContent = '下载中…';
  $('mediaBadge').className = 'badge';
  $('mediaLog').innerHTML = '';
  try {
    let res;
    if (kind === 'bili') {
      res = await downloadBiliVideo(text, $('mediaPart').value, (m) => appendLog('mediaLog', m));
    } else {
      res = await downloadDouyinWork(kind === 'dy_note' ? 'note' : 'video', text, (m) => appendLog('mediaLog', m));
    }
    appendLog('mediaLog', `已触发下载 ${res.files.length} 个文件：${res.files[0]}`, 'log-ok');
    $('mediaBadge').textContent = `完成 (${res.files.length})`;
    $('mediaBadge').className = 'badge ok';
  } catch (e) {
    appendLog('mediaLog', `下载失败：${e.message}`, 'log-err');
    $('mediaBadge').textContent = '失败';
    $('mediaBadge').className = 'badge err';
  } finally {
    $('btnMediaDownload').disabled = false;
  }
});

// ---------------- 3. B 站评论采集 ----------------
let cmMode = 'single';
let cmStopFlag = false;
let collectedComments = [];

document.querySelectorAll('#tab-comments .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#tab-comments .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    cmMode = btn.dataset.cmode;
    $('cmSingleBox').hidden = cmMode !== 'single';
    $('cmKeywordBox').hidden = cmMode !== 'keyword';
  });
});

$('btnCmCurrentTab').addEventListener('click', async () => {
  const url = await getActiveTabUrl();
  if (url) $('cmVideoInput').value = url;
});

$('btnCmStop').addEventListener('click', () => {
  cmStopFlag = true;
  appendLog('cmLog', '已请求停止采集，正在保存已采结果…');
});

$('btnCmStart').addEventListener('click', async () => {
  cmStopFlag = false;
  collectedComments = [];
  $('cmLog').innerHTML = '';
  $('cmAiSummary').hidden = true;
  $('btnCmStart').disabled = true;
  $('btnCmStop').hidden = false;
  $('btnCmCsv').disabled = true;
  $('btnCmJson').disabled = true;
  $('btnCmAi').disabled = true;
  $('cmCount').textContent = '采集中…';
  $('cmCount').className = 'badge';

  try {
    const sortMode = Number($('cmSort').value || 3);
    if (cmMode === 'single') {
      const input = $('cmVideoInput').value.trim();
      const limit = Math.max(1, Math.min(500, Number($('cmSingleLimit').value) || 50));
      const res = await collectVideoComments(input, {
        limit,
        sortMode,
        onLog: (m) => appendLog('cmLog', m),
        shouldStop: () => cmStopFlag,
      });
      collectedComments = res.comments;
    } else {
      const kw = $('cmKeyword').value.trim();
      if (!kw) throw new Error('请先输入搜索关键词');
      const videoCount = Math.max(1, Math.min(20, Number($('cmVideoCount').value) || 5));
      const perVideo = Math.max(5, Math.min(100, Number($('cmPerVideo').value) || 20));
      const minTotal = Math.max(0, Number($('cmMinTotal').value) || 0);
      const res = await collectKeywordComments(kw, {
        videoCount,
        commentsPerVideo: perVideo,
        minTotalComments: minTotal,
        sortMode,
        onLog: (m) => appendLog('cmLog', m),
        shouldStop: () => cmStopFlag,
      });
      collectedComments = res.comments;
    }

    $('cmCount').textContent = `${collectedComments.length} 条`;
    $('cmCount').className = collectedComments.length ? 'badge ok' : 'badge err';
    if (collectedComments.length) {
      $('btnCmCsv').disabled = false;
      $('btnCmJson').disabled = false;
      $('btnCmAi').disabled = false;
      appendLog('cmLog', `采集完成，共获取 ${collectedComments.length} 条一级评论`, 'log-ok');
    } else {
      appendLog('cmLog', '未采集到评论，请检查视频是否公开或是否已登录 B 站', 'log-err');
    }
  } catch (e) {
    appendLog('cmLog', `采集失败：${e.message}`, 'log-err');
    $('cmCount').textContent = '失败';
    $('cmCount').className = 'badge err';
  } finally {
    $('btnCmStart').disabled = false;
    $('btnCmStop').hidden = true;
  }
});

$('btnCmCsv').addEventListener('click', async () => {
  if (!collectedComments.length) return;
  const headers = ['序号', '关键词', '视频标题', 'BV号', 'UP主', '发布时间', '评论者', '评论内容', '点赞数', '回复数', '评论时间', 'IP属地', '视频链接'];
  const rows = collectedComments.map((c, i) => ({ 序号: i + 1, ...c }));
  await exportCsv(headers, rows, `B站评论_${tsName()}.csv`);
  appendLog('cmLog', `已导出 CSV（${rows.length} 条）`, 'log-ok');
});

$('btnCmJson').addEventListener('click', async () => {
  if (!collectedComments.length) return;
  await exportJson({ exported_at: new Date().toISOString(), count: collectedComments.length, comments: collectedComments }, `B站评论_${tsName()}.json`);
  appendLog('cmLog', `已导出 JSON（${collectedComments.length} 条）`, 'log-ok');
});

$('btnCmAi').addEventListener('click', async () => {
  if (!collectedComments.length) return;
  $('btnCmAi').disabled = true;
  $('cmAiSummary').hidden = false;
  $('cmAiSummary').textContent = '正在调用 AI 整理评论观点摘要…';
  try {
    const cfg = await loadAiConfig();
    const prompt = ($('cmAiPrompt')?.value || '').trim();
    const summary = await summarizeCommentsWithAI(collectedComments, { ...cfg, prompt });
    $('cmAiSummary').textContent = summary;
    appendLog('cmLog', prompt ? 'AI 自定义分析已生成' : 'AI 观点摘要已生成', 'log-ok');
  } catch (e) {
    $('cmAiSummary').textContent = `整理失败：${e.message}`;
    appendLog('cmLog', `AI 整理失败：${e.message}`, 'log-err');
  } finally {
    $('btnCmAi').disabled = false;
  }
});

// ---------------- 4 & 5. 抖音 / 小红书评论采集（中立列名导出） ----------------
const NEUTRAL_COMMENT_HEADERS = [
  '序号', '关键词', '平台', '标题', '作品ID', '作者', '发布时间',
  '评论者', '评论内容', '点赞数', '回复数', '评论时间', 'IP属地', '链接',
];

function buildNeutralCommentRows(list) {
  return list.map((c, i) => ({
    序号: i + 1,
    关键词: c.关键词 ?? '',
    平台: c.平台 ?? '',
    标题: c.标题 ?? '',
    作品ID: c.作品ID ?? '',
    作者: c.作者 ?? '',
    发布时间: c.发布时间 ?? '',
    评论者: c.评论者 ?? '',
    评论内容: c.评论内容 ?? '',
    点赞数: c.点赞数 ?? 0,
    回复数: c.回复数 ?? 0,
    评论时间: c.评论时间 ?? '',
    IP属地: c.IP属地 ?? '',
    链接: c.链接 ?? '',
  }));
}

// 4. 抖音评论采集
let dyMode = 'single';
let dyStopFlag = false;
let collectedDouyinComments = [];

document.querySelectorAll('#tab-douyin .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#tab-douyin .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    dyMode = btn.dataset.dymode;
    $('dySingleBox').hidden = dyMode !== 'single';
    $('dyKeywordBox').hidden = dyMode !== 'keyword';
  });
});

$('btnDyCurrentTab').addEventListener('click', async () => {
  const url = await getActiveTabUrl();
  if (url) $('dyVideoInput').value = url;
});

$('btnDyStop').addEventListener('click', () => {
  dyStopFlag = true;
  $('btnDyStop').disabled = true;
  appendLog('dyLog', '已请求停止采集，正在保存已采结果…');
});

$('btnDyStart').addEventListener('click', async () => {
  dyStopFlag = false;
  collectedDouyinComments = [];
  $('dyLog').innerHTML = '';
  $('dyAiSummary').hidden = true;
  $('btnDyStart').disabled = true;
  $('btnDyStop').hidden = false;
  $('btnDyStop').disabled = false;
  $('btnDyCsv').disabled = true;
  $('btnDyJson').disabled = true;
  $('btnDyAi').disabled = true;
  $('dyCount').textContent = '采集中…';
  $('dyCount').className = 'badge';

  try {
    if (dyMode === 'single') {
      const input = $('dyVideoInput').value.trim();
      if (!input) throw new Error('请先粘贴抖音视频链接/作品 ID 或点「读取当前页」');
      const limit = Math.max(1, Math.min(500, Number($('dySingleLimit').value) || 50));
      const sortMode = $('dySingleSort').value || 'default';
      const res = await collectDouyinVideoComments(input, {
        limit,
        sortMode,
        onLog: (m) => appendLog('dyLog', m),
        shouldStop: () => dyStopFlag,
      });
      collectedDouyinComments = res.comments;
    } else {
      const kw = $('dyKeyword').value.trim();
      if (!kw) throw new Error('请先输入搜索关键词');
      const videoCount = Math.max(1, Math.min(20, Number($('dyVideoCount').value) || 3));
      const perVideo = Math.max(5, Math.min(100, Number($('dyPerVideo').value) || 20));
      const minTotal = Math.max(0, Number($('dyMinTotal').value) || 0);
      const sortType = $('dyKeywordSort').value || '0';
      const res = await collectDouyinKeywordComments(kw, {
        videoCount,
        commentsPerVideo: perVideo,
        minTotalComments: minTotal,
        sortType,
        onLog: (m) => appendLog('dyLog', m),
        shouldStop: () => dyStopFlag,
      });
      collectedDouyinComments = res.comments;
    }

    $('dyCount').textContent = `${collectedDouyinComments.length} 条`;
    $('dyCount').className = collectedDouyinComments.length ? 'badge ok' : 'badge err';
    if (collectedDouyinComments.length) {
      $('btnDyCsv').disabled = false;
      $('btnDyJson').disabled = false;
      $('btnDyAi').disabled = false;
      const doneMsg = dyStopFlag
        ? `已停止采集，共保存 ${collectedDouyinComments.length} 条一级评论`
        : `采集完成，共获取 ${collectedDouyinComments.length} 条一级评论`;
      appendLog('dyLog', doneMsg, 'log-ok');
    } else {
      appendLog('dyLog', dyStopFlag ? '已停止，未采集到评论' : '未采集到评论，请确认作品公开且已登录 douyin.com', 'log-err');
    }
  } catch (e) {
    if (e && e.code === 'STOPPED') {
      $('dyCount').textContent = `${collectedDouyinComments.length} 条`;
      $('dyCount').className = collectedDouyinComments.length ? 'badge ok' : 'badge';
      appendLog('dyLog', '已停止采集');
    } else {
      appendLog('dyLog', `采集失败：${e.message}`, 'log-err');
      $('dyCount').textContent = '失败';
      $('dyCount').className = 'badge err';
    }
  } finally {
    $('btnDyStart').disabled = false;
    $('btnDyStop').hidden = true;
    $('btnDyStop').disabled = false;
  }
});

$('btnDyCsv').addEventListener('click', async () => {
  if (!collectedDouyinComments.length) return;
  const rows = buildNeutralCommentRows(collectedDouyinComments);
  await exportCsv(NEUTRAL_COMMENT_HEADERS, rows, `抖音评论_${tsName()}.csv`);
  appendLog('dyLog', `已导出 CSV（${rows.length} 条）`, 'log-ok');
});

$('btnDyJson').addEventListener('click', async () => {
  if (!collectedDouyinComments.length) return;
  const rows = buildNeutralCommentRows(collectedDouyinComments);
  await exportJson({ exported_at: new Date().toISOString(), count: rows.length, comments: rows }, `抖音评论_${tsName()}.json`);
  appendLog('dyLog', `已导出 JSON（${rows.length} 条）`, 'log-ok');
});

$('btnDyAi').addEventListener('click', async () => {
  if (!collectedDouyinComments.length) return;
  $('btnDyAi').disabled = true;
  $('dyAiSummary').hidden = false;
  $('dyAiSummary').textContent = '正在调用 AI 整理评论观点摘要…';
  try {
    const cfg = await loadAiConfig();
    const prompt = ($('dyAiPrompt')?.value || '').trim();
    const summary = await summarizeCommentsWithAI(collectedDouyinComments, { ...cfg, prompt });
    $('dyAiSummary').textContent = summary;
    appendLog('dyLog', prompt ? 'AI 自定义分析已生成' : 'AI 观点摘要已生成', 'log-ok');
  } catch (e) {
    $('dyAiSummary').textContent = `整理失败：${e.message}`;
    appendLog('dyLog', `AI 整理失败：${e.message}`, 'log-err');
  } finally {
    $('btnDyAi').disabled = false;
  }
});

// 5. 小红书评论采集
let xhsMode = 'single';
let xhsStopFlag = false;
let collectedXhsComments = [];

document.querySelectorAll('#tab-xhs .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#tab-xhs .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    xhsMode = btn.dataset.xhsmode;
    $('xhsSingleBox').hidden = xhsMode !== 'single';
    $('xhsKeywordBox').hidden = xhsMode !== 'keyword';
  });
});

$('btnXhsCurrentTab').addEventListener('click', async () => {
  const url = await getActiveTabUrl();
  if (url) $('xhsNoteInput').value = url;
});

$('btnXhsStop').addEventListener('click', () => {
  xhsStopFlag = true;
  $('btnXhsStop').disabled = true;
  appendLog('xhsLog', '已请求停止采集，正在保存已采结果…');
});

$('btnXhsStart').addEventListener('click', async () => {
  xhsStopFlag = false;
  collectedXhsComments = [];
  $('xhsLog').innerHTML = '';
  $('xhsAiSummary').hidden = true;
  $('btnXhsStart').disabled = true;
  $('btnXhsStop').hidden = false;
  $('btnXhsStop').disabled = false;
  $('btnXhsCsv').disabled = true;
  $('btnXhsJson').disabled = true;
  $('btnXhsAi').disabled = true;
  $('xhsCount').textContent = '采集中…';
  $('xhsCount').className = 'badge';

  try {
    if (xhsMode === 'single') {
      const input = $('xhsNoteInput').value.trim();
      if (!input) throw new Error('请先粘贴小红书笔记链接/笔记 ID 或点「读取当前页」');
      const limit = Math.max(1, Math.min(500, Number($('xhsSingleLimit').value) || 50));
      const sortMode = $('xhsSingleSort').value || 'default';
      const res = await collectXhsNoteComments(input, {
        limit,
        sortMode,
        onLog: (m) => appendLog('xhsLog', m),
        shouldStop: () => xhsStopFlag,
      });
      collectedXhsComments = res.comments;
    } else {
      const kw = $('xhsKeyword').value.trim();
      if (!kw) throw new Error('请先输入搜索关键词');
      const noteCount = Math.max(1, Math.min(20, Number($('xhsNoteCount').value) || 5));
      const perNote = Math.max(5, Math.min(100, Number($('xhsPerNote').value) || 20));
      const minTotal = Math.max(0, Number($('xhsMinTotal').value) || 0);
      const sortMode = $('xhsKeywordSort').value || 'general';
      const res = await collectXhsKeywordComments(kw, {
        noteCount,
        commentsPerNote: perNote,
        minTotalComments: minTotal,
        sortMode,
        onLog: (m) => appendLog('xhsLog', m),
        shouldStop: () => xhsStopFlag,
      });
      collectedXhsComments = res.comments;
    }

    $('xhsCount').textContent = `${collectedXhsComments.length} 条`;
    $('xhsCount').className = collectedXhsComments.length ? 'badge ok' : 'badge err';
    if (collectedXhsComments.length) {
      $('btnXhsCsv').disabled = false;
      $('btnXhsJson').disabled = false;
      $('btnXhsAi').disabled = false;
      const doneMsg = xhsStopFlag
        ? `已停止采集，共保存 ${collectedXhsComments.length} 条一级评论`
        : `采集完成，共获取 ${collectedXhsComments.length} 条一级评论`;
      appendLog('xhsLog', doneMsg, 'log-ok');
    } else {
      appendLog('xhsLog', xhsStopFlag ? '已停止，未采集到评论' : '未采集到评论，请确认笔记公开且已登录 xiaohongshu.com', 'log-err');
    }
  } catch (e) {
    if (e && e.code === 'STOPPED') {
      $('xhsCount').textContent = `${collectedXhsComments.length} 条`;
      $('xhsCount').className = collectedXhsComments.length ? 'badge ok' : 'badge';
      appendLog('xhsLog', '已停止采集');
    } else {
      appendLog('xhsLog', `采集失败：${e.message}`, 'log-err');
      $('xhsCount').textContent = '失败';
      $('xhsCount').className = 'badge err';
    }
  } finally {
    $('btnXhsStart').disabled = false;
    $('btnXhsStop').hidden = true;
    $('btnXhsStop').disabled = false;
  }
});

$('btnXhsCsv').addEventListener('click', async () => {
  if (!collectedXhsComments.length) return;
  const rows = buildNeutralCommentRows(collectedXhsComments);
  await exportCsv(NEUTRAL_COMMENT_HEADERS, rows, `小红书评论_${tsName()}.csv`);
  appendLog('xhsLog', `已导出 CSV（${rows.length} 条）`, 'log-ok');
});

$('btnXhsJson').addEventListener('click', async () => {
  if (!collectedXhsComments.length) return;
  const rows = buildNeutralCommentRows(collectedXhsComments);
  await exportJson({ exported_at: new Date().toISOString(), count: rows.length, comments: rows }, `小红书评论_${tsName()}.json`);
  appendLog('xhsLog', `已导出 JSON（${rows.length} 条）`, 'log-ok');
});

$('btnXhsAi').addEventListener('click', async () => {
  if (!collectedXhsComments.length) return;
  $('btnXhsAi').disabled = true;
  $('xhsAiSummary').hidden = false;
  $('xhsAiSummary').textContent = '正在调用 AI 整理评论观点摘要…';
  try {
    const cfg = await loadAiConfig();
    const prompt = ($('xhsAiPrompt')?.value || '').trim();
    const summary = await summarizeCommentsWithAI(collectedXhsComments, { ...cfg, prompt });
    $('xhsAiSummary').textContent = summary;
    appendLog('xhsLog', prompt ? 'AI 自定义分析已生成' : 'AI 观点摘要已生成', 'log-ok');
  } catch (e) {
    $('xhsAiSummary').textContent = `整理失败：${e.message}`;
    appendLog('xhsLog', `AI 整理失败：${e.message}`, 'log-err');
  } finally {
    $('btnXhsAi').disabled = false;
  }
});
