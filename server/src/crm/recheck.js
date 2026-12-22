import { checkLeadEvidence, normalizeExtracted, reviewReasons, urlKey } from './fetch.js';
import { inspectSource } from './channels.js';
import { articleText, classifyOpportunity } from './opportunity.js';
import { genericCompany, workplaceJob } from './workplace.js';
import { hiringFacts } from './hiring.js';
import { leadPriority, demandRegion } from './priority.js';
import { isClientCompany } from './retrieve.js';

function availability(page) {
  if (/robots/i.test(page.error)) return '来源网站限制自动访问，需人工确认原公告';
  if (/certificate|TLS|SSL/i.test(page.error)) return '来源网站证书校验失败，无法重新核对正文';
  if (page.error) return '来源详情页读取失败，请人工核实是否仍有效';
  if (!page.text?.trim()) return '来源页没有返回可核对的公开正文';
  if (/^(?:404|页面不存在)|您访问的页面不存在|页面已删除|该信息已删除/.test(page.text.trim().slice(0,220))) return '来源详情页已失效，未能核实当前岗位';
  if (page.final && urlKey(page.final) !== urlKey(page.url)) return '原链接发生跳转，需核实新页面与原商机是否一致';
}

function concise(text) {
  return String(text || '').replace(/\s+/g,' ').replace(/(?:\d[ -]*){7,}/g,'…').trim().slice(0,145);
}

// 仅从当前详情重取连续原文。不同站点的 Markdown、字段顺序会变化，
// 原摘录丢失时，仅对单位、岗位与人数可以交叉核实的结构化详情重建摘录。
function currentQuote(row, article) {
  const plain = v => v.normalize('NFKC').replace(/[\s*#|]/g,'');
  if (row.excerpt && plain(article).includes(plain(row.excerpt))) return row.excerpt;
  const rows = article.split('\n');
  const at = rows.findIndex(line => /公司名称|用人单位/.test(line) && plain(line).includes(plain(row.company)));
  if (at < 0) return row.excerpt;
  const block = rows.slice(Math.max(0,at-4),at+9).join('\n');
  const title = rows.slice(Math.max(0,at-4),at).find(s=>s.trim().length>=2 && row.summary.includes(s.trim()) && /工|员|师|岗|司机/.test(s));
  const count = block.match(/(?:招聘)?人数\s*[:：]?\s*(\d+)人/);
  return title && count && row.summary.includes(count[1]+'人') ? block : row.excerpt;
}

function assess(row, page, policy) {
  const date = row.published_at instanceof Date ? row.published_at.toISOString().slice(0,10) : row.published_at;
  const lead = normalizeExtracted({ ...row, source_url: page.url, published_at: date, intermediary: Boolean(row.intermediary) }, '');
  const reasons = [];
  const unavailable = availability(page);
  const text = unavailable ? '' : page.text;
  const article = articleText(text);
  const title = article.split('\n',1)[0].slice(0,150);
  const source = inspectSource({url:page.url, pageText:text, title, publish_date:date},policy);
  if (source.reason) reasons.push(source.reason);
  if (policy.requireDate && !date) reasons.push('未保存可核实的发布日期');
  if (source.date && date && source.date !== date) reasons.push('来源发布日期与入库时不一致，需确认是否为原公告');
  if (isClientCompany(row.company)) reasons.push('该单位为客户自身');
  if (unavailable) reasons.push(unavailable);
  if (text) lead.excerpt = currentQuote(lead,article);
  // 历史摘录可修正待审标题，但无法访问的详情始终保留待审，不能冒充本次核实。
  const archived = unavailable && workplaceJob(lead, articleText(lead.excerpt)) ? lead.excerpt : '';
  const decision = text || archived ? classifyOpportunity(lead, { text: text || archived, title, date }) : {};
  if (decision.reason) reasons.push(decision.reason);
  const unresolved = genericCompany(row.company) && !decision.reported_company;
  if (unresolved && !decision.reason) reasons.push('单位仅为泛称，未提供可识别的企业名称');
  const blocked = Boolean(source.reason || unresolved || isClientCompany(row.company) ||
    /(?:少于10人|当年|往年扩产|已暂停招聘|承办单位|同行|招聘广告|列表页|搜索页|代理机构)/.test(decision.reason || ''));
  const { proof: found, ...flags } = decision;
  const proof = text && found;
  const candidate = { ...lead, ...flags, review_reasons: [...(lead.review_reasons || []), ...(flags.review_reasons || [])] };
  const verified = proof ? checkLeadEvidence(candidate,text) : candidate;
  reasons.push(...reviewReasons(verified));
  const details = proof?.text || [lead.excerpt,lead.summary].filter(Boolean).join('。');
  const region = flags.region || demandRegion(lead,details);
  const identity = flags.reported_company ? { company: flags.company, company_key: flags.company_key } : {};
  const estimated = !proof;
  const facts = /本次招聘.+明确少于10人/.test(decision.reason || '') ? hiringFacts(article)
    : /摘要写明合计少于10人/.test(decision.reason || '') ? hiringFacts(lead.summary) : hiringFacts(details);
  const priority = leadPriority({...verified,region},proof || {
    text: details, facts, estimated, expansion: /往年扩产/.test(decision.reason || '') ? false : undefined,
    direct: genericCompany(row.company) || /暂停招聘|已关闭/.test(decision.reason || '') ? false : undefined,
  });
  const headcount = article.match(/(?:招聘|招工|需求)人数\s*[:：]?\s*\d+\s*[名人位]/)?.[0];
  const conflicting = article.match(/(?:质检员|车间辅助工|装配包装|终检|数控磨床|操作工|普工|维修工|钳工|分拣员|包装工|司机|叉车|调试工)\s*[:：]?\s*[\d一二三四五六七八九十]+\s*[人名位]/g);
  const evidence = concise(
    facts.kind === 'small' && headcount ? headcount
    : /摘要写明合计/.test(decision.reason || '') ? lead.summary
    : /已暂停招聘/.test(decision.reason || '') ? '该职位已暂停招聘'
    : proof?.facts?.label === '人数表述冲突' && headcount ? [headcount, ...new Set(conflicting)].join('、')
    : unavailable ? '上次摘录　' + lead.excerpt : lead.excerpt);
  return { priority, region, identity, excerpt: lead.excerpt, blocked, reasons:[...new Set(reasons)], evidence, intermediary: verified.intermediary };
}

// 仅复核已登记来源。任何来源有明确否决证据均不得自动发布。
export function reassessLead(row, pages, policy) {
  const sources = new Set([row.source_url,...(row.pages || []).map(p=>p.url)].map(urlKey).filter(Boolean));
  const results = pages.filter(p=>p.id===row.id && sources.has(urlKey(p.url))).map(p=>assess(row,p,policy));
  if (!results.length || [...sources].some(url => !pages.some(p=>p.id===row.id && urlKey(p.url)===url))) throw Error('缺少待审来源 ' + row.id);
  const result = results.find(r => r.blocked) || results.find(r=>!r.reasons.length) || results[0];
  const status = result.reasons.length ? 'review' : 'pool';
  return {
    ...result.identity, status, region:result.region, priority_json: result.priority, intermediary:result.intermediary ? 1 : 0,
    excerpt: status==='pool' ? result.excerpt : row.excerpt,
    review_json: status==='pool' ? null : {
      reasons: result.reasons, blocked: result.blocked, checked_at: new Date().toISOString(), evidence:result.evidence,
    },
  };
}
