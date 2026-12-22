import { hiringFacts } from './hiring.js';
import { expansionSignal, cooperationSignal, directHiring } from './opportunity.js';
import { genericCompany } from './workplace.js';

const core = /德州市?|齐河|临邑|禹城|德城区|陵城区|平原县|夏津县|武城县|庆云县|乐陵市|宁津县|临邑县/;
const nearby = /济南|聊城|滨州|衡水|沧州/;
const location = /德州市?|齐河县?|临邑县?|禹城市?|德城区|陵城区|平原县|夏津县|武城县|庆云县|乐陵市|宁津县|济南市?|聊城市?|滨州市?|衡水市?|沧州市?/;
const placeLabel = /(?:工作地址|工作地点|项目地点|项目地址|工作地区|工作区域|职位地点|上班地点|工作地)\s*[:：]?\s*([^\n。；|]{2,66})/;

// 先看本条岗位/项目的地点，其次看地区字段。只有省份时继续查原文，不从网站导航推断地区。
export function demandRegion(lead, evidence = '') {
  const region = String(lead.region || '').trim();
  const text = [lead.excerpt, evidence].filter(Boolean).join('\n');
  const address = text.match(placeLabel)?.[1] || text.match(/(?:公司地址|地点)\s*[:：]?\s*([^\n。；|]{2,66})/)?.[1] || '';
  const explicit = address.match(location);
  const specific = region && !/^(山东省?|河北省?|中国|不限|未注明)$/.test(region);
  if (explicit) {
    const detail = address.slice(explicit.index).match(/^(?:德州市?)?(?:齐河县?|临邑县?|禹城市?|德城区|陵城区)|^滨州市?惠民县|^聊城市?阳谷县/)?.[0] || explicit[0];
    if (region.includes(detail) || (region.includes(explicit[0]) && detail === explicit[0])) return region;
    return region === '山东省' && /^(?:德州|济南|滨州|齐河|临邑|禹城|聊城)/.test(detail) ? region + detail : detail;
  }
  if (specific) return region;
  const local = [lead.excerpt, evidence].filter(Boolean).find(s => location.test(s));
  if (!local) return region;
  const places = new Set([...local.matchAll(new RegExp(location,'g'))].map(m=>m[0]));
  if (places.size === 1) return [...places][0];
  if ([...places].every(p=>core.test(p))) return [...places].join('');
  return region;
}

// 联系渠道是否公开不反映业务价值。排序、正式评分和历史估算采用相同权重。
export function priorityScore({ text = '', named, region = '', intermediary, facts, expansion, cooperation, direct }) {
  const factors = [];
  const add = (label, points) => factors.push({ label, points });
  const hiring = facts ?? hiringFacts(text);
  const partner = cooperation ?? cooperationSignal(text);
  const job = direct ?? directHiring(text, hiring, partner);
  if (named && job && hiring.kind !== 'small' && !intermediary) add('明确企业直招', 20);
  if (hiring.kind === 'large') {
    if (hiring.min >= 50) add('招聘至少50人', 25);
    else add('招聘至少10人', 15);
  } else if (hiring.kind === 'unknown' && hiring.label !== '人数表述冲突' && (job || intermediary)) {
    add(hiring.label, 5);
  }
  if (expansion ?? expansionSignal(text)) add('扩产或业务扩展', 25);
  if (partner) add('人力服务合作', 30);
  if (/生产|制造|工厂|车间|仓储|物流|分拣|装卸|包装|操作工|普工|配送|快递|流水线|焊工|缝纫工|技工|叉车|装配/.test(text)) add('劳动密集型岗位或行业', 15);
  if (named) add('具名企业', 15);
  if (core.test(region)) add('核心地区', 20);
  else if (nearby.test(region)) add('周边地区', 10);
  if (intermediary) add('中介转发', -15);
  const points = factors.reduce((sum, item) => sum + item.points, 0);
  return { score: Math.min(100, Math.max(0, points)), factors, version: 2 };
}

export function leadPriority(lead, proof) {
  const text = proof?.text || [lead.excerpt, lead.summary, lead.demand_type].filter(Boolean).join('。');
  const named = Boolean(lead.company) && !genericCompany(lead.company);
  const value = priorityScore({
    ...proof, text, named, region: demandRegion(lead, text), intermediary: Boolean(lead.intermediary),
  });
  if (!proof || proof.estimated) value.estimated = true;
  return value;
}
