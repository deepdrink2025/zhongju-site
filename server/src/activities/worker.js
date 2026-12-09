/**
 * 活动 AI 任务队列（DB 表队列 + 进程内单并发 worker）
 *
 * 这个队列由独立进程跑（server/src/worker.js），不跟名片/合同 API 挤在同一个进程里。
 * 为什么单并发：视频抽帧/转码是 CPU 密集的，并发开大只会把整机拖慢；
 * 5-10 人量级每天几场活动，单并发足够，且失败可控。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PROMOS_BLOCKS,
  aiConfig,
  assignStaff,
  describeImage,
  draftPlanSection,
  extractPolicyPoints,
  fallbackGovReport,
  fallbackMediaSummary,
  fallbackSummary,
  generateActivityPlan,
  generateDailySummary,
  generateGovReport,
  generateMediaSummary,
  generateTimelineSummary,
  generatePromos,
  polishPlanSection,
  readImageText,
  reviseArtifact,
  revisePromos,
  transcribeFile,
} from './ai.js';
import { extractDocText, isUsableText, policyKind } from './policydoc.js';
import {
  fallbackPlan,
  normalizePlan,
  normalizePointList,
  normalizePromos,
  normalizeSections,
  renderStaffing,
  PLAN_SECTIONS,
  buildStaffRoster,
  realLength,
} from './plan.js';
import { applyTimelinePlan, buildTimelinePageData, markTimelineHighlights, prependDayHighlights, renderArticleHtml, renderGovReportHtml, renderMediaSummaryHtml, renderTimelineHtml, timelineMaterialBriefs } from './render.js';
import { adoptSmallerFile, probe, rmQuiet, sliceAudio, toAudio, toPlayback, videoPoster } from './media.js';
import { applyPlanBudget, buildExpenseData, dateOnly, safeJson } from './util.js';

const MAX_ATTEMPTS = 3;

/**
 * API 进程重启或本进程被拉起时，上次没跑完的 running 不会再被领取。
 * 未超重试次数的改回排队，并松开卡在 processing 的素材。
 */
export async function recoverStuckJobs(pool) {
  const [running] = await pool.query(
    "SELECT id, asset_id, attempts FROM activity_jobs WHERE status = 'running'"
  );
  let requeued = 0;
  let failed = 0;
  for (const job of running) {
    const attempts = Number(job.attempts || 1);
    if (attempts >= MAX_ATTEMPTS) {
      await pool.query(
        "UPDATE activity_jobs SET status = 'failed', finished_at = NOW(), error = ? WHERE id = ? AND status = 'running'",
        ['进程重启时已达重试上限', job.id]
      );
      failed += 1;
      if (job.asset_id) {
        await pool.query(
          "UPDATE activity_assets SET status = 'failed', status_note = ? WHERE id = ? AND status = 'processing'",
          ['处理被中断', job.asset_id]
        );
      }
    } else {
      await pool.query(
        "UPDATE activity_jobs SET status = 'queued', error = ? WHERE id = ? AND status = 'running'",
        ['进程重启，重新排队', job.id]
      );
      requeued += 1;
      if (job.asset_id) {
        await pool.query(
          "UPDATE activity_assets SET status = 'uploaded', status_note = ? WHERE id = ? AND status = 'processing'",
          ['处理被中断，等待重试', job.asset_id]
        );
      }
    }
  }
  const [stuck] = await pool.query(
    `SELECT a.id FROM activity_assets a
     WHERE a.status = 'processing'
       AND NOT EXISTS (
         SELECT 1 FROM activity_jobs j
         WHERE j.asset_id = a.id AND j.status IN ('queued', 'running')
       )`
  );
  for (const row of stuck) {
    await pool.query(
      "UPDATE activity_assets SET status = 'uploaded', status_note = ? WHERE id = ? AND status = 'processing'",
      ['处理被中断，等待重试', row.id]
    );
  }
  return { requeued, failed };
}

export function assetDir(filesDir, activityId) {
  return path.join(filesDir, 'activities', String(activityId));
}

