#!/usr/bin/env node
'use strict';

// 新闻事件归题材：按 prompts/theme-events.md，每个交易日调用一次大模型，把当天首板按各自新闻里的催化事件归成题材。
// 题材名沿用近 30 个交易日的词表，跨天才能连成走势，所以按日期从前往后一天一天跑。
// 输入：全市场涨停名单、reports/news-cache.json（首板日和前四个交易日的新闻标题，含其间节假日；多只票共有的标题只列一次，缺的先补）。
// 不给模型涨停原因（2026-11-06 用户决定）。没有事件新闻的票不归类。
// 连板票沿用首板那天的题材（新闻日历里算）。不含北交所和 ST。
// 第二遍「复看」：当天没归进任何题材的首板再调用一次，只能归进当天已有的题材（存在 review 里，页面标「复看补」）。
// 输出：reports/theme-events.json，键是日期；prompt、模型、思考开关和当天输入都没变的不重新调用（词表变了不算）。
//
// 用法: npm run theme-events -- --start 2026-01-01 [--end 2026-12-31] [--thinking] [--out 文件名] [--yes] [--news-only] [--review-only]
//   --news-only：只补新闻缓存，不调用模型
//   --review-only：第一遍沿用已有结果（提示词改过也不重跑），只跑复看和玄学复看
require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const { readLimitUpMonths } = require('./limit-up-list');
const { makeTagger, buildDays } = require('./stock-pick');
const { callModel, parseReply, hashOf, OFF_PEAK_PRICE, PEAK_PRICE } = require('./news-llm');
const { isCurrentCacheEntry, needsRefetch, fetchNews, mergeNewsEntry } = require('./news-theme-table');

const BASE_URL = process.env.REPLAY_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`; // 服务器上网站服务在 PORT=3100（3000 是 new-api）
const NEWS_CACHE_FILE = path.join(__dirname, 'reports', 'news-cache.json');

// 缺新闻的首板先用 /api/news 补到 news-cache.json（不花钱，要先开网站服务），每 500 只存一次
async function fillNews(boards, cache) {
  const lacking = boards.filter(board => needsRefetch(cache[board.key])); // 首板日 20:00 前取的也重取
  if (!lacking.length) return;
  console.log(`补新闻 ${lacking.length} 只`);
  // 服务器上平时没开网站服务（本机一般开着）：没开就临时启动一个，补完关掉
  const stopServer = await require('./review-pipeline').ensureServer(BASE_URL);
  try {
    await fetchLacking(lacking, cache);
  } finally {
    stopServer();
  }
}

async function fetchLacking(lacking, cache) {
  const fresh = {};
  const save = () => {
    const latest = readJson(NEWS_CACHE_FILE, {});
    Object.assign(latest, fresh);
    fs.writeFileSync(`${NEWS_CACHE_FILE}.tmp`, JSON.stringify(latest));
    fs.renameSync(`${NEWS_CACHE_FILE}.tmp`, NEWS_CACHE_FILE);
    Object.assign(cache, fresh);
  };
  let next = 0;
  let done = 0;
  let failed = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < lacking.length) {
      const board = lacking[next++];
      try { fresh[board.key] = mergeNewsEntry(cache[board.key], await fetchNews(BASE_URL, board.code, board.key.split('|')[1])); } catch (error) {
        failed++;
        console.log(`新闻获取失败 ${board.key}：${error.message}`);
      }
      if (++done % 500 === 0) {
        save();
        console.log(`  已补 ${done}/${lacking.length}，失败 ${failed}，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
      }
    }
  }));
  save();
  console.log(`补新闻完成 ${done} 只，失败 ${failed}`);
}

