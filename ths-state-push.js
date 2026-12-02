#!/usr/bin/env node
'use strict';

// 把同花顺的登录状态送给 ai-bark（2026-12-02）。
// 读自选、算兑现点量、盯盘都搬到阿里云的 ai-bark 上了（它的 src/ths.js），软路由这边只剩扫码登录（ths-qr-login.js）：
// 同花顺只能扫码登录，二维码要推送到手机上扫，这一步留在家里做。登录状态（reports/ths-state.json）每天送过去一次，
// 那边存成自己的 ths-state.json。没变化时重复送也没关系。
// cron：交易日 8:30，排在 ths-qr-login.js --if-needed 后面。.env 里用的还是 WATCH_SYNC_URL、WATCH_SYNC_TOKEN。
// 文件里是登录凭证：只发给 WATCH_SYNC_URL，不打印内容。
// 用法: node ths-state-push.js
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');

const STATE_FILE = process.env.THS_STATE_FILE || path.join(__dirname, 'reports', 'ths-state.json');
const log = message => console.log(`[${new Date(Date.now() + 8 * 3600e3).toISOString().slice(11, 19)}] ${message}`);

async function main() {
  const url = process.env.WATCH_SYNC_URL;
  const token = process.env.WATCH_SYNC_TOKEN;
  if (!url || !token) throw new Error('.env 里没有 WATCH_SYNC_URL 或 WATCH_SYNC_TOKEN');
  const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  // 只送同花顺域名下的 cookie，别的不带
  const cookies = (state.cookies || []).filter(cookie => /(^|\.)10jqka\.com\.cn$/.test(String(cookie.domain || '')))
    .map(({ name, value, domain, expires }) => ({ name, value, domain, expires }));
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ thsState: { cookies } }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status} ${text.slice(0, 100)}`);
      return log(`登录状态已送到 ai-bark，那边算出来还有 ${JSON.parse(text).daysLeft} 天`);
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
  throw lastError;
}

main().catch(error => {
  log(`!!! 登录状态没送到 ai-bark：${error.message}`);
  process.exit(1);
});
