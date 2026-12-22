/**
 * 公开页采集：直接打开说明里的 http(s) 地址，其余描述只用来查找无需登录的公开页。
 * 遵守 robots、限速、超时和体积上限；不带登录态，不处理验证码。
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { chat, parseJson, searchPublicWeb } from '../activities/ai.js';
import { OPPORTUNITY_RULES, classifyOpportunity, articleText } from './opportunity.js';
import { normalizeCompany, normalizePhone } from './rules.js';

const MAX_BYTES = 1_500_000;
const TIMEOUT_MS = 15_000;
const UA = 'ZhongjuCrmBot/1.0 (+internal lead collection; public pages only)';

export function normalizeUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  return url;
}

export function urlKey(raw) {
  const url = normalizeUrl(raw);
  if (!url) return '';
  return url.toString().replace(/\/$/, '');
}

const URL_IN_TEXT = /https?:\/\/[^\s|<>"'）)]+/gi;

/** 从自由说明里取出可直接打开的地址，其余文字留给公开页检索。兼容旧的「站点名|网址」行。 */
export function splitSourceBrief(text) {
  const raw = String(text || '').replace(/\r/g, '').trim().slice(0, 2000);
  URL_IN_TEXT.lastIndex = 0;
  const urls = [];
  const seen = new Set();
  for (const match of raw.matchAll(URL_IN_TEXT)) {
    const key = urlKey(match[0].replace(/[，。；、,.;]+$/, ''));
    if (!key || seen.has(key)) continue;
    seen.add(key);
    urls.push({ name: '', url: key });
  }
  const brief = raw
    .replace(URL_IN_TEXT, ' ')
    .replace(/\|/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { brief, urls };
}

export function packSourceBrief(text) {
  return { v: 2, brief: String(text || '').replace(/\r/g, '').trim().slice(0, 2000) };
}

export function readStoredSources(json) {
  let parsed = null;
  try {
    parsed = typeof json === 'string' ? JSON.parse(json) : json;
  } catch {
    parsed = null;
  }
  if (parsed && parsed.v === 2) {
    const split = splitSourceBrief(parsed.brief);
    return { brief: String(parsed.brief || ''), searchBrief: split.brief, urls: split.urls };
  }
  const rows = Array.isArray(parsed) ? parsed : [];
  const urls = [];
  const seen = new Set();
  for (const row of rows) {
    const key = urlKey(row?.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    urls.push({ name: String(row?.name || '').slice(0, 80), url: key });
  }
  const brief = urls.map((item) => (item.name ? `${item.name}|${item.url}` : item.url)).join('\n');
  return { brief, searchBrief: '', urls };
}

export function searchResultLinks(rows) {
  const urls = [];
  const seen = new Set();
  for (const row of rows || []) {
    const key = urlKey(row?.link || row?.url || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    urls.push({ name: String(row?.title || row?.media || '').slice(0, 80), url: key });
  }
  return urls.slice(0, 5);
}

const reserved = new net.BlockList();
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [base, prefix] = subnet.split('/');
  reserved.addSubnet(base, Number(prefix), net.isIPv6(base) ? 'ipv6' : 'ipv4');
}
const unicast = new net.BlockList();
unicast.addSubnet('2000::', 3, 'ipv6');

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) return reserved.check(ip);
  return !net.isIPv6(ip) || !unicast.check(ip, 'ipv6') || reserved.check(ip, 'ipv6');
}

export async function assertPublicHost(hostname, lookup = dns.lookup) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('来源地址不是公开主机');
  }
  const family = net.isIP(host);
  const records = family ? [{ address: host, family }] : await lookup(host, { all: true });
  if (!records.length || records.some(row => isPrivateAddress(row.address))) {
    throw new Error('来源地址解析到了非公开地址，已跳过');
  }
  return records;
}

/** 只解析 User-agent: * 的 Disallow。空 Disallow 表示允许。 */
export function robotsAllows(robotsText, pathname) {
  const lines = String(robotsText || '').split(/\r?\n/);
  let inStar = false;
  let sawStar = false;
  const disallows = [];
  for (const line of lines) {
    const trimmed = line.replace(/#.*$/, '').trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim().toLowerCase();
    const value = trimmed.slice(idx + 1).trim();
    if (key === 'user-agent') {
      inStar = value === '*';
      if (inStar) sawStar = true;
      continue;
    }
    if (inStar && key === 'disallow') disallows.push(value);
  }
  if (!sawStar) return true;
  const path = pathname || '/';
  for (const rule of disallows) {
    if (!rule) continue;
    if (path.startsWith(rule)) return false;
  }
  return true;
}

export function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // 保留招聘列表、段落和表格行的边界，单元格内的排版不拆散整行。
    .replace(/(<\/(?:td|th)>)\s+(?=<(?:td|th)\b)/gi, '$1 ')
    .replace(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)\s*>/gi,
      (_, cell) => ' ' + cell.replace(/<[^>]+>|[\r\n]/g, ' ') + ' ')
    .replace(/<\/?(?:p|br|li|div|tr|article|section|h[1-6]|hr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[^\S\r\n]+/g, ' ')
    .replace(/ *[\r\n][ \r\n]*/g, '\n')
    .trim()
    .slice(0, 18000);
}