const ROOT = __dirname;
const REPORTS_DIR = path.join(ROOT, 'reports');
const PROMPT_FILE = path.join(ROOT, 'prompts', 'theme-events.md');
// 复看：第一遍没归类的首板再看一遍，只能归进当天已有的题材
const REVIEW_PROMPT_FILE = path.join(ROOT, 'prompts', 'theme-events-review.md');
const MYSTIC_PROMPT_FILE = path.join(ROOT, 'prompts', 'theme-events-mystic.md');
// 并购重组复看（2026-12-14）：只归了并购重组的首板，用它的重要新闻（news-llm 判为重要、类别不只是资本运作转型）找第二个题材
const SECOND_PROMPT_FILE = path.join(ROOT, 'prompts', 'theme-events-second.md');
// 收购标的归题材（2027-01-01）：前几遍加起来仍只有并购重组的首板，按新闻正文里写的标的业务归
const TARGET_PROMPT_FILE = path.join(ROOT, 'prompts', 'theme-events-target.md');
const NEWS_LLM_FILE = path.join(ROOT, 'reports', 'news-llm.json');
// 名称玄学题材（2026-12-13）：东方系，或 X字辈 / X字股 / X字头，或催化里写着玄学、谐音、生肖、名字、名称、带 / 含某个字
// （不只认东方和羊：历史上还有马字股、马字辈、华字辈；以后的生肖、别的字，只要模型的催化里这样写就能认出来）
const isMysticTheme = ({ theme, event }) => theme === '东方系' || /(字辈|字股|字头)$/.test(theme)
  || /玄学|谐音|生肖|名字|名称|[带含][“"「]?.[”"」]?字/.test(event || '');
