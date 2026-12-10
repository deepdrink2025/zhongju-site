import { sendObject, sendWorkbook } from '../storage.js';
/**
 * 活动报名 API
 *
 * 与活动路由同挂在 /api/activity 下（Express 允许同路径多路由，未命中的会继续往下走）
 * 后台接口走登录态；公开报名页接口只认 token，不需要登录。
 */
import express from 'express';
import path from 'node:path';
import ExcelJS from 'exceljs';
import * as a from '../auth.js';
import { WindowLimiter } from '../security.js';
import { createAccess, withTransaction } from './access.js';
import { imageVariant } from './media.js';
import { assetDir } from './worker.js';
import * as s from './signup.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const str = (v) => (v == null ? '' : String(v).trim());
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const bool = (v) => v === true || v === 1 || v === '1' || v === 'true';

const ACTIVE_STATUSES = ['pending', 'approved', 'checked_in'];

const REASON_TEXT = {
  none: '该活动还没有开启报名',
  draft: '报名尚未开始',
  closed: '报名已结束',
  not_open: '报名尚未开始',
  expired: '报名已截止',
  full: '名额已满',
};

function serializeForm(row) {
  if (!row) return null;
  return {
    id: row.id,
    activity_id: row.activity_id,
    intro: row.intro,
    fields: s.safeParseFields(row.fields),
    capacity: row.capacity == null ? null : Number(row.capacity),
    need_review: Boolean(row.need_review),
    group_enabled: Boolean(row.group_enabled),
    group_max: Number(row.group_max || 5),
    open_at: row.open_at,
    close_at: row.close_at,
    status: row.status,
    success_note: row.success_note,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeEntry(row, { reveal = false, fields = [] } = {}) {
  const data = s.safeParseJson(row.data, {});
  if (!reveal) {
    // 自定义字段里也可能有手机号，打码要连 data 一起处理，不然等于没打
    for (const f of fields || []) {
      if (f?.type === 'phone' && data[f.key]) data[f.key] = s.maskPhone(data[f.key]);
    }
  }
  return {
    id: row.id,
    activity_id: row.activity_id,
    name: row.name,
    phone: reveal ? row.phone || '' : s.maskPhone(row.phone || ''),
    phone_masked: !reveal,
    unit: row.unit,
    data,
    headcount: Number(row.headcount || 1),
    code: row.code,
    batch_code: row.batch_code || null,
    status: row.status,
    note: row.note,
    checked_in_at: row.checked_in_at,
    created_at: row.created_at,
  };
}

export function createSignupRouter(pool, opts = {}) {
  const router = express.Router();
  const FILES_DIR = opts.filesDir || process.env.FILES_DIR || '/data/files';
  // authMiddleware 是给集成测试留的注入点，生产不传即走真实会话校验
  const auth = opts.authMiddleware || a.authRequired(pool);
  const { loadActivity, loadMw, addLog } = createAccess(pool);

  // 公开接口限流：单 IP 每分钟 20 次提交；每个 IP 对每个活动每 24 小时 800 次
  const submitBurst = new WindowLimiter(20, 60_000);
  const submitDaily = new WindowLimiter(800, 24 * 3600_000);
  const readBurst = new WindowLimiter(120, 60_000);

  const clientIp = (req) => str(req.headers['x-forwarded-for']).split(',')[0].trim() || req.ip || '';

  // ---------- 内部工具 ----------
  async function loadForm(activityId, db = pool) {
    const [rows] = await db.query('SELECT * FROM activity_signup_forms WHERE activity_id = ?', [activityId]);
    return rows[0] || null;
  }

  async function usedHead(activityId) {
    const [rows] = await pool.query(
      `SELECT COALESCE(SUM(headcount), 0) AS used, COUNT(*) AS entries
       FROM activity_signup_entries
       WHERE activity_id = ? AND deleted_at IS NULL AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`,
      [activityId, ...ACTIVE_STATUSES]
    );
    return { used: Number(rows[0]?.used || 0), entries: Number(rows[0]?.entries || 0) };
  }

  async function statsOf(activityId, form) {
    const { used, entries } = await usedHead(activityId);
    const [checked] = await pool.query(
      'SELECT COUNT(*) AS n FROM activity_signup_entries WHERE activity_id = ? AND deleted_at IS NULL AND status = ?',
      [activityId, 'checked_in']
    );
    const [pending] = await pool.query(
      'SELECT COUNT(*) AS n FROM activity_signup_entries WHERE activity_id = ? AND deleted_at IS NULL AND status = ?',
      [activityId, 'pending']
    );
    const state = s.signupState(form);
    const full = form?.capacity != null && used >= form.capacity;
    return {
      used,
      entries,
      capacity: form?.capacity ?? null,
      remaining: form?.capacity == null ? null : Math.max(0, form.capacity - used),
      checked_in: Number(checked[0]?.n || 0),
      pending: Number(pending[0]?.n || 0),
      state: full && state.open ? 'full' : state.reason,
      open: state.open && !full,
    };
  }

  async function ensureToken(activity) {
    if (activity.signup_token) return activity.signup_token;
    const token = s.makeSignupToken();
    await pool.query('UPDATE activities SET signup_token = ? WHERE id = ?', [token, activity.id]);
    return token;
  }

  function publicBase(req) {
    const proto = str(req.headers['x-forwarded-proto']).split(',')[0].trim() || req.protocol || 'https';
    const host = str(req.headers['x-forwarded-host']).split(',')[0].trim() || req.get('host') || '';
    return host ? `${proto}://${host}` : '';
  }

  // ---------- 后台：报名设置 ----------
  router.get('/activities/:id/signup', auth, loadMw('view'), async (req, res, next) => {
    try {
      const form = await loadForm(req.activity.id);
      const stats = await statsOf(req.activity.id, form);
      const token = form ? await ensureToken(req.activity) : req.activity.signup_token;
      res.json({
        enabled: Boolean(form) && Boolean(req.activity.need_signup),
        form: serializeForm(form),
        stats,
        token: token || null,
        url: token ? `${publicBase(req)}/signup/${token}` : null,
        can_edit: req.activity._role !== 'viewer',
      });
    } catch (e) {
      next(e);
    }
  });

  // 保存报名设置：POST / PUT 同一套语义（upsert）
  const saveSignupForm = async (req, res, next) => {
    try {
      const { token, values } = await withTransaction(pool, async (conn) => {
        const [[activity]] = await conn.query('SELECT signup_token FROM activities WHERE id = ? FOR UPDATE', [req.activity.id]);
        const prev = await loadForm(req.activity.id, conn);
        const [[{ n }]] = await conn.query(
          'SELECT COUNT(*) AS n FROM activity_signup_entries WHERE activity_id = ? AND deleted_at IS NULL',
          [req.activity.id]
        );
        const hasEntries = Number(n) > 0;
        const { errors, values } = s.validateFormInput(req.body, {
          prevFields: prev ? s.safeParseFields(prev.fields) : [],
          hasEntries,
        });
        if (errors.length) throw err(400, errors.join('；'));

        const token = activity.signup_token || s.makeSignupToken();
        const status = prev ? prev.status : 'open';

        if (!prev) {
          await conn.query(
            `INSERT INTO activity_signup_forms
               (activity_id, intro, fields, capacity, need_review, group_enabled, group_max, open_at, close_at, times_utc, status, success_note, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
            [
              req.activity.id,
              values.intro,
              JSON.stringify(values.fields),
              values.capacity,
              values.need_review,
              values.group_enabled,
              values.group_max,
              values.open_at,
              values.close_at,
              status,
              values.success_note,
              req.user.id,
            ]
          );
        } else {
          await conn.query(
            `UPDATE activity_signup_forms SET intro = ?, fields = ?, capacity = ?, need_review = ?, group_enabled = ?,
               group_max = ?, open_at = ?, close_at = ?, times_utc = 1, success_note = ? WHERE id = ?`,
            [
              values.intro,
              JSON.stringify(values.fields),
              values.capacity,
              values.need_review,
              values.group_enabled,
              values.group_max,
              values.open_at,
              values.close_at,
              values.success_note,
              prev.id,
            ]
          );
        }
        await conn.query('UPDATE activities SET need_signup = 1, signup_token = ? WHERE id = ?', [token, req.activity.id]);
        return { token, values };
      });

      await addLog(req.activity.id, req.user.id, 'signup_save', {
        fields: values.fields.length,
        capacity: values.capacity,
        group: values.group_enabled ? values.group_max : 0,
      });

      const form = await loadForm(req.activity.id);
      res.json({
        form: serializeForm(form),
        stats: await statsOf(req.activity.id, form),
        token,
        url: `${publicBase(req)}/signup/${token}`,
      });
    } catch (e) {
      next(e);
    }
  };

  router.post('/activities/:id/signup', auth, loadMw('edit'), saveSignupForm);
  router.put('/activities/:id/signup', auth, loadMw('edit'), saveSignupForm);

  router.post('/activities/:id/signup/status', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const form = await loadForm(req.activity.id);
      if (!form) throw err(400, '还没有报名表单');
      const status = str(req.body?.status);
      if (!s.SIGNUP_STATUSES.includes(status)) throw err(400, '状态参数不正确');
      await pool.query('UPDATE activity_signup_forms SET status = ? WHERE id = ?', [status, form.id]);
      await pool.query('UPDATE activities SET need_signup = 1 WHERE id = ?', [req.activity.id]);
      await addLog(req.activity.id, req.user.id, 'signup_status', { status });
      const fresh = await loadForm(req.activity.id);
      res.json({ form: serializeForm(fresh), stats: await statsOf(req.activity.id, fresh) });
    } catch (e) {
      next(e);
    }
  });

  router.post('/activities/:id/signup/token', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const form = await loadForm(req.activity.id);
      if (!form) throw err(400, '还没有报名表单');
      const token = s.makeSignupToken();
      await pool.query('UPDATE activities SET signup_token = ? WHERE id = ?', [token, req.activity.id]);
      await addLog(req.activity.id, req.user.id, 'signup_token_reset', null);
      res.json({ token, url: `${publicBase(req)}/signup/${token}` });
    } catch (e) {
      next(e);
    }
  });

  /** 关掉报名入口：表单与数据都留着，只是对外不可见 */
  router.delete('/activities/:id/signup', auth, loadMw('edit'), async (req, res, next) => {
    try {
      await pool.query('UPDATE activities SET need_signup = 0 WHERE id = ?', [req.activity.id]);
      await addLog(req.activity.id, req.user.id, 'signup_disable', null);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 后台：名单 ----------
  router.get('/activities/:id/entries', auth, loadMw('view'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(req.query.page_size) || 50));
      const status = s.normalizeEntryStatus(req.query.status);
      const q = str(req.query.q).slice(0, 60);
      const reveal = bool(req.query.reveal) && req.activity._role !== 'viewer';

      const where = ['e.activity_id = ?', 'e.deleted_at IS NULL'];
      const params = [req.activity.id];
      if (status) {
        where.push('e.status = ?');
        params.push(status);
      }
      if (q) {
        where.push('(e.name LIKE ? OR e.phone LIKE ? OR e.unit LIKE ? OR e.code LIKE ?)');
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }

      const [countRows] = await pool.query(
        `SELECT COUNT(*) AS n FROM activity_signup_entries e WHERE ${where.join(' AND ')}`,
        params
      );
      const [rows] = await pool.query(
        `SELECT e.* FROM activity_signup_entries e WHERE ${where.join(' AND ')}
         ORDER BY e.id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, (page - 1) * pageSize]
      );
      const form = await loadForm(req.activity.id);
      const fields = s.safeParseFields(form?.fields);
      if (reveal) await addLog(req.activity.id, req.user.id, 'entry_reveal', { page, q });
      res.json({
        total: Number(countRows[0].n),
        page,
        page_size: pageSize,
        entries: rows.map((r) => serializeEntry(r, { reveal, fields })),
        form: serializeForm(form),
        stats: await statsOf(req.activity.id, form),
        activity: {
          id: req.activity.id,
          title: req.activity.title,
          activity_date: req.activity.activity_date,
          end_date: req.activity.end_date,
        },
      });
    } catch (e) {
      next(e);
    }
  });

  router.patch('/entries/:id', auth, async (req, res, next) => {
    try {
      const [rows] = await pool.query('SELECT * FROM activity_signup_entries WHERE id = ? AND deleted_at IS NULL', [
        int(req.params.id),
      ]);
      const entry = rows[0];
      if (!entry) throw err(404, '报名记录不存在');
      await loadActivity(entry.activity_id, req.user, 'edit');

      const fields = [];
      const params = [];
      let action = 'entry_update';

      if (req.body?.status !== undefined) {
        const status = s.normalizeEntryStatus(req.body.status);
        if (!status) throw err(400, '状态不合法');
        fields.push('status = ?');
        params.push(status);
        fields.push('checked_in_at = ?');
        params.push(status === 'checked_in' ? new Date() : null);
        action = 'entry_status';
      }
      if (req.body?.checked_in !== undefined) {
        const on = bool(req.body.checked_in);
        fields.push('status = ?');
        params.push(on ? 'checked_in' : 'approved');
        fields.push('checked_in_at = ?');
        params.push(on ? new Date() : null);
        action = 'entry_checkin';
      }
      if (req.body?.note !== undefined) {
        fields.push('note = ?');
        params.push(str(req.body.note).slice(0, 200) || null);
      }
      if (!fields.length) throw err(400, '没有需要保存的内容');
      params.push(entry.id);
      await pool.query(`UPDATE activity_signup_entries SET ${fields.join(', ')} WHERE id = ?`, params);
      await addLog(entry.activity_id, req.user.id, action, { entry: entry.id, name: entry.name });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/entries/:id', auth, async (req, res, next) => {
    try {
      const [rows] = await pool.query('SELECT * FROM activity_signup_entries WHERE id = ? AND deleted_at IS NULL', [
        int(req.params.id),
      ]);
      const entry = rows[0];
      if (!entry) throw err(404, '报名记录不存在');
      await loadActivity(entry.activity_id, req.user, 'edit');
      // 软删：手机号唯一索引还占着位，删除后同一手机号仍会冲突，所以顺带清空 phone
      await pool.query('UPDATE activity_signup_entries SET deleted_at = NOW(), phone = NULL WHERE id = ?', [entry.id]);
      await addLog(entry.activity_id, req.user.id, 'entry_delete', { entry: entry.id, name: entry.name });
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 后台：导出 ----------
  function entryColumns(form) {
    const fields = s.safeParseFields(form?.fields).filter((f) => f.type !== 'section' && !f.hidden);
    return fields.map((f) => ({ header: f.label, key: `f_${f.key}`, width: f.type === 'textarea' ? 30 : 16, field: f }));
  }

  router.get('/activities/:id/entries/export', auth, loadMw('view'), async (req, res, next) => {
    try {
      const reveal = bool(req.query.reveal) && req.activity._role !== 'viewer';
      const [rows] = await pool.query(
        `SELECT * FROM activity_signup_entries WHERE activity_id = ? AND deleted_at IS NULL ORDER BY id`,
        [req.activity.id]
      );
      const form = await loadForm(req.activity.id);
      const cols = entryColumns(form);

      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('报名名单');
      ws.columns = [
        { header: '报名号', key: 'code', width: 12 },
        ...cols.map((c) => ({ header: c.header, key: c.key, width: c.width })),
        { header: '人数', key: 'headcount', width: 8 },
        { header: '状态', key: 'statusText', width: 10 },
        { header: '报名时间', key: 'created_at', width: 18 },
        { header: '签到时间', key: 'checked_in_at', width: 18 },
        { header: '备注', key: 'note', width: 24 },
      ];

      const STATUS_TEXT = { pending: '待审核', approved: '已报名', rejected: '未通过', checked_in: '已签到', cancelled: '已取消' };
      const dt = (v) => (v ? new Date(v).toISOString().slice(0, 16).replace('T', ' ') : '');

      for (const r of rows) {
        const data = s.safeParseJson(r.data, {});
        const flat = s.flattenAnswers(s.safeParseFields(form?.fields), data);
        const row = {
          code: r.code,
          headcount: Number(r.headcount || 1),
          statusText: STATUS_TEXT[r.status] || r.status,
          created_at: dt(r.created_at),
          checked_in_at: dt(r.checked_in_at),
          note: r.note || '',
        };
        for (const c of cols) {
          let v = flat[c.field.key] ?? '';
          if (c.field.type === 'phone' && v && !reveal) v = s.maskPhone(v);
          row[c.key] = v;
        }
        // 手机号被设为必填时，姓名/手机号已在自定义列里；这里不重复加列
        ws.addRow(row);
      }

      // 合计行
      const total = rows.reduce((sum, r) => sum + Math.max(1, Number(r.headcount) || 1), 0);
      const totalRow = ws.addRow({ code: '合计', headcount: total });
      totalRow.font = { bold: true };

      ws.getRow(1).font = { bold: true };
      ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFE9' } };

      const fname = encodeURIComponent(`${req.activity.title}_报名名单_${new Date().toISOString().slice(0, 10)}.xlsx`);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="signup-entries.xlsx"; filename*=UTF-8''${fname}`);
      await sendWorkbook(res, wb, decodeURIComponent(fname));
      if (reveal) {
        await addLog(req.activity.id, req.user.id, 'entry_export_full', { count: rows.length });
      }
    } catch (e) {
      next(e);
    }
  });

  router.get('/activities/:id/entries/blank', auth, loadMw('view'), async (req, res, next) => {
    try {
      const form = await loadForm(req.activity.id);
      if (!form) throw err(400, '还没有报名表单');
      const fields = s.safeParseFields(form.fields).filter((f) => f.type !== 'section' && !f.hidden);

      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('报名表');
      const colCount = Math.max(4, fields.length);
      ws.columns = fields.length
        ? fields.map((f) => ({ width: f.type === 'textarea' ? 30 : 18 }))
        : [{ width: 18 }, { width: 18 }, { width: 18 }, { width: 18 }];

      ws.mergeCells(1, 1, 1, colCount);
      const titleCell = ws.getCell(1, 1);
      titleCell.value = `${req.activity.title} 报名表`;
      titleCell.font = { bold: true, size: 16 };
      titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(1).height = 32;

      ws.mergeCells(2, 1, 2, colCount);
      const dateText = String(req.activity.activity_date || '').slice(0, 10);
      const endText = req.activity.end_date ? ` 至 ${String(req.activity.end_date).slice(0, 10)}` : '';
      ws.getCell(2, 1).value = `时间：${dateText}${endText}${req.activity.location ? `　　地点：${req.activity.location}` : ''}`;
      ws.getCell(2, 1).alignment = { horizontal: 'center' };

      if (form.intro) {
        ws.mergeCells(3, 1, 3, colCount);
        ws.getCell(3, 1).value = form.intro;
        ws.getCell(3, 1).alignment = { wrapText: true, vertical: 'top' };
        ws.getRow(3).height = 40;
      }

      const headerRowIndex = 5;
      const headerRow = ws.getRow(headerRowIndex);
      fields.forEach((f, i) => {
        const cell = headerRow.getCell(i + 1);
        cell.value = f.required ? `${f.label} *` : f.label;
        cell.font = { bold: true };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFE9' } };
        cell.border = {
          top: { style: 'thin' },
          left: { style: 'thin' },
          bottom: { style: 'thin' },
          right: { style: 'thin' },
        };
      });
      headerRow.height = 26;

      // 空白填写行
      for (let r = headerRowIndex + 1; r <= headerRowIndex + 20; r++) {
        const row = ws.getRow(r);
        row.height = 24;
        for (let c = 1; c <= fields.length; c++) {
          const cell = row.getCell(c);
          cell.border = {
            top: { style: 'thin' },
            left: { style: 'thin' },
            bottom: { style: 'thin' },
            right: { style: 'thin' },
          };
        }
      }

      const fname = encodeURIComponent(`${req.activity.title}_报名表_空白.xlsx`);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="signup-blank.xlsx"; filename*=UTF-8''${fname}`);
      await sendWorkbook(res, wb, decodeURIComponent(fname));
    } catch (e) {
      next(e);
    }
  });

  // ---------- 公开：报名页 ----------
  async function loadPublicForm(token) {
    const [rows] = await pool.query(
      `SELECT f.*, a.title, a.activity_date, a.end_date, a.location, a.organizer, a.tags, a.cover_asset_id, a.status AS activity_status
       FROM activity_signup_forms f
       JOIN activities a ON a.id = f.activity_id
       WHERE a.signup_token = ? AND a.deleted_at IS NULL AND a.need_signup = 1
       LIMIT 1`,
      [token]
    );
    return rows[0] || null;
  }

  async function coverAssetId(row) {
    if (row.cover_asset_id) {
      const [chosen] = await pool.query(
        "SELECT id FROM activity_assets WHERE id = ? AND activity_id = ? AND kind = 'image' AND pub_visible = 1",
        [row.cover_asset_id, row.activity_id]
      );
      if (chosen[0]) return chosen[0].id;
    }
    const [rows] = await pool.query(
      "SELECT id FROM activity_assets WHERE activity_id = ? AND kind = 'image' AND pub_visible = 1 ORDER BY id ASC LIMIT 1",
      [row.activity_id]
    );
    return rows[0]?.id || null;
  }

  router.get('/signup/:token', async (req, res, next) => {
    try {
      const token = str(req.params.token).slice(0, 32);
      if (!readBurst.consume(`read:${clientIp(req)}`)) throw err(429, '访问过于频繁，请稍后再试');
      const row = await loadPublicForm(token);
      if (!row) throw err(404, '报名链接已失效');

      const form = serializeForm(row);
      const stats = await statsOf(row.activity_id, row);
      const coverId = await coverAssetId(row);
      res.json({
        activity: {
          title: row.title,
          activity_date: row.activity_date,
          end_date: row.end_date,
          location: row.location,
          organizer: row.organizer,
          tags: String(row.tags || '') ? String(row.tags).split(',').filter(Boolean) : [],
        },
        form: {
          intro: form.intro,
          fields: form.fields,
          capacity: form.capacity,
          group_enabled: form.group_enabled,
          group_max: form.group_max,
          close_at: form.close_at,
          success_note: form.success_note,
        },
        open: stats.open,
        reason: stats.state,
        reason_text: REASON_TEXT[stats.state] || '',
        stats: { used: stats.used, capacity: stats.capacity, remaining: stats.remaining },
        cover_url: coverId ? `/api/activity/signup/${token}/cover` : null,
      });
    } catch (e) {
      next(e);
    }
  });

  /** 公开封面图：只暴露展示用的压缩图，不暴露原图与下载入口 */
  router.get('/signup/:token/cover', async (req, res, next) => {
    try {
      const row = await loadPublicForm(str(req.params.token).slice(0, 32));
      if (!row) throw err(404, '报名链接已失效');
      const id = await coverAssetId(row);
      if (!id) throw err(404, '没有封面图');
      const [assets] = await pool.query("SELECT * FROM activity_assets WHERE id = ? AND kind = 'image'", [id]);
      const asset = assets[0];
      if (!asset) throw err(404, '没有封面图');
      const dir = assetDir(FILES_DIR, asset.activity_id);
      const image = await imageVariant(dir, asset, 'display');
      if (!image) throw err(404, '没有可展示的封面');
      if (image.key) return await sendObject(res, image.key, image.mime, 'cover.jpg', 'inline', 600);
      res.set('Content-Type', image.mime);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'no-store');
      res.sendFile(path.resolve(image.file), (error) => { if (error) next(error); });
    } catch (e) {
      next(e);
    }
  });

  router.post('/signup/:token', async (req, res, next) => {
    const ip = clientIp(req);
    const token = str(req.params.token).slice(0, 32);
    try {
      if (!submitBurst.consume(`submit:${ip}`)) throw err(429, '提交过于频繁，请稍后再试');
      if (!submitDaily.consume(`day:${token}:${ip}`)) throw err(429, '提交次数过多，请明天再试');

      // 蜜罐 + 填表耗时：正常人不该秒填秒交
      if (str(req.body?._hp)) throw err(400, '提交失败，请刷新页面重试');
      const elapsed = Number(req.body?._t);
      if (Number.isFinite(elapsed) && elapsed > 0 && elapsed < 1500) throw err(400, '提交太快了，请确认信息后再提交');

      const row = await loadPublicForm(token);
      if (!row) throw err(404, '报名链接已失效');
      const form = serializeForm(row);
      const state = s.signupState(row);
      if (!state.open) throw err(400, REASON_TEXT[state.reason] || '报名已结束');

      const fields = form.fields;

      // 代报 = 每人一份完整信息。answers_list 是主路径；answers 保留给单人提交（含旧缓存页面）
      const people = Array.isArray(req.body?.answers_list) ? req.body.answers_list : [req.body?.answers || {}];
      let count = people.length;
      if (!form.group_enabled) {
        if (count > 1) throw err(400, '这场活动不支持一次报多人');
        count = 1;
      } else if (count > form.group_max) {
        throw err(400, `最多可代报 ${form.group_max} 人`);
      }
      if (count < 1) throw err(400, '请填写报名信息');

      const { errors, rows } = s.validateAnswersBatch(fields, people.slice(0, count));
      if (errors.length) throw err(400, errors.slice(0, 6).join('；'));

      const conn = await pool.getConnection();
      const codes = [];
      const batchCode = count > 1 ? s.makeSignupToken().slice(0, 8) : null;
      try {
        await conn.beginTransaction();
        // 锁表单行，串行化名额判断，避免并发超卖
        const [lockRows] = await conn.query('SELECT * FROM activity_signup_forms WHERE id = ? FOR UPDATE', [row.id]);
        const locked = lockRows[0];
        if (!s.signupState(locked).open) throw err(400, '报名已结束');

        if (locked.capacity != null) {
          const [[{ used }]] = await conn.query(
            `SELECT COALESCE(SUM(headcount), 0) AS used FROM activity_signup_entries
             WHERE activity_id = ? AND deleted_at IS NULL AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`,
            [row.activity_id, ...ACTIVE_STATUSES]
          );
          const remaining = Number(locked.capacity) - Number(used);
          if (remaining <= 0) throw err(400, '名额已满');
          if (count > remaining) throw err(400, `剩余名额 ${remaining} 人，请减少报名人数`);
        }

        // 手机号逐个查重（本批内部重复已在 validateAnswersBatch 里拦掉）
        for (let i = 0; i < rows.length; i++) {
          if (!rows[i].phone) continue;
          const [dup] = await conn.query(
            'SELECT code FROM activity_signup_entries WHERE activity_id = ? AND phone = ? AND deleted_at IS NULL LIMIT 1',
            [row.activity_id, rows[i].phone]
          );
          if (dup.length) {
            const who = count > 1 ? `第 ${i + 1} 位` : '该';
            throw err(400, `${who}手机号已报名（报名号后四位 ${String(dup[0].code).slice(-4)}）`);
          }
        }

        const status = locked.need_review ? 'pending' : 'approved';
        for (let i = 0; i < rows.length; i++) {
          const v = rows[i];
          let code = '';
          for (let attempt = 0; attempt < 5; attempt++) {
            code = s.makeEntryCode();
            try {
              await conn.query(
                `INSERT INTO activity_signup_entries
                   (activity_id, form_id, name, phone, unit, data, headcount, code, status, ip, ua, batch_code)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
                [
                  row.activity_id,
                  row.id,
                  v.name.slice(0, 50),
                  v.phone || null,
                  v.unit ? v.unit.slice(0, 100) : null,
                  JSON.stringify(v.data),
                  code,
                  status,
                  ip.slice(0, 45),
                  str(req.headers['user-agent']).slice(0, 200),
                  batchCode,
                ]
              );
              break;
            } catch (e) {
              const dupCode = e?.code === 'ER_DUP_ENTRY' && String(e.message).includes('uk_entry_code');
              if (!dupCode || attempt === 4) throw e;
            }
          }
          codes.push(code);
        }
        await conn.commit();
      } catch (e) {
        await conn.rollback().catch(() => {});
        throw e;
      } finally {
        conn.release();
      }

      await addLog(row.activity_id, null, 'signup_submit', {
        codes,
        count,
        names: rows.map((r) => r.name),
        batch: batchCode,
      });

      const stats = await statsOf(row.activity_id, row);
      res.json({
        ok: true,
        // code 保留单数形态，兼容只取一个号的调用方
        code: codes[0],
        codes,
        people: rows.map((r, i) => ({ name: r.name, code: codes[i] })),
        count,
        status: row.need_review ? 'pending' : 'approved',
        status_text: row.need_review ? '已提交，等待确认' : '报名成功',
        note: row.success_note || '',
        remaining: stats.remaining,
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/signup/:token/entry/:code', async (req, res, next) => {
    try {
      if (!readBurst.consume(`q:${clientIp(req)}`)) throw err(429, '查询过于频繁，请稍后再试');
      const row = await loadPublicForm(str(req.params.token).slice(0, 32));
      if (!row) throw err(404, '报名链接已失效');
      const code = str(req.params.code).toUpperCase().slice(0, 16);
      const [rows] = await pool.query(
        'SELECT * FROM activity_signup_entries WHERE activity_id = ? AND code = ? AND deleted_at IS NULL LIMIT 1',
        [row.activity_id, code]
      );
      const entry = rows[0];
      if (!entry) throw err(404, '没有找到这个报名号');
      const STATUS_TEXT = { pending: '等待确认', approved: '报名成功', rejected: '未通过', checked_in: '已签到', cancelled: '已取消' };
      res.json({
        code: entry.code,
        name: entry.name,
        headcount: Number(entry.headcount || 1),
        status: entry.status,
        status_text: STATUS_TEXT[entry.status] || entry.status,
        created_at: entry.created_at,
        activity_title: row.title,
      });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 路由级错误兜底 ----------
  router.use((e, _req, res, _next) => {
    const status = Number.isInteger(e?.status) ? e.status : 500;
    if (status >= 500) console.error('[signup-api]', e.code || e.name);
    if (e?.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: '该手机号已报名' });
    res.status(status).json({ error: status >= 500 ? '服务器内部错误' : e.message });
  });

  return router;
}
