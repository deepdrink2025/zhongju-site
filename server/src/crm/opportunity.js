import { hiringFacts, hiringTableFacts, smallReason } from './hiring.js';
import { normalizeCompany } from './rules.js';
import { genericCompany, workplaceJob } from './workplace.js';
export { genericCompany };

export const OPPORTUNITY_RULES = [
  '按方案的地域、时效和渠道限制统一筛选。具名企业直招（仅排除明确本次合计不足10人的招聘，未披露人数、若干人和跨10人的范围均保留核对）、明确扩产、业务扩展、新增产线、新厂投产或有明确劳务外包、派遣、招聘等服务需求，命中任一即可。无需明确寻找承办方，不得把潜在用工需求写成已招标。',
  '排除已委托、已确定派遣或招聘服务单位、已中标成交或截止的项目，以及人力、劳务、呼叫中心外包等同行自己招聘或代招的广告。区分招标代理与实际承办方。中介仅转发具名企业的需求、未承接招聘的，保留企业为主体并标 intermediary=true，降权待审。',
  '单位栏仅有“实体厂家”等泛称时，若同条招聘有明确的具名园区或门牌工作地址和实际岗位或人数，仍提交待审。company 保留原泛称，region 填具体工作地点，摘录保留这些字段。不得把园区当作企业。',
  '列表页、搜索页只能用于发现信息。必须打开单条公告详情页，摘录该企业需求或扩产的原文，排除项不得写入 leads。',
].join('');

const compact = value => value.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff|*#]/g, '');
const clauses = text => text.split(/[。;!?]/);

