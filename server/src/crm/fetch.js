/**
 * 公开页采集：直接打开说明里的 http(s) 地址，其余描述只用来查找无需登录的公开页。
 * 遵守 robots、限速、超时和体积上限；不带登录态，不处理验证码。
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { chat, parseJson, searchPublicWeb } from '../activities/ai.js';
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
    parsed = JSON.parse(json || 'null');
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

function ipv4Private(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n))) return true;
  const [a, b] = p;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isPrivateAddress(ip) {
  const value = String(ip || '').toLowerCase();
  if (!value) return true;
  if (value === '::1' || value === '::') return true;
  if (value.startsWith('fe80:') || value.startsWith('fc') || value.startsWith('fd')) return true;
  if (value.startsWith('::ffff:')) return isPrivateAddress(value.slice(7));
  if (net.isIP(value) === 4) return ipv4Private(value);
  return net.isIP(value) !== 6;
}

export async function assertPublicHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('来源地址不是公开主机');
  }
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('来源地址不是公开主机');
    return;
  }
  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some((row) => isPrivateAddress(row.address))) {
    throw new Error('来源地址解析到了内网，已跳过');
  }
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
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18000);
}

async function readLimited(res) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('页面超过体积上限');
    return buf.toString('utf8');
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('页面超过体积上限');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': UA, Accept: 'text/html,text/plain;q=0.9,*/*;q=0.1' },
    });
    if (!res.ok) throw new Error(`页面返回 ${res.status}`);
    const finalUrl = normalizeUrl(res.url || url);
    if (!finalUrl) throw new Error('跳转后的地址不是公开网页');
    await assertPublicHost(finalUrl.hostname);
    const type = String(res.headers.get('content-type') || '');
    if (type && !/text\/html|text\/plain|application\/xhtml/i.test(type)) {
      throw new Error('页面不是可阅读的公开文本');
    }
    return { text: await readLimited(res), finalUrl: finalUrl.toString() };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPublicPage(rawUrl) {
  const url = normalizeUrl(rawUrl);
  if (!url) throw new Error('来源地址必须是 http 或 https');
  await assertPublicHost(url.hostname);
  const robotsUrl = `${url.protocol}//${url.host}/robots.txt`;
  let allowed = true;
  try {
    const robots = await fetchText(robotsUrl);
    allowed = robotsAllows(robots.text, url.pathname || '/');
  } catch {
    allowed = true;
  }
  if (!allowed) throw new Error('robots.txt 不允许抓取该页面');
  const page = await fetchText(url.toString());
  return { url: page.finalUrl, text: htmlToText(page.text) };
}

export function normalizeExtracted(item, pageUrl) {
  const company = String(item?.company || '').trim().slice(0, 200);
  const summary = String(item?.summary || '').trim().slice(0, 1000);
  const sourceUrl = urlKey(item?.source_url || pageUrl);
  let confidence = Number(item?.confidence);
  if (!Number.isFinite(confidence)) confidence = 0;
  if (confidence > 1) confidence = confidence / 100;
  confidence = Math.max(0, Math.min(1, confidence));
  const published = String(item?.published_at || '').slice(0, 10);
  return {
    company,
    company_key: normalizeCompany(company),
    summary,
    region: String(item?.region || '').trim().slice(0, 120),
    demand_type: String(item?.demand_type || '').trim().slice(0, 80),
    contact_name: String(item?.contact_name || '').trim().slice(0, 80),
    phone: String(item?.phone || '').trim().slice(0, 40),
    phone_key: normalizePhone(item?.phone),
    wechat: String(item?.wechat || '').trim().slice(0, 80),
    source_url: sourceUrl,
    source_url_key: sourceUrl,
    excerpt: String(item?.excerpt || '').trim().slice(0, 1000),
    confidence,
    published_at: /^\d{4}-\d{2}-\d{2}$/.test(published) ? published : null,
  };
}

/** 检索线索自动进入公海的置信度。不在方案里单独配置。 */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.7;

export function shouldAutoPublish(lead, threshold = DEFAULT_CONFIDENCE_THRESHOLD) {
  return Boolean(lead.company && lead.summary && lead.source_url && lead.confidence >= Number(threshold));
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
          '你从公开网页正文中抽取企业用工或人力服务需求。只输出 JSON 对象，不要编造页面上没有的电话或单位。没有需求时 leads 为空数组。',
      },
      {
        role: 'user',
        content: JSON.stringify({
          instruction:
            '返回 { "leads": [ { "company", "summary", "region", "demand_type", "contact_name", "phone", "wechat", "source_url", "published_at", "confidence", "excerpt" } ] }。confidence 为 0 到 1。excerpt 摘录原文中支持该判断的短句。',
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
  return { skipped: false, leads: rows.map((row) => normalizeExtracted(row, pageUrl)) };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
