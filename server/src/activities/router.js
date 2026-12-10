/**
 * 活动管理 API（/api/activity）
 *
 * 与合同模块并列挂载：共用进程、连接池、统一账号与会话，
 * 主管理员可管理全部活动。活动管理员只能管理自己创建的，别人的只出现在列表。
 * 合同管理员不能进入本模块。
 */
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import * as a from '../auth.js';
import * as u from './util.js';
import { activityEditable, assertActivityUser, createAccess } from './access.js';
import { hasRole } from '../contracts/util.js';
import { aiConfig } from './ai.js';
import { assetDir } from './worker.js';
import { adoptSmallerFile, makeImageDerivatives } from './media.js';
import { hasFfmpeg } from './media.js';
import { renderGovDocxBuffer, govDocxFilename } from './govDocx.js';
import { htmlToPdfBuffer, resolveChrome } from './pdf.js';
import { renderGovReportHtml } from './render.js';

/** 下载响应头：attachment + RFC 5987 中文文件名（fallback 用 ASCII 名） */
function sendDownload(res, buf, contentType, filename) {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'report';
  res.set('Content-Type', contentType);
  res.set(
    'Content-Disposition',
    `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  res.set('Content-Length', String(buf.length));
  res.send(buf);
}

const err = (status, message) => Object.assign(new Error(message), { status });
const str = (v) => (v == null ? '' : String(v).trim());
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

function serializeActivity(row) {
  const item = {
    id: row.id,
    title: row.title,
    activity_date: row.activity_date,
    end_date: row.end_date,
    tags: u.tagsFromText(row.tags),
    ai_brief: row.ai_brief,
    public_intro: row.public_intro || null,
    location: row.location,
    organizer: row.organizer,
    cover_asset_id: row.cover_asset_id,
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
    public_token: row.public_token || null,
    pub_enabled: Boolean(row.pub_enabled),
    budget_total: row.budget_total == null ? null : Number(row.budget_total),
    budget_items: u.parseBudgetItems(row.budget_items),
    budget_from_plan: row.budget_from_plan == null ? null : Boolean(Number(row.budget_from_plan)),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (item.can_edit === false) {
    item.ai_brief = null;
    item.public_token = null;
  }
  return item;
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

async function fileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function serveFile(req, res, filePath, mime, filename, disposition = 'attachment') {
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
  const TMP_DIR = path.join(FILES_DIR, 'activities', '_tmp');
  const CHUNK_SIZE = u.CHUNK_SIZE;
  const MAX_BYTES = u.SIZE_LIMITS.video;

  try {
    fs.mkdirSync(TMP_DIR, { recursive: true });
  } catch {
    // 无权限环境（单测）跳过
  }

  router.use((_req, res, next) => {
    res.set('X-Robots-Tag', 'noindex');
    next();
  });

  const auth = a.authRequired(pool);
  const access = createAccess(pool);

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, TMP_DIR),
      filename: (_req, _file, cb) => cb(null, `${Date.now()}-${u.randomId(8)}`),
    }),
    limits: { fileSize: MAX_BYTES, files: 1 },
  });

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
    const cfg = aiConfig();
    res.json({
      ai: { text: cfg.text, vision: cfg.vision, asr: cfg.asr, model: cfg.text ? cfg.model : null, asr_model: cfg.asr ? cfg.asrModel : null },
      ffmpeg: await hasFfmpeg(),
      limits: u.SIZE_LIMITS,
      chunk_size: CHUNK_SIZE,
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
        `SELECT a.*, u.name AS owner_name,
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
          serializeActivity({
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
    const conn = await pool.getConnection();
    try {
      const { errors, values } = u.validateActivityInput(req.body);
      if (errors.length) throw err(400, errors.join('；'));

      await conn.beginTransaction();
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
      await conn.query("INSERT INTO activity_members (activity_id, user_id, role) VALUES (?, ?, 'owner')", [activityId, req.user.id]);
      await conn.commit();
      await addLog(activityId, req.user.id, 'create', { title: values.title });
      res.json({ id: activityId });
    } catch (e) {
      await conn.rollback().catch(() => {});
      next(e);
    } finally {
      conn.release();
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
      // 方案里已写的预算，台账还没被人手改过时带过来
      const synced = await u.applyPlanBudget(pool, id);
      if (synced.copied || synced.locked) {
        req.activity.budget_total = synced.budget_total;
        req.activity.budget_items = synced.budget_items;
        req.activity.budget_from_plan = synced.budget_from_plan;
      }
      res.json({
        activity: serializeActivity(req.activity),
        plan_budget: { total: synced.parsed.total, items: synced.parsed.items },
        days,
        assets: assets.map(serializeAsset),
        artifacts,
        jobs,
        signup,
        expenses: expenses.map((e) => serializeExpense(e, filesByExpense.get(e.id) || [])),
        ai: aiConfig(),
      });
    } catch (e) {
      next(e);
    }
  });

  router.put('/activities/:id', auth, loadMw('edit'), async (req, res, next) => {
    const conn = await pool.getConnection();
    try {
      const { errors, values } = u.validateActivityInput({ ...req.body, title: req.body.title ?? req.activity.title });
      if (errors.length) throw err(400, errors.join('；'));
      await conn.beginTransaction();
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
      await conn.commit();
      await addLog(req.activity.id, req.user.id, 'update', { title: values.title });
      res.json({ ok: true });
    } catch (e) {
      await conn.rollback().catch(() => {});
      next(e);
    } finally {
      conn.release();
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
      const [r] = await pool.query('DELETE FROM activity_expenses WHERE id = ? AND activity_id = ?', [expId, req.activity.id]);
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
        const synced = await u.applyPlanBudget(pool, req.activity.id, null, { force: true });
        const hasParsed = synced.parsed.total != null || Object.keys(synced.parsed.items).length > 0;
        if (!hasParsed) throw err(400, '策划方案的预算段里还没有可识别的金额');
        if (synced.copied) {
          await addLog(req.activity.id, req.user.id, 'budget_from_plan', {
            total: synced.budget_total,
            items: synced.parsed.items,
          });
        }
        res.json({
          ok: true,
          budget_total: synced.budget_total,
          budget_items: synced.parsed.items,
          budget_from_plan: true,
        });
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
  const EXPENSE_FILE_MIME = /^image\/(png|jpe?g|webp|gif|heic|heif)$|^application\/pdf$/;
  const EXPENSE_FILE_MAX = 20 * 1024 * 1024;

  async function loadExpenseFileForUser(fileId, user) {
    const [rows] = await pool.query('SELECT * FROM activity_expense_files WHERE id = ?', [int(fileId) || 0]);
    const f = rows[0];
    if (!f) throw err(404, '凭证不存在');
    await loadActivity(f.activity_id, user, 'view');
    return f;
  }

  router.post('/activities/:id/expenses/:expId/files', auth, loadMw('edit'), upload.single('file'), async (req, res, next) => {
    try {
      const expId = int(req.params.expId);
      if (!expId) throw err(400, '花销参数不正确');
      const [rows] = await pool.query('SELECT * FROM activity_expenses WHERE id = ? AND activity_id = ?', [expId, req.activity.id]);
      if (!rows.length) throw err(404, '花销记录不存在');
      const file = req.file;
      if (!file) throw err(400, '请选择要上传的凭证文件');
      if (!EXPENSE_FILE_MIME.test(file.mimetype)) {
        await fsp.unlink(file.path).catch(() => {});
        throw err(400, '凭证只支持图片或 PDF');
      }
      if (file.size > EXPENSE_FILE_MAX) {
        await fsp.unlink(file.path).catch(() => {});
        throw err(400, '凭证文件不能超过 20MB');
      }
      const dir = assetDir(FILES_DIR, req.activity.id);
      await fsp.mkdir(dir, { recursive: true });
      const ext = u.extOf(file.originalname) || '';
      const storedName = `exp-${expId}-${Date.now()}-${u.randomId(6)}${ext}`;
      await fsp.rename(file.path, path.join(dir, storedName)).catch(async () => {
        await fsp.copyFile(file.path, path.join(dir, storedName));
        await fsp.unlink(file.path).catch(() => {});
      });
      const [ins] = await pool.query(
        'INSERT INTO activity_expense_files (expense_id, activity_id, original_name, stored_name, mime, size, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [expId, req.activity.id, file.originalname.slice(0, 255), storedName, file.mimetype, file.size, req.user.id]
      );
      await addLog(req.activity.id, req.user.id, 'expense_file', { expense_id: expId, file_id: ins.insertId });
      res.json({ id: ins.insertId });
    } catch (e) {
      next(e);
    }
  });

  router.get('/activities/:id/expenses/files/:fileId/display', auth, async (req, res, next) => {
    try {
      const f = await loadExpenseFileForUser(req.params.fileId, req.user);
      serveFile(req, res, path.join(assetDir(FILES_DIR, f.activity_id), f.stored_name), f.mime, f.original_name, 'inline');
    } catch (e) {
      next(e);
    }
  });

  router.get('/activities/:id/expenses/files/:fileId/download', auth, async (req, res, next) => {
    try {
      const f = await loadExpenseFileForUser(req.params.fileId, req.user);
      serveFile(req, res, path.join(assetDir(FILES_DIR, f.activity_id), f.stored_name), f.mime, f.original_name, 'attachment');
    } catch (e) {
      next(e);
    }
  });

  router.delete('/activities/:id/expenses/:expId/files/:fileId', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const fileId = int(req.params.fileId);
      if (!fileId) throw err(400, '凭证参数不正确');
      const [rows] = await pool.query('SELECT * FROM activity_expense_files WHERE id = ? AND activity_id = ?', [fileId, req.activity.id]);
      const f = rows[0];
      if (!f) throw err(404, '凭证不存在');
      await pool.query('DELETE FROM activity_expense_files WHERE id = ?', [fileId]);
      await fsp.unlink(path.join(assetDir(FILES_DIR, f.activity_id), f.stored_name)).catch(() => {});
      await addLog(req.activity.id, req.user.id, 'expense_file_delete', { expense_id: f.expense_id, file_id: fileId });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 素材创建（单文件与分片共用） ----------
  async function createAsset({ activityId, dayId, filePath, originalName, mime, size, userId, capturedAtHint, note }) {
    const kind = u.detectKind(mime, originalName);
    if (!kind) {
      await fsp.unlink(filePath).catch(() => {});
      throw err(400, '不支持的文件类型');
    }
    const caption = str(note).slice(0, 500);
    if (['image', 'audio', 'video'].includes(kind) && !caption) {
      await fsp.unlink(filePath).catch(() => {});
      throw err(400, '请填写素材说明。人物照片请写上是谁、在什么场合');
    }
    const limit = u.SIZE_LIMITS[kind] || 0;
    if (limit && size > limit) {
      await fsp.unlink(filePath).catch(() => {});
      throw err(400, `${originalName} 超过 ${Math.round(limit / 1024 / 1024)}MB 上限`);
    }

    const dir = assetDir(FILES_DIR, activityId);
    await fsp.mkdir(dir, { recursive: true });
    const ext = u.extOf(originalName) || '';
    const storedName = `${Date.now()}-${u.randomId(6)}${ext}`;
    const target = path.join(dir, storedName);
    await fsp.rename(filePath, target).catch(async () => {
      await fsp.copyFile(filePath, target);
      await fsp.unlink(filePath).catch(() => {});
    });

    const sha = await fileSha256(target).catch(() => null);
    const [ins] = await pool.query(
      `INSERT INTO activity_assets (activity_id, day_id, kind, original_name, stored_name, mime, size, sha256, captured_at, uploaded_by, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [activityId, dayId || null, kind, originalName.slice(0, 255), storedName, mime || null, size, sha, capturedAtHint || null, userId, caption || null]
    );
    const assetId = ins.insertId;

    if (kind === 'image') {
      try {
        const fileBuf = await fsp.readFile(target);
        const exif = u.parseExifDate(fileBuf);
        const d = await makeImageDerivatives(target, dir, path.parse(storedName).name);
        const adopted = await adoptSmallerFile(dir, storedName, d.display);
        await pool.query(
          'UPDATE activity_assets SET thumb_name = ?, playback_name = ?, status = ?, width = ?, height = ?, captured_at = COALESCE(?, captured_at), stored_name = ?, mime = ?, size = ? WHERE id = ?',
          [
            d.thumb,
            adopted.replaced ? adopted.name : null,
            'ready',
            d.width,
            d.height,
            exif,
            adopted.name,
            adopted.replaced ? 'image/jpeg' : mime || null,
            adopted.size,
            assetId,
          ]
        );
      } catch (e) {
        await pool.query("UPDATE activity_assets SET status = 'ready', status_note = ? WHERE id = ?", [
          `缩略图生成失败：${e.message}`.slice(0, 250),
          assetId,
        ]);
      }
      if (aiConfig().vision) await enqueue(pool, 'image_describe', { activityId, assetId });
    } else if (kind === 'audio') {
      await enqueue(pool, 'audio_transcribe', { activityId, assetId });
    } else if (kind === 'video') {
      await enqueue(pool, 'video_prepare', { activityId, assetId });
    } else if (kind === 'doc') {
      await pool.query("UPDATE activity_assets SET status = 'processing' WHERE id = ?", [assetId]);
      await enqueue(pool, 'doc_extract', { activityId, assetId });
    } else {
      await pool.query("UPDATE activity_assets SET status = 'ready' WHERE id = ?", [assetId]);
    }

    const [rows] = await pool.query('SELECT * FROM activity_assets WHERE id = ?', [assetId]);
    return serializeAsset(rows[0]);
  }

  // ---------- 单文件上传（小文件，≤ 分片大小由前端决定，服务端两类都支持） ----------
  router.post(
    '/activities/:id/assets',
    auth,
    loadMw('edit'),
    (req, res, next) => {
      upload.single('file')(req, res, (e) => {
        if (e) {
          const tooLarge = e.code === 'LIMIT_FILE_SIZE';
          return res.status(400).json({ error: tooLarge ? '文件超过 2GB 上限，请改用分片上传' : '上传失败' });
        }
        next();
      });
    },
    async (req, res, next) => {
      try {
        if (!req.file) throw err(400, '请选择要上传的文件');
        const activityId = req.activity.id;
        const dayId = int(req.body?.day_id);
        const original = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
        const asset = await createAsset({
          activityId,
          dayId: dayId && dayId > 0 ? dayId : null,
          filePath: req.file.path,
          originalName: original,
          mime: req.file.mimetype,
          size: req.file.size,
          userId: req.user.id,
          note: req.body?.note,
        });
        await addLog(activityId, req.user.id, 'asset_upload', { name: original, kind: asset.kind });
        res.json({ asset });
      } catch (e) {
        if (req.file?.path) await fsp.unlink(req.file.path).catch(() => {});
        next(e);
      }
    }
  );

  // ---------- 分片上传（大文件 / 断点续传） ----------
  router.post('/uploads/init', auth, async (req, res, next) => {
    try {
      const activityId = int(req.body?.activity_id);
      if (!activityId) throw err(400, '缺少活动参数');
      await loadActivity(activityId, req.user, 'edit');

      const filename = str(req.body?.filename).slice(0, 255);
      const size = Number(req.body?.size);
      const mime = str(req.body?.mime).slice(0, 120) || null;
      const fingerprint = str(req.body?.fingerprint).slice(0, 160);
      if (!filename || !Number.isFinite(size) || size <= 0) throw err(400, '上传参数不完整');

      const kind = u.detectKind(mime, filename);
      if (!kind) throw err(400, '不支持的文件类型');
      const limit = u.SIZE_LIMITS[kind] || 0;
      if (limit && size > limit) throw err(400, `文件超过 ${Math.round(limit / 1024 / 1024)}MB 上限`);

      if (fingerprint) {
        const [exist] = await pool.query(
          'SELECT * FROM upload_sessions WHERE fingerprint = ? AND activity_id = ? AND created_by = ? AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1',
          [fingerprint, activityId, req.user.id]
        );
        if (exist.length) {
          const s = exist[0];
          return res.json({
            upload_id: s.id,
            chunk_size: s.chunk_size,
            total_chunks: s.total_chunks,
            received: u.safeJson(s.received, []),
            resumed: true,
          });
        }
      }

      const id = u.randomId(16);
      const total = Math.ceil(size / CHUNK_SIZE);
      await pool.query(
        `INSERT INTO upload_sessions (id, activity_id, fingerprint, filename, size, mime, chunk_size, total_chunks, received, created_by, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, DATE_ADD(NOW(), INTERVAL 3 DAY))`,
        [id, activityId, fingerprint || id, filename, size, mime, CHUNK_SIZE, total, req.user.id]
      );
      await fsp.mkdir(path.join(TMP_DIR, id), { recursive: true }).catch(() => {});
      res.json({ upload_id: id, chunk_size: CHUNK_SIZE, total_chunks: total, received: [], resumed: false });
    } catch (e) {
      next(e);
    }
  });

  router.put(
    '/uploads/:id/chunk/:index',
    auth,
    express.raw({ type: '*/*', limit: CHUNK_SIZE + 1024 * 1024 }),
    async (req, res, next) => {
      try {
        const [rows] = await pool.query('SELECT * FROM upload_sessions WHERE id = ? AND created_by = ? AND expires_at > NOW()', [
          str(req.params.id),
          req.user.id,
        ]);
        const s = rows[0];
        if (!s) throw err(404, '上传会话不存在或已过期');
        const index = Number(req.params.index);
        if (!Number.isInteger(index) || index < 0 || index >= s.total_chunks) throw err(400, '分片序号不合法');
        if (!Buffer.isBuffer(req.body) || !req.body.length) throw err(400, '分片内容为空');

        const dir = path.join(TMP_DIR, s.id);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(path.join(dir, `${index}.part`), req.body);
        const received = new Set(u.safeJson(s.received, []));
        received.add(index);
        await pool.query('UPDATE upload_sessions SET received = ? WHERE id = ?', [JSON.stringify([...received].sort((x, y) => x - y)), s.id]);
        res.json({ received: received.size, total: s.total_chunks });
      } catch (e) {
        next(e);
      }
    }
  );

  router.post('/uploads/:id/complete', auth, async (req, res, next) => {
    try {
      const [rows] = await pool.query('SELECT * FROM upload_sessions WHERE id = ? AND created_by = ? AND expires_at > NOW()', [
        str(req.params.id),
        req.user.id,
      ]);
      const s = rows[0];
      if (!s) throw err(404, '上传会话不存在或已过期');
      const received = u.safeJson(s.received, []);
      if (received.length !== s.total_chunks) throw err(400, `分片不完整（${received.length}/${s.total_chunks}）`);

      await loadActivity(s.activity_id, req.user, 'edit');
      const dir = path.join(TMP_DIR, s.id);
      const assembled = path.join(TMP_DIR, `${s.id}-full`);
      const out = fs.createWriteStream(assembled);
      for (let i = 0; i < s.total_chunks; i++) {
        const part = path.join(dir, `${i}.part`);
        if (!fs.existsSync(part)) throw err(400, `缺少第 ${i} 个分片`);
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(part);
          rs.on('error', reject);
          rs.on('end', resolve);
          rs.pipe(out, { end: false });
        });
      }
      await new Promise((resolve) => out.end(resolve));

      const stat = await fsp.stat(assembled);
      const dayId = int(req.body?.day_id);
      const asset = await createAsset({
        activityId: s.activity_id,
        dayId: dayId && dayId > 0 ? dayId : null,
        filePath: assembled,
        originalName: s.filename,
        mime: s.mime,
        size: stat.size,
        userId: req.user.id,
        note: req.body?.note,
      });
      await pool.query('DELETE FROM upload_sessions WHERE id = ?', [s.id]);
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      await addLog(s.activity_id, req.user.id, 'asset_upload', { name: s.filename, size: stat.size, chunked: true });
      res.json({ asset });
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
      serveFile(req, res, file, asset.mime, asset.original_name, 'attachment');
    } catch (e) {
      next(e);
    }
  });

  router.get('/assets/:id/thumb', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user);
      const dir = assetDir(FILES_DIR, asset.activity_id);
      const name = asset.thumb_name || (asset.kind === 'image' ? asset.stored_name : null);
      if (!name) throw err(404, '没有缩略图');
      serveFile(req, res, path.join(dir, name), 'image/jpeg', `${asset.id}.jpg`, 'inline');
    } catch (e) {
      next(e);
    }
  });

  router.get('/assets/:id/display', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user);
      const dir = assetDir(FILES_DIR, asset.activity_id);
      const name = asset.playback_name && asset.kind === 'image' ? asset.playback_name : asset.stored_name;
      serveFile(req, res, path.join(dir, name), asset.mime, asset.original_name, 'inline');
    } catch (e) {
      next(e);
    }
  });

  router.get('/assets/:id/play', auth, async (req, res, next) => {
    try {
      const asset = await loadAssetForUser(int(req.params.id), req.user);
      const dir = assetDir(FILES_DIR, asset.activity_id);
      const name = asset.playback_name || asset.stored_name;
      serveFile(req, res, path.join(dir, name), 'video/mp4', `${asset.id}.mp4`, 'inline');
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
      const dir = assetDir(FILES_DIR, asset.activity_id);
      await pool.query('DELETE FROM activity_assets WHERE id = ?', [asset.id]);
      for (const name of [asset.stored_name, asset.thumb_name, asset.playback_name]) {
        if (name) await fsp.unlink(path.join(dir, name)).catch(() => {});
      }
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
      const token = a.tokenFromReq(req) || '';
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
        html: String(art.html || '').replace(/__TOKEN__/g, encodeURIComponent(token)),
      });
    } catch (e) {
      next(e);
    }
  });

  // ---------- gov_report 下载：Word 原生生成 / Chrome 打印 PDF ----------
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
      sendDownload(res, buf, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', `${govDocxFilename(activity, content)}.docx`);
    } catch (e) {
      next(e);
    }
  });

  router.get('/artifacts/:id/pdf', auth, async (req, res, next) => {
    try {
      const { art, activity, content, expense } = await loadGovArtifact(req);
      // 重新渲染为发布态 HTML（不带"预览稿"角标），再交给 Chrome 打印
      const html = renderGovReportHtml({ activity, content, expense, mode: 'published' });
      const buf = await htmlToPdfBuffer(html);
      sendDownload(res, buf, 'application/pdf', `${govDocxFilename(activity, content)}.pdf`);
    } catch (e) {
      next(e);
    }
  });

  router.get('/artifacts/:id/pdf-check', auth, async (req, res, next) => {
    try {
      const chrome = await resolveChrome();
      res.json({ available: Boolean(chrome), chrome: chrome || null });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 生成物公开访问（免登录）：发布后可通过固定链接查看，下架即失效 ----------
  async function loadAssetForPublic(assetId, pubToken) {
    if (!pubToken) throw err(404, '链接不存在或已下架');
    // 两级 token：生成物级（published 产物）→ 活动级（公开主页）；都校验素材归属，防止跨活动盗链
    let [rows] = await pool.query(
      "SELECT activity_id, kind, html, content_json FROM activity_artifacts WHERE public_token = ? AND status = 'published' LIMIT 1",
      [pubToken]
    );
    const artifact = rows[0] || null;
    let ownerActId = artifact?.activity_id || null;
    if (artifact?.kind === 'gov_report') throw err(404, '链接不存在或已下架');
    if (!ownerActId) {
      [rows] = await pool.query(
        'SELECT id AS activity_id FROM activities WHERE public_token = ? AND pub_enabled = 1 AND deleted_at IS NULL LIMIT 1',
        [pubToken]
      );
      ownerActId = rows[0]?.activity_id || null;
    }
    if (!ownerActId) throw err(404, '链接不存在或已下架');
    const [assetRows] = await pool.query('SELECT * FROM activity_assets WHERE id = ?', [assetId]);
    const asset = assetRows[0];
    if (!asset || asset.activity_id !== ownerActId || asset.kind !== 'image') throw err(404, '素材不存在');
    if (artifact) {
      const blob = `${artifact.html || ''}\n${u.flattenPublicText(u.safeJson(artifact.content_json, null))}`;
      const mentioned = new RegExp(`(?:/assets/${asset.id}/|(?:^|[^0-9])${asset.id}(?:[^0-9]|$))`).test(blob);
      if (!asset.pub_visible && !mentioned) throw err(404, '素材不存在');
    } else if (!asset.pub_visible) {
      throw err(404, '素材不存在');
    }
    return asset;
  }

  /** 公开分享页：/api/activity/pub/a/<token>，免登录直接打开排版好的产物 */
  router.get('/pub/a/:token', async (req, res, next) => {
    try {
      const token = str(req.params.token);
      const [rows] = await pool.query("SELECT * FROM activity_artifacts WHERE public_token = ? AND status = 'published'", [token]);
      const art = rows[0];
      if (!art || art.kind === 'gov_report') throw err(404, '链接不存在或已下架');
      res.set('Cache-Control', 'no-store');
      // 图片地址在落库 HTML 里指向鉴权版 /assets/:id/…?token=__TOKEN__：
      // 公开页没有会话 token，这里统一改写到 pub/assets 并把 __TOKEN__ 填成公开 token
      res.send(
        String(art.html || '')
          .replace(/\/api\/activity\/assets\//g, '/api/activity/pub/assets/')
          .replace(/__TOKEN__/g, encodeURIComponent(token))
      );
    } catch (e) {
      next(e);
    }
  });

  /** 公开分享页里的图片：?token=<生成物公开token>，只放行该已发布产物所属活动的素材 */
  router.get('/pub/assets/:id/thumb', async (req, res, next) => {
    try {
      const asset = await loadAssetForPublic(int(req.params.id), str(req.query.token));
      const dir = assetDir(FILES_DIR, asset.activity_id);
      const name = asset.thumb_name || (asset.kind === 'image' ? asset.stored_name : null);
      if (!name) throw err(404, '没有缩略图');
      serveFile(req, res, path.join(dir, name), 'image/jpeg', `${asset.id}.jpg`, 'inline');
    } catch (e) {
      next(e);
    }
  });

  router.get('/pub/assets/:id/display', async (req, res, next) => {
    try {
      const asset = await loadAssetForPublic(int(req.params.id), str(req.query.token));
      const dir = assetDir(FILES_DIR, asset.activity_id);
      const name = asset.playback_name && asset.kind === 'image' ? asset.playback_name : asset.stored_name;
      serveFile(req, res, path.join(dir, name), asset.mime, asset.original_name, 'inline');
    } catch (e) {
      next(e);
    }
  });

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
        ai: aiConfig(),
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

  // ---------- 成员 ----------
  router.get('/activities/:id/members', auth, loadMw('view'), async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        `SELECT m.id, m.user_id, m.role, u.name, u.username FROM activity_members m
         JOIN users u ON u.id = m.user_id WHERE m.activity_id = ? ORDER BY m.id`,
        [req.activity.id]
      );
      res.json({ members: rows });
    } catch (e) {
      next(e);
    }
  });

  router.post('/activities/:id/members', auth, loadMw('manage'), async (req, res, next) => {
    try {
      const { errors, values } = u.validateMemberInput(req.body);
      if (errors.length) throw err(400, errors.join('；'));
      const [users] = await pool.query("SELECT id, name FROM users WHERE username = ? AND status = 'active' LIMIT 1", [values.username]);
      if (!users.length) throw err(400, '账号不存在或已停用');
      if (users[0].id === req.activity.owner_user_id) throw err(400, '该用户已是活动负责人');
      await pool.query(
        `INSERT INTO activity_members (activity_id, user_id, role) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE role = VALUES(role)`,
        [req.activity.id, users[0].id, values.role]
      );
      await addLog(req.activity.id, req.user.id, 'member_add', { user: values.username, role: values.role });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/activities/:id/members/:userId', auth, loadMw('manage'), async (req, res, next) => {
    try {
      await pool.query('DELETE FROM activity_members WHERE activity_id = ? AND user_id = ?', [req.activity.id, int(req.params.userId)]);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 路由级错误兜底 ----------
  router.use((e, _req, res, _next) => {
    if (e?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: '文件超过 2GB 上限' });
    if (e?.type === 'entity.too.large') return res.status(400).json({ error: '分片内容过大' });
    const status = Number.isInteger(e?.status) ? e.status : 500;
    if (status >= 500) console.error('[activity-api]', e);
    res.status(status).json({ error: status >= 500 ? '服务器内部错误' : e.message });
  });

  return router;
}
