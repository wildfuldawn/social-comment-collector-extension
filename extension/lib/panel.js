import { downloadBiliVideo, downloadDouyinWork } from './media.js';
import { collectVideoComments, collectKeywordComments, summarizeCommentsWithAI } from './comments.js';
import { collectDouyinVideoComments, collectDouyinKeywordComments } from './douyin.js';
import { exportCsv, exportJson, exportText } from './export.js';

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
const AI_PROMPT_IDS = ['cmAiPrompt', 'dyAiPrompt'];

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
  ['btnCmPromptClear', 'btnDyPromptClear'].forEach((btnId) => {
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

function buildAiExtraCsvRows(aiResult) {
  if (!aiResult || !aiResult.summary) return [];
  const rows = [
    [''],
    ['AI分析提示词', aiResult.prompt || '（默认观点摘要模板）'],
  ];
  const lines = String(aiResult.summary).split(/\r?\n/).filter((l) => l.trim() !== '');
  lines.forEach((line, idx) => {
    rows.push([idx === 0 ? 'AI分析结果' : '', line]);
  });
  return rows;
}

function buildAiReportText(platform, count, aiResult) {
  return [
    `平台：${platform}`,
    `评论样本数：${count} 条`,
    `生成时间：${new Date().toLocaleString()}`,
    `分析提示词：${aiResult.prompt || '（默认观点摘要模板）'}`,
    '',
    '================ AI 分析结果 ================',
    aiResult.summary,
    '',
  ].join('\r\n');
}

// ---------------- 3. B 站评论采集 ----------------
let cmMode = 'single';
let cmStopFlag = false;
let collectedComments = [];
let cmAiResult = null;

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
  cmAiResult = null;
  $('cmLog').innerHTML = '';
  $('cmAiWrap').hidden = true;
  $('cmAiSummary').textContent = '';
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
      const searchOrder = $('cmOrder').value || 'totalrank';
      const publishDays = Number($('cmPubTime').value || 0);
      const res = await collectKeywordComments(kw, {
        videoCount,
        commentsPerVideo: perVideo,
        minTotalComments: minTotal,
        sortMode,
        searchOrder,
        publishDays,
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
  const extraRows = buildAiExtraCsvRows(cmAiResult);
  await exportCsv(headers, rows, `B站评论_${tsName()}.csv`, extraRows);
  appendLog('cmLog', `已导出 CSV（${rows.length} 条${extraRows.length ? '，已附带 AI 分析结果' : ''}）`, 'log-ok');
});

$('btnCmJson').addEventListener('click', async () => {
  if (!collectedComments.length) return;
  const payload = {
    exported_at: new Date().toISOString(),
    count: collectedComments.length,
    ...(cmAiResult ? { ai_prompt: cmAiResult.prompt || '默认摘要模板', ai_summary: cmAiResult.summary } : {}),
    comments: collectedComments,
  };
  await exportJson(payload, `B站评论_${tsName()}.json`);
  appendLog('cmLog', `已导出 JSON（${collectedComments.length} 条${cmAiResult ? '，已附带 AI 分析结果' : ''}）`, 'log-ok');
});

$('btnCmAiCopy').addEventListener('click', async () => {
  if (!cmAiResult || !cmAiResult.summary) return;
  try {
    await navigator.clipboard.writeText(cmAiResult.summary);
    appendLog('cmLog', 'AI 分析结果已复制到剪贴板', 'log-ok');
  } catch (e) {
    appendLog('cmLog', `复制失败：${e.message}`, 'log-err');
  }
});

$('btnCmAiExport').addEventListener('click', async () => {
  if (!cmAiResult || !cmAiResult.summary) return;
  await exportText(buildAiReportText('B站', collectedComments.length, cmAiResult), `B站评论_AI分析_${tsName()}.txt`);
  appendLog('cmLog', '已单独导出 AI 分析报告 (.txt)', 'log-ok');
});

$('btnCmAi').addEventListener('click', async () => {
  if (!collectedComments.length) return;
  $('btnCmAi').disabled = true;
  $('cmAiWrap').hidden = false;
  $('cmAiSummary').textContent = '正在调用 AI 分析评论…';
  try {
    const cfg = await loadAiConfig();
    const prompt = ($('cmAiPrompt')?.value || '').trim();
    const summary = await summarizeCommentsWithAI(collectedComments, { ...cfg, prompt });
    cmAiResult = { prompt, summary };
    $('cmAiSummary').textContent = summary;
    appendLog('cmLog', prompt ? 'AI 自定义分析已生成（再点导出 CSV/JSON 会自动附带）' : 'AI 观点摘要已生成（再点导出 CSV/JSON 会自动附带）', 'log-ok');
  } catch (e) {
    cmAiResult = null;
    $('cmAiSummary').textContent = `整理失败：${e.message}`;
    appendLog('cmLog', `AI 整理失败：${e.message}`, 'log-err');
  } finally {
    $('btnCmAi').disabled = false;
  }
});

// ---------------- 4. 抖音评论采集（中立列名导出） ----------------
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
let dyAiResult = null;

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
  dyAiResult = null;
  $('dyLog').innerHTML = '';
  $('dyAiWrap').hidden = true;
  $('dyAiSummary').textContent = '';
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
      const publishTime = $('dyPubTime').value || '0';
      const res = await collectDouyinKeywordComments(kw, {
        videoCount,
        commentsPerVideo: perVideo,
        minTotalComments: minTotal,
        sortType,
        publishTime,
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
  const extraRows = buildAiExtraCsvRows(dyAiResult);
  await exportCsv(NEUTRAL_COMMENT_HEADERS, rows, `抖音评论_${tsName()}.csv`, extraRows);
  appendLog('dyLog', `已导出 CSV（${rows.length} 条${extraRows.length ? '，已附带 AI 分析结果' : ''}）`, 'log-ok');
});

$('btnDyJson').addEventListener('click', async () => {
  if (!collectedDouyinComments.length) return;
  const rows = buildNeutralCommentRows(collectedDouyinComments);
  const payload = {
    exported_at: new Date().toISOString(),
    count: rows.length,
    ...(dyAiResult ? { ai_prompt: dyAiResult.prompt || '默认摘要模板', ai_summary: dyAiResult.summary } : {}),
    comments: rows,
  };
  await exportJson(payload, `抖音评论_${tsName()}.json`);
  appendLog('dyLog', `已导出 JSON（${rows.length} 条${dyAiResult ? '，已附带 AI 分析结果' : ''}）`, 'log-ok');
});

$('btnDyAiCopy').addEventListener('click', async () => {
  if (!dyAiResult || !dyAiResult.summary) return;
  try {
    await navigator.clipboard.writeText(dyAiResult.summary);
    appendLog('dyLog', 'AI 分析结果已复制到剪贴板', 'log-ok');
  } catch (e) {
    appendLog('dyLog', `复制失败：${e.message}`, 'log-err');
  }
});

$('btnDyAiExport').addEventListener('click', async () => {
  if (!dyAiResult || !dyAiResult.summary) return;
  await exportText(buildAiReportText('抖音', collectedDouyinComments.length, dyAiResult), `抖音评论_AI分析_${tsName()}.txt`);
  appendLog('dyLog', '已单独导出 AI 分析报告 (.txt)', 'log-ok');
});

$('btnDyAi').addEventListener('click', async () => {
  if (!collectedDouyinComments.length) return;
  $('btnDyAi').disabled = true;
  $('dyAiWrap').hidden = false;
  $('dyAiSummary').textContent = '正在调用 AI 分析评论…';
  try {
    const cfg = await loadAiConfig();
    const prompt = ($('dyAiPrompt')?.value || '').trim();
    const summary = await summarizeCommentsWithAI(collectedDouyinComments, { ...cfg, prompt });
    dyAiResult = { prompt, summary };
    $('dyAiSummary').textContent = summary;
    appendLog('dyLog', prompt ? 'AI 自定义分析已生成（再点导出 CSV/JSON 会自动附带）' : 'AI 观点摘要已生成（再点导出 CSV/JSON 会自动附带）', 'log-ok');
  } catch (e) {
    dyAiResult = null;
    $('dyAiSummary').textContent = `整理失败：${e.message}`;
    appendLog('dyLog', `AI 整理失败：${e.message}`, 'log-err');
  } finally {
    $('btnDyAi').disabled = false;
  }
});
