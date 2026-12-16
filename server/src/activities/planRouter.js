import { sendExport } from '../storage.js';
/**
 * 活动策划 API（M1.6）
 *
 * 与活动、报名路由同挂 /api/activity 下。
 * 写操作要 edit 权限，读要 view；AI 生成走任务队列（与总结一致），
 * 前端轮询 /plan 拿状态，避免一个请求卡 3 分钟。
 */
import express from 'express';
import * as a from '../auth.js';
import { aiConfig } from './ai.js';
import { createAccess, withTransaction } from './access.js';
import {
  PLAN_SECTIONS, ARTICLE_MAX, LEGACY_ARTICLE_MAX, SECTION_MAX,
  PROMO_KINDS,
  emptyPromos,
  normalizePromos,
  articleSections,
  normalizeSections,
  planBody,
  planStats,
  renderPlanHtml,
} from './plan.js';
import { assertPublicSafe, flattenPublicText, safeJson, sha256 } from './util.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const str = (v) => (v == null ? '' : String(v).trim());
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const PLAN_JOB_KINDS = ['policy_extract', 'plan_generate', 'plan_revise', 'promo_generate'];

// 同一版本也能原地修改，版本号或秒级更新时间不足以识别旧标签页的草稿。
function draftRevision(row) {
  return row ? sha256(JSON.stringify([row.id, row.title, safeJson(row.sections, [])])) : 'empty';
}

async function checkPlanIdle(db, activityId) {
  const [[job]] = await db.query(
    `SELECT id FROM activity_jobs WHERE activity_id=? AND kind IN ('plan_generate','plan_revise')
     AND status IN ('queued','running') LIMIT 1`, [activityId]);
  if (job) throw err(409, '方案正在生成或修改，请等任务完成后再操作');
}

function serializePlan(row) {
  if (!row) return null;
  return {
    id: row.id,
    activity_id: row.activity_id,
    version: Number(row.version || 1),
    title: row.title || '',
    sections: articleSections(planBody(normalizeSections(safeJson(row.sections, [])))),
    digest: safeJson(row.digest, {}) || {},
    promos: normalizePromos(safeJson(row.promos, {})),
    sources: safeJson(row.sources, []) || [],
    status: row.status,
    model: row.model,
    updated_at: row.updated_at,
  };
}

