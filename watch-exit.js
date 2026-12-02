#!/usr/bin/env node
'use strict';

// 盯盘用的「兑现点量」（2026-12-02）：算出一只股票今天成交量到多少算到了量能兑现点，
// watch-sync.js 把它和自选名单一起送给 ai-bark，那边盘中按累计成交量到它的 60%、80%、100% 各提醒一次。
// 算法和复盘页的「量能提示」（public/replay.html 的 volumeRiskContext）、four-board-volume-exit.js 的 findVolumeExit 一致，
// 区别是那两处找的是「历史上第一根触发的 K 线」，这里要的是「今天的门槛量」：
//   首板前最大量 preMax = 已加载日 K 里首板之前的最大成交量；
//   首板量 ≥ preMax × 0.8 → 基数 = 首板量；否则二板量 ≥ preMax × 0.8 → 基数 = 首板、二板的平均量；兑现点量 = 基数 × 倍数（默认 1.8）；
//   两样都不满足 → 兑现点量 = 今天之前的最大量 × 门槛；门槛 0.8，一二板较大量 ÷ preMax 在 0.6–1.0 之间时 1.0。
// 只对「二板之后」给出（用户要求）：今天至少是首板后的第 2 根 K 线（三板当天），首板、二板当天不给。
// 这里的首板 = 最近一次「连续两天涨停」的第一天，并且离今天不超过 MAX_BARS_AFTER 根（复盘页也只看首板后约一个月）。
// 和页面一样按 K 线根数算，不要求今天之前一直在连板：断板之后只要还在这一个月里，仍然给出兑现点量。
// 涨停用日 K 自带的 limitStatus（server.js 的 getLimitStatus，按 10% 算）：ST（5%）和创业板、科创板（20%）的连板认不出来，不给。
// 日 K 的 volume 单位是股、含集合竞价，和新浪实时行情的成交量同一个单位。
// 用法: node watch-exit.js 600505 [002197 …] [--date 2026-12-03（把这一天当成今天，用来核对历史）] [--base-multiple 1.8]
const { fetchThsKlineData, processThsValues } = require('./server');

const VOLUME_RISK_GLOBAL = 0.8;
const VOLUME_RISK_RAISED = 1.0;
const VOLUME_RISK_RAISE_FROM = 0.6;
const VOLUME_RISK_BASE_SHARE = 0.8;
const VOLUME_RISK_BASE_MULTIPLE_DEFAULT = 1.8;
const MAX_BARS_AFTER = 22;

const beijingToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

/**
 * 纯函数：bars 是 processThsValues 的结果（可以带着今天没收盘的那一根，会被去掉），today 是 YYYY-MM-DD。
 * 返回 null（不满足「二板之后」）或 { volume, rule, firstBoard, barsAfter, base, factor }，volume 的单位是股。
 */
function exitVolumeFromBars(bars, today, { baseMultiple = VOLUME_RISK_BASE_MULTIPLE_DEFAULT } = {}) {
  const past = bars.filter(bar => bar.date < today);
  const volumes = past.map(bar => Number(bar.volume) || 0);
  const isUp = index => index >= 0 && past[index].limitStatus === 'limit-up';
  // 最近一次连续两天涨停的第一天；今天是它之后的第 (past.length - signal) 根
  let signal = -1;
  for (let index = past.length - 2; index >= 1 && past.length - index <= MAX_BARS_AFTER; index--) {
    if (isUp(index) && isUp(index + 1) && !isUp(index - 1)) {
      signal = index;
      break;
    }
  }
  if (signal < 1) return null;
  const barsAfter = past.length - signal; // 二板 = 1，三板当天 = 2
  if (barsAfter < 2) return null;

  let preMax = 0;
  for (let k = 0; k < signal; k++) preMax = Math.max(preMax, volumes[k]);
  if (!(preMax > 0)) return null;
  const first = volumes[signal];
  const second = volumes[signal + 1];
  const limit = preMax * VOLUME_RISK_BASE_SHARE;
  const info = { firstBoard: past[signal].date, barsAfter };
  if (first >= limit) return { ...info, volume: Math.round(first * baseMultiple), rule: '首板基数', base: first, factor: baseMultiple };
  if (second >= limit) {
    const base = (first + second) / 2;
    return { ...info, volume: Math.round(base * baseMultiple), rule: '一二板均量基数', base, factor: baseMultiple };
  }
  const earlyShare = Math.max(first, second) / preMax;
  const factor = earlyShare >= VOLUME_RISK_RAISE_FROM && earlyShare <= 1 ? VOLUME_RISK_RAISED : VOLUME_RISK_GLOBAL;
  const priorMax = Math.max(...volumes); // 今天之前的最大量：首板前、首板、二板和之后每一天都算
  return { ...info, volume: Math.round(priorMax * factor), rule: '此前最大量', base: priorMax, factor };
}

/** 取日 K 再算。code 是 6 位代码。接口偶尔出错，重试两次。 */
async function fetchExitVolume(code, { today = beijingToday(), baseMultiple } = {}) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // 用今天当截止日期：接口返回最近约 350 根。首板在一个月内时，和复盘页用首板日期取到的是同一批 K 线
      const bars = processThsValues(await fetchThsKlineData(code, today));
      if (!bars.length) throw new Error('没有 K 线');
      return exitVolumeFromBars(bars, today, { baseMultiple });
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

module.exports = { exitVolumeFromBars, fetchExitVolume, MAX_BARS_AFTER };

if (require.main === module) {
  const codes = [];
  const options = {};
  for (let index = 2; index < process.argv.length; index++) {
    const arg = process.argv[index];
    if (arg === '--date') options.today = process.argv[++index];
    else if (arg === '--base-multiple') options.baseMultiple = Number(process.argv[++index]);
    else if (/^\d{6}$/.test(arg)) codes.push(arg);
    else throw new Error(`不认识的参数 ${arg}`);
  }
  (async () => {
    for (const code of codes) {
      try {
        const exit = await fetchExitVolume(code, options);
        console.log(code, exit ? `兑现点量 ${exit.volume} 股（${exit.rule} ${Math.round(exit.base)} × ${exit.factor}，首板 ${exit.firstBoard}，今天是首板后第 ${exit.barsAfter} 根）` : '不满足二板之后，不给');
      } catch (error) {
        console.log(code, `出错：${error.message}`);
      }
    }
    process.exit(0); // require('./server') 会留着连接，算完直接退出
  })();
}
