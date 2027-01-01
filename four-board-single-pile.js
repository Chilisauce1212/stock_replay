#!/usr/bin/env node
'use strict';

// 四连板及以上里，首板前只有一个吸筹量堆的票（2027-01-01 用户要求）。两种情况都选：
//   前方没有：首板前图表上一共就这一个量堆，是吸筹；
//   兑现后：最后一个兑现量堆之后，只有一个吸筹量堆（更早的量堆不管）。
// 也就是：离首板最近的量堆是吸筹，它前面要么没有量堆，要么紧挨着的是兑现量堆。
// 量堆识别和分类用 public/volume-pile.js 的默认参数，只看首板之前的 K 线（同花顺接口一次约 350 根），和复盘页默认设置一致；
// 页面上改过量堆参数的话，看到的会和这里不同。
// 存成 daily-review/四连板及以上_单个吸筹量堆.json：原样复制四连板及以上的字段，另加 singlePile（情况、这个吸筹量堆、前一个兑现量堆、到首板隔几根 K 线）。
// 用法: npm run four-board-single-pile -- [--no-upload] [--workers 4]

const fs = require('fs');
const path = require('path');
const { fetchThsKlineData, processThsValues } = require('./server');
const { r2Client, writeJson } = require('./r2-storage');
const { computeVolumePiles, barsBeforeSignal, DEFAULT_SETTINGS } = require('./public/volume-pile');

const REVIEW_DIR = path.join(__dirname, 'daily-review');
const OUTPUT_NAME = '四连板及以上_单个吸筹量堆.json';
const REPLAY_BEFORE_COUNT = 500; // 和 /api/kline 一致

async function barsBefore(item) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const all = processThsValues(await fetchThsKlineData(item.code, item.date));
      const target = all.findIndex(bar => bar.date === item.date);
      if (target < 0) throw new Error('K 线里没有首板');
      return barsBeforeSignal(all.slice(Math.max(0, target - REPLAY_BEFORE_COUNT), target + 1), item.date);
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

// 离首板最近的量堆是吸筹、前面没有量堆或紧挨着的是兑现量堆才返回，否则 null
function singlePile(bars) {
  const { piles } = computeVolumePiles(bars, DEFAULT_SETTINGS);
  const isProfit = pile => pile.kind === 'profit-taking';
  const last = piles[piles.length - 1];
  const previous = piles[piles.length - 2];
  if (!last || isProfit(last) || (previous && !isProfit(previous))) return null;
  const brief = pile => ({ startDate: pile.startDate, endDate: pile.endDate, durationDays: pile.durationDays, peakDate: pile.peakDate, centerPrice: Number(Number(pile.centerPrice).toFixed(3)) });
  return {
    situation: previous ? '兑现后' : '前方没有',
    pile: brief(last),
    ...(previous ? { previousProfitPile: brief(previous) } : {}),
    pileCount: piles.length,
    barsToFirstBoard: bars.length - 1 - bars.findIndex(bar => String(bar.date).slice(0, 10) === last.endDate),
    historyBars: bars.length,
  };
}

async function main(argv = process.argv.slice(2)) {
  const upload = !argv.includes('--no-upload');
  const workers = Number(argv[argv.indexOf('--workers') + 1]) > 0 && argv.includes('--workers') ? Number(argv[argv.indexOf('--workers') + 1]) : 4;
  const source = JSON.parse(fs.readFileSync(path.join(REVIEW_DIR, '四连板及以上.json'), 'utf8'));
  const found = new Map();
  const failed = [];
  let next = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < source.length) {
      const item = source[next++];
      try {
        const result = singlePile(await barsBefore(item));
        if (result) found.set(item.id, result);
      } catch (error) {
        failed.push(`${item.stockName}(${item.date}): ${error.message}`);
      }
    }
  }));
  const picked = source.filter(item => found.has(item.id)).map(item => ({ ...item, singlePile: found.get(item.id) }));
  const count = situation => picked.filter(item => item.singlePile.situation === situation).length;
  console.log(`四连板及以上 ${source.length} 条：选中 ${picked.length} 条（前方没有 ${count('前方没有')}，兑现后 ${count('兑现后')}）`);
  if (failed.length) console.log(`!!! ${failed.length} 条 K 线没取到：${failed.join('；')}`);
  if (failed.length > source.length * 0.05) throw new Error('K 线失败超过 5%，没写入');
  fs.writeFileSync(path.join(REVIEW_DIR, OUTPUT_NAME), `${JSON.stringify(picked, null, 2)}\n`, 'utf8');
  console.log(`已写入 daily-review/${OUTPUT_NAME}`);
  if (upload && r2Client) {
    await writeJson(`daily-review/${OUTPUT_NAME}`, picked, { allowShrink: true });
    console.log(`已上传 R2 daily-review/${OUTPUT_NAME}`);
  }
}

module.exports = { singlePile };

if (require.main === module) main().then(() => process.exit(process.exitCode || 0)).catch(error => {
  console.error(`生成失败: ${error.message}`);
  process.exit(1);
});
