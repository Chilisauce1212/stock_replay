#!/usr/bin/env node
'use strict';

// 东财逐笔成交归档（2026-12-16 用户要求：复盘的分时回放要能看真实逐笔，由 stock_replay 自己取，不放进量化的 quant-hq）。
// 盘口数据（pankou.js）约 3 秒一帧，看不到每一笔；东财 App 的历史逐笔有成交时间（到秒）、价、量（手）、主动买卖方向、同秒序号。
// 历史接口只能取最近一个交易日、约次日 8:40 清掉，所以只能从开始跑的那天起每天攒，过去的补不回来。
//
// 每个交易日 16:00 起取一轮（用户 2026-12-16 定；新闻的取数和分析仍在 21:00 的每日更新里）：
//   先把当天的涨停名单取下来（limit-up-list.js 的 updateLimitUpList），再只取一进二、二进三回测涉及的票，不含北交所：
//   - 一进二买入日：前一天全部首板；二进三买入日：前一天全部二板。当天要买的回测记录 21:00 的每日更新才生成，
//     16:00 时还没有，所以取它们所在的候选池（回测按规则从这里面挑，能保证都在里面）；
//   - 一进二、二进三回测里买入日在今天之前、还没卖掉的（没有盈亏、盈亏还是「仍未断板」或卖出日不早于今天），今天可能是卖出日。
// 取数用 em-ticks.py（东财 SDK，Python）；取完用通达信分笔的全天成交量核对，比例在 0.99–1.01 记为完整。
// 结果：reports/em-ticks/<日期>/<6位代码>.csv.gz，索引 reports/em-ticks/<日期>/_archive.json（每只：原因、笔数、量、通达信量、是否完整、失败原因）。
//
// 用法: node em-ticks.js [--date YYYY-MM-DD] [--codes 600376,000572] [--retry]   取一次（默认取涨停名单里最新的一天）
//       node em-ticks.js --loop   常驻（autostart 的 stock-ticks）：每 5 分钟看一次；交易日 16:00 起先更新涨停名单再取；
//                                 没取完整的隔 5 分钟再试（一天最多 3 轮）；早上 8:30 前补前一个交易日没取完的
//   --retry：已经取过、完整的不再取；没取到或不完整的再取一次（默认也是这样，加了只是让日志说明是重试）
// 只在「这一天 15:30 到下一个工作日 8:30」之间取，别的时候服务器上已经是另一天的数据了。
require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { readLimitUpMonths, updateLimitUpList } = require('./limit-up-list');
const { makeTagger, buildDays } = require('./stock-pick');

const ROOT = __dirname;
const OUT_ROOT = path.join(ROOT, 'reports', 'em-ticks');
const PYTHON = process.env.PYTHON || 'python';
const LOOP_MS = 5 * 60_000;
const START_AFTER = '16:00';
const HOLDING_LOOKBACK_DAYS = 25; // 往前看这么多个交易日的回测记录找还没卖的
const MORNING_DEADLINE = '08:30';
const COMPLETE_MIN = 0.99;
const COMPLETE_MAX = 1.01;

const beijingNow = () => new Date(Date.now() + 8 * 3600_000);
const beijingDate = () => beijingNow().toISOString().slice(0, 10);
const beijingClock = () => beijingNow().toISOString().slice(11, 16);
const log = message => console.log(`[${beijingNow().toISOString().slice(0, 19).replace('T', ' ')}] ${message}`);
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

function parseArgs(argv) {
  const options = { date: '', codes: [], loop: false, retry: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--date') options.date = String(argv[++index] || '');
    else if (argument === '--codes') options.codes = String(argv[++index] || '').split(',').map(code => code.trim()).filter(Boolean);
    else if (argument === '--loop') options.loop = true;
    else if (argument === '--retry') options.retry = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else throw new Error(`未知参数 ${argument}`);
  }
  return options;
}

// 下一个工作日（不管节假日：节假日服务器上还是这一天的数据，多给一点窗口没关系）
function nextWeekday(date) {
  const day = new Date(`${date}T00:00:00Z`);
  do day.setUTCDate(day.getUTCDate() + 1); while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  return day.toISOString().slice(0, 10);
}

// 这一天的数据现在还能不能取：这天 15:30 以后、下一个工作日 8:30 以前
function inWindow(date) {
  const today = beijingDate();
  const clock = beijingClock();
  if (today === date) return clock >= '15:30';
  return today < nextWeekday(date) || (today === nextWeekday(date) && clock < MORNING_DEADLINE);
}

