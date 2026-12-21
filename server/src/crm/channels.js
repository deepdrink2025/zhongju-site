import { cooperationSignal, directorySource, employmentSignal, peerHiringTitle } from './opportunity.js';
import { shanghaiParts } from './rules.js';

/** 搜索阶段分配详情页名额。排序信号不代替打开原文和入库时的商机核验。 */
export const SEARCH_DEPTH = 40;
const RESULTS_PER_QUERY = 6;

export const CHANNEL_GUIDE = [
  '遵守方案地域、时效和排除渠道。由搜索引擎在公开网页自由发现来源，忽略旧方案中指定或优先的网站、入口、平台和分组配额。不使用域名、网站名、site 语法或平台名限定检索。',
  '以地点搭配岗位、行业或业务场景搜索，日期和排除条件由系统添加。优先核对近期具名企业的详情及用工证据。',
].join('');

const SERVICE = /外包|劳务|派遣|人力资源|用工|代招|代理招聘|招聘服务|人事托管|呼叫中心/;
const SOLICITATION = /征集|招募|寻源|遴选|比选|招选|诚邀|选聘|招标|询价|寻找|寻求|采购公告|邀请报名|公开采购|拟采购/;
const PARTNER = /服务商|供应商|承办方|承接方|服务机构|合作机构|合作伙伴|合作单位|协作单位|外包单位|合作方|外包商|承包商|劳务公司/;
// “供应商管理”岗位、网页尾部的相关推荐都可能散落命中多个词。优先看同一短句内的征集。
const INVITATION = new RegExp(
  '(?:' + SOLICITATION.source + ')[^。；！？]{0,32}(?:' + PARTNER.source + ')'
  + '|(?:' + PARTNER.source + ')[^。；！？]{0,16}(?:' + SOLICITATION.source + ')'
  + '|(?:外包|派遣|劳务|人事托管|人力资源|招聘服务)[^。；！？]{0,16}(?:寻源|征集|遴选|比选|招选|采购公告|招标|询价)'
  + '|(?:公开采购|拟采购|比选|遴选)[^。；！？]{0,24}(?:派遣|外包|劳务|人力资源服务)'
);
const JOB_SITE = /(^|\.)(?:zhaopin|51job|zhipin|liepin|quanzhi|597|jingyuzhipin|qushigong|youjupin|job5156|58)\.(?:com|cn)$|^(?:job|jobs|jiuye|gxjy)\./;
const JOB_AD = /职位描述|岗位职责|岗位要求|职位要求|任职要求|投递简历|申请职位|薪资待遇|元[\/每]月|月薪|五险一金|招聘简章|校园招聘|招聘信息|直招|普工招聘|招工启事/;
const BID_SITE = /(?:zhaobiao|zbcg|ebidding|bidcenter|qianlima|chinabidding|cebpubservice)\.|maituobao|yfbzb|乙方宝|知了标讯|招投标|招标(?:与)?采购.{0,5}(?:网|平台)|采购与招标|阳光采购网|招标网|采招网|招标公告|招标编号|投标邀请书|<\d{4}年标讯>/i;
const BID_PORTAL = /(?:^|\.)(?:ygbid\.com|ztgxzb\.cn|zchyzb\.com|zhongcaigou\.com|ygcgfw\.com|zc\.sdtdfz\.com)$/i;
const PUBLIC_SITE = /(^|\.)ccgp[\w-]*\.gov\.cn\b|政府采购|公共资源交易|国有企业采购|国企采购|事业单位采购/;
const CLOSED = /中标(?:结果|候选人)?(?:公告|公示)|成交(?:结果)?(?:公告|公示)|评标结果公示|已截止|(?:已|定向)委托|派遣单位[:：]|受托单位[:：]/;
const articleText = text => String(text || '').split(/\n\s*(?:相关推荐|相关公告|相关阅读|上一篇|下一篇)[:：\s]/, 1)[0];

export function channelPolicy(prompt, today) {
  // 只读明确的排除语句，不能因允许政府采购的方案提到“招标”就排除该渠道。
  const excluded = (prompt.match(/(?:不检索|不收录|不搜索|排除|不包含|不考虑)[^。；;\n]{0,180}/g) || []).join('。');
  const period = prompt.match(/近\s*(\d{1,3})\s*天(?:（[^）]{0,50}）)?内?发布/);
  return {
    excluded,
    omitBids: /招投标|招标平台|招标公告平台/.test(excluded),
    omitPublic: /政府采购|公共资源交易/.test(excluded),
    omitInvestment: /园区招商/.test(excluded),
    today: Date.parse(today),
    days: Number(period?.[1] || prompt.match(/近\s*(\d{1,3})\s*天/)?.[1]),
    recentOnly: Boolean(period),
    requireDate: /明确标注发布日期|仅收录.{0,12}明确发布日期/.test(prompt),
  };
}

