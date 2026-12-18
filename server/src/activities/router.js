import { configured, cloudKey, queueRemove, sendObject, sendExport, readUrl } from '../storage.js';
/**
 * 活动管理 API（/api/activity）
 *
 * 与合同模块并列挂载：共用进程、连接池、统一账号与会话，
 * 主管理员可管理全部活动。活动管理员只能管理自己创建的，别人的只出现在列表。
 * 合同管理员不能进入本模块。
 */
import express from 'express';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { artifactImageIds, imageUrlPattern, offlineHtml } from './artifactImages.js';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import * as a from '../auth.js';
import * as u from './util.js';
import { activityEditable, assertActivityUser, createAccess, withTransaction } from './access.js';
import { hasRole } from '../contracts/util.js';
import { aiCapabilities, aiConfig } from './ai.js';
import { assetDir } from './worker.js';
import { localMediaMime, imageVariant, isPdf, rasterMime } from './media.js';
import { renderGovDocxBuffer, govDocxFilename } from './govDocx.js';
import { renderGovPdfBuffer } from './pdf.js';

const safeExpenseMime = m => /^(application\/pdf|image\/(jpeg|png|webp|gif|heif|heic))$/.test(m);
const err = (status, message) => Object.assign(new Error(message), { status });
const str = (v) => (v == null ? '' : String(v).trim());
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

