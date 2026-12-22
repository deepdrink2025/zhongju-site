import { withTransaction } from '../activities/access.js';
import { hasAnyRole } from '../contracts/util.js';
import { ACTIVE_STATUSES, DEFAULT_RULES, firstContactDue, normalizeRules, overdueReleaseAt } from './rules.js';

export async function loadRules(db) {
  const [[row]] = await db.query('SELECT * FROM crm_rules WHERE id = 1');
  return normalizeRules(row || {}, DEFAULT_RULES);
}

// 所有分配入口先锁账号，再锁线索。并发停用、改角色和认领必须使用同一把锁。
export async function lockOwner(db, userId) {
  const [[user]] = await db.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
  if (user?.status !== 'active' || !hasAnyRole(user, ['admin', 'sales'])) {
    throw Object.assign(new Error('目标账号已停用或没有客户管理权限'), { status: 409 });
  }
  return user;
}

// 即使该单位尚未入库，也有唯一的行可锁。三种录入方式共享同一个判重范围。
export async function lockCompany(db, key) {
  if (!key || key.length > 200) throw Object.assign(new Error('请填写有效的单位名称'), { status: 400 });
  await db.query('INSERT INTO crm_companies (company_key) VALUES (?) ON DUPLICATE KEY UPDATE company_key=company_key', [key]);
  const [hits] = await db.query(
    "SELECT * FROM crm_leads WHERE company_key = ? AND status <> 'discarded' ORDER BY id DESC FOR UPDATE", [key]
  );
  if (hits.length) {
    const [sources] = await db.query('SELECT lead_id, source_url_key FROM crm_lead_sources WHERE lead_id IN (?) FOR UPDATE',
      [hits.map(row => row.id)]);
    const byId = new Map(hits.map(row => [row.id, row]));
    for (const source of sources) (byId.get(source.lead_id).aliases ??= new Set()).add(source.source_url_key);
  }
  return hits;
}

const EXPANSION_TYPE = /扩产|扩能|扩容|扩建|新增产能|新产线|新增产线|投产|新车间/;
const quote = text => String(text || '').normalize('NFKC').replace(/\s+/g, '');
const publishedDay = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);

// 同一项目的摘录可能省略中间介绍。短版必须保留具体项目句，且各段在长版中按顺序逐字出现。
function sameProjectExcerpt(a, b) {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  const fragments = shorter.split(/\.{3,}/).filter(Boolean);
  if (fragments.join('').length < 36 ||
      !fragments.some(s => s.length >= 18 && /项目|产线|生产线|车间|厂区/.test(s))) return false;
  let start = 0;
  for (const text of fragments) {
    const index = longer.indexOf(text, start);
    if (index < 0) return false;
    start = index + text.length;
  }
  return true;
}

// 跨站新闻有时只摘到主副标题，正文开头还可能多一行记者署名。
// 限同公司同日的扩产转载，主副标题须完整逐字相同，避免按相似关键词合并不同项目。
function projectHeadline(excerpt) {
  const [title, subtitle] = excerpt.trim().split(/\r?\n/).map(quote);
  if (!subtitle || title.length < 12 || subtitle.length < 8 || title.length + subtitle.length < 26 ||
      !/项目|产线|生产线|车间|厂区|工厂/.test(title) || /[。；]|招聘|招工|直招/.test(title + subtitle)) return '';
  return title + '\n' + subtitle;
}

export function duplicateDemand(hits, { phone_key, source_url_key, summary, demand_type, excerpt, published_at }) {
  return hits.find(row => {
    // 同一企业可有多个需求。公告页或前台电话相同也不能覆盖明确不同的需求类型。
    const sameSource = source_url_key && (source_url_key === row.source_url_key || row.aliases?.has(source_url_key));
    // 同一扩产新闻的模型分类措辞可能不同。跨来源仅在同日且长段原文一致时合并转载。
    if (excerpt && row.excerpt &&
        EXPANSION_TYPE.test(demand_type) && EXPANSION_TYPE.test(row.demand_type)) {
      const evidence = quote(excerpt), prior = quote(row.excerpt);
      const sameDay = published_at && publishedDay(published_at) === publishedDay(row.published_at);
      const headline = sameDay && projectHeadline(excerpt);
      if (headline && headline === projectHeadline(row.excerpt)) return true;
      if (evidence.length >= 20 && evidence === prior && (sameSource || (evidence.length >= 40 && sameDay))) return true;
      if (sameSource && sameDay && sameProjectExcerpt(evidence, prior)) return true;
    }
    if (demand_type && row.demand_type && demand_type !== row.demand_type) return false;
    if (sameSource) return true;
    if (phone_key && row.phone_key) return phone_key === row.phone_key;
    return summary === row.summary || Boolean(demand_type && demand_type === row.demand_type);
  });
}

