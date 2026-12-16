/**
 * 每日采集与超时清扫。
 * 到了方案设定的时刻且当天还没有成功记录时自动跑；失败可由管理员手动重跑。
 */
import { DEFAULT_CONFIDENCE_THRESHOLD, readStoredSources, shouldAutoPublish, urlKey } from './fetch.js';
import { resolveRetrievePrompt, retrievalDeps, runRetrieval } from './retrieve.js';
import { normalizeCompany, normalizePhone, shanghaiParts } from './rules.js';
import { sweepExpired } from './router.js';

let timer = null;
let ticking = false;
let activeRunId = 0;

/** 进程重启后，上次没写完的运行中记录不再挡住新的检索。 */
export async function releaseRunsFromPreviousProcess(pool) {
  const [result] = await pool.query(
    `UPDATE crm_fetch_runs
     SET status = 'failed', error = '检索中断，已自动结束', finished_at = IFNULL(finished_at, NOW())
     WHERE status = 'running'`
  );
  return result.affectedRows || 0;
}

/** 同一次进程里超过 90 分钟仍未结束的记录视为中断。正在执行的这一次不处理。 */
export async function releaseInterruptedRuns(pool) {
  const [result] = await pool.query(
    `UPDATE crm_fetch_runs
     SET status = 'failed', error = '检索中断，已自动结束', finished_at = IFNULL(finished_at, NOW())
     WHERE status = 'running' AND started_at < DATE_SUB(NOW(), INTERVAL 90 MINUTE) AND id <> ?`,
    [activeRunId || 0]
  );
  return result.affectedRows || 0;
}

async function insertExtracted(pool, lead, profile, sourceName) {
  const sourceUrlKey = lead.source_url_key || urlKey(lead.source_url);
  const [byUrl] = sourceUrlKey
    ? await pool.query("SELECT id FROM crm_leads WHERE source_url_key = ? AND status <> 'discarded' LIMIT 1", [sourceUrlKey])
    : [[]];
  let existing = byUrl[0];
  if (!existing && lead.company_key && lead.phone_key) {
    const [byPhone] = await pool.query(
      "SELECT id FROM crm_leads WHERE company_key = ? AND phone_key = ? AND status <> 'discarded' LIMIT 1",
      [lead.company_key, lead.phone_key]
    );
    existing = byPhone[0];
  }
  if (existing) {
    await pool.query('UPDATE crm_leads SET seen_count = seen_count + 1, last_seen_at = NOW() WHERE id = ?', [existing.id]);
    return 'skipped';
  }
  const publish = shouldAutoPublish(lead, DEFAULT_CONFIDENCE_THRESHOLD);
  await pool.query(
    `INSERT INTO crm_leads
      (company, company_key, summary, region, demand_type, contact_name, phone, phone_key, wechat, source_type, source_name, source_url, source_url_key, excerpt, confidence, published_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', ?, ?, ?, ?, ?, ?, ?)`,
    [
      lead.company || '未识别单位',
      lead.company_key || normalizeCompany(lead.company || '未识别单位'),
      lead.summary || '（摘要不足，待审）',
      lead.region || profile.region || '',
      lead.demand_type || '',
      lead.contact_name || '',
      lead.phone || '',
      lead.phone_key || normalizePhone(lead.phone),
      lead.wechat || '',
      sourceName,
      lead.source_url || '',
      sourceUrlKey || '',
      lead.excerpt || '',
      lead.confidence,
      lead.published_at,
      publish ? 'pool' : 'review',
    ]
  );
  return publish ? 'inserted' : 'review';
}

