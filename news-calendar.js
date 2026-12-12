#!/usr/bin/env node
'use strict';

// 新闻日历数据：按日期汇总当天所有涨停股（首板和连板）、涨停时间、涨停原因和新闻，页面 news-calendar.html 用。
// 按月写 reports/新闻日历/YYYY-MM.json，加 index.json（月份列表）。不含北交所和当时是 ST 的票（口径同 limit-up-cycle.js）。
// 新闻和判断来自 reports/news-cache.json、news-llm.json，只有跑过新闻判断的首板才有（键是 代码|首板日）；连板股用它首板日的那份。
// 没跑过的票：页面展开时现查标题（/api/news），没有重要性判断。
// 题材：涨停原因按 + 拆开后每个概念都算，一只票可以属于多个题材；文字里含 theme-synonyms.json 大题材名的并进大题材（机械匹配）。
// 只用在这个页面，选股和回测的「第一概念」口径不变。
// 涨停原因佐证（theme-evidence.js 写入 reports/theme-evidence.json，键 代码|首板日）：首板涨停原因的每个概念有没有这只票自己三天新闻的佐证。
// 有佐证的概念归到的题材记在 ev，连板票沿用首板的结论；当天涨停原因里有、首板时没有佐证的题材算跟风。没跑过的票没有 ev。
// 新闻事件题材（theme-events.js 写入 reports/theme-events.json，键是日期）：首板按自己新闻里的催化事件归的题材，记在 et，
// 连板票沿用首板那天的；跑过的日期 ed=1，页面默认用事件题材，没跑过的日期退回涨停原因概念。
// 涨停时间：同花顺涨停池的首次涨停时间，大约只能查一年；更早的用 --fill-ticks 从通达信逐笔找第一笔涨停价成交，
// 记为 ~HH:MM（是首次触板，不一定封住）。都缓存在 reports/涨停时间.json。
//
// 用法: npm run news-calendar -- [--upload] [--fill-ticks] [--max-ticks 2000] [--workers 6]
//   --upload：同时写到 R2 的 news-calendar/，只传内容有变化的月份
require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const { RULES, makeTagger, buildDays } = require('./stock-pick');
const { fetchPool, updateLimitUpList } = require('./limit-up-list');
const { Worker, healthyHosts } = require('./tdx_tick');
const { divergence, isCandidate } = require('./theme-divergence');
const { makeThemeMerger } = require('./theme-events');

const ROOT = __dirname;
const REPORTS_DIR = path.join(ROOT, 'reports');
const OUTPUT_DIR = path.join(REPORTS_DIR, '新闻日历');
const TIME_FILE = path.join(REPORTS_DIR, '涨停时间.json');
const R2_PREFIX = 'news-calendar/';
const FIRST_DAY = '2024-01-01'; // 名单从 2023-12-18 开始，头几天的连板数不完整，不展示
const ST_MAX_PCT = 6;
const TREND_DAYS = 10;
const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);
const isBeijingExchange = code => /^[489]/.test(code);
const newsIdOf = item => `${item.time}|${item.title}`;
const BEIJING_DAY = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

