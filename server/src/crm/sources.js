import { normalizeUrl, urlKey } from './fetch.js';

// 只用于历史链接的展示。新来源优先使用搜索结果附带的媒体名，不影响搜索范围。
const names = new Map(Object.entries({
  'www.binzhouw.com': '滨州网', 'caifuhao.eastmoney.com': '东方财富·财富号',
  'finance.sina.com.cn': '新浪财经', 'finance.sina.cn': '新浪财经',
  'www.liusuan.org': '中国硫酸工业协会', 'www.qhccoo.cn': '齐河在线',
  'jinan.sdchina.com': '中国山东网·济南', 'www.escn.com.cn': '中国储能网',
  'hbxw.hebnews.cn': '河北新闻网', 'www.hbynet.net': '河青新闻网',
  'heb.hebccw.cn': '长城网·河北', 'news.qq.com': '腾讯新闻',
  'www.163.com': '网易', 'www.sohu.com': '搜狐', 'mp.weixin.qq.com': '微信公众平台',
  'paper.dzwww.com': '大众网数字报', 'm2.dzplus.dzng.com': '大众新闻',
  'www.dezhoudaily.com': '德州新闻网', 'm.dezhoudaily.com': '德州新闻网',
  'binzhou.iqilu.com': '齐鲁网·滨州', 'www.hsrcw.com': '衡水人才网',
  'www.liepin.com': '猎聘', 'www.offcn.com': '中公教育', 'www.langya.cn': '琅琊新闻网',
  'www.quanzhi.com': '全职招聘', 'm.gaoxiaojob.com': '高校人才网', 'm.qushigong.com': '众工在线（去施工）',
  'www.shanganclaw.com': '上岸Claw', 'www.ningjin123.com.cn': '宁晋123', 'www.ygzpw.net': '阳谷招聘网',
  'www.cnboling.cn': '博陵网', 'www.zggqzp.com': '国企招聘网', 'www.jgjapp.com': '吉工家',
}));

function mediaLabel(value) {
  const label = String(value || '').trim();
  return /^[\p{L}\d·._()（） -]{1,48}$/u.test(label) && !/\d{7}/.test(label) ? label : '';
}

export function sourcePages(lead, links = []) {
  const pages = new Map();
  const add = (raw, media, note) => {
    const url = urlKey(raw);
    if (!url) return;
    const host = normalizeUrl(url).hostname;
    const site = mediaLabel(media) || pages.get(url)?.site || names.get(host) || host;
    pages.set(url, { url, site, ...(note ? { note } : {}) });
  };
  add(lead.source_url || lead.source_url_key);
  for (const row of links) add(row.source_url_key, row.site_name, row.source_note);
  return [...pages.values()];
}

// 一次加载整页记录，列表只返回计数。详情和待审列表按原有权限展示链接。
export async function attachSources(db, leads) {
  if (!leads.length) return;
  const [links] = await db.query(
    'SELECT lead_id,source_url_key,site_name,source_note FROM crm_lead_sources WHERE lead_id IN (?) ORDER BY lead_id,last_seen_at DESC,source_url_key',
    [leads.map(l => l.id)]);
  const groups = new Map();
  for (const link of links) {
    if (!groups.has(link.lead_id)) groups.set(link.lead_id, []);
    groups.get(link.lead_id).push(link);
  }
  for (const lead of leads) lead.pages = sourcePages(lead, groups.get(lead.id));
}

export async function recordSource(db, id, url, media) {
  const key = urlKey(url);
  if (!key || key.length > 500) return;
  const name = mediaLabel(media);
  await db.query(
    'INSERT INTO crm_lead_sources (lead_id,source_url_key,site_name) VALUES (?,?,?) ON DUPLICATE KEY UPDATE last_seen_at=NOW(),site_name=COALESCE(NULLIF(?,\'\'),site_name)',
    [id, key, name, name]);
}
