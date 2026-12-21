import { normalizeCompany } from './rules.js';

export const OPPORTUNITY_RULES = [
  '只收录公告正文明确显示需求单位尚未确定承办方、正在对外招标、采购或征集服务商的需求。普通直招、扩产消息不能单独作为依据。',
  '排除已委托、已确定派遣或招聘服务单位、已中标成交的项目，以及人力、劳务、呼叫中心外包等公司自己发布的招聘广告。区分招标代理与实际承办方。',
  '列表页、搜索页只能用于发现公告。必须打开单条公告详情页，以该页为来源，摘录正在寻找承办方的原文。排除项不得写入 leads 或作为商机推荐。',
].join('');

const compact = value => value.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff|*#]/g, '');
const clauses = text => text.split(/[。;!?]/);

// 必访入口照常打开。引用时检查跳转后的真实路径、查询参数，兼容用 index.php?id=… 展示详情的站点。
function directoryUrl(url) {
  const { hostname, pathname, searchParams } = new URL(url);
  let path;
  try { path = decodeURIComponent(pathname).toLowerCase(); } catch { return true; }
  const leaf = path.split('/').pop().replace(/\.(?:s?html?|aspx?|php|jsp|do|action)$/, '');
  if (/^(?:search|so)\./.test(hostname) || /(?:^|\/)(?:search(?:results?)?|sousuo|list|搜索|检索)(?:[./_-]|$)/.test(path)) return true;
  if (/(?:list|search|results?)(?:[_-]?\d+)*$/.test(leaf) || /\/page\/\d+$/.test(path)) return true;
  let detailId = false;
  for (const [name, value] of searchParams) {
    const key = name.toLowerCase();
    if (/^(?:q|wd|kw|words?|keywords?|search(?:word|key|text|query)?|query|page(?:no|num|size|index)?|pageno|pn)$/.test(key)) return true;
    if (/^(?:action|method|view|type|mod|a)$/.test(key) && /^(?:list|search|index)$/i.test(value)) return true;
    if (/^(?:(?:notice|article|news|content|info|detail|bid|job|project)?id|aid|uuid)$/.test(key) && value) detailId = true;
  }
  return !detailId && (!leaf || /^(?:index|home|jobs|notices|news|zhaopin|category|channel|gkzb|招标公告|公告列表)(?:[_-]?\d+)?$/.test(leaf));
}

function directoryContent(text) {
  const body = compact(text);
  if (/(?<!返回|查看|回到)(?:搜索结果|检索结果|(?:公告|职位|招聘信息|招标信息)列表)/.test(body)) return true;
  if (/共(?:找到|有|计)?\d+条(?:记录|信息|结果)|上一页.{0,40}下一页/.test(body)) return true;
  // 不透明地址的聚合页也可能只有一串公告标题。详情的网页标题和正文标题常重复，只算一次。
  const headings = new Set();
  for (const line of text.split(/[\r\n]+/)) {
    const title = compact(line).match(/^.{1,100}(?:招标|采购|磋商|询价|比选)公告/);
    if (title) headings.add(title[0]);
  }
  return headings.size > 1;
}

// 行业词须与企业名相连，采购标的中单独出现“劳务派遣”“人力资源”不表示承办方已确定。
const PROVIDER = /(?:人力(?:资源)?|人才服务|劳务|呼叫中心|外包|BPO)(?:派遣|管理|服务|咨询|科技|开发|外包|集团|股份|有限|责任|分|\([^)]+\)){0,6}(?:公司|集团)/i;
const PROVIDERS = new RegExp(PROVIDER, 'gi');
const HIRING = /(?<!代理|委托)招聘(?!代理|外包|服务)|招工|招录|诚聘|急聘|诚招|招募员工|招收|应聘|简历|薪资|月薪/;
const RESULT = /(?:(?:中标|成交|中选|入围|定标|废标|流标|终止|合同签订|合同)(?:候选人)?|结果|单一来源采购)(?:公告|公示)(?!发布后|发布之日|将于|将在)/;
const AWARDED = /(?:中标|成交|中选|入围)(?:人|单位|供应商|服务商)(?:名称)?[:为]|(?:承办方|服务商|供应商|承办单位)已(?:确定|选定)|已(?:经)?(?:中标|成交|签约|确定(?:了)?(?:承办方|服务商|供应商))/;
const ENDED = /(?:报名|投标|采购|招标|项目)(?:时间)?已(?:经)?(?:截止|结束|终止)/;

