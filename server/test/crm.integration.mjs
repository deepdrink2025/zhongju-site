import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { pool, ensureSchema } from '../src/db.js';
import { createSession } from '../src/auth.js';
import { createApp } from '../src/app.js';
import { ensureCrmSchema } from '../src/crm/schema.js';
import { sweepExpired } from '../src/crm/leads.js';
import { runProfile, processNextRun, releaseInterruptedRuns } from '../src/crm/scheduler.js';
import { DEFAULT_RETRIEVE_PROMPT, retrievalDeps } from '../src/crm/retrieve.js';
import { PLAN_SECTIONS } from '../src/activities/plan.js';
import { createActivityWorker } from '../src/activities/worker.js';
import { cloudFixture } from './cloud-fixture.mjs';

if (process.env.RUN_MYSQL_INTEGRATION !== '1' || !/^zhongju_test_[a-f0-9]{8,}$/.test(process.env.DB_NAME || '')) {
  throw new Error('CRM 集成测试只允许在独立测试库运行');
}

const tag = 'crm' + Date.now();
const originalFetch = globalThis.fetch;
const follow = () => ({ result: '有意向', next_follow_at: new Date(Date.now() + 86400000) });
let admin, server, base, cloud, userNumber = 0;

async function actor(role = 'sales') {
  const [row] = await pool.query(
    "INSERT INTO users (name, username, role, salt, password_hash) VALUES ('测试', ?, ?, '0', '0')",
    [tag + ++userNumber, role]);
  return { id: row.insertId, token: await createSession(pool, row.insertId) };
}

async function api(user, path, body, method = body ? 'POST' : 'GET') {
  const res = await originalFetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + user.token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = path.endsWith('/export') ? { html: await res.text() } : await res.json();
  return { ...data, http: res.status };
}

async function lead(name, extra = {}) {
  const result = await api(admin, 'crm/leads', { company: tag + name, summary: '招工', ...extra });
  assert.equal(result.http, 200, result.error);
  return result.lead.id;
}
const claim = (user, id) => api(user, `crm/leads/${id}/claim`, {});
const dynamics = async user => (await api(admin, 'crm/dynamics')).people.find(row => row.user_id === user.id);

