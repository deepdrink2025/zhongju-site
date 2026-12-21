import { shanghaiParts } from './rules.js';

/** 搜索阶段分配详情页名额。排序信号不代替打开原文和入库时的商机核验。 */
export const SEARCH_DEPTH = 24;
const RESULTS_PER_QUERY = 6;

export const CHANNEL_GUIDE = [
  '按方案的地域、时效、行业和排除条件找需求方。以下搜索顺序优先于旧方案的渠道排序，不改变收录条件。',
  '优先查企业官网的供应商招募、业务合作、供应商登记公告，以及企业官方公众号的合作邀请。其次查行业协会、商会及地方产业媒体转发的企业需求，追溯原始详情页。招聘站只用于核对明确的对外合作需求。',
  '分批换渠道搜索。每次用一个地名和一个具体业务场景搭配一个征集用语，例如“生产线外包 供应商招募”“仓储装卸 外包供应商寻源”“分拣业务外包 诚邀合作”“招聘外包 服务商征集”“劳务派遣 合作机构遴选”。仅选方案允许的场景。公众号可用 site:mp.weixin.qq.com 限定。不要堆叠地名、不要搜求职岗位。',
  '优先打开标为“征集”的编号，仍需核实需求单位、公告发布日期、截止时间、区域和承办方是否已经确定。若只找到广告或过期信息，换行业、渠道和地域补搜。不要将渠道排名作为入库依据。',
].join('');

const SERVICE = /外包|劳务|派遣|人力资源|用工|代招|代理招聘|招聘服务|人事托管|呼叫中心/;
const SOLICITATION = /征集|招募|寻源|遴选|比选|招选|诚邀|选聘|招标|询价|寻找|寻求|采购公告|邀请报名|公开采购|拟采购/;
const PARTNER = /服务商|供应商|承办方|承接方|服务机构|合作机构|合作伙伴|合作单位|合作方|外包商|承包商|劳务公司/;
// “供应商管理”岗位、网页尾部的相关推荐都可能散落命中多个词。优先看同一短句内的征集。
const INVITATION = new RegExp(
  '(?:' + SOLICITATION.source + ')[^。；！？]{0,32}(?:' + PARTNER.source + ')'
  + '|(?:' + PARTNER.source + ')[^。；！？]{0,16}(?:' + SOLICITATION.source + ')'
  + '|(?:外包|派遣|劳务|人事托管|人力资源|招聘服务)[^。；！？]{0,16}(?:寻源|征集|遴选|比选|招选|采购公告|招标|询价)'
  + '|(?:公开采购|拟采购|比选|遴选)[^。；！？]{0,24}(?:派遣|外包|劳务|人力资源服务)'
);
const JOB_SITE = /(^|\.)(?:zhaopin|51job|zhipin|liepin|quanzhi|597|jingyuzhipin|qushigong|youjupin|job5156|58)\.(?:com|cn)$|^(?:job|jobs|jiuye|gxjy)\./;
const JOB_AD = /职位描述|岗位职责|岗位要求|职位要求|任职要求|投递简历|申请职位|薪资待遇|元[\/每]月|月薪|五险一金|招聘简章|校园招聘|招聘信息|直招|普工招聘|招工启事/;
const BID_SITE = /(?:zhaobiao|zbcg|ebidding|bidcenter|qianlima|chinabidding|cebpubservice)\.|maituobao|yfbzb|乙方宝|知了标讯|招投标|招标(?:与)?采购.{0,5}(?:网|平台)|阳光采购网|招标网|采招网|招标公告|投标邀请书/i;
const PUBLIC_SITE = /(^|\.)ccgp[\w-]*\.gov\.cn\b|政府采购|公共资源交易|国有企业采购|国企采购|事业单位采购/;
const CLOSED = /中标(?:结果|候选人)?(?:公告|公示)|成交(?:结果)?(?:公告|公示)|已截止|(?:已|定向)委托|派遣单位[:：]|受托单位[:：]/;
const articleText = text => String(text || '').split(/\n\s*(?:相关推荐|相关公告|相关阅读|上一篇|下一篇)[:：\s]/, 1)[0];

