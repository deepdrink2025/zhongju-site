import { duplicateDemand, lockCompany } from './leads.js';
import { attachSources, sourcePages } from './sources.js';

// 供离线检查用。只比较同一企业，返回证据供核对，不自动执行传递合并。
export async function findRepeatedLeads(db) {
  const [rows] = await db.query(
    "SELECT l.* FROM crm_leads l JOIN (SELECT company_key FROM crm_leads WHERE status<>'discarded' GROUP BY company_key HAVING COUNT(*)>1) c USING(company_key) WHERE l.status<>'discarded' ORDER BY l.company_key,l.id");
  await attachSources(db, rows);
  const companies = new Map();
  const pairs = [];
  for (const row of rows) {
    row.aliases = new Set(row.pages.map(p => p.url));
    const earlier = companies.get(row.company_key) || [];
    for (const existing of earlier) {
      const shared = existing.pages.filter(p => row.aliases.has(p.url)).length;
      pairs.push({ ids: [existing.id,row.id], shared, duplicate: Boolean(duplicateDemand([existing],row)) });
    }
    earlier.push(row);
    companies.set(row.company_key, earlier);
  }
  return pairs;
}

// 仅由维护脚本在事务中调用。主记录必须保留当前负责人和跟进状态，冲突时整批回滚。
// 特例仅允许人工核对过、有共同来源的记录，不能仅凭同名企业强制合并。
export async function mergeLeadGroup(db, { companyKey, keep, merge, summary, notes = {}, confirmed = false }) {
  const ids = [keep, ...merge];
  if (!merge.length || !ids.every(i => Number.isSafeInteger(i) && i > 0) || ids.length !== new Set(ids).size) throw Error('合并编号不合法');
  const rows = await lockCompany(db, companyKey);
  const main = rows.find(l => l.id === keep);
  const others = merge.map(id => rows.find(l => l.id === id));
  if (!main || others.includes(undefined)) throw Error('记录已变化或单位不一致');
  const group = [main, ...others];
  for (const row of others) {
    if (row.owner_user_id && row.owner_user_id !== main.owner_user_id) throw Error('归属不一致，停止合并');
    if (!['pool','review',main.status].includes(row.status) || row.status === 'pool' && main.status === 'review' ||
        row.last_follow_at && (!main.last_follow_at || row.last_follow_at > main.last_follow_at)) throw Error('请保留最新跟进记录作为主记录');
    const shared = new Set([main.source_url_key, ...main.aliases || []].filter(Boolean));
    if (!duplicateDemand([main], row) && !(confirmed && [row.source_url_key, ...row.aliases || []].some(u => shared.has(u)))) {
      throw Error('缺少同一项目证据');
    }
  }
  const [sources] = await db.query('SELECT * FROM crm_lead_sources WHERE lead_id IN (?) FOR UPDATE',[ids]);
  const pages = new Map();
  for (const row of group) {
    const prior = sources.filter(s => s.lead_id === row.id);
    for (const page of sourcePages(row, prior)) {
      const last = prior.find(s => s.source_url_key === page.url)?.last_seen_at || row.last_seen_at;
      const existing = pages.get(page.url);
      if (!existing) pages.set(page.url, { ...page, last });
      else if (last > existing.last) existing.last = last;
    }
    if (notes[row.id]) {
      const page = pages.get(row.source_url_key);
      if (!page || notes[row.id].length > 200) throw Error('来源备注无效');
      page.note = notes[row.id];
    }
  }
  if (!pages.size) throw Error('无可核实来源');
  for (const {url,site,note,last} of pages.values()) {
    await db.query(
      'INSERT INTO crm_lead_sources (lead_id,source_url_key,site_name,source_note,last_seen_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE source_note=?,last_seen_at=GREATEST(last_seen_at,?)',
      [keep,url,site,note || '',last,note || '',last]);
  }
  const updated = {
    seen_count: group.reduce((n,l) => n + l.seen_count,0),
    last_seen_at: group.reduce((d,l) => l.last_seen_at > d ? l.last_seen_at : d, main.last_seen_at),
  };
  if (summary) updated.summary = summary;
  const best = group.map(l => l.priority_json).filter(Boolean).sort((a,b) => b.score-a.score)[0];
  if (best) updated.priority_json = JSON.stringify(best);
  await db.query('UPDATE crm_leads SET ? WHERE id=?',[updated,keep]);
  for (const table of ['crm_followups','crm_claim_logs']) {
    await db.query('UPDATE ' + table + ' SET lead_id=? WHERE lead_id IN (?)',[keep,merge]);
  }
  // 旧链接仍然能到达主记录。保留原行及其来源，避免多次合并形成跳转链。
  await db.query("UPDATE crm_leads SET merged_into_id=? WHERE merged_into_id IN (?) AND status='discarded'",[keep,merge]);
  const [result] = await db.query("UPDATE crm_leads SET status='discarded',merged_into_id=? WHERE id IN (?) AND status<>'discarded'",[keep,merge]);
  if (result.affectedRows !== merge.length) throw Error('合并数量不符');
  const [[fresh]] = await db.query('SELECT * FROM crm_leads WHERE id=?',[keep]);
  await attachSources(db,[fresh]);
  if (fresh.owner_user_id !== main.owner_user_id || fresh.status !== main.status ||
      fresh.pages.length !== pages.size || fresh.pages.some(p => !pages.has(p.url))) throw Error('归属、状态或来源校验失败');
  return { keep, merge, sources: fresh.pages.length, status: fresh.status };
}
