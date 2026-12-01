#!/usr/bin/env node
'use strict';

// 四连板及以上里，按复盘页「量能提示」找兑现点，挑出兑现点明显不合理的票（2026-12-01 用户要求）：
//   卖早：兑现点当天涨停，后一天还是涨停（提示之后还在连板）；
//   卖晚：兑现点前一天不是涨停（连板断了至少一天之后才提示）。
// 断板当天提示（前一天涨停、当天不涨停）和最后一板提示（当天涨停、后一天不涨停）算合理，不选；
// 断板当天提示、次日又涨停的反包也按「当天不涨停算合理」不选。
// 三板低开（三板开盘价低于二板收盘价，开盘涨幅 < 0%）的票不要（2026-12-02 用户要求），--keep-low-open 保留。
// 存成 daily-review/四连板及以上_兑现点不合理.json，给复盘页单独回测。
// 另外把图表上（首板后约一个月）一直没触发兑现点的票存成 daily-review/四连板及以上_没有兑现点.json（2026-12-02 用户要求），
// 不看三板是否低开；加 noVolumeExit（首板后图表上有几根 K 线、最后一根的日期、ongoing＝首板到现在还不满一个月，后面还可能触发）。
// 注意：/api/kline 最多留首板后 30 根，但同花顺接口只给到首板日之后一个月，实际是 16–22 根。
// 兑现点＝复盘页默认设置（量能提示开、「一二板放量按基数」开、倍数 1.8，2026-12-01 起的默认）下，从三板起第一根触发的 K 线：
//   一二板放量的票（首板量 ≥ 首板前最大量 × 0.8 用首板量当基数；只有二板达到时用首板、二板平均量）：当天量 ≥ 基数 × 倍数；
//   其余的票：当天量 ÷ 此前最大量 ≥ 门槛，此前最大量＝图表已加载 K 线（同花顺接口一次约 350 根，复盘页只显示到首板后约一个月，16–22 根）里
//   当天之前的最大成交量；门槛默认 0.8，一二板较大量是首板前最大量的 0.6–1.0 倍时提到 1.0。
//   和 public/replay.html 的 volumeRiskContext 一致。--no-early-base 相当于页面上关掉「一二板放量按基数」。
// 涨停＝收盘封死（同花顺涨停池 / 问财口径，limit-up-list.js 的 createSealedChecker），不是「收盘价等于涨停价」。
// 记录原样复制四连板及以上的字段，另加 volumeExit（兑现点日期、第几板后、触发规则、量比、门槛、前一天/当天/后一天是否涨停、卖早还是卖晚）。
// 用法: npm run four-board-volume-exit -- [--base-multiple 1.8] [--no-early-base] [--keep-low-open] [--no-upload] [--source 四连板及以上.json 的路径]

const fs = require('fs');
const path = require('path');
const { fetchThsKlineData, processThsValues } = require('./server');
const { r2Client, writeJson } = require('./r2-storage');
const { createSealedChecker } = require('./limit-up-list');

const REVIEW_DIR = path.join(__dirname, 'daily-review');
const SOURCE_FILE = path.join(REVIEW_DIR, '四连板及以上.json');
const OUTPUT_NAME = '四连板及以上_兑现点不合理.json';
const NO_EXIT_OUTPUT_NAME = '四连板及以上_没有兑现点.json';
// 和 public/replay.html 的常量、/api/kline 的窗口保持一致
const VOLUME_RISK_GLOBAL = 0.8;
const VOLUME_RISK_RAISED = 1.0;
const VOLUME_RISK_RAISE_FROM = 0.6;
const VOLUME_RISK_BASE_SHARE = 0.8;
const VOLUME_RISK_BASE_MULTIPLE_DEFAULT = 1.8;
const REPLAY_BEFORE_COUNT = 500;
const REPLAY_AFTER_COUNT = 30;

function parseArgs(argv) {
  const options = { upload: true, workers: 4, source: SOURCE_FILE, earlyBase: true, baseMultiple: VOLUME_RISK_BASE_MULTIPLE_DEFAULT };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--no-upload') options.upload = false;
    else if (argument === '--no-early-base') options.earlyBase = false;
    else if (argument === '--keep-low-open') options.keepLowOpen = true;
    else if (argument === '--base-multiple') options.baseMultiple = Number(argv[++index]);
    else if (argument === '--source') options.source = path.resolve(argv[++index] || '');
    else if (argument === '--workers') options.workers = Number(argv[++index]);
    else if (argument === '--help' || argument === '-h') options.help = true;
    else throw new Error(`未知参数 ${argument}`);
  }
  if (!(options.baseMultiple > 0)) throw new Error('--base-multiple 要是正数');
  return options;
}