export async function runProfile(pool, profileId, trigger = 'manual') {
  await releaseInterruptedRuns(pool);
  const [running] = await pool.query("SELECT id FROM crm_fetch_runs WHERE status = 'running' LIMIT 1");
  if (running.length) {
    const error = new Error('已有检索任务在运行');
    error.status = 409;
    throw error;
  }
  const [profiles] = await pool.query('SELECT * FROM crm_profiles WHERE id = ?', [profileId]);
  const profile = profiles[0];
  if (!profile) {
    const error = new Error('检索方案不存在');
    error.status = 404;
    throw error;
  }
  const plan = readStoredSources(profile.sources_json);
  const [ins] = await pool.query(
    "INSERT INTO crm_fetch_runs (profile_id, trigger_type, status) VALUES (?, ?, 'running')",
    [profileId, trigger === 'schedule' ? 'schedule' : 'manual']
  );
  const runId = ins.insertId;
  const stats = { fetched: 0, inserted: 0, review_count: 0, skipped: 0 };
  activeRunId = runId;
  try {
    const retrieved = await runRetrieval(
      { ...profile, retrieve_prompt: resolveRetrievePrompt(profile.retrieve_prompt) },
      plan,
      retrievalDeps(pool, shanghaiParts().day)
    );
    stats.fetched = retrieved.fetched || 0;
    if (retrieved.skipped || retrieved.failed) {
      await pool.query(
        `UPDATE crm_fetch_runs SET status = 'failed', fetched = ?, briefing = ?, error = ?, finished_at = NOW() WHERE id = ?`,
        [stats.fetched, retrieved.briefing || null, String(retrieved.reason || '检索失败').slice(0, 500), runId]
      );
    } else {
      for (const lead of retrieved.leads) {
        const kind = await insertExtracted(pool, lead, profile, profile.name);
        if (kind === 'inserted') stats.inserted += 1;
        else if (kind === 'review') stats.review_count += 1;
        else stats.skipped += 1;
      }
      await pool.query(
        `UPDATE crm_fetch_runs SET status = 'done', fetched = ?, inserted = ?, review_count = ?, skipped = ?, briefing = ?, error = NULL, finished_at = NOW() WHERE id = ?`,
        [stats.fetched, stats.inserted, stats.review_count, stats.skipped, retrieved.briefing || null, runId]
      );
    }
  } catch (e) {
    await pool.query(
      "UPDATE crm_fetch_runs SET status = 'failed', error = ?, finished_at = NOW() WHERE id = ?",
      [String(e.message || '采集失败').slice(0, 500), runId]
    );
  } finally {
    if (activeRunId === runId) activeRunId = 0;
  }
  const [rows] = await pool.query('SELECT * FROM crm_fetch_runs WHERE id = ?', [runId]);
  return rows[0];
}

async function dueProfiles(pool) {
  const now = shanghaiParts();
  const hhmm = `${String(now.hour).padStart(2, '0')}:${String(now.minute).padStart(2, '0')}`;
  const [profiles] = await pool.query('SELECT * FROM crm_profiles WHERE enabled = 1');
  const due = [];
  for (const profile of profiles) {
    if (String(profile.run_time) > hhmm) continue;
    const [runs] = await pool.query(
      `SELECT status, started_at FROM crm_fetch_runs WHERE profile_id = ? AND started_at >= ? ORDER BY id DESC LIMIT 1`,
      [profile.id, new Date(`${now.day}T00:00:00+08:00`)]
    );
    const last = runs[0];
    if (!last) {
      due.push(profile);
      continue;
    }
    if (last.status === 'running' || last.status === 'done') continue;
    if (last.status === 'failed' && Date.now() - new Date(last.started_at).getTime() > 30 * 60000) due.push(profile);
  }
  return due;
}

export function startCrmScheduler(pool) {
  if (timer) return;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await sweepExpired(pool);
      await releaseInterruptedRuns(pool);
      const due = await dueProfiles(pool);
      for (const profile of due) {
        try {
          await runProfile(pool, profile.id, 'schedule');
        } catch (e) {
          if (e.status !== 409) console.error('[crm-fetch]', e.message);
        }
      }
    } catch (e) {
      console.error('[crm-scheduler]', e.message);
    } finally {
      ticking = false;
    }
  };
  timer = setInterval(tick, 60_000);
  timer.unref?.();
  setTimeout(() => {
    releaseRunsFromPreviousProcess(pool).catch((e) => console.error('[crm-scheduler]', e.message)).finally(() => tick());
  }, 5_000).unref?.();
}
