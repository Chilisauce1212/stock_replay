#!/usr/bin/env node
'use strict';

// 「来不及买」的票（2026-12-06 用户要求）：用户的买点是冲到 +8% 直接扫板；股价突破 +6% 时收到通知开始盯盘，
// 收到后要约 2 秒准备、盘口快照约 3 秒一帧，所以下面这些情况基本买不到。从两个来源挑，按买入日的盘口快照（pankou.js）逐帧判断：
//   - 四连板及以上（一进二：买入日 = 二板那天）
//   - 二进三五连板及以上（二进三：买入日 = 三板那天）
// 三种情况，各存一个 daily-review 文件（两个来源混在一起，记录里 quickSeal.source 标出来源）：
//   A. 来不及买_6点后5秒内封板.json：连续竞价时第一次从 +6% 以下突破到 +6% 及以上，之后 5 秒内（含）封死涨停，且之后不再开板
//   B. 来不及买_8点下一笔封板.json：最后封死涨停的那一笔成交，前一笔成交还在 +8% 以下（一笔就从 8 个点以下到封死），且之后不再开板
//   C. 来不及买_8点高开秒封.json：9:25 开盘价在 +8% 及以上、没到涨停，开盘后没有低于开盘价的成交，9:30:09 前（开盘后前三帧内）封死涨停，且之后不再开板
// 封死 = 最新成交价是涨停价、卖盘一档都没有；不再开板 = 从封死那一帧起到 14:57（收盘集合竞价前）一直封死，之后所有成交（含 15:00 收盘）都在涨停价。
// 涨停价 = 昨收 × (1 + 10%，ST 5%) 四舍五入到分；昨收取盘口快照首帧的昨收。
// 记录原样复制来源的字段，另加 quickSeal（来源、买入日、开盘涨幅、突破 6% 的时间、封板时间、用时、封前一笔涨幅、封板那笔和收盘的封单等）。
// 用法: node quick-seal-cases.js [--no-upload]

require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { getPankou, configured } = require('./pankou');
const { r2Client, writeJson } = require('./r2-storage');

const REVIEW_DIR = path.join(__dirname, 'daily-review');
const SOURCES = [
  { file: '四连板及以上.json', label: '四连板一进二' },
  { file: '二进三五连板及以上.json', label: '五连板二进三' },
];
const OUTPUTS = {
  A: '来不及买_6点后5秒内封板.json',
  B: '来不及买_8点下一笔封板.json',
  C: '来不及买_8点高开秒封.json',
};
const CROSS_PCT = 6;
const CROSS_SECONDS = 5;
const BUY_PCT = 8;
const QUICK_OPEN_SEAL = 93009;

const seconds = time => Math.floor(time / 10000) * 3600 + Math.floor(time / 100) % 100 * 60 + time % 100;
const clock = time => `${String(Math.floor(time / 10000)).padStart(2, '0')}:${String(Math.floor(time / 100) % 100).padStart(2, '0')}:${String(time % 100).padStart(2, '0')}`;
const pct = (price, base) => Number(((price / base - 1) * 100).toFixed(2));

function analyse(record, pankou) {
  const { frames } = pankou;
  const previousClose = pankou.previousClose;
  if (!(previousClose > 0)) throw new Error('没有昨收');
  const ratio = /ST/i.test(record.stockName) ? 0.05 : 0.1;
  const limit = Math.round(previousClose * (1 + ratio) / 10) * 10; // 厘，四舍五入到分
  const crossLine = previousClose * (1 + CROSS_PCT / 100);
  const buyLine = previousClose * (1 + BUY_PCT / 100);
  const bids = new Map();
  const asks = new Map();
  const states = []; // 每帧：{ time, price, traded, sealed, bid1 }
  for (const [time, price, traded, , deltas] of frames) {
    const continuous = time >= 92500 && time < 145700;
    for (const [level, flag, quantity] of deltas) {
      if (level === 0) continue;
      if (flag === 0) {
        if (continuous) asks.delete(level);
        bids.set(level, quantity);
      } else if (flag === 1) {
        if (continuous) bids.delete(level);
        asks.set(level, quantity);
      } else if (flag === 2) {
        bids.delete(level);
      } else if (flag === 3) {
        asks.delete(level);
      }
    }
    states.push({ time, price, traded, sealed: price === limit && asks.size === 0, bid1: bids.get(limit) || 0 });
  }
  const tradeIndexes = states.map((state, index) => (state.traded > 0 && state.time <= 150000 ? index : -1)).filter(index => index >= 0);
  if (!tradeIndexes.length) throw new Error('没有成交');
  const openIndex = tradeIndexes[0];
  const open = states[openIndex].price;

  // 最后一次封死、之后不再开板的起点：从后往前找，连续竞价段一直封死、所有成交都在涨停价
  let sealStart = -1;
  for (let index = states.length - 1; index >= 0; index--) {
    const state = states[index];
    if (state.time > 150000) continue;
    if (state.traded > 0 && state.price !== limit) break;
    if (state.time >= 93000 && state.time < 145700) {
      if (!state.sealed) break;
      sealStart = index;
    }
  }
  const closeState = [...states].reverse().find(state => state.time <= 150000 && state.traded > 0);
  if (sealStart < 0 || closeState.price !== limit) return { limit, open, sealedToClose: false };
  // 封死那一刻的那笔成交（封板帧本身或它之前最近的一笔）和它前一笔
  let sealTrade = sealStart;
  while (sealTrade > 0 && !(states[sealTrade].traded > 0)) sealTrade--;
  const before = tradeIndexes[tradeIndexes.indexOf(sealTrade) - 1];
  const beforePrice = before !== undefined ? states[before].price : null;

  // 连续竞价里第一次从 6% 以下突破到 6% 及以上
  let cross = -1;
  for (let k = 1; k < tradeIndexes.length; k++) {
    const index = tradeIndexes[k];
    if (states[index].time < 93000) continue;
    if (states[index].price >= crossLine && states[tradeIndexes[k - 1]].price < crossLine) {
      cross = index;
      break;
    }
  }
  const sealTime = states[sealStart].time;
  const lowBeforeSeal = Math.min(...tradeIndexes.filter(index => index >= openIndex && index <= sealStart).map(index => states[index].price));
  const info = {
    limit,
    open,
    sealedToClose: true,
    sealTime,
    crossTime: cross >= 0 ? states[cross].time : null,
    secondsCrossToSeal: cross >= 0 && cross <= sealStart ? seconds(sealTime) - seconds(states[cross].time) : null,
    beforePrice,
    sealBid1: states[sealStart].bid1,
    closeBid1: states.filter(state => state.time < 145700).at(-1).bid1,
    lowBeforeSeal,
  };
  info.caseA = info.secondsCrossToSeal !== null && info.secondsCrossToSeal <= CROSS_SECONDS;
  info.caseB = sealTime >= 93000 && beforePrice !== null && beforePrice < buyLine;
  info.caseC = open >= buyLine && open < limit && lowBeforeSeal >= open && sealTime <= QUICK_OPEN_SEAL;
  return info;
}

