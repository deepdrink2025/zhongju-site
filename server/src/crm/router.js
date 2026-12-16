/**
 * 共域客户管理 API（/api/crm）
 * 业务员与主管理员可进入。联系方式：管理员或当前认领人看明文，其余打码。
 */
import express from 'express';
import * as a from '../auth.js';
import { hasRole, parseRoles } from '../contracts/util.js';
import { withTransaction } from '../activities/access.js';
import {
  ACTIVE_STATUSES,
  CLOSED_STATUSES,
  DEFAULT_RULES,
  MANUAL_SOURCES,
  claimBlockReason,
  firstContactDue,
  isOverdue,
  maskPhone,
  maskWechat,
  normalizeCompany,
  normalizePhone,
  normalizeRules,
  overdueReleaseAt,
  parseCrmRange,
  parseLeadListQuery,
  eachDay,
  recentFetchSince,
  shanghaiParts,
  statusFromResult,
  validateFollowup,
} from './rules.js';
import { DEFAULT_CONFIDENCE_THRESHOLD, packSourceBrief, readStoredSources, splitSourceBrief, urlKey } from './fetch.js';
import { DEFAULT_RETRIEVE_PROMPT, optimizeRetrievePrompt, resolveRetrievePrompt } from './retrieve.js';
import { runProfile } from './scheduler.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const str = (v) => (v == null ? '' : String(v).trim());
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

function isAdmin(user) {
  return hasRole(user, 'admin');
}

function sameUser(left, right) {
  return left != null && right != null && Number(left) === Number(right);
}

function canSeeContact(user, lead) {
  return isAdmin(user) || sameUser(lead.owner_user_id, user.id);
}

function presentLead(lead, user, ownerName) {
  const plain = canSeeContact(user, lead);
  return {
    id: lead.id,
    company: lead.company,
    summary: lead.summary,
    region: lead.region,
    demand_type: lead.demand_type,
    contact_name: plain ? lead.contact_name : lead.contact_name ? `${String(lead.contact_name).slice(0, 1)}*` : '',
    phone: plain ? lead.phone : maskPhone(lead.phone),
    wechat: plain ? lead.wechat : maskWechat(lead.wechat),
    contact_masked: !plain,
    source_type: lead.source_type,
    source_name: lead.source_name,
    source_url: lead.source_url,
    excerpt: isAdmin(user) || sameUser(lead.owner_user_id, user.id) ? lead.excerpt : '',
    confidence: lead.confidence == null ? null : Number(lead.confidence),
    published_at: lead.published_at,
    status: lead.status,
    owner_user_id: lead.owner_user_id,
    owner_name: ownerName || null,
    claimed_at: lead.claimed_at,
    first_contact_due_at: lead.first_contact_due_at,
    first_contacted_at: lead.first_contacted_at,
    next_follow_at: lead.next_follow_at,
    last_follow_at: lead.last_follow_at,
    last_result: lead.last_result,
    seen_count: lead.seen_count,
    last_seen_at: lead.last_seen_at,
    created_by: lead.created_by,
    created_at: lead.created_at,
    overdue: isOverdue(lead),
  };
}

async function loadRules(pool) {
  const [rows] = await pool.query('SELECT * FROM crm_rules WHERE id = 1');
  return normalizeRules(rows[0] || {}, DEFAULT_RULES);
}

async function latestNotes(pool, leadIds) {
  const ids = [...new Set(leadIds.filter(Boolean))];
  if (!ids.length) return new Map();
  const [rows] = await pool.query(
    `SELECT f.lead_id, f.note, f.reason, latest.n AS note_count
     FROM crm_followups f
     INNER JOIN (
       SELECT lead_id, MAX(id) AS id, COUNT(*) AS n
       FROM crm_followups
       WHERE lead_id IN (${ids.map(() => '?').join(',')})
       GROUP BY lead_id
     ) latest ON latest.id = f.id`,
    ids
  );
  return new Map(rows.map((row) => [row.lead_id, row]));
}

async function ownerNames(pool, ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Map();
  const [rows] = await pool.query(`SELECT id, name FROM users WHERE id IN (${uniq.map(() => '?').join(',')})`, uniq);
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function logClaim(conn, leadId, userId, action, detail = '') {
  await conn.query('INSERT INTO crm_claim_logs (lead_id, user_id, action, detail) VALUES (?, ?, ?, ?)', [
    leadId,
    userId,
    action,
    String(detail || '').slice(0, 300),
  ]);
}

export async function sweepExpired(pool, now = new Date()) {
  const rules = await loadRules(pool);
  const [claimed] = await pool.query(
    "SELECT id, owner_user_id FROM crm_leads WHERE status = 'claimed' AND first_contact_due_at IS NOT NULL AND first_contact_due_at <= ?",
    [now]
  );
  for (const row of claimed) {
    await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [row.id]);
      const lead = locked[0];
      if (!lead || lead.status !== 'claimed' || !lead.first_contact_due_at || new Date(lead.first_contact_due_at) > now) return;
      await conn.query(
        `UPDATE crm_leads SET status = 'pool', owner_user_id = NULL, claimed_at = NULL, first_contact_due_at = NULL, updated_at = NOW() WHERE id = ?`,
        [lead.id]
      );
      if (lead.owner_user_id) await logClaim(conn, lead.id, lead.owner_user_id, 'timeout_release', '超时未联，自动退回共域');
    });
  }

  const [open] = await pool.query(
    `SELECT id, owner_user_id, status, next_follow_at FROM crm_leads
     WHERE status IN ('following','intention','appointed','paused','unreachable') AND next_follow_at IS NOT NULL`
  );
  for (const row of open) {
    const releaseAt = overdueReleaseAt(row.next_follow_at, rules);
    if (!releaseAt || releaseAt > now) continue;
    await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [row.id]);
      const lead = locked[0];
      if (!lead || !ACTIVE_STATUSES.includes(lead.status) || lead.status === 'claimed') return;
      const again = overdueReleaseAt(lead.next_follow_at, rules);
      if (!again || again > now) return;
      await conn.query(
        `UPDATE crm_leads SET status = 'pool', owner_user_id = NULL, claimed_at = NULL, first_contact_due_at = NULL,
         next_follow_at = NULL, updated_at = NOW() WHERE id = ?`,
        [lead.id]
      );
      if (lead.owner_user_id) await logClaim(conn, lead.id, lead.owner_user_id, 'overdue_release', '跟进逾期，自动退回共域');
    });
  }
}