function hasContractor(part) {
  if (/(?:派遣单位|派遣公司|承办单位|承办方|外包单位|承包方|服务商)(?:名称)?[:为是]+[^,、:]{1,35}(?:公司|集团)/.test(part)) return true;
  // “受采购人委托组织招标”只确定了招标代理，仍可公开征集实际服务商。
  const agency = /(?:招标|采购)代理|代理(?:招标|采购)|(?:组织|开展|进行)(?:公开)?(?:招标|采购|竞争性磋商)/.test(part);
  if (!agency && /(?:已(?:经)?|定向|指定)(?:委托|交由)|受托(?:单位|公司|机构|方|人)(?:名称)?[:为是]+[^,、:]{1,35}(?:公司|集团)/.test(part)) return true;
  if (!agency && /(?:现委托|委托给)[^,]{1,35}公司(?:负责|承接|承办|承包)(?!招标|采购)/.test(part)) return true;

  // 兼容表格中的“招聘单位  某人力公司”和正文中“由某人力公司统一派遣”等正反两种语序。
  for (const match of part.matchAll(PROVIDERS)) {
    const before = part.slice(Math.max(0, match.index - 48), match.index);
    const end = match.index + match[0].length;
    const after = part.slice(end, end + 48);
    // “遴选一家劳务公司负责派遣”“须为有资质的人力资源公司”是资格或履约要求。
    if (/(?:[一二三两\d]家|任何|合格的?|符合条件的?|有资质的?|中标的?|具[有备][^,]{0,16}的)$/.test(before)) continue;
    if (/(?:受托|派遣|招聘|招录|用人|用工|发布|签约)(?:单位|公司|主体|机构|方|人)(?:名称)?[:为是]*[^,、:]{0,24}$/.test(before)) return true;
    if (!agency && (/(?:受.{1,25}委托,?|(?<!待|未)委托给?(?!一家|第三方))[^,]{0,20}$/.test(before)
      || /^受(?:托|.{1,25}委托)/.test(after))) return true;
    if (!agency && /由[^,]{0,24}$/.test(before) && /^负责/.test(after)) return true;
    if (/^(?:现|公开|面向社会|负责|统一|组织|代为|进行|本次|此次|对外)*(?:招聘(?!代理|服务|外包)|招工|诚聘|急聘|(?:劳务)?派遣|承办|承接|承包)/.test(after)) return true;
    if (/^(?:正式)?签订.{0,10}(?:合同|协议)|^派往|^为.{0,12}(?:派遣单位|招聘单位|单一来源供应商)/.test(after)) return true;
  }
  return false;
}

const SERVICE = /派遣|外包|劳务|人力资源|人事托管|委托招聘|代理招聘|招聘(?:代理|服务)|用工服务|呼叫中心/;
const TENDER = /(?:公开|邀请)招标|(?:招标|采购|征集|遴选|比选|询价|询比|谈判|磋商|竞价|招选|发包)公告|竞争性(?:磋商|谈判)|询比价|欢迎.{0,16}(?:投标|报价)/;
const PURCHASE = /(?:现|拟|公开|计划|对外)(?:采购|招标|比选|遴选|询价)|(?:派遣|外包|服务|项目)(?:招标|采购)(?:需求|项目|,|$)/;
const SEEKING = /(?:寻求?|招募(?!对象)|征集|选聘|选取|遴选|招选|比选|招标选择|邀请|诚邀|现需)[^,]{0,30}(?:承办|承接|服务商|供应商|合作方|合作伙伴|合作单位|外包商|服务机构|服务单位|人力资源(?:服务)?公司|劳务公司)(?!的?(?:客服|人员|员工|岗位|专员))/;

function seeksProvider(part, index, parts) {
  if (SEEKING.test(part)) return true;
  if (SERVICE.test(part) && (TENDER.test(part) || PURCHASE.test(part))) return true;
  // 采购标的和采购方式有时分两句列出。
  return index > 0 && SERVICE.test(parts[index - 1]) && /^(?:现|本项目|采购方式:)/.test(part) && TENDER.test(part);
}

function isAgent(body, company) {
  for (const prefix of ['采购代理机构', '招标代理机构', '招标代理', '采购代理']) {
    if (body.includes(prefix + ':' + company) || body.includes(prefix + '为' + company)) return true;
  }
  const position = body.indexOf(company + '受');
  return position >= 0 && /^受[^,。;]{1,40}委托/.test(body.slice(position + company.length));
}

/** 只有正文能证明需求，检索标题和模型字段只可补充否决证据。 */
export function opportunityRejection(lead, { text, title = '' }) {
  const article = text.split(/\n\s*(?:相关推荐|相关公告|相关阅读|上一篇|下一篇)[:：\s]/, 1)[0];
  if (directoryUrl(lead.source_url_key) || directoryContent(article) || directoryContent(title)) {
    return '来源是列表页或搜索页，缺少公告详情页';
  }
  const body = compact(article);
  const company = compact(lead.company);
  const key = normalizeCompany(company);
  const normalizedBody = normalizeCompany(body);
  if (!key || !normalizedBody.includes(key)) return '来源正文中没有该需求单位';
  if (isAgent(normalizedBody, key)) return '提交的单位是代理机构';

  const extra = compact([title, lead.demand_type, lead.summary, lead.excerpt].join('。'));
  if (PROVIDER.test(company) && HIRING.test(body + extra)) return '人力、劳务或外包公司的招聘广告';
  const parts = clauses(body);
  for (const part of [...parts, ...clauses(extra)]) {
    const normalized = part.replace(/中标\(成交\)|成交\(中标\)/g, '成交');
    if (RESULT.test(normalized) || AWARDED.test(normalized) || ENDED.test(normalized) || hasContractor(normalized)) {
      return '公告已指定承办单位或项目已结束';
    }
  }
  if (!parts.some(seeksProvider)) return '正文未明确对外寻找承办方';
  return '';
}
