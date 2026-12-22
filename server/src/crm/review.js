import { createHash } from 'node:crypto';

const fingerprint = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const reusable = new Set(['已确定承办方', '同行广告', '列表或搜索页', '区域不符', '本次招聘明确少于10人', '只有项目介绍或存量产能', '缺少合作或用工证据']);

// 只记指纹和经校验的判断。更新核对规则时变更版本，历史无指纹记录必须重审。
export function reviewIndex({ prompt, model, previous }) {
  const scope = fingerprint(['crm-review-v5', prompt, model]);
  const seen = new Map();
  return page => {
    const body = page.text.replace(/[ \t]+/g, ' ').trim();
    const key = fingerprint([scope, page.url, page.title, page.media, page.date, body]);
    const earlier = previous?.get(key);
    const history = earlier ? '正文未变化，复用近期核对结果 · ' + earlier : '';
    page.fingerprint = key;
    // 只合并正文充分且逐字相同的转载。短摘要与标题相同不足以认定重复。
    if (body.length < 100 || !page.date) return history;
    const employerInBody = /[\u4e00-\u9fa5]{2,}(?:有限公司|股份公司|集团|食品厂|制造厂)/.test(body);
    // 新闻转载可多出记者署名与排版空白。只有其余正文全部一致才跳过本次核对。
    const news = employerInBody && /投产|产线|扩产|扩建/.test(body) && !/招聘|直招|招工|委托|采购|派遣|中标/.test(body);
    const comparable = news ? body.replace(/^[ \t□]*(?:本报)?(?:见习)?记者[ \t]+[\u4e00-\u9fa5]{2,5}[ \t]*\r?$/gm, '').replace(/\s+/g, '') : body;
    const copy = fingerprint([page.date, employerInBody ? '' : page.title, comparable]);
    // 已入库的旧网址未参加当前提取，不能用它吞掉首次出现的新来源。
    if (earlier === '商机已入库') return history;
    if (seen.has(copy)) {
      page.copyOf = seen.get(copy);
      return '本轮同日正文一致，已合并核对';
    }
    seen.set(copy, page.url);
    return history;
  };
}

export function cacheReview(state, leads) {
  const accepted = new Set(leads.map(l => l.source_url_key));
  const copies = new Set(leads.flatMap(l => (l.copies || []).map(p => p.url)));
  const cache = {};
  for (const [url, page] of state.opened) {
    if (page.fingerprint && copies.has(url)) cache[page.fingerprint] = '商机已入库';
    if (!page.fingerprint || page.verdictStage || state.rejectedUrls.has(url)) continue;
    if (accepted.has(url)) cache[page.fingerprint] = '商机已入库';
    else if (reusable.has(page.verdict)) cache[page.fingerprint] = page.verdict;
  }
  return cache;
}

export async function previousReviews(db, profileId) {
  const [rows] = await db.query(
    "SELECT review_cache FROM crm_fetch_runs WHERE profile_id=? AND status='done' AND hidden_at IS NULL AND review_cache IS NOT NULL AND finished_at >= DATE_SUB(NOW(), INTERVAL 5 DAY) ORDER BY id DESC LIMIT 20",
    [profileId]);
  return new Map(rows.reverse().flatMap(row => Object.entries(row.review_cache)));
}

// 仅压缩模型输入。按原文顺序拼接重要片段，承办、同行、日期和人数校验仍读取完整正文。
export function reviewExcerpt(raw) {
  const text = raw.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  if (text.length <= 1050) return text;
  const spans = [[0, 260]];
  const triggers = [
    /已委托|派遣单位|受托单位|招聘单位|由.{1,20}负责招聘|中标|成交|承办方|代招|人力资源.{0,10}公司/g,
    /(?:招聘|招工|需求)人数|招.{0,8}\d+\s*[人名位]|若干|人数不限|急聘|用工缺口|直招/g,
    /有限公司|公司名称|用人单位|企业名称|公司介绍|公司简介/g,
    /扩产|投产|产线|业务扩展|扩大生产|征集|外包需求|劳务合作|供应商招募/g,
    /发布时间|发布日期|报名截止|20\d\d[-年.]\d{1,2}/g,
    /工作地[区点址]|工作区域|上班地点|公司地址/g,
    /联系电话|联系方式|1[3-9]\d{9}/g,
    /\d+\s*[人名位]|招工|招聘|诚聘|岗位职责/g,
  ];
  for (const term of triggers) {
    for (const m of text.matchAll(term)) {
      if (spans.some(([from,to]) => m.index >= from && m.index + 45 < to)) continue;
      spans.push([Math.max(0, m.index - 52), m.index + 90]);
      break;
    }
  }
  const merged = [];
  for (const [start,end] of spans.sort(([a],[b]) => a-b)) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start,end]);
  }
  return merged.map(([a,b]) => text.slice(a,b)).join('\n…\n');
}
