// 盯盘分组的「可疑检测」（2026-12-30 用户要求）：自选里准备做一进二的票，如果同题材昨天已经有二板及以上，就提示。
// 数据用新闻日历（每日更新 21:00 后生成），不调用大模型。比对四样：新闻事件题材、涨停原因、重要新闻标题、用户手写的分组名。
// 只提示，不改分组，也不影响下单。浏览器里是 window.BoardCheck，node 里可以 require（回测、测试用）
(function (root) {
  'use strict';

  // 和板块无关、或太宽泛的说法：只靠这些对上不算同题材
  const GENERIC = /(国企|央企|国资|混改|业绩|预增|扭亏|增长|净利|盈利|政府补助|定增|回购|增持|减持|股权|控制权|实控人|重组|收购|并购|资产剥离|剥离|资产注入|借壳|高送转|分红|股息|摘帽|异常波动|中标|订单|外销|出口|出海|年报|季报|中报|半年报|次新|超跌|低价|小盘|涨价|合同|激励|龙头|涨停|题材|单独|分组|概念股|^第?\s*\d+\s*组?$|^概念$|^板块$|^其他$|^智能化?$|^科技$|^制造$|^材料$|^设备$)/;
  const clean = text => String(text || '').replace(/[\s·「」【】()（）]/g, '').replace(/(概念|板块|题材|产业链)$/, '').toUpperCase();
  const split = text => String(text || '').split(/[+＋/、,，;；|\s]+/).map(clean).filter(Boolean);
  const useful = word => word.length >= 2 && !GENERIC.test(word);
  const chinese = word => (word.match(/[一-鿿]/g) || []).length;

  // 两个说法算不算同一个：完全一样，或短的整个包含在长的里（机器人 / 人形机器人）。短的至少两个汉字，或三个字母（PCB），免得「AI」什么都能对上
  function sameWord(left, right) {
    if (left === right) return true;
    const [short, long] = left.length <= right.length ? [left, right] : [right, left];
    return (chinese(short) >= 2 || (!chinese(short) && short.length >= 3)) && long.includes(short);
  }

  // 一只票的比对词：word → 来源。stock 是新闻日历里那天的一条
  function wordsOf(stock) {
    const words = new Map();
    const add = (word, from) => { if (useful(word) && !words.has(word)) words.set(word, from); };
    for (const theme of stock?.et || []) add(clean(theme), '新闻题材');
    for (const text of [stock?.r, stock?.fr]) for (const word of split(text)) add(word, '涨停原因');
    for (const theme of stock?.ths || []) add(clean(theme), '涨停原因');
    return words;
  }

  // 重要新闻标题（判断过的，不含只是罗列名单的）。连板票的新闻按首板日存
  const importantTitles = (news, stock, day) => (news?.[`${stock.c}|${stock.fd || day}`] || []).filter(item => item.i).map(item => item.t);

  // 计划日之前最近一个有数据的交易日：连板票（二板及以上）和每只票的那一条
  function snapshot(months, planDate) {
    const days = months.flatMap(month => month?.days || []).filter(day => !planDate || day.d < planDate).sort((left, right) => (left.d < right.d ? -1 : 1));
    const last = days[days.length - 1];
    if (!last) return null;
    const news = Object.assign({}, ...months.map(month => month?.news || {}));
    const latest = new Map(); // 代码 → 最近一次涨停那天的记录
    for (const day of days) for (const stock of day.stocks || []) latest.set(stock.c, { stock, day: day.d });
    const leaders = (last.stocks || []).filter(stock => stock.s >= 2).sort((left, right) => right.s - left.s).map(stock => ({
      code: stock.c, name: stock.n, boards: stock.s, words: wordsOf(stock), titles: importantTitles(news, stock, last.d),
    }));
    return { date: last.d, leaders, latest, news };
  }

  // 检查一只票：返回 [{ leader, level, reasons: [{ from, text }] }]，级别高、板数高的在前
  // level 3 分组名或新闻题材对上（当天炒的就是这个）；2 只有涨停原因里的词对上（常是顺带的概念）；
  // 1 只有新闻标题对上（标题常顺带提到别的板块，参考用）
  function check(snap, code, groupName = '') {
    if (!snap) return [];
    const entry = snap.latest.get(code);
    const own = wordsOf(entry?.stock);
    const manual = split(groupName).filter(useful);
    const ownTitles = entry ? importantTitles(snap.news, entry.stock, entry.day) : [];
    const results = [];
    for (const leader of snap.leaders) {
      if (leader.code === code) continue;
      const reasons = [];
      const add = (from, text) => { if (!reasons.some(item => item.from === from && item.text === text)) reasons.push({ from, text }); };
      for (const word of manual) {
        const hit = [...leader.words.keys()].find(other => sameWord(word, other));
        if (hit) add('分组名', hit === word ? word : `${word} ≈ ${hit}`);
      }
      for (const [word, from] of own) {
        for (const [other, otherFrom] of leader.words) {
          if (sameWord(word, other)) add(from === '新闻题材' || otherFrom === '新闻题材' ? '新闻题材' : '涨停原因', word === other ? word : `${word} ≈ ${other}`);
        }
      }
      const level = reasons.some(item => item.from !== '涨停原因') ? 3 : reasons.length ? 2 : 1;
      // 新闻：自己的题材词（含分组名）出现在连板票的重要新闻标题里，或反过来
      const inTitles = (words, titles) => {
        for (const word of words) {
          if (chinese(word) < 3 && !(chinese(word) === 0 && word.length >= 3)) continue;
          const title = titles.find(text => clean(text).includes(word));
          if (title) return { word, title };
        }
        return null;
      };
      const news = inTitles([...manual, ...own.keys()], leader.titles) || inTitles([...leader.words.keys()], ownTitles);
      if (news) reasons.push({ from: '重要新闻', text: news.word, title: news.title });
      if (reasons.length) results.push({ leader, level, reasons });
    }
    return results.sort((left, right) => right.level - left.level || right.leader.boards - left.leader.boards);
  }

  root.BoardCheck = { snapshot, check };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.BoardCheck;
})(typeof window !== 'undefined' ? window : globalThis);
