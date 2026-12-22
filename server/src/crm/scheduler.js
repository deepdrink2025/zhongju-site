/** API 只提交任务。定时触发、消费和清扫均在 worker 中运行。 */
import { withTransaction } from '../activities/access.js';
import { aiConfig, chat } from '../activities/ai.js';
import { reviewReasons, shouldAutoPublish } from './fetch.js';
import { recordSource } from './sources.js';
import { duplicateDemand, lockCompany, sweepExpired } from './leads.js';
import { optimizeRetrievePrompt, retrievalDeps, runRetrieval } from './retrieve.js';
import { previousReviews } from './review.js';
import { candidateItem } from './candidates.js';
import { shanghaiParts } from './rules.js';

const error = (status, message) => Object.assign(new Error(message), { status });
const enabled = () => !['0', 'false'].includes(process.env.CRM_FETCH_ENABLED);
const queueLock = db => db.query('SELECT id FROM crm_rules WHERE id=1 FOR UPDATE');

export async function releaseInterruptedRuns(db) {
  const [result] = await db.query(
    `UPDATE crm_fetch_runs SET status='failed', error='任务心跳中断，请重新提交', finished_at=NOW(), prompt_input=NULL, briefing=NULL
     WHERE status='running' AND COALESCE(heartbeat_at, started_at) < DATE_SUB(NOW(), INTERVAL 5 MINUTE)`
  );
  return result.affectedRows;
}

export async function runProfile(pool, profileId, trigger = 'manual', requestedBy = null) {
  return enqueue(pool, { profileId, trigger, requestedBy });
}

export async function queuePrompt(pool, requestedBy, input) {
  return enqueue(pool, { profileId: 0, trigger: 'manual', requestedBy, input });
}

// 只在队列状态切换时短暂串行，网络请求期间不占用连接。
async function enqueue(pool, { profileId, trigger, requestedBy, input }) {
  if (!enabled()) throw error(503, '客户检索已关闭');
  return withTransaction(pool, async db => {
    await queueLock(db);
    const now = shanghaiParts();
    const today = new Date(now.day + 'T00:00:00+08:00');
    // 隐藏的记录仍参与当日成功判定、失败退避和总配额统计。
    if (profileId) {
      const [[profile]] = await db.query('SELECT * FROM crm_profiles WHERE id=? FOR UPDATE', [profileId]);
      if (!profile) throw error(404, '检索方案不存在');
      if (trigger === 'schedule') {
        const time = String(now.hour).padStart(2, '0') + ':' + String(now.minute).padStart(2, '0');
        if (!profile.enabled || profile.run_time > time) return null;
        const [[daily]] = await db.query(
          `SELECT COUNT(*) AS n, SUM(status='done') AS done,
           MAX(finished_at) > DATE_SUB(NOW(), INTERVAL 30 MINUTE) AS recent
           FROM crm_fetch_runs WHERE profile_id=? AND started_at >= ?`, [profileId, today]);
        if (daily.done > 0 || daily.recent || daily.n >= 3) return null;
      }
    }
    const [[existing]] = await db.query(
      `SELECT id FROM crm_fetch_runs WHERE profile_id=? AND status IN ('queued','running')
       AND (profile_id<>0 OR requested_by=?) LIMIT 1`, [profileId, requestedBy]);
    if (existing) {
      if (trigger === 'schedule') return null;
      throw error(409, '该任务已经排队或正在执行');
    }
    const limit = Number(process.env.CRM_DAILY_RUN_LIMIT || 0);
    if (limit > 0) {
      const [[usage]] = await db.query('SELECT COUNT(*) AS n FROM crm_fetch_runs WHERE started_at>=?', [today]);
      if (usage.n >= limit) throw error(429, '已达到今日客户检索任务上限');
    }
    const [ins] = await db.query(
      `INSERT INTO crm_fetch_runs (profile_id, trigger_type, status, requested_by, prompt_input)
       VALUES (?, ?, 'queued', ?, ?)`, [profileId, trigger, requestedBy, input ? JSON.stringify(input) : null]);
    return { id: ins.insertId, profile_id: profileId, status: 'queued' };
  });
}