function requestPage(url, options) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    client.get(url, options, resolve).once('error', reject);
  });
}

// 每跳单独解析并固定连接地址。保留 URL 原主机名供 Host、TLS 和证书验证使用。
async function fetchText(url, options, robots = false) {
  for (let hop = 0; hop <= 4; hop++) {
    const addresses = await assertPublicHost(url.hostname, options.lookup);
    if (!robots) {
      const rules = await fetchText(new URL('/robots.txt', url), options, true);
      if (!robotsAllows(rules.text, url.pathname)) throw new Error('robots.txt 不允许抓取该页面');
    }
    const res = await (options.request || requestPage)(url, {
      agent: false,
      signal: options.signal,
      headers: { 'User-Agent': UA, Accept: 'text/html,text/plain,application/xhtml+xml' },
      lookup(_host, opts, cb) {
        if (opts.all) cb(null, addresses);
        else cb(null, addresses[0].address, addresses[0].family);
      },
    });
    try {
      const status = res.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        url = normalizeUrl(new URL(res.headers.location, url));
        if (!url) throw new Error('跳转后的地址不是公开网页');
        continue;
      }
      if (robots && (status === 404 || status === 410)) return { text: '' };
      if (status < 200 || status >= 300) throw new Error('页面返回 ' + status);
      const type = res.headers['content-type'];
      if (type && !/^(text\/(html|plain)|application\/xhtml\+xml)(;|$)/i.test(type)) {
        throw new Error('页面不是可阅读的公开文本');
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error('页面超过体积上限');
        chunks.push(chunk);
      }
      return { url: url.href, text: Buffer.concat(chunks).toString('utf8') };
    } finally {
      res.destroy();
    }
  }
  throw new Error('页面跳转次数过多');
}