const marketOf = code => (/^[69]/.test(code) ? 'SH' : 'SZ');
const isBeijingExchange = code => /^(4|8|92)/.test(code);

// 这一天要取的票和原因：一进二 / 二进三的买入日候选池，加上回测里还没卖掉的
function targetsOf(date) {
  const { byDay, days } = buildDays(readLimitUpMonths(), makeTagger());
  const index = days.indexOf(date);
  if (index < 1) throw new Error(`涨停名单里没有 ${date} 或它的前一天`);
  const previous = days[index - 1];
  const since = days[Math.max(0, index - HOLDING_LOOKBACK_DAYS)];
  const targets = new Map(); // 代码 → 原因列表
  const add = (code, reason) => {
    if (!/^\d{6}$/.test(code) || isBeijingExchange(code)) return;
    if (!targets.has(code)) targets.set(code, []);
    if (!targets.get(code).includes(reason)) targets.get(code).push(reason);
  };
  for (const item of byDay.get(previous).values()) {
    if (item.streak === 1) add(item.code, '一进二买入日');
    if (item.streak === 2) add(item.code, '二进三买入日');
  }
  const reviewDir = path.join(ROOT, 'daily-review');
  for (const [pattern, label] of [[/^一进二回测_\d{8}_\d{8}\.json$/, '一进二'], [/^二进三回测_\d{8}_\d{8}\.json$/, '二进三']]) {
    for (const name of fs.readdirSync(reviewDir).filter(file => pattern.test(file))) {
      for (const record of Object.values(readJson(path.join(reviewDir, name), {}))) {
        if (!record?.date || record.date < since || record.date >= previous) continue;
        const pnl = record.pnl;
        const open = !pnl || pnl.status_code !== 0 || /仍未断板/.test(pnl.sellReason || '') || (pnl.sellDate || '') >= date;
        if (open && (!pnl?.buyDate || pnl.buyDate < date)) add(String(record.code), `${label}持有中`);
      }
    }
  }
  return targets;
}

// 通达信分笔的全天成交量（手），核对完整性用
let tdxWorkerPromise = null;
async function tdxVolume(code, date) {
  if (!tdxWorkerPromise) {
    const { Worker, healthyHosts } = require('./tdx_tick');
    tdxWorkerPromise = healthyHosts().then(hosts => new Worker(hosts, 0, 0.05));
  }
  const worker = await tdxWorkerPromise;
  const rows = await worker.run(code, Number(date.replaceAll('-', '')));
  return rows.filter(row => row.time <= '15:00').reduce((sum, row) => sum + row.vol, 0);
}

function runPython(outDir, symbols, onResult) {
  const listFile = path.join(outDir, '_todo.txt');
  fs.writeFileSync(listFile, `${symbols.join('\n')}\n`, 'utf8');
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [path.join(ROOT, 'em-ticks.py'), outDir, listFile], { cwd: ROOT, windowsHide: true });
    let buffer = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try { onResult(JSON.parse(line)); } catch { log(`看不懂的输出：${line.slice(0, 200)}`); }
      }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', reject);
    child.on('close', code => {
      try { fs.unlinkSync(listFile); } catch { /* 没有就算了 */ }
      if (code === 0) resolve();
      else reject(new Error(`em-ticks.py 退出码 ${code}：${stderr.trim().slice(-300)}`));
    });
  });
}