// 仅处理有明确标签的日期。正文发布日期优先于搜索索引，避免把网页推荐、合同年份当成发布日期。
function labeledDate(text, label) {
  const match = text.match(label);
  if (!match) return '';
  const day = [match[1], match[2].padStart(2, '0'), match[3].padStart(2, '0')].join('-');
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(day) ? day : '';
}

function publishedDay(row, article) {
  const explicit = labeledDate(article.slice(0, 1200), /(?:发布日期|发布时间|发布于)\s*[:：]?\s*(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})\b/);
  if (explicit) return explicit;
  const source = String(row.publish_date || row.published_at || '').trim();
  // 例如 UTC 的 16 点是上海次日零点，不能直接截前 10 个字符。
  if (/(?:Z|[+-]\d\d:?\d\d)$/i.test(source) && Number.isFinite(Date.parse(source))) {
    return shanghaiParts(new Date(source)).day;
  }
  return labeledDate(source, /^(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})(?!\d)/);
}

const CONTACT_QUERY = /联系电话|电话|联系方式|官网地址|工商登记/;

// 深度搜索协议单独接收语法，其他接口仍使用原关键词。最终仍按上海日期和详情原文核验。
export function searchOptions(query, policy) {
  if (CONTACT_QUERY.test(query)) return {};
  const operators = [];
  if (policy.recentOnly && policy.days > 0 && Number.isFinite(policy.today) && !/\b(?:after|before):/i.test(query)) {
    const isoDay = offset => new Date(policy.today + offset * 86400000).toISOString().slice(0, 10);
    operators.push('after:' + isoDay(-policy.days - 1), 'before:' + isoDay(1));
  }
  if (policy.omitPublic) operators.push('-site:ccgp.gov.cn', '-"政府采购公告"');
  if (policy.omitBids) operators.push('-site:qianlima.com', '-site:bidcenter.com.cn', '-"招标公告"');
  operators.push('-"中标结果公告"', '-"成交结果公告"');
  return {
    operators: operators.join(' '),
    intent: '查找近期具体企业批量直招至少10人、业务扩展、扩产投产、新增产线、用工缺口或人力服务合作的原文详情。无需明确征集服务商。避开已委托项目、同行招聘广告、列表和营销推广。',
  };
}

