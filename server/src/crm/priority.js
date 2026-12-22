import { hiringFacts } from './hiring.js';
import { expansionSignal, cooperationSignal } from './opportunity.js';

// 分值只参与核对顺序与跟进参考，不能覆盖原文校验和发布条件。
export function priorityScore({ text = '', named, region = '', contact, intermediary, facts, expansion, cooperation }) {
  const factors = [];
  const add = (label, points) => factors.push({ label, points });
  const hiring = facts ?? hiringFacts(text);
  if (hiring.kind === 'large') {
    if (hiring.min >= 50) add('招聘至少50人', 30);
    else add('招聘至少10人', 25);
  } else if (hiring.kind === 'unknown') {
    if (/大量招聘|大量招工|长期招|常年招|集中招|急缺|急需|旺季缺工/.test(text)) add('集中或长期招聘', 20);
    else add(hiring.label, 10);
  }
  if (expansion ?? expansionSignal(text)) add('扩产或业务扩展', 25);
  if (cooperation ?? cooperationSignal(text)) add('人力服务合作', 25);
  if (/生产|制造|工厂|车间|仓储|物流|分拣|装卸|包装|操作工|普工|配送|快递|流水线/.test(text)) add('劳动密集型岗位或行业', 15);
  if (named) add('具名企业', 15);
  if (/德州|济南|齐河|临邑|禹城|聊城|滨州|衡水|沧州/.test(region)) add('重点地区', 10);
  if (contact) add('有联系方式', 5);
  if (intermediary) add('中介转发', -10);
  const points = factors.reduce((sum, item) => sum + item.points, 0);
  return { score: Math.min(100, Math.max(0, points)), factors };
}

// 历史和手工商机仅以库内可用信息计算，明确标为参考评分。
export function leadPriority(lead, proof) {
  const text = proof?.text || [lead.company, lead.demand_type, lead.excerpt || lead.summary].filter(Boolean).join('。');
  const value = priorityScore({
    ...proof, text, named: Boolean(lead.company), region: lead.region || text,
    contact: [lead.phone, lead.wechat].some(v => v && (!proof || (proof.source || '').replace(/[\s-]/g, '').includes(v.replace(/[\s-]/g, '')))), intermediary: Boolean(lead.intermediary),
  });
  if (!proof) value.estimated = true;
  return value;
}