export async function logClaim(db, leadId, userId, action, detail = '', due = null) {
  await db.query(
    'INSERT INTO crm_claim_logs (lead_id, user_id, action, detail, first_due_at) VALUES (?, ?, ?, ?, ?)',
    [leadId, userId, action, String(detail).slice(0, 300), due]
  );
}

export async function assignLead(db, row, target, rules, detail) {
  if (row.owner_user_id === target.id) return;
  if (row.owner_user_id) await logClaim(db, row.id, row.owner_user_id, 'reassign', '改派给 ' + target.name);
  if (row.status === 'claimed' || row.status === 'pool') {
    const due = firstContactDue(new Date(), rules);
    await db.query(
      `UPDATE crm_leads SET status='claimed', owner_user_id=?, claimed_at=NOW(), first_contact_due_at=?,
       first_contacted_at=NULL, next_follow_at=NULL, updated_at=NOW() WHERE id=?`, [target.id, due, row.id]
    );
    await logClaim(db, row.id, target.id, 'claim', detail, due);
  } else {
    // 保留已约定的跟进时间，转交已首联的客户不产生新的首联指标。
    await db.query('UPDATE crm_leads SET owner_user_id=?, claimed_at=NOW(), first_contact_due_at=NULL WHERE id=?', [target.id, row.id]);
    await logClaim(db, row.id, target.id, 'handover', detail);
  }
}

export async function handoverLeads(db, userId, receiver) {
  const [rows] = await db.query('SELECT * FROM crm_leads WHERE owner_user_id=? AND status IN (?) ORDER BY id FOR UPDATE',
    [userId, ACTIVE_STATUSES]);
  if (!rows.length) return 0;
  const rules = await loadRules(db);
  let transferred = 0;
  for (const row of rows) {
    if (await releaseIfExpired(db, row, rules)) continue;
    await assignLead(db, row, receiver, rules, '原负责人停用或撤权，管理员接管');
    transferred++;
  }
  return transferred;
}

function expired(row, rules, now) {
  if (!row || !ACTIVE_STATUSES.includes(row.status)) return false;
  const due = row.status === 'claimed' ? row.first_contact_due_at : overdueReleaseAt(row.next_follow_at, rules);
  return due && new Date(due) <= now;
}

export async function releaseIfExpired(db, row, rules, now = new Date()) {
  if (!expired(row, rules, now)) return false;
  await db.query(`UPDATE crm_leads SET status='pool', owner_user_id=NULL, claimed_at=NULL, first_contact_due_at=NULL,
    first_contacted_at=NULL, next_follow_at=NULL, updated_at=NOW() WHERE id=?`, [row.id]);
  const first = row.status === 'claimed';
  if (row.owner_user_id) await logClaim(db, row.id, row.owner_user_id, first ? 'timeout_release' : 'overdue_release',
    first ? '超时未联，自动退回共域' : '跟进逾期，自动退回共域');
  return true;
}

export async function sweepExpired(pool, now = new Date()) {
  const rules = await loadRules(pool);
  const cutoff = new Date(now.getTime() - rules.overdue_release_days * 86400000);
  let cursor = 0;
  for (;;) {
    const [rows] = await pool.query(
      `SELECT id, status, first_contact_due_at, next_follow_at FROM crm_leads WHERE id > ? AND
       ((status='claimed' AND first_contact_due_at <= ?) OR (status IN (?) AND next_follow_at <= ?))
       ORDER BY id LIMIT 100`, [cursor, now, ACTIVE_STATUSES.filter(s => s !== 'claimed'), cutoff]);
    for (const row of rows) {
      if (!expired(row, rules, now)) continue;
      await withTransaction(pool, async db => {
        const [[locked]] = await db.query('SELECT * FROM crm_leads WHERE id=? FOR UPDATE', [row.id]);
        await releaseIfExpired(db, locked, rules, now);
      });
    }
    if (rows.length < 100) return;
    cursor = rows.at(-1).id;
  }
}