before(async () => {
  Object.assign(process.env, { CRM_FETCH_ENABLED: '1', CRM_DAILY_RUN_LIMIT: '0' });
  cloud = await cloudFixture();
  await ensureSchema();
  server = createApp({ pool }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/api/';
  admin = await actor('admin');
  const [[clock]] = await pool.query('SELECT NOW()=UTC_TIMESTAMP() AS utc');
  assert.equal(clock.utc, 1);
});

after(async () => {
  server?.close();
  await cloud?.close();
  await pool.end();
});

test('并发认领串行检查配额与待首联，同一线索只能一个人认领', async () => {
  const a = await actor(), b = await actor(), c = await actor();
  const ids = await Promise.all(Array.from({ length: 5 }, (_, i) => lead('并发' + i)));
  const original = (await api(admin, 'crm/rules')).rules;
  try {
    await api(admin, 'crm/rules', { daily_limit: 1 }, 'PUT');
    const results = await Promise.all(ids.slice(0, 4).map(id => claim(a, id)));
    assert.deepEqual(results.map(r => r.http).sort(), [200, 409, 409, 409]);
    assert.equal((await api(a, 'crm/pool')).quota.claimed_today, 1);
    assert.equal((await api(a, 'crm/dashboard')).pending.length, 1);
    const won = results.find(r => r.http === 200).lead.id;
    await api(a, `crm/leads/${won}/followups`, follow());
    const another = ids.find(id => id !== won);
    assert.match((await claim(a, another)).error, /每日上限/);
    const contested = await Promise.all([claim(b, ids[4]), claim(c, ids[4])]);
    assert.deepEqual(contested.map(r => r.http).sort(), [200, 409]);
  } finally {
    await api(admin, 'crm/rules', original, 'PUT');
  }
});

test('补录互斥、公海脱敏、模型仅能查重，纯业务员无其他模块权限', async () => {
  const a = await actor(), b = await actor();
  const company = tag + '补录';
  const body = { ...follow(), company, summary: '招聘', source_name: '转介绍', phone: '12345678901' };
  const results = await Promise.all([api(a, 'crm/leads/manual', body),
    api(b, 'crm/leads/manual', { ...body, company: '（ ' + company + ' ）' })]);
  assert.deepEqual(results.map(r => r.http).sort(), [200, 409]);
  const match = await retrievalDeps(pool, '').findExisting(company);
  assert.deepEqual(Object.keys(match).sort(), ['n', 'seen_count']);
  assert.equal(match.n, 1);
  const id = await lead('脱敏', {
    summary: '联系电话 1234567 微信 secret99 138-1234-9876', phone: '1234567', wechat: 'secret99',
    source_name: '热线1234567', source_url: 'https://example.com/1234567', excerpt: '私密摘录',
  });
  for (const path of ['crm/pool?q=' + tag, 'crm/leads/' + id]) {
    const view = await api(a, path);
    assert.equal(view.http, 200);
    assert.doesNotMatch(JSON.stringify(view), /1234567|secret99|138-1234|私密摘录/);
  }
  assert.equal((await claim(a, id)).lead.phone, '1234567');
  for (const path of ['crm/leads', 'crm/review', 'crm/fetch/runs', 'contract/contracts', 'activity/activities', 'cards']) {
    assert.equal((await api(b, path)).http, 403, path);
  }
});

test('收回再领不会转移首联业绩，移除权限会交接，超时跟进被拒绝', async () => {
  const a = await actor(), b = await actor(), c = await actor();
  const id = await lead('业绩');
  await claim(a, id);
  assert.equal((await api(a, `crm/leads/${id}/followups`, follow())).http, 200);
  assert.equal((await dynamics(a)).on_time, 1);
  await api(admin, `crm/leads/${id}/recall`, {});
  assert.equal((await claim(b, id)).lead.first_contacted_at, null);
  assert.equal((await dynamics(a)).on_time, 1);
  assert.equal((await dynamics(b)).on_time, 0);
  assert.equal((await api(admin, 'contract/users/' + b.id, { roles: ['activity_admin'] }, 'PATCH')).transferred, 1);
  assert.equal((await api(admin, 'crm/leads/' + id)).lead.owner_user_id, admin.id);
  assert.equal((await api(b, 'crm/pool')).http, 403);
  await api(admin, `crm/leads/${id}/reassign`, { user_id: c.id });
  await pool.query('UPDATE crm_leads SET first_contact_due_at=DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id=?', [id]);
  assert.equal((await api(c, `crm/leads/${id}/followups`, follow())).http, 409);
  assert.equal((await api(admin, 'crm/leads/' + id)).lead.status, 'pool');
  assert.equal((await dynamics(c)).timeouts, 1);
  const manual = await api(c, 'crm/leads/manual', { company: tag + '交接', summary: '招工', source_name: '转介绍', ...follow() });
  assert.equal((await api(admin, 'contract/users/' + c.id, { status: 'disabled' }, 'PATCH')).transferred, 1);
  const assigned = (await api(admin, 'crm/leads/' + manual.lead.id)).lead;
  assert.equal(assigned.owner_user_id, admin.id);
  assert.equal(assigned.next_follow_at, manual.lead.next_follow_at);
  await pool.query('UPDATE crm_leads SET next_follow_at=DATE_SUB(NOW(), INTERVAL 20 DAY) WHERE id=?', [assigned.id]);
  await Promise.all([sweepExpired(pool), sweepExpired(pool)]);
  const released = await api(admin, 'crm/leads/' + assigned.id);
  assert.equal(released.lead.status, 'pool');
  assert.equal(released.logs.filter(log => log.action === 'overdue_release').length, 1);
});

test('超过 50 条仍按全量汇总，分页不重叠，上海业务日跨日首联，年度查询次数有上限', async () => {
  const values = [];
  for (const status of ['claimed', 'following', 'pool', 'review']) {
    for (let i = 0; i < 65; i++) {
      const key = tag + status + i;
      values.push([key, key, '招聘', 'admin', status, status === 'following' ? new Date(Date.now() - 60000) : null]);
    }
  }
  await pool.query('INSERT INTO crm_leads (company,company_key,summary,source_type,status,next_follow_at) VALUES ?', [values]);
  const [[counts]] = await pool.query("SELECT SUM(status='claimed') AS n, SUM(status='following' AND next_follow_at<=NOW()) AS late FROM crm_leads");
  const start = 2000 + Number(tag.slice(-2)) % 5;
  const day = start + '-02-01';
  await pool.query(`INSERT INTO crm_claim_logs (lead_id,user_id,action,created_at,first_due_at,contacted_at)
    VALUES (1,?,'claim',?,?,?)`, [admin.id, day + ' 15:59:00', day + ' 17:00:00', day + ' 16:01:00']);
  const one = await api(admin, 'crm/dashboard?date=' + day);
  assert.equal(one.summary.on_time_rate, 100);
  assert.equal(one.trend[0].claims, one.summary.claims);
  assert.equal((await api(admin, 'crm/dashboard?date=' + start + '-02-02')).summary.on_time_rate, null);
  const query = pool.query;
  let calls = 0;
  pool.query = function (...args) { calls++; return query.apply(this, args); };
  let dashboard;
  try {
    dashboard = await api(admin, 'crm/dashboard?from=2024-01-01&to=2024-12-31');
  } finally {
    pool.query = query;
  }
  assert.equal(dashboard.trend.length, 366);
  assert.ok(calls < 25, '年度查询次数 ' + calls);
  assert.equal(dashboard.summary.pending_first, Number(counts.n));
  assert.equal(dashboard.summary.overdue, Number(counts.late));
  assert.equal(dashboard.pending_first.length, 50);
  for (const path of ['pool', 'leads', 'review']) {
    const page = n => api(admin, 'crm/' + path + '?page=' + n + '&limit=40');
    const first = await page(1), second = await page(2);
    assert.ok(first.pagination.total >= 65);
    assert.equal(first.leads.length, 40);
    assert.ok(second.leads.length >= 25);
    assert.equal(new Set([...first.leads, ...second.leads].map(l => l.id)).size, first.leads.length + second.leads.length);
  }
});

const source = 'https://example.com/list';
async function profile(name, enabled = false) {
  const data = await api(admin, 'crm/profiles', {
    name: tag + name, request_text: '查公开信息', retrieve_prompt: '核对招聘单位',
    urls_text: source, enabled, run_time: '00:00',
  });
  assert.equal(data.http, 200, data.error);
  return data.profile.id;
}

function fixture(names, options = {}) {
  const leads = names.map((name, i) => ({
    company: tag + name, summary: '招工', source_url: source, excerpt: tag + name + '招工',
    confidence: 0.89, published_at: options.dates?.[i],
  }));
  return {
    today: '2026-12-16',
    async open(url) { return { url, text: leads.map(l => l.excerpt).join('。') || '今日无公告' }; },
    async chat() { return { content: JSON.stringify({ leads }), tokens: 120, cost: 0.1 }; },
  };
}

test('手动提交立即返回，定时与手动互斥，慢任务不会被另一 worker 重复执行或误回收', async () => {
  const id = await profile('队列', true);
  const submit = () => api(admin, 'crm/fetch/run', { profile_id: id });
  const results = await Promise.all([submit(), submit()]);
  assert.deepEqual(results.map(r => r.http).sort(), [202, 409]);
  const run = results.find(r => r.http === 202).run;
  assert.equal(run.status, 'queued');
  assert.equal(await runProfile(pool, id, 'schedule'), null);
  assert.equal((await api(admin, 'crm/profiles/' + id, null, 'DELETE')).http, 409);
  const edit = { name: '修改配置', request_text: '检索', retrieve_prompt: '编辑' };
  assert.equal((await api(admin, 'crm/profiles/' + id, edit, 'PUT')).http, 409);
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const deps = fixture([]);
  const active = processNextRun(pool, {
    ...deps, async chat() { started.resolve(); await gate.promise; return deps.chat(); },
  });
  try {
    await Promise.race([started.promise, active.then(row => { throw new Error(row?.error || '未领取'); })]);
    assert.equal((await api(admin, 'crm/fetch/runs/' + run.id)).run.status, 'running');
    assert.equal(await releaseInterruptedRuns(pool), 0);
    assert.equal(await processNextRun(pool, deps), null);
    assert.equal((await submit()).http, 409);
  } finally {
    gate.resolve();
  }
  assert.equal((await active).status, 'done');
  assert.equal(await runProfile(pool, id, 'schedule'), null);
  const stale = await runProfile(pool, id);
  await pool.query("UPDATE crm_fetch_runs SET status='running', heartbeat_at=DATE_SUB(NOW(), INTERVAL 6 MINUTE) WHERE id=?", [stale.id]);
  assert.equal(await releaseInterruptedRuns(pool), 1);
  assert.equal((await api(admin, 'crm/fetch/runs/' + stale.id)).run.status, 'failed');
  assert.equal(await runProfile(pool, id, 'schedule'), null);
  assert.equal((await api(admin, 'crm/fetch/runs/' + stale.id, null, 'DELETE')).http, 200);
  assert.equal((await api(admin, 'crm/fetch/runs/' + stale.id)).http, 404);
  const queued = await runProfile(pool, id);
  assert.equal((await api(admin, 'crm/fetch/runs/' + queued.id, null, 'DELETE')).http, 409);
  assert.equal((await api(admin, 'crm/fetch/runs/' + queued.id)).run.status, 'queued');
});

test('同页多家单位分别落库，非法日期转待审，同批重复只计一次，失败批次整体回滚', async () => {
  const id = await profile('采集');
  const run = async deps => {
    await runProfile(pool, id);
    return processNextRun(pool, deps);
  };
  const result = await run(fixture(['甲公司', '乙公司', '甲公司'], { dates: ['2024-02-29', '2026-02-31'] }));
  assert.equal(result.status, 'done', result.error);
  assert.deepEqual([result.attempted, result.fetched, result.inserted, result.review_count, result.skipped, result.tokens],
    [1, 1, 1, 1, 1, 120]);
  const list = async () => (await pool.query('SELECT * FROM crm_leads WHERE source_name=? ORDER BY id', [tag + '采集']))[0];
  const rows = await list();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].seen_count, 1);
  assert.equal(rows[1].published_at, null);
  assert.equal(rows[1].status, 'review');
  const second = fixture(['甲公司', '甲公司']);
  const otherUrl = 'https://example.com/another';
  const repeated = await run({
    ...second, open: () => second.open(otherUrl),
    async chat() { return { content: (await second.chat()).content.replaceAll(source, otherUrl) }; },
  });
  assert.equal(repeated.skipped, 2);
  assert.equal((await list())[0].seen_count, 2);
  const [[sources]] = await pool.query('SELECT COUNT(*) AS n FROM crm_lead_sources WHERE lead_id=?', [rows[0].id]);
  assert.equal(sources.n, 2);

  // 在第一条已执行后模拟第二条 SQL 写入失败，验证真实事务边界。
  const conn = await pool.getConnection();
  const query = conn.query.bind(conn);
  let writes = 0;
  const broken = {
    query: pool.query.bind(pool),
    async getConnection() {
      return {
        beginTransaction: () => conn.beginTransaction(), commit: () => conn.commit(),
        rollback: () => conn.rollback(), release() {},
        query(sql, args) {
          if (/INSERT INTO crm_leads\b/.test(sql) && ++writes === 2) throw new Error('模拟第二次写入失败');
          return query(sql, args);
        },
      };
    },
  };
  try {
    await runProfile(pool, id);
    const failed = await processNextRun(broken, fixture(['甲公司', '丙公司', '丁公司']));
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /第二次写入/);
    assert.equal(failed.inserted, 0);
    assert.equal((await list()).length, 2);
    assert.equal((await list())[0].seen_count, 2);
  } finally {
    conn.release();
  }
  const failed = await run({ ...fixture([]), async open() { throw new Error('必访不可用'); } });
  assert.deepEqual([failed.status, failed.attempted, failed.fetched], ['failed', 1, 0]);
});