async function takeNext(pool) {
  return withTransaction(pool, async db => {
    await queueLock(db);
    await releaseInterruptedRuns(db);
    const [[running]] = await db.query("SELECT id FROM crm_fetch_runs WHERE status='running' LIMIT 1");
    if (running) return null;
    const [[row]] = await db.query("SELECT * FROM crm_fetch_runs WHERE status='queued' ORDER BY id LIMIT 1 FOR UPDATE");
    if (!row) return null;
    await db.query("UPDATE crm_fetch_runs SET status='running', heartbeat_at=NOW() WHERE id=?", [row.id]);
    return row;
  });
}

async function saveLead(db, lead, profile, seen) {
  const hits = await lockCompany(db, lead.company_key);
  const existing = duplicateDemand(hits, lead);
  let id = existing?.id;
  let outcome = 'skipped';
  if (id) {
    if (!seen.has(id)) {
      await db.query('UPDATE crm_leads SET seen_count=seen_count+1, last_seen_at=NOW() WHERE id=?', [id]);
    }
  } else {
    const publish = shouldAutoPublish(lead);
    const review = publish ? null : JSON.stringify({ reasons: reviewReasons(lead), checked_at: new Date().toISOString() });
    const [ins] = await db.query(
      `INSERT INTO crm_leads
       (company, company_key, summary, region, demand_type, contact_name, phone, phone_key, wechat, source_type,
        source_name, source_url, source_url_key, excerpt, confidence, published_at, status, intermediary, priority_json, review_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [lead.company, lead.company_key, lead.summary, lead.region || profile.region, lead.demand_type,
        lead.contact_name, lead.phone, lead.phone_key, lead.wechat, profile.name, lead.source_url,
        lead.source_url_key, lead.excerpt, lead.confidence, lead.published_at, publish ? 'pool' : 'review',
        lead.intermediary ? 1 : 0, JSON.stringify(lead.priority), review]);
    id = ins.insertId;
    outcome = publish ? 'inserted' : 'review_count';
  }
  seen.add(id);
  await recordSource(db, id, lead.source_url_key, lead.source_site);
  for (const source of lead.copies || []) await recordSource(db, id, source.url, source.media);
  return outcome;
}

export async function processNextRun(pool, deps) {
  if (!enabled()) return null;
  const run = await takeNext(pool);
  if (!run) return null;
  const heartbeat = setInterval(() => {
    pool.query("UPDATE crm_fetch_runs SET heartbeat_at=NOW() WHERE id=? AND status='running'", [run.id])
      .catch(e => console.error('[crm-heartbeat]', e.message));
  }, 30000);
  heartbeat.unref();
  const stats = { tokens: 0, cost: null, fetched: 0, attempted: 0 };
  const metered = fn => async (...args) => {
    const result = await fn(...args);
    stats.tokens += Number(result.tokens) || 0;
    if (result.cost != null) stats.cost = (stats.cost || 0) + Number(result.cost);
    return result;
  };
  let briefing = '';
  let candidates = null;
  let reviewCache = null;
  // 运行中用 briefing 显示阶段，结束时由最终简报或错误说明覆盖。
  let lastProgress = '';
  async function onProgress({ stage, attempted, fetched, searches }) {
    stats.attempted = attempted;
    stats.fetched = fetched;
    const label = `${stage} · 已搜索 ${searches} 次`;
    const key = [label, attempted, fetched, stats.tokens].join('/');
    if (key === lastProgress) return;
    const [update] = await pool.query(
      "UPDATE crm_fetch_runs SET ?, briefing=?, heartbeat_at=NOW() WHERE id=? AND status='running'",
      [stats, label, run.id]);
    if (!update.affectedRows) throw new Error('检索任务已结束');
    lastProgress = key;
  }
  try {
    if (!deps && !aiConfig().text) throw new Error('未配置文本模型，检索未执行');
    deps ??= retrievalDeps(pool, shanghaiParts().day);
    let profile;
    let leads = [];
    let filtered = 0;
    if (run.profile_id === 0) {
      const input = typeof run.prompt_input === 'string' ? JSON.parse(run.prompt_input) : run.prompt_input;
      briefing = await optimizeRetrievePrompt(input.request_text, { ...input, chatFn: metered(deps.promptChat || chat) });
    } else {
      [[profile]] = await pool.query('SELECT * FROM crm_profiles WHERE id=?', [run.profile_id]);
      if (!profile) throw new Error('检索方案已删除');
      const result = await runRetrieval(profile, {
        previousReviews: () => previousReviews(pool, profile.id), ...deps, chat: metered(deps.chat), onProgress,
      });
      stats.fetched = result.fetched;
      stats.attempted = result.attempted;
      briefing = result.briefing;
      candidates = result.candidates;
      reviewCache = result.reviewCache;
      if (result.failed || result.skipped) throw new Error(result.reason || '检索失败');
      leads = result.leads;
      filtered = result.filtered;
      await onProgress({ stage: '正在保存商机', attempted: stats.attempted, fetched: stats.fetched, searches: result.searches });
    }
    await withTransaction(pool, async db => {
      const [[current]] = await db.query('SELECT status FROM crm_fetch_runs WHERE id=? FOR UPDATE', [run.id]);
      if (current?.status !== 'running') return;
      const counts = { inserted: 0, review_count: 0, skipped: filtered };
      const seen = new Set();
      for (const lead of leads) {
        const outcome = await saveLead(db, lead, profile, seen);
        counts[outcome]++;
        if (outcome === 'skipped') candidates.items.push(candidateItem('duplicate', '与商机库或本批需求重复', {}, lead));
      }
      await db.query(
        `UPDATE crm_fetch_runs SET status='done', ?, ?, briefing=?, candidate_details=?, review_cache=?, prompt_input=NULL, finished_at=NOW() WHERE id=?`,
        [stats, counts, briefing, candidates ? JSON.stringify(candidates) : null, reviewCache ? JSON.stringify(reviewCache) : null, run.id]);
    }, { readCommitted: true });
  } catch (e) {
    if (e.sql) console.error('[crm-fetch]', e.code);
    const message = e.sql ? '线索写入失败，本批次已回滚' : String(e.message || '检索失败').slice(0, 500);
    await pool.query(
      `UPDATE crm_fetch_runs SET status='failed', ?, briefing=?, error=?, candidate_details=?, prompt_input=NULL, finished_at=NOW()
       WHERE id=? AND status='running'`, [stats, briefing, message, candidates ? JSON.stringify(candidates) : null, run.id]);
  } finally {
    clearInterval(heartbeat);
  }
  const [[row]] = await pool.query('SELECT * FROM crm_fetch_runs WHERE id=?', [run.id]);
  return row;
}

async function scheduleDue(pool) {
  if (!enabled() || !aiConfig().text) return;
  const [profiles] = await pool.query('SELECT id FROM crm_profiles WHERE enabled=1 ORDER BY id');
  for (const profile of profiles) {
    try {
      await runProfile(pool, profile.id, 'schedule');
    } catch (e) {
      if (e.status === 429) break;
      if (e.status !== 404) throw e;
    }
  }
}

export function startCrmScheduler(pool) {
  function repeat(fn, ms) {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try { await fn(pool); } catch (e) { console.error('[crm-worker]', e.message); }
      finally { busy = false; }
    };
    void tick();
    return setInterval(tick, ms).unref();
  }
  const timers = [repeat(sweepExpired, 60000), repeat(scheduleDue, 60000), repeat(processNextRun, 3000)];
  return () => timers.forEach(clearInterval);
}
