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
  MANUAL_SOURCES,
  claimBlockReason,
  isOverdue,
  maskPhone, publicText,
  maskWechat,
  normalizeCompany,
  normalizePhone,
  normalizeRules,
  parseCrmRange,
  parseLeadListQuery,
  eachDay,
  recentFetchSince,
  shanghaiParts,
  statusFromResult,
  validateFollowup,
} from './rules.js';
import { DEFAULT_CONFIDENCE_THRESHOLD, packSourceBrief, readStoredSources, urlKey } from './fetch.js';
import { DEFAULT_RETRIEVE_PROMPT, promptForRetrieval, resolveRetrievePrompt } from './retrieve.js';
import { attachSources, sourcePages, recordSource } from './sources.js';
import { leadPriority } from './priority.js';
import { assignLead, duplicateDemand, loadRules, lockCompany, lockOwner, logClaim, releaseIfExpired } from './leads.js';
export { sweepExpired } from './leads.js';
import { queuePrompt, runProfile } from './scheduler.js';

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

function presentLead(lead, user, ownerName, includeSources = false) {
  const pages = lead.pages || sourcePages(lead);
  const plain = canSeeContact(user, lead);
  return {
    id: lead.id,
    company: plain ? lead.company : publicText(lead.company, lead),
    summary: plain ? lead.summary : publicText(lead.summary, lead),
    region: plain ? lead.region : publicText(lead.region, lead),
    intermediary: Boolean(lead.intermediary),
    priority: lead.priority_json?.version === 2 ? lead.priority_json : leadPriority(lead),
    ...(isAdmin(user) && lead.status === 'review' ? {
      review: lead.review_json || { reasons: ['旧记录未保存待审原因，请核实来源与单位'] },
    } : {}),
    demand_type: plain ? lead.demand_type : publicText(lead.demand_type, lead),
    contact_name: plain ? lead.contact_name : lead.contact_name ? `${String(lead.contact_name).slice(0, 1)}*` : '',
    phone: plain ? lead.phone : maskPhone(lead.phone),
    wechat: plain ? lead.wechat : maskWechat(lead.wechat),
    contact_masked: !plain,
    source_type: lead.source_type,
    source_name: plain ? lead.source_name : publicText(lead.source_name, lead),
    source_url: plain ? lead.source_url : '',
    source_count: pages.length,
    ...(includeSources && plain ? { sources: pages } : {}),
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

async function leadPage(pool, sql, params, order, query) {
  if (query.observation === '1' || query.group === 'observation') sql += ' AND intermediary = 1';
  const page = Math.min(int(query.page) || 1, 1000000);
  const limit = Math.min(int(query.limit) || 50, 200);
  const [[count]] = await pool.query(sql.replace('SELECT *', 'SELECT COUNT(*) AS n'), params);
  const [rows] = await pool.query(sql + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?', [...params, limit, (page - 1) * limit]);
  await attachSources(pool, rows);
  return { rows, pagination: { page, limit, total: Number(count.n) } };
}

function dayRange(day) {
  const start = new Date(`${day}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 86400000);
  return [start, end];
}

// 每条线索只计第一次签约，归属签约时的经办人。查重覆盖区间之前的历史。
async function signedByUser(pool, start, end) {
  const [rows] = await pool.query(
    `SELECT f.user_id, COUNT(*) AS n FROM crm_followups f
     WHERE f.result='已签订合同' AND f.created_at>=? AND f.created_at<?
       AND NOT EXISTS (
         SELECT 1 FROM crm_followups prior
         WHERE prior.lead_id=f.lead_id AND prior.result=f.result
           AND (prior.created_at < f.created_at OR (prior.created_at=f.created_at AND prior.id < f.id))
       )
     GROUP BY f.user_id`, [start, end]);
  return new Map(rows.map(row => [row.user_id, Number(row.n)]));
}

const demandKey = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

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

  router.use(auth, crmUser);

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
    const q = str(req.query.q).slice(0, 80);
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
    const { rows, pagination } = await leadPage(pool, sql, params, 'last_seen_at DESC, id DESC', req.query);
    const [profileRows] = await pool.query('SELECT name FROM crm_profiles ORDER BY id DESC');
    const categories = [];
    const seen = new Set();
    for (const row of profileRows) {
      const name = isAdmin(req.user) ? row.name : publicText(row.name, {});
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
      categories, pagination,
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
    await attachSources(pool, rows);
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
    const { rows, pagination } = await leadPage(pool, sql, params, 'COALESCE(last_follow_at, updated_at, created_at) DESC, id DESC', req.query);
    const names = await ownerNames(pool, rows.map((row) => row.owner_user_id));
    const notes = await latestNotes(pool, rows.map((row) => row.id));
    res.json({
      pagination,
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
    const [[lead]] = await pool.query('SELECT l.* FROM crm_leads original JOIN crm_leads l ON l.id=COALESCE(original.merged_into_id,original.id) WHERE original.id=?', [id]);
    if (!lead || lead.status === 'discarded') throw err(404, '线索不存在');
    const admin = isAdmin(req.user);
    const mine = sameUser(lead.owner_user_id, req.user.id);
    if (!admin && !mine && lead.status !== 'pool') throw err(403, '这条线索不在你的范围内');
    if (!admin && lead.status === 'review') throw err(403, '待审线索仅管理员可见');
    await attachSources(pool, [lead]);
    const names = await ownerNames(pool, [lead.owner_user_id]);
    const [followups] = admin || mine
      ? await pool.query(
          `SELECT f.*, u.name AS user_name FROM crm_followups f LEFT JOIN users u ON u.id = f.user_id WHERE f.lead_id = ? ORDER BY f.id ASC`,
          [lead.id]
        )
      : [[]];
    const [logs] = admin || mine
      ? await pool.query(
          `SELECT l.*, u.name AS user_name FROM crm_claim_logs l LEFT JOIN users u ON u.id = l.user_id WHERE l.lead_id = ? ORDER BY l.id ASC`,
          [lead.id]
        )
      : await pool.query(
          `SELECT l.*, u.name AS user_name FROM crm_claim_logs l LEFT JOIN users u ON u.id = l.user_id
           WHERE l.lead_id = ? AND l.action IN ('sales_return','timeout_release','overdue_release','admin_recall')
           ORDER BY l.id ASC`,
          [lead.id]
        );
    res.json({ lead: presentLead(lead, req.user, names.get(lead.owner_user_id), true), followups, logs });
  }));

  router.post('/leads', adminOnly, wrap(async (req, res) => {
    const company = str(req.body?.company);
    const summary = str(req.body?.summary);
    if (!company || company.length > 200) throw err(400, '请填写单位名称');
    if (!summary || summary.length > 1000) throw err(400, '请填写需求摘要');
    const phone = str(req.body?.phone).slice(0, 40);
    const sourceUrl = urlKey(req.body?.source_url);
    const companyKey = normalizeCompany(company);
    if (str(req.body?.source_url) && !sourceUrl) throw err(400, '请填写有效的公开来源网址');
    if (sourceUrl.length > 500) throw err(400, '来源网址过长');
    const ins = await withTransaction(pool, async (conn) => {
      const hits = await lockCompany(conn, companyKey);
      const existing = duplicateDemand(hits, {
        company, company_key: companyKey, region: str(req.body.region), phone_key: normalizePhone(phone),
        source_url_key: sourceUrl, summary, demand_type: str(req.body.demand_type).slice(0, 80),
      });
      if (existing) {
        if (!sourceUrl || sourceUrl === existing.source_url_key || existing.aliases?.has(sourceUrl)) {
          throw err(409, '已有相同单位的重复线索，未重复入库');
        }
        await recordSource(conn, existing.id, sourceUrl, req.body.source_name);
        await conn.query('UPDATE crm_leads SET seen_count=seen_count+1,last_seen_at=NOW() WHERE id=?',[existing.id]);
        return { insertId: existing.id, sourceAdded: true };
      }
      const [ins] = await conn.query(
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
      if (sourceUrl) await recordSource(conn, ins.insertId, sourceUrl, req.body.source_name);
      return ins;
    }, { readCommitted: true });
    const [rows] = await pool.query('SELECT * FROM crm_leads WHERE id = ?', [ins.insertId]);
    await attachSources(pool, rows);
    res.json({ lead: presentLead(rows[0], req.user, null, true), source_added: Boolean(ins.sourceAdded) });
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
    const status = statusFromResult(str(req.body.result));
    const demandType = str(req.body?.demand_type).slice(0, 80);
    const nextFollow = req.body.next_follow_at ? new Date(req.body.next_follow_at) : null;
    const closed = CLOSED_STATUSES.includes(status);
    const leadId = await withTransaction(pool, async (conn) => {
      await lockOwner(conn, req.user.id);
      const hits = await lockCompany(conn, companyKey);
      const poolHit = hits.find((row) => row.status === 'pool');
      if (poolHit) throw err(409, '共域里已有这家单位，请直接去认领');
      const other = hits.find((row) => row.owner_user_id && !sameUser(row.owner_user_id, req.user.id) && ACTIVE_STATUSES.includes(row.status));
      if (other) throw err(409, '已有同事在跟');
      const mine = hits.find((row) => sameUser(row.owner_user_id, req.user.id) && ACTIVE_STATUSES.includes(row.status));
      if (mine) throw err(409, '你已经在跟这家单位');
      if (hits.some((row) => row.status === 'review')) throw err(409, '这家单位的线索还在待审');
      // 在单位锁内判断，防止双击、网络重试或多人同时补录同一签约。
      if (status === 'signed' && hits.some(row =>
        row.status === 'signed' && demandKey(row.summary) === demandKey(summary) &&
        (!row.demand_type || !demandType || demandKey(row.demand_type) === demandKey(demandType)))) {
        throw err(409, '这家单位的同一需求已记录签约。若为新项目，请在需求摘要中注明项目或批次。');
      }
      const [ins] = await conn.query(
        `INSERT INTO crm_leads
          (company, company_key, summary, region, demand_type, contact_name, phone, phone_key, wechat, source_type, source_name, excerpt, status, owner_user_id, claimed_at, first_contacted_at, next_follow_at, last_follow_at, last_result, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, NOW(), NOW(), ?, NOW(), ?, ?)`,
        [
          company,
          companyKey,
          summary,
          str(req.body?.region).slice(0, 120),
          demandType,
          str(req.body?.contact_name).slice(0, 80),
          phone,
          normalizePhone(phone),
          str(req.body?.wechat).slice(0, 80),
          sourceName === '其他' ? `其他：${sourceNote}`.slice(0, 120) : sourceName,
          str(req.body?.excerpt).slice(0, 1000),
          status,
          req.user.id,
          closed ? null : nextFollow,
          str(req.body.result),
          req.user.id,
        ]
      );
      await conn.query(
        'INSERT INTO crm_followups (lead_id, user_id, result, note, reason, next_follow_at) VALUES (?, ?, ?, ?, ?, ?)',
        [ins.insertId, req.user.id, str(req.body.result), str(req.body?.note).slice(0, 1000), str(req.body?.reason).slice(0, 200), closed ? null : nextFollow]
      );
      await logClaim(conn, ins.insertId, req.user.id, 'manual_create', sourceName);
      return ins.insertId;
    }, { readCommitted: true });
    const [rows] = await pool.query('SELECT * FROM crm_leads WHERE id = ?', [leadId]);
    res.json({ lead: presentLead(rows[0], req.user, req.user.name) });
  }));

  router.post('/leads/:id/claim', wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    const rules = await loadRules(pool);
    const lead = await withTransaction(pool, async (conn) => {
      const owner = await lockOwner(conn, req.user.id);
      const [start, end] = dayRange(shanghaiParts().day);
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row || row.status !== 'pool') throw err(409, '这条线索当前不能认领');
      const [claimRows] = await conn.query(
        "SELECT COUNT(*) AS n FROM crm_claim_logs WHERE user_id = ? AND action = 'claim' AND created_at >= ? AND created_at < ?",
        [req.user.id, start, end]
      );
      const [owned] = await conn.query(
        `SELECT id, owner_user_id, status, first_contact_due_at, next_follow_at FROM crm_leads
         WHERE owner_user_id = ? AND status IN (?) AND (status = 'claimed' OR next_follow_at <= NOW()) FOR UPDATE`,
        [req.user.id, ACTIVE_STATUSES]
      );
      let overdueCount = 0;
      let pendingFirst = 0;
      for (const item of owned) {
        if (await releaseIfExpired(conn, item, rules)) continue;
        if (item.status === 'claimed') pendingFirst++;
        else if (isOverdue(item)) overdueCount++;
      }
      const [cool] = await conn.query(
        `SELECT id FROM crm_claim_logs WHERE lead_id = ? AND user_id = ? AND action IN ('timeout_release','overdue_release','admin_recall','sales_return') AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT 1`,
        [id, req.user.id, rules.cooldown_days]
      );
      const reason = claimBlockReason({
        rules,
        claimsToday: Number(claimRows[0].n),
        pendingFirst,
        overdueCount,
        cooling: rules.cooldown_days > 0 && cool.length > 0,
      });
      if (reason) throw err(409, reason);
      await assignLead(conn, row, owner, rules, '认领');
      const [fresh] = await conn.query('SELECT * FROM crm_leads WHERE id = ?', [id]);
      return fresh[0];
    }, { readCommitted: true });
    res.json({ lead: presentLead(lead, req.user, req.user.name) });
  }));

  router.post('/leads/:id/followups', wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    const followErr = validateFollowup(req.body || {});
    if (followErr) throw err(400, followErr);
    const status = statusFromResult(str(req.body.result));
    const closed = CLOSED_STATUSES.includes(status);
    const nextFollow = closed ? null : new Date(req.body.next_follow_at);
    const rules = await loadRules(pool);
    const lead = await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row) throw err(404, '线索不存在');
      if (!sameUser(row.owner_user_id, req.user.id) && !isAdmin(req.user)) throw err(403, '只能更新自己认领的线索');
      if (!ACTIVE_STATUSES.includes(row.status)) throw err(409, '这条线索已经结束，不能再写跟进');
      if (isAdmin(req.user) && !sameUser(row.owner_user_id, req.user.id)) throw err(403, '管理员请先改派给自己，再写跟进');
      if (await releaseIfExpired(conn, row, rules)) return null;
      if (row.status === 'claimed') {
        await conn.query(`UPDATE crm_claim_logs SET contacted_at=NOW()
          WHERE lead_id=? AND user_id=? AND action='claim' ORDER BY id DESC LIMIT 1`, [id, req.user.id]);
      }
      await conn.query(
        'INSERT INTO crm_followups (lead_id, user_id, result, note, reason, next_follow_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, req.user.id, str(req.body.result), str(req.body?.note).slice(0, 1000), str(req.body?.reason).slice(0, 200), nextFollow]
      );
      await conn.query(
        `UPDATE crm_leads SET status = ?, first_contacted_at = IF(? = 'claimed', NOW(), COALESCE(first_contacted_at, NOW())), last_follow_at = NOW(), last_result = ?, next_follow_at = ?, updated_at = NOW() WHERE id = ?`,
        [status, row.status, str(req.body.result), nextFollow, id]
      );
      const [fresh] = await conn.query('SELECT * FROM crm_leads WHERE id = ?', [id]);
      return fresh[0];
    });
    if (!lead) throw err(409, '线索已超时退回，请刷新');
    res.json({ lead: presentLead(lead, req.user, req.user.name) });
  }));

  router.post('/leads/:id/return', wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    const rules = await loadRules(pool);
    const released = await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row) throw err(404, '线索不存在');
      if (!sameUser(row.owner_user_id, req.user.id)) throw err(403, '只能退回自己认领的线索');
      if (row.status !== 'claimed') throw err(409, '已经写过联系结果的线索不能按未联系退回');
      if (await releaseIfExpired(conn, row, rules)) return true;
      await conn.query(
        `UPDATE crm_leads SET status = 'pool', owner_user_id = NULL, claimed_at = NULL, first_contact_due_at = NULL, first_contacted_at = NULL, next_follow_at = NULL, updated_at = NOW() WHERE id = ?`,
        [id]
      );
      await logClaim(conn, id, req.user.id, 'sales_return', `${req.user.name} 认领后未联系，退回共域`);
    });
    if (released) throw err(409, '线索已超时退回，请刷新');
    res.json({ ok: true });
  }));

  router.post('/leads/:id/recall', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(400, '参数不合法');
    const rules = await loadRules(pool);
    const released = await withTransaction(pool, async (conn) => {
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row || !ACTIVE_STATUSES.includes(row.status)) throw err(409, '这条线索当前不能收回');
      if (await releaseIfExpired(conn, row, rules)) return true;
      await conn.query(
        `UPDATE crm_leads SET status = 'pool', owner_user_id = NULL, claimed_at = NULL, first_contact_due_at = NULL, first_contacted_at = NULL, next_follow_at = NULL, updated_at = NOW() WHERE id = ?`,
        [id]
      );
      if (row.owner_user_id) await logClaim(conn, id, row.owner_user_id, 'admin_recall', `管理员 ${req.user.name} 收回`);
    });
    if (released) throw err(409, '线索已超时退回，请刷新');
    res.json({ ok: true });
  }));

  router.post('/leads/:id/reassign', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const userId = int(req.body?.user_id);
    if (!id || !userId) throw err(400, '请选择改派对象');
    const rules = await loadRules(pool);
    const released = await withTransaction(pool, async (conn) => {
      const target = await lockOwner(conn, userId);
      const [locked] = await conn.query('SELECT * FROM crm_leads WHERE id = ? FOR UPDATE', [id]);
      const row = locked[0];
      if (!row || (!ACTIVE_STATUSES.includes(row.status) && row.status !== 'pool')) throw err(409, '这条线索当前不能改派');
      if (await releaseIfExpired(conn, row, rules)) return true;
      await assignLead(conn, row, target, rules, '管理员改派');
    });
    if (released) throw err(409, '线索已超时退回，请刷新');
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
    const [start] = dayRange(range.from);
    const end = dayRange(range.to)[1];
    if (!isAdmin(req.user)) {
      const [rows] = await pool.query(
        `SELECT * FROM crm_leads WHERE owner_user_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`,
        [req.user.id, ...ACTIVE_STATUSES]
      );
      const now = new Date();
      await attachSources(pool, rows);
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
    const [[claims]] = await pool.query(
      `SELECT COUNT(*) AS n, COUNT(IF(contacted_at <= first_due_at, 1, NULL)) AS on_time
       FROM crm_claim_logs WHERE action = 'claim' AND created_at >= ? AND created_at < ?`, [start, end]
    );
    const overdueWhere = "status IN (?) AND next_follow_at <= NOW()";
    const followStatuses = ACTIVE_STATUSES.filter(status => status !== 'claimed');
    const [[overdue]] = await pool.query(`SELECT COUNT(*) AS n FROM crm_leads WHERE ${overdueWhere}`, [followStatuses]);
    const [pending] = await pool.query(
      "SELECT * FROM crm_leads WHERE status = 'claimed' ORDER BY first_contact_due_at ASC LIMIT 50"
    );
    const [open] = await pool.query(
      `SELECT * FROM crm_leads WHERE ${overdueWhere} ORDER BY next_follow_at, id LIMIT 50`, [followStatuses]
    );
    await attachSources(pool, [...pending, ...open]);
    const names = await ownerNames(pool, [...pending, ...open].map((row) => row.owner_user_id));
    const claimN = Number(claims.n);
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
    // 数据库存 UTC，按上海自然日聚合。保持范围过滤可用索引，缺失日期在内存补零。
    const days = new Map(eachDay(range.from, range.to).map(day => [day, { day, inflow: 0, claims: 0, followups: 0 }]));
    for (const [key, table, filter] of [
      ['inflow', 'crm_leads', "source_type <> 'manual'"],
      ['claims', 'crm_claim_logs', "action = 'claim'"],
      ['followups', 'crm_followups', '1'],
    ]) {
      const [counts] = await pool.query(
        `SELECT DATE_FORMAT(DATE_ADD(created_at, INTERVAL 8 HOUR), '%Y-%m-%d') AS day_key, COUNT(*) AS n
         FROM ${table} WHERE created_at >= ? AND created_at < ? AND ${filter} GROUP BY day_key`, [start, end]);
      for (const row of counts) days.get(row.day_key)[key] = Number(row.n);
    }
    const trend = [...days.values()];
    const signed = await signedByUser(pool, start, end);
    const poolN = statusCount.pool || 0;
    res.json({
      role: 'admin',
      date: range.from,
      from: range.from,
      to: range.to,
      summary: {
        inflow: trend.reduce((total, point) => total + point.inflow, 0),
        pool: poolN,
        review: statusCount.review || 0,
        claims: claimN,
        pending_first: statusCount.claimed || 0,
        signed: [...signed.values()].reduce((sum, n) => sum + n, 0),
        overdue: Number(overdue.n),
        on_time_rate: claimN ? Math.round((Number(claims.on_time) / claimN) * 100) : null,
        claim_rate: poolN + claimN ? Math.round((claimN / (poolN + claimN)) * 100) : null,
      },
      composition: [
        { key: 'pool', label: '待认领', value: statusCount.pool || 0 },
        { key: 'claimed', label: '待首联', value: statusCount.claimed || 0 },
        { key: 'following', label: '跟进中', value: following },
        { key: 'intention', label: '有意向', value: statusCount.intention || 0 },
        { key: 'appointed', label: '已约访', value: statusCount.appointed || 0 },
        { key: 'signed', label: '累计已签约线索', value: statusCount.signed || 0 },
        { key: 'overdue', label: '逾期', value: Number(overdue.n) },
        { key: 'closed', label: range.from === range.to ? '当日结束' : '区间结束', value: Number(closed.n) },
      ],
      trend,
      pending_first: pending.map((row) => presentLead(row, req.user, names.get(row.owner_user_id))),
      overdue: open.map((row) => presentLead(row, req.user, names.get(row.owner_user_id))),
    });
  }));

  router.get('/dynamics', adminOnly, wrap(async (req, res) => {
    const range = parseCrmRange(req.query, shanghaiParts().day);
    if (range.error) throw err(400, range.error);
    const [start] = dayRange(range.from);
    const end = dayRange(range.to)[1];
    const [users] = await pool.query('SELECT id, name, role, status FROM users ORDER BY id');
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
      `SELECT user_id, COUNT(*) AS n FROM crm_claim_logs
       WHERE action='claim' AND created_at >= ? AND created_at < ? AND contacted_at <= first_due_at
       GROUP BY user_id`, [start, end]
    );
    const [overdue] = await pool.query(
      `SELECT owner_user_id AS user_id, COUNT(*) AS n FROM crm_leads WHERE owner_user_id IS NOT NULL
       AND status IN (?) AND next_follow_at <= NOW() GROUP BY owner_user_id`,
      [ACTIVE_STATUSES.filter(status => status !== 'claimed')]
    );
    const countMap = (rows) => new Map(rows.map((r) => [r.user_id, Number(r.n)]));
    const claimMap = countMap(claims);
    const timeoutMap = countMap(timeouts);
    const manualMap = countMap(manuals);
    const onTimeMap = countMap(onTime);
    const followMap = new Map();
    const intentionMap = new Map();
    const signedMap = await signedByUser(pool, start, end);
    const invalidMap = new Map();
    for (const row of follows) {
      followMap.set(row.user_id, (followMap.get(row.user_id) || 0) + Number(row.n));
      if (row.result === '有意向') intentionMap.set(row.user_id, Number(row.n));
      if (row.result === '无效信息') invalidMap.set(row.user_id, Number(row.n));
    }
    const overdueMap = countMap(overdue);
    // 账号停用或角色变更不应抹去历史业绩。当前在岗人员仍展示零值行。
    const historicalIds = new Set([claims, timeouts, manuals, follows].flatMap(rows => rows.map(r => r.user_id)));
    const people = users.filter(user => {
      if (historicalIds.delete(user.id)) return true;
      const roles = parseRoles(user.role);
      return user.status === 'active' && (roles.includes('admin') || roles.includes('sales'));
    });
    for (const id of historicalIds) people.push({ id, name: `历史账号 #${id}` });
    res.json({
      date: range.from,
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
        signed: signedMap.get(user.id) || 0,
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
    const { rows, pagination } = await leadPage(pool, "SELECT * FROM crm_leads WHERE status = 'review'", [], 'intermediary ASC, id DESC', _req.query);
    res.json({ leads: rows.map((row) => presentLead(row, _req.user, null, true)), pagination });
  }));

  router.post('/review/:id/publish', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const [result] = await pool.query(
      "UPDATE crm_leads SET status = 'pool', updated_at = NOW() WHERE id = ? AND status = 'review' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(review_json,'$.blocked')), 'false') <> 'true'", [id]);
    if (!result.affectedRows) {
      const [[held]] = await pool.query("SELECT id FROM crm_leads WHERE id=? AND status='review'", [id]);
      if (held) throw err(409, '该商机命中硬性排除条件，无法发布到共域');
    }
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
    const request = str(req.body?.request_text);
    if (!request || request.length > 2000) throw err(400, '请填写 2000 字以内的检索需求');
    const run = await queuePrompt(pool, req.user.id, {
      request_text: request, currentPrompt: str(req.body?.current_prompt).slice(0, 8000),
    });
    res.status(202).json({ run });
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

  async function lockIdleProfile(db, id) {
    const [[profile]] = await db.query('SELECT id FROM crm_profiles WHERE id=? FOR UPDATE', [id]);
    if (!profile) throw err(404, '检索方案不存在');
    const [[run]] = await db.query(
      "SELECT id FROM crm_fetch_runs WHERE profile_id=? AND status IN ('queued','running') LIMIT 1", [id]);
    if (run) throw err(409, '此方案已排队或正在检索，完成后可编辑或删除');
  }

  router.put('/profiles/:id', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const profile = readProfile(req.body);
    await withTransaction(pool, async db => {
      await lockIdleProfile(db, id);
      await db.query(
        `UPDATE crm_profiles SET name = ?, run_time = ?, confidence_threshold = ?, enabled = ?, retrieve_prompt = ?, request_text = ? WHERE id = ?`,
        [profile.name, profile.run_time, DEFAULT_CONFIDENCE_THRESHOLD, profile.enabled, profile.retrieve_prompt, profile.request_text, id]
      );
    });
    const [rows] = await pool.query('SELECT * FROM crm_profiles WHERE id = ?', [id]);
    res.json({ profile: presentProfile(rows[0]) });
  }));

  router.delete('/profiles/:id', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    await withTransaction(pool, async db => {
      await lockIdleProfile(db, id);
      await db.query(
        'UPDATE crm_fetch_runs SET hidden_at=NOW(), briefing=NULL, error=NULL, candidate_details=NULL, review_cache=NULL WHERE profile_id=? AND hidden_at IS NULL',
        [id]);
      await db.query('DELETE FROM crm_profiles WHERE id = ?', [id]);
    });
    res.json({ ok: true });
  }));

  router.patch('/profiles/:id/enabled', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    const enabled = req.body?.enabled === false || req.body?.enabled === 0 ? 0 : 1;
    await withTransaction(pool, async db => {
      const [result] = await db.query('UPDATE crm_profiles SET enabled = ? WHERE id = ?', [enabled, id]);
      if (!result.affectedRows) throw err(404, '检索方案不存在');
      if (!enabled) {
        await db.query(
          `UPDATE crm_fetch_runs SET status='failed', error='已关闭定时检索，取消排队', finished_at=NOW()
           WHERE profile_id=? AND trigger_type='schedule' AND status='queued'`, [id]);
      }
    });
    const [rows] = await pool.query('SELECT * FROM crm_profiles WHERE id = ?', [id]);
    res.json({ profile: presentProfile(rows[0]) });
  }));

  router.get('/fetch/runs', adminOnly, wrap(async (req, res) => {
    const all = String(req.query.scope || '') === 'all';
    const since = recentFetchSince();
    const limit = all ? 200 : 50;
    const [rows] = await pool.query(
      `SELECT r.id, r.profile_id, r.trigger_type, r.status, r.attempted, r.fetched, r.inserted, r.review_count,
              r.skipped, r.error, r.started_at, r.finished_at, TIMESTAMPDIFF(SECOND, r.started_at, r.finished_at) AS duration_seconds, r.tokens, r.cost, r.briefing, p.name AS profile_name
       FROM crm_fetch_runs r
       LEFT JOIN crm_profiles p ON p.id = r.profile_id
       WHERE r.profile_id > 0 AND r.hidden_at IS NULL AND (? = 1 OR r.started_at >= ?)
       ORDER BY r.started_at DESC, r.id DESC
       LIMIT ${limit}`,
      [all ? 1 : 0, since]
    );
    let hasMore = false;
    if (!all) {
      const [older] = await pool.query(
        'SELECT id FROM crm_fetch_runs WHERE profile_id > 0 AND hidden_at IS NULL AND started_at < ? LIMIT 1', [since]);
      hasMore = older.length > 0;
    }
    res.json({ runs: rows, has_more: hasMore });
  }));

  router.get('/fetch/runs/:id', adminOnly, wrap(async (req, res) => {
    const [[run]] = await pool.query(
      `SELECT id, status, briefing, error, attempted, fetched, tokens, cost, TIMESTAMPDIFF(SECOND, started_at, finished_at) AS duration_seconds, candidate_details FROM crm_fetch_runs
       WHERE id=? AND hidden_at IS NULL AND (profile_id>0 OR requested_by=?)`, [int(req.params.id), req.user.id]);
    if (!run) throw err(404, '任务不存在');
    res.json({ run });
  }));

  router.delete('/fetch/runs/:id', adminOnly, wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!id) throw err(404, '任务不存在');
    const [result] = await pool.query(
      `UPDATE crm_fetch_runs SET hidden_at=NOW(), briefing=NULL, error=NULL, candidate_details=NULL, review_cache=NULL
       WHERE id=? AND profile_id > 0 AND hidden_at IS NULL AND status IN ('done','failed')`,
      [id]
    );
    if (result.affectedRows) return res.json({ ok: true });
    const [[row]] = await pool.query('SELECT status FROM crm_fetch_runs WHERE id=? AND profile_id > 0 AND hidden_at IS NULL', [id]);
    if (!row) throw err(404, '任务不存在');
    throw err(409, '排队或正在检索的记录不能删除');
  }));

  router.post('/fetch/run', adminOnly, wrap(async (req, res) => {
    const profileId = int(req.body?.profile_id);
    if (!profileId) throw err(400, '请选择检索方案');
    const run = await runProfile(pool, profileId, 'manual', req.user.id);
    res.status(202).json({ run });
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
    run_time: row.run_time,
    enabled: Boolean(row.enabled),
    retrieve_prompt: promptForRetrieval(row.retrieve_prompt),
  };
}

function readProfile(body = {}) {
  const name = str(body.name);
  if (!name || name.length > 80) throw err(400, '请填写方案名称');
  const requestText = str(body.request_text).slice(0, 2000);
  if (!requestText) throw err(400, '请填写想要检索的信息');
  const prompt = str(body.retrieve_prompt);
  if (!prompt) throw err(400, '请先生成或填写检索提示词');
  if (str(body.urls_text)) throw err(400, '检索改为自动发现来源，请移除必访网址后保存');
  if (str(body.request_text).length > 2000 || prompt.length > 8000) throw err(400, '检索需求或提示词超长');
  const runTime = str(body.run_time) || '07:30';
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(runTime)) throw err(400, '请设置正确的检索时间');
  return {
    name,
    request_text: requestText,
    sources_json: JSON.stringify(packSourceBrief('')),
    run_time: runTime,
    enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
    retrieve_prompt: resolveRetrievePrompt(prompt),
  };
}