test('提示词任务只允许提交者读取且与检索记录隔离', async () => {
  const data = await api(admin, 'crm/profiles/optimize-prompt', { request_text: '公开招聘' });
  assert.equal(data.http, 202);
  const path = 'crm/fetch/runs/' + data.run.id;
  const other = await actor('admin');
  assert.equal((await api(other, path)).http, 404);
  await processNextRun(pool, { promptChat: async () => ({ content: DEFAULT_RETRIEVE_PROMPT }) });
  const { run } = await api(admin, path);
  assert.equal(run.status, 'done', run.error);
  assert.equal(run.briefing, DEFAULT_RETRIEVE_PROMPT);
  assert.ok((await api(admin, 'crm/fetch/runs')).runs.every(r => r.profile_id > 0));
});

async function activity() {
  const result = await api(admin, 'activity/activities', { title: '会议' + tag, activity_date: '2026-12-16' });
  assert.ok(result.id, result.error);
  return 'activity/activities/' + result.id;
}

test('手写方案首次保存、原地更新、另存、只改文案和预算确认互不覆盖', async () => {
  const path = await activity(), plan = path + '/plan';
  const save = body => api(admin, plan, { title: '会议', body });
  const ledger = async () => (await api(admin, path)).activity.budget_total;
  const sync = preview => api(admin, path + '/budget', { follow_plan: true, preview }, 'PUT');
  assert.equal((await save('手写正文')).version, 1);
  assert.equal((await api(admin, plan)).plan.sections[0].content, '手写正文');
  const prose = '场地安排在 302 会议室，09:30 开始签到。12月16日，人数 80 人。';
  assert.equal((await save(prose)).version, 1);
  assert.equal((await api(admin, path)).plan_budget.total, null);
  assert.equal(await ledger(), null);
  assert.equal((await save('字'.repeat(20001))).http, 400);
  assert.equal((await api(admin, plan, { promos: { moment: '宣传文案' } })).http, 200);
  const first = (await api(admin, plan)).plan;
  assert.equal(first.sections[0].content, prose);
  assert.equal(first.promos.moment, '宣传文案');
  assert.equal((await api(admin, plan + '/version', { body: '场地费用 600 元' })).version, 2);
  const preview = (await api(admin, path)).plan_budget;
  assert.equal(preview.total, 600);
  assert.equal(await ledger(), null);
  assert.equal((await sync()).http, 409);
  assert.equal((await sync(preview)).http, 200);
  await save('场地费用 200 元');
  assert.equal((await sync(preview)).http, 409);
  assert.equal(await ledger(), 600);
  await save('删除预算项目');
  assert.equal((await sync(preview)).http, 400);
  assert.equal(await ledger(), 600);
  await api(admin, path + '/budget', { budget_total: 123 }, 'PUT');
  await save('场地费用 500 元');
  assert.equal(await ledger(), 123);
});