// 涨停原因里的名称玄学标签（2026-12-13 用户要求：首板当天的涨停原因写了就算，不写死哪个字或词）。
// 认这几种写法：X字辈 / X字个股 / X字股 / X字炒作（中字头是央企，不算）、谐音、生肖、名称包含“X”、
// 整个标签就是加引号的短词、并且这个词就在这只票的名字里（“东方”“东方系”之于东方环宇；“苏超”“开盘啦”这类不在名字里的不算）。
// 返回规整后的玄学题材名：X字辈、X系（“东方”→ 东方系，名称包含“海洋”→ 海洋系），其余（谐音、生肖）记「名称玄学」
const QUOTES = /[“”"「」'‘’]/g;
function mysticTagsOf(reason, stockName = '') {
  const names = [];
  for (const raw of String(reason || '').split('+')) {
    const tag = raw.trim();
    const bare = tag.replace(QUOTES, '');
    let name = '';
    let matched;
    if ((matched = bare.match(/^(.)字(?:辈|个股炒作|个股|股|炒作)$/))) name = `${matched[1]}字辈`;
    else if ((matched = tag.match(/名称包含[“"「](.{1,4})[”"」]/))) name = `${matched[1]}系`;
    else if (/^[“”"「][^“”"「」]{1,4}[“”"」]$/.test(tag) && stockName.includes(bare.replace(/系$/, ''))) name = `${bare.replace(/系$/, '')}系`;
    else if (/谐音|生肖/.test(tag)) name = '名称玄学';
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}
const VOCABULARY_DAYS = 30;
const VOCABULARY_MAX = 120;
const CONFIRM_ABOVE = 20; // 超过这么多天要 --yes

function parseArgs(argv) {
  const options = { start: '', end: '9999-12-31', thinking: false, out: 'theme-events.json', yes: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--start') options.start = String(argv[++index] || '');
    else if (argument === '--end') options.end = String(argv[++index] || '');
    else if (argument === '--thinking') options.thinking = true;
    else if (argument === '--out') options.out = path.basename(String(argv[++index] || ''));
    else if (argument === '--yes' || argument === '-y') options.yes = true;
    else if (argument === '--news-only') options.newsOnly = true;
    else if (argument === '--review-only') options.reviewOnly = true;
    else if (argument === '--dry-run') options.dryRun = true; // 只数每一遍要处理多少天、多少只，不调模型、不写结果（缺的新闻照样补）
    else if (argument === '--mystic-only') options.mysticOnly = true; // 只跑玄学复看（第一遍、复看用已有结果）
    else if (argument === '--second-only') options.secondOnly = true; // 只跑并购重组复看（前几遍用已有结果）
    else if (argument === '--target-only') options.targetOnly = true; // 只跑收购标的归题材
    else if (argument === '--no-fetch') options.noFetch = true; // 不补新闻，只用已有缓存
    else if (argument === '--help' || argument === '-h') options.help = true;
    else throw new Error(`未知参数 ${argument}`);
  }
  if (!options.help && !options.start) throw new Error('需要 --start 日期');
  return options;
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

function readSystemPrompt(file = PROMPT_FILE) {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('## Prompt 正文');
  if (start < 0) throw new Error(`${file} 里找不到「## Prompt 正文」`);
  return text.slice(start + '## Prompt 正文'.length).trim();
}

// 明显不是事件的标题不交给模型，省 token：龙虎榜、资金流、融资融券、大宗交易。
// 「【异动解读】××11月5日涨停：端侧AI+无线芯片+AIoT」「××涨停分析」其实就是同花顺的涨停原因，也去掉（不参考涨停原因）
const NOISE = /龙虎榜|成交明细|主力资金|资金流|融资融券|融资余额|融券|大宗交易|高频透视|北向资金|异动解读|涨停分析|涨停原因/;
// 盘点、复盘、梳理类标题：标题本身泛泛，但正文常点名本股（如「一图看懂Token服务产业链」里写「川润股份…液冷散热系统」），
// 正文点名本股时把那一两句交给模型（mentions），算本股自己的依据（2026-11-08 用户要求）
const ROUNDUP_TITLE = /盘点|梳理|透视|一图|一表|复盘|热点|名单|一览|汇总|全景|图谱|产业链/;

// 收购标的做什么：只从写这只票自己的新闻（标题有它的名字或代码）正文里摘，公告汇总类文章一篇讲很多家，容易把别家的标的算到它头上。
// 标题在讲收购、重组的，正文里介绍业务的句子都取（常直接写标的名字，不写「标的」二字）；其他文章只取同时写到「标的 / 收购」的。
// 写产品写得具体的（顿号多）排前面，最多 5 句；带上出自哪篇文章（from），好分清在说谁
const DEAL_TITLE = /收购|重组|购买资产|股权|并购|标的|控股|入股|控制权|终止/;
const TARGET_LINE = /(主营|主要产品|核心产品|产品包括|产品主要|主要从事|专注于|专业从事|业务涵盖|主要业务)/;
const plainName = name => String(name || '').normalize('NFKC').replace(/\s/g, '');
function targetSnippets(news, bodies, board) {
  const lines = [];
  for (const item of news) {
    const title = plainName(item.title);
    if (!title.includes(plainName(board.name)) && !title.includes(board.code)) continue;
    const dealArticle = DEAL_TITLE.test(title);
    const text = String(bodies?.[item.url]?.text || '').replace(/\s+/g, ' ');
    for (const line of text.split(/[。！？]/)) {
      if (!TARGET_LINE.test(line) || !(dealArticle || /标的|收购/.test(line))) continue;
      const short = line.trim().slice(-220);
      if (!lines.some(other => other.text.slice(0, 40) === short.slice(0, 40))) lines.push({ from: String(item.title).trim().slice(0, 60), text: short });
    }
  }
  const detail = line => (line.text.match(/、/g) || []).length;
  return lines.map((line, index) => ({ line, index })).sort((left, right) => detail(right.line) - detail(left.line) || left.index - right.index).slice(0, 5).map(item => item.line);
}

// 每天的首板（不含北交所、ST）
function firstBoardsByDay() {
  const { byDay, days } = buildDays(readLimitUpMonths(), makeTagger());
  return days.map(date => ({
    date,
    boards: [...byDay.get(date).values()]
      .filter(item => item.streak === 1 && !/^[489]/.test(item.code) && !/ST/i.test(item.name || ''))
      .map(item => ({ key: `${item.code}|${date}`, code: item.code, name: item.name, reason: item.reason || '' }))
      .sort((left, right) => left.code.localeCompare(right.code)),
  }));
}

// 正文里点名本股的片段：前后各 50 字，一篇最多 2 处
function mentionSnippets(text, name) {
  const snippets = [];
  let index = text.indexOf(name);
  while (index >= 0 && snippets.length < 2) {
    const start = Math.max(0, index - 50);
    if (!snippets.some(item => Math.abs(item.start - start) < 50)) snippets.push({ start, text: text.slice(start, index + name.length + 50) });
    index = text.indexOf(name, index + name.length);
  }
  return snippets.map(item => item.text.replace(/\s+/g, ' ').trim()).join(' … ');
}

// 标题去重后编号 n1、n2…，每只票列它自己的新闻编号；lookup：s1 → 代码|首板日，n1 → 标题
// bodies（news-body-cache）给了时，盘点类标题正文点名本股的片段放进 mentions（每只最多 3 篇）
function buildInput(date, boards, cache, bodies = null) {
  const news = [];
  const titleIds = new Map();
  const stocks = [];
  const lookup = new Map();
  let missing = 0;
  for (const board of boards) {
    const cached = cache[board.key];
    if (!isCurrentCacheEntry(cached)) {
      missing++;
      continue;
    }
    const ids = [...new Set(cached.news.map(item => String(item.title || '').trim()).filter(title => title && !NOISE.test(title)))].map(title => {
      if (!titleIds.has(title)) {
        const id = `n${news.length + 1}`;
        titleIds.set(title, id);
        lookup.set(id, title);
        news.push({ id, title });
      }
      return titleIds.get(title);
    });
    if (!ids.length) continue;
    const id = `s${stocks.length + 1}`;
    lookup.set(id, board.key);
    const mentions = [];
    if (bodies && board.name) {
      for (const item of cached.news) {
        if (mentions.length >= 3) break;
        const title = String(item.title || '').trim();
        if (!ROUNDUP_TITLE.test(title) || title.includes(board.name) || NOISE.test(title)) continue;
        const text = String(bodies[item.url]?.text || '');
        const snippet = text ? mentionSnippets(text, board.name) : '';
        if (snippet && !mentions.some(other => other.news === titleIds.get(title))) mentions.push({ news: titleIds.get(title), text: snippet });
      }
    }
    // 不给涨停原因（2026-11-06 用户决定），只按新闻归
    stocks.push({ id, name: board.name, news: ids, ...(mentions.length ? { mentions } : {}) });
  }
  return { input: { date, news, stocks }, lookup, missing };
}

// 合并表 theme-event-merge.json：别名 → 合并后的题材名（新闻日历也用）
function makeThemeMerger() {
  const groups = readJson(path.join(ROOT, 'theme-event-merge.json'), { groups: {} }).groups || {};
  const canonical = new Map();
  for (const [name, aliases] of Object.entries(groups)) for (const alias of aliases) canonical.set(alias, name);
  return theme => canonical.get(theme) || theme;
}

// 词表：date 之前近 VOCABULARY_DAYS 个交易日用过的题材（按合并表换成合并后的名字），最近的在前
function vocabularyBefore(date, tradingDays, saved, merge) {
  const index = tradingDays.indexOf(date);
  const recent = tradingDays.slice(Math.max(0, index - VOCABULARY_DAYS), index).reverse();
  const seen = new Map();
  for (const day of recent) {
    for (const item of saved[day]?.themes || []) {
      const theme = merge(item.theme);
      if (!seen.has(theme)) seen.set(theme, { theme, event: item.event, lastDate: day });
    }
  }
  return [...seen.values()].slice(0, VOCABULARY_MAX);
}

function commonThemesBefore(date, saved, merge) {
  const counts = new Map();
  for (const [day, entry] of Object.entries(saved)) {
    if (day >= date) continue;
    for (const theme of new Set((entry.themes || []).map(item => merge(item.theme)))) counts.set(theme, (counts.get(theme) || 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= 10).sort((left, right) => right[1] - left[1]).map(([theme]) => theme);
}

function normalize(parsed, lookup, rejected) {
  const themes = [];
  const byName = new Map();
  for (const item of Array.isArray(parsed.themes) ? parsed.themes : []) {
    const theme = String(item.theme || '').trim();
    if (!theme) continue;
    const raw = Array.isArray(item.stocks) ? item.stocks : [];
    // 模型偶尔只写编号字符串 "s1"，或者把对象写成 {id:"s1"} 以外的形状
    const members = raw.map(stock => {
      const id = String(typeof stock === 'string' ? stock : stock?.id || '').trim();
      const news = typeof stock === 'object' && Array.isArray(stock?.news) ? stock.news : [];
      return { key: lookup.get(id), newsIds: news.map(newsId => lookup.get(String(newsId))).filter(Boolean).slice(0, 3) };
    }).filter(stock => /^\d{6}\|/.test(stock.key || ''));
    if (members.length < raw.length) rejected.push({ theme, stocks: raw.slice(0, 10) });
    if (!members.length) continue;
    // 模型偶尔把同名题材拆成两条，合并
    if (byName.has(theme)) {
      const target = byName.get(theme);
      for (const member of members) if (!target.stocks.some(stock => stock.key === member.key)) target.stocks.push(member);
      continue;
    }
    const entry = { theme, event: String(item.event || '').trim(), stocks: members };
    byName.set(theme, entry);
    themes.push(entry);
  }
  return themes;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(3, 13).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  for (const name of ['BASEURL', 'APIKEY', 'MODEL']) if (!process.env[name]) throw new Error(`.env 里缺少 ${name}`);
  const system = readSystemPrompt();
  const promptHash = hashOf(system);
  const outFile = path.join(REPORTS_DIR, options.out);
  const saved = readJson(outFile, {});
  const cache = readJson(path.join(REPORTS_DIR, 'news-cache.json'), {});
  const merge = makeThemeMerger();

  const allDays = firstBoardsByDay();
  const tradingDays = allDays.map(day => day.date);
  const inRange = allDays.filter(day => day.date >= options.start && day.date <= options.end);
  if (!options.noFetch) await fillNews(inRange.flatMap(day => day.boards), cache);
  if (options.newsOnly) return;
  const bodies = readJson(path.join(REPORTS_DIR, 'news-body-cache.json'), {});
  const plans = inRange.map(day => {
    const { input, lookup, missing } = buildInput(day.date, day.boards, cache, bodies);
    return { ...day, input, lookup, missing, inputHash: hashOf(input) };
  });
  const isFresh = plan => {
    const entry = saved[plan.date];
    return entry && entry.promptHash === promptHash && entry.model === process.env.MODEL && Boolean(entry.thinking) === options.thinking && entry.inputHash === plan.inputHash;
  };
  // --review-only：第一遍沿用已有结果（提示词改过也不重跑），只跑复看和玄学复看
  const todo = options.reviewOnly || options.mysticOnly || options.secondOnly || options.targetOnly ? [] : plans.filter(plan => !isFresh(plan));
  const stockCount = todo.reduce((sum, plan) => sum + plan.input.stocks.length, 0);
  const missing = todo.reduce((sum, plan) => sum + plan.missing, 0);
  const chars = todo.reduce((sum, plan) => sum + JSON.stringify(plan.input).length, 0);
  console.log(`${inRange.length} 个交易日，需要处理 ${todo.length} 天，有新闻的首板 ${stockCount} 只（缺新闻缓存 ${missing} 只），输入约 ${chars} 字，${process.env.MODEL}，${options.thinking ? '开思考' : '关思考'}，prompt ${promptHash}`);
  if (options.dryRun) todo.length = 0;
  else if (todo.length > CONFIRM_ABOVE && !options.yes) throw new Error(`要调用大模型 ${todo.length} 次，超过 ${CONFIRM_ABOVE} 次。确认后加 --yes 重跑`);

  const usage = { input: 0, cached: 0, output: 0 };
  const started = Date.now();
  let failed = 0;
  const save = () => {
    if (options.dryRun) return;
    fs.writeFileSync(`${outFile}.tmp`, `${JSON.stringify(saved)}\n`, 'utf8');
    fs.renameSync(`${outFile}.tmp`, outFile);
  };
  for (const [index, plan] of todo.entries()) {
    const base = { date: plan.date, promptHash, inputHash: plan.inputHash, model: process.env.MODEL, thinking: options.thinking, fetchedAt: new Date().toISOString() };
    if (!plan.input.stocks.length) {
      saved[plan.date] = { ...base, themes: [], usage: {} };
      continue;
    }
    // 词表在调用前现算，用的是前面几天刚跑出的结果
    const input = { ...plan.input, vocabulary: vocabularyBefore(plan.date, tradingDays, saved, merge) };
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const reply = await callModel(system, input, { useSearch: false, thinking: options.thinking, maxTokens: 48000 });
        if (!reply.text.trim()) throw new Error(`回复为空（输出 ${reply.usage.output} token，可能是思考用完了输出上限）`);
        const rejected = [];
        saved[plan.date] = { ...base, vocabulary: input.vocabulary.length, themes: normalize(parseReply(reply.text), plan.lookup, rejected), usage: reply.usage };
        if (rejected.length) {
          saved[plan.date].rejected = rejected;
          console.log(`${plan.date} 有 ${rejected.length} 个题材的成员编号对不上，已记在 rejected`);
        }
        for (const field of Object.keys(usage)) usage[field] += Number(reply.usage[field] || 0);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 3000 * (attempt + 1)));
      }
    }
    if (lastError) {
      failed++;
      console.error(`${plan.date} 失败：${lastError.message}`);
    } else {
      const result = saved[plan.date];
      const grouped = new Set(result.themes.flatMap(item => item.stocks.map(stock => stock.key))).size;
      console.log(`${plan.date}（${index + 1}/${todo.length}）：${plan.input.stocks.length} 只归了 ${grouped} 只，${result.themes.length} 个题材，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
    }
    save();
  }
  save();

  // 复看类的一遍（各天互不依赖，并发跑），结果存在 saved[日期][field]，不改第一遍的 themes：
  //   review：第一遍没归进任何题材的首板，看能不能归进当天已有的题材（prompts/theme-events-review.md）
  //   mystic：第一遍只被归进名称玄学题材（东方系、X字辈）的首板，从自己的新闻里找真实催化补一个实质题材（prompts/theme-events-mystic.md，2026-12-13）
  const runReviewPass = async ({ field, label, promptFile, pickStocks, ownEvent = false, commonNames = false, votes = 1, temperature }) => {
  const reviewSystem = readSystemPrompt(promptFile);
  const reviewHash = hashOf(reviewSystem);
  const reviews = plans.map(plan => {
    const entry = saved[plan.date];
    if (!entry?.themes?.length) return null;
    const stocks = pickStocks(plan, entry);
    const used = new Set(stocks.flatMap(stock => stock.news));
    const themes = [...new Map(entry.themes.map(item => [merge(item.theme), { theme: merge(item.theme), event: item.event }])).values()];
    // 近期用过的题材名（今天已有的不重复列），当天没有对应题材时优先沿用
    const vocabulary = vocabularyBefore(plan.date, tradingDays, saved, merge).map(item => item.theme).filter(name => !themes.some(item => item.theme === name));
    // 市场常用的题材名：这一天之前累计用过 10 天以上的，按次数排（近 30 天的词表里没有时也有得选，少造新名字）
    if (commonNames) for (const name of commonThemesBefore(plan.date, saved, merge)) if (!vocabulary.includes(name) && !themes.some(item => item.theme === name)) vocabulary.push(name);
    const input = { date: plan.date, themes, vocabulary, news: plan.input.news.filter(item => used.has(item.id)), stocks };
    return { plan, entry, input, inputHash: hashOf(input) };
  }).filter(Boolean);
  const reviewTodo = reviews.filter(({ entry, inputHash }) => !(entry[field] && entry[field].promptHash === reviewHash && entry[field].model === process.env.MODEL && entry[field].inputHash === inputHash));
  console.log(`${label}：${reviews.length} 天里需要处理 ${reviewTodo.length} 天，要看的首板 ${reviewTodo.reduce((sum, item) => sum + item.input.stocks.length, 0)} 只，prompt ${reviewHash}`);
  if (options.dryRun) return;
  if (reviewTodo.length > CONFIRM_ABOVE && !options.yes) throw new Error(`${label}要调用大模型 ${reviewTodo.length} 次，超过 ${CONFIRM_ABOVE} 次。确认后加 --yes 重跑`);
  let nextReview = 0;
  let reviewAssigned = 0;
  await Promise.all(Array.from({ length: Math.min(4, reviewTodo.length) }, async () => {
    while (nextReview < reviewTodo.length) {
      const { plan, entry, input, inputHash } = reviewTodo[nextReview++];
      const base = { promptHash: reviewHash, inputHash, model: process.env.MODEL, fetchedAt: new Date().toISOString() };
      if (!input.stocks.length) {
        entry[field] = { ...base, assign: [], usage: {} };
        continue;
      }
      const themeEvents = new Map(input.themes.map(item => [item.theme, item.event]));
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // votes > 1：同样的输入问几次，归进同一个题材过半才算（同一只票每次问可能归得不一样，靠多数定，不手工改）
          const rounds = [];
          const spent = { input: 0, cached: 0, output: 0 };
          for (let round = 0; round < votes; round++) {
            const reply = await callModel(reviewSystem, input, { useSearch: false, thinking: false, maxTokens: 8000, temperature });
            for (const name of Object.keys(spent)) spent[name] += Number(reply.usage[name] || 0);
            const parsed = parseReply(reply.text);
            const assign = [];
            for (const item of Array.isArray(parsed.assign) ? parsed.assign : []) {
              const key = plan.lookup.get(String(item.id || '').trim());
              const theme = merge(String(item.theme || '').trim());
            // 收购标的那一遍要先写清收购方；收购方不是这只票（同一标题里讲了两家、汇总文章）就不算
            const own = input.stocks.find(stock => stock.id === String(item.id || '').trim())?.name;
            if (ownEvent && plainName(item.buyer) && !plainName(item.buyer).includes(plainName(own)) && !plainName(own).includes(plainName(item.buyer))) continue;
              const newsIds = (Array.isArray(item.news) ? item.news : []).map(id => plan.lookup.get(String(id))).filter(title => title && !/^\d{6}\|/.test(title)).slice(0, 3);
              // 编号对得上、有依据新闻；当天已有的题材用当天的催化，新题材用模型给的 event（没给就用依据标题）；一只最多 2 个
              if (!/^\d{6}\|/.test(key || '') || !theme || !newsIds.length) continue;
              if (assign.filter(other => other.key === key).length >= 2 || assign.some(other => other.key === key && other.theme === theme)) continue;
              if (ownEvent && theme === '并购重组') continue;
              // ownEvent：催化写它自己的（收购了谁），不套用当天这个题材别的票的催化
              const event = (!ownEvent && themeEvents.get(theme)) || String(item.event || '').trim() || newsIds[0].slice(0, 30);
              assign.push({ key, theme, event, newsIds, ...(themeEvents.has(theme) ? {} : { fresh: 1 }) });
            }
            rounds.push(assign);
          }
          const sameVote = (left, right) => left.key === right.key && left.theme === right.theme;
          const assign = rounds.flat().filter((item, index, all) => all.findIndex(other => sameVote(other, item)) === index
            && rounds.filter(list => list.some(other => sameVote(other, item))).length * 2 > votes);
          entry[field] = { ...base, assign, usage: spent };
          for (const field of Object.keys(usage)) usage[field] += Number(spent[field] || 0);
          reviewAssigned += new Set(assign.map(item => item.key)).size;
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          await new Promise(resolve => setTimeout(resolve, 3000 * (attempt + 1)));
        }
      }
      if (lastError) {
        failed++;
        console.error(`${plan.date} ${label}失败：${lastError.message}`);
      } else console.log(`${plan.date} ${label}：${input.stocks.length} 只里补进 ${new Set(entry[field].assign.map(item => item.key)).size} 只`);
      save();
    }
  }));
  if (reviewTodo.length) console.log(`${label}共补进 ${reviewAssigned} 只`);
  };
  if (!options.mysticOnly && !options.secondOnly && !options.targetOnly) await runReviewPass({
    field: 'review',
    label: '复看',
    promptFile: REVIEW_PROMPT_FILE,
    pickStocks: (plan, entry) => {
      const grouped = new Set(entry.themes.flatMap(item => item.stocks.map(stock => stock.key)));
      return plan.input.stocks.filter(stock => !grouped.has(plan.lookup.get(stock.id)));
    },
  });
  if (!options.secondOnly && !options.targetOnly) await runReviewPass({
    field: 'mystic',
    label: '玄学复看',
    promptFile: MYSTIC_PROMPT_FILE,
    // 送玄学复看的首板：第一遍和复看加起来只有玄学题材的，或首板当天涨停原因写了名称玄学、模型又没给实质题材的；
    // input 里带上它的玄学题材（mystic 字段）。涨停原因只用来挑票，不交给模型
    pickStocks: (plan, entry) => {
      const boardOf = new Map(plan.boards.map(board => [board.key, board]));
      const themesOf = new Map();
      for (const item of entry.themes) for (const stock of item.stocks) themesOf.set(stock.key, [...(themesOf.get(stock.key) || []), { theme: merge(item.theme), event: item.event }]);
      for (const item of entry.review?.assign || []) themesOf.set(item.key, [...(themesOf.get(item.key) || []), { theme: merge(item.theme), event: item.event }]);
      return plan.input.stocks.flatMap(stock => {
        const key = plan.lookup.get(stock.id);
        const list = themesOf.get(key) || [];
        const board = boardOf.get(key);
        const fromReason = board ? mysticTagsOf(board.reason, board.name).map(merge) : [];
        if (!list.every(isMysticTheme) || (!list.length && !fromReason.length)) return [];
        return [{ ...stock, mystic: [...new Set([...list.map(item => item.theme), ...fromReason])] }];
      });
    },
  });
  // 并购重组复看（2026-12-14 用户要求）：前面几遍加起来只归了「并购重组」的首板，看能不能加第二个题材。
  // 第二题材和第一遍一样要有重要新闻：只送新闻判断（reports/news-llm.json）判为重要、并且类别不只是「资本运作转型」的新闻；
  // 没有这种新闻（只有并购重组的消息）或没有新闻判断结果的首板不送。mentions 也只留这些新闻的
  const newsLlm = readJson(NEWS_LLM_FILE, {});
  const importantTitles = key => {
    const entry = newsLlm[key];
    if (!entry?.result?.news) return null;
    const titles = new Set();
    for (const item of entry.result.news) {
      if (!item.important || !(item.categories || []).some(category => category !== '资本运作转型')) continue;
      const raw = String(entry.newsIds?.[Number(String(item.id).slice(1)) - 1] || '');
      titles.add(raw.slice(raw.indexOf('|') + 1).trim());
    }
    return titles;
  };
  let secondNoJudge = 0;
  if (!options.mysticOnly && !options.targetOnly) await runReviewPass({
    field: 'second',
    label: '并购重组复看',
    promptFile: SECOND_PROMPT_FILE,
    pickStocks: (plan, entry) => {
      const themesOf = new Map();
      const add = (key, theme) => themesOf.set(key, new Set([...(themesOf.get(key) || []), merge(theme)]));
      for (const item of entry.themes) for (const stock of item.stocks) add(stock.key, item.theme);
      for (const item of [...(entry.review?.assign || []), ...(entry.mystic?.assign || [])]) add(item.key, item.theme);
      return plan.input.stocks.flatMap(stock => {
        const key = plan.lookup.get(stock.id);
        const themes = themesOf.get(key);
        if (!themes || themes.size !== 1 || !themes.has('并购重组')) return [];
        const titles = importantTitles(key);
        if (!titles) { secondNoJudge++; return []; }
        const news = stock.news.filter(id => titles.has(plan.lookup.get(id)));
        if (!news.length) return [];
        const mentions = (stock.mentions || []).filter(item => news.includes(item.news));
        return [{ id: stock.id, name: stock.name, news, ...(mentions.length ? { mentions } : {}) }];
      });
    },
  });
  if (secondNoJudge) console.log(`并购重组复看：另有 ${secondNoJudge} 只只归了并购重组、但没有新闻判断结果，没送`);
  if (!options.mysticOnly && !options.secondOnly) await runReviewPass({
    field: 'target',
    label: '收购标的归题材',
    promptFile: TARGET_PROMPT_FILE,
    ownEvent: true,
    commonNames: true,
    votes: 3,
    temperature: 0, // 同样的材料每次答案要一样：默认温度下粤宏远A 2026-11-12 投 8 次票有 2 次归不出机器人
    pickStocks: (plan, entry) => {
      const themesOf = new Map();
      const add = (key, theme) => themesOf.set(key, new Set([...(themesOf.get(key) || []), merge(theme)]));
      for (const item of entry.themes) for (const stock of item.stocks) add(stock.key, item.theme);
      for (const field of ['review', 'mystic', 'second']) for (const item of entry[field]?.assign || []) add(item.key, item.theme);
      return plan.input.stocks.flatMap(stock => {
        const key = plan.lookup.get(stock.id);
        const themes = themesOf.get(key);
        if (!themes || themes.size !== 1 || !themes.has('并购重组')) return [];
        const board = plan.boards.find(item => item.key === key);
        const target = targetSnippets(cache[key]?.news || [], bodies, board);
        // 收购、重组的标题都给（含终止、问询），由模型判断这笔交易还在不在、和今天有没有关系
        const news = stock.news.filter(id => DEAL_TITLE.test(plan.lookup.get(id))).slice(0, 10);
        return target.length && news.length ? [{ id: stock.id, name: stock.name, news, target }] : [];
      });
    },
  });
  save();
  const cost = price => (usage.cached * price.cached + usage.input * price.input + usage.output * price.output) / 1e6;
  const totalInput = usage.input + usage.cached;
  console.log(`输入 ${totalInput} token（命中缓存 ${usage.cached}），输出 ${usage.output} token；`
    + `约 ${cost(OFF_PEAK_PRICE).toFixed(2)} 元（空闲）/ ${cost(PEAK_PRICE).toFixed(2)} 元（高峰）。已写入 ${path.relative(ROOT, outFile)}`);
  if (failed) process.exitCode = 1;
}

module.exports = { makeThemeMerger, ROUNDUP_TITLE, mysticTagsOf };

if (require.main === module) main().catch(error => {
  console.error(`新闻事件归题材失败: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