export async function fetchPublicPage(rawUrl, options = {}) {
  const url = normalizeUrl(rawUrl);
  if (!url) throw new Error('来源地址必须是 http 或 https');
  const page = await fetchText(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { url: page.url, text: htmlToText(page.text) };
}

export function normalizeExtracted(item, pageUrl) {
  const company = String(item?.company || '').trim().slice(0, 200);
  const summary = String(item?.summary || '').trim().slice(0, 1000);
  const sourceUrl = urlKey(item?.source_url || pageUrl);
  let confidence = Number(item?.confidence);
  if (!Number.isFinite(confidence) || confidence > 100) confidence = 0;
  if (confidence > 1) confidence = confidence / 100;
  confidence = Math.max(0, Math.min(1, confidence));
  const visible = value => /(?:登录|登陆|点击|扫码|查看|沟通|私信|未公开|未提供|未披露|暂无|待补全|在线聊|在线联系|平台消息|站内信|聊一聊|^\s*(?:无|未填|不详|未知|保密|[-—]+)\s*$|\d[xX]{3,}\d|\*{2,}|×{2,})/.test(value) ? '' : String(value || '').trim();
  const phone = visible(item?.phone).slice(0, 40);
  const published = String(item?.published_at || '').trim();
  const validDate = /^[1-9]\d{3}-\d{2}-\d{2}$/.test(published) && Number.isFinite(Date.parse(published))
    && new Date(published).toISOString().slice(0, 10) === published;
  return {
    company,
    company_key: normalizeCompany(company),
    summary,
    region: String(item?.region || '').trim().slice(0, 120),
    demand_type: String(item?.demand_type || '').trim().slice(0, 80),
    contact_name: visible(item?.contact_name).slice(0, 80),
    phone,
    phone_key: normalizePhone(phone),
    wechat: visible(item?.wechat).slice(0, 80),
    source_url: sourceUrl,
    source_url_key: sourceUrl,
    excerpt: String(item?.excerpt || '').trim().slice(0, 1000),
    confidence,
    intermediary: item?.intermediary === true,
    published_at: validDate ? published : null,
    ...((published && !validDate) ? { needs_review: true, review_reasons: ['原始发布日期格式异常'] } :
      visible(item?.phone).length > 40 || visible(item?.wechat).length > 80 || String(item?.summary || '').trim().length > 1000
        ? { needs_review: true, review_reasons: ['原始摘要或联系信息超长，存在截断'] } : { needs_review: false }),
  };
}

/** 检索线索自动进入公海的置信度。不在方案里单独配置。 */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.7;

// 只提取完整号码，不能把日期、人数、相邻单位号码等数字拼起来核对。
function containsPhone(block, key) {
  if (key.length < 7 || key.length > 15) return false;
  const numbers = block.match(/(?<!\d)(?:\+?86[ -]?)?(?:1\d{2}[ -]?\d{4}[ -]?\d{4}|[（(]?0\d{2,3}[）)]?[ -]?\d{7,8}|\d{7,15})(?!\d)/g);
  return numbers?.some(raw => {
    const digits = normalizePhone(raw);
    return digits === key || digits === '86' + key;
  }) ?? false;
}

export function reviewReasons(lead, threshold = DEFAULT_CONFIDENCE_THRESHOLD) {
  const reasons = new Set(lead.review_reasons || []);
  if (lead.needs_review && !reasons.size) reasons.add('需要核对原文与提取内容是否一致');
  if (!lead.company || !lead.summary || !lead.source_url) reasons.add('单位、需求摘要或详情链接不完整');
  if (lead.intermediary) reasons.add('中介转发，需确认实际用工主体和承接关系');
  if (!(Number(lead.confidence) >= Number(threshold))) reasons.add('置信度 ' + Number(lead.confidence || 0).toFixed(2) + ' 低于 ' + Number(threshold).toFixed(2));
  return [...reasons];
}

const compactEvidence = s => String(s || '').normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff|*#]/g,'');
const withoutLabels = s => s
  .replace(/(?:本公司|我公司|本企业|该公司|该企业|贵公司|(?<![\p{L}\d])公司(?:地址|介绍|名称|信息|简介|规模|福利|详情|主页|环境|性质|直招|概况|电话)|企业(?:简介|规模|信息|地址|介绍))/gu,'')
  .replace(/欢迎(?:符合条件的|有资质的)?企业(?:报名|参与|申请)/g,'');

// 检查公司、摘录与实际提交的联系信息能否归属同一主体。可跨字段和换行，
// 但不能将相邻企业、平台客服、其他职位的资料拼给当前单位。
export function checkLeadEvidence(lead, text, companies = []) {
  const company = compactEvidence(lead.reported_company || lead.company), excerpt = compactEvidence(lead.excerpt);
  const reasons = reviewReasons(lead);
  const others = companies.map(compactEvidence).filter(name => name && !company.includes(name));
  const article = articleText(text).normalize('NFKC');
  const blocks = article.split(/[\r\n]+/);
  const clean = blocks.filter(x => !/^(?:来源|文章来源|信息来源|转载自)\s*[:：]/.test(x.trim())).join('\n');
  const contactBlock = block => block.split(/\n/).filter(line => !/平台客服|客服热线|举报电话|客服电话|网站客服|防骗热线|求职群/.test(line)).join('\n');
  const contactsMatch = block => {
    const src = contactBlock(block);
    return (!lead.contact_name || compactEvidence(src).includes(compactEvidence(lead.contact_name))) &&
      (!lead.phone || containsPhone(src, lead.phone_key)) &&
      (!lead.wechat || src.match(/[a-zA-Z0-9_-]+/g)?.includes(lead.wechat));
  };
  const binds = block => {
    const line = compactEvidence(block);
    if (!company || !excerpt || !line.includes(company) || !line.includes(excerpt)) return false;
    if (others.some(name => line.replaceAll(company, '').includes(name))) return false;
    const rest = compactEvidence(withoutLabels(block)).replaceAll(company, '');
    return !/(?:公司|集团|学校|医院|合作社|事务所|研究院|[\u4e00-\u9fa5]{2,}(?:企业招聘|厂招聘|厂招工|食品厂|电子厂|制衣厂|加工厂|机械厂))/.test(rest);
  };
  const nearby = blocks.flatMap((s,i) => compactEvidence(s).includes(company)
    ? [blocks.slice(i,i+6).join('\n'), blocks.slice(Math.max(0,i-5),i+1).join('\n')] : []);
  const exact = !lead.phone && !lead.wechat && !lead.contact_name && compactEvidence(clean).includes(excerpt) && excerpt.includes(company)
    ? [lead.excerpt] : [];
  const candidates = [clean, ...nearby, ...exact, ...blocks.flatMap(s=>[s,...s.split(/[。；;]/)])].filter(binds);
  if (!excerpt) reasons.push('缺少可核对的需求原文摘录');
  else if (!compactEvidence(article).includes(excerpt)) reasons.push('未在公告正文中找到完整的需求摘录');
  else if (!candidates.length) reasons.push('无法将需求摘录唯一归属到该企业');
  else if (!candidates.some(contactsMatch)) reasons.push('提取的联系人、电话或微信无法在同一企业的原文中核实');
  return { ...lead, needs_review: reasons.length > 0, review_reasons: reasons };
}

export function shouldAutoPublish(lead, threshold = DEFAULT_CONFIDENCE_THRESHOLD) {
  return reviewReasons(lead, threshold).length === 0;
}

export async function discoverPublicPages({ brief, keywords, region, demandTypes }) {
  const text = String(brief || '').trim();
  if (!text) return { pages: [] };
  const query = [region, keywords, demandTypes, text].filter(Boolean).join(' ');
  const searched = await searchPublicWeb(query);
  const direct = searchResultLinks(searched.results);
  if (direct.length) return { pages: direct };
  const result = await chat(
    [
      {
        role: 'system',
        content:
          '你只根据本次联网搜索结果挑选可直接打开的公开网页。不要编造网址，不要登录，不要使用需要账号才能看的页面。公众号只接受已经公开、无需登录即可阅读的文章。没有合适结果时 pages 为空数组。只输出 JSON。',
      },
      {
        role: 'user',
        content: JSON.stringify({
          instruction: '从搜索结果中选出最多 5 个最相关的公开页面。返回 {"pages":[{"title":"","url":""}]}。url 必须来自本次搜索结果。',
          keywords: keywords || '',
          region: region || '',
          demand_types: demandTypes || '',
          brief: text,
        }),
      },
    ],
    { temperature: 0.1, maxTokens: 1200, webSearch: true, searchQuery: query }
  );
  if (result.skipped) return { pages: [], skipped: true, reason: searched.reason || result.reason };
  const found = searchResultLinks(result.webSearch);
  const allowed = new Set(found.map((item) => item.url));
  const parsed = parseJson(result.content);
  const picked = Array.isArray(parsed?.pages) ? parsed.pages : [];
  const chosen = [];
  const seen = new Set();
  for (const item of picked) {
    const key = urlKey(item?.url);
    if (!key || seen.has(key) || !allowed.has(key)) continue;
    seen.add(key);
    chosen.push({ name: String(item?.title || '').slice(0, 80), url: key });
  }
  const pages = (chosen.length ? chosen : found).slice(0, 5);
  if (!pages.length) return { pages: [], reason: searched.reason || '没有找到可打开的公开页面' };
  return { pages };
}

export async function extractLeads({ pageUrl, text, profile }) {
  const result = await chat(
    [
      {
        role: 'system',
        content:
          '你从公开网页正文中抽取企业用工或人力服务需求。只输出 JSON 对象，不要编造页面上没有的电话或单位。没有需求时 leads 为空数组。' + OPPORTUNITY_RULES,
      },
      {
        role: 'user',
        content: JSON.stringify({
          instruction:
            '返回 { "leads": [ { "company", "summary", "region", "demand_type", "contact_name", "phone", "wechat", "source_url", "published_at", "confidence", "excerpt", "intermediary" } ] }。confidence 为 0 到 1。excerpt 摘录原文中支持该判断的短句。',
          keywords: profile.keywords,
          region: profile.region,
          demand_types: profile.demand_types,
          page_url: pageUrl,
          page_text: text,
        }),
      },
    ],
    { json: true, temperature: 0.1, maxTokens: 2500 }
  );
  if (result.skipped) return { skipped: true, reason: result.reason, leads: [] };
  const parsed = parseJson(result.content);
  const rows = Array.isArray(parsed?.leads) ? parsed.leads : [];
  const key = urlKey(pageUrl);
  const leads = rows.map(row => normalizeExtracted(row, pageUrl)).filter(lead =>
    key && lead.source_url_key === key && lead.company_key && lead.summary && text)
    .map(lead => ({ ...lead, ...classifyOpportunity(lead, { text }) })).filter(lead => !lead.reason);
  const companies = leads.map(lead => lead.company);
  return { skipped: false, leads: leads.map(lead => checkLeadEvidence(lead, text, companies)) };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