async function archiveDay(date, { codes = [] } = {}) {
  if (!inWindow(date)) throw new Error(`${date} 的逐笔现在取不到（只在这天 15:30 到下一个工作日 ${MORNING_DEADLINE} 之间能取）`);
  const outDir = path.join(OUT_ROOT, date);
  fs.mkdirSync(outDir, { recursive: true });
  const indexFile = path.join(outDir, '_archive.json');
  const index = readJson(indexFile, { date, stocks: {} });
  const targets = targetsOf(date);
  if (codes.length) for (const code of [...targets.keys()]) if (!codes.includes(code)) targets.delete(code);
  for (const [code, reasons] of targets) index.stocks[code] = { ...(index.stocks[code] || {}), reasons };
  const todo = [...targets.keys()].filter(code => !index.stocks[code].complete);
  index.startedAt = index.startedAt || new Date().toISOString();
  const save = () => {
    fs.writeFileSync(`${indexFile}.tmp`, `${JSON.stringify(index, null, 1)}\n`, 'utf8');
    fs.renameSync(`${indexFile}.tmp`, indexFile);
  };
  save();
  log(`${date}：要取 ${targets.size} 只，已完整 ${targets.size - todo.length} 只，这次取 ${todo.length} 只`);
  let done = 0;
  let failed = 0;
  const pending = [];
  await runPython(outDir, todo.map(code => `${marketOf(code)}${code}`), result => {
    done++;
    const entry = index.stocks[result.code];
    if (result.error) {
      failed++;
      Object.assign(entry, { error: result.error, complete: false, secs: result.secs, at: new Date().toISOString() });
      log(`  ${result.code} 失败：${result.error}`);
    } else {
      Object.assign(entry, { ticks: result.ticks, volume: result.volume, first: result.first, last: result.last, secs: result.secs, error: undefined, at: new Date().toISOString() });
      // 和通达信全天量核对（不等它，接着取下一只）
      pending.push(tdxVolume(result.code, date).then(volume => {
        entry.tdxVolume = volume;
        entry.ratio = volume ? Math.round(result.volume / volume * 10000) / 10000 : null;
        entry.complete = Boolean(volume && entry.ratio >= COMPLETE_MIN && entry.ratio <= COMPLETE_MAX && result.last >= '14:57:00');
      }, error => {
        entry.tdxError = error.message;
        entry.complete = false;
      }));
    }
    if (done % 20 === 0) {
      save();
      log(`  已取 ${done}/${todo.length}，失败 ${failed}`);
    }
  });
  await Promise.all(pending);
  index.finishedAt = new Date().toISOString();
  const all = Object.values(index.stocks);
  index.summary = { total: all.length, complete: all.filter(entry => entry.complete).length, failed: all.filter(entry => entry.error).length };
  save();
  log(`${date} 完成：${index.summary.total} 只，完整 ${index.summary.complete}，失败 ${index.summary.failed}`);
  return index;
}

// 常驻：每 5 分钟看一次该不该取
async function loop() {
  log(`逐笔归档常驻：每 ${LOOP_MS / 60000} 分钟检查一次；交易日 ${START_AFTER} 起先更新涨停名单，再取一进二、二进三回测涉及的票；早上 ${MORNING_DEADLINE} 前补前一天`);
  const tried = new Map(); // 日期 → 这次进程里试过几轮（没取完整的隔一轮再试，最多 3 轮）
  for (;;) {
    try {
      const today = beijingDate();
      const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
      const has = date => Object.values(readLimitUpMonths()).flat().some(item => item.date === date);
      // 交易日 16:00 以后先把今天的涨停名单取下来（节假日取不到，最新一天就还是前一个交易日）
      if (weekday >= 1 && weekday <= 5 && beijingClock() >= START_AFTER && !has(today) && (tried.get(`${today}|list`) || 0) < 3) {
        tried.set(`${today}|list`, (tried.get(`${today}|list`) || 0) + 1);
        await updateLimitUpList(today).catch(error => log(`更新涨停名单失败：${error.message}`));
        if (has(today)) log(`涨停名单已更新到 ${today}`);
      }
      const latest = Object.values(readLimitUpMonths()).flat().map(item => item.date).sort().at(-1);
      const ready = latest && inWindow(latest) && (latest !== today || beijingClock() >= START_AFTER);
      const index = latest ? readJson(path.join(OUT_ROOT, latest, '_archive.json'), null) : null;
      const unfinished = !index?.finishedAt || Object.values(index.stocks).some(entry => !entry.complete);
      if (ready && unfinished && (tried.get(latest) || 0) < 3) {
        tried.set(latest, (tried.get(latest) || 0) + 1);
        await archiveDay(latest);
      }
    } catch (error) {
      log(`!!! ${error.message}`);
    }
    await new Promise(resolve => setTimeout(resolve, LOOP_MS));
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(3, 18).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  if (options.loop) return loop();
  const date = options.date || Object.values(readLimitUpMonths()).flat().map(item => item.date).sort().at(-1);
  await archiveDay(date, { codes: options.codes });
  process.exit(0);
}

if (require.main === module) main().catch(error => {
  log(`逐笔归档失败：${error.message}`);
  process.exit(1);
});

module.exports = { OUT_ROOT };