function writeJson(file, data) {
  const text = `${JSON.stringify(data)}\n`;
  fs.writeFileSync(`${file}.tmp`, text, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

function parseArgs(argv) {
  const options = { upload: false, fillTicks: false, maxTicks: Infinity, workers: 6 };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--upload') options.upload = true;
    else if (argument === '--fill-ticks') options.fillTicks = true;
    else if (argument === '--max-ticks') options.maxTicks = Number(argv[++index]);
    else if (argument === '--workers') options.workers = Number(argv[++index]);
    else if (argument === '--help' || argument === '-h') options.help = true;
    else throw new Error(`未知参数: ${argument}`);
  }
  return options;
}

// 涨停池能查到的日期一次补齐；从最近往前，接口开始报错（超过大约一年）就停
async function fillPoolTimes(days, stocksOf, times) {
  let filled = 0;
  for (const date of [...days].reverse()) {
    if (date < FIRST_DAY) break;
    if (stocksOf(date).every(item => `${item.code}|${date}` in times)) continue;
    let rows;
    try {
      rows = await fetchPool(date);
    } catch {
      console.log(`涨停池查不到 ${date}，更早的日期要用 --fill-ticks`);
      break;
    }
    for (const row of rows) {
      if (row.firstLimitTime) times[`${row.code}|${date}`] = row.firstLimitTime;
    }
    filled++;
  }
  console.log(`涨停池补了 ${filled} 天的涨停时间`);
}

async function fillTickTimes(rows, times, options) {
  const tasks = rows.filter(({ code, date }) => !(`${code}|${date}` in times)).reverse().slice(0, options.maxTicks);
  console.log(`逐笔补涨停时间：待查 ${tasks.length} 只`);
  if (!tasks.length) return;
  const hosts = await healthyHosts();
  const workers = Array.from({ length: options.workers }, (_, index) => new Worker(hosts, index, 0.02));
  let next = 0;
  let done = 0;
  let failed = 0;
  await Promise.all(workers.map(async worker => {
    while (next < tasks.length) {
      const { code, date } = tasks[next++];
      try {
        const ticks = (await worker.run(code, date.replaceAll('-', ''))).filter(tick => tick.vol > 0 && tick.time >= '09:25');
        const close = ticks.at(-1)?.price;
        const touch = ticks.find(tick => tick.price >= close - 0.005);
        if (touch) times[`${code}|${date}`] = `~${touch.time}`;
      } catch {
        failed++;
      }
      if (++done % 500 === 0) {
        writeJson(TIME_FILE, times);
        console.log(`  已查 ${done}/${tasks.length}，失败 ${failed}`);
      }
    }
  }));
  workers.forEach(worker => worker.close());
  writeJson(TIME_FILE, times);
  console.log(`逐笔查完 ${done} 只，失败 ${failed}`);
}

// 把缓存的新闻和大模型判断合成一份，查不到的返回 null（没跑过新闻判断）
function buildNews(key, newsCache, llm) {
  const cached = newsCache[key];
  if (!cached) return null;
  const entry = llm[key];
  const judged = new Map((entry?.result?.news || []).map(item => [entry.newsIds[Number(String(item.id).slice(1)) - 1], item]));
  const news = (cached.news || []).map(item => {
    const judge = judged.get(newsIdOf(item));
    return {
      t: item.title,
      tm: item.time,
      u: item.url,
      ...(item.gone ? { g: 1 } : {}), // 同花顺事后从个股时间线撤掉的（缓存里留着）
      ...(judge?.important ? { i: 1, cats: judge.categories || [], nt: judge.newThing || '', why: judge.reason || '' } : {}),
    };
  });
  const categories = [...new Set(news.flatMap(item => item.cats || []))];
  const verdict = !entry?.result ? null
    : categories.some(category => RULES.strongCategories.includes(category)) ? '强类'
      : entry.result.hasImportantNews ? '仅弱类' : '无';
  return { news, verdict, categories };
}

// 机器人轴承 → 机器人；AI算力PCB → 算力、PCB，一个概念含几个大题材名就都算
function makeThemeMatcher() {
  const groups = Object.keys(readJson(path.join(ROOT, 'theme-synonyms.json'), { groups: {} }).groups);
  return tags => [...new Set(tags.flatMap(tag => {
    const matched = groups.filter(group => tag.includes(group));
    return matched.length ? matched : [tag];
  }))];
}

function buildMonths(byDay, days, stocksOf, times, newsCache, llm, evidence, events) {
  const themesOf = makeThemeMatcher();
  // 首板 → 它归到的事件题材 [{ t 题材, e 当天催化, n 依据新闻标题 }]
  // 题材名按合并表 theme-event-merge.json 合并（人形机器人、物理AI → 机器人），同一只票合并后重复的只留第一条
  const merge = makeThemeMerger();
  // 模型判断的题材分化（theme-divergence-llm.js）：{ 日期: { themes: { 题材: { split, keywords, note } } } }
  const modelDivergence = fs.existsSync(path.join(ROOT, 'reports', 'theme-divergence.json')) ? JSON.parse(fs.readFileSync(path.join(ROOT, 'reports', 'theme-divergence.json'), 'utf8')) : {};
  const eventsByKey = new Map();
  // 首板|题材 → 模型引用的依据标题，算题材内部分化用（theme-divergence.js）
  const evidenceTitles = new Map();
  const addEvidence = (key, theme, titles) => evidenceTitles.set(`${key}|${theme}`, [...(evidenceTitles.get(`${key}|${theme}`) || []), ...titles]);
  for (const [date, entry] of Object.entries(events)) {
    for (const item of entry.themes || []) {
      const theme = merge(item.theme);
      for (const stock of item.stocks) {
        if (!eventsByKey.has(stock.key)) eventsByKey.set(stock.key, []);
        const list = eventsByKey.get(stock.key);
        addEvidence(stock.key, theme, stock.newsIds);
        if (list.some(event => event.t === theme)) continue;
        list.push({ t: theme, e: item.event, ...(stock.newsIds[0] ? { n: stock.newsIds[0] } : {}) });
      }
    }
    if (!entry.themes) console.log(`事件题材 ${date} 没有结果`);
    // 复看（第一遍没归类、第二遍模型按新闻归进当天已有题材的），记 via=2，页面标「复看补」
    for (const item of entry.review?.assign || []) {
      const theme = merge(item.theme);
      if (!eventsByKey.has(item.key)) eventsByKey.set(item.key, []);
      const list = eventsByKey.get(item.key);
      addEvidence(item.key, theme, item.newsIds);
      if (!list.some(event => event.t === theme)) list.push({ t: theme, e: item.event, ...(item.newsIds[0] ? { n: item.newsIds[0] } : {}), via: 2 });
    }
  }
  // 同标题补：模型偶尔漏掉一只（一天上百只首板时更常见，如 2026-11-02 的浙文影业）。没归到任何题材的首板，
  // 如果它的新闻里有某题材成员当天被引作依据的同一条标题，就补进那个题材，记 via=1（页面标「同标题补」）。
  // 复盘、梳理、行情描述类标题不用来补，太泛。
  const SHARED_SKIP = /龙虎榜|成交明细|主力资金|资金流|融资融券|融资余额|融券|大宗交易|高频透视|北向资金|异动解读|涨停分析|涨停原因|复盘|涨停|梳理|一表|一图|一览|汇总|名单|盘初|盘中|早盘|午后|尾盘|异动|拉升|走强|走高|大涨|活跃|概念股|板块|个股|多股|只股票|热点|主线/;
  let sharedAdded = 0;
  for (const [date, entry] of Object.entries(events)) {
    const evidence = new Map(); // 标题 → [{ t, e }]
    for (const item of entry.themes || []) {
      for (const stock of item.stocks) {
        for (const title of stock.newsIds) {
          if (SHARED_SKIP.test(title)) continue;
          if (!evidence.has(title)) evidence.set(title, []);
          if (!evidence.get(title).some(event => event.t === merge(item.theme))) evidence.get(title).push({ t: merge(item.theme), e: item.event });
        }
      }
    }
    if (!evidence.size || !byDay.has(date)) continue;
    for (const item of stocksOf(date)) {
      if (item.streak !== 1) continue;
      const key = `${item.code}|${date}`;
      if (eventsByKey.get(key)?.length) continue;
      const found = [];
      for (const news of newsCache[key]?.news || []) {
        for (const event of evidence.get(news.title) || []) {
          if (!found.some(other => other.t === event.t)) found.push({ ...event, n: news.title, via: 1 });
        }
      }
      if (found.length) {
        eventsByKey.set(key, found);
        sharedAdded++;
      }
    }
  }
  console.log(`事件题材：同标题补了 ${sharedAdded} 只首板`);
  // 同新闻成簇补（2026-12-12 用户要求，起因是 2026-11-26 华为昇腾：「英伟达东南亚出货收紧，昇腾服务器与芯片哪些公司有实质业务？」
  // 当天 6 只首板都有，模型只把其中 2 只凭它归进华为昇腾，其余要么没归、要么归在别的题材）。
  // 一条讲具体事件的标题（同样跳过 SHARED_SKIP 那些泛标题），当天有它的首板里，被模型凭它归进同一题材的至少 2 只、且占有它的票的 1/3 以上，
  // 就算这条新闻成了一簇：有它的其他首板也补进这个题材（一只最多 3 个），同样记 via=1、页面标「同标题补」。
// 2026-12-12 逐条检查第一版（140 条，约三成不合理）后收紧：只补模型本身没给题材的票，多主题标题不用，剩 15 条。明细写 reports/theme-cluster-additions.json。
  const CLUSTER_MIN = 2;
  const CLUSTER_SHARE = 1 / 3;
  // 只认小簇：有这条标题的首板超过 CLUSTER_MAX_HOLDERS 只的多半是泛泛的盘点；行情盘点、荐股措辞的标题也不用
  //（试跑时「存储概念，集体爆发！」「……潜力股有这些」这类把不相干的票拉进了题材）
  const CLUSTER_MAX_HOLDERS = 10;
  const CLUSTER_SKIP = /爆发|集体|潜力|揭秘|有这些|牛股|新高|沪指|指数|大盘|利好来了|开盘涨停|赛道|收评|午评|早评|盘后|晚报|早报|周报|速递|要闻|热榜|TOP/i;
  let clusterAdded = 0;
  const clusterLog = []; // 每一条成簇补的明细，写到 reports/theme-cluster-additions.json 方便人工检查
  for (const [date, entry] of Object.entries(events)) {
    if (!byDay.has(date)) continue;
    const cited = new Map(); // 标题 → Map(题材 → { e, keys:Set })
    for (const item of entry.themes || []) {
      const theme = merge(item.theme);
      for (const stock of item.stocks) {
        for (const title of stock.newsIds) {
          if (SHARED_SKIP.test(title) || CLUSTER_SKIP.test(title)) continue;
          if (!cited.has(title)) cited.set(title, new Map());
          const byTheme = cited.get(title);
          if (!byTheme.has(theme)) byTheme.set(theme, { e: item.event, keys: new Set() });
          byTheme.get(theme).keys.add(stock.key);
        }
      }
    }
    if (!cited.size) continue;
    const firstBoards = stocksOf(date).filter(item => item.streak === 1).map(item => `${item.code}|${date}`);
    const holders = new Map(); // 标题 → 有它的首板
    for (const key of firstBoards) {
      for (const news of newsCache[key]?.news || []) {
        if (!cited.has(news.title)) continue;
        if (!holders.has(news.title)) holders.set(news.title, new Set());
        holders.get(news.title).add(key);
      }
    }
    for (const [title, byTheme] of cited) {
      const owners = holders.get(title);
      if (!owners || owners.size > CLUSTER_MAX_HOLDERS) continue;
      // 同一条标题当天被模型用来归两个以上题材的（多主题盘点），不知道该补哪个，不用（2026-12-12 逐条检查后加）
      if (byTheme.size > 1) continue;
      for (const [theme, { e, keys }] of byTheme) {
        const support = [...keys].filter(key => owners.has(key)).length;
        if (support < CLUSTER_MIN || support < owners.size * CLUSTER_SHARE) continue;
        for (const key of owners) {
          const list = eventsByKey.get(key) || [];
          if (list.some(event => event.t === theme) || list.length >= 3) continue;
          // 只补模型本身没给题材的票（同标题补出来的不算模型给的）；模型已经明确归了的不再硬加第二个（2026-12-12 逐条检查后加）
          if (list.some(event => !event.via)) continue;
          const before = list.map(event => event.t);
          list.push({ t: theme, e, n: title, via: 1 });
          eventsByKey.set(key, list);
          clusterAdded++;
          const stock = stocksOf(date).find(item => `${item.code}|${date}` === key);
          clusterLog.push({ date, code: key.split('|')[0], name: stock?.name || '', theme, before, title, support, holders: owners.size });
        }
      }
    }
  }
  console.log(`事件题材：同新闻成簇补了 ${clusterAdded} 个（首板 × 题材）`);
  fs.writeFileSync(path.join(ROOT, 'reports', 'theme-cluster-additions.json'), `${JSON.stringify(clusterLog, null, 1)}
`, 'utf8');
  const eventThemesOf = (item, dayIndex) => {
    const firstDate = days[dayIndex - item.streak + 1];
    if (!events[firstDate]) return null;
    return [...new Set((eventsByKey.get(`${item.code}|${firstDate}`) || []).map(event => event.t))];
  };
  const tagger = makeTagger();
  const months = new Map();
  // 首板的佐证结果：每个概念归到的题材，和有佐证的题材合集
  const evidenceCache = new Map();
  const evidenceOf = key => {
    if (evidenceCache.has(key)) return evidenceCache.get(key);
    const entry = evidence[key];
    let result = null;
    if (entry) {
      const titleOf = id => String(entry.newsIds[Number(String(id).slice(1)) - 1] || '').split('|').slice(1).join('|');
      const concepts = entry.concepts.map(item => ({
        c: item.concept,
        e: item.evidenced ? 1 : 0,
        r: item.reason,
        ...(item.evidenced && item.newsIds[0] ? { n: titleOf(item.newsIds[0]) } : {}),
        ths: themesOf(tagger(item.concept)),
      }));
      result = { concepts, themes: [...new Set(concepts.filter(item => item.e).flatMap(item => item.ths))] };
    }
    evidenceCache.set(key, result);
    return result;
  };
  const firstKey = (item, dayIndex) => `${item.code}|${days[dayIndex - item.streak + 1]}`;
  const newsCacheByKey = new Map();
  const newsOf = key => {
    if (!newsCacheByKey.has(key)) newsCacheByKey.set(key, buildNews(key, newsCache, llm));
    return newsCacheByKey.get(key);
  };
  const themeCounts = days.map(date => {
    const counts = new Map();
    for (const item of stocksOf(date)) {
      for (const theme of themesOf(item.tags)) counts.set(theme, (counts.get(theme) || 0) + 1);
    }
    return counts;
  });
  const eventCounts = days.map((date, dayIndex) => {
    const counts = new Map();
    for (const item of stocksOf(date)) for (const theme of eventThemesOf(item, dayIndex) || []) counts.set(theme, (counts.get(theme) || 0) + 1);
    return counts;
  });
  // 每天每个题材有佐证的家数（只数当天涨停原因里有、且首板佐证到这个题材的票）
  const evidenceCounts = days.map((date, dayIndex) => {
    const counts = new Map();
    for (const item of stocksOf(date)) {
      const found = evidenceOf(firstKey(item, dayIndex));
      if (!found) continue;
      for (const theme of themesOf(item.tags)) if (found.themes.includes(theme)) counts.set(theme, (counts.get(theme) || 0) + 1);
    }
    return counts;
  });
  days.forEach((date, dayIndex) => {
    if (date < FIRST_DAY) return;
    const month = date.slice(0, 7);
    if (!months.has(month)) months.set(month, { days: [], news: {}, evidence: {}, events: {} });
    const target = months.get(month);
    const stocks = stocksOf(date).map(item => {
      const firstDate = days[dayIndex - item.streak + 1];
      const key = `${item.code}|${firstDate}`;
      const news = newsOf(key);
      if (news && !target.news[key]) target.news[key] = news.news;
      const row = {
        c: item.code,
        n: item.name,
        s: item.streak,
        tm: times[`${item.code}|${date}`] || '',
        r: item.reason,
        ths: themesOf(item.tags),
        v: news ? news.verdict : null,
        nc: news ? news.news.length : null,
      };
      if (news?.categories.length) row.cats = news.categories;
      const found = evidenceOf(key);
      if (found) {
        row.ev = found.themes;
        if (!target.evidence[key]) target.evidence[key] = found.concepts.map(({ ths, ...rest }) => rest);
      }
      const eventThemes = eventThemesOf(item, dayIndex);
      if (eventThemes) {
        row.et = eventThemes;
        if (eventThemes.length && !target.events[key]) target.events[key] = eventsByKey.get(key);
      }
      if (item.streak > 1) {
        row.fd = firstDate;
        row.fr = byDay.get(firstDate)?.get(item.code)?.reason || '';
      }
      return row;
    }).sort((left, right) => right.s - left.s || left.tm.replace('~', '').localeCompare(right.tm.replace('~', '')));
    const themes = [...themeCounts[dayIndex].entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([name, count]) => {
        const trend = themeCounts.slice(Math.max(0, dayIndex - TREND_DAYS), dayIndex).map(counts => counts.get(name) || 0);
        const evidenceTrend = evidenceCounts.slice(Math.max(0, dayIndex - TREND_DAYS), dayIndex).map(counts => counts.get(name) || 0);
        return { n: name, c: count, l: stocks.filter(stock => stock.ths.includes(name) && stock.s >= 2).length, tr: trend, e: evidenceCounts[dayIndex].get(name) || 0, te: evidenceTrend };
      });
    // 事件题材：今天涨停里属于这个题材的家数、其中连板家数、最高板
    const eventThemes = [...eventCounts[dayIndex].entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([name, count]) => {
        const members = stocks.filter(stock => stock.et?.includes(name));
        // 题材内部分化：今天首板的依据和二板及以上的票（它们首板那天的依据）关键词重合很少时标出来，让用户点开自己判断
        const side = stock => {
          const key = `${stock.c}|${stock.fd || date}`;
          const event = (eventsByKey.get(key) || []).find(item => item.t === name);
          return { name: stock.n, streak: stock.s, titles: (newsOf(key)?.news || []).map(item => item.t), evidence: evidenceTitles.get(`${key}|${name}`) || [], e: event?.e || '' };
        };
        // 两种方法任一判为分化就标：关键词法（首板共同的新标题，theme-divergence.js）、模型（theme-divergence-llm.js）
        // fx.src：k 关键词法、m 模型、mk 都判了；mk/mn 是模型给的区分关键词和说明，t 是关键词法找到的共同新标题，w 是关键词法的两字词（选代表新闻用），rt 是代表新闻
        const firstSide = members.filter(stock => stock.s === 1).map(side);
        const highSide = members.filter(stock => stock.s >= 2).map(side);
        const byKeyword = divergence(name, firstSide, highSide);
        // 首板 ≥ 3、二板及以上正好 1 只才算候选（2026-11-21 用户定）；以前判过、不符合这个前提的模型结果也不再标
        const byModel = isCandidate(firstSide.length, highSide.length) && modelDivergence[date]?.themes?.[name]?.split ? modelDivergence[date].themes[name] : null;
        let fx = null;
        if (byKeyword || byModel) {
          const events = new Map();
          for (const item of firstSide) if (item.e) events.set(item.e, (events.get(item.e) || 0) + 1);
          const [fe, fc] = [...events.entries()].sort((left, right) => right[1] - left[1])[0] || ['', 0];
          fx = {
            src: byKeyword && byModel ? 'mk' : byModel ? 'm' : 'k',
            f: firstSide.length, fe, fc,
            ...(byKeyword ? { t: byKeyword.t } : {}),
            ...(byModel ? { mk: byModel.keywords, mn: byModel.note } : {}),
            ...(byKeyword ? { w: byKeyword.w } : {}),
            h: highSide.filter(item => item.titles.length || item.evidence.length).map(item => ({ n: item.name, s: item.streak, e: item.e })),
          };
          // 代表新闻：首板里最能说明这次发酵的一条，页面上这些首板的新闻简介都换成它（2026-11-12 用户要求，不用逐只展开对照）。
          // 打分 = 挂了几只首板 × 标题里有几个区分关键词的两字词（模型给的关键词优先，没有就用标题法的）
          const keyWords = new Set(byModel ? byModel.keywords.flatMap(word => Array.from({ length: Math.max(0, word.length - 1) }, (_, at) => word.slice(at, at + 2))) : byKeyword.w);
          const titleSupport = new Map();
          for (const stock of members.filter(item => item.s === 1)) {
            for (const item of newsOf(`${stock.c}|${date}`)?.news || []) {
              const found = titleSupport.get(item.t) || { t: item.t, u: item.u || '', count: 0 };
              found.count++;
              titleSupport.set(item.t, found);
            }
          }
          let best = null;
          for (const item of titleSupport.values()) {
            let hits = 0;
            for (let at = 0; at + 1 < item.t.length; at++) if (keyWords.has(item.t.slice(at, at + 2))) hits++;
            const score = item.count * hits;
            if (hits && (!best || score > best.score)) best = { ...item, score };
          }
          if (best) fx.rt = { t: best.t, u: best.u, c: best.count };
        }
        return {
          ...(fx ? { fx } : {}),
          n: name,
          c: count,
          l: members.filter(stock => stock.s >= 2).length,
          top: members.reduce((max, stock) => Math.max(max, stock.s), 0),
          tr: eventCounts.slice(Math.max(0, dayIndex - TREND_DAYS), dayIndex).map(counts => counts.get(name) || 0),
        };
      });
    target.days.push({
      d: date,
      ...(events[date] ? { ed: 1 } : {}),
      ets: eventThemes,
      t: stocks.length,
      top: stocks.reduce((max, stock) => Math.max(max, stock.s), 1),
      first: stocks.filter(stock => stock.s === 1).length,
      imp: stocks.filter(stock => stock.v === '强类' || stock.v === '仅弱类').length,
      evd: stocks.filter(stock => stock.ev).length,
      themes,
      stocks,
    });
  });
  return months;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(3, 13).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  const r2 = options.upload ? require('./r2-storage') : null;
  if (r2 && !r2.r2Client) throw new Error('R2 未配置，不能 --upload');

  const { byDay, days } = buildDays(await updateLimitUpList(BEIJING_DAY()), makeTagger());
  const bars = readJson(path.join(REPORTS_DIR, '连板一字板.json'), {});
  const isSt = (item, date) => {
    const pct = bars[`${item.code}|${date}`]?.pct;
    return Number.isFinite(pct) ? pct < ST_MAX_PCT : /ST/i.test(item.name);
  };
  const stocksOf = date => [...byDay.get(date).values()].filter(item => !isBeijingExchange(item.code) && !isSt(item, date));
  const times = readJson(TIME_FILE, {});
  await fillPoolTimes(days, stocksOf, times);
  writeJson(TIME_FILE, times);
  if (options.fillTicks) {
    const rows = days.filter(date => date >= FIRST_DAY).flatMap(date => stocksOf(date).map(item => ({ code: item.code, date })));
    await fillTickTimes(rows, times, options);
  }

  const months = buildMonths(byDay, days, stocksOf, times, readJson(path.join(REPORTS_DIR, 'news-cache.json'), {}), readJson(path.join(REPORTS_DIR, 'news-llm.json'), {}), readJson(path.join(REPORTS_DIR, 'theme-evidence.json'), {}), readJson(path.join(REPORTS_DIR, 'theme-events.json'), {}));
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  let changed = 0;
  for (const [month, data] of months) {
    const file = path.join(OUTPUT_DIR, `${month}.json`);
    const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (previous === `${JSON.stringify(data)}\n` && !r2) continue;
    if (previous !== `${JSON.stringify(data)}\n`) writeJson(file, data);
    if (r2) {
      if (await r2.sameAsRemote(`${R2_PREFIX}${month}.json`, data)) continue; // 只比 ETag，不下载（以前下载全部月份比较，27 分钟）
      await r2.writeJson(`${R2_PREFIX}${month}.json`, data);
    }
    changed++;
  }
  // 事件题材索引（页面搜题材、看全部历史用）：从第一天有事件归类起的全部交易日，每个题材每天的家数、首板/2板/≥3板家数、最高板和最高板的票
  const allDays = [...months.values()].flatMap(month => month.days);
  const firstEventDay = allDays.findIndex(day => day.ed);
  // fours：全市场走到四连板及以上的票的连板跨度 [首板日序号, 最后一板日序号, 名称, 最高板, 所属事件题材]（页面「四连板跨度」开关用）
  const themeIndex = { days: [], ed: [], themes: {}, fours: [] };
  const runs = new Map(); // 代码|首板日 → { start, end, name, top, themes }
  if (firstEventDay >= 0) {
    allDays.slice(firstEventDay).forEach((day, index) => {
      themeIndex.days.push(day.d);
      themeIndex.ed.push(day.ed ? 1 : 0);
      for (const stock of day.stocks) {
        const key = `${stock.c}|${stock.fd || day.d}`;
        const run = runs.get(key) || { start: index - (stock.s - 1), end: index, name: stock.n, top: 0, themes: stock.et || [] };
        run.end = index;
        run.top = Math.max(run.top, stock.s);
        runs.set(key, run);
      }
      for (const theme of day.ets) {
        const members = day.stocks.filter(stock => stock.et?.includes(theme.n));
        const top = members.reduce((best, stock) => (stock.s > (best?.s || 0) ? stock : best), null);
        if (!themeIndex.themes[theme.n]) themeIndex.themes[theme.n] = [];
        themeIndex.themes[theme.n].push([index, members.length, top?.s || 0,
          members.filter(stock => stock.s === 1).length, members.filter(stock => stock.s === 2).length, members.filter(stock => stock.s >= 3).length, members.filter(stock => stock.s === top?.s).map(stock => stock.n).join('、'), theme.fx ? 1 : 0]); // 最后一项：这天题材内部可能分化（theme-divergence.js）
      }
    });
    // 全市场走到四连板及以上的票（不分题材，2026-11-09 用户改），按首板日排
    themeIndex.fours = [...runs.values()]
      .filter(run => run.top >= 4)
      .sort((left, right) => left.start - right.start)
      .map(run => [Math.max(0, run.start), run.end, run.name, run.top, run.themes.join('、')]);
  }
  writeJson(path.join(OUTPUT_DIR, 'themes.json'), themeIndex);
  if (r2) await r2.writeJson(`${R2_PREFIX}themes.json`, themeIndex);
  console.log(`事件题材索引：${Object.keys(themeIndex.themes).length} 个题材，${themeIndex.days.length} 个交易日`);

  const index = { months: [...months.keys()].sort() };
  writeJson(path.join(OUTPUT_DIR, 'index.json'), index);
  if (r2) await r2.writeJson(`${R2_PREFIX}index.json`, index);
  const all = [...months.values()].flatMap(month => month.days.flatMap(day => day.stocks));
  console.log(`共 ${months.size} 个月，更新 ${changed} 个；${all.length} 条涨停，有涨停时间 ${all.filter(stock => stock.tm).length} 条，有新闻 ${all.filter(stock => stock.nc !== null).length} 条`);
}

main().catch(error => {
  console.error(`新闻日历生成失败: ${error.message || error.name || error}`);
  if (!error.message) console.error(error); // R2 等错误有时 message 为空（2026-11-18 服务器上），打出完整对象
  process.exitCode = 1;
});