export function channelPolicy(prompt, today) {
  // 只读明确的排除语句，不能因允许政府采购的方案提到“招标”就排除该渠道。
  const excluded = (prompt.match(/(?:不检索|不收录|不搜索|排除|不包含|不考虑)[^。；;\n]{0,180}/g) || []).join('。');
  const period = prompt.match(/近\s*(\d{1,3})\s*天(?:（[^）]{0,50}）)?内?发布/);
  return {
    omitBids: /招投标|招标平台|招标公告平台/.test(excluded),
    omitPublic: /政府采购|公共资源交易/.test(excluded),
    today: Date.parse(today),
    days: Number(period?.[1] || prompt.match(/近\s*(\d{1,3})\s*天/)?.[1]),
    recentOnly: Boolean(period),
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

export function channelQuery(raw, index) {
  const query = raw.trim().replace(/\s+/g, ' ');
  // 保留联系人补查、定向站点和已明确描述供需的检索词。仅补充缺少征集方向的泛用工搜索。
  if (!SERVICE.test(query) || SOLICITATION.test(query) || PARTNER.test(query)
      || /电话|联系|官网|地址|site:|公司|集团|登记/.test(query)) return query;
  return query + ' ' + ['供应商招募', '征集合作单位', '外包服务商寻源'][index % 3];
}

function scoreResult(row, policy) {
  const host = new URL(row.url).hostname.replace(/^www\./, '');
  const title = String(row.title || '');
  const article = articleText(row.pageText);
  const header = [host, title, row.media, article.slice(0, 120)].join(' ');
  if ((policy.omitPublic && PUBLIC_SITE.test(header)) || (policy.omitBids && BID_SITE.test(header))) return null;
  if (CLOSED.test(title)) return null;

  const date = publishedDay(row, article);
  const age = (policy.today - Date.parse(date)) / 86400000;
  const dated = Number.isFinite(age) && policy.days > 0;
  const recent = dated && age >= 0 && age <= policy.days;
  if (policy.recentOnly && dated && !recent) return null;
  const deadline = labeledDate(article, /(?:报名|响应文件递交|投标)截止(?:时间|日期)?\s*[:：为]?\s*(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})\b/);
  if (Date.parse(deadline) < policy.today && !/延期|延长|更正/.test(title + article)) return null;

  const sources = [...new Set([row.content, row.snippet, row.pageText].filter(Boolean))]
    .map(s => articleText(s).replace(/\s+/g, ' ').trim());
  const text = [title, ...sources].join('。');
  const service = SERVICE.test(text);
  const intent = SOLICITATION.test(text);
  const partner = PARTNER.test(text);
  const buyer = service && INVITATION.test(text);
  if (!buyer && (JOB_SITE.test(host) || JOB_AD.test(text))) return null;

  const signal = buyer ? '征集' : service && (partner || intent) ? '服务需求' : '待核对';
  const score = (buyer ? 12 : 0) + (service ? 4 : 0) + (partner ? 2 : 0) + (intent ? 2 : 0)
    + (recent ? 6 : dated ? -10 : 0) + (row.pageText ? 1 : 0)
    + (SOLICITATION.test(title) ? 3 : 0) - (CLOSED.test(text) ? 8 : 0);
  const preview = sources.find(s => INVITATION.test(s)) || sources.find(s => SOLICITATION.test(s)) || sources[0] || '';
  const start = Math.max(0, preview.search(INVITATION.test(preview) ? INVITATION : SOLICITATION) - 36);
  return { row, host, signal, date: date || undefined, score, snippet: preview.slice(start, start + 120) };
}

// 先取不同站点，再用同站的其他需求补位。优质线索不因同域名（例如公众号）被直接丢弃。
export function rankSearchResults(rows, policy) {
  const ranked = rows.map(row => scoreResult(row, policy)).filter(Boolean).sort((a, b) => b.score - a.score);
  const selected = [];
  const hosts = new Set();
  for (const candidate of ranked) {
    if (hosts.has(candidate.host) && candidate.signal !== '征集') continue;
    selected.push(candidate);
    hosts.add(candidate.host);
    if (selected.length >= RESULTS_PER_QUERY) return selected;
  }
  return selected.concat(ranked.filter(c => !selected.includes(c))).slice(0, RESULTS_PER_QUERY);
}
