#!/usr/bin/env node
'use strict';

// 把同花顺自选同步给 ai-bark（2026-11-24）：盯盘和推送改由阿里云上的 ai-bark 做，这里只负责读自选。
// 之所以还要在软路由上跑：机房的 IP 连同花顺会被拒绝，读自选只能在家里做。
//   - 软路由 cron 交易日 9:14 启动（deploy/run-watch-sync.sh），15:01 自己退出
//   - 每分钟读一次自选（用 watch-alerts.js 的 fetchWatchlist，只留 A 股），POST 到 ai-bark 的 /watchsync
//   - 2026-12-02 起一起送「兑现点量」（watch-exit.js：连板到三板及以后的股票今天成交量到多少算到了量能兑现点），
//     ai-bark 盘中按累计成交量到它的 60%、80%、100% 各提醒一次。每只股票一天算一次（取一次同花顺日 K）
//   - 同花顺登录失效、快过期：照旧经 Bark 提醒一次；读不到名单时不同步，ai-bark 那边按上次的名单继续盯
//   - ai-bark 连续 5 次收不到：经 Bark 提醒一次
//   - 2026-12-14 起兑现点量只送真实持仓里的票（用户要求「没在持仓的不要盯」）：每分钟到笔记本 HELD_CODES_URL
//     （server.js 的 /api/held-codes，带 HELD_CODES_TOKEN）取持仓代码；取不到时退回按自选全部送（用户定）
// .env 里要有 WATCH_SYNC_URL（https://ai.onecontext.cloud/watchsync）和 WATCH_SYNC_TOKEN（和 ai-bark 的 .env 里同一个值）。
// 想退回原来的做法（软路由自己盯、自己推送）：把 cron 里的 run-watch-sync.sh 换回 run-watch.sh。
// 用法: node watch-sync.js [--once（同步一次就退出）] [--until 15:01]
require('dotenv').config({ quiet: true });
const { fetchWatchlist, notify } = require('./watch-alerts');
const { fetchExitVolume } = require('./watch-exit');

const options = { once: false, until: '15:01', minutes: 1 };
for (let index = 2; index < process.argv.length; index++) {
  const arg = process.argv[index];
  if (arg === '--once') options.once = true;
  else if (arg === '--until') options.until = process.argv[++index];
  else throw new Error(`不认识的参数 ${arg}`);
}

const SYNC_URL = process.env.WATCH_SYNC_URL;
const SYNC_TOKEN = process.env.WATCH_SYNC_TOKEN;
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const beijing = () => new Date(Date.now() + 8 * 3600e3);
const clock = () => beijing().toISOString().slice(11, 16);
const log = message => console.log(`[${beijing().toISOString().slice(11, 19)}] ${message}`);
const TODAY = beijing().toISOString().slice(0, 10); // 这个程序每天 9:14 启动、15:01 退出，不跨天

// 兑现点量（watch-exit.js）：每只股票一天算一次，结果记在这里。值是 { volume, … }，或者 null（不满足二板之后）。
// 取日 K 出错的不记，下一分钟再试，一只最多试 EXIT_TRIES 次。
const EXIT_TRIES = 5;
const exitCache = new Map();
const exitFailures = new Map();
async function exitVolumes(symbols) {
  for (const symbol of symbols) {
    if (exitCache.has(symbol) || (exitFailures.get(symbol) || 0) >= EXIT_TRIES) continue;
    try {
      const exit = await fetchExitVolume(symbol.slice(2), { today: TODAY });
      exitCache.set(symbol, exit);
      log(exit
        ? `兑现点 ${symbol}：${exit.volume} 股（${exit.rule} ${Math.round(exit.base)} × ${exit.factor}，首板 ${exit.firstBoard}，今天是首板后第 ${exit.barsAfter} 根）`
        : `兑现点 ${symbol}：不满足二板之后，不提醒`);
    } catch (error) {
      const count = (exitFailures.get(symbol) || 0) + 1;
      exitFailures.set(symbol, count);
      log(`兑现点 ${symbol} 没算出来（第 ${count} 次）：${error.message}`);
    }
  }
  const volumes = {};
  for (const symbol of symbols) if (exitCache.get(symbol)) volumes[symbol] = exitCache.get(symbol).volume;
  return volumes;
}