export function createPlanRouter(pool, opts = {}) {
  const router = express.Router();
  const auth = opts.authMiddleware || a.authRequired(pool);
  const { loadActivity, loadMw, addLog } = createAccess(pool);

  async function latestPlanRow(activityId, db = pool) {
    const [rows] = await db.query('SELECT * FROM activity_plans WHERE activity_id = ? ORDER BY version DESC LIMIT 1', [
      activityId,
    ]);
    return rows[0] || null;
  }

  async function planVersions(activityId) {
    const [rows] = await pool.query(
      'SELECT id, version, title, status, model, updated_at FROM activity_plans WHERE activity_id = ? ORDER BY version DESC LIMIT 20',
      [activityId]
    );
    return rows.map((r) => ({
      id: r.id,
      version: Number(r.version),
      title: r.title,
      status: r.status,
      model: r.model,
      updated_at: r.updated_at,
    }));
  }

  /** 作为依据的候选素材：文档与图片，带"是否已抽出正文"的标记 */
  async function planSources(activityId) {
    const [rows] = await pool.query(
      `SELECT id, original_name, kind, mime, size, status, ai_text, ai_json, created_at
       FROM activity_assets
       WHERE activity_id = ? AND kind IN ('doc','image','note')
       ORDER BY id DESC LIMIT 60`,
      [activityId]
    );
    return rows.map((r) => {
      const js = safeJson(r.ai_json, {}) || {};
      const text = r.kind === 'image' ? js.policy_text : js.policy_text || r.ai_text;
      const chars = String(text || '').length;
      return {
        asset_id: r.id,
        name: r.original_name,
        kind: r.kind,
        mime: r.mime,
        size: Number(r.size || 0),
        ready: r.status === 'ready' || r.status === 'processing',
        chars,
        usable: chars >= 60,
      };
    });
  }

  /** 最近一次相关任务（前端据此显示"正在生成…"与失败原因） */
  async function recentJobs(activityId) {
    const [rows] = await pool.query(
      `SELECT id, kind, status, error, result, model, created_at, finished_at
       FROM activity_jobs
       WHERE activity_id = ? AND kind IN (${PLAN_JOB_KINDS.map(() => '?').join(',')})
       ORDER BY id DESC LIMIT 8`,
      [activityId, ...PLAN_JOB_KINDS]
    );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      error: r.error,
      result: safeJson(r.result, null),
      model: r.model,
      created_at: r.created_at,
      finished_at: r.finished_at,
    }));
  }

  async function enqueueJob(activityId, kind, payload, userId, db = pool) {
    const [ins] = await db.query('INSERT INTO activity_jobs (activity_id, kind, status, payload) VALUES (?, ?, ?, ?)', [
      activityId,
      kind,
      'queued',
      JSON.stringify({ ...payload, user_id: userId || null }),
    ]);
    return ins.insertId;
  }

  // ---------- 读取 ----------
  router.get('/activities/:id/plan', auth, loadMw('view'), async (req, res, next) => {
    try {
      const activityId = req.activity.id;
      const row = await latestPlanRow(activityId);
      const plan = serializePlan(row);
      const ai = aiConfig();
      res.json({
        plan,
        versions: await planVersions(activityId),
        sources: await planSources(activityId),
        jobs: await recentJobs(activityId),
        stats: plan ? planStats(plan.sections) : planStats([]),
        meta: {
          sections: PLAN_SECTIONS,
          body_limit: bodyLimit(row),
          draft_revision: draftRevision(row),
          promos: PROMO_KINDS,
          ai: { text: ai.text, vision: ai.vision, model: ai.model },
          staff_names: str(req.activity.staff_names),
        },
      });
    } catch (e) {
      next(e);
    }
  });

  /** 保存策划人员名单：直接写姓名，不要求有系统账号 */
  router.put('/activities/:id/staff', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const names = String(req.body?.staff_names || '');
      if (names.length > 2000) throw err(400, '名单太长了，2000 字以内');
      await pool.query('UPDATE activities SET staff_names = ? WHERE id = ?', [names, req.activity.id]);
      await addLog(req.activity.id, req.user.id, 'plan_staff_save', { count: names.split(/[、,，;；/\n]/).filter((s) => s.trim()).length });
      res.json({ ok: true, staff_names: names.trim() });
    } catch (e) {
      next(e);
    }
  });

  /** 单条任务结果（润色/文案是即时结果，不落库，由前端决定是否保存） */
  router.get('/activities/:id/plan/jobs/:jobId', auth, loadMw('view'), async (req, res, next) => {
    try {
      const jobId = int(req.params.jobId);
      if (!jobId) throw err(400, '任务编号不对');
      const [rows] = await pool.query('SELECT * FROM activity_jobs WHERE id = ? AND activity_id = ?', [jobId, req.activity.id]);
      if (!rows.length) throw err(404, '任务不存在');
      const r = rows[0];
      res.json({
        id: r.id,
        kind: r.kind,
        status: r.status,
        error: r.error,
        result: safeJson(r.result, null),
        model: r.model,
        created_at: r.created_at,
        finished_at: r.finished_at,
      });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 保存 ----------
  function bodyLimit(row) {
    return planBody(safeJson(row?.sections, [])).length > ARTICLE_MAX ? LEGACY_ARTICLE_MAX : ARTICLE_MAX;
  }

  function submittedSections(body, latest) {
    if (Object.hasOwn(body, 'body')) {
      if (typeof body.body !== 'string') throw err(400, '方案正文格式不正确');
      const text = str(body.body);
      const max = bodyLimit(latest);
      if (text.length > max) throw err(400, `方案正文不能超过 ${max} 字`);
      const sections = articleSections(text);
      if (text && !sections.length) throw err(400, '请填写有效的方案正文');
      return sections;
    }
    // 兼容仍打开着的旧版编辑器。旧文案页会把读取时的 sections 一并传来。
    if (body.promos != null) return safeJson(latest?.sections, []);
    if (!Array.isArray(body.sections) || body.sections.some((r) =>
      !r || typeof r.content !== 'string' || !PLAN_SECTIONS.some((s) => s.key === r.key) || r.content.length > SECTION_MAX
    )) throw err(400, '分段方案格式不正确或单段超过 4000 字，请刷新编辑器');
    if (safeJson(latest?.sections, []).some((r) => r.key === 'article')) {
      throw err(409, '方案已经升级为整篇，请保留草稿并刷新后再保存');
    }
    return normalizeSections(body.sections);
  }

  async function persistDraft(db, req, latest, bump, snapshot) {
    const activityId = req.activity.id;
    const body = req.body || {};
    if (str(body.title).length > 200) throw err(400, '方案标题不能超过 200 字');
    const sections = submittedSections(body, latest);
    const previous = safeJson(latest?.sections, []);
    const promoOnly = body.promos != null && !Object.hasOwn(body, 'body');
    if (!promoOnly) {
      await checkPlanIdle(db, activityId);
      if (!bump && body.base_revision != null && body.base_revision !== draftRevision(latest)) {
        throw err(409, '原稿已被修改，请另存为新版本或保留草稿后刷新');
      }
    }
    const title = (!promoOnly && str(body.title).slice(0, 200)) || latest?.title || `${req.activity.title}策划方案`;
    if (snapshot && latest && title === latest.title && planBody(previous) === planBody(sections)) return null;
    const promos = normalizePromos(body.promos ?? safeJson(latest?.promos, {}));
    if (body.promos != null) assertPublicSafe(flattenPublicText(promos), body.confirm_sensitive);
    const status = promoOnly ? latest?.status || 'draft' : body.status === 'final' ? 'final' : 'draft';
    const converting = Object.hasOwn(body, 'body') && previous.some((r) => r.key !== 'article');
    if (!latest || bump || converting || snapshot) {
      const version = Number(latest?.version || 0) + 1;
      const [ins] = await db.query(
        `INSERT INTO activity_plans (activity_id, version, title, sections, promos, sources, digest, status, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [activityId, version, title, JSON.stringify(sections), JSON.stringify(promos),
          JSON.stringify(safeJson(latest?.sources, [])), JSON.stringify(safeJson(latest?.digest, {})), status, req.user.id]
      );
      return { id: ins.insertId, version, created: true };
    }
    if (promoOnly) {
      await db.query('UPDATE activity_plans SET promos = ? WHERE id = ?', [JSON.stringify(promos), latest.id]);
    } else {
      await db.query('UPDATE activity_plans SET title = ?, sections = ?, promos = ?, status = ? WHERE id = ?',
        [title, JSON.stringify(sections), JSON.stringify(promos), status, latest.id]);
    }
    return { id: latest.id, version: Number(latest.version), created: false };
  }

  async function savePlan(req, { bump = false, revisionJob = null } = {}) {
    const activityId = req.activity.id;
    const { saved, jobId } = await withTransaction(pool, async db => {
      await db.query('SELECT id FROM activities WHERE id = ? FOR UPDATE', [activityId]);
      const latest = await latestPlanRow(activityId, db);
      const saved = await persistDraft(db, req, latest, bump, Boolean(revisionJob));
      const jobId = revisionJob
        ? await enqueueJob(activityId, 'plan_revise', revisionJob, req.user.id, db)
        : null;
      return { saved, jobId };
    });
    if (saved) await addLog(activityId, req.user.id, saved.created && saved.version > 1 ? 'plan_version' : 'plan_save',
      { plan_id: saved.id, version: saved.version, from: saved.version - 1 });
    return revisionJob ? { jobId } : saved;
  }

  router.post('/activities/:id/plan', auth, loadMw('edit'), async (req, res, next) => {
    try {
      res.json({ ok: true, ...(await savePlan(req)) });
    } catch (e) {
      next(e);
    }
  });

  /** 存为新版本：先把当前内容存成新行，后续编辑改这一行，旧稿保留 */
  router.post('/activities/:id/plan/version', auth, loadMw('edit'), async (req, res, next) => {
    try {
      res.json({ ok: true, ...(await savePlan(req, { bump: true })) });
    } catch (e) {
      next(e);
    }
  });

  /** 回滚到某个历史版本：把它复制成最新一版（不删除中间版本） */
  router.post('/activities/:id/plan/restore', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const planId = int(req.body?.plan_id);
      if (!planId) throw err(400, '请选择要回滚的版本');
      const { src, version, ins } = await withTransaction(pool, async db => {
        await db.query('SELECT id FROM activities WHERE id=? FOR UPDATE', [req.activity.id]);
        await checkPlanIdle(db, req.activity.id);
        const [rows] = await db.query('SELECT * FROM activity_plans WHERE id = ? AND activity_id = ?', [planId, req.activity.id]);
        if (!rows.length) throw err(404, '版本不存在');
        const src = rows[0];
        const latest = await latestPlanRow(req.activity.id, db);
        const version = Number(latest?.version || 0) + 1;
        const [ins] = await db.query(
          `INSERT INTO activity_plans (activity_id, version, title, sections, promos, sources, digest, status, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
          [
            req.activity.id,
            version,
            src.title,
            JSON.stringify(normalizeSections(safeJson(src.sections, []))),
            JSON.stringify(normalizePromos(safeJson(src.promos, {}))),
            JSON.stringify(safeJson(src.sources, []) || []),
            JSON.stringify(safeJson(src.digest, {}) || {}),
            req.user.id,
          ]
        );
        return { src, version, ins };
      });
      await addLog(req.activity.id, req.user.id, 'plan_restore', { from_version: src.version, to_version: version });
      res.json({ ok: true, id: ins.insertId, version });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 政策依据 ----------
  /** 加入依据：把素材挂到方案上，并排队抽正文 + 提炼口径 */
  router.post('/activities/:id/plan/sources', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const activityId = req.activity.id;
      const ids = Array.isArray(req.body?.asset_ids) ? req.body.asset_ids.map(Number).filter(Boolean).slice(0, 10) : [];
      if (!ids.length) throw err(400, '请选择要作为依据的文件');

      const [rows] = await pool.query(
        `SELECT id, original_name, kind FROM activity_assets WHERE activity_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
        [activityId, ...ids]
      );
      if (!rows.length) throw err(400, '选中的文件不属于这场活动');

      const sources = await withTransaction(pool, async db => {
        await db.query('SELECT id FROM activities WHERE id=? FOR UPDATE', [activityId]);
        const latest = await latestPlanRow(activityId, db);
        const existing = latest ? safeJson(latest.sources, []) || [] : [];
        const merged = [...existing];
        for (const r of rows) {
          if (!merged.some((s) => Number(s.asset_id) === Number(r.id))) {
            merged.push({ asset_id: r.id, name: r.original_name, kind: r.kind });
          }
        }
        const sources = merged.slice(0, 10);

        if (latest) {
          await db.query('UPDATE activity_plans SET sources = ? WHERE id = ?', [JSON.stringify(sources), latest.id]);
        } else {
          await db.query(
            `INSERT INTO activity_plans (activity_id, version, title, sections, promos, sources, digest, status, created_by)
             VALUES (?, 1, ?, ?, ?, ?, ?, 'draft', ?)`,
            [
              activityId,
              `${req.activity.title}策划方案`,
              JSON.stringify(normalizeSections([])),
              JSON.stringify(emptyPromos()),
              JSON.stringify(sources),
              JSON.stringify({}),
              req.user.id,
            ]
          );
        }
        return sources;
      });
      const jobId = await enqueueJob(activityId, 'policy_extract', { asset_ids: rows.map((r) => r.id) }, req.user.id);
      await addLog(activityId, req.user.id, 'plan_source_add', { asset_ids: rows.map((r) => r.id) });
      res.json({ ok: true, job_id: jobId, sources });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/activities/:id/plan/sources/:assetId', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const assetId = int(req.params.assetId);
      const latest = await latestPlanRow(req.activity.id);
      if (!latest) throw err(404, '还没有方案');
      const sources = (safeJson(latest.sources, []) || []).filter((s) => Number(s.asset_id) !== Number(assetId));
      await pool.query('UPDATE activity_plans SET sources = ? WHERE id = ?', [JSON.stringify(sources), latest.id]);
      res.json({ ok: true, sources });
    } catch (e) {
      next(e);
    }
  });

  /** 重新提炼口径（换了文件、或上次没配 AI 时手动再来一次） */
  router.post('/activities/:id/plan/sources/refresh', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const latest = await latestPlanRow(req.activity.id);
      const ids = (safeJson(latest?.sources, []) || []).map((s) => Number(s.asset_id)).filter(Boolean).slice(0, 10);
      if (!ids.length) throw err(400, '还没有加入依据文件');
      const jobId = await enqueueJob(req.activity.id, 'policy_extract', { asset_ids: ids }, req.user.id);
      res.json({ ok: true, job_id: jobId });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 生成 ----------
  router.post('/activities/:id/plan/generate', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const dictate = str(req.body?.dictate).slice(0, 4000);
      const brief = str(req.body?.brief).slice(0, 1000);
      const latest = await latestPlanRow(req.activity.id);
      const hasSource = (safeJson(latest?.sources, []) || []).length > 0;
      if (!dictate && !brief && !hasSource && !req.activity.ai_brief) {
        throw err(400, '至少要有一样输入：依据文件、口述思路或活动说明');
      }
      const jobId = await withTransaction(pool, async db => {
        await db.query('SELECT id FROM activities WHERE id=? FOR UPDATE', [req.activity.id]);
        await checkPlanIdle(db, req.activity.id);
        return enqueueJob(req.activity.id, 'plan_generate', { dictate, brief }, req.user.id, db);
      });
      await addLog(req.activity.id, req.user.id, 'plan_generate', { job_id: jobId, has_source: hasSource });
      res.json({ ok: true, job_id: jobId });
    } catch (e) {
      next(e);
    }
  });

  router.post('/activities/:id/plan/revise', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const instruction = str(req.body?.instruction);
      if (instruction.length > 2000) throw err(400, '修改意见不能超过 2000 字');
      if (!instruction) throw err(400, '请写下要怎么改整篇方案');
      if (req.body.body != null && typeof req.body.body !== 'string') throw err(400, '方案正文格式不正确');
      if (!req.body.body && Array.isArray(req.body.sections) &&
          req.body.sections.some(row => row?.key !== 'article' && String(row?.content || '').length > SECTION_MAX)) {
        throw err(400, '旧版方案单段超过 4000 字，请先缩短');
      }
      const article = str(req.body?.body) || planBody(req.body?.sections);
      if (!article) throw err(400, '还没有方案正文，先生成一版再改');
      const title = str(req.body?.title);
      // 修改意见针对的是当前草稿，先将尚未保存的原稿留在版本历史中。
      const { jobId } = await savePlan(
        { activity: req.activity, user: req.user, body: { title, body: article, base_revision: req.body.base_revision } },
        { revisionJob: { instruction, title, body: article } }
      );
      await addLog(req.activity.id, req.user.id, 'plan_revise', { job_id: jobId });
      res.json({ ok: true, job_id: jobId });
    } catch (e) {
      next(e);
    }
  });

  router.post('/activities/:id/plan/promos', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const latest = await latestPlanRow(req.activity.id);
      if (!latest) throw err(400, '先写方案，再生成对外文案');
      const stats = planStats(normalizeSections(safeJson(latest.sections, [])));
      if (!stats.filled) throw err(400, '方案还是空的，先写正文再生成文案');
      const jobId = await enqueueJob(req.activity.id, 'promo_generate', {}, req.user.id);
      await addLog(req.activity.id, req.user.id, 'promo_generate', { job_id: jobId });
      res.json({ ok: true, job_id: jobId });
    } catch (e) {
      next(e);
    }
  });

  /** 对外文案单块 AI 调整：基于前端当前草稿按指令修改，结果由前端合并进草稿（保存才落库） */
  router.post('/activities/:id/plan/promos/revise', auth, loadMw('edit'), async (req, res, next) => {
    try {
      const block = str(req.body?.block);
      if (!['moment', 'article', 'article_full', 'signup'].includes(block)) throw err(400, '文案块不合法');
      const instruction = str(req.body?.instruction).slice(0, 500);
      if (!instruction) throw err(400, '请填写修改指令');
      const base = req.body?.base && typeof req.body.base === 'object' ? req.body.base : null;
      if (!base) throw err(400, '缺少文案内容');
      const cur = base[block];
      const hasContent =
        block === 'article_full'
          ? Boolean(cur && Array.isArray(cur.paragraphs) && cur.paragraphs.join('').trim())
          : Boolean(String(cur ?? '').trim());
      if (!hasContent) throw err(400, '这一块还没有内容，先填写或生成');
      const [running] = await pool.query(
        "SELECT id FROM activity_jobs WHERE activity_id = ? AND kind = 'promo_revise' AND status IN ('queued','running') LIMIT 1",
        [req.activity.id]
      );
      if (running.length) throw err(409, '已有调整任务在进行中，请等它完成');
      const jobId = await enqueueJob(req.activity.id, 'promo_revise', { block, instruction, base }, req.user.id);
      await addLog(req.activity.id, req.user.id, 'promo_revise', { block });
      res.json({ ok: true, job_id: jobId });
    } catch (e) {
      next(e);
    }
  });

  // ---------- 导出 ----------
  /** 导出 .doc（Word/WPS 可直接打开）：避免为一次导出引入 docx 依赖 */
  router.get('/activities/:id/plan/export', auth, loadMw('view'), async (req, res, next) => {
    try {
      const row = await latestPlanRow(req.activity.id);
      if (!row) throw err(404, '还没有策划方案');
      const plan = serializePlan(row);
      const html = renderPlanHtml({
        activity: req.activity,
        plan,
        sources: plan.sources,
        mode: 'export',
      });
      const name = `${str(req.activity.title).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}策划方案v${plan.version}.doc`;
      await addLog(req.activity.id, req.user.id, 'plan_export', { version: plan.version });
      res.setHeader('Content-Type', 'application/msword; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="plan.doc"; filename*=UTF-8''${encodeURIComponent(name)}`);
      await sendExport(res, Buffer.from(html), 'application/msword', name);
    } catch (e) {
      next(e);
    }
  });

  /** 预览 HTML（只给前端 iframe 用，不落库） */
  router.get('/activities/:id/plan/preview', auth, loadMw('view'), async (req, res, next) => {
    try {
      const row = await latestPlanRow(req.activity.id);
      if (!row) throw err(404, '还没有策划方案');
      const plan = serializePlan(row);
      res.json({
        html: renderPlanHtml({ activity: req.activity, plan, sources: plan.sources, mode: 'preview' }),
        version: plan.version,
      });
    } catch (e) {
      next(e);
    }
  });

  /** 给策划页用的活动素材（含未加入依据的），前端用来做"选择文件"列表 */
  router.get('/activities/:id/plan/candidates', auth, loadMw('view'), async (req, res, next) => {
    try {
      res.json({ items: await planSources(req.activity.id) });
    } catch (e) {
      next(e);
    }
  });

  return router;
}
