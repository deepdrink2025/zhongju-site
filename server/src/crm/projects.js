import { normalizeCompany } from './rules.js';
import { workplaceTitle } from './workplace.js';

const compact = value => String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const expansion = /扩产|扩能|扩容|扩建|新增产能|新产线|新增产线|投产|新车间|技术改造|技改|产线改造|新建.*(?:厂|项目|产线)/;
const hiring = /直招|招聘|招工|诚聘|急聘|急招|招收/;
const phase = /第?([一二三四五六七八九十\d]+)期/g;
const separate = (a, b) => a.size && b.size && ![...a].some(v => b.has(v));
const matches = (text, regex) => new Set(text.match(regex) || []);
const phases = text => new Set([...text.matchAll(phase)].map(([,p]) =>
  /^\d+$/.test(p) ? Number(p) : p.length === 1 ? '〇一二三四五六七八九十'.indexOf(p) : p));
const date = v => v instanceof Date ? v.toISOString().slice(0,10) : String(v || '').slice(0,10);

function family(row, summary) {
  const type = compact(row.demand_type);
  if (expansion.test(type)) return 'project';
  if (hiring.test(type)) return 'job';
  if (/派遣|外包/.test(type)) return type.includes('派遣') ? '派遣' : '外包';
  if (expansion.test(summary) || /项目|生产线/.test(summary)) return 'project';
  if (hiring.test(summary)) return 'job';
  return type;
}

function differentSites(a, b) {
  const place = value => compact(value).replace(/^中国/, '').replace(/^[^省]{2,5}省/, '').match(/^[\u4e00-\u9fa5]{2,8}?(?:市|县|区)/)?.[0];
  const [x, y] = [place(a.region), place(b.region)];
  if (x && y && x !== y && x.at(-1) === y.at(-1)) return true;
  const district = v => compact(v.region).split('市').at(-1).match(/^[\u4e00-\u9fa5]{2,6}?[县区]/)?.[0];
  return Boolean(district(a) && district(b) && district(a) !== district(b));
}

function productName(text) {
  return text.replace(/(?:生产|建设|加工|制造|技改|扩建|扩产|升级|生产线|产线|装置)+$/g, '');
}

// 项目身份来自摘要中的具体项目，不能把同篇报道列出的全部项目都挂到每条商机上。
function describeProject(summary, company) {
  const capacities = new Set(), products = new Set(), names = new Set();
  const body = summary.replaceAll(compact(company) || '\0','');
  const capacity = /(?:年产(?:能)?|年新增)?(\d+(?:\.\d+)?)(万|亿)?(吨|千瓦|片|套|台|件|平方米|辆|支|箱|gw[h]?|mw[h]?)(?:\/年)?(?:的)?([\p{Script=Han}a-z0-9]{2,28}?)(?:项目|生产线|产线|生产装置|车间|基地|工厂|扩产|投产|[，,。;；]|$)/gu;
  for (const [,n,unit,measure,product] of body.matchAll(capacity)) {
    const name = productName(product);
    if (name.length < 2 || /公司|项目|预计|目标|产能|其中|计划/.test(name)) continue;
    products.add(name);
    capacities.add(Number(n) * ({ 万:10000, 亿:100000000 }[unit] || 1) + measure + name);
  }
  for (const [,name] of body.matchAll(/([a-z0-9\u4e00-\u9fff]{2,35}?)(?:项目|生产线|产线|生产基地)/g)) {
    const label = productName(name.split(/(?:推进|启动|开工|新增|投资|计划|建设|新建|扩建|拟建|投建|开建|实施|实施了|年产|万吨|吨|亿元|万元|启动了|位于|正在|布局|建成)/).at(-1));
    if (label.length >= 2 && !/^(?:一期|二期|三期|该公司|新建|扩容|重点|本次|重大|投资|研发|企业|一期工程|二期工程|自动化|生产|扩产|新增|新上)$/.test(label)) names.add(label);
  }
  return { products, capacities, names, phases: phases(body),
    plants: matches(body, /[一二三四五六七八九十\d]+(?:号厂|号车间|号产线|号线|厂区|分厂|厂)/g),
    specs: matches(body, /\d+(?:\.\d+)?(?:英寸|纳米|毫米)[\u4e00-\u9fff]{0,6}?(?:芯片|晶圆|硅片)|[\u4e00-\u9fff]{2,8}超级工厂/g),
  };
}

