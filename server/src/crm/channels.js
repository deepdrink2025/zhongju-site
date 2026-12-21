import { cooperationSignal, directorySource, employmentSignal, peerHiringTitle } from './opportunity.js';
import { shanghaiParts } from './rules.js';

/** 搜索阶段分配详情页名额。排序信号不代替打开原文和入库时的商机核验。 */
export const SEARCH_DEPTH = 40;
const RESULTS_PER_QUERY = 6;

export const CHANNEL_GUIDE = [
  '先按方案的地域、时效和排除渠道分组搜。首批同时搜索两组，A组搜企业官网、官方公众号的服务商招募、外包合作、劳务派遣寻源。B组搜本地招聘公众号、地方直聘站、企业招聘详情、项目投产新闻。只用允许的来源。',
  '每个词仅用一个地名配一个场景，如“生产线外包 供应商招募”“有限公司 招聘简章 操作工”“制造企业 扩产 招聘”“新生产线 正式投产”。可用 site:mp.weixin.qq.com。服务端自动加日期条件，不必重复写日期。',
  '优先核对标为征集、批量直招或扩产投产的详情。首批两组各选若干，后续优先补搜结果较少的一组，换城市和业务，同时覆盖地方企业新闻与官网招聘简章。未明确寻找服务商不影响B组。核实单位、发布日期、区域、是否已委托及报名时限。',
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

const JOB_QUERY = /直招|批量招|普工|操作工|急招|招工|扩产|投产|产线|扩建|用工缺口|招聘(?!外包|服务|代理)/;
const CONTACT_QUERY = /联系电话|电话|联系方式|官网地址|工商登记/;

// 深度搜索协议单独接收语法，其他接口仍使用原关键词。最终仍按上海日期和详情原文核验。
export function searchOptions(query, policy, group, channel) {
  if (CONTACT_QUERY.test(query)) return {};
  const operators = [];
  if (policy.recentOnly && policy.days > 0 && Number.isFinite(policy.today) && !/\b(?:after|before):/i.test(query)) {
    const isoDay = offset => new Date(policy.today + offset * 86400000).toISOString().slice(0, 10);
    operators.push('after:' + isoDay(-policy.days - 1), 'before:' + isoDay(1));
  }
  if (policy.omitPublic) operators.push('-site:ccgp.gov.cn', '-"政府采购公告"');
  if (policy.omitBids) operators.push('-site:qianlima.com', '-site:bidcenter.com.cn', '-"招标公告"');
  operators.push('-"中标结果公告"', '-"成交结果公告"');
  const intent = group === 'A'
    ? '查找近期具名用工企业作为需求方发布的未定承办方的服务商征集、外包发包、招聘或劳务合作邀请原文。可含商协会转发的企业需求，避开服务推销、求职招聘列表、工程施工分包及中标结果。'
    : JOB_QUERY.test(query) && !SOLICITATION.test(query)
    ? '查找近期具体企业一次直招至少10人、业务扩展、工厂扩产、新增产线或投产的详情，避开中介代招和岗位列表。'
    : '查找需求单位近期未确定承办方的公开人力服务合作、劳务外包或派遣服务需求公告，避开已委托和中标结果。';
  const focus = {
    企业公告: '优先企业官网公告栏、供应商合作栏目内用工企业自行发布的单条公告。',
    公众号: '优先企业官方微信公众号的单篇对外合作邀请。',
    商协会: '优先地方商会或行业协会转发的会员企业具体需求，排除活动报道。',
  }[channel];
  return { operators: operators.join(' '), intent: (focus || '') + intent };
}

// 只取方案中明确出现的地域。额外检索词不覆盖管理员的单一渠道、单站或排除约束。
export function cooperationChannels(prompt, policy, regions = []) {
  const primary = [], fallback = [];
  if (/(?:仅|只)(?:限|从|查|用|检索|搜索|允许|可用).{0,15}(?:网站|平台|渠道|官网|公众号|协会)|site:/i.test(prompt)) return { primary, fallback };
  const places = [...new Set([
    ...(prompt.match(/山东|河北/g) || []),
    ...regions.filter(s => typeof s === 'string' && /^[\u4e00-\u9fa5]{2,7}$/.test(s) && prompt.includes(s)),
  ])];
  if (!places.length) return { primary, fallback };
  const place = i => places[i % places.length];
  if (/企业官网|公司官网|官方网站/.test(prompt) && !/企业官网|公司官网|官方网站/.test(policy.excluded)) {
    primary.push(
      ['企业公告', place(0) + ' 有限公司 劳务外包 寻源公告'],
      ['企业公告', place(1) + ' 集团 人力资源服务商 公开征集'],
    );
    fallback.push(['企业公告', place(1) + ' 有限公司 招聘外包 供应商入库'],
      ['企业公告', place(0) + ' 企业 物流装卸外包 诚邀合作单位']);
  }
  if (/公众号|微信公众平台/.test(prompt) && !/微信|公众号/.test(policy.excluded)) {
    primary.push(
      ['公众号', 'site:mp.weixin.qq.com ' + place(0) + ' 劳务合作 服务商招募'],
      ['公众号', 'site:mp.weixin.qq.com ' + place(1) + ' 生产外包 供应商征集'],
    );
    fallback.push(['公众号', 'site:mp.weixin.qq.com ' + place(2) + ' 用工合作 人力资源机构 对接'],
      ['公众号', 'site:mp.weixin.qq.com ' + place(3) + ' 企业 劳务派遣 合作单位']);
  }
  if (/商会|协会|公开信息|多渠道/.test(prompt) && !/商会|协会/.test(policy.excluded)) {
    primary.push(
      ['商协会', place(0) + ' 商会 会员企业 劳务合作 需求对接'],
      ['商协会', place(1) + ' 行业协会 企业用工需求 人力资源服务机构 对接'],
    );
  }
  return { primary, fallback };
}

export function channelQuery(raw, index) {
  const query = raw.trim().replace(/\s+/g, ' ');
  // 保留联系人补查、定向站点和已明确描述供需的检索词。仅补充缺少征集方向的泛用工搜索。
  if (JOB_QUERY.test(query) || !SERVICE.test(query) || SOLICITATION.test(query) || PARTNER.test(query)
      || /电话|联系|官网|地址|site:|公司|集团|登记/.test(query)) return query;
  return query + ' ' + ['供应商招募', '征集合作单位', '外包服务商寻源'][index % 3];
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
  if (!buyer && !employment && (JOB_SITE.test(host) || JOB_AD.test(text))) return reject('招聘页缺少批量用工、扩展或合作信号');

  const signal = buyer ? '征集' : employment || (service && (partner || intent) ? '服务需求' : '待核对');
  const quality = Math.min(3, Math.max(0, Number(row.rerank_score) || 0))
    + Math.min(4, Math.max(0, Number(row.authority) || 0)) / 2;
  const score = quality + (named ? 4 : 0) + (bodySignal || INVITATION.test(evidence) ? 5 : 0)
    + (cooperation ? 14 : 0)
    - (/施工分包|工程分包|工程劳务|桥梁工程|标段|评标结果|外包公司哪家|服务商排名/.test(title) ? 18 : 0)
    + (named && bodySignal === '批量直招' ? 9 : 0)
    + (named && /(?:服务商|供应商|合作单位|寻源|外包)/.test(title) && buyer ? 8 : 0)
    - (/验收公示|环境影响|环评|银行|支行|授信|信贷|贷款|融资|投资备案|项目备案|专利|年报|怎么选|解决方案/.test(title) ? 20 : 0)
    + (buyer ? 12 : employment ? 18 : 0) + (service ? 4 : 0) + (partner ? 2 : 0) + (intent ? 2 : 0)
    + (recent ? 6 : dated ? -10 : 0) + (row.pageText ? 1 : 0)
    + (SOLICITATION.test(title) ? 3 : 0) - (CLOSED.test(text) ? 8 : 0)
    - (/中介转发|中介代发|中介发布/.test(text) ? 3 : 0);
  const preview = (bodySignal && !buyer ? evidence.replace(/\s+/g, ' ') : '')
    || sources.find(s => INVITATION.test(s)) || sources.find(s => SOLICITATION.test(s)) || sources[0] || '';
  const focus = employment && !buyer ? /扩产|投产|产线|直招|招聘|招工|用工缺口|\d+\s*[人名]/ : INVITATION.test(preview) ? INVITATION : SOLICITATION;
  const start = Math.max(0, preview.search(focus) - 36);
  // 标题或搜索摘要只能给出线索，不能用它们提前结束 A 组补搜。
  const openInvitation = cooperation && (!policy.requireDate || recent) &&
    !/交流大会|活动报道|项目中标|成功举办|劳务分包工程|施工分包/.test(title) &&
    /寻源|外包需求|服务商|供应商|合作单位|合作机构|用工合作|劳务合作|招聘渠道/.test(evidence);
  return { row, host, signal, openInvitation, date: date || undefined, score, snippet: preview.slice(start, start + 120) };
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