// 引用时检查跳转后的真实路径、查询参数，兼容用 index.php?id=… 展示详情的站点。
function directoryUrl(url) {
  const { hostname, pathname, searchParams } = new URL(url);
  let path;
  try { path = decodeURIComponent(pathname).toLowerCase(); } catch { return true; }
  if (/(?:^|\.)zhaopin\.com$/i.test(hostname) && /^\/zhaopin\//i.test(path)) return true;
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
const HIRING = /(?<!代理|委托)招聘(?!代理|外包|服务)|招工|直招|招录|诚聘|急聘|急招|诚招|招募员工|招收|招(?:\d+|若干|普工|操作工|装卸|分拣)|应聘|简历|薪资|月薪/;
// 同一套页面判断用于分配开页名额与正式校验，不允许搜索页、列表页充当详情。
export function directorySource(url, text, title = '') {
  return directoryUrl(url) || directoryContent(text) || directoryContent(title);
}

export function peerHiringTitle(title) {
  const header = compact(title);
  return PROVIDER.test(header) && HIRING.test(header)
    && !/转发|转载|代发信息|征集|遴选|招募服务商|采购公告|寻源公告/.test(header);
}

const RESULT = /(?:(?:中标|成交|中选|入围|定标|废标|流标|终止|合同签订|合同)(?:候选人)?|结果|单一来源(?:采购)?|候选成交供应商|成交候选供应商|评标结果)(?:公告|公示)(?!发布后|发布之日|将于|将在)/;
const AWARDED = /(?:中标|成交|中选|入围)(?:人|单位|供应商|服务商)(?:名称)?[:为]|(?:承办方|服务商|供应商|承办单位)已(?:确定|选定)|已(?:经)?(?:中标|成交|签约|确定(?:了)?(?:承办方|服务商|供应商))/;
const ENDED = /(?:报名|投标|采购|招标|项目)(?:时间)?已(?:经)?(?:截止|结束|终止)/;

function hasContractor(part) {
  if (/(?:已将|现将)[^,]{1,25}(?:交给|交由|委托给?|外包给)[^,]{1,35}(?:公司|集团)/.test(part)) return true;
  if (/(?:已|现|定向)?委托(?:给)?[^,、:]{1,35}(?:公司|集团)(?:代招|招聘|承接|承办|提供派遣|负责(?:招聘|派遣|外包))/.test(part)
      && !/(?:未|不|拟)委托(?:任何|一家|第三方)?/.test(part)) return true;
  if (/(?:由|交由)[^,、:]{1,35}(?:公司|集团)(?:统一|全权|具体)?(?:承接|承办|代招|负责招聘|负责派遣)/.test(part)
      && !/(?:招标代理|采购代理|中标后|拟由|将由中标)/.test(part)) return true;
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
    if (/(?:受托|派遣|招聘|招录|用人|用工|签约)(?:单位|公司|主体|机构|方|人)(?:名称)?[:为是]*[^,、:]{0,24}$/.test(before)) return true;
    if (!agency && (/(?:受.{1,25}委托,?|(?<!待|未)委托给?(?!一家|第三方))[^,]{0,20}$/.test(before)
      || /^受(?:托|.{1,25}委托)/.test(after))) return true;
    if (!agency && /由[^,]{0,24}$/.test(before) && /^负责/.test(after)) return true;
    if (/^(?:现|公开|面向社会|负责|统一|组织|代为|进行|本次|此次|对外)*(?:直招|代招|招聘(?!代理|服务|外包)|招工|诚聘|急聘|(?:劳务)?派遣|承办|承接|承包)/.test(after)) return true;
    if (/^(?:正式)?签订.{0,10}(?:合同|协议)|^派往|^为.{0,12}(?:派遣单位|招聘单位|单一来源供应商)/.test(after)) return true;
  }
  return false;
}

const SERVICE = /派遣|外包|劳务|人力资源|人事托管|委托招聘|代理招聘|招聘(?:代理|服务)|用工服务|呼叫中心/;
const TENDER = /(?:公开|邀请)招标|(?:招标|采购|征集|遴选|比选|询价|询比|谈判|磋商|竞价|招选|发包)公告|竞争性(?:磋商|谈判)|询比价|欢迎.{0,16}(?:投标|报价)/;
const PURCHASE = /(?:现|拟|公开|计划|对外)(?:采购|招标|比选|遴选|询价)|(?:派遣|外包|服务|项目)(?:招标|采购)(?:需求|项目|,|$)/;
const SEEKING = /(?:寻求?|招募(?!对象)|征集|选聘|选取|遴选|招选|比选|招标选择|邀请|诚邀|现需)[^,]{0,30}(?:承办|承接|服务商|供应商|合作方|合作伙伴|合作单位|合作机构|协作单位|外包单位|外包商|服务机构|服务单位|人力资源(?:服务)?公司|劳务公司)(?!的?(?:客服|人员|员工|岗位|专员))/;
const OPEN_COOPERATION = /(?:征集|诚寻|寻找|寻求|现需|招募)(?:长期|稳定|优质|本地)?(?:劳务|招聘渠道|用工|人力资源)(?:外包)?合作(?:伙伴|机构|单位|方|渠道|[,。]|$)|(?:劳务外包|生产外包|岗位外包|劳务派遣|人力资源|招聘外包|人事托管)(?:服务)?(?:供应商|服务商|合作单位)(?:入库|入围)(?:征集|报名|邀请)|(?:欢迎|诚邀)[^,]{0,18}(?:劳务公司|人力资源(?:服务)?机构)[^,]{0,12}(?:洽谈|报名|对接|联系合作)/;

function seeksProvider(part, index, parts) {
  if (/(?:不再|暂停|停止|无需|取消|谢绝|禁止|暂不)(?:公开)?(?:征集|招募|寻找|寻求|邀请|接受|欢迎)/.test(part)) return false;
  if (/供需对接会|洽谈会|招聘会|推介会/.test(part) && !/用工需求|外包需求|外包服务商|劳务合作单位/.test(part)) return false;
  if (OPEN_COOPERATION.test(part)) return true;
  if (/(?:现需|急需|拟采用|计划采用|拟引入|计划引入)(?:长期|短期|季节性)?(?:劳务派遣|劳务外包|生产外包|岗位外包|代理招聘|招聘外包|人事托管)(?:服务|支持|用工|人员|[,。]|$)/.test(part)
      && !/无需|不再|取消|暂停|谢绝/.test(part)) return true;
  if (SERVICE.test(part) && /(?:服务商|供应商|承办方|合作方|合作机构|合作伙伴|服务机构)(?:公开)?(?:招募|征集|遴选|寻源)(?:公告|通知|邀请|报名)|(?:外包|派遣|服务)(?:项目)?寻源公告|(?:有|存在|新增|拟开展|计划开展)[^,]{0,12}(?:劳务派遣|代理招聘|人事托管|外包)(?:服务)?需求/.test(part)) return true;
  if (SEEKING.test(part) && (SERVICE.test(part) || (index > 0 && SERVICE.test(parts[index - 1])))) return true;
  if (SERVICE.test(part) && (TENDER.test(part) || PURCHASE.test(part))) return true;
  // 采购标的和采购方式有时分两句列出。
  return index > 0 && SERVICE.test(parts[index - 1]) && /^(?:现|本项目|采购方式:)/.test(part) && TENDER.test(part);
}

// 初筛按正文中的需方措辞优先排列。入库时还要独立核对主体、来源及全部否决条件。
export function cooperationSignal(text) {
  const parts = clauses(compact(text));
  return parts.some(seeksProvider) && !parts.some(part => RESULT.test(part) || AWARDED.test(part) || ENDED.test(part) || hasContractor(part));
}

function isAgent(body, company) {
  for (const prefix of ['采购代理机构', '招标代理机构', '招标代理', '采购代理']) {
    if (body.includes(prefix + ':' + company) || body.includes(prefix + '为' + company)) return true;
  }
  const position = body.indexOf(company + '受');
  return position >= 0 && /^受[^,。;]{1,40}委托/.test(body.slice(position + company.length));
}

// 数字要指向本次用工。公司现有人数、工资、日期和产品产能不能单独证明招聘规模。
const EXPANSION = /(?:本公司|我公司|公司|企业)(?:因|正在)?扩建(?:[,，。]|现招)|扩产|扩能|增资扩建|新增产能|产能扩建|扩建(?:新?厂|车间|生产线|产线|项目)|扩大(?:生产|产能|经营|业务|规模)|(?:业务|生产|产能|规模)(?:扩张|扩展|扩大|扩充)|扩展(?:业务|生产规模)|(?:新增|新建|增设|新上|扩增|新开|引进)(?:了)?[一二三四五六七八九两十百\d]*条?(?:自动化|智能|全自动|智能化)?(?:生产|产|装配|加工|制造|流水)线|(?:新厂|工厂|车间|厂区|项目|基地|产线|生产线|公司).{0,24}(?:正式|即将|建成|试)?投产|正式投产|建成投产|试投产|(?:新厂|新建.{0,10}生产线|二期项目).{0,12}(?:投运|投用|投产|试生产)/;
const JOB_COUNT = /(?:招聘|招工|需求)人数[:为]?(?:\d{1,5}|若干|不限)/g;

export function expansionSignal(raw, published = '') {
  const year = Number(String(published).slice(0, 4));
  // 区分新报道里的往年沿革和当前扩产。保留跨年项目及后文的独立扩产证据。
  const text = compact(raw).replace(/(20\d\d)年(?:\d{1,2}月)?(?:曾经|曾|已|完成)?(?:扩产|扩能|正式投产|建成投产|投产)/g,
    (match, event) => Number(event) + 1 < year ? '。' : match);
  return clauses(text).some(part => EXPANSION.test(part) &&
    !/(?:取消|暂停|停止|暂无|无意|不再|未有|没有|无|尚未).{0,6}(?:扩产|投产|扩建|新增.{0,9}(?:产线|生产线)|扩展业务|扩大生产)/.test(part));
}

export function employmentSignal(raw) {
  if (expansionSignal(raw)) return '扩产投产';
  const { kind } = hiringFacts(raw);
  return kind === 'large' ? '批量直招' : kind === 'unknown' ? '企业直招' : '';
}

export const articleText = text => String(text || '').split(/\n\s*[#*\- ]*(?:相关推荐|可能感兴趣的职位|投递了该职位的人还查看|热门职位|相关公告|相关阅读|上一篇|下一篇|(?:该公司|本公司|公司)?其他(?:职位|岗位)|相似(?:职位|岗位)|推荐职位|猜你喜欢|城市招聘|分享职位海报)(?=[:：\s*（(]|$)/, 1)[0];

export function directHiring(text, facts, partner = false) {
  if (!facts || facts.kind === 'none') return false;
  const body = compact(text);
  if (partner && !/直招|招聘(?:普工|员工|工人|操作工|人数)|招聘岗位|职位描述/.test(body)) return false;
  return /直招|招工|诚聘|急聘|急招|招聘(?!外包服务|服务商|代理|平台|网站|服务采购)|招收|招录|招(?:\d+|若干|普工|操作工|装卸|分拣)|职位描述|岗位职责|职位性质|职位类别|用工缺口/.test(body);
}

const OTHER_EMPLOYER = /公司|集团|学校|医院|合作社|事务所|研究院|[\u4e00-\u9fa5]{2,}(?:食品厂|加工厂|制造厂|机械厂|电子厂|服装厂|包装厂)|其他职位|相似职位/;

function containsOtherEmployer(text, company) {
  const rest = compact(text.normalize('NFKC')
    .replace(/(?<![\p{L}\d])公司(?:直招|地址|介绍|名称|信息|简介|规模|福利|详情|主页|环境|性质|认证|相册|位置|概况|电话)/gu, ''))
    .replaceAll(company, '').replace(/本公司|我公司|由公司(?=老师傅|统一安排|提供)/g, '');
  return OTHER_EMPLOYER.test(rest);
}

// 将单岗表格和企业介绍分开。单位必须在岗位标题中署名，或出现在介绍开头。
// 介绍里的“公司产品”“咨询公司”等不能代替招聘单位，委托、代招仍由整篇原文否决。
function signedJob(article, company) {
  const heading = /\n[ \t#*\-]*(?:公司|企业)(?:介绍|简介|概况)[ \t#*：:]*(?:\r?\n|$)/.exec(article);
  if (!heading) return false;
  const job = article.slice(0, heading.index);
  const posting = compact(job);
  if (!/招聘职位|职位类别|招聘岗位/.test(posting) || !/工作经验|学历要求|公司地址/.test(posting)
      || containsOtherEmployer(job, company)) return false;
  const head = compact(job.split(/\r?\n/, 1)[0]);
  const signed = ['-', '—', '_', '丨'].some(separator => head.includes(separator + company + '招聘'));
  const intro = compact(article.slice(heading.index + heading[0].length));
  const named = intro.startsWith(company) || intro.startsWith('公司名称:' + company);
  if (!named && /^(?:公司名称:)?[\u4e00-\u9fa5a-zA-Z0-9()]{1,40}(?:公司|集团)/.test(intro)) return false;
  return signed || named;
}

// 公司和用工证据必须在同一条信息中。大型招聘合辑不能把别家的扩产或岗位算到本企业。
function companyDemand(article, company, excerpt, published) {
  const lines = article.split(/[\r\n。；]+/).map(compact).filter(Boolean);
  const other = /(?:公司|集团|学校|医院|合作社|事务所|研究院)/;
  const sections = lines.flatMap((line, index) => {
    const start = line.indexOf(company);
    if (start < 0) return [];
    const own = line.slice(start + company.length);
    if (other.test(own.replaceAll(company, '').replace(/本公司|我公司|公司规模/g, ''))) return [];
    const parts = [other.test(line.slice(0, start)) ? line.slice(start) : line];
    for (let i = index + 1; i < lines.length && i <= index + 12; i++) {
      if (other.test(lines[i].replaceAll(company, '').replace(/本公司|我公司|公司规模/g, ''))) break;
      parts.push(lines[i]);
    }
    return [parts.join('。')];
  });
  // 只在同一家企业的段落中统计，招聘人数在署名前时必须核实唯一雇主或独立岗位签名。
  const page = compact(article);
  const at = page.indexOf(company);
  if (at < 0) return {};
  const counts = [...page.matchAll(JOB_COUNT)];
  const own = [...new Set(sections)].join('。');
  const single = !containsOtherEmployer(article, company);
  const signed = signedJob(article, company);
  const evidence = signed ? article.split(/\n[ \t#*\-]*(?:公司|企业)(?:介绍|简介|概况)/, 1)[0]
    : single ? article : own;
  const table = single && hiringTableFacts(article);
  const facts = table || hiringFacts(evidence);
  const expansion = expansionSignal(own, published);
  if (expansion) return { evidence: own, expansion, facts: table || hiringFacts(own) };
  if (table) return { evidence, facts, structured: true };
  if (counts.length > 1 && !/岗位一|岗位二|职位一|职位二|(?:工|员|司机|师|客服)招聘人数/.test(own)) return { ambiguous: true };
  if (facts.kind === 'small') return { facts };
  if (!single && !signed && counts.some(m => m.index < at) && !own.match(JOB_COUNT)) return { ambiguous: true };
  const direct = hiringFacts(own);
  if (direct.kind === 'large' || direct.kind === 'unknown' && !signed && !counts.length &&
      (!page.slice(0, at).match(JOB_COUNT) && (single || /(?:招聘|直招|诚聘|急招|招工).{1,16}(?:工|员|岗|司机|若干)/.test(own)))) {
    return { facts: single ? facts : direct, evidence };
  }
  if (facts.kind !== 'none' && (signed || (single && (counts.length === 0 || Math.abs(at - counts[0].index) <= 1200)))) {
    return { facts, evidence, structured: true };
  }

  // 先写投产再署名时只采信原文中的完整句子。
  const quote = compact(excerpt || '');
  if (single && quote.length >= 4 && expansionSignal(quote, published)) {
    for (const part of clauses(page)) {
      if (part.includes(quote) && expansionSignal(part, published) && Math.abs(page.indexOf(part) + part.indexOf(quote) - at) <= 500) {
        return { expansion: true, evidence: part, structured: true };
      }
    }
  }
  return { ambiguous: counts.length > 0 };
}

const INTERMEDIARY = /(?:中介|职介|劳务中介|人力资源机构|招聘代理)(?:渠道|平台)?(?:发布|转发|转载|代发|推荐|信息)|(?:转发|转载|代发).{0,15}(?:中介|人力资源公司)|(?:人力资源|劳务|人力)(?:服务|有限|责任|管理|咨询)*公司(?:仅|代为)?(?:转载|转发|代发|发布信息)/;

/** 只认本次详情正文。模型字段可触发降权或否决，不能替代正文证据。 */
export function classifyOpportunity(lead, { text, title = '', date }) {
  const article = articleText(text);
  if (directorySource(lead.source_url_key, article, title)) {
    return { reason: '来源是列表页或搜索页，缺少公告详情页' };
  }
  const body = compact(article);
  if (/(?:该职位|本岗位|职位)?已(?:暂停招聘|停止招聘|招满|下线|过期|结束招聘)|(?:招聘|职位|岗位)(?:已截止|已结束|已关闭|已下架)/.test(body)) {
    return { reason: '职位已暂停招聘、关闭或过期' };
  }
  const located = workplaceJob(lead, article);
  const company = compact(located?.identity.reported_company || lead.company);
  const key = normalizeCompany(company);
  const normalizedBody = normalizeCompany(body);
  if (!key || !normalizedBody.includes(key)) return { reason: '来源正文中没有该需求单位' };
  if (genericCompany(lead.company) && !located) {
    return { reason: '单位仅为泛称，未提供可识别的企业名称' };
  }
  if (isAgent(normalizedBody, key)) return { reason: '提交的单位是代理机构' };

  const extra = compact([title, lead.demand_type, lead.summary, lead.excerpt].join('。'));
  const intermediary = lead.intermediary === true || INTERMEDIARY.test(body + '。' + extra)
    || (PROVIDER.test(body) && /转发|转载|代发/.test(body));
  const peerPoster = /发布(?:单位|公司|主体)[:为是]*[^,。]{0,32}(?:人力资源|劳务|外包|呼叫中心)[^,。]{0,16}公司/.test(body);
  const ownAd = PROVIDER.test(company) || (peerPoster && !/转发|转载|代发信息/.test(body));
  if (peerHiringTitle(title) || (ownAd && HIRING.test(body + extra))) {
    return { reason: '人力、劳务或外包公司的招聘广告' };
  }
  const parts = clauses(body);
  for (const part of [...parts, ...clauses(extra)]) {
    const normalized = part.replace(/中标\(成交\)|成交\(中标\)/g, '成交');
    const facts = normalized.replace(/(?:将|届时|另行|拟)(?:另行)?(?:发布|公示)(?:中标|成交)(?:结果)?公告/g, '');
    if (RESULT.test(facts) || AWARDED.test(facts) || ENDED.test(facts) || hasContractor(facts)) {
      return { reason: '公告已指定承办单位或项目已结束' };
    }
  }
  const cooperation = parts.some(seeksProvider);
  const published = date || lead.published_at;
  const demand = located ? { facts: hiringFacts(located.block), evidence: located.block }
    : companyDemand(article, company, lead.excerpt, published);
  const { facts, expansion, evidence, ambiguous } = demand;
  if (!cooperation && !expansion && facts?.kind === 'unknown' &&
      /公开采购|招标|征集.{0,12}服务商|采购派遣|外包服务商/.test(lead.summary)) {
    return { reason: '招聘原文无法证实所述的服务采购需求' };
  }
  if (!cooperation && !expansion && facts?.kind === 'small') return { reason: smallReason(facts) };
  if (!cooperation && !expansion && facts?.kind !== 'large' && /(?:合计|共计|总计|共招(?:聘)?)[约为:]?[1-9][人名位](?!以上|左右)/.test(compact(lead.summary))
      && hiringFacts(lead.summary).kind === 'small') {
    return { reason: '摘要写明合计少于10人，原文无法核实该合计' };
  }
  if (!cooperation && !evidence && expansionSignal(body) && !expansionSignal(body, published)) {
    return { reason: '仅提到往年扩产投产，未找到当前需求' };
  }
  if (!cooperation && !evidence) return { reason: ambiguous ? '无法核实招聘人数所属的企业或岗位' : '正文缺少该企业的招聘、合作或扩产投产证据' };
  const direct = directHiring(evidence || '', facts, cooperation);
  const reasons = located ? [located.reason] : [];
  const summaryFacts = hiringFacts(lead.summary || '');
  if (facts?.label === '人数表述冲突' || (direct && (
    (facts?.kind === 'large' && (summaryFacts.kind === 'small' || /(?:人数|数量)(?:暂?未披露|未注明|不详|未知)/.test(lead.summary))) ||
    (facts?.kind === 'unknown' && ['small','large'].includes(summaryFacts.kind)) ||
    (facts?.exact && summaryFacts.exact && facts.exact !== summaryFacts.exact)
  ))) reasons.push('招聘人数存在冲突，请核对人数栏、岗位明细与摘要');
  if (!cooperation && !expansion && !direct) reasons.push('未核实企业直接招聘的岗位或用工需求');
  if (!cooperation && !expansion && /(?:第三方代发|中介|代招|代理招聘)/.test(body) && !intermediary) reasons.push('招聘发布方与用工单位的关系待核实');
  return {
    ...located?.identity, intermediary, ...(reasons.length ? { needs_review: true, review_reasons: reasons } : {}),
    proof: { facts, direct, expansion: Boolean(expansion), cooperation, text: evidence || parts.find(seeksProvider) || '' },
  };
}
