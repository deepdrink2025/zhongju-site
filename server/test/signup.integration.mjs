import { cloudFixture } from './cloud-fixture.mjs';
let cloud;
/**
 * 报名模块集成测试（真 MySQL，默认不跑）
 *
 * 运行方式：
 *   RUN_SIGNUP_INTEGRATION=1 DB_NAME=zhongju_signup_test \
 *   DB_HOST=127.0.0.1 DB_PORT=3307 DB_USER=root DB_PASSWORD=*** \
 *   node --test test/signup.integration.mjs
 *
 * 测试会在目标库里建一台临时活动，跑完删除（活动级联删表单与报名记录）。
 * 必须显式给 DB_NAME，避免误连生产库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mysql from 'mysql2/promise';
import { ensureActivitySchema } from '../src/activities/schema.js';
import { createSignupRouter } from '../src/activities/signupRouter.js';

const RUN = process.env.RUN_SIGNUP_INTEGRATION === '1' && Boolean(process.env.DB_NAME);
const skip = RUN ? false : '设置 RUN_SIGNUP_INTEGRATION=1 且指定 DB_NAME 后才运行';

let pool;
let server;
let base;
let activityId;
const TEST_USER = { id: 1, name: '测试管理员', role: 'admin' };

async function api(pathname, init = {}) {
  const res = await fetch(`${base}${pathname}`, {
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    ...init,
  });
  const type = res.headers.get('content-type') || '';
  const body = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body };
}

test.before(async () => {
  if (skip) return;
  pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME,
    charset: 'utf8mb4_unicode_ci',
    timezone: 'Z',
    connectionLimit: 1,
  });
  await ensureActivitySchema(pool);

  const [[user]] = await pool.query('SELECT id FROM users ORDER BY id LIMIT 1');
  assert.ok(user, '目标库里至少要有一个 users 记录');
  TEST_USER.id = user.id;

  const [ins] = await pool.query(
    `INSERT INTO activities (title, activity_date, tags, owner_user_id, created_by)
     VALUES ('集成测试活动', '2026-12-01', '测试', ?, ?)`,
    [TEST_USER.id, TEST_USER.id]
  );
  activityId = ins.insertId;

  cloud = await cloudFixture();
  const app = express();
  app.use(express.json());
  app.use(
    '/api/activity',
    createSignupRouter(pool, {
      filesDir: process.env.FILES_DIR || '/tmp',
      authMiddleware: (req, _res, next) => {
        req.user = TEST_USER;
        next();
      },
    })
  );
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (skip) return;
  await cloud?.close();
  if (activityId) await pool.query('DELETE FROM activities WHERE id = ?', [activityId]).catch(() => {});
  await pool?.end().catch(() => {});
  await new Promise((resolve) => server?.close(resolve));
});

test('开启报名：默认字段是姓名必填 + 手机号选填', { skip }, async () => {
  const res = await api(`/api/activity/activities/${activityId}/signup`, {
    method: 'POST',
    body: JSON.stringify({ intro: '测试报名', capacity: 5, group_enabled: true, group_max: 5 }),
  });
  assert.equal(res.status, 200);
  const fields = res.body.form.fields;
  assert.equal(fields.length, 2);
  assert.equal(fields[0].map, 'name');
  assert.equal(fields[0].required, true);
  assert.equal(fields[1].type, 'phone');
  assert.equal(fields[1].required, false);
  assert.match(res.body.token, /^[0-9a-f]{16}$/);
  assert.ok(res.body.url.endsWith(`/signup/${res.body.token}`));
});

test('公开页：不登录也能拿到活动与表单，且不暴露内部 id', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  const res = await api(`/api/activity/signup/${cfg.token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.activity.title, '集成测试活动');
  assert.equal(res.body.open, true);
  assert.equal(res.body.form.fields.length, 2);
  assert.equal(res.body.activity.id, undefined);
  assert.equal(res.body.form.fields[0].activity_id, undefined);
});

test('提交报名：手机号不填也能成功，报名号可用', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  const res = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({ answers: { name: '王五' }, _t: 5000 }),
  });
  assert.equal(res.status, 200);
  assert.match(res.body.code, /^BM-/);
  assert.equal(res.body.status, 'approved');

  const lookup = await api(`/api/activity/signup/${cfg.token}/entry/${res.body.code}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.body.name, '王五');
});

test('手机号去重：连字符写法也算同一个号', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  const first = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({ answers: { name: '张三', phone: '13812345678' }, _t: 5000 }),
  });
  assert.equal(first.status, 200);

  const dup = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({ answers: { name: '张三', phone: '138-1234-5678' }, _t: 5000 }),
  });
  assert.equal(dup.status, 400);
  assert.match(dup.body.error, /已报名/);
  assert.ok(dup.body.error.includes(first.body.code.slice(-4)), '提示里带报名号后四位方便核对');
});

test('一次报多人：每人各填一份、各自报名号、名额按人扣', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  // 名额 5，已有 2 人，剩余 3
  const multi = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({
      answers_list: [{ name: '甲' }, { name: '乙', phone: '13900000002' }, { name: '丙' }],
      _t: 5000,
    }),
  });
  assert.equal(multi.status, 200);
  assert.equal(multi.body.count, 3);
  assert.equal(multi.body.codes.length, 3);
  assert.equal(new Set(multi.body.codes).size, 3, '三个人三个不同的报名号');
  assert.deepEqual(multi.body.people.map((p) => p.name), ['甲', '乙', '丙']);
  assert.equal(multi.body.remaining, 0, '名额按人扣，扣完 5');
});

test('本批内部手机号重复要被拦住', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  const res = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({
      answers_list: [{ name: '丁', phone: '13700000009' }, { name: '戊', phone: '13700000009' }],
      _t: 5000,
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /手机号重复/);
});

test('超过剩余名额的一次多人提交要整体拒绝', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  // 重新给一个名额 6 的活动状态：先扩容到 6，再提交 2 人（剩余 1）
  await api(`/api/activity/activities/${activityId}/signup`, {
    method: 'POST',
    body: JSON.stringify({ capacity: 6, group_enabled: true, group_max: 5 }),
  });
  const res = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({ answers_list: [{ name: '己' }, { name: '庚' }], _t: 5000 }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /剩余名额 1 人/);
});

test('名额满了之后提交被拒，状态显示 full', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  await api(`/api/activity/activities/${activityId}/signup`, {
    method: 'POST',
    body: JSON.stringify({ capacity: 5, group_enabled: true, group_max: 5 }),
  });
  const res = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({ answers: { name: '迟到的人' }, _t: 5000 }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /名额已满/);

  const pub = await api(`/api/activity/signup/${cfg.token}`);
  assert.equal(pub.body.open, false);
  assert.equal(pub.body.reason, 'full');
});

test('名单默认打码，reveal 才返回完整号码', { skip }, async () => {
  const masked = await api(`/api/activity/activities/${activityId}/entries`);
  assert.equal(masked.status, 200);
  const zhang = masked.body.entries.find((e) => e.name === '张三');
  assert.equal(zhang.phone, '138****5678');
  assert.equal(zhang.data.phone, '138****5678', '自定义字段里的手机号也要打码');
  assert.equal(zhang.phone_masked, true);

  const revealed = await api(`/api/activity/activities/${activityId}/entries?reveal=1`);
  const full = revealed.body.entries.find((e) => e.name === '张三');
  assert.equal(full.phone, '13812345678');
  assert.equal(revealed.body.stats.used, 5);
});

test('标记到场：写入签到时间', { skip }, async () => {
  const list = await api(`/api/activity/activities/${activityId}/entries`);
  const target = list.body.entries.find((e) => e.name === '张三');
  const res = await api(`/api/activity/entries/${target.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ checked_in: true }),
  });
  assert.equal(res.status, 200);

  const after = await api(`/api/activity/activities/${activityId}/entries`);
  const row = after.body.entries.find((e) => e.id === target.id);
  assert.equal(row.status, 'checked_in');
  assert.ok(row.checked_in_at);
  assert.equal(after.body.stats.checked_in >= 1, true);
});

test('导出名单与空白报名表都是可下载的 xlsx', { skip }, async () => {
  const entries = await api(`/api/activity/activities/${activityId}/entries/export`);
  assert.equal(entries.status, 200);
  assert.ok(Buffer.isBuffer(entries.body));
  assert.ok(entries.body.length > 3000, 'xlsx 不该是空文件');
  assert.equal(entries.body.subarray(0, 2).toString(), 'PK', 'xlsx 是 zip 容器');

  const blank = await api(`/api/activity/activities/${activityId}/entries/blank`);
  assert.equal(blank.status, 200);
  assert.equal(blank.body.subarray(0, 2).toString(), 'PK');
});

test('有人报名后：改字段类型被忽略、新增字段强制选填、删字段转隐藏', { skip }, async () => {
  const res = await api(`/api/activity/activities/${activityId}/signup`, {
    method: 'POST',
    body: JSON.stringify({
      fields: [
        { key: 'name', type: 'textarea', label: '姓名', required: true },
        { key: 'newfield', type: 'text', label: '新问题', required: true },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const byKey = Object.fromEntries(res.body.form.fields.map((f) => [f.key, f]));
  assert.equal(byKey.name.type, 'text', '类型沿用旧值');
  assert.equal(byKey.newfield.required, false, '新增字段只能选填');
  assert.equal(byKey.phone.hidden, true, '被删掉的手机号转为隐藏');
});

test('关闭报名：公开页与提交同时失效', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  const closed = await api(`/api/activity/activities/${activityId}/signup/status`, {
    method: 'POST',
    body: JSON.stringify({ status: 'closed' }),
  });
  assert.equal(closed.status, 200);

  const pub = await api(`/api/activity/signup/${cfg.token}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.open, false);
  assert.equal(pub.body.reason, 'closed');

  const submit = await api(`/api/activity/signup/${cfg.token}`, {
    method: 'POST',
    body: JSON.stringify({ answers: { name: '关门后的人' }, _t: 5000 }),
  });
  assert.equal(submit.status, 400);
  assert.match(submit.body.error, /报名已结束/);
});

test('重置 token：旧链接立即失效', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  const reset = await api(`/api/activity/activities/${activityId}/signup/token`, { method: 'POST' });
  assert.equal(reset.status, 200);
  assert.notEqual(reset.body.token, cfg.token);

  const old = await api(`/api/activity/signup/${cfg.token}`);
  assert.equal(old.status, 404);
  const fresh = await api(`/api/activity/signup/${reset.body.token}`);
  assert.equal(fresh.status, 200);
});

test('关停报名入口后，公开链接失效但名单还在', { skip }, async () => {
  const { body: cfg } = await api(`/api/activity/activities/${activityId}/signup`);
  const off = await api(`/api/activity/activities/${activityId}/signup`, { method: 'DELETE' });
  assert.equal(off.status, 200);

  const pub = await api(`/api/activity/signup/${cfg.token}`);
  assert.equal(pub.status, 404);

  const list = await api(`/api/activity/activities/${activityId}/entries`);
  assert.equal(list.status, 200);
  assert.ok(list.body.total > 0, '关停入口不清数据');
});

// 一个连接就能确定性地发现事务内再次向池借连接的问题。
test('单连接池并发报名、北京时间往返及旧表日期迁移', { skip, timeout: 10000 }, async () => {
  const close = '2099-12-10T09:00';
  const form = await api(`/api/activity/activities/${activityId}/signup`, {
    method: 'PUT', body: JSON.stringify({ close_at: close, capacity: 30 }),
  });
  assert.equal(form.status, 200);
  assert.equal(form.body.form.close_at, '2099-12-10T01:00:00.000Z');
  await pool.query("UPDATE activity_signup_forms SET close_at = '2099-12-10 09:00:00', times_utc = 0, status = 'open' WHERE activity_id = ?", [activityId]);
  await ensureActivitySchema(pool);
  await ensureActivitySchema(pool);
  const fresh = await api(`/api/activity/activities/${activityId}/signup`);
  assert.equal(fresh.body.form.close_at, form.body.form.close_at);
  const submitted = await Promise.all(Array.from({ length: 5 }, (_, i) => api(`/api/activity/signup/${fresh.body.token}`, {
    method: 'POST', body: JSON.stringify({ answers: { name: `并发报名${i}` }, _t: 5000 }),
  })));
  for (const result of submitted) assert.equal(result.status, 200, JSON.stringify(result.body));
});