async function main(argv = process.argv.slice(2)) {
  const upload = !argv.includes('--no-upload');
  if (!configured()) throw new Error('没配置盘口数据（.env 的 PANKOU_*）');
  const picked = { A: [], B: [], C: [] };
  const failed = [];
  const counts = { 总数: 0, 有数据: 0, 封死到收盘: 0 };
  const distribution = [];
  for (const source of SOURCES) {
    const records = JSON.parse(fs.readFileSync(path.join(REVIEW_DIR, source.file), 'utf8'));
    for (const record of records) {
      counts.总数++;
      const buyDate = record.pnl?.buyDate;
      try {
        const pankou = buyDate ? await getPankou(record.code, buyDate) : null;
        if (!pankou) {
          failed.push(`${record.stockName} ${buyDate || record.date}：没有盘口数据`);
          continue;
        }
        counts.有数据++;
        const info = analyse(record, pankou);
        if (!info.sealedToClose) continue;
        counts.封死到收盘++;
        const base = pankou.previousClose;
        const quickSeal = {
          source: source.label,
          buyDate,
          previousClose: base / 1000,
          limitPrice: info.limit / 1000,
          openPct: pct(info.open, base),
          crossTime: info.crossTime ? clock(info.crossTime) : null,
          sealTime: clock(info.sealTime),
          secondsCrossToSeal: info.secondsCrossToSeal,
          beforeSealPct: info.beforePrice ? pct(info.beforePrice, base) : null,
          lowBeforeSealPct: pct(info.lowBeforeSeal, base),
          sealBid1: info.sealBid1,
          closeBid1: info.closeBid1,
        };
        distribution.push({ source: source.label, ...quickSeal, a: info.caseA, b: info.caseB, c: info.caseC });
        for (const key of ['A', 'B', 'C']) {
          if (info[`case${key}`]) picked[key].push({ ...record, quickSeal });
        }
      } catch (error) {
        failed.push(`${record.stockName} ${buyDate}：${error.message}`);
      }
    }
  }
  console.log(`来源 ${counts.总数} 条，有盘口数据 ${counts.有数据} 条，买入日封死到收盘（之后不开板）${counts.封死到收盘} 条`);
  for (const [key, name] of Object.entries(OUTPUTS)) {
    const list = picked[key].sort((left, right) => left.date.localeCompare(right.date));
    const bySource = SOURCES.map(source => `${source.label} ${list.filter(item => item.quickSeal.source === source.label).length}`).join('，');
    console.log(`${name}：${list.length} 条（${bySource}）`);
    fs.writeFileSync(path.join(REVIEW_DIR, name), `${JSON.stringify(list, null, 2)}\n`, 'utf8');
    if (upload && r2Client) await writeJson(`daily-review/${name}`, list, { allowShrink: true });
  }
  fs.writeFileSync(path.join(__dirname, 'reports', 'quick-seal-cases.detail.json'), `${JSON.stringify(distribution, null, 2)}\n`, 'utf8');
  if (failed.length) console.log(`!!! ${failed.length} 条没算：${failed.slice(0, 10).join('；')}${failed.length > 10 ? ' …' : ''}`);
  console.log(upload && r2Client ? '已写入本地并上传 R2' : '已写入本地（没上传）');
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(error => {
    console.error(`!!! ${error.message}`);
    process.exit(1);
  });
}

module.exports = { analyse };
