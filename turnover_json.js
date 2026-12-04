require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { r2Client, readJson, writeJson } = require('./r2-storage');
const { latestClosedTradeDay, updateLimitUpList } = require('./limit-up-list');
const { finishReviewFile, finishTodayFile } = require('./review-pipeline');
const { timeStep } = require('./step-timing');
const { Worker, healthyHosts } = require('./tdx_tick');

const DAILY_REVIEW_DIR = path.join(__dirname, 'daily-review');
const TEST_CASE_DIR = path.join(__dirname, 'test-cases');

function parseDate(dateString) {
  const value = String(dateString).trim();
  if (!/^\d{8}$/.test(value)) throw new Error(`日期必须是 YYYYMMDD: ${dateString}`);
  const date = new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8))));
  if (Number.isNaN(date.getTime())) throw new Error(`无效日期: ${dateString}`);
  return date;
}

function formatDate(date) {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}${String(date.getUTCDate()).padStart(2, '0')}`;
}

function addDays(date, days) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

// 北京时间的今天（UTC 零点表示）
function today() {
  const beijing = new Date(Date.now() + 8 * 3600_000);
  return new Date(Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate()));
}

async function loadJson(filename) {
  const isDailyReview = path.basename(filename) === '今日候选.json';
  const prefix = isDailyReview ? 'daily-review' : 'test-cases';
  let data;
  if (r2Client) {
    try {
      data = await readJson(`${prefix}/${path.basename(filename)}`);
    } catch (error) {
      if (error.name !== 'NoSuchKey' && error.$metadata?.httpStatusCode !== 404) throw error;
      return [];
    }
  } else {
    if (!fs.existsSync(filename)) return [];
    data = JSON.parse(fs.readFileSync(filename, 'utf8'));
  }
  if (!Array.isArray(data)) throw new Error('JSON 根节点必须是数组');
  return data;
}

function saveLocalJson(records, filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, filename);
}

async function saveJson(records, filename, { alsoLocal = false, allowShrink = false } = {}) {
  if (r2Client) {
    const prefix = path.basename(filename) === '今日候选.json' ? 'daily-review' : 'test-cases';
    await writeJson(`${prefix}/${path.basename(filename)}`, records, { allowShrink });
    if (alsoLocal) saveLocalJson(records, filename);
    return;
  }
  saveLocalJson(records, filename);
}

// 每日复盘页面读 daily-review/ 下的同名文件（带 npm run pnl 预计算的 pnl 字段），回测数据写在 test-cases/。
// 追加完回测数据后，把新记录合并进 daily-review/ 的同名文件：原有记录和 pnl 不动，只追加没有的。
// 配了 R2 时更新 R2，本地 daily-review/ 已有该文件时一并更新（npm run pnl 读本地）；没配 R2 时只写本地。
async function syncDailyReviewCopy(records, filename) {
  const name = path.basename(filename);
  const merge = existing => {
    const known = new Set(existing.map(item => `${item.marketCode}|${item.date}`));
    const added = records.filter(item => !known.has(`${item.marketCode}|${item.date}`));
    return { merged: existing.concat(added), added: added.length };
  };
  if (r2Client) {
    let existing = [];
    try {
      existing = await readJson(`daily-review/${name}`);
    } catch (error) {
      if (error.name !== 'NoSuchKey' && error.$metadata?.httpStatusCode !== 404) throw error;
    }
    if (!Array.isArray(existing)) throw new Error(`R2 daily-review/${name} 根节点不是数组，未同步`);
    const { merged, added } = merge(existing);
    if (added) await writeJson(`daily-review/${name}`, merged);
    console.log(`每日复盘 R2 daily-review/${name}：追加 ${added} 条，共 ${merged.length} 条`);
  }
  const localPath = path.join(DAILY_REVIEW_DIR, name);
  if (!r2Client || fs.existsSync(localPath)) {
    const existing = fs.existsSync(localPath) ? JSON.parse(fs.readFileSync(localPath, 'utf8')) : [];
    const { merged, added } = merge(existing);
    if (added) saveLocalJson(merged, localPath);
    console.log(`每日复盘本地 daily-review/${name}：追加 ${added} 条，共 ${merged.length} 条`);
  }
}

// 每日复盘页面的「连板股票」按回测日读 daily-review/连板股票.json：补上这些回测日（从全市场涨停名单生成），再更新 R2
async function syncChainStocks(records) {
  const dates = [...new Set(records.map(item => item.date).filter(Boolean))].sort();
  if (!dates.length) return;
  execFileSync(process.execPath, [path.join(__dirname, 'chain-stocks.js'), ...dates], { stdio: 'inherit' });
  const localPath = path.join(DAILY_REVIEW_DIR, '连板股票.json');
  if (r2Client && fs.existsSync(localPath)) {
    await writeJson('daily-review/连板股票.json', JSON.parse(fs.readFileSync(localPath, 'utf8')));
    console.log('连板股票已更新到 R2 daily-review/连板股票.json');
  }
}

async function run(startArgument, endArgument, { followUp = true, yes = false } = {}) {
  const startText = String(startArgument).trim();
  const endText = String(endArgument).trim();
  let startDate = parseDate(startText);
  let endDate = parseDate(endText);
  const currentDate = today();
  if (endDate > currentDate) {
    console.log(`指定结束日期 ${endText} 晚于今天，实际查询截止日期调整为 ${formatDate(currentDate)}。`);
    endDate = currentDate;
  }
  const filename = path.join(TEST_CASE_DIR, `一进二回测_${startText}_${endText}.json`);
  const storageTarget = r2Client
    ? `R2 对象 test-cases/${path.basename(filename)}`
    : `本地文件 ${filename}`;
  console.log(`>>> 数据存储位置: ${storageTarget}`);
  let records = await loadJson(filename);
  if (records.length) {
    const dates = records.filter(item => item.date).map(item => new Date(`${item.date}T00:00:00Z`));
    const lastDate = new Date(Math.max(...dates));
    startDate = new Date(Math.max(startDate.getTime(), addDays(lastDate, 1).getTime()));
    console.log(`检测到已有文件，最后日期为 ${lastDate.toISOString().slice(0, 10)}，将从 ${formatDate(startDate)} 继续。`);
  } else if (r2Client) {
    console.log(`R2 中未检测到对象 test-cases/${path.basename(filename)}，将创建该对象。`);
  } else {
    console.log(`本地未检测到同名 JSON，将创建文件: ${filename}`);
  }
  if (startDate > endDate) {
    console.log('已有数据已经覆盖指定日期范围，无需追加。');
    if (records.length) {
      await syncDailyReviewCopy(records, filename);
      await syncChainStocks(records);
      if (followUp) return finishReviewFile(startText, endText, { yes });
    }
    return [];
  }

  // 不再用问财问句：「T日10点30前达到过T日涨停价」被问财解析成 10:30 那一分钟的最高价，早盘触板后开板的票会漏掉。
  // 改由 yijiner-cases.js 用全市场涨停名单 + 逐笔成交判断，它在本地文件上追加，所以先把已有记录写到本地。
  if (records.length) saveLocalJson(records, filename);
  console.log('\n>>> 任务开始：yijiner-cases.js 按逐笔成交判断二板日 10:30 前是否在涨停价成交过');
  timeStep('逐笔判断新增样本', () => execFileSync(process.execPath, [path.join(__dirname, 'yijiner-cases.js'), '--start', startText, '--end', endText], { stdio: 'inherit' }));
  records = JSON.parse(fs.readFileSync(filename, 'utf8'));
  await saveJson(records, filename);
  console.log(`\n>>> 回测追加完成: ${filename}`);
  await syncDailyReviewCopy(records, filename);
  await syncChainStocks(records);
  return followUp ? finishReviewFile(startText, endText, { yes }) : [];
}

// 一字板二板（2026-12-04 用户要求加进今日候选，给二进三用，口径和 erjinsan-cases.js 的二板一致）：
// 当天全部成交（09:25 起、成交量 > 0）都在同一个价位，也就是收盘的涨停价。逐笔来自通达信。
async function oneWordBoards(candidates, date) {
  if (!candidates.length) return [];
  const worker = new Worker(await healthyHosts(), 0, 0.05);
  const kept = [];
  try {
    for (const item of candidates) {
      const ticks = (await worker.run(item.code, Number(date.replaceAll('-', '')))).filter(tick => tick.vol > 0 && tick.time >= '09:25');
      if (!ticks.length) throw new Error(`${item.name} ${date} 没有逐笔成交`);
      const close = ticks.at(-1).price;
      if (ticks.every(tick => Math.abs(tick.price - close) < 0.005)) kept.push(item);
    }
  } finally {
    worker.close();
  }
  return kept;
}

// 今日候选（2026-12-04 由「今日首板」改名）：最近一个已收盘交易日 T(X) 的首板，加上一字板二板。都要主板、非 ST。
//   首板：T(X) 收盘封死涨停、前一交易日没有封死涨停（和问财「涨停」同口径），boardCount = 1，给一进二用；
//   一字板二板：T(X) 和前一交易日都封死、再前一交易日没封，且 T(X) 全天成交都在涨停价，boardCount = 2、firstBoardDate = 首板日，给二进三用。
//   交易日按全市场涨停名单的日期算（个股中间停牌的不特殊处理）。
// 从 T(X) 15:00 到 T(X+1) 15:00 之前运行（含周末、节假日）都生成 T(X) 的名单；数据来自全市场涨停名单（同花顺涨停池）。
async function runTodayFirstBoard({ yes = false } = {}) {
  const { date } = await latestClosedTradeDay();
  const months = await timeStep('涨停名单', () => updateLimitUpList(date));
  const byDay = new Map();
  for (const item of Object.values(months).flat()) {
    if (!byDay.has(item.date)) byDay.set(item.date, new Map());
    byDay.get(item.date).set(item.code, item);
  }
  const days = [...byDay.keys()].sort();
  const index = days.indexOf(date);
  if (index < 1) throw new Error(`涨停名单里没有 ${date} 或它的前一交易日`);
  const previous = byDay.get(days[index - 1]);
  const dateString = date.replaceAll('-', '');
  const mainBoard = [...byDay.get(date).values()]
    .filter(item => /^(60|00)/.test(item.code) && !/ST/i.test(item.name))
    .sort((left, right) => left.code.localeCompare(right.code));
  const firstBoards = mainBoard.filter(item => !previous.has(item.code));
  const beforePrevious = index >= 2 ? byDay.get(days[index - 2]) : null;
  let secondBoards = [];
  if (beforePrevious) {
    const candidates = mainBoard.filter(item => previous.has(item.code) && !beforePrevious.has(item.code));
    try {
      secondBoards = await timeStep('一字板二板', () => oneWordBoards(candidates, date));
      console.log(`二板 ${candidates.length} 只，其中一字板 ${secondBoards.length} 只${secondBoards.length ? `：${secondBoards.map(item => item.name).join('、')}` : ''}`);
    } catch (error) {
      // 首板名单照常写；二板这次不加，退出码 1 让人知道
      console.error(`!!! 一字板二板没判断出来（${error.message}），今日候选这次只有首板。处理后重跑 npm run turnover -- --today`);
      process.exitCode = 1;
    }
  }
  const secondSet = new Set(secondBoards);
  // 一字板二板排在前面（2026-12-04 用户要求：复盘时先看二进三），后面是首板
  const records = [...secondBoards, ...firstBoards].map((item, position) => {
    const marketCode = `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`;
    const base = { id: `${position}-${dateString}-${marketCode}`, date, code: item.code, marketCode, stockName: item.name };
    return secondSet.has(item) ? { ...base, boardCount: 2, firstBoardDate: days[index - 1] } : { ...base, boardCount: 1 };
  });
  const filename = path.join(DAILY_REVIEW_DIR, '今日候选.json');
  await saveJson(records, filename, { alsoLocal: true, allowShrink: true });
  console.log(`>>> 今日候选（${date}）：${records.length} 只（首板 ${firstBoards.length}，一字板二板 ${secondBoards.length}），已覆盖 ${r2Client ? 'R2 daily-review/今日候选.json 和本地' : '本地'} ${path.relative(__dirname, filename)}`);
  // 页面的「连板股票」按日期读，今日候选这天也要有；失败不影响名单和后面的自由流通市值
  try {
    await timeStep('连板股票', () => syncChainStocks(records));
  } catch (error) {
    console.error(`今日候选名单已写好，但连板股票没更新：${error.message}。处理后运行 npm run chain-stocks -- ${date}`);
    process.exitCode = 1;
  }
  // 上面整体覆盖了文件，接着补上自由流通市值（问财）；失败时名单已经写好，只报错，退出码为 1
  try {
    timeStep('自由流通市值', () => execFileSync(process.execPath, [path.join(__dirname, 'free-float.js'), '--today', ...(r2Client ? ['--upload'] : [])], { stdio: 'inherit' }));
  } catch {
    // 只记警告、不算失败（2026-11-23 改）：收盘后不久问财常常还没有当天个别票的数据，后面一进二回测那步还会再查一次；
    // 以前这里退出码 1，软路由就被判失败，阿里云 22:30 整套重跑一遍。问财登录过期这种，换机器重跑也没用
    console.error('!!! 今日候选自由流通市值没补全（原因见上），一进二回测那步会再查一次；还缺就运行 npm run free-float -- --today --upload');
  }
  try {
    await finishTodayFile({ yes });
  } catch (error) {
    console.error(`今日候选名单已写好，但新闻判断失败：${error.message}。处理后重跑 npm run turnover -- --today`);
    process.exitCode = 1;
  }
}

// 用法: node turnover_json.js 起始 结束 [--only-cases] [--yes]
//   追加回测后接着跑小于 30 元、盈亏、新闻判断、写入每日复盘（见 review-pipeline.js）；--only-cases 只追加回测和同步
//   --yes：新闻判断要调用大模型超过 100 只时不询问
// 今日候选: node turnover_json.js --today
const flags = process.argv.slice(2).filter(argument => argument.startsWith('--'));
const [start, end] = process.argv.slice(2).filter(argument => !argument.startsWith('--'));
if (flags.includes('--today')) {
  runTodayFirstBoard({ yes: flags.includes('--yes') }).catch(error => {
    console.error(`今日候选生成失败: ${error.message}`);
    process.exitCode = 1;
  });
} else if (!start || !end) {
  console.error('用法: node turnover_json.js YYYYMMDD YYYYMMDD [--only-cases] [--yes]');
  console.error('今日候选: node turnover_json.js --today');
  process.exitCode = 1;
} else {
  run(start, end, { followUp: !flags.includes('--only-cases'), yes: flags.includes('--yes') })
    .then(failures => { if (failures.length) process.exitCode = 1; })
    .catch(error => { console.error(`输入或执行失败: ${error.message}`); process.exitCode = 1; });
}
