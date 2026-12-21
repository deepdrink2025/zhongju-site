// 只持久化可复核的短摘录。网页正文、模型原始输出、联系方式不写入淘汰记录。
function clean(value, size) {
  return String(value || '').replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|(?:\d[\s-]*){7,}|(?:微信|QQ)[:：\s]*[\w-]+/gi, '…')
    .replace(/\s+/g, ' ').trim().slice(0, size);
}

function sourceLink(raw) {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || raw.length > 500 ||
        !/\.[a-z]+$/i.test(url.hostname) || /\.(?:local|internal|localhost)$/.test(url.hostname)) return '';
    for (const key of [...url.searchParams.keys()]) {
      if (/token|auth|secret|session|password|signature|key|phone|mobile|email|^utm_/i.test(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

function evidence(page, lead, reason) {
  const body = String(page.text || '');
  const term = /委托|承办|结束|同行/.test(reason) ? /委托|派遣单位|招聘单位|受托|中标|成交|劳务公司|人力资源/
    : /日期|时效|期限/.test(reason) ? /发布|截止|20\d\d[-年]/
    : /(?:招聘|招工|需求)人数|\d{2,}\s*[人名]|扩产|投产|新增产线|征集|劳务外包|寻源/;
  const at = body.search(term);
  const quote = page.quote || lead?.excerpt;
  const start = Math.max(0, at - 45);
  const fragment = quote && body.includes(quote) ? quote : '';
  const sample = at >= 0 ? body.slice(start, start + 140) : fragment || body.slice(0, 140);
  return clean(fragment && !sample.includes(fragment) ? sample + ' … ' + fragment : sample, 220);
}

export function candidateItem(stage, reason, page = {}, lead) {
  const group = lead?.opportunity_group || page.group;
  return {
    stage, reason: clean(reason, 80), group, company: clean(lead?.company, 100),
    title: clean(page.title, 120), url: sourceLink(page.url || lead?.source_url),
    query: clean(page.query, 90), signal: page.signal, date: String(page.date || '').match(/^20\d{2}[-./年]\d{1,2}[-./月]\d{1,2}/)?.[0],
    excerpt: evidence(page, lead, reason),
  };
}

// 初筛、未核对与模型判断按链接统计。入库校验与去重按需求统计，同页可有多家企业。
export function candidateReport(state, leads = []) {
  const items = [...state.rejections];
  const handled = new Set([...state.rejectedUrls, ...leads.map(l => l.source_url_key)]);
  for (const [url, page] of state.opened) {
    if (!handled.has(url)) items.push(candidateItem(page.verdictStage || 'model', page.verdict || '模型未提交该页商机', page));
  }
  for (const [url, page] of state.searchPages) {
    if (state.opened.has(page.finalUrl || url)) continue;
    if (page.openError) items.push(candidateItem('open', page.openError, page));
    else if (page.ref) items.push(candidateItem('reserve', state.stopReason || '本轮未选中核对', page));
    else items.push(candidateItem('screen', page.screenReason || '同一搜索词下排序靠后', page));
  }
  return {
    searches: state.searches, links: state.searchPages.size, shortlisted: state.searchHits, checked: state.fetched,
    submitted: state.submitted, qualified: leads.length,
    A: leads.filter(l => l.opportunity_group === 'A').length, B: leads.filter(l => l.opportunity_group === 'B').length,
    items,
  };
}