// 站点及日期操作符不能由模型或旧方案指定。禁用来源由 searchOptions 和 inspectSource 双重处理。
export function channelQuery(raw) {
  return raw.normalize('NFKC')
    .replace(/-?(?:site|domain|inurl|intitle|before|after|filetype)\s*:\s*\S+|(?:https?:\/\/|www\.)\S+|(?:[\w-]+\.)+[a-z]{2,}\b\S*/gi, ' ')
    .replace(/微信公众号|微信公众平台|公众号|企业官网|公司官网|官方网站|官网|BOSS直聘|58同城|智联招聘|前程无忧/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

export function inspectSource(row, policy) {
  const host = new URL(row.url).hostname.replace(/^www\./, '');
  const title = String(row.title || '');
  const article = articleText(row.pageText);
  const header = [host, title, row.media, article.slice(0, 120)].join(' ');
  if ((policy.omitPublic && PUBLIC_SITE.test(header)) || (policy.omitBids && (BID_PORTAL.test(host) || BID_SITE.test(header)))) return { reason: '方案排除的采购或招投标渠道' };
  if (policy.omitInvestment && /(?:园区|开发区|产业园).{0,16}招商(?:公告|推介|引资)/.test(header)) return { reason: '方案排除的园区招商公告' };

  const date = publishedDay(row, article);
  const age = (policy.today - Date.parse(date)) / 86400000;
  const dated = Number.isFinite(age) && policy.days > 0;
  const recent = dated && age >= 0 && age <= policy.days;
  if (policy.recentOnly && dated && !recent) return { reason: '公告发布日期超出方案范围' };
  const deadline = labeledDate(article, /(?:报名|响应文件递交|投标)截止(?:时间|日期)?\s*[:：为]?\s*(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})\b/);
  if (Date.parse(deadline) < policy.today && !/延期|延长|更正/.test(title + article)) return { reason: '公告已超过报名或投标期限' };
  return { host, title, date, dated, recent };
}

function scoreResult(row, policy, reject) {
  const { reason, host, title, date, dated, recent } = inspectSource(row, policy);
  if (reason) return reject(reason);
  if (CLOSED.test(title)) return reject('标题显示项目已结束或已指定承办方');
  if (peerHiringTitle(title)) return reject('同行招聘广告');
  if (directorySource(row.url, articleText(row.pageText), title)) return reject('列表页或搜索页');

  const sources = [...new Set([row.content, row.snippet, row.pageText].filter(Boolean))]
    .map(s => articleText(s).replace(/\s+/g, ' ').trim());
  const text = [title, ...sources].join('。');
  const service = SERVICE.test(text);
  const intent = SOLICITATION.test(text);
  const partner = PARTNER.test(text);
  const evidence = articleText(row.pageText);
  const cooperation = cooperationSignal(evidence);
  const buyer = cooperation || (service && INVITATION.test(text));
  const employment = employmentSignal(text);
  const bodySignal = employmentSignal(evidence);
  const named = /[\u4e00-\u9fa5]{2,}(?:有限公司|股份公司|集团|电子厂|食品厂|包装厂|制造厂|机械厂)/.test(evidence);
  if (!buyer && !employment && /企业名录|公司名录|黄页大全|环评公示|环境影响评价/.test(title)) return reject('名录或公示缺少用工证据');
  if (!buyer && !employment && (JOB_SITE.test(host) || JOB_AD.test(text))) return reject('招聘页缺少批量用工、扩展或合作信号');

  const signal = buyer ? '征集' : employment || (service && (partner || intent) ? '服务需求' : '待核对');
  const quality = Math.min(3, Math.max(0, Number(row.rerank_score) || 0))
    + Math.min(4, Math.max(0, Number(row.authority) || 0)) / 2;
  const score = quality + (named ? 4 : 0) + (bodySignal || INVITATION.test(evidence) ? 5 : 0)
    + (cooperation || bodySignal ? 5 : 0)
    - (/施工分包|工程分包|工程劳务|桥梁工程|标段|评标结果|外包公司哪家|服务商排名/.test(title) ? 18 : 0)
    + (named && bodySignal === '批量直招' ? 9 : 0)
    - (/验收公示|环境影响|环评|银行|支行|授信|信贷|贷款|融资|投资备案|项目备案|专利|年报|怎么选|解决方案/.test(title) ? 20 : 0)
    + (buyer || employment ? 18 : 0)
    + (recent ? 6 : dated ? -10 : 0) + (row.pageText ? 1 : 0)
    - (CLOSED.test(text) ? 8 : 0)
    - (/中介转发|中介代发|中介发布/.test(text) ? 3 : 0);
  const preview = (bodySignal && !buyer ? evidence.replace(/\s+/g, ' ') : '')
    || sources.find(s => INVITATION.test(s)) || sources.find(s => SOLICITATION.test(s)) || sources[0] || '';
  const focus = employment && !buyer ? /扩产|投产|产线|直招|招聘|招工|用工缺口|\d+\s*[人名]/ : INVITATION.test(preview) ? INVITATION : SOLICITATION;
  const start = Math.max(0, preview.search(focus) - 36);
  // 缺少正文时保留可打开核实的岗位和企业动态，明显无关的信息不占模型预算。
  const relevant = buyer || employment || (service && (partner || intent)) ||
    /招工|招聘|直招|急招|急聘|用工|缺工|增产|扩建|扩张|投产|生产线|新厂|用人需求|外包需求|企业动态|工资待遇/.test(text);
  return { row, host, signal, relevant, date: date || undefined, score, snippet: preview.slice(start, start + 120) };
}

// 先取不同站点，再用同站的其他需求补位。优质线索不因同域名（例如公众号）被直接丢弃。
export function rankSearchResults(rows, policy, limit = RESULTS_PER_QUERY, onReject) {
  const ranked = rows.map(row => scoreResult(row, policy, reason => {
    onReject?.(row, reason);
    return null;
  })).filter(Boolean).sort((a, b) => b.score - a.score);
  const selected = [];
  const hosts = new Set();
  for (const candidate of ranked) {
    if (hosts.has(candidate.host) && !['征集', '批量直招', '扩产投产'].includes(candidate.signal)) continue;
    selected.push(candidate);
    hosts.add(candidate.host);
    if (selected.length >= limit) return selected;
  }
  return selected.concat(ranked.filter(c => !selected.includes(c))).slice(0, limit);
}
