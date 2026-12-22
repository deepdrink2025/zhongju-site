import { normalizeCompany } from './rules.js';

const GENERIC = /^(?:某|某某|本地|当地|附近|实体|一家|大型|知名|某大型)?(?:厂家|工厂|企业|公司|用人单位|招聘单位|制造厂|加工厂|物流公司|食品厂|电子厂)$/;
const SITE = /^(?:[\p{Script=Han}a-zA-Z0-9]{2,36})(?:工业园区?|工业区|产业园区?|物流园区?|开发区|科技园区?|加工区|创业园|产业基地|工业基地|(?:路|街|巷)\d{1,4}号)$/u;
const SUFFIX = /（(?:厂名|单位)待核实）$/;

export function workplaceTitle(company) {
  return SUFFIX.test(company);
}

export function genericCompany(company) {
  const name = String(company || '').replace(/\s+/g, '');
  return GENERIC.test(name) || workplaceTitle(name) || SITE.test(name);
}

// 只用同一招聘详情的原始字段。园区名是待核实线索的展示标题，不能证明已知用工企业。
export function workplaceJob(lead, article) {
  if (!genericCompany(lead.company)) return;
  const text = article.normalize('NFKC').replace(/[ \t|*#\u200b-\u200d\ufeff]/g, '');
  const employers = [...text.matchAll(/(?:公司名称|企业名称|单位名称|用人单位|招聘单位|厂名)\s*:?\s*([\p{Script=Han}]{2,12}?)(?=[\n\r,。;]|公司福利|月薪|招聘|工作地|联系|薪资|$)/gu)];
  const addresses = [...text.matchAll(/(?:工作地区|工作区域|工作地址|工作地点|上班地点|上班地址|用工地点)\s*:?\s*([\p{Script=Han}a-zA-Z0-9]{3,42}?)(?=[\r\n,。;]|招聘|岗位|公司名称|企业名称|联系电话|月薪|薪资|$)/gu)];
  if (employers.length !== 1 || addresses.length !== 1) return;
  const reported = employers[0][1], site = addresses[0][1];
  if (!GENERIC.test(reported) || !SITE.test(site) || /\d{7,}/.test(site) || /^(?:本地|当地|附近|某某?|周边|多个|不限|全市|各地|本市|市区|城区|县城|城郊)/.test(site)) return;
  const company = site + (reported.includes('厂') ? '（厂名待核实）' : '（单位待核实）');
  if (![reported, site, company].includes(lead.company.replace(/\s+/g, ''))) return;
  if (Math.abs(employers[0].index - addresses[0].index) > 600) return;
  const rest = text.replace(employers[0][0], '').replace(/公司(?:福利|简介|地址|介绍|规模|待遇|信息|性质)/g, '');
  if (/有限公司|公司|集团|劳务|人力资源|派遣|代招|委托|(?:机械|制造|食品|服装|加工|电子|制衣)厂/.test(rest)) return;
  const start = Math.max(0, Math.min(employers[0].index, addresses[0].index) - 300);
  const end = Math.max(employers[0].index, addresses[0].index) + 600;
  const block = text.slice(start, end);
  // 不能只截到岗位名称而漏掉远处的招聘人数，或跨多个职位拼出批量招聘。
  const counts = [...text.matchAll(/(?:招聘|需求|招工)人数/g)];
  if (counts.length > 1 || counts.some(m => m.index < start || m.index + 12 > end)) return;
  if (!/(?:招聘|需求|招工)人数\s*:?\s*(?:\d|[一二三四五六七八九十百两])|(?:招聘|直招|急招|诚聘|招工)(?:职位|岗位)?\s*:?\s*[\p{Script=Han}]{0,10}(?:工|员|师|司机|仓管|保洁|保安)/u.test(block)) return;
  const prefix = String(lead.region || '').replace(site, '');
  const province = /^(?:山东|河北)省?$/.test(prefix) && !/^(山东|河北)/.test(site) ? prefix : '';
  return {
    identity: { company, company_key: normalizeCompany(company), region: province + site, reported_company: reported },
    reason: '原文单位为“' + reported + '”，按工作地点展示，请核实实际用工单位',
    block,
  };
}