test('旧版分段可写，长稿从读取到预览、导出、转换均保留末尾和历史版本', async () => {
  const plan = (await activity()) + '/plan';
  const save = sections => api(admin, plan, { title: '旧页面', sections });
  await save([{ key: 'agenda', content: '初始版' }]);
  assert.equal((await save([{ key: 'agenda', content: '更新后的议程' }])).version, 1);
  assert.equal((await api(admin, plan)).plan.sections[0].content, '更新后的议程');
  const sections = PLAN_SECTIONS.map(({ key }, i) => ({ key, content: '稿'.repeat(3999) + i }));
  const expected = sections.map(s => s.content).join('\n\n');
  assert.equal((await save(sections)).version, 1);
  const { plan: old, meta } = await api(admin, plan);
  assert.equal(meta.body_limit, expected.length);
  assert.equal(old.sections[0].content, expected);
  for (const kind of ['preview', 'export']) {
    const { html } = await api(admin, plan + '/' + kind);
    assert.ok(html.includes('稿稿稿6'), kind);
  }
  await api(admin, plan, { promos: { moment: '保留旧稿' }, sections: old.sections });
  assert.equal((await api(admin, plan, { body: expected })).version, 2);
  assert.equal((await api(admin, plan)).plan.sections[0].content, expected);
  assert.equal((await save(sections)).http, 409);
  const [[row]] = await pool.query('SELECT JSON_LENGTH(sections) AS n FROM activity_plans WHERE id=?', [old.id]);
  assert.equal(row.n, 7);
  const restored = await api(admin, plan + '/restore', { plan_id: old.id });
  assert.equal(restored.version, 3);
  assert.equal((await api(admin, plan)).plan.sections[0].content, expected);
});

