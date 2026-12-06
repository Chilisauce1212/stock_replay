#!/usr/bin/env node
'use strict';

// 买点规则回测（2026-12-06 用户要求）：比较「冲到 +8% 直接扫板」和「卖一到涨停价的卖单总额 < 1000 / 2000 / 3000 万时挂涨停价」。
// 样本：daily-review 的一进二回测 2024 / 2025 / 2026（二板日 10:30 前摸到过涨停价、非一字；样本本身漏掉了冲到 8% 却没摸到涨停的票，
//   所以「8% 扫板」会被高估，见 NPM_COMMANDS.md 第 36 节）。数据：买入日盘口快照（pankou.js，约 3 秒一帧、最多 20 档，只取报价簿）。
// 规则（只看连续竞价 9:30:00 起到 10:30:59 的信号；9:25 开盘已到 8% 的，信号记在 9:25、最早 9:30 成交）：
//   S8：最新价第一次 ≥ 昨收 × 1.08
//   T1000 / T2000 / T3000：还没封死（卖盘不空），且卖一到涨停价的卖单总额（每档价格 × 手数 × 100）< 阈值。
//     盘口最多 20 档，只有涨停价已经在显示的卖盘里（或卖盘不到 20 档，说明这就是全部）时总额才算得出来，算不出来就不触发。
// 执行：信号帧时间 + 5 秒（2 秒准备 + 3 秒一帧）之后的第一帧，用那一帧的盘口，挂涨停价买 ORDER_AMOUNT 元：
//   按卖一往上逐档吃到涨停价；吃不完的部分在涨停价排队。没吃到卖单（已经封死）或吃不完时，
//   排队的部分假设在之后开板（出现低于涨停价的成交）时按涨停价成交（逆向选择：封住不开的买不到，开板的反而买到）。
// 结果：当天收盘是否封死；卖出按样本已有的 pnl.sellPrice（按 REVIEW_PNL_RULES.md 算的，原本按涨停价买入），收益 = 卖出价 ÷ 实际均价 − 1。
// 用法: node buy-rule-backtest.js [--amount 100000] [--delay 5] [--until 103059]
//   明细写 reports/buy-rule-backtest.json，汇总打印出来。

require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { getPankou, configured } = require('./pankou');

const REVIEW_DIR = path.join(__dirname, 'daily-review');
const RULES = [
  { key: 'S8', label: '冲到 8% 扫板' },
  { key: 'T1000', label: '卖单总额 < 1000 万', threshold: 1e7 },
  { key: 'T2000', label: '卖单总额 < 2000 万', threshold: 2e7 },
  { key: 'T3000', label: '卖单总额 < 3000 万', threshold: 3e7 },
];

function parseArgs(argv) {
  const options = { amount: 100000, delay: 5, until: 103059 };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--amount') options.amount = Number(argv[++index]);
    else if (argument === '--delay') options.delay = Number(argv[++index]);
    else if (argument === '--until') options.until = Number(argv[++index]);
    else throw new Error(`未知参数 ${argument}`);
  }
  return options;
}

const seconds = time => Math.floor(time / 10000) * 3600 + Math.floor(time / 100) % 100 * 60 + time % 100;
const clock = time => `${String(Math.floor(time / 10000)).padStart(2, '0')}:${String(Math.floor(time / 100) % 100).padStart(2, '0')}:${String(time % 100).padStart(2, '0')}`;

// 逐帧累积盘口，返回每帧的 { time, price, traded, asks（[价, 手]，从低到高）, askCount }
function replayBook(frames) {
  const bids = new Map();
  const asks = new Map();
  const states = [];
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
    states.push({ time, price, traded, asks: [...asks].sort((left, right) => left[0] - right[0]) });
  }
  return states;
}

// 卖一到涨停价的卖单总额（元）；算不出来（涨停价不在显示的 20 档里）返回 null
function askAmountToLimit(asks, limit) {
  if (!asks.length) return 0;
  const reachesLimit = asks[asks.length - 1][0] >= limit || asks.length < 20;
  if (!reachesLimit) return null;
  return asks.filter(([level]) => level <= limit).reduce((sum, [level, quantity]) => sum + level / 1000 * quantity * 100, 0);
}