async function findDuplicate(pool, { companyKey, phoneKey, sourceUrlKey, excludeId }) {
  const clauses = [];
  const params = [];
  if (sourceUrlKey) {
    clauses.push('source_url_key = ?');
    params.push(sourceUrlKey);
  }
  if (companyKey && phoneKey) {
    clauses.push('(company_key = ? AND phone_key = ?)');
    params.push(companyKey, phoneKey);
  } else if (companyKey) {
    clauses.push('company_key = ?');
    params.push(companyKey);
  }
  if (!clauses.length) return null;
  let sql = `SELECT * FROM crm_leads WHERE status <> 'discarded' AND (${clauses.join(' OR ')})`;
  if (excludeId) {
    sql += ' AND id <> ?';
    params.push(excludeId);
  }
  sql += ' ORDER BY id DESC LIMIT 1';
  const [rows] = await pool.query(sql, params);
  return rows[0] || null;
}

function dayRange(day) {
  const start = new Date(`${day}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 86400000);
  return [start, end];
}

export function createCrmRouter(pool) {
  const router = express.Router();
  const auth = a.authRequired(pool);
  const crmUser = a.requireRole('admin', 'sales');
  const adminOnly = a.requireRole('admin');

  router.use((_req, res, next) => {
    res.set('X-Robots-Tag', 'noindex');
    next();
  });

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  router.use(auth, crmUser, wrap(async (_req, _res, next) => {
    await sweepExpired(pool);
    next();
  }));

  router.get('/rules', wrap(async (_req, res) => {
    res.json({ rules: await loadRules(pool) });
  }));

  router.put('/rules', adminOnly, wrap(async (req, res) => {
    const next = normalizeRules(req.body || {}, await loadRules(pool));
    if (next.work_end <= next.work_start) throw err(400, '下班时间必须晚于上班时间');
    await pool.query(
      `UPDATE crm_rules SET daily_limit = ?, first_contact_hours = ?, cooldown_days = ?, overdue_release_days = ?, work_start = ?, work_end = ? WHERE id = 1`,
      [next.daily_limit, next.first_contact_hours, next.cooldown_days, next.overdue_release_days, next.work_start, next.work_end]
    );
    res.json({ rules: next });
  }));

  router.get('/pool', wrap(async (req, res) => {
    const q = str(req.query.q);
    const source = str(req.query.source).slice(0, 120);
    const params = [];
    let sql = "SELECT * FROM crm_leads WHERE status = 'pool'";
    if (source === 'manual') {
      sql += " AND source_type IN ('manual', 'admin')";
    } else if (source && source !== 'all') {
      sql += " AND source_type = 'ai' AND source_name = ?";
      params.push(source);
    }
    if (q) {
      sql += ' AND (company LIKE ? OR summary LIKE ? OR region LIKE ?)';
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    sql += ' ORDER BY last_seen_at DESC, id DESC LIMIT 200';
    const [rows] = await pool.query(sql, params);
    const [profileRows] = await pool.query('SELECT name FROM crm_profiles ORDER BY id DESC');
    const categories = [];
    const seen = new Set();
    for (const row of profileRows) {
      const name = String(row.name || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      categories.push(name);
    }
    const rules = await loadRules(pool);
    const today = shanghaiParts().day;
    const [start, end] = dayRange(today);
    const [[claimed]] = await pool.query(
      "SELECT COUNT(*) AS n FROM crm_claim_logs WHERE user_id = ? AND action = 'claim' AND created_at >= ? AND created_at < ?",
      [req.user.id, start, end]
    );
    const claimedToday = Number(claimed.n);
    res.json({
      leads: rows.map((row) => presentLead(row, req.user)),
      categories,
      quota: {
        daily_limit: rules.daily_limit,
        claimed_today: claimedToday,
        remaining: Math.max(0, rules.daily_limit - claimedToday),
      },
    });
  }));

  router.get('/mine', wrap(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT * FROM crm_leads WHERE owner_user_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')}) ORDER BY FIELD(status, 'claimed') DESC, next_follow_at IS NULL, next_follow_at ASC, id DESC`,
      [req.user.id, ...ACTIVE_STATUSES]
    );
    res.json({ leads: rows.map((row) => presentLead(row, req.user, req.user.name)) });
  }));

  router.get('/leads', adminOnly, wrap(async (req, res) => {
    const parsed = parseLeadListQuery(req.query);
    if (parsed.error) throw err(400, parsed.error);
    const params = [];
    let sql = "SELECT * FROM crm_leads WHERE status <> 'discarded'";
    if (parsed.q) {
      sql += ' AND (company LIKE ? OR contact_name LIKE ? OR phone LIKE ? OR summary LIKE ?)';
      const like = `%${parsed.q}%`;
      params.push(like, like, like, like);
    }
    if (parsed.owner === 'none') sql += ' AND owner_user_id IS NULL';
    else if (parsed.owner) {
      sql += ' AND owner_user_id = ?';
      params.push(parsed.owner);
    }
    if (parsed.status === 'closed') {
      sql += ` AND status IN (${CLOSED_STATUSES.map(() => '?').join(',')})`;
      params.push(...CLOSED_STATUSES);
    } else if (parsed.status === 'active') {
      sql += ` AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`;
      params.push(...ACTIVE_STATUSES);
    } else if (parsed.status) {
      sql += ' AND status = ?';
      params.push(parsed.status);
    }
    if (parsed.overdue) {
      const overdueStatuses = ACTIVE_STATUSES.filter((status) => status !== 'claimed');
      sql += ` AND status IN (${overdueStatuses.map(() => '?').join(',')}) AND next_follow_at IS NOT NULL AND next_follow_at <= NOW()`;
      params.push(...overdueStatuses);
    }
    sql += ' ORDER BY COALESCE(last_follow_at, updated_at, created_at) DESC, id DESC LIMIT 300';
    const [rows] = await pool.query(sql, params);
    const names = await ownerNames(pool, rows.map((row) => row.owner_user_id));
    const notes = await latestNotes(pool, rows.map((row) => row.id));
    res.json({
      leads: rows.map((row) => {
        const note = notes.get(row.id);
        return {
          ...presentLead(row, req.user, names.get(row.owner_user_id)),
          last_note: note?.note || '',
          last_reason: note?.reason || '',
          note_count: note ? Number(note.note_count) : 0,
        };
      }),
    });
  }));

  router.get('/leads/:id', wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    const [rows] = await pool.query('SELECT * FROM crm_leads WHERE id = ?', [id]);
    const lead = rows[0];
    if (!lead || lead.status === 'discarded') throw err(404, '线索不存在');
    const admin = isAdmin(req.user);
    const mine = sameUser(lead.owner_user_id, req.user.id);
    if (!admin && !mine && lead.status !== 'pool') throw err(403, '这条线索不在你的范围内');
    if (!admin && lead.status === 'review') throw err(403, '待审线索仅管理员可见');
    const names = await ownerNames(pool, [lead.owner_user_id]);
    const [followups] = admin || mine
      ? await pool.query(
          `SELECT f.*, u.name AS user_name FROM crm_followups f LEFT JOIN users u ON u.id = f.user_id WHERE f.lead_id = ? ORDER BY f.id ASC`,
          [id]
        )
      : [[]];
    const [logs] = admin || mine
      ? await pool.query(
          `SELECT l.*, u.name AS user_name FROM crm_claim_logs l LEFT JOIN users u ON u.id = l.user_id WHERE l.lead_id = ? ORDER BY l.id ASC`,
          [id]
        )
      : await pool.query(
          `SELECT l.*, u.name AS user_name FROM crm_claim_logs l LEFT JOIN users u ON u.id = l.user_id
           WHERE l.lead_id = ? AND l.action IN ('sales_return','timeout_release','overdue_release','admin_recall')
           ORDER BY l.id ASC`,
          [id]
        );
    res.json({ lead: presentLead(lead, req.user, names.get(lead.owner_user_id)), followups, logs });
  }));

  router.post('/leads', adminOnly, wrap(async (req, res) => {
    const company = str(req.body?.company);
    const summary = str(req.body?.summary);
    if (!company || company.length > 200) throw err(400, '请填写单位名称');
    if (!summary || summary.length > 1000) throw err(400, '请填写需求摘要');
    const phone = str(req.body?.phone).slice(0, 40);
    const sourceUrl = urlKey(req.body?.source_url);
    const dup = await findDuplicate(pool, {
      companyKey: normalizeCompany(company),
      phoneKey: normalizePhone(phone),
      sourceUrlKey: sourceUrl,
    });
    if (dup) throw err(409, '已有相同单位或来源的线索，未重复入库');
    const [ins] = await pool.query(
      `INSERT INTO crm_leads
        (company, company_key, summary, region, demand_type, contact_name, phone, phone_key, wechat, source_type, source_name, source_url, source_url_key, excerpt, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'admin', ?, ?, ?, ?, 'pool', ?)`,
      [
        company,
        normalizeCompany(company),
        summary,
        str(req.body?.region).slice(0, 120),
        str(req.body?.demand_type).slice(0, 80),
        str(req.body?.contact_name).slice(0, 80),
        phone,
        normalizePhone(phone),
        str(req.body?.wechat).slice(0, 80),
        str(req.body?.source_name).slice(0, 120) || '管理员录入',
        sourceUrl,
        sourceUrl,
        str(req.body?.excerpt).slice(0, 1000),
        req.user.id,
      ]
    );
    const [rows] = await pool.query('SELECT * FROM crm_leads WHERE id = ?', [ins.insertId]);
    res.json({ lead: presentLead(rows[0], req.user) });
  }));

  router.post('/leads/manual', wrap(async (req, res) => {
    const company = str(req.body?.company);
    const summary = str(req.body?.summary);
    const sourceName = str(req.body?.source_name);
    if (!company || company.length > 200) throw err(400, '请填写单位名称');
    if (!summary || summary.length > 1000) throw err(400, '请填写需求摘要');
    if (!MANUAL_SOURCES.includes(sourceName)) throw err(400, '请选择信息来源');
    const sourceNote = str(req.body?.source_note);
    if (sourceName === '其他' && !sourceNote) throw err(400, '来源为其他时请写明');
    const followErr = validateFollowup(req.body || {});
    if (followErr) throw err(400, followErr);
    const phone = str(req.body?.phone).slice(0, 40);
    const companyKey = normalizeCompany(company);
    const [hits] = await pool.query(
      "SELECT * FROM crm_leads WHERE company_key = ? AND status <> 'discarded' ORDER BY id DESC LIMIT 5",
      [companyKey]
    );
    const poolHit = hits.find((row) => row.status === 'pool');
    if (poolHit) throw err(409, '共域里已有这家单位，请直接去认领');
    const other = hits.find((row) => row.owner_user_id && !sameUser(row.owner_user_id, req.user.id) && ACTIVE_STATUSES.includes(row.status));
    if (other) throw err(409, '已有同事在跟');
    const mine = hits.find((row) => sameUser(row.owner_user_id, req.user.id) && ACTIVE_STATUSES.includes(row.status));
    if (mine) throw err(409, '你已经在跟这家单位');
    if (hits.some((row) => row.status === 'review')) throw err(409, '这家单位的线索还在待审');

    const status = statusFromResult(req.body.result);
    const nextFollow = req.body.next_follow_at ? new Date(req.body.next_follow_at) : null;
    const closed = CLOSED_STATUSES.includes(status);
    const leadId = await withTransaction(pool, async (conn) => {
      const [ins] = await conn.query(
        `INSERT INTO crm_leads
          (company, company_key, summary, region, demand_type, contact_name, phone, phone_key, wechat, source_type, source_name, excerpt, status, owner_user_id, claimed_at, first_contacted_at, next_follow_at, last_follow_at, last_result, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, NOW(), NOW(), ?, NOW(), ?, ?)`,
        [
          company,
          companyKey,
          summary,
          str(req.body?.region).slice(0, 120),
          str(req.body?.demand_type).slice(0, 80),
          str(req.body?.contact_name).slice(0, 80),
          phone,
          normalizePhone(phone),
          str(req.body?.wechat).slice(0, 80),
          sourceName === '其他' ? `其他：${sourceNote}`.slice(0, 120) : sourceName,
          str(req.body?.excerpt).slice(0, 1000),
          closed ? status : status,
          req.user.id,
          closed ? null : nextFollow,
          req.body.result,
          req.user.id,
        ]
      );
      await conn.query(
        'INSERT INTO crm_followups (lead_id, user_id, result, note, reason, next_follow_at) VALUES (?, ?, ?, ?, ?, ?)',
        [ins.insertId, req.user.id, req.body.result, str(req.body?.note).slice(0, 1000), str(req.body?.reason).slice(0, 200), closed ? null : nextFollow]
      );
      await logClaim(conn, ins.insertId, req.user.id, 'manual_create', sourceName);
      return ins.insertId;
    });
    const [rows] = await pool.query('SELECT * FROM crm_leads WHERE id = ?', [leadId]);
    res.json({ lead: presentLead(rows[0], req.user, req.user.name) });
  }));

  router.post('/leads/:id/claim', wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    const rules = await loadRules(pool);
    const today = shanghaiParts().day;
    const [start, end] = dayRange(today);
    const lead = await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row || row.status !== 'pool') throw err(409, '这条线索当前不能认领');
      const [claimRows] = await conn.query(
        "SELECT COUNT(*) AS n FROM crm_claim_logs WHERE user_id = ? AND action = 'claim' AND created_at >= ? AND created_at < ?",
        [req.user.id, start, end]
      );
      const [pending] = await conn.query("SELECT COUNT(*) AS n FROM crm_leads WHERE owner_user_id = ? AND status = 'claimed'", [req.user.id]);
      const [owned] = await conn.query(
        `SELECT status, next_follow_at FROM crm_leads WHERE owner_user_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`,
        [req.user.id, ...ACTIVE_STATUSES]
      );
      const overdueCount = owned.filter((item) => isOverdue(item)).length;
      const [cool] = await conn.query(
        `SELECT id FROM crm_claim_logs WHERE lead_id = ? AND user_id = ? AND action IN ('timeout_release','overdue_release','admin_recall','sales_return') AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT 1`,
        [id, req.user.id, rules.cooldown_days]
      );
      const reason = claimBlockReason({
        rules,
        claimsToday: Number(claimRows[0].n),
        pendingFirst: Number(pending[0].n),
        overdueCount,
        cooling: rules.cooldown_days > 0 && cool.length > 0,
      });
      if (reason) throw err(409, reason);
      const due = firstContactDue(new Date(), rules);
      await conn.query(
        `UPDATE crm_leads SET status = 'claimed', owner_user_id = ?, claimed_at = NOW(), first_contact_due_at = ?, next_follow_at = NULL, updated_at = NOW() WHERE id = ?`,
        [req.user.id, due, id]
      );
      await logClaim(conn, id, req.user.id, 'claim', '认领');
      const [fresh] = await conn.query('SELECT * FROM crm_leads WHERE id = ?', [id]);
      return fresh[0];
    });
    res.json({ lead: presentLead(lead, req.user, req.user.name) });
  }));

  router.post('/leads/:id/followups', wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    const followErr = validateFollowup(req.body || {});
    if (followErr) throw err(400, followErr);
    const status = statusFromResult(req.body.result);
    const closed = CLOSED_STATUSES.includes(status);
    const nextFollow = closed ? null : new Date(req.body.next_follow_at);
    const lead = await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row) throw err(404, '线索不存在');
      if (!sameUser(row.owner_user_id, req.user.id) && !isAdmin(req.user)) throw err(403, '只能更新自己认领的线索');
      if (!ACTIVE_STATUSES.includes(row.status)) throw err(409, '这条线索已经结束，不能再写跟进');
      if (isAdmin(req.user) && !sameUser(row.owner_user_id, req.user.id)) throw err(403, '管理员请先改派给自己，再写跟进');
      await conn.query(
        'INSERT INTO crm_followups (lead_id, user_id, result, note, reason, next_follow_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, req.user.id, req.body.result, str(req.body?.note).slice(0, 1000), str(req.body?.reason).slice(0, 200), nextFollow]
      );
      await conn.query(
        `UPDATE crm_leads SET status = ?, first_contacted_at = COALESCE(first_contacted_at, NOW()), last_follow_at = NOW(), last_result = ?, next_follow_at = ?, updated_at = NOW() WHERE id = ?`,
        [status, req.body.result, nextFollow, id]
      );
      const [fresh] = await conn.query('SELECT * FROM crm_leads WHERE id = ?', [id]);
      return fresh[0];
    });
    res.json({ lead: presentLead(lead, req.user, req.user.name) });
  }));

  router.post('/leads/:id/return', wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row) throw err(404, '线索不存在');
      if (!sameUser(row.owner_user_id, req.user.id)) throw err(403, '只能退回自己认领的线索');
      if (row.status !== 'claimed') throw err(409, '已经写过联系结果的线索不能按未联系退回');
      await conn.query(
        `UPDATE crm_leads SET status = 'pool', owner_user_id = NULL, claimed_at = NULL, first_contact_due_at = NULL, next_follow_at = NULL, updated_at = NOW() WHERE id = ?`,
        [id]
      );
      await logClaim(conn, id, req.user.id, 'sales_return', `${req.user.name} 认领后未联系，退回共域`);
    });
    res.json({ ok: true });
  }));

  router.post('/leads/:id/recall', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row || !ACTIVE_STATUSES.includes(row.status)) throw err(409, '这条线索当前不能收回');
      await conn.query(
        `UPDATE crm_leads SET status = 'pool', owner_user_id = NULL, claimed_at = NULL, first_contact_due_at = NULL, next_follow_at = NULL, updated_at = NOW() WHERE id = ?`,
        [id]
      );
      if (row.owner_user_id) await logClaim(conn, id, row.owner_user_id, 'admin_recall', `管理员 ${req.user.name} 收回`);
    });
    res.json({ ok: true });
  }));

  router.post('/leads/:id/reassign', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const userId = int(req.body?.user_id);
    if (!id || !userId) throw err(400, '请选择改派对象');
    const [users] = await pool.query("SELECT id, name, role, status FROM users WHERE id = ? LIMIT 1", [userId]);
    const target = users[0];
    if (!target || target.status !== 'active') throw err(400, '目标账号不存在或已停用');
    const roles = parseRoles(target.role);
    if (!roles.includes('admin') && !roles.includes('sales')) throw err(400, '只能改派给业务员或主管理员');
    const rules = await loadRules(pool);
    await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row || (!ACTIVE_STATUSES.includes(row.status) && row.status !== 'pool')) throw err(409, '这条线索当前不能改派');
      const due = row.status === 'claimed' || row.status === 'pool' ? firstContactDue(new Date(), rules) : row.first_contact_due_at;
      const nextStatus = row.first_contacted_at && row.status !== 'pool' && row.status !== 'claimed' ? row.status : 'claimed';
      await conn.query(
        `UPDATE crm_leads SET status = ?, owner_user_id = ?, claimed_at = NOW(), first_contact_due_at = ?, updated_at = NOW() WHERE id = ?`,
        [nextStatus === 'claimed' ? 'claimed' : row.status, userId, nextStatus === 'claimed' ? due : row.first_contact_due_at, id]
      );
      if (row.owner_user_id) await logClaim(conn, id, row.owner_user_id, 'reassign', `改派给 ${target.name}`);
      await logClaim(conn, id, userId, 'claim', `管理员改派`);
    });
    res.json({ ok: true });
  }));

  router.get('/assignees', adminOnly, wrap(async (_req, res) => {
    const [rows] = await pool.query("SELECT id, name, role FROM users WHERE status = 'active' ORDER BY id");
    res.json({
      users: rows
        .filter((row) => {
          const roles = parseRoles(row.role);
          return roles.includes('admin') || roles.includes('sales');
        })
        .map((row) => ({ id: row.id, name: row.name })),
    });
  }));

  router.get('/dashboard', wrap(async (req, res) => {
    const today = shanghaiParts().day;
    const range = isAdmin(req.user) ? parseCrmRange(req.query, today) : { from: today, to: today, days: 1 };
    if (range.error) throw err(400, range.error);
    const day = range.from;
    const [start] = dayRange(range.from);
    const end = dayRange(range.to)[1];
    if (!isAdmin(req.user)) {
      const [rows] = await pool.query(
        `SELECT * FROM crm_leads WHERE owner_user_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`,
        [req.user.id, ...ACTIVE_STATUSES]
      );
      const now = new Date();
      const pending = rows.filter((row) => row.status === 'claimed');
      const overdue = rows.filter((row) => isOverdue(row, now));
      const dueToday = rows.filter((row) => row.status !== 'claimed' && row.next_follow_at && shanghaiParts(new Date(row.next_follow_at)).day === today && !isOverdue(row, now));
      res.json({
        role: 'sales',
        pending: pending.map((row) => presentLead(row, req.user, req.user.name)),
        due_today: dueToday.map((row) => presentLead(row, req.user, req.user.name)),
        overdue: overdue.map((row) => presentLead(row, req.user, req.user.name)),
      });
      return;
    }
    const [[poolCount]] = await pool.query("SELECT COUNT(*) AS n FROM crm_leads WHERE status = 'pool'");
    const [[reviewCount]] = await pool.query("SELECT COUNT(*) AS n FROM crm_leads WHERE status = 'review'");
    const [[inflow]] = await pool.query('SELECT COUNT(*) AS n FROM crm_leads WHERE created_at >= ? AND created_at < ? AND source_type <> \'manual\'', [start, end]);
    const [[claims]] = await pool.query("SELECT COUNT(*) AS n FROM crm_claim_logs WHERE action = 'claim' AND created_at >= ? AND created_at < ?", [start, end]);
    const [[onTime]] = await pool.query(
      `SELECT COUNT(*) AS n FROM crm_leads WHERE first_contacted_at >= ? AND first_contacted_at < ? AND claimed_at IS NOT NULL AND first_contact_due_at IS NOT NULL AND first_contacted_at <= first_contact_due_at`,
      [start, end]
    );
    const [pending] = await pool.query(
      "SELECT * FROM crm_leads WHERE status = 'claimed' ORDER BY first_contact_due_at ASC LIMIT 50"
    );
    const [open] = await pool.query(
      `SELECT * FROM crm_leads WHERE status IN ('following','intention','appointed','paused','unreachable') AND next_follow_at IS NOT NULL AND next_follow_at <= NOW() ORDER BY next_follow_at ASC LIMIT 50`
    );
    const names = await ownerNames(pool, [...pending, ...open].map((row) => row.owner_user_id));
    const claimN = Number(claims.n);
    const overdueRows = open.filter((row) => isOverdue(row));
    const [statusRows] = await pool.query(
      "SELECT status, COUNT(*) AS n FROM crm_leads WHERE status <> 'discarded' GROUP BY status"
    );
    const statusCount = Object.fromEntries(statusRows.map((row) => [row.status, Number(row.n)]));
    const following =
      (statusCount.following || 0) + (statusCount.paused || 0) + (statusCount.unreachable || 0);
    const [[closed]] = await pool.query(
      `SELECT COUNT(*) AS n FROM crm_leads WHERE status IN ('no_need','invalid') AND last_follow_at >= ? AND last_follow_at < ?`,
      [start, end]
    );
    const trend = [];
    for (const pointDay of eachDay(range.from, range.to)) {
      const [pointStart, pointEnd] = dayRange(pointDay);
      const [[pointIn]] = await pool.query(
        "SELECT COUNT(*) AS n FROM crm_leads WHERE created_at >= ? AND created_at < ? AND source_type <> 'manual'",
        [pointStart, pointEnd]
      );
      const [[pointClaim]] = await pool.query(
        "SELECT COUNT(*) AS n FROM crm_claim_logs WHERE action = 'claim' AND created_at >= ? AND created_at < ?",
        [pointStart, pointEnd]
      );
      const [[pointFollow]] = await pool.query(
        'SELECT COUNT(*) AS n FROM crm_followups WHERE created_at >= ? AND created_at < ?',
        [pointStart, pointEnd]
      );
      trend.push({
        day: pointDay,
        inflow: Number(pointIn.n),
        claims: Number(pointClaim.n),
        followups: Number(pointFollow.n),
      });
    }
    res.json({
      role: 'admin',
      date: range.from,
      from: range.from,
      to: range.to,
      summary: {
        inflow: Number(inflow.n),
        pool: Number(poolCount.n),
        review: Number(reviewCount.n),
        claims: claimN,
        pending_first: pending.length,
        overdue: overdueRows.length,
        on_time_rate: claimN ? Math.round((Number(onTime.n) / claimN) * 100) : null,
        claim_rate: Number(poolCount.n) + claimN ? Math.round((claimN / (Number(poolCount.n) + claimN)) * 100) : null,
      },
      composition: [
        { key: 'pool', label: '待认领', value: statusCount.pool || 0 },
        { key: 'claimed', label: '待首联', value: statusCount.claimed || 0 },
        { key: 'following', label: '跟进中', value: following },
        { key: 'intention', label: '有意向', value: statusCount.intention || 0 },
        { key: 'appointed', label: '已约访', value: statusCount.appointed || 0 },
        { key: 'overdue', label: '逾期', value: overdueRows.length },
        { key: 'closed', label: range.from === range.to ? '当日结束' : '区间结束', value: Number(closed.n) },
      ],
      trend,
      pending_first: pending.map((row) => presentLead(row, req.user, names.get(row.owner_user_id))),
      overdue: overdueRows.map((row) => presentLead(row, req.user, names.get(row.owner_user_id))),
    });
  }));

  router.get('/dynamics', adminOnly, wrap(async (req, res) => {
    const range = parseCrmRange(req.query, shanghaiParts().day);
    if (range.error) throw err(400, range.error);
    const day = range.from;
    const [start] = dayRange(range.from);
    const end = dayRange(range.to)[1];
    const [users] = await pool.query("SELECT id, name, role FROM users WHERE status = 'active' ORDER BY id");
    const people = users.filter((row) => {
      const roles = parseRoles(row.role);
      return roles.includes('admin') || roles.includes('sales');
    });
    const [claims] = await pool.query(
      "SELECT user_id, COUNT(*) AS n FROM crm_claim_logs WHERE action = 'claim' AND created_at >= ? AND created_at < ? GROUP BY user_id",
      [start, end]
    );
    const [timeouts] = await pool.query(
      "SELECT user_id, COUNT(*) AS n FROM crm_claim_logs WHERE action = 'timeout_release' AND created_at >= ? AND created_at < ? GROUP BY user_id",
      [start, end]
    );
    const [manuals] = await pool.query(
      "SELECT user_id, COUNT(*) AS n FROM crm_claim_logs WHERE action = 'manual_create' AND created_at >= ? AND created_at < ? GROUP BY user_id",
      [start, end]
    );
    const [follows] = await pool.query(
      'SELECT user_id, result, COUNT(*) AS n FROM crm_followups WHERE created_at >= ? AND created_at < ? GROUP BY user_id, result',
      [start, end]
    );
    const [onTime] = await pool.query(
      `SELECT owner_user_id AS user_id, COUNT(*) AS n FROM crm_leads
       WHERE first_contacted_at >= ? AND first_contacted_at < ? AND first_contact_due_at IS NOT NULL AND first_contacted_at <= first_contact_due_at
       GROUP BY owner_user_id`,
      [start, end]
    );
    const [owned] = await pool.query(
      `SELECT owner_user_id, status, next_follow_at FROM crm_leads WHERE owner_user_id IS NOT NULL AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`,
      ACTIVE_STATUSES
    );
    const countMap = (rows) => new Map(rows.map((r) => [r.user_id, Number(r.n)]));
    const claimMap = countMap(claims);
    const timeoutMap = countMap(timeouts);
    const manualMap = countMap(manuals);
    const onTimeMap = countMap(onTime);
    const followMap = new Map();
    const intentionMap = new Map();
    const invalidMap = new Map();
    for (const row of follows) {
      followMap.set(row.user_id, (followMap.get(row.user_id) || 0) + Number(row.n));
      if (row.result === '有意向') intentionMap.set(row.user_id, Number(row.n));
      if (row.result === '无效信息') invalidMap.set(row.user_id, Number(row.n));
    }
    const overdueMap = new Map();
    for (const row of owned) {
      if (isOverdue(row)) overdueMap.set(row.owner_user_id, (overdueMap.get(row.owner_user_id) || 0) + 1);
    }
    res.json({
      date: day,
      from: range.from,
      to: range.to,
      people: people.map((user) => ({
        user_id: user.id,
        name: user.name,
        claims: claimMap.get(user.id) || 0,
        on_time: onTimeMap.get(user.id) || 0,
        timeouts: timeoutMap.get(user.id) || 0,
        followups: followMap.get(user.id) || 0,
        manuals: manualMap.get(user.id) || 0,
        intentions: intentionMap.get(user.id) || 0,
        invalids: invalidMap.get(user.id) || 0,
        overdue: overdueMap.get(user.id) || 0,
      })),
    });
  }));

  router.get('/dynamics/:userId', adminOnly, wrap(async (req, res) => {
    const userId = int(req.params.userId);
    const range = parseCrmRange(req.query, shanghaiParts().day);
    if (range.error) throw err(400, range.error);
    if (!userId) throw err(400, '参数不合法');
    const day = range.from;
    const [start] = dayRange(range.from);
    const end = dayRange(range.to)[1];
    const [logs] = await pool.query(
      `SELECT l.created_at, l.action, l.detail, l.lead_id, c.company
       FROM crm_claim_logs l JOIN crm_leads c ON c.id = l.lead_id
       WHERE l.user_id = ? AND l.created_at >= ? AND l.created_at < ? ORDER BY l.created_at ASC`,
      [userId, start, end]
    );
    const [follows] = await pool.query(
      `SELECT f.created_at, f.result, f.note, f.lead_id, c.company
       FROM crm_followups f JOIN crm_leads c ON c.id = f.lead_id
       WHERE f.user_id = ? AND f.created_at >= ? AND f.created_at < ? ORDER BY f.created_at ASC`,
      [userId, start, end]
    );
    const events = [
      ...logs.map((row) => ({
        at: row.created_at,
        kind: row.action,
        lead_id: row.lead_id,
        company: row.company,
        text: row.detail || row.action,
      })),
      ...follows.map((row) => ({
        at: row.created_at,
        kind: 'followup',
        lead_id: row.lead_id,
        company: row.company,
        text: row.note ? `${row.result}：${row.note}` : row.result,
      })),
    ].sort((a, b) => new Date(a.at) - new Date(b.at));
    res.json({ date: day, from: range.from, to: range.to, events });
  }));

  router.get('/review', adminOnly, wrap(async (_req, res) => {
    const [rows] = await pool.query("SELECT * FROM crm_leads WHERE status = 'review' ORDER BY id DESC LIMIT 200");
    res.json({ leads: rows.map((row) => presentLead(row, _req.user)) });
  }));

  router.post('/review/:id/publish', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const [result] = await pool.query("UPDATE crm_leads SET status = 'pool', updated_at = NOW() WHERE id = ? AND status = 'review'", [id]);
    if (!result.affectedRows) throw err(404, '待审线索不存在');
    res.json({ ok: true });
  }));

  router.post('/review/:id/discard', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const [result] = await pool.query("UPDATE crm_leads SET status = 'discarded', updated_at = NOW() WHERE id = ? AND status = 'review'", [id]);
    if (!result.affectedRows) throw err(404, '待审线索不存在');
    res.json({ ok: true });
  }));

  router.get('/profiles', adminOnly, wrap(async (_req, res) => {
    const [rows] = await pool.query('SELECT * FROM crm_profiles ORDER BY id DESC');
    res.json({ profiles: rows.map(presentProfile), default_prompt: DEFAULT_RETRIEVE_PROMPT });
  }));

  router.post('/profiles/optimize-prompt', adminOnly, wrap(async (req, res) => {
    const urls = splitSourceBrief(str(req.body?.urls_text)).urls;
    const prompt = await optimizeRetrievePrompt(req.body?.request_text, {
      urls,
      currentPrompt: req.body?.current_prompt,
    });
    res.json({ prompt });
  }));

  router.post('/profiles', adminOnly, wrap(async (req, res) => {
    const profile = readProfile(req.body);
    const [ins] = await pool.query(
      `INSERT INTO crm_profiles (name, keywords, region, demand_types, sources_json, run_time, confidence_threshold, enabled, retrieve_prompt, request_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [profile.name, '', '', '', profile.sources_json, profile.run_time, DEFAULT_CONFIDENCE_THRESHOLD, profile.enabled, profile.retrieve_prompt, profile.request_text]
    );
    const [rows] = await pool.query('SELECT * FROM crm_profiles WHERE id = ?', [ins.insertId]);
    res.json({ profile: presentProfile(rows[0]) });
  }));

  router.put('/profiles/:id', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const profile = readProfile(req.body);
    const [result] = await pool.query(
      `UPDATE crm_profiles SET name = ?, sources_json = ?, run_time = ?, confidence_threshold = ?, enabled = ?, retrieve_prompt = ?, request_text = ? WHERE id = ?`,
      [profile.name, profile.sources_json, profile.run_time, DEFAULT_CONFIDENCE_THRESHOLD, profile.enabled, profile.retrieve_prompt, profile.request_text, id]
    );
    if (!result.affectedRows) throw err(404, '检索方案不存在');
    const [rows] = await pool.query('SELECT * FROM crm_profiles WHERE id = ?', [id]);
    res.json({ profile: presentProfile(rows[0]) });
  }));

  router.delete('/profiles/:id', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT id FROM crm_profiles WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) throw err(404, '检索方案不存在');
      const [running] = await conn.query(
        "SELECT id FROM crm_fetch_runs WHERE profile_id = ? AND status = 'running' LIMIT 1",
        [id]
      );
      if (running.length) throw err(409, '这条任务正在检索，请等它结束后再删除');
      await conn.query('DELETE FROM crm_fetch_runs WHERE profile_id = ?', [id]);
      await conn.query('DELETE FROM crm_profiles WHERE id = ?', [id]);
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
    res.json({ ok: true });
  }));

  router.patch('/profiles/:id/enabled', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const enabled = req.body?.enabled === false || req.body?.enabled === 0 ? 0 : 1;
    const [result] = await pool.query('UPDATE crm_profiles SET enabled = ? WHERE id = ?', [enabled, id]);
    if (!result.affectedRows) throw err(404, '检索方案不存在');
    const [rows] = await pool.query('SELECT * FROM crm_profiles WHERE id = ?', [id]);
    res.json({ profile: presentProfile(rows[0]) });
  }));

  router.get('/fetch/runs', adminOnly, wrap(async (req, res) => {
    const all = String(req.query.scope || '') === 'all';
    const since = recentFetchSince();
    const limit = all ? 200 : 50;
    const [rows] = await pool.query(
      `SELECT r.*, p.name AS profile_name
       FROM crm_fetch_runs r
       LEFT JOIN crm_profiles p ON p.id = r.profile_id
       WHERE (? = 1 OR r.started_at >= ?)
       ORDER BY r.started_at DESC, r.id DESC
       LIMIT ${limit}`,
      [all ? 1 : 0, since]
    );
    let hasMore = false;
    if (!all) {
      const [older] = await pool.query('SELECT id FROM crm_fetch_runs WHERE started_at < ? LIMIT 1', [since]);
      hasMore = older.length > 0;
    }
    res.json({ runs: rows, has_more: hasMore });
  }));

  router.post('/fetch/run', adminOnly, wrap(async (req, res) => {
    const profileId = int(req.body?.profile_id);
    if (!profileId) throw err(400, '请选择检索方案');
    const run = await runProfile(pool, profileId, 'manual');
    res.json({ run });
  }));

  router.use((e, _req, res, next) => {
    if (e?.status) return res.status(e.status).json({ error: e.message });
    next(e);
  });

  return router;
}

function presentProfile(row) {
  const plan = readStoredSources(row.sources_json);
  const legacyRequest = [row.keywords, row.region, row.demand_types, plan.searchBrief || plan.brief]
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .join('；');
  return {
    id: row.id,
    name: row.name,
    request_text: String(row.request_text || '').trim() || legacyRequest,
    urls_text: plan.urls.map((item) => item.url).join('\n'),
    sources: plan.urls,
    run_time: row.run_time,
    enabled: Boolean(row.enabled),
    retrieve_prompt: resolveRetrievePrompt(row.retrieve_prompt),
  };
}

function readProfile(body = {}) {
  const name = str(body.name);
  if (!name || name.length > 80) throw err(400, '请填写方案名称');
  const requestText = str(body.request_text).slice(0, 2000);
  if (!requestText) throw err(400, '请填写想要检索的信息');
  const prompt = str(body.retrieve_prompt);
  if (!prompt) throw err(400, '请先生成或填写检索提示词');
  const urlsText = str(body.urls_text).slice(0, 2000);
  const runTime = /^\d{2}:\d{2}$/.test(str(body.run_time)) ? str(body.run_time) : '07:30';
  return {
    name,
    request_text: requestText,
    sources_json: JSON.stringify(packSourceBrief(urlsText)),
    run_time: runTime,
    enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
    retrieve_prompt: resolveRetrievePrompt(prompt),
  };
}