const overlaps = (a,b,minimum=2) => [...a].some(x => [...b].some(y =>
  Math.min(x.length, y.length) >= minimum && (x === y || (Math.min(x.length, y.length) >= 4 && (x.endsWith(y) || y.endsWith(x))))));

function sameJob(a,b,left,right,linked) {
  const roles = text => matches(text, /装卸工|打包工|包装工|操作工|普工|分拣员|司机|焊工|质检员|维修工|业务员|保安|保洁|客服|搬运工|会计|仓管员|叉车工|快递员|配送员/g);
  const jobs = roles(left), other = roles(right);
  const counts = v => matches(v, /\d+(?=人|名)/g);
  const sites = v => matches(v, /[一二三四五六七八九十\d]+(?:号库|号车间|厂区|分厂|厂|号线)/g);
  if (separate(jobs,other) || separate(sites(left),sites(right))) return false;
  if (separate(counts(left), counts(right))) return false;
  if (date(a.published_at) && date(b.published_at) && date(a.published_at) !== date(b.published_at)) return false;
  if (linked) return Boolean(left && left === right || jobs.size && other.size || compact(a.excerpt) && compact(a.excerpt) === compact(b.excerpt));
  if (left && left === right && left.length >= 8) return true;
  return Boolean(jobs.size && other.size && counts(left).size && counts(right).size &&
    date(a.published_at) && date(a.published_at) === date(b.published_at) &&
    a.phone_key && a.phone_key === b.phone_key && a.region && a.region === b.region);
}

// true 为同一需求，false 为冲突或证据不足，undefined 交给原文摘录规则继续判断。
export function compareProjects(a, b, linked) {
  const company = v => v.company_key || normalizeCompany(v.company);
  if (company(a) && company(b) && company(a) !== company(b)) return false;
  // 工作地点不能证明是同一雇主，不跨公告按园区名和相似岗位合并。
  if (!linked && (workplaceTitle(a.company) || workplaceTitle(b.company))) return false;
  if (differentSites(a,b)) return false;
  const left = compact(a.summary), right = compact(b.summary);
  const kind = family(a,left), other = family(b,right);
  if (kind && other && kind !== other) return false;
  if (kind === 'job' || other === 'job') return sameJob(a,b,left,right,linked);
  if (kind !== 'project' && other !== 'project') {
    if (left && left === right) return true;
    return Boolean(linked && (!left || !right) && compact(a.excerpt) && compact(a.excerpt) === compact(b.excerpt));
  }
  const x = describeProject(left,a.company), y = describeProject(right,b.company);
  if (separate(x.phases,y.phases) || separate(x.plants,y.plants) || separate(x.capacities,y.capacities)
      || separate(x.products,y.products)) return false;
  if (x.capacities.size && y.capacities.size) return true;
  const specsMatch = overlaps(x.specs,y.specs,4);
  if (x.specs.size && y.specs.size && !specsMatch) return false;
  if (specsMatch && (linked || x.phases.size && y.phases.size || date(a.published_at) && date(a.published_at) === date(b.published_at))) return true;
  const namesX = new Set([...x.names,...x.products]), namesY = new Set([...y.names,...y.products]);
  if (namesX.size && namesY.size) {
    if (!overlaps(namesX,namesY)) return false;
    if (linked || overlaps(namesX,namesY,4)) return true;
  }
  if (left && left === right && (linked || left.length >= 12)) return true;
  return undefined;
}