function simulate(record, pankou, options) {
  const base = pankou.previousClose;
  const limit = Math.round(base * (1 + (/ST/i.test(record.stockName) ? 0.05 : 0.1)) / 10) * 10;
  const states = replayBook(pankou.frames);
  const tradeStates = states.filter(state => state.traded > 0 && state.time <= 150000);
  const closeTrade = tradeStates.at(-1);
  const beforeClose = states.filter(state => state.time < 145700).at(-1);
  const sealedAtClose = Boolean(closeTrade && closeTrade.price === limit && beforeClose && !beforeClose.asks.length);
  const sellPrice = record.pnl?.sellPrice;
  const results = {};
  for (const rule of RULES) {
    let signal = null;
    for (const state of states) {
      if (state.time < 92500 || state.time > options.until) continue;
      if (state.time >= 113000 && state.time < 130000) continue;
      if (rule.key === 'S8') {
        if (state.price >= base * 1.08 && (state.time >= 93000 || state.traded > 0)) {
          signal = state;
          break;
        }
      } else if (state.time >= 93000 && state.asks.length) {
        const amount = askAmountToLimit(state.asks, limit);
        if (amount !== null && amount < rule.threshold) {
          signal = state;
          break;
        }
      }
    }
    if (!signal) {
      results[rule.key] = { triggered: false };
      continue;
    }
    // 下单时刻：信号 + delay 秒，且不早于 9:30（9:25–9:30 不能成交）
    const orderAt = Math.max(seconds(signal.time) + options.delay, seconds(93000));
    const execIndex = states.findIndex(state => seconds(state.time) >= orderAt);
    const exec = execIndex >= 0 ? states[execIndex] : null;
    let filledAmount = 0;
    let filledHands = 0;
    if (exec) {
      for (const [level, quantity] of exec.asks) {
        if (level > limit) break;
        const price = level / 1000;
        const room = options.amount - filledAmount;
        if (room <= 0) break;
        const hands = Math.min(quantity, Math.floor(room / (price * 100)));
        if (hands <= 0) break;
        filledHands += hands;
        filledAmount += hands * price * 100;
      }
    }
    const immediate = filledAmount >= options.amount * 0.5 ? 'full' : filledAmount > 0 ? 'partial' : 'none';
    // 没吃完的部分在涨停价排队，之后开板就成交
    const opensLater = exec ? states.slice(execIndex + 1).some(state => state.traded > 0 && state.time <= 150000 && state.price < limit) : false;
    // 剩下不够一手的零头不算排队
    const remainder = options.amount - filledAmount;
    const queuedAmount = remainder >= limit / 1000 * 100 ? remainder : 0;
    const queuedFilled = queuedAmount > 0 && opensLater;
    const limitPrice = limit / 1000;
    const totalAmount = filledAmount + (queuedFilled ? queuedAmount : 0);
    const totalHands = filledHands + (queuedFilled ? queuedAmount / (limitPrice * 100) : 0);
    const average = totalHands > 0 ? totalAmount / totalHands / 100 : null;
    results[rule.key] = {
      triggered: true,
      signalTime: clock(signal.time),
      signalPct: Number(((signal.price / base - 1) * 100).toFixed(2)),
      execTime: exec ? clock(exec.time) : null,
      immediate,
      filledAmount: Math.round(filledAmount),
      queuedFilled,
      bought: totalAmount > 0,
      average: average ? Number(average.toFixed(3)) : null,
      returnPct: average && sellPrice ? Number(((sellPrice / average - 1) * 100).toFixed(2)) : null,
    };
  }
  return {
    limit: limit / 1000,
    sealedAtClose,
    sampleReturnPct: sellPrice && record.pnl?.buyPrice ? Number(((sellPrice / record.pnl.buyPrice - 1) * 100).toFixed(2)) : null,
    rules: results,
  };
}