test('模拟模型返回空稿时任务失败，修改未保存的手稿时可恢复原稿，生成金额不写账', async () => {
  const path = await activity(), plan = path + '/plan';
  const worker = createActivityWorker(pool, {});
  const original = '手写未保存的原稿';
  const responses = [{ title: '只有标题' }, { title: '修改稿', body: '场地费 900 元' }, { title: '无正文' }];
  process.env.AI_BASE_URL = 'https://model.invalid';
  process.env.AI_API_KEY = 'fixture';
  globalThis.fetch = async url => {
    assert.equal(url, 'https://model.invalid/chat/completions');
    return Response.json({ choices: [{ message: { content: JSON.stringify(responses.shift()) } }] });
  };
  try {
    const run = async (kind, body) => {
      const job = await api(admin, plan + '/' + kind, body);
      assert.ok(job.job_id, job.error);
      assert.equal((await api(admin, plan + '/generate', { brief: '重复生成' })).http, 409);
      assert.equal((await api(admin, plan, { body: '另一标签页' })).http, 409);
      await worker.runOnce();
      const bundle = await api(admin, plan);
      assert.equal(bundle.jobs[0].id, job.job_id);
      return bundle;
    };
    const empty = await run('generate', { brief: '会议安排' });
    assert.equal(empty.jobs[0].status, 'failed');
    assert.equal(empty.plan, null);
    const good = await run('revise', { instruction: '仅修改时间', body: original });
    assert.equal(good.jobs[0].status, 'done', good.jobs[0].error);
    assert.equal(good.jobs[0].result.new_version, true);
    assert.equal(good.plan.version, 2);
    assert.equal((await api(admin, path)).activity.budget_total, null);
    const failed = await run('revise', { instruction: '更新', body: good.plan.sections[0].content, title: good.plan.title });
    assert.equal(failed.jobs[0].status, 'failed');
    assert.equal(failed.plan.id, good.plan.id);
    const [[row]] = await pool.query('SELECT sections FROM activity_plans WHERE id=?', [good.versions[1].id]);
    assert.equal(row.sections[0].content, original);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('旧首联只回填当前归属可核实的记录，再次迁移保持不变', async () => {
  const a = await actor(), b = await actor();
  const id = await lead('历史回填');
  await pool.query(
    `UPDATE crm_leads SET owner_user_id=?, status='following', claimed_at='2021-03-02 00:00:00',
     first_contacted_at='2021-03-02 00:30:00', first_contact_due_at='2021-03-02 04:00:00' WHERE id=?`, [b.id, id]);
  await pool.query(
    `INSERT INTO crm_claim_logs (lead_id,user_id,action,created_at)
     VALUES (?,?,'claim','2021-03-01 00:00:00'), (?,?,'claim','2021-03-02 00:00:00')`, [id, a.id, id, b.id]);
  await ensureCrmSchema(pool);
  await ensureCrmSchema(pool);
  const [logs] = await pool.query('SELECT * FROM crm_claim_logs WHERE lead_id=? ORDER BY id', [id]);
  assert.equal(logs[0].contacted_at, null);
  assert.equal(logs[1].contacted_at.toISOString(), '2021-03-02T00:30:00.000Z');
  assert.equal(logs[1].first_due_at.toISOString(), '2021-03-02T04:00:00.000Z');
});

test('不同需求允许共用公告和电话，定时与手动并发只排一次，过期任务不能迟到写入', async () => {
  const fields = { source_url: source, phone: '12312312345' };
  await lead('多需求', { ...fields, demand_type: '派遣' });
  await lead('多需求', { ...fields, demand_type: '外包' });
  const id = await profile('并发调度', true);
  const [schedule, manual] = await Promise.all([
    runProfile(pool, id, 'schedule'),
    api(admin, 'crm/fetch/run', { profile_id: id }),
  ]);
  assert.equal(Number(Boolean(schedule)) + Number(manual.http === 202), 1);
  const deps = fixture(['迟到公司']);
  const result = await processNextRun(pool, {
    ...deps,
    async chat() {
      await pool.query("UPDATE crm_fetch_runs SET heartbeat_at=DATE_SUB(NOW(), INTERVAL 10 MINUTE) WHERE profile_id=?", [id]);
      await releaseInterruptedRuns(pool);
      return deps.chat();
    },
  });
  assert.equal(result.status, 'failed');
  const [[leadCount]] = await pool.query('SELECT COUNT(*) AS n FROM crm_leads WHERE company=?', [tag + '迟到公司']);
  assert.equal(leadCount.n, 0);
  assert.equal(await runProfile(pool, id, 'schedule'), null);
});

test('检索开关和配额覆盖手动与提示词任务，部分无效的必访网址拒绝保存', async () => {
  const request = { request_text: '找公告', retrieve_prompt: '检索公告', name: '检索' };
  const bad = await api(admin, 'crm/profiles', { ...request, urls_text: source + '\n缺少协议' });
  assert.equal(bad.http, 400);
  const id = await profile('限额');
  try {
    process.env.CRM_FETCH_ENABLED = '0';
    assert.equal((await api(admin, 'crm/fetch/run', { profile_id: id })).http, 503);
    process.env.CRM_FETCH_ENABLED = '1';
    await runProfile(pool, id);
    await processNextRun(pool, fixture([]));
    process.env.CRM_DAILY_RUN_LIMIT = '1';
    assert.equal((await api(admin, 'crm/profiles/optimize-prompt', request)).http, 429);
    assert.equal((await api(admin, 'crm/fetch/run', { profile_id: id })).http, 429);
  } finally {
    process.env.CRM_FETCH_ENABLED = '1';
    process.env.CRM_DAILY_RUN_LIMIT = '0';
  }
});

test('两个编辑器同时保存同一版本仅一个生效，旧稿可以另存，文案不变更正文修订标识', async () => {
  const path = (await activity()) + '/plan';
  await api(admin, path, { body: '初稿' });
  const { meta } = await api(admin, path);
  const base_revision = meta.draft_revision;
  assert.ok(base_revision);
  await api(admin, path, { promos: { moment: '宣传' } });
  assert.equal((await api(admin, path)).meta.draft_revision, base_revision);
  const responses = await Promise.all(['甲稿', '乙稿'].map(body => api(admin, path, { body, base_revision })));
  assert.deepEqual(responses.map(r => r.http).sort(), [200, 409]);
  assert.equal((await api(admin, path + '/revise', { instruction: '润色', body: '初稿', base_revision })).http, 409);
  assert.equal((await api(admin, path + '/version', { body: '另存', base_revision })).version, 2);
  assert.equal((await api(admin, path)).plan.promos.moment, '宣传');
});

test('关闭每日检索将取消仍在队列的定时任务，并允许单独手动检索', async () => {
  const id = await profile('停止调度', true);
  const run = await runProfile(pool, id, 'schedule');
  const toggle = await api(admin, 'crm/profiles/' + id + '/enabled', { enabled: false }, 'PATCH');
  assert.equal(toggle.http, 200);
  assert.equal((await api(admin, 'crm/fetch/runs/' + run.id)).run.status, 'failed');
  assert.equal(await processNextRun(pool, fixture([])), null);
  const manual = await runProfile(pool, id);
  assert.equal((await processNextRun(pool, fixture([]))).id, manual.id);
});

test('合同统计和临期、过期筛选在 UTC 连接上正常执行', async () => {
  for (const suffix of ['/stats', '?status=expired', '?status=expiring']) {
    const r = await api(admin, 'contract/contracts' + suffix);
    assert.equal(r.http, 200, r.error);
  }
});