// 真实持仓代码（笔记本 /api/held-codes）。没配置或取不到返回 null，调用方退回按自选全部送
const HELD_URL = process.env.HELD_CODES_URL || '';
const HELD_TOKEN = process.env.HELD_CODES_TOKEN || '';
async function fetchHeld() {
  if (!HELD_URL || !HELD_TOKEN) throw new Error('.env 里没有 HELD_CODES_URL 或 HELD_CODES_TOKEN');
  const response = await fetch(HELD_URL, { headers: { 'x-held-token': HELD_TOKEN }, signal: AbortSignal.timeout(8000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.ok || !Array.isArray(body.codes)) throw new Error(body.msg || `HTTP ${response.status}`);
  return new Set(body.codes);
}

async function push(symbols, volumes) {
  const response = await fetch(SYNC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SYNC_TOKEN}` },
    body: JSON.stringify({ symbols, exits: { date: TODAY, volumes } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function main() {
  if (!SYNC_URL || !SYNC_TOKEN) throw new Error('.env 里没有 WATCH_SYNC_URL 或 WATCH_SYNC_TOKEN');
  log(`自选同步开始：每 ${options.minutes} 分钟一次，${options.until} 结束`);
  let last = null;
  let listWarned = false;
  let pushErrors = 0;
  let lastHeldNote = null;
  do {
    let symbols = null;
    try {
      symbols = await fetchWatchlist();
    } catch (error) {
      log(`!!! 读同花顺自选失败：${error.message}`);
      if (!listWarned) {
        listWarned = true;
        await notify('盯盘拿不到同花顺自选', `${error.message}。ai-bark 按上次的名单继续盯，需要重新导出登录状态`);
      }
    }
    if (symbols) {
      // 兑现点量算不出来不影响名单同步：出错时这一轮按没有兑现点量送
      let volumes = {};
      try {
        volumes = await exitVolumes(symbols);
      } catch (error) {
        log(`兑现点量出错：${error.message}`);
      }
      // 只留持仓里的票；持仓取不到就全部送（状态变化时记一行）
      let heldNote;
      try {
        const held = await fetchHeld();
        volumes = Object.fromEntries(Object.entries(volumes).filter(([symbol]) => held.has(symbol.slice(2))));
        heldNote = `持仓 ${held.size} 只`;
      } catch (error) {
        heldNote = `持仓取不到（${error.message}），兑现点量按自选全部送`;
      }
      if (heldNote !== lastHeldNote) log(heldNote);
      lastHeldNote = heldNote;
      try {
        const result = await push(symbols, volumes);
        pushErrors = 0;
        const key = `${symbols.join()}|${JSON.stringify(volumes)}`;
        if (key !== last) log(`自选 A 股 ${symbols.length} 只已同步：${symbols.join(',') || '（空）'}，带兑现点量 ${Object.keys(volumes).length} 只${result.changed ? '' : '（那边名单没有变化）'}`);
        last = key;
      } catch (error) {
        pushErrors++;
        log(`同步到 ai-bark 失败（连续 ${pushErrors} 次）：${error.message}`);
        if (pushErrors === 5) await notify('自选同步不到智能助理', `连续 ${pushErrors} 次失败：${error.message}`);
      }
    }
    if (options.once) return;
    await sleep(options.minutes * 60e3);
  } while (clock() < options.until);
  log('收盘，自选同步结束');
}

// watch-exit.js 引用的 server.js 会留着定时器和连接，不主动退出的话进程收盘后不会结束，
// run-watch-sync.sh 的锁一直在，第二天就起不来了。所以跑完直接退出。
main().then(() => process.exit(0)).catch(async error => {
  log(`!!! 自选同步崩溃：${error.stack || error.message}`);
  await notify('自选同步程序崩溃', error.message);
  process.exit(1);
});