const mean = list => (list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : NaN);
const median = list => {
  if (!list.length) return NaN;
  const sorted = [...list].sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const fmt = value => (Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${value.toFixed(2)}%` : '--');
const share = (part, whole) => (whole ? `${(part / whole * 100).toFixed(0)}%` : '--');

function summarize(rows, title) {
  console.log(`\n=== ${title}：样本 ${rows.length} 条，当天收盘封住 ${share(rows.filter(row => row.sealedAtClose).length, rows.length)}，样本原本（首次摸涨停买）收益均值 ${fmt(mean(rows.map(row => row.sampleReturnPct).filter(Number.isFinite)))}`);
  console.log('规则 | 触发 | 立即买到 | 排队、开板才买到 | 没买到 | 买到的当天封住 | 买到的收益 均值 / 中位 | 立即买到的收益均值 | 开板才买到的收益均值 | 没买到的票（样本收益）均值');
  for (const rule of RULES) {
    const triggered = rows.filter(row => row.rules[rule.key].triggered);
    const immediate = triggered.filter(row => row.rules[rule.key].filledAmount > 0);
    const queuedOnly = triggered.filter(row => row.rules[rule.key].filledAmount === 0 && row.rules[rule.key].queuedFilled);
    const bought = triggered.filter(row => row.rules[rule.key].bought);
    const missed = triggered.filter(row => !row.rules[rule.key].bought);
    const returns = bought.map(row => row.rules[rule.key].returnPct).filter(Number.isFinite);
    console.log([
      rule.label,
      `${triggered.length}（${share(triggered.length, rows.length)}）`,
      `${immediate.length}（${share(immediate.length, triggered.length)}）`,
      `${queuedOnly.length}（${share(queuedOnly.length, triggered.length)}）`,
      `${missed.length}（${share(missed.length, triggered.length)}）`,
      share(bought.filter(row => row.sealedAtClose).length, bought.length),
      `${fmt(mean(returns))} / ${fmt(median(returns))}`,
      fmt(mean(immediate.map(row => row.rules[rule.key].returnPct).filter(Number.isFinite))),
      fmt(mean(queuedOnly.map(row => row.rules[rule.key].returnPct).filter(Number.isFinite))),
      fmt(mean(missed.map(row => row.sampleReturnPct).filter(Number.isFinite))),
    ].join(' | '));
  }
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (!configured()) throw new Error('没配置盘口数据（.env 的 PANKOU_*）');
  const files = fs.readdirSync(REVIEW_DIR).filter(file => /^一进二回测_\d{8}_\d{8}\.json$/.test(file)).sort();
  const rows = [];
  const failed = [];
  let done = 0;
  const startedAt = Date.now();
  for (const file of files) {
    const records = JSON.parse(fs.readFileSync(path.join(REVIEW_DIR, file), 'utf8'));
    for (const record of records) {
      done++;
      const buyDate = record.pnl?.buyDate;
      if (!buyDate || !record.pnl?.sellPrice) {
        failed.push(`${record.stockName} ${record.date}：没有盈亏`);
        continue;
      }
      try {
        const pankou = await getPankou(record.code, buyDate, { withQueue: false });
        if (!pankou) {
          failed.push(`${record.stockName} ${buyDate}：没有盘口数据`);
          continue;
        }
        rows.push({ year: buyDate.slice(0, 4), code: record.code, name: record.stockName, date: record.date, buyDate, ...simulate(record, pankou, options) });
      } catch (error) {
        failed.push(`${record.stockName} ${buyDate}：${error.message}`);
      }
      if (done % 200 === 0) console.log(`  进度 ${done}，用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒`);
    }
  }
  fs.writeFileSync(path.join(__dirname, 'reports', 'buy-rule-backtest.json'), `${JSON.stringify({ options, rows, failed }, null, 1)}\n`, 'utf8');
  console.log(`\n买入 ${options.amount} 元，信号后 ${options.delay} 秒下单，信号截止 ${clock(options.until)}；算了 ${rows.length} 条，没算 ${failed.length} 条`);
  summarize(rows, '全部');
  for (const year of [...new Set(rows.map(row => row.year))].sort()) summarize(rows.filter(row => row.year === year), year);
  if (failed.length) console.log(`\n没算的：${failed.slice(0, 10).join('；')}${failed.length > 10 ? ' …' : ''}`);
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch(error => {
    console.error(`!!! ${error.message}`);
    process.exit(1);
  });
}

module.exports = { simulate, askAmountToLimit };