export function createActivityWorker(pool, { filesDir = process.env.FILES_DIR || '/data/files', intervalMs = 3000 } = {}) {
  let timer = null;
  let busy = false;
  let stopped = false;

  async function claim() {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query(
        "SELECT * FROM activity_jobs WHERE status = 'queued' ORDER BY id LIMIT 1 FOR UPDATE"
      );
      if (!rows.length) {
        await conn.rollback();
        return null;
      }
      const job = rows[0];
      await conn.query("UPDATE activity_jobs SET status = 'running', started_at = NOW(), attempts = attempts + 1 WHERE id = ?", [job.id]);
      await conn.commit();
      return job;
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  }

  async function setStep(job, step) {
    await pool.query('UPDATE activity_jobs SET result = ? WHERE id = ?', [JSON.stringify({ step }), job.id]).catch(() => {});
  }

  async function finish(job, result) {
    await pool.query("UPDATE activity_jobs SET status = 'done', finished_at = NOW(), result = ? WHERE id = ?", [
      JSON.stringify(result ?? {}),
      job.id,
    ]);
  }

  async function fail(job, error) {
    const msg = String(error?.message || error || '未知错误').slice(0, 480);
    if ((job.attempts || 1) >= MAX_ATTEMPTS || error?.noRetry) {
      await pool.query("UPDATE activity_jobs SET status = 'failed', finished_at = NOW(), error = ? WHERE id = ?", [msg, job.id]);
      if (job.asset_id) {
        // 图片理解失败不影响素材本身可用：标为就绪 + 备注，避免因为 AI 挂了把照片判死
        if (job.kind === 'image_describe') {
          await pool.query("UPDATE activity_assets SET status = 'ready', status_note = ? WHERE id = ?", [
            `图片识别失败：${msg}`.slice(0, 250),
            job.asset_id,
          ]);
        } else {
          await pool.query("UPDATE activity_assets SET status = 'failed', status_note = ? WHERE id = ?", [msg.slice(0, 250), job.asset_id]);
        }
      }
    } else {
      await pool.query("UPDATE activity_jobs SET status = 'queued', error = ? WHERE id = ?", [msg, job.id]);
    }
  }

  async function loadAsset(activityId, assetId) {
    const [rows] = await pool.query('SELECT * FROM activity_assets WHERE id = ? AND activity_id = ?', [assetId, activityId]);
    return rows[0] || null;
  }

  async function saveTranscript(assetId, { text, segments, engine }) {
    await pool.query(
      `INSERT INTO asset_transcripts (asset_id, text, segments, engine) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE text = VALUES(text), segments = VALUES(segments), engine = VALUES(engine)`,
      [assetId, text, JSON.stringify(segments || []), engine || null]
    );
  }

  /** 长音频切片转写：每片单独识别，再按切片起点回填时间轴 */
  async function transcribeLong(file, tmpDir) {
    const cfg = aiConfig();
    const parts = await sliceAudio(file, path.join(tmpDir, 'slice'), 600);
    const all = [];
    let text = '';
    for (const part of parts) {
      const r = await transcribeFile(part.file);
      if (r.skipped) return r;
      text += (text ? '\n' : '') + r.text;
      for (const s of r.segments || []) {
        all.push({ start: Math.round((s.start + part.offset) * 100) / 100, end: Math.round((s.end + part.offset) * 100) / 100, text: s.text });
      }
    }
    return { text, segments: all, engine: cfg.asrModel };
  }

  async function handleImage(job, asset) {
    const cfg = aiConfig();
    if (!cfg.vision) {
      await pool.query("UPDATE activity_assets SET status = 'ready', status_note = ? WHERE id = ?", ['未配置视觉模型，仅保存原图', asset.id]);
      return { skipped: true };
    }
    const file = path.join(assetDir(filesDir, asset.activity_id), asset.stored_name);
    const r = await describeImage(file, asset.mime);
    if (r.skipped) {
      await pool.query("UPDATE activity_assets SET status = 'ready', status_note = ? WHERE id = ?", [r.reason || null, asset.id]);
      return { skipped: true };
    }
    const p = r.parsed || {};
    await pool.query('UPDATE activity_assets SET status = ?, status_note = NULL, ai_text = ?, ai_json = ? WHERE id = ?', [
      'ready',
      String(p.caption || '').slice(0, 1000) || null,
      JSON.stringify(p),
      asset.id,
    ]);
    return { model: r.model, tokens: r.tokens, cost: r.cost };
  }

  async function keepCompressedAudio(asset, compactName) {
    const dir = assetDir(filesDir, asset.activity_id);
    const adopted = await adoptSmallerFile(dir, asset.stored_name, compactName);
    if (!adopted.replaced) return adopted;
    await pool.query('UPDATE activity_assets SET stored_name = ?, mime = ?, size = ? WHERE id = ?', [
      adopted.name,
      'audio/mpeg',
      adopted.size,
      asset.id,
    ]);
    return adopted;
  }

  async function handleAudio(job, asset, tmpDir) {
    const dir = assetDir(filesDir, asset.activity_id);
    const input = path.join(dir, asset.stored_name);
    const compactName = `c_${path.parse(asset.stored_name).name}.mp3`;
    await setStep(job, '压缩音轨');
    const audio = path.join(dir, compactName);
    await toAudio(input, audio);
    await setStep(job, '语音转写');
    const r = await transcribeLong(audio, tmpDir);
    const adopted = await keepCompressedAudio(asset, compactName);
    const kept = path.join(dir, adopted.name);
    if (r.skipped) {
      // ASR 未配置/不可用：压缩已完成，素材标记 ready 并说明原因，时长照常回填
      const info = await probe(kept);
      await pool.query("UPDATE activity_assets SET status = 'ready', status_note = ?, duration = COALESCE(?, duration) WHERE id = ?", [
        r.reason || null,
        info?.duration ?? null,
        asset.id,
      ]);
      return { skipped: true, compressed: adopted.replaced, size: adopted.size };
    }
    await saveTranscript(asset.id, r);
    const info = await probe(kept);
    await pool.query("UPDATE activity_assets SET status = 'ready', status_note = NULL, ai_text = ?, duration = COALESCE(?, duration) WHERE id = ?", [
      String(r.text || '').slice(0, 20000) || null,
      info?.duration ?? null,
      asset.id,
    ]);
    return { chars: (r.text || '').length, engine: r.engine, compressed: adopted.replaced, size: adopted.size };
  }

  async function handleVideo(job, asset, tmpDir) {
    const dir = assetDir(filesDir, asset.activity_id);
    const input = path.join(dir, asset.stored_name);
    const base = path.parse(asset.stored_name).name;

    await setStep(job, '生成 720p 播放版');
    const playbackName = `p_${base}.mp4`;
    const playback = path.join(dir, playbackName);
    if (!fs.existsSync(playback)) await toPlayback(input, playback);
    await pool.query('UPDATE activity_assets SET playback_name = ? WHERE id = ?', [playbackName, asset.id]);

    await setStep(job, '抽取封面');
    const posterName = `t_${base}.jpg`;
    try {
      await videoPoster(input, path.join(dir, posterName));
      await pool.query('UPDATE activity_assets SET thumb_name = ? WHERE id = ?', [posterName, asset.id]);
    } catch {
      // 封面失败不影响主流程
    }

    await setStep(job, '抽取音轨');
    const audio = path.join(tmpDir, 'audio.mp3');
    await toAudio(input, audio);

    await setStep(job, '语音转写');
    const r = await transcribeLong(audio, tmpDir);
    await setStep(job, '去掉较大的视频文件');
    const adopted = await adoptSmallerFile(dir, asset.stored_name, playbackName);
    const keptName = adopted.name;
    if (adopted.replaced) {
      await pool.query('UPDATE activity_assets SET stored_name = ?, mime = ?, size = ?, playback_name = ? WHERE id = ?', [
        playbackName,
        'video/mp4',
        adopted.size,
        playbackName,
        asset.id,
      ]);
    } else {
      await pool.query('UPDATE activity_assets SET playback_name = NULL, size = ? WHERE id = ?', [adopted.size, asset.id]);
    }
    const info = await probe(path.join(dir, keptName));
    if (r.skipped) {
      await pool.query("UPDATE activity_assets SET status = 'ready', status_note = ?, duration = COALESCE(?, duration) WHERE id = ?", [
        r.reason || null,
        info?.duration ?? null,
        asset.id,
      ]);
      return { skipped: true, transcoded: true, compressed: adopted.replaced, size: adopted.size };
    }
    await saveTranscript(asset.id, r);
    await pool.query("UPDATE activity_assets SET status = 'ready', status_note = NULL, ai_text = ?, duration = COALESCE(?, duration) WHERE id = ?", [
      String(r.text || '').slice(0, 20000) || null,
      info?.duration ?? null,
      asset.id,
    ]);
    return { chars: (r.text || '').length, transcoded: true, compressed: adopted.replaced, duration: info?.duration ?? null, size: adopted.size };
  }

  async function handleSummary(job) {
    const payload = safeJson(job.payload, {}) || {};
    const activityId = job.activity_id;
    const [rows] = await pool.query('SELECT * FROM activities WHERE id = ? AND deleted_at IS NULL', [activityId]);
    const activity = rows[0];
    if (!activity) throw new Error('活动不存在或已删除');

    let dayLabel = '';
    let dayId = payload.day_id || null;
    if (dayId) {
      const [d] = await pool.query('SELECT * FROM activity_days WHERE id = ? AND activity_id = ?', [dayId, activityId]);
      if (!d.length) dayId = null;
      else dayLabel = d[0].label;
    }

    const [days] = await pool.query(
      'SELECT id, label, highlight FROM activity_days WHERE activity_id = ? ORDER BY day_date, day_index',
      [activityId]
    );
    const materials = await loadActivityMaterials(activityId);
    if (!materials.length) throw new Error('还没有素材，先上传再生成');

    await setStep(job, '抽取文件正文');
    await fillMissingDocText(materials);
    await setStep(job, 'AI 生成内容');
    let content;
    let model = null;
    let tokens = null;
    let cost = null;
    let usedFallback = false;
    const highlights = days.map((day) => ({ label: day.label, text: day.highlight || '' }));
    try {
      const r = await generateDailySummary({ activity, dayLabel, materials, highlights });
      if (r.skipped) throw new Error(r.reason || 'AI 未配置');
      content = r.content;
      model = r.model;
      tokens = r.tokens;
      cost = r.cost;
    } catch (e) {
      // 生成失败或无 key：降级为素材清单骨架，保证流程能走完
      console.warn('[activity-ai] 总结生成降级：', e.message);
      content = fallbackSummary({ activity, dayLabel, materials });
      usedFallback = true;
    }

    const [allAssets] = await pool.query(
      'SELECT id, kind, original_name, ai_text, duration, status FROM activity_assets WHERE activity_id = ?',
      [activityId]
    );
    const assetsById = Object.fromEntries(allAssets.map((a) => [a.id, a]));
    const html = renderArticleHtml({ activity, dayLabel, content, assetsById, mode: 'preview' });

    const [prev] = await pool.query('SELECT COUNT(*) AS n FROM activity_artifacts WHERE activity_id = ? AND kind = ?', [
      activityId,
      dayId ? 'daily_summary' : 'overview',
    ]);
    const [ins] = await pool.query(
      `INSERT INTO activity_artifacts (activity_id, day_id, kind, title, content_json, html, status, prompt, version, model, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
      [
        activityId,
        dayId,
        dayId ? 'daily_summary' : 'overview',
        // 单日总结标题自动带"· 第 N 天（日期）"，多日活动在列表里一眼能分清是哪一天
        (dayLabel && !String(content.title || '').includes(dayLabel)
          ? `${String(content.title || activity.title)} · ${dayLabel}`
          : String(content.title || activity.title)
        ).slice(0, 200),
        JSON.stringify(content),
        html,
        activity.ai_brief || null,
        Number(prev[0]?.n || 0) + 1,
        model,
        payload.user_id || null,
      ]
    );
    await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [model, tokens, cost, job.id]);
    return { artifact_id: ins.insertId, fallback: usedFallback };
  }

  // ---------- 生成物扩展（M1.8）：时间轴宣传页 / 政府汇报 / 媒体宣发文案 ----------

  /** 汇总真实财务台账数据：AI 写叙述时只能照抄，渲染时直接用这份数据 */
  async function handleArtifactGenerate(job) {
    const payload = safeJson(job.payload, {}) || {};
    const kind = String(payload.kind || '');
    if (!['timeline_page', 'gov_report', 'media_summary'].includes(kind)) {
      throw Object.assign(new Error(`未知生成物类型：${kind}`), { noRetry: true });
    }
    const activityId = job.activity_id;
    const [acts] = await pool.query('SELECT * FROM activities WHERE id = ?', [activityId]);
    const activity = acts[0];
    if (!activity) throw Object.assign(new Error('活动不存在'), { noRetry: true });

    const [days] = await pool.query(
      'SELECT * FROM activity_days WHERE activity_id = ? ORDER BY day_date, day_index',
      [activityId]
    );
    const materials = await loadActivityMaterials(activityId);
    await fillMissingDocText(materials);
    const [exps] = await pool.query(
      'SELECT category, amount, paid_at, item FROM activity_expenses WHERE activity_id = ? ORDER BY id',
      [activityId]
    );
    const expense = buildExpenseData(activity, exps);
    const expenseText = exps.length
      ? `共 ${exps.length} 笔、合计 ${expense.total.toFixed(2)} 元${
          expense.budgetTotal != null ? `，预算 ${expense.budgetTotal.toFixed(2)} 元` : ''
        }。分类别：${Object.entries(expense.byCategory)
          .map(([c, v]) => `${c} ${v.toFixed(2)} 元`)
          .join('、')}。`
      : '';
    const [planRows] = await pool.query(
      'SELECT promos FROM activity_plans WHERE activity_id = ? ORDER BY version DESC LIMIT 1',
      [activityId]
    );
    const promos = safeJson(planRows[0]?.promos, {}) || {};
    const [prev] = await pool.query(
      'SELECT COUNT(*) AS n FROM activity_artifacts WHERE activity_id = ? AND kind = ?',
      [activityId, kind]
    );
    const version = Number(prev[0]?.n || 0) + 1;

    async function insertArtifact(title, contentJson, html, model) {
      const [ins] = await pool.query(
        `INSERT INTO activity_artifacts (activity_id, day_id, kind, title, content_json, html, status, version, model, created_by)
         VALUES (?, NULL, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
        [activityId, kind, String(title || activity.title).slice(0, 200), JSON.stringify(contentJson ?? {}), html, version, model, payload.user_id || null]
      );
      return ins.insertId;
    }

    if (kind === 'timeline_page') {
      await setStep(job, '按素材时间整理记录');
      const page = buildTimelinePageData({ activity, days, assets: materials, headline: activity.title });
      const briefs = timelineMaterialBriefs(materials);
      let model = null;
      let tokens = null;
      let cost = null;
      let usedFallback = false;
      let designCss = '';
      if (briefs.length) {
        try {
          await setStep(job, 'AI 通盘整理重点');
          const r = await generateTimelineSummary({
            activity,
            briefs,
            highlights: (days || []).map((day) => ({ label: day.label, text: day.highlight || '' })),
          });
          if (r.skipped) throw new Error(r.reason || 'AI 未配置');
          if (!applyTimelinePlan(page, r.events, materials)) throw new Error('模型没有返回可用的重点');
          designCss = r.design_css || '';
          model = r.model;
          tokens = r.tokens;
          cost = r.cost;
        } catch (e) {
          console.warn('[activity-ai] 时间轴归纳降级：', e.message);
          page.intro = '';
          markTimelineHighlights(page);
          usedFallback = true;
        }
      }
      prependDayHighlights(page, days);
      page.design_css = designCss;
      const html = renderTimelineHtml({ activity, page, mode: 'preview' });
      const events = [...page.days.flatMap((d) => d.events), ...page.looseEvents].map((ev) => ({
        time: ev.time,
        title: ev.title,
        text: ev.text,
        source: ev.source,
        highlight: Boolean(ev.highlight),
        photo_ids: (ev.photos || []).map((p) => p.id),
      }));
      const id = await insertArtifact(
        `${activity.title} · 活动时间轴`,
        { day_count: days.length, event_count: events.length, summarized: Boolean(page.summarized), events, design_css: designCss },
        html,
        model
      );
      await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [model, tokens, cost, job.id]);
      return { artifact_id: id, fallback: usedFallback };
    }

    if (kind === 'gov_report') {
      await setStep(job, 'AI 撰写正式总结');
      let content;
      let model = null;
      let tokens = null;
      let cost = null;
      let usedFallback = false;
      try {
        const r = await generateGovReport({
          activity,
          days,
          materials,
          expenseText,
          highlights: (days || []).map((day) => ({ label: day.label, text: day.highlight || '' })),
        });
        if (r.skipped) throw new Error(r.reason || 'AI 未配置');
        content = r.content;
        model = r.model;
        tokens = r.tokens;
        cost = r.cost;
      } catch (e) {
        console.warn('[activity-ai] 政府汇报生成降级：', e.message);
        content = fallbackGovReport({ activity, days, materials, expenseText, expense });
        usedFallback = true;
      }
      const html = renderGovReportHtml({ activity, content, expense, mode: 'preview' });
      const id = await insertArtifact(`${activity.title} · 汇报总结与财务台账`, content, html, model);
      await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [model, tokens, cost, job.id]);
      return { artifact_id: id, fallback: usedFallback };
    }

    // media_summary
    await setStep(job, 'AI 撰写宣传文案');
    let content;
    let model = null;
    let tokens = null;
    let cost = null;
    let usedFallback = false;
    try {
      const r = await generateMediaSummary({
        activity,
        materials,
        promos,
        highlights: (days || []).map((day) => ({ label: day.label, text: day.highlight || '' })),
      });
      if (r.skipped) throw new Error(r.reason || 'AI 未配置');
      content = r.content;
      model = r.model;
      tokens = r.tokens;
      cost = r.cost;
    } catch (e) {
      console.warn('[activity-ai] 媒体文案生成降级：', e.message);
      content = fallbackMediaSummary({ activity, promos });
      usedFallback = true;
    }
    const html = renderMediaSummaryHtml({ activity, content, mode: 'preview' });
    const id = await insertArtifact(`${activity.title} · 宣传总结文案`, content, html, model);
    await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [model, tokens, cost, job.id]);
    return { artifact_id: id, fallback: usedFallback };
  }

  /**
   * 生成物 AI 调整（M1.11）：基于当前版本按用户指令定向修改，产出新版本（version+1）。
   * 原版本保留不动；调整失败不降级——没有 AI 或输出不合法就如实报错，不生成半成品。
   */
  async function handleArtifactRevise(job) {
    const payload = safeJson(job.payload, {}) || {};
    const instruction = String(payload.instruction || '').trim();
    if (!instruction) throw Object.assign(new Error('修改指令为空'), { noRetry: true });

    const [rows] = await pool.query('SELECT * FROM activity_artifacts WHERE id = ?', [payload.artifact_id]);
    const art = rows[0];
    if (!art || art.activity_id !== job.activity_id) throw Object.assign(new Error('生成物不存在'), { noRetry: true });
    const source = safeJson(art.content_json, null);
    if (!source) throw Object.assign(new Error('原内容为空，无法调整'), { noRetry: true });

    const [acts] = await pool.query('SELECT * FROM activities WHERE id = ?', [job.activity_id]);
    const activity = acts[0];
    if (!activity) throw Object.assign(new Error('活动不存在'), { noRetry: true });

    await setStep(job, 'AI 按指令调整');
    const r = await reviseArtifact({ kind: art.kind, content: source, instruction, activity });
    if (r.skipped) throw new Error(r.reason || 'AI 未配置');
    const content = r.content;

    // 重渲染预览 HTML（与首次生成同一套模板）
    let html;
    if (art.kind === 'gov_report') {
      const [exps] = await pool.query('SELECT category, amount, paid_at FROM activity_expenses WHERE activity_id = ? ORDER BY id', [
        job.activity_id,
      ]);
      const expense = buildExpenseData(activity, exps);
      html = renderGovReportHtml({ activity, content, expense, mode: 'preview' });
    } else if (art.kind === 'media_summary') {
      html = renderMediaSummaryHtml({ activity, content, mode: 'preview' });
    } else {
      // overview / daily_summary
      let dayLabel = '';
      if (art.day_id) {
        const [d] = await pool.query('SELECT label FROM activity_days WHERE id = ? AND activity_id = ?', [art.day_id, job.activity_id]);
        dayLabel = d[0]?.label || '';
      }
      const [allAssets] = await pool.query('SELECT id, kind FROM activity_assets WHERE activity_id = ?', [job.activity_id]);
      const assetsById = Object.fromEntries(allAssets.map((a) => [a.id, a]));
      html = renderArticleHtml({ activity, dayLabel, content, assetsById, mode: 'preview' });
    }

    // AI 改写后的 title 可能丢掉日期后缀：有 day_id 时补回，保证列表里分得清是哪一天
    let revDayLabel = '';
    if (art.day_id) {
      const [d] = await pool.query('SELECT label FROM activity_days WHERE id = ?', [art.day_id]);
      revDayLabel = d[0]?.label || '';
    }
    const baseTitle = String(content.title || art.title);
    const finalTitle = (revDayLabel && !baseTitle.includes(revDayLabel) ? `${baseTitle} · ${revDayLabel}` : baseTitle).slice(0, 200);
    const [prev] = await pool.query(
      'SELECT COALESCE(MAX(version), 0) AS n FROM activity_artifacts WHERE activity_id = ? AND kind = ?',
      [job.activity_id, art.kind]
    );
    const version = Number(prev[0]?.n || 0) + 1;
    const [ins] = await pool.query(
      `INSERT INTO activity_artifacts (activity_id, day_id, kind, title, content_json, html, status, prompt, version, model, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
      [
        job.activity_id,
        art.day_id,
        art.kind,
        finalTitle,
        JSON.stringify(content),
        html,
        instruction.slice(0, 500),
        version,
        r.model,
        payload.user_id || null,
      ]
    );
    await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [r.model, r.tokens, r.cost, job.id]);
    return { artifact_id: ins.insertId, source_artifact_id: art.id, instruction };
  }

  // ---------- 策划（M1.6） ----------

  /** 把政策文件的正文抽出来并落到素材上（doc 进 ai_text，图片进 ai_json.policy_text） */
  async function extractAssetPolicyText(asset) {
    const file = path.join(assetDir(filesDir, asset.activity_id), asset.stored_name);
    const kind = policyKind(asset.original_name, asset.mime);

    if (kind === 'image') {
      const r = await readImageText(file, asset.mime);
      if (r.skipped) return { asset_id: asset.id, chars: 0, note: r.reason || '未能识别' };
      const text = String(r.text || '').slice(0, 60000);
      const prev = safeJson(asset.ai_json, {}) || {};
      await pool.query('UPDATE activity_assets SET ai_json = ? WHERE id = ?', [
        JSON.stringify({ ...prev, policy_text: text, policy_chars: text.length, policy_engine: r.model || 'vision' }),
        asset.id,
      ]);
      return { asset_id: asset.id, chars: text.length, engine: r.model || 'vision', ok: text.length > 0 };
    }

    const r = await extractDocText({ filePath: file, name: asset.original_name, mime: asset.mime });
    if (!r.chars) return { asset_id: asset.id, chars: 0, note: r.note || '没抽到文字' };
    const prev = safeJson(asset.ai_json, {}) || {};
    await pool.query('UPDATE activity_assets SET ai_text = ?, ai_json = ?, status = ? WHERE id = ?', [
      r.text.slice(0, 60000),
      JSON.stringify({ ...prev, policy_chars: r.chars, policy_engine: r.engine, policy_pages: r.pages || null }),
      'ready',
      asset.id,
    ]);
    return { asset_id: asset.id, chars: r.chars, engine: r.engine, ok: true };
  }

  /** 上传的 Word/PDF/文本：抽出正文落到 ai_text，时间轴和总结才能用到 */
  async function handleDocExtract(job, asset) {
    await setStep(job, '抽取文件正文');
    const r = await extractAssetPolicyText(asset);
    if (!r.ok) {
      await pool.query("UPDATE activity_assets SET status = 'ready', status_note = ? WHERE id = ?", [
        String(r.note || '没抽到文字').slice(0, 250),
        asset.id,
      ]);
    }
    return r;
  }

  /** 一场活动的全部上传资料，总结、宣传文案、政府汇报和时间轴共用 */
  async function loadActivityMaterials(activityId) {
    const [rows] = await pool.query(
      `SELECT a.id, a.kind, a.original_name, a.note, a.ai_text, a.duration, a.status, a.day_id,
              a.captured_at, a.created_at, d.label AS day_label, t.text AS transcript, t.segments
       FROM activity_assets a
       LEFT JOIN asset_transcripts t ON t.asset_id = a.id
       LEFT JOIN activity_days d ON d.id = a.day_id
       WHERE a.activity_id = ?
       ORDER BY COALESCE(a.captured_at, a.created_at), a.id`,
      [activityId]
    );
    return rows;
  }

  /** 生成前补抽还没有正文的文档，已上传但当时没抽取的文件也能进总结和时间轴 */
  async function fillMissingDocText(materials) {
    for (const material of materials || []) {
      if (material.kind !== 'doc') continue;
      if (String(material.ai_text || material.transcript || '').trim()) continue;
      const [rows] = await pool.query('SELECT * FROM activity_assets WHERE id = ?', [material.id]);
      const asset = rows[0];
      if (!asset) continue;
      const r = await extractAssetPolicyText(asset);
      if (!r.ok) continue;
      const [again] = await pool.query('SELECT ai_text FROM activity_assets WHERE id = ?', [material.id]);
      material.ai_text = again[0]?.ai_text || '';
    }
  }

  /** 取一份素材里已抽出的政策正文 */
  function assetPolicyText(asset) {
    const js = safeJson(asset.ai_json, {}) || {};
    return String(js.policy_text || (asset.kind === 'image' ? '' : asset.ai_text) || '').trim();
  }

  async function latestPlan(activityId) {
    const [rows] = await pool.query('SELECT * FROM activity_plans WHERE activity_id = ? ORDER BY version DESC LIMIT 1', [activityId]);
    return rows[0] || null;
  }

  /** 生成/覆盖方案：最新一版已有正文时自动开新版本，保证旧稿不被冲掉 */
  async function writePlan(activityId, { plan, digest, model, userId }) {
    const latest = await latestPlan(activityId);
    const hasContent = latest
      ? normalizeSections(safeJson(latest.sections, [])).some((s) => s.content.trim())
      : false;
    const sections = normalizeSections(plan.sections);
    let saved;
    if (!latest) {
      const [ins] = await pool.query(
        `INSERT INTO activity_plans (activity_id, version, title, sections, digest, promos, sources, status, model, created_by)
         VALUES (?, 1, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        [
          activityId,
          plan.title || '',
          JSON.stringify(sections),
          digest ? JSON.stringify(digest) : null,
          JSON.stringify(normalizePromos({})),
          JSON.stringify(plan.sources || []),
          model || null,
          userId || null,
        ]
      );
      saved = { plan_id: ins.insertId, version: 1, new_version: true };
    } else if (hasContent) {
      const version = Number(latest.version) + 1;
      const [ins] = await pool.query(
        `INSERT INTO activity_plans (activity_id, version, title, sections, digest, promos, sources, status, model, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        [
          activityId,
          version,
          plan.title || latest.title,
          JSON.stringify(sections),
          JSON.stringify(digest || safeJson(latest.digest, {}) || {}),
          JSON.stringify(safeJson(latest.promos, {}) || {}),
          JSON.stringify(plan.sources || safeJson(latest.sources, []) || []),
          model || null,
          userId || null,
        ]
      );
      saved = { plan_id: ins.insertId, version, new_version: true };
    } else {
      await pool.query('UPDATE activity_plans SET title = ?, sections = ?, digest = ?, model = ? WHERE id = ?', [
        plan.title || latest.title,
        JSON.stringify(sections),
        JSON.stringify(digest || safeJson(latest.digest, {}) || {}),
        model || null,
        latest.id,
      ]);
      saved = { plan_id: latest.id, version: Number(latest.version), new_version: false };
    }
    try {
      await applyPlanBudget(pool, activityId, sections);
    } catch (e) {
      console.warn('[activity-ai] 预算引用失败：', e.message);
    }
    return saved;
  }

  async function loadActivityById(activityId) {
    const [rows] = await pool.query('SELECT * FROM activities WHERE id = ? AND deleted_at IS NULL', [activityId]);
    return rows[0] || null;
  }

  /** 可安排人员名单：直接来自活动上登记的姓名（staff_names），不要求有系统账号 */
  function loadStaffRoster(activity) {
    const names = String(activity?.staff_names || '')
      .split(/[、,，;；/\n\r\t ]+/)
      .map((n) => n.trim())
      .filter(Boolean);
    return buildStaffRoster({ names });
  }

  async function handlePolicyExtract(job) {
    const payload = safeJson(job.payload, {}) || {};
    const activity = await loadActivityById(job.activity_id);
    if (!activity) throw new Error('活动不存在或已删除');
    const ids = Array.isArray(payload.asset_ids) ? payload.asset_ids.map(Number).filter(Boolean).slice(0, 10) : [];
    if (!ids.length) throw new Error('请先选择要作为依据的文件');

    const [assets] = await pool.query(
      `SELECT * FROM activity_assets WHERE activity_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
      [job.activity_id, ...ids]
    );

    const results = [];
    for (const asset of assets) {
      await setStep(job, `读取 ${asset.original_name}`);
      results.push({ ...(await extractAssetPolicyText(asset)), name: asset.original_name });
    }

    const usable = results.filter((r) => r.chars > 0);
    if (!usable.length) {
      const why = results.map((r) => `${r.name}：${r.note || '没抽到文字'}`).join('；');
      // 抽不出字重试也没用（扫描件要先配视觉模型），直接失败并说清原因
      throw Object.assign(new Error(why || '这些文件里没抽到可用文字'), { noRetry: true });
    }

    const [fresh] = await pool.query(
      `SELECT * FROM activity_assets WHERE activity_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
      [job.activity_id, ...ids]
    );
    const docs = fresh
      .map((a) => ({ name: a.original_name, text: assetPolicyText(a) }))
      .filter((d) => isUsableText(d.text, 60));

    await setStep(job, '提炼政策口径');
    let points = [];
    let model = null;
    let skipped = false;
    try {
      const r = await extractPolicyPoints({ activity, docs });
      if (r.skipped) skipped = true;
      else {
        points = normalizePointList(r.points);
        model = r.model;
      }
    } catch (e) {
      console.warn('[activity-ai] 政策要点提炼失败：', e.message);
    }

    const digest = {
      points,
      chars: docs.reduce((n, d) => n + d.text.length, 0),
      model,
      skipped,
      at: new Date().toISOString(),
    };

    const latest = await latestPlan(job.activity_id);
    if (latest) {
      await pool.query('UPDATE activity_plans SET digest = ? WHERE id = ?', [JSON.stringify(digest), latest.id]);
    } else {
      await pool.query(
        `INSERT INTO activity_plans (activity_id, version, title, sections, digest, promos, sources, status, created_by)
         VALUES (?, 1, ?, ?, ?, ?, ?, 'draft', ?)`,
        [
          job.activity_id,
          `${activity.title}策划方案`,
          JSON.stringify(normalizeSections([])),
          JSON.stringify(digest),
          JSON.stringify(normalizePromos({})),
          JSON.stringify([]),
          payload.user_id || null,
        ]
      );
    }

    return { files: results, points: points.length, skipped, model };
  }

  async function handlePlanGenerate(job) {
    const payload = safeJson(job.payload, {}) || {};
    const activity = await loadActivityById(job.activity_id);
    if (!activity) throw new Error('活动不存在或已删除');
    const latest = await latestPlan(job.activity_id);
    const digest = safeJson(latest?.digest, {}) || {};
    const staff = loadStaffRoster(activity);

    await setStep(job, '生成方案');
    let plan;
    let model = null;
    let usedFallback = false;
    try {
      const r = await generateActivityPlan({
        activity,
        digest,
        dictate: payload.dictate || '',
        brief: payload.brief || '',
        sectionList: PLAN_SECTIONS,
        staff,
      });
      if (r.skipped) throw new Error(r.reason || 'AI 未配置');
      plan = normalizePlan(r.raw, activity);
      model = r.model;

      // 分工与物料：走独立的"岗位分配"请求，代码按名单白名单渲染，杜绝模型编人名
      try {
        const asg = await assignStaff({
          activity,
          staff,
          digest,
          dictate: payload.dictate || '',
          brief: payload.brief || '',
        });
        if (!asg.skipped) {
          const staffing = renderStaffing({ assignments: asg.assignments, materials: asg.materials, roster: asg.names });
          if (staffing) {
            plan.sections = plan.sections.map((s) => (s.key === 'staffing' ? { ...s, content: staffing.slice(0, 4000) } : s));
            if (!model) model = asg.model;
          }
        }
      } catch (e) {
        console.warn('[activity-ai] 分工分配失败，保留整篇生成的结果：', e.message);
      }

      // 小模型整篇输出经常偷懒（大片段落只剩"待确认"），逐段补写一遍
      if (aiConfig().text) {
        const thin = plan.sections.filter((s) => realLength(String(s.content || '')) < 15);
        if (thin.length) await setStep(job, `补写 ${thin.length} 个空段`);
        for (const s of thin) {
          const meta = PLAN_SECTIONS.find((m) => m.key === s.key);
          if (!meta) continue;
          try {
            const one = await draftPlanSection({
              activity,
              digest,
              dictate: payload.dictate || '',
              brief: payload.brief || '',
              sectionMeta: meta,
              staff,
            });
            if (!one.skipped && realLength(String(one.content || '')) > realLength(String(s.content || ''))) {
              s.content = String(one.content).slice(0, 4000);
              if (!model) model = one.model;
            }
          } catch (e) {
            console.warn(`[activity-ai] 段落补写失败（${s.key}）：`, e.message);
          }
        }
      }
    } catch (e) {
      console.warn('[activity-ai] 方案生成降级：', e.message);
      plan = fallbackPlan(activity, digest, staff);
      usedFallback = true;
    }

    const sources = (safeJson(latest?.sources, []) || []).slice(0, 10);
    const saved = await writePlan(job.activity_id, {
      plan: { ...plan, sources },
      digest,
      model,
      userId: payload.user_id,
    });
    await pool.query('UPDATE activity_jobs SET model = ? WHERE id = ?', [model, job.id]);
    return { ...saved, fallback: usedFallback, sections: plan.sections.map((s) => s.key) };
  }

  async function handlePlanPolish(job) {
    const payload = safeJson(job.payload, {}) || {};
    const activity = await loadActivityById(job.activity_id);
    if (!activity) throw new Error('活动不存在或已删除');
    const key = String(payload.section_key || '');
    const meta = PLAN_SECTIONS.find((s) => s.key === key);
    if (!meta) throw new Error('未知段落');
    const content = String(payload.content || '').trim().slice(0, 4000);
    if (!content) throw new Error('这一段还是空的，先写两句再让 AI 改');

    const latest = await latestPlan(job.activity_id);
    const digest = safeJson(latest?.digest, {}) || {};
    const staff = loadStaffRoster(activity);

    const r = await polishPlanSection({ activity, label: meta.label, content, action: payload.action, digest, staff });
    if (r.skipped) throw new Error(r.reason || 'AI 未配置');
    await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [r.model, r.tokens, r.cost, job.id]);
    return { section_key: key, action: payload.action || 'polish', content: r.content };
  }

  async function handlePromoGenerate(job) {
    const activity = await loadActivityById(job.activity_id);
    if (!activity) throw new Error('活动不存在或已删除');
    const latest = await latestPlan(job.activity_id);
    if (!latest) throw new Error('先写方案，再生成对外文案');
    const plan = {
      title: latest.title,
      sections: normalizeSections(safeJson(latest.sections, [])),
    };
    const digest = safeJson(latest.digest, {}) || {};

    const r = await generatePromos({ activity, plan, digest });
    if (r.skipped) throw new Error(r.reason || 'AI 未配置');
    const promos = normalizePromos(r.promos);
    if (!Object.values(promos).some((t) => t.trim())) {
      console.warn('[activity-ai] 对外文案：三种都没解析出来，原始输出前 300 字：', String(r.content || JSON.stringify(r.promos) || '').slice(0, 300));
    }
    // 生成结果落库到最新方案行：前端轮询只在文案页签挂载时进行，
    // 不落库的话用户切走再回来，生成的内容就丢了
    await pool.query('UPDATE activity_plans SET promos = ? WHERE id = ?', [JSON.stringify(promos), latest.id]);
    await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [r.model, r.tokens, r.cost, job.id]);
    return { promos };
  }

  /**
   * 对外文案单块 AI 调整（M1.11）：基于前端当前草稿的指定块按指令修改。
   * 结果只放 job.result 由前端合并进草稿（用户点保存才落库），
   * 不直接写 plan.promos，避免覆盖用户没保存的其他修改。
   */
  async function handlePromosRevise(job) {
    const payload = safeJson(job.payload, {}) || {};
    const block = String(payload.block || '');
    const instruction = String(payload.instruction || '').trim();
    if (!PROMOS_BLOCKS.includes(block)) throw Object.assign(new Error('文案块不合法'), { noRetry: true });
    if (!instruction) throw Object.assign(new Error('修改指令为空'), { noRetry: true });
    const activity = await loadActivityById(job.activity_id);
    if (!activity) throw new Error('活动不存在或已删除');
    const base = safeJson(payload.base, {}) || {};
    await setStep(job, 'AI 按指令调整文案');
    const r = await revisePromos({ block, base, instruction, activity });
    if (r.skipped) throw new Error(r.reason || 'AI 未配置');
    await pool.query('UPDATE activity_jobs SET model = ?, tokens = ?, cost = ? WHERE id = ?', [r.model, r.tokens, r.cost, job.id]);
    return { block, value: r.value, instruction };
  }

  async function handle(job) {
    const payload = safeJson(job.payload, {}) || {};
    if (job.kind === 'summary_generate') return handleSummary(job);
  if (job.kind === 'artifact_generate') return handleArtifactGenerate(job);
    if (job.kind === 'artifact_revise') return handleArtifactRevise(job);
    if (job.kind === 'policy_extract') return handlePolicyExtract(job);
    if (job.kind === 'plan_generate') return handlePlanGenerate(job);
    if (job.kind === 'plan_polish') return handlePlanPolish(job);
    if (job.kind === 'promo_generate') return handlePromoGenerate(job);
    if (job.kind === 'promo_revise') return handlePromosRevise(job);

    const asset = await loadAsset(job.activity_id, job.asset_id);
    if (!asset) throw new Error('素材不存在');
    await pool.query("UPDATE activity_assets SET status = 'processing', status_note = NULL WHERE id = ?", [asset.id]);

    const tmpDir = path.join(assetDir(filesDir, job.activity_id), 'tmp', `job-${job.id}`);
    await fsp.mkdir(tmpDir, { recursive: true });
    try {
      if (job.kind === 'image_describe') return await handleImage(job, asset);
      if (job.kind === 'audio_transcribe') return await handleAudio(job, asset, tmpDir);
      if (job.kind === 'video_prepare') return await handleVideo(job, asset, tmpDir);
      if (job.kind === 'doc_extract') return await handleDocExtract(job, asset);
      throw new Error(`未知任务类型：${job.kind}`);
    } finally {
      await rmQuiet(tmpDir);
    }
  }

  async function tick() {
    const job = await claim();
    if (!job) return false;
    try {
      const result = await handle(job);
      await finish(job, result);
    } catch (e) {
      console.error('[activity-ai] 任务失败', job.kind, job.id, e.message);
      await fail(job, e);
    }
    return true;
  }

  /** 已经同时存着原件和压缩版的图片、视频，启动时只留更小的那份 */
  async function compactRedundantMasters() {
    const [rows] = await pool.query(
      `SELECT id, activity_id, kind, stored_name, playback_name
       FROM activity_assets
       WHERE playback_name IS NOT NULL AND playback_name <> stored_name AND kind IN ('image','video')`
    );
    for (const row of rows) {
      const dir = assetDir(filesDir, row.activity_id);
      try {
        const adopted = await adoptSmallerFile(dir, row.stored_name, row.playback_name);
        if (adopted.replaced) {
          await pool.query('UPDATE activity_assets SET stored_name = ?, mime = ?, size = ?, playback_name = ? WHERE id = ?', [
            adopted.name,
            row.kind === 'image' ? 'image/jpeg' : 'video/mp4',
            adopted.size,
            adopted.name,
            row.id,
          ]);
        } else {
          await pool.query('UPDATE activity_assets SET playback_name = NULL, size = ? WHERE id = ?', [adopted.size, row.id]);
        }
      } catch (e) {
        console.warn('[activity-ai] 压缩去重跳过', row.id, e.message);
      }
    }
  }

  async function loop() {
    if (busy || stopped) return;
    busy = true;
    try {
      // 一次最多连做 3 个任务，避免长时间占用事件循环
      for (let i = 0; i < 3; i++) {
        const worked = await tick();
        if (!worked) break;
      }
    } catch (e) {
      console.error('[activity-ai] worker 异常', e.message);
    } finally {
      busy = false;
    }
  }

  return {
    start() {
      if (timer) return;
      stopped = false;
      timer = setInterval(loop, intervalMs);
      timer.unref?.();
      compactRedundantMasters().catch((e) => console.warn('[activity-ai] 启动时压缩去重失败', e.message));
      loop();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** 单测/手动排空用 */
    async runOnce() {
      return tick();
    },
  };
}
