# 评论与公开内容采集助手（浏览器插件）

独立浏览器侧边栏扩展，支持 **B 站 / 抖音 / 小红书** 一级评论采集与导出（CSV / JSON / DeepSeek AI 观点摘要），以及 **B 站 / 抖音无水印作品下载**。兼容 **Chrome / Edge（Chromium）** 与 **Firefox（128+）**。

## 核心功能
- **B 站评论**：单视频（链接 / BV 号 / 当前页）与关键词批量采，自动 WBI 签名，保留原有 CSV 列名对账兼容。
- **抖音评论**：单视频与关键词批量采（视频数上限 / 每视频条数 / 评论数门槛 / 排序），通过 `world: "MAIN"` 页面上下文自动触发页面自身 `bdms` 签名，不复制 Cookie。
- **小红书评论**：单笔记与关键词批量采，通过 `world: "MAIN"` 直接调用页面签名函数 `window._webmsxyw`，翻页到底自动结束。
- **作品下载**：B 站视频（支持分 P）、抖音无水印视频 / 无水印图集一键下载。
- **通用保障**：请求间隔 `≥ 600ms`、翻页上限 `≤ 40` 页、单作品失败跳过并记日志、停止按钮 `1` 秒内生效、未登录/验证码明确提示。
- **中立导出格式（抖音 / 小红书 CSV & JSON 字段一致）**：
  `序号,关键词,平台,标题,作品ID,作者,发布时间,评论者,评论内容,点赞数,回复数,评论时间,IP属地,链接`

## 快速安装
可直接在 [`dist/`](./dist) 或 [Releases](../../releases) 下载打包好的 zip：

- **Chrome / Edge**：[`dist/评论与内容采集助手-浏览器插件版.zip`](./dist/%E8%AF%84%E8%AE%BA%E4%B8%8E%E5%86%85%E5%AE%B9%E9%87%87%E9%9B%86%E5%8A%A9%E6%89%8B-%E6%B5%8F%E8%A7%88%E5%99%A8%E6%8F%92%E4%BB%B6%E7%89%88.zip)
  1. 解压压缩包。
  2. 打开 `chrome://extensions/` 或 `edge://extensions/`，开启右上角 **开发者模式**。
  3. 点击 **加载已解压的扩展程序**，选择解压后的插件目录。
- **Firefox（128+）**：[`dist/评论与内容采集助手-Firefox插件版.zip`](./dist/%E8%AF%84%E8%AE%BA%E4%B8%8E%E5%86%85%E5%AE%B9%E9%87%87%E9%9B%86%E5%8A%A9%E6%89%8B-Firefox%E6%8F%92%E4%BB%B6%E7%89%88.zip)
  1. 解压压缩包。
  2. 打开 `about:debugging#/runtime/this-firefox`，点击 **临时载入附加组件**，选择 `manifest.json`。

## 目录结构
```text
├── extension/            # Chromium (Chrome / Edge) MV3 源码
│   ├── content/          # MAIN world 签名注入与消息桥接
│   └── lib/              # B站/抖音/小红书采集、作品下载、导出模块
├── extension-firefox/    # Firefox MV3 源码
└── dist/                 # 打包成品 zip
```
