/**
 * 公开页采集：直接打开说明里的 http(s) 地址，其余描述只用来查找无需登录的公开页。
 * 遵守 robots、限速、超时和体积上限；不带登录态，不处理验证码。
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { chat, parseJson, searchPublicWeb } from '../activities/ai.js';
import { OPPORTUNITY_RULES, classifyOpportunity } from './opportunity.js';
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
  const phone = String(item?.phone || '').trim().slice(0, 40);
  const published = String(item?.published_at || '').trim();
  const validDate = /^[1-9]\d{3}-\d{2}-\d{2}$/.test(published) && Number.isFinite(Date.parse(published))
    && new Date(published).toISOString().slice(0, 10) === published;
  return {
    company,
    company_key: normalizeCompany(company),
    summary,
    region: String(item?.region || '').trim().slice(0, 120),
    demand_type: String(item?.demand_type || '').trim().slice(0, 80),
    contact_name: String(item?.contact_name || '').trim().slice(0, 80),
    phone,
    phone_key: normalizePhone(phone),
    wechat: String(item?.wechat || '').trim().slice(0, 80),
    source_url: sourceUrl,
    source_url_key: sourceUrl,
    excerpt: String(item?.excerpt || '').trim().slice(0, 1000),
    confidence,
    intermediary: item?.intermediary === true,
    published_at: validDate ? published : null,
    needs_review: Boolean((published && !validDate) || String(item?.phone || '').trim().length > 40
      || String(item?.wechat || '').trim().length > 80 || String(item?.summary || '').trim().length > 1000),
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

export function checkLeadEvidence(lead, text, companies = []) {
  const compact = s => s.replace(/\s+/g, '');
  const company = compact(lead.company);
  const excerpt = compact(lead.excerpt);
  if (!company || !excerpt || lead.needs_review || lead.intermediary) return { ...lead, needs_review: true };
  const others = companies.map(compact).filter(name => name && !company.includes(name));
  const matches = block => {
    const line = compact(block);
    if (!line.includes(company) || !line.includes(excerpt)) return false;
    if (lead.contact_name && !line.includes(compact(lead.contact_name))) return false;
    if (lead.phone && !containsPhone(block, lead.phone_key)) return false;
    if (lead.wechat && !block.match(/[a-zA-Z0-9_-]+/g)?.includes(lead.wechat)) return false;
    // 没有行界的名单也可能混在同一段中，包括模型只返回了其中一家时。
    // 邀请对象的通称不构成第二家单位。
    const rest = line.replaceAll(company, '').replace(/欢迎(?:符合条件的|有资质的)?企业(?:报名|参与|申请)/g, '');
    return !others.some(name => line.includes(name)) &&
      !/公司|集团|企业|工厂|厂招聘|厂招工|学校|医院|合作社|事务所|研究院/.test(rest);
  };
  const supported = String(text || '').split(/[\r\n]+/).some(block =>
    matches(block) || (/[。；;]/.test(block) && block.split(/(?<=[。；;])/).some(matches)));
  return { ...lead, needs_review: !supported };
}

export function shouldAutoPublish(lead, threshold = DEFAULT_CONFIDENCE_THRESHOLD) {
  return Boolean(!lead.intermediary && !lead.needs_review && lead.company && lead.summary && lead.source_url && lead.confidence >= Number(threshold));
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