function activityListItem(row) {
  return {
    id: row.id,
    title: row.title,
    activity_date: row.activity_date,
    end_date: row.end_date,
    tags: u.tagsFromText(row.tags),
    location: row.location,
    organizer: row.organizer,
    status: row.status,
    is_backfill: Boolean(row.is_backfill),
    owner_user_id: row.owner_user_id,
    owner_name: row.owner_name || null,
    role: row._role || null,
    can_edit: row.can_edit != null ? Boolean(row.can_edit) : row._role === 'admin' || row._role === 'owner',
    asset_count: Number(row.asset_count || 0),
    artifact_count: Number(row.artifact_count || 0),
    pending_jobs: Number(row.pending_jobs || 0),
    need_signup: Boolean(row.need_signup),
    signup_count: Number(row.signup_count || 0),
    signup_head: Number(row.signup_head || 0),
    signup_capacity: row.signup_capacity == null ? null : Number(row.signup_capacity),
    signup_state: row.signup_state || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeActivity(row) {
  return {
    ...activityListItem(row),
    cover_asset_id: row.cover_asset_id,
    ai_brief: row.ai_brief,
    public_intro: row.public_intro || null,
    public_token: row.public_token || null,
    pub_enabled: Boolean(row.pub_enabled),
    budget_total: row.budget_total == null ? null : Number(row.budget_total),
    budget_items: u.parseBudgetItems(row.budget_items),
    budget_from_plan: row.budget_from_plan == null ? null : Boolean(Number(row.budget_from_plan)),
  };
}

function serializeExpense(row, files = []) {
  return {
    id: row.id,
    activity_id: row.activity_id,
    day_id: row.day_id,
    category: row.category,
    item: row.item,
    amount: Number(row.amount),
    // DATE 列经 mysql2 是 Date 对象，直接 JSON 化会变 ISO 串，统一成 YYYY-MM-DD
    paid_at: u.dateOnly(row.paid_at) || null,
    payer: row.payer,
    created_by: row.created_by,
    created_at: row.created_at,
    files: files.map((f) => ({
      id: f.id,
      expense_id: f.expense_id,
      original_name: f.original_name,
      mime: f.mime,
      size: Number(f.size || 0),
      is_image: String(f.mime || '').startsWith('image/'),
      created_at: f.created_at,
    })),
  };
}

function serializeAsset(row) {
  return {
    id: row.id,
    activity_id: row.activity_id,
    day_id: row.day_id,
    kind: row.kind,
    original_name: row.original_name,
    mime: row.mime,
    size: Number(row.size || 0),
    duration: row.duration == null ? null : Number(row.duration),
    width: row.width,
    height: row.height,
    captured_at: row.captured_at,
    status: row.status,
    status_note: row.status_note,
    ai_text: row.ai_text,
    ai_json: u.safeJson(row.ai_json, null),
    note: row.note,
    pub_visible: Boolean(row.pub_visible),
    has_thumb: Boolean(row.thumb_name),
    has_playback: Boolean(row.playback_name),
    created_at: row.created_at,
  };
}

/** 关键帧/转写等重活留给队列，这里只声明任务 */
async function enqueue(pool, kind, { activityId, assetId = null, payload = null }) {
  await pool.query('INSERT INTO activity_jobs (activity_id, asset_id, kind, payload) VALUES (?, ?, ?, ?)', [
    activityId,
    assetId,
    kind,
    payload ? JSON.stringify(payload) : null,
  ]);
}

function serveFile(req, res, filePath, mime, filename, disposition = 'attachment') {
  if (req.get('X-Media-Location') === '1') return res.json({url:req.originalUrl});
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: '文件已丢失' });
  const stat = fs.statSync(filePath);
  const encoded = encodeURIComponent(filename || path.basename(filePath));
  res.setHeader('Content-Type', mime || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encoded}`);
  res.setHeader('Accept-Ranges', 'bytes');

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Number(m[2]) : stat.size - 1;
      if (start >= 0 && end < stat.size && start <= end) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.setHeader('Content-Length', end - start + 1);
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
    }
  }
  res.setHeader('Content-Length', stat.size);
  fs.createReadStream(filePath).pipe(res);
}

export function createActivityRouter(pool, opts = {}) {
  const router = express.Router();
  const FILES_DIR = opts.filesDir || process.env.FILES_DIR || '/data/files';
  router.use((_req, res, next) => {
    res.set('X-Robots-Tag', 'noindex');
    next();
  });

  const auth = a.authRequired(pool);
  const access = createAccess(pool);

  async function addLog(activityId, userId, action, detail) {
    await access.addLog(activityId, userId, action, detail);
  }

  const { loadActivity, loadMw } = access;

  // ---------- 基础信息 ----------
  router.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  const activityUser = (req, _res, next) => {
    try {
      assertActivityUser(req.user);
      next();
    } catch (e) {
      next(e);
    }
  };

  router.get('/config', auth, activityUser, async (_req, res) => {
    res.json({
      ai: aiCapabilities(),
      media_processing: configured() && Boolean(process.env.IMS_VIDEO_TEMPLATE && process.env.IMS_AUDIO_TEMPLATE),
      limits: u.SIZE_LIMITS,
      chunk_size: u.CHUNK_SIZE,
      kinds: u.KINDS,
    });
  });

  // ---------- 活动 ----------
  router.get('/activities', auth, activityUser, async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(50, Math.max(1, Number(req.query.page_size) || 20));
      const q = str(req.query.q).slice(0, 100);
      const status = ['ongoing', 'ended', 'archived'].includes(str(req.query.status)) ? str(req.query.status) : '';

      const where = ['a.deleted_at IS NULL'];
      const params = [];
      if (status) {
        where.push('a.status = ?');
        params.push(status);
      }
      if (q) {
        where.push('(a.title LIKE ? OR a.tags LIKE ? OR a.location LIKE ?)');
        const like = `%${q}%`;
        params.push(like, like, like);
      }

      const [countRows] = await pool.query(`SELECT COUNT(*) AS n FROM activities a WHERE ${where.join(' AND ')}`, params);
      const [rows] = await pool.query(
        `SELECT a.id, a.title, a.activity_date, a.end_date, a.tags, a.location, a.organizer, a.status,
                a.is_backfill, a.owner_user_id, a.need_signup, a.created_at, a.updated_at, u.name AS owner_name,
           (SELECT COUNT(*) FROM activity_assets x WHERE x.activity_id = a.id) AS asset_count,
           (SELECT COUNT(*) FROM activity_artifacts y WHERE y.activity_id = a.id) AS artifact_count,
           (SELECT COUNT(*) FROM activity_jobs j WHERE j.activity_id = a.id AND j.status IN ('queued','running')) AS pending_jobs,
           (SELECT COUNT(*) FROM activity_signup_entries e WHERE e.activity_id = a.id AND e.deleted_at IS NULL) AS signup_count,
           (SELECT COALESCE(SUM(e.headcount),0) FROM activity_signup_entries e
              WHERE e.activity_id = a.id AND e.deleted_at IS NULL AND e.status IN ('pending','approved','checked_in')) AS signup_head,
           (SELECT f.capacity FROM activity_signup_forms f WHERE f.activity_id = a.id) AS signup_capacity,
           (SELECT f.status FROM activity_signup_forms f WHERE f.activity_id = a.id) AS signup_state
         FROM activities a LEFT JOIN users u ON u.id = a.owner_user_id
         WHERE ${where.join(' AND ')}
         ORDER BY a.activity_date DESC, a.id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, (page - 1) * pageSize]
      );
      res.json({
        total: Number(countRows[0].n),
        page,
        page_size: pageSize,
        activities: rows.map((row) =>
          activityListItem({
            ...row,
            _role: hasRole(req.user, 'admin') ? 'admin' : row.owner_user_id === req.user.id ? 'owner' : 'viewer',
            can_edit: activityEditable(req.user, row),
          })
        ),
      });
    } catch (e) {
      next(e);
    }
  });

  router.post('/activities', auth, activityUser, async (req, res, next) => {
    try {
      const { errors, values } = u.validateActivityInput(req.body);
      if (errors.length) throw err(400, errors.join('；'));

      const activityId = await withTransaction(pool, async (conn) => {
        const [ins] = await conn.query(
          `INSERT INTO activities (title, activity_date, end_date, tags, ai_brief, location, organizer, is_backfill, owner_user_id, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            values.title,
            values.activity_date,
            values.end_date,
            values.tags,
            values.ai_brief,
            values.location,
            values.organizer,
            values.is_backfill,
            req.user.id,
            req.user.id,
          ]
        );
        const activityId = ins.insertId;

        // 自动按日期跨度建日期分段（最多 60 天，防止误填）
        const span = values.end_date ? Math.min(60, u.daysBetween(values.activity_date, values.end_date) + 1) : 1;
        for (let i = 0; i < span; i++) {
          const date = u.addDays(values.activity_date, i);
          await conn.query('INSERT INTO activity_days (activity_id, day_index, label, day_date) VALUES (?, ?, ?, ?)', [
            activityId,
            i + 1,
            u.dayLabel(i + 1, date),
            date,
          ]);
        }
        return activityId;
      });
      await addLog(activityId, req.user.id, 'create', { title: values.title });
      res.json({ id: activityId });
    } catch (e) {
      next(e);
    }
  });

  router.get('/activities/:id', auth, loadMw('view'), async (req, res, next) => {
    try {
      const id = req.activity.id;
      const [days] = await pool.query('SELECT * FROM activity_days WHERE activity_id = ? ORDER BY day_index', [id]);
      const [assets] = await pool.query('SELECT * FROM activity_assets WHERE activity_id = ? ORDER BY id DESC LIMIT 500', [id]);
      const [artifacts] = await pool.query(
        'SELECT id, day_id, kind, title, status, version, model, created_at FROM activity_artifacts WHERE activity_id = ? ORDER BY id DESC LIMIT 50',
        [id]
      );
      const [jobRows] = await pool.query(
        "SELECT id, asset_id, kind, status, error, result, payload, created_at FROM activity_jobs WHERE activity_id = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 20",
        [id]
      );
      const jobs = jobRows.map((j) => ({ ...j, result: u.safeJson(j.result, null), payload: u.safeJson(j.payload, null) }));
      // 报名概览一起带回，详情页不用再发一次请求
      const [formRows] = await pool.query('SELECT * FROM activity_signup_forms WHERE activity_id = ?', [id]);
      const form = formRows[0] || null;
      let signup = null;
      if (form) {
        const [[agg]] = await pool.query(
          `SELECT COALESCE(SUM(headcount),0) AS used, COUNT(*) AS entries FROM activity_signup_entries
           WHERE activity_id = ? AND deleted_at IS NULL AND status IN ('pending','approved','checked_in')`,
          [id]
        );
        signup = {
          id: form.id,
          intro: form.intro,
          fields: u.safeJson(form.fields, []),
          capacity: form.capacity == null ? null : Number(form.capacity),
          need_review: Boolean(form.need_review),
          group_enabled: Boolean(form.group_enabled),
          group_max: Number(form.group_max || 5),
          open_at: form.open_at,
          close_at: form.close_at,
          status: form.status,
          success_note: form.success_note,
          used: Number(agg.used || 0),
          entries: Number(agg.entries || 0),
        };
      }
      // 花销台账一起带回（M1.7），凭证文件按花销分组挂上
      const [expenses] = await pool.query('SELECT * FROM activity_expenses WHERE activity_id = ? ORDER BY paid_at DESC, id DESC', [id]);
      const [expFiles] = await pool.query(
        'SELECT * FROM activity_expense_files WHERE activity_id = ? ORDER BY id',
        [id]
      );
      const filesByExpense = new Map();
      for (const f of expFiles) {
        if (!filesByExpense.has(f.expense_id)) filesByExpense.set(f.expense_id, []);
        filesByExpense.get(f.expense_id).push(f);
      }
      const planBudget = await u.previewPlanBudget(pool, id);
      res.json({
        activity: serializeActivity(req.activity),
        plan_budget: planBudget,
        days,
        assets: assets.map(serializeAsset),
        artifacts,
        jobs,
        signup,
        expenses: expenses.map((e) => serializeExpense(e, filesByExpense.get(e.id) || [])),
        ai: aiCapabilities(),
      });
    } catch (e) {
      next(e);
    }
  });

  router.put('/activities/:id', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const { errors, values } = u.validateActivityInput({ ...req.body, title: req.body.title ?? req.activity.title });
      if (errors.length) throw err(400, errors.join('；'));
      await withTransaction(pool, async (conn) => {
        if (
          req.activity.pub_enabled &&
          (values.public_intro || '') !== String(req.activity.public_intro || '')
        ) {
          u.assertPublicSafe(values.public_intro || '', req.body?.confirm_sensitive);
        }
        await conn.query(
          `UPDATE activities SET title = ?, activity_date = ?, end_date = ?, tags = ?, ai_brief = ?, public_intro = ?, location = ?, organizer = ?, is_backfill = ?
           WHERE id = ?`,
          [
            values.title,
            values.activity_date,
            values.end_date,
            values.tags,
            values.ai_brief,
            values.public_intro,
            values.location,
            values.organizer,
            values.is_backfill,
            req.activity.id,
          ]
        );
        await u.rescheduleDays(conn, {
          activityId: req.activity.id,
          oldDate: req.activity.activity_date,
          newDate: values.activity_date,
          newEnd: values.end_date,
        });
      });
      await addLog(req.activity.id, req.user.id, 'update', { title: values.title });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.patch('/activities/:id/status', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const status = str(req.body?.status);
      if (!['ongoing', 'ended', 'archived'].includes(status)) throw err(400, '状态参数不正确');
      await pool.query('UPDATE activities SET status = ? WHERE id = ?', [status, req.activity.id]);
      await addLog(req.activity.id, req.user.id, 'status', { status });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/activities/:id', auth, loadMw('manage'), async (req, res, next) => {
    try {
      await pool.query('UPDATE activities SET deleted_at = NOW() WHERE id = ?', [req.activity.id]);
      await addLog(req.activity.id, req.user.id, 'delete', null);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 活动公开主页：发布 / 下架（token 固定，下架链接失效、重新发布恢复） ----------
  router.patch('/activities/:id/pub', auth, loadMw('manage'), async (req, res, next) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      if (enabled) {
        const [arts] = await pool.query(
          "SELECT content_json FROM activity_artifacts WHERE activity_id = ? AND kind = 'overview' AND status = 'published' ORDER BY id DESC LIMIT 1",
          [req.activity.id]
        );
        const [notes] = await pool.query(
          "SELECT note FROM activity_assets WHERE activity_id = ? AND kind = 'image' AND pub_visible = 1",
          [req.activity.id]
        );
        const overview = arts[0] ? u.flattenPublicText(u.safeJson(arts[0].content_json, null)) : '';
        const captions = notes.map((n) => n.note || '').join('\n');
        u.assertPublicSafe([req.activity.public_intro || '', overview, captions].join('\n'), req.body?.confirm_sensitive);
      }
      let token = req.activity.public_token || null;
      if (enabled && !token) {
        token = crypto.randomBytes(32).toString('base64url');
        await pool.query('UPDATE activities SET public_token = ?, pub_enabled = 1 WHERE id = ?', [token, req.activity.id]);
      } else {
        await pool.query('UPDATE activities SET pub_enabled = ? WHERE id = ?', [enabled ? 1 : 0, req.activity.id]);
      }
      await addLog(req.activity.id, req.user.id, 'pub_toggle', { enabled });
      res.json({ ok: true, enabled, public_token: token, url: `/pub/activity/${token}` });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 日期分段 ----------
  router.post('/activities/:id/days', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const label = str(req.body?.label).slice(0, 50);
      if (!label) throw err(400, '请填写分段名称');
      const [[{ n }]] = await pool.query('SELECT COALESCE(MAX(day_index),0) AS n FROM activity_days WHERE activity_id = ?', [
        req.activity.id,
      ]);
      const index = Number(n) + 1;
      const [ins] = await pool.query('INSERT INTO activity_days (activity_id, day_index, label, day_date) VALUES (?, ?, ?, ?)', [
        req.activity.id,
        index,
        label,
        null,
      ]);
      res.json({ id: ins.insertId, day_index: index, label });
    } catch (e) {
      next(e);
    }
  });

  // 修改某个分段的日期（填 null/空 = 转为未排期）
  router.patch('/activities/:id/days/:dayId', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const dayId = int(req.params.dayId);
      if (!dayId) throw err(400, '分段参数不正确');
      const [rows] = await pool.query('SELECT * FROM activity_days WHERE id = ? AND activity_id = ?', [dayId, req.activity.id]);
      const day = rows[0];
      if (!day) throw err(404, '分段不存在');
      const dateIn = str(req.body?.day_date) || null;
      let date = null;
      if (dateIn) {
        if (!u.DATE_RE.test(dateIn)) throw err(400, '日期格式应为 YYYY-MM-DD');
        date = u.dateOnly(dateIn);
      }
      // 名字还是自动生成格式（第 N 天…）时才跟随日期重算，手动改过的不动
      const label = /^第 \d+ 天/.test(String(day.label || '')) ? u.dayLabel(Number(day.day_index), date) : day.label;
      await pool.query('UPDATE activity_days SET day_date = ?, label = ? WHERE id = ?', [date, label, dayId]);
      await addLog(req.activity.id, req.user.id, 'day_reschedule', { day_id: dayId, label, date: date || null });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  /** 当日重点：素材页手写，生成时间轴时优先作为重点，不改日期 */
  router.put('/activities/:id/days/:dayId/highlight', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const dayId = int(req.params.dayId);
      if (!dayId) throw err(400, '分段参数不正确');
      const [rows] = await pool.query('SELECT id FROM activity_days WHERE id = ? AND activity_id = ?', [dayId, req.activity.id]);
      if (!rows.length) throw err(404, '分段不存在');
      const highlight = str(req.body?.highlight).slice(0, 2000) || null;
      await pool.query('UPDATE activity_days SET highlight = ? WHERE id = ?', [highlight, dayId]);
      await addLog(req.activity.id, req.user.id, 'day_highlight', { day_id: dayId, chars: highlight ? highlight.length : 0 });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 花销台账（M1.7） ----------
  router.post('/activities/:id/expenses', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const { errors, values } = u.validateExpenseInput(req.body);
      if (errors.length) throw err(400, errors.join('；'));
      if (values.day_id) {
        const [d] = await pool.query('SELECT id FROM activity_days WHERE id = ? AND activity_id = ?', [values.day_id, req.activity.id]);
        if (!d.length) throw err(400, '归属分段不存在');
      }
      const [ins] = await pool.query(
        'INSERT INTO activity_expenses (activity_id, day_id, category, item, amount, paid_at, payer, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [req.activity.id, values.day_id, values.category, values.item, values.amount, values.paid_at, values.payer, req.user.id]
      );
      await addLog(req.activity.id, req.user.id, 'expense_add', { id: ins.insertId, category: values.category, amount: values.amount });
      res.json({ id: ins.insertId });
    } catch (e) {
      next(e);
    }
  });

  router.patch('/activities/:id/expenses/:expId', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const expId = int(req.params.expId);
      if (!expId) throw err(400, '花销参数不正确');
      const [rows] = await pool.query('SELECT * FROM activity_expenses WHERE id = ? AND activity_id = ?', [expId, req.activity.id]);
      if (!rows.length) throw err(404, '花销记录不存在');
      // 库里读出的 paid_at 是 Date 对象，先归一成 YYYY-MM-DD 再与请求合并，否则校验必挂
      const base = { ...rows[0], paid_at: u.dateOnly(rows[0].paid_at) || '' };
      const { errors, values } = u.validateExpenseInput({ ...base, ...req.body });
      if (errors.length) throw err(400, errors.join('；'));
      if (values.day_id) {
        const [d] = await pool.query('SELECT id FROM activity_days WHERE id = ? AND activity_id = ?', [values.day_id, req.activity.id]);
        if (!d.length) throw err(400, '归属分段不存在');
      }
      await pool.query(
        'UPDATE activity_expenses SET day_id = ?, category = ?, item = ?, amount = ?, paid_at = ?, payer = ? WHERE id = ?',
        [values.day_id, values.category, values.item, values.amount, values.paid_at, values.payer, expId]
      );
      await addLog(req.activity.id, req.user.id, 'expense_update', { id: expId, category: values.category, amount: values.amount });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/activities/:id/expenses/:expId', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const expId = int(req.params.expId);
      if (!expId) throw err(400, '花销参数不正确');
      const r = await withTransaction(pool, async (db) => {
        await db.query('SELECT id FROM activity_expenses WHERE id=? AND activity_id=? FOR UPDATE', [
          expId,
          req.activity.id,
        ]);
        const [files] = await db.query(
          'SELECT stored_name FROM activity_expense_files WHERE expense_id=? AND activity_id=? FOR UPDATE',
          [expId, req.activity.id]
        );
        await queueRemove(
          db,
          files.map((f) => f.stored_name)
        );
        return (
          await db.query('DELETE FROM activity_expenses WHERE id = ? AND activity_id = ?', [expId, req.activity.id])
        )[0];
      });
      if (!r.affectedRows) throw err(404, '花销记录不存在');
      await addLog(req.activity.id, req.user.id, 'expense_delete', { id: expId });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // 预算：总额 + 分类别（JSON 存 TEXT）
  router.put('/activities/:id/budget', auth, loadMw('edit'), async (req, res, next) => {
    try {
      if (req.body?.follow_plan) {
        const budget = await withTransaction(pool, async (db) => {
          await db.query('SELECT id FROM activities WHERE id=? FOR UPDATE', [req.activity.id]);
          const parsed = await u.previewPlanBudget(db, req.activity.id, true);
          if (parsed.total == null) throw err(400, '策划方案里还没有可识别的金额');
          const expected = req.body.preview;
          if (!expected || expected.total !== parsed.total ||
              u.EXPENSE_CATEGORIES.some((key) => expected.items?.[key] !== parsed.items[key])) {
            throw err(409, '方案预算已变动，请刷新后重新确认');
          }
          await db.query('UPDATE activities SET budget_total = ?, budget_items = ?, budget_from_plan = 1 WHERE id = ?',
            [parsed.total, JSON.stringify(parsed.items), req.activity.id]);
          return parsed;
        });
        await addLog(req.activity.id, req.user.id, 'budget_from_plan', budget);
        res.json({ ok: true, budget_total: budget.total, budget_items: budget.items, budget_from_plan: true });
        return;
      }
      const totalRaw = req.body?.budget_total;
      const total = totalRaw === null || totalRaw === '' ? null : Number(totalRaw);
      if (total != null && (!Number.isFinite(total) || total < 0)) throw err(400, '总预算必须是大于等于 0 的数字');
      const items = u.parseBudgetItems(req.body?.budget_items || {});
      await pool.query('UPDATE activities SET budget_total = ?, budget_items = ?, budget_from_plan = 0 WHERE id = ?', [
        total,
        Object.keys(items).length ? JSON.stringify(items) : null,
        req.activity.id,
      ]);
      await addLog(req.activity.id, req.user.id, 'budget_save', { total, items });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 花销凭证（发票/收据照片、PDF） ----------
  async function loadExpenseFileForUser(fileId, activityId, user) {
    const [rows] = await pool.query('SELECT * FROM activity_expense_files WHERE id = ?', [int(fileId) || 0]);
    const f = rows[0];
    if (!f || f.activity_id !== activityId) throw err(404, '凭证不存在');
    await loadActivity(f.activity_id, user, 'view');
    return f;
  }

  router.get('/activities/:id/expenses/files/:fileId/display', auth, async (req, res, next) => {
    try {
      const f = await loadExpenseFileForUser(req.params.fileId, int(req.params.id), req.user);
      if (cloudKey(f.stored_name)) return await sendObject(res, f.stored_name, f.mime, f.original_name, safeExpenseMime(f.mime) ? 'inline' : 'attachment');
      const file = path.join(assetDir(FILES_DIR, f.activity_id), f.stored_name);
      const mime = f.mime === 'application/pdf' && await isPdf(file) ? 'application/pdf' : await rasterMime(file);
      serveFile(req, res, file, mime || 'application/octet-stream', f.original_name, mime ? 'inline' : 'attachment');
    } catch (e) {
      next(e);
    }
  });

  router.get('/activities/:id/expenses/files/:fileId/download', auth, async (req, res, next) => {
    try {
      const f = await loadExpenseFileForUser(req.params.fileId, int(req.params.id), req.user);
      if (cloudKey(f.stored_name)) return await sendObject(res, f.stored_name, f.mime, f.original_name);
      serveFile(req, res, path.join(assetDir(FILES_DIR, f.activity_id), f.stored_name), f.mime, f.original_name, 'attachment');
    } catch (e) {
      next(e);
    }
  });

  router.delete('/activities/:id/expenses/:expId/files/:fileId', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const fileId = int(req.params.fileId);
      if (!fileId) throw err(400, '凭证参数不正确');
      const f = await withTransaction(pool, async db => {
        const [[file]] = await db.query(
          'SELECT * FROM activity_expense_files WHERE id=? AND activity_id=? AND expense_id=? FOR UPDATE',
          [fileId, req.activity.id, int(req.params.expId)]
        );
        if (!file) throw err(404, '凭证不存在');
        await db.query('DELETE FROM activity_expense_files WHERE id = ?', [fileId]);
        await queueRemove(db, [file.stored_name]);
        return file;
      });
      await addLog(req.activity.id, req.user.id, 'expense_file_delete', { expense_id: f.expense_id, file_id: fileId });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 素材读取 ----------
  async function loadAssetForUser(assetId, user, need = 'view') {
    const [rows] = await pool.query('SELECT * FROM activity_assets WHERE id = ?', [assetId]);
    const asset = rows[0];
    if (!asset) throw err(404, '素材不存在');
    await loadActivity(asset.activity_id, user, need);
    return asset;
  }

  router.get('/assets/:id/download', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user);
      const file = path.join(assetDir(FILES_DIR, asset.activity_id), asset.stored_name);
      if (cloudKey(asset.stored_name)) {
        if (req.query.inline === '1' && asset.kind === 'audio') {
          if (!cloudKey(asset.playback_name)) throw err(409, '音频播放版正在准备');
          return await sendObject(res, asset.playback_name, 'audio/mpeg', asset.original_name, 'inline', 1800);
        }
        return await sendObject(res, asset.stored_name, 'application/octet-stream', asset.original_name);
      }
      const inline = req.query.inline === '1' && asset.kind === 'audio' ? await localMediaMime(file, 'audio') : null;
      serveFile(req, res, file, inline || asset.mime || 'application/octet-stream', asset.original_name, inline ? 'inline' : 'attachment');
    } catch (e) {
      next(e);
    }
  });

  async function serveImage(req, res, asset, variant, publicly = false) {
    const dir = assetDir(FILES_DIR, asset.activity_id);
    if (variant === 'thumb' && asset.kind === 'video' && asset.thumb_name && !publicly) {
      const file = path.join(dir, asset.thumb_name);
      if (cloudKey(asset.thumb_name)) return await sendObject(res, asset.thumb_name, 'image/jpeg', 'thumb.jpg', 'inline');
      if (await rasterMime(file) === 'image/jpeg') return serveFile(req, res, file, 'image/jpeg', 'thumb.jpg', 'inline');
    }
    const image = await imageVariant(dir, asset, variant);
    if (image?.key) return sendObject(res, image.key, image.mime, asset.original_name, 'inline', 600);
    if (image) return serveFile(req, res, image.file, image.mime, asset.original_name, 'inline');
    if (publicly || variant === 'thumb') throw err(404, '没有可展示的图片');
    return serveFile(req, res, path.join(dir, asset.stored_name), 'application/octet-stream', asset.original_name);
  }

  for (const variant of ['thumb', 'display']) {
    router.get(`/assets/:id/${variant}`, auth, async (req, res, next) => {
      try {
        const asset = await loadAssetForUser(int(req.params.id), req.user);
        await serveImage(req, res, asset, variant);
      } catch (e) {
        next(e);
      }
    });
  }

  router.get('/assets/:id/play', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user);
      if (asset.kind !== 'video') throw err(404, '没有可播放的视频');
      const file = path.join(assetDir(FILES_DIR, asset.activity_id), asset.playback_name || asset.stored_name);
      if (cloudKey(asset.stored_name)) {
        if (!cloudKey(asset.playback_name)) throw err(409, '视频播放版正在准备');
        return await sendObject(res, asset.playback_name, 'video/mp4', asset.original_name, 'inline', 1800);
      }
      const mime = await localMediaMime(file, 'video');
      serveFile(req, res, file, mime || 'application/octet-stream', asset.original_name, mime ? 'inline' : 'attachment');
    } catch (e) {
      next(e);
    }
  });

  router.get('/assets/:id/transcript', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user);
      const [rows] = await pool.query('SELECT text, segments, engine, created_at FROM asset_transcripts WHERE asset_id = ?', [asset.id]);
      const t = rows[0];
      res.json({
        text: t?.text || '',
        segments: u.safeJson(t?.segments, []),
        engine: t?.engine || null,
        duration: asset.duration == null ? null : Number(asset.duration),
      });
    } catch (e) {
      next(e);
    }
  });

  router.patch('/assets/:id', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user, 'edit');
      const fields = [];
      const params = [];
      if (req.body?.note !== undefined) {
        const note = str(req.body.note).slice(0, 500) || null;
        if (asset.pub_visible) u.assertPublicSafe(note || '', req.body?.confirm_sensitive);
        fields.push('note = ?');
        params.push(note);
      }
      if (req.body?.pub_visible !== undefined) {
        if (asset.kind !== 'image') throw err(400, '只有图片可以出现在公开页');
        const on = req.body.pub_visible === true || req.body.pub_visible === 1 || req.body.pub_visible === '1';
        if (on) u.assertPublicSafe(req.body?.note !== undefined ? str(req.body.note) : asset.note || '', req.body?.confirm_sensitive);
        fields.push('pub_visible = ?');
        params.push(on ? 1 : 0);
      }
      if (req.body?.day_id !== undefined) {
        const dayId = int(req.body.day_id);
        if (dayId) {
          const [d] = await pool.query('SELECT id FROM activity_days WHERE id = ? AND activity_id = ?', [dayId, asset.activity_id]);
          if (!d.length) throw err(400, '分段不存在');
        }
        fields.push('day_id = ?');
        params.push(dayId || null);
      }
      if (!fields.length) throw err(400, '没有需要保存的内容');
      params.push(asset.id);
      await pool.query(`UPDATE activity_assets SET ${fields.join(', ')} WHERE id = ?`, params);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/assets/:id', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user, 'edit');
      await withTransaction(pool, async db => {
        const [[current]] = await db.query('SELECT * FROM activity_assets WHERE id=? FOR UPDATE',[asset.id]);
        if (!current) throw err(404, '素材不存在');
        const [segments] = await db.query('SELECT thumb_name FROM asset_segments WHERE asset_id=? FOR UPDATE', [asset.id]);
        await queueRemove(db,[current.stored_name,current.thumb_name,current.playback_name,...segments.map(s => s.thumb_name)]);
        const [plans] = await db.query('SELECT id, sources FROM activity_plans WHERE activity_id = ?', [current.activity_id]);
        for (const plan of plans) {
          const sources = u.safeJson(plan.sources, []) || [];
          const next = sources.filter((item) => Number(item?.asset_id) !== Number(current.id));
          if (next.length !== sources.length) {
            await db.query('UPDATE activity_plans SET sources = ? WHERE id = ?', [JSON.stringify(next), plan.id]);
          }
        }
        await db.query('DELETE FROM activity_assets WHERE id = ?', [asset.id]);
      });
      await addLog(asset.activity_id, req.user.id, 'asset_delete', { name: asset.original_name });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 生成物 ----------
  router.post('/activities/:id/summary', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const dayId = int(req.body?.day_id);
      if (dayId) {
        const [d] = await pool.query('SELECT id FROM activity_days WHERE id = ? AND activity_id = ?', [dayId, req.activity.id]);
        if (!d.length) throw err(400, '分段不存在');
      }
      const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM activity_assets WHERE activity_id = ?' + (dayId ? ' AND day_id = ?' : ''), dayId ? [req.activity.id, dayId] : [req.activity.id]);
      if (!Number(n)) throw err(400, '还没有素材，先上传再生成');
      const [runningSummary] = await pool.query(
        "SELECT id FROM activity_jobs WHERE activity_id = ? AND kind = 'summary_generate' AND status IN ('queued','running') LIMIT 1",
        [req.activity.id]
      );
      if (runningSummary.length) throw err(409, '总结已经在生成中了，等它完成再点');
      await enqueue(pool, 'summary_generate', {
        activityId: req.activity.id,
        payload: { day_id: dayId || null, user_id: req.user.id },
      });
      await addLog(req.activity.id, req.user.id, 'summary_request', { day_id: dayId || null });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  /** 生成三类新生成物：时间轴宣传页 / 政府汇报（正式总结+财务台账）/ 媒体宣发文案 */
  router.post('/activities/:id/artifacts/generate', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const kind = str(req.body?.kind);
      if (!['timeline_page', 'gov_report', 'media_summary'].includes(kind)) {
        throw err(400, '生成物类型不合法');
      }
      // 同类任务还在排队/运行时不再重复入队，防止连点生成一堆版本
      const [runningRows] = await pool.query(
        "SELECT id FROM activity_jobs WHERE activity_id = ? AND kind = 'artifact_generate' AND status IN ('queued','running') AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.kind')) = ? LIMIT 1",
        [req.activity.id, kind]
      );
      if (runningRows.length) throw err(409, '这一类已经在生成中了，等它完成再点');
      await enqueue(pool, 'artifact_generate', {
        activityId: req.activity.id,
        payload: { kind, user_id: req.user.id },
      });
      await addLog(req.activity.id, req.user.id, 'artifact_generate', { kind });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  /** AI 调整生成物：基于当前版本按指令定向修改，产出新版本（原版本保留） */
  router.post('/artifacts/:id/revise', auth, async (req, res, next) => {
    try {
      const instruction = str(req.body?.instruction).slice(0, 500);
      if (!instruction) throw err(400, '请填写修改指令');
      const [rows] = await pool.query('SELECT * FROM activity_artifacts WHERE id = ?', [int(req.params.id)]);
      const art = rows[0];
      if (!art) throw err(404, '生成物不存在');
      await loadActivity(art.activity_id, req.user, 'edit');
      if (!['daily_summary', 'overview', 'gov_report', 'media_summary'].includes(art.kind)) {
        throw err(400, '该类型暂不支持 AI 调整');
      }
      // 同一活动同时只跑一个调整任务，防止连点堆版本
      const [running] = await pool.query(
        "SELECT id FROM activity_jobs WHERE activity_id = ? AND kind = 'artifact_revise' AND status IN ('queued','running') LIMIT 1",
        [art.activity_id]
      );
      if (running.length) throw err(409, '已有调整任务在进行中，请等它完成');
      const [ins] = await pool.query(
        'INSERT INTO activity_jobs (activity_id, kind, status, payload) VALUES (?, ?, ?, ?)',
        [art.activity_id, 'artifact_revise', 'queued', JSON.stringify({ kind: 'revise', artifact_id: art.id, instruction, user_id: req.user.id })]
      );
      await addLog(art.activity_id, req.user.id, 'artifact_revise', { artifact: art.id, kind: art.kind });
      res.json({ ok: true, job_id: ins.insertId });
    } catch (e) {
      next(e);
    }
  });

  // 生成物列表（独立列表页用）：支持按类别筛选 + 分页 + 各类计数
  router.get('/activities/:id/artifacts', auth, loadMw('view'), async (req, res, next) => {
    try {
      const VALID_KINDS = ['daily_summary', 'overview', 'timeline_page', 'gov_report', 'media_summary'];
      const kind = str(req.query.kind);
      const page = Math.max(1, int(req.query.page) || 1);
      const size = Math.min(100, Math.max(1, int(req.query.size) || 20));
      const where = ['a.activity_id = ?'];
      const params = [req.activity.id];
      if (VALID_KINDS.includes(kind)) {
        where.push('a.kind = ?');
        params.push(kind);
      }
      const w = where.join(' AND ');
      const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM activity_artifacts a WHERE ${w}`, params);
      const [rows] = await pool.query(
        `SELECT a.id, a.day_id, a.kind, a.title, a.status, a.version, a.model, a.created_at,
                d.label AS day_label, d.day_date AS day_date
         FROM activity_artifacts a
         LEFT JOIN activity_days d ON d.id = a.day_id
         WHERE ${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`,
        [...params, size, (page - 1) * size]
      );
      const [countRows] = await pool.query('SELECT kind, COUNT(*) AS n FROM activity_artifacts WHERE activity_id = ? GROUP BY kind', [
        req.activity.id,
      ]);
      const counts = {};
      for (const r of countRows) counts[r.kind] = r.n;
      res.json({
        artifacts: rows.map((r) => ({ ...r, day_date: r.day_date ? u.dateOnly(r.day_date) : null })),
        total,
        page,
        size,
        counts,
        can_edit: req.activity._role !== 'viewer',
        activity: { title: req.activity.title, activity_date: req.activity.activity_date, end_date: req.activity.end_date },
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/artifacts/:id', auth, async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        `SELECT a.*, d.label AS day_label, d.day_date AS day_date
         FROM activity_artifacts a LEFT JOIN activity_days d ON d.id = a.day_id
         WHERE a.id = ?`,
        [int(req.params.id)]
      );
      const art = rows[0];
      if (!art) throw err(404, '生成物不存在');
      await loadActivity(art.activity_id, req.user, 'view');
      const html = String(art.html || '');
      const allowed = artifactImageIds(art);
      const urls = new Map();
      for (const [placeholder, id, variant] of html.matchAll(imageUrlPattern)) {
        if (urls.has(placeholder) || !allowed.has(Number(id))) continue;
        const [[asset]] = await pool.query(
          "SELECT * FROM activity_assets WHERE id=? AND activity_id=? AND kind='image'",
          [id, art.activity_id]
        );
        const image = asset && (await imageVariant(assetDir(FILES_DIR, art.activity_id), asset, variant));
        if (image?.key) urls.set(placeholder, await readUrl(image.key, 'photo', 'inline', 600));
        else if (image?.file)
          urls.set(
            placeholder,
            'data:' + image.mime + ';base64,' + (await fsp.readFile(image.file)).toString('base64')
          );
      }
      res.json({
        artifact: {
          id: art.id,
          activity_id: art.activity_id,
          day_id: art.day_id,
          day_label: art.day_label || null,
          day_date: art.day_date ? u.dateOnly(art.day_date) : null,
          kind: art.kind,
          title: art.title,
          status: art.status,
          public_token: art.kind === 'gov_report' ? null : art.public_token || null,
          version: art.version,
          model: art.model,
          content: u.safeJson(art.content_json, null),
          created_at: art.created_at,
          updated_at: art.updated_at,
        },
        html: html.replace(imageUrlPattern, url => urls.get(url) || 'data:,'),
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/artifacts/:id/html', auth, async (req, res, next) => {
    try {
      const [[art]] = await pool.query('SELECT * FROM activity_artifacts WHERE id = ?', [int(req.params.id)]);
      if (!art) throw err(404, '生成物不存在');
      await loadActivity(art.activity_id, req.user, 'view');
      const dir = assetDir(FILES_DIR, art.activity_id);
      const body = offlineHtml(art, async (id, variant) => {
        const [[asset]] = await pool.query("SELECT * FROM activity_assets WHERE id = ? AND activity_id = ? AND kind = 'image'", [id, art.activity_id]);
        return asset ? imageVariant(dir, asset, variant) : null;
      });
      res.attachment(`${art.title}.html`);
      res.set('Cache-Control', 'no-store');
      await sendExport(res, Readable.from(body), 'text/html', art.title + '.html');
    } catch (e) {
      if (!res.headersSent) next(e);
    }
  });

  // ---------- gov_report 下载：Word 和 PDF 原生生成 ----------
  async function loadGovArtifact(req) {
    const [rows] = await pool.query('SELECT * FROM activity_artifacts WHERE id = ?', [int(req.params.id)]);
    const art = rows[0];
    if (!art) throw err(404, '生成物不存在');
    await loadActivity(art.activity_id, req.user, 'view');
    if (art.kind !== 'gov_report') throw err(400, '只有政府汇报材料支持 Word/PDF 下载');
    const [acts] = await pool.query('SELECT * FROM activities WHERE id = ?', [art.activity_id]);
    const activity = acts[0];
    if (!activity) throw err(404, '活动不存在');
    // 表格数据实时从花销台账重算，保证与台账当前状态一致（不依赖生成时刻的快照）
    const [exps] = await pool.query('SELECT category, amount, paid_at FROM activity_expenses WHERE activity_id = ? ORDER BY id', [
      art.activity_id,
    ]);
    const expense = u.buildExpenseData(activity, exps);
    return { art, activity, content: u.safeJson(art.content_json, {}) || {}, expense };
  }

  router.get('/artifacts/:id/docx', auth, async (req, res, next) => {
    try {
      const { art, activity, content, expense } = await loadGovArtifact(req);
      const buf = await renderGovDocxBuffer({ activity, content, expense });
      await sendExport(res, buf, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', `${govDocxFilename(activity, content)}.docx`);
    } catch (e) {
      next(e);
    }
  });

  router.get('/artifacts/:id/pdf', auth, async (req, res, next) => {
    try {
      const { art, activity, content, expense } = await loadGovArtifact(req);
      const buf = await renderGovPdfBuffer({ activity, content, expense });
      await sendExport(res, buf, 'application/pdf', `${govDocxFilename(activity, content)}.pdf`);
    } catch (e) {
      next(e);
    }
  });

  // 旧版后台会先探测下载能力。
  router.get('/artifacts/:id/pdf-check', auth, (_req, res) => res.json({ available: true }));

  // ---------- 生成物公开访问（免登录）：发布后可通过固定链接查看，下架即失效 ----------
  async function loadAssetForPublic(assetId, pubToken) {
    if (!pubToken) throw err(404, '链接不存在或已下架');
    const [[artifact]] = await pool.query(
      `SELECT art.activity_id, art.kind, art.html, art.content_json FROM activity_artifacts art
       JOIN activities a ON a.id = art.activity_id AND a.deleted_at IS NULL
       WHERE art.public_token = ? AND art.status = 'published'`, [pubToken]
    );
    let activityId;
    if (artifact) {
      if (!artifactImageIds(artifact).has(assetId)) throw err(404, '素材不存在');
      activityId = artifact.activity_id;
    } else {
      const [[activity]] = await pool.query(
        'SELECT id FROM activities WHERE public_token = ? AND pub_enabled = 1 AND deleted_at IS NULL', [pubToken]
      );
      if (!activity) throw err(404, '链接不存在或已下架');
      activityId = activity.id;
    }
    const [[asset]] = await pool.query("SELECT * FROM activity_assets WHERE id = ? AND activity_id = ? AND kind = 'image'", [assetId, activityId]);
    if (!asset || (!artifact && !asset.pub_visible)) throw err(404, '素材不存在');
    return asset;
  }

  /** 公开分享页：/api/activity/pub/a/<token>，免登录直接打开排版好的产物 */
  router.get('/pub/a/:token', async (req, res, next) => {
    try {
      const token = str(req.params.token);
      const [rows] = await pool.query(`SELECT art.* FROM activity_artifacts art
        JOIN activities a ON a.id = art.activity_id AND a.deleted_at IS NULL
        WHERE art.public_token = ? AND art.status = 'published'`, [token]);
      const art = rows[0];
      if (!art || art.kind === 'gov_report') throw err(404, '链接不存在或已下架');
      res.set('Cache-Control', 'no-store');
      // 图片地址在落库 HTML 里指向鉴权版 /assets/:id/…?token=__TOKEN__：
      // 公开页没有会话 token，这里统一改写到 pub/assets 并把 __TOKEN__ 填成公开 token
      res.send(
        String(art.html || '').replace(imageUrlPattern, (_, id, variant) =>
          `/api/activity/pub/assets/${id}/${variant}?token=${encodeURIComponent(token)}`)
      );
    } catch (e) {
      next(e);
    }
  });

  /** 公开分享页里的图片：?token=<生成物公开token>，只放行该已发布产物所属活动的素材 */
  for (const variant of ['thumb', 'display']) {
    router.get(`/pub/assets/:id/${variant}`, async (req, res, next) => {
      try {
        const asset = await loadAssetForPublic(int(req.params.id), str(req.query.token));
        res.set('Cache-Control', 'no-store');
        await serveImage(req, res, asset, variant, true);
      } catch (e) {
        next(e);
      }
    });
  }

  /**
   * 活动公开主页聚合数据（免登录）：活动信息 + 日程 + 照片墙 + 最新已发布总结 + 报名入口。
   * 图片地址由服务端拼好并带公开 token；总结只取最新一份 published 的 overview，没有则前端显示"整理中"。
   */
  router.get('/pub/activity/:token', async (req, res, next) => {
    try {
      const token = str(req.params.token);
      const [actRows] = await pool.query(
        'SELECT * FROM activities WHERE public_token = ? AND pub_enabled = 1 AND deleted_at IS NULL LIMIT 1',
        [token]
      );
      const activity = actRows[0];
      if (!activity) throw err(404, '链接不存在或已下架');

      const photoUrl = (id, variant) => `/api/activity/pub/assets/${id}/${variant}?token=${encodeURIComponent(token)}`;
      const [days] = await pool.query(
        'SELECT id, label, day_date FROM activity_days WHERE activity_id = ? ORDER BY day_date, day_index',
        [activity.id]
      );
      const [images] = await pool.query(
        "SELECT id, day_id, note FROM activity_assets WHERE activity_id = ? AND kind = 'image' AND pub_visible = 1 AND status != 'failed' ORDER BY day_id, id LIMIT 200",
        [activity.id]
      );
      const photos = images.map((im) => ({
        id: im.id,
        day_id: im.day_id || null,
        thumb: photoUrl(im.id, 'thumb'),
        full: photoUrl(im.id, 'display'),
        caption: String(im.note || '').slice(0, 80),
      }));
      const [arts] = await pool.query(
        "SELECT content_json FROM activity_artifacts WHERE activity_id = ? AND kind = 'overview' AND status = 'published' ORDER BY id DESC LIMIT 1",
        [activity.id]
      );
      const summary = arts.length ? u.safeJson(arts[0].content_json, null) : null;
      res.set('Cache-Control', 'no-store');
      res.json({
        activity: {
          title: activity.title,
          activity_date: u.dateOnly(activity.activity_date),
          end_date: u.dateOnly(activity.end_date),
          location: activity.location,
          organizer: activity.organizer,
          tags: u.tagsFromText(activity.tags),
          public_intro: activity.public_intro || null,
        },
        cover:
          activity.cover_asset_id && images.some((im) => im.id === activity.cover_asset_id)
            ? { thumb: photoUrl(activity.cover_asset_id, 'thumb'), full: photoUrl(activity.cover_asset_id, 'display') }
            : null,
        days: days.map((d) => ({
          id: d.id,
          label: d.label,
          date: u.dateOnly(d.day_date),
          photo_count: photos.filter((p) => p.day_id === d.id).length,
        })),
        photos,
        summary,
        signup: activity.need_signup && activity.signup_token ? { url: `/signup/${activity.signup_token}` } : null,
        stats: { photo_count: photos.length, day_count: days.length },
      });
    } catch (e) {
      next(e);
    }
  });

  router.patch('/artifacts/:id', auth, async (req, res, next) => {
    try {
      const [rows] = await pool.query('SELECT * FROM activity_artifacts WHERE id = ?', [int(req.params.id)]);
      const art = rows[0];
      if (!art) throw err(404, '生成物不存在');
      await loadActivity(art.activity_id, req.user, 'edit');
      const fields = [];
      const params = [];
      if (req.body?.title !== undefined) {
        const title = str(req.body.title).slice(0, 200);
        if (!title) throw err(400, '标题不能为空');
        fields.push('title = ?');
        params.push(title);
      }
      if (req.body?.status !== undefined) {
        const status = str(req.body.status);
        if (!['draft', 'published'].includes(status)) throw err(400, '状态不合法');
        fields.push('status = ?');
        params.push(status);
        // 首次发布时生成公开访问 token；token 固定不变，下架后链接自动失效、重新发布即恢复
        if (status === 'published' && art.kind !== 'gov_report') {
          const content = u.safeJson(art.content_json, null);
          u.assertPublicSafe([art.title, u.flattenPublicText(content)].join('\n'), req.body?.confirm_sensitive);
        }
        if (status === 'published' && art.kind === 'gov_report') {
          fields.push('public_token = NULL');
        } else if (status === 'published' && !art.public_token) {
          fields.push('public_token = ?');
          params.push(crypto.randomBytes(32).toString('base64url'));
        }
      }
      if (!fields.length) throw err(400, '没有需要保存的内容');
      params.push(art.id);
      await pool.query(`UPDATE activity_artifacts SET ${fields.join(', ')} WHERE id = ?`, params);
      const [updated] = await pool.query('SELECT id, status, public_token FROM activity_artifacts WHERE id = ?', [art.id]);
      res.json({ ok: true, ...updated[0] });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 任务与日志 ----------
  router.get('/activities/:id/jobs', auth, loadMw('view'), async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        'SELECT id, asset_id, kind, status, attempts, error, result, payload, model, tokens, created_at, finished_at FROM activity_jobs WHERE activity_id = ? ORDER BY id DESC LIMIT 30',
        [req.activity.id]
      );
      res.json({
        jobs: rows.map((j) => ({ ...j, result: u.safeJson(j.result, null), payload: u.safeJson(j.payload, null) })),
        ai: aiCapabilities(),
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/activities/:id/logs', auth, loadMw('view'), async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        `SELECT l.id, l.action, l.detail, l.created_at, u.name AS user_name FROM activity_logs l
         LEFT JOIN users u ON u.id = l.user_id WHERE l.activity_id = ? ORDER BY l.id DESC LIMIT 100`,
        [req.activity.id]
      );
      res.json({ logs: rows });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 路由级错误兜底 ----------
  router.use((e, _req, res, _next) => {
    if (e?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: '文件超过 2GB 上限' });
    if (e?.type === 'entity.too.large') return res.status(400).json({ error: '分片内容过大' });
    const status = Number.isInteger(e?.status) ? e.status : 500;
    if (status >= 500) console.error('[activity-api]', e.code || e.name);
    res.status(status).json({ error: status >= 500 ? '服务器内部错误' : e.message });
  });

  return router;
}