// 复盘页图表上的 K 线：和 /api/kline 一样截到首板前 500 根、首板后 30 根（接口只给到首板后一个月，实际到不了 30 根）
async function replayBars(item) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const all = processThsValues(await fetchThsKlineData(item.code, item.date));
      const target = all.findIndex(bar => bar.date >= item.date);
      if (target < 0 || all[target].date !== item.date) throw new Error('K 线里没有首板');
      return all.slice(Math.max(0, target - REPLAY_BEFORE_COUNT), Math.min(all.length, target + REPLAY_AFTER_COUNT + 1));
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

// 兑现点：从三板（首板后第 2 根）起第一根触发的 K 线；加载的 K 线里没有就返回 null
function findVolumeExit(bars, date, { earlyBase = true, baseMultiple = VOLUME_RISK_BASE_MULTIPLE_DEFAULT } = {}) {
  const volumes = bars.map(bar => Number(bar.volume) || 0);
  const signal = bars.findIndex(bar => bar.date === date);
  if (signal < 1) throw new Error('首板前没有 K 线');
  let preSignalMax = 0;
  for (let k = 0; k < signal; k++) preSignalMax = Math.max(preSignalMax, volumes[k]);
  const early = Math.max(volumes[signal], signal + 1 < volumes.length ? volumes[signal + 1] : 0);
  const earlyShare = preSignalMax > 0 && early > 0 ? early / preSignalMax : NaN;
  const factor = earlyShare >= VOLUME_RISK_RAISE_FROM && earlyShare <= 1 ? VOLUME_RISK_RAISED : VOLUME_RISK_GLOBAL;
  // 一二板放量的票按基数 × 倍数（页面上的 byEarly）
  let baseVolume = NaN;
  let baseLabel = '';
  if (earlyBase && preSignalMax > 0) {
    const limit = preSignalMax * VOLUME_RISK_BASE_SHARE;
    if (volumes[signal] >= limit) {
      baseVolume = volumes[signal];
      baseLabel = '首板';
    } else if (signal + 1 < volumes.length && volumes[signal + 1] >= limit) {
      baseVolume = (volumes[signal] + volumes[signal + 1]) / 2;
      baseLabel = '一二板均量';
    }
  }
  const byEarly = baseVolume > 0;
  let priorMax = 0;
  for (let k = 0; k < signal + 2 && k < volumes.length; k++) priorMax = Math.max(priorMax, volumes[k]);
  for (let index = signal + 2; index < volumes.length; index++) {
    const ratio = byEarly ? volumes[index] / baseVolume : (priorMax > 0 ? volumes[index] / priorMax : NaN);
    if (ratio >= (byEarly ? baseMultiple : factor)) {
      return {
        index,
        date: bars[index].date,
        dayAfterFirstBoard: index - signal,
        rule: byEarly ? `${baseLabel}基数` : '此前最大量',
        ratio: Number(ratio.toFixed(3)),
        factor: byEarly ? baseMultiple : factor,
        earlyShare: Number.isFinite(earlyShare) ? Number(earlyShare.toFixed(3)) : null,
        prevDate: bars[index - 1].date,
        nextDate: index + 1 < bars.length ? bars[index + 1].date : null,
      };
    }
    priorMax = Math.max(priorMax, volumes[index]);
  }
  return null;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log('用法: npm run four-board-volume-exit -- [--base-multiple 1.8] [--no-early-base] [--no-upload] [--source 四连板及以上.json 的路径]');
    return;
  }
  const source = JSON.parse(fs.readFileSync(options.source, 'utf8'));
  const isSealed = createSealedChecker();
  const results = new Map();
  const failed = [];
  let noExit = 0;
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  // 和 fetchThsKlineData 的 end_time 一样：首板日期的下个月同一天
  const oneMonthAfter = date => {
    const [year, month, day] = date.split('-').map(Number);
    return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
  };
  const noExitInfo = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: options.workers }, async () => {
    while (next < source.length) {
      const item = source[next++];
      try {
        const bars = await replayBars(item);
        const exit = findVolumeExit(bars, item.date, options);
        if (!exit) {
          noExit++;
          const barsAfter = bars.length - 1 - bars.findIndex(bar => bar.date === item.date);
          noExitInfo.set(item.id, { barsAfterFirstBoard: barsAfter, lastDate: bars[bars.length - 1].date, ongoing: oneMonthAfter(item.date) > today });
          continue;
        }
        const prevSealed = await isSealed(item.code, exit.prevDate);
        const nextSealed = exit.nextDate ? await isSealed(item.code, exit.nextDate) : null;
        const daySealed = await isSealed(item.code, exit.date);
        const match = [];
        if (daySealed === true && nextSealed === true) match.push('卖早');
        if (prevSealed === false) match.push('卖晚');
        // 三板开盘涨幅：三板开盘价相对二板收盘价（同一份前复权日 K，可以直接比）
        const signal = bars.findIndex(bar => bar.date === item.date);
        const secondClose = Number(bars[signal + 1]?.close);
        const thirdOpen = Number(bars[signal + 2]?.open);
        const thirdBoardOpenPct = secondClose > 0 && thirdOpen > 0 ? Number(((thirdOpen / secondClose - 1) * 100).toFixed(2)) : null;
        const { index, ...rest } = exit;
        results.set(item.id, { ...rest, prevSealed, daySealed, nextSealed, thirdBoardOpenPct, match });
      } catch (error) {
        failed.push(`${item.stockName}(${item.date}): ${error.message}`);
      }
    }
  }));
  const withExit = [...results.values()];
  const unknown = withExit.filter(exit => !exit.match.length && (exit.prevSealed === null || exit.daySealed === null || (exit.nextDate && exit.nextSealed === null)));
  const lowOpen = exit => !options.keepLowOpen && exit.thirdBoardOpenPct !== null && exit.thirdBoardOpenPct < 0;
  const droppedLowOpen = withExit.filter(exit => exit.match.length && lowOpen(exit)).length;
  const picked = source
    .filter(item => results.get(item.id)?.match.length && !lowOpen(results.get(item.id)))
    .map(item => ({ ...item, volumeExit: results.get(item.id) }));
  const count = label => picked.filter(item => item.volumeExit.match.includes(label)).length;
  console.log(`四连板及以上 ${source.length} 条：有兑现点 ${withExit.length} 条，图表上（首板后约一个月）没触发 ${noExit} 条`);
  console.log(`规则：${options.earlyBase ? `一二板放量按基数 × ${options.baseMultiple}，其余按此前最大量` : '全部按此前最大量'}；按基数触发 ${withExit.filter(exit => exit.rule !== '此前最大量').length} 条`);
  console.log(`选中 ${picked.length} 条（卖早 ${count('卖早')}，卖晚 ${count('卖晚')}）${options.keepLowOpen ? '' : `；另有 ${droppedLowOpen} 条三板低开的已去掉`}`);
  const noNext = withExit.filter(exit => !exit.nextDate).length;
  if (noNext) console.log(`兑现点是最后一根、还没有次日的 ${noNext} 条（卖早判断不了）`);
  if (unknown.length) console.log(`!!! ${unknown.length} 条涨停名单查不到，没法判断，没选入`);
  if (failed.length) console.log(`!!! ${failed.length} 条 K 线没取到：${failed.join('；')}`);
  if (failed.length > source.length * 0.05) throw new Error('K 线失败超过 5%，没写入');
  fs.writeFileSync(path.join(REVIEW_DIR, OUTPUT_NAME), `${JSON.stringify(picked, null, 2)}\n`, 'utf8');
  console.log(`已写入 daily-review/${OUTPUT_NAME}`);
  const withoutExit = source
    .filter(item => noExitInfo.has(item.id))
    .map(item => ({ ...item, noVolumeExit: noExitInfo.get(item.id) }));
  fs.writeFileSync(path.join(REVIEW_DIR, NO_EXIT_OUTPUT_NAME), `${JSON.stringify(withoutExit, null, 2)}
`, 'utf8');
  console.log(`已写入 daily-review/${NO_EXIT_OUTPUT_NAME}：${withoutExit.length} 条（其中首板到现在不满一个月、还可能触发的 ${withoutExit.filter(item => item.noVolumeExit.ongoing).length} 条）`);
  if (options.upload && r2Client) {
    await writeJson(`daily-review/${OUTPUT_NAME}`, picked, { allowShrink: true });
    console.log(`已上传 R2 daily-review/${OUTPUT_NAME}`);
    await writeJson(`daily-review/${NO_EXIT_OUTPUT_NAME}`, withoutExit, { allowShrink: true });
    console.log(`已上传 R2 daily-review/${NO_EXIT_OUTPUT_NAME}`);
  }
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(error => {
    console.error(`!!! ${error.message}`);
    process.exit(1);
  });
}

module.exports = { main, findVolumeExit };
