/**
 * 活动模块端到端集成测试（需要真实 MySQL）
 *
 * 运行前提：
 *   RUN_ACTIVITY_INTEGRATION=1 DB_NAME=zhongju_test_xxxxxxxx \
 *   DB_HOST=127.0.0.1 DB_PORT=3307 DB_USER=root DB_PASSWORD=xxx \
 *   node --test test/activities.integration.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { pool, ensureSchema } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createActivityWorker } from '../src/activities/worker.js';
import { hashPassword } from '../src/contracts/util.js';

if (process.env.RUN_ACTIVITY_INTEGRATION !== '1' || !/^zhongju_test_[a-f0-9]{8,}$/.test(process.env.DB_NAME || '')) {
  throw new Error('需要开启 RUN_ACTIVITY_INTEGRATION=1 且使用隔离库 zhongju_test_<random>');
}

const FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-act-'));
process.env.FILES_DIR = FILES_DIR;
process.env.ASR_PROVIDER = 'off';
delete process.env.AI_API_KEY;

const PASSWORD = 'integration-act-pass';
let server;
let base;
let token;

function authHeaders(extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

async function api(pathName, opts = {}) {
  const res = await fetch(`${base}/api/activity${pathName}`, {
    ...opts,
    headers: { ...authHeaders(), ...(opts.headers || {}) },
  });
  const text = await res.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

test.before(async () => {
  await ensureSchema();
  // 另外两个是活动管理员：能在列表里看到别人的活动，但不能打开
  for (const [name, username, role] of [
    ['主管理员', 'actadmin', 'admin'],
    ['活动管理员甲', 'outsider', 'activity_admin'],
    ['活动管理员乙', 'viewer1', 'activity_admin'],
  ]) {
    const { salt, hash } = hashPassword(PASSWORD);
    await pool.query('INSERT INTO users (name, username, role, salt, password_hash) VALUES (?, ?, ?, ?, ?)', [
      name,
      username,
      role,
      salt,
      hash,
    ]);
  }

  const app = createApp({ pool, dailyLimit: 5, loginLimit: 50 });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'actadmin', password: PASSWORD }),
  });
  const data = await res.json();
  assert.ok(data.token, '登录应返回 token');
  token = data.token;
});

test.after(async () => {
  server?.close();
  await pool.end().catch(() => {});
  fs.rmSync(FILES_DIR, { recursive: true, force: true });
});

test('活动：只填名称与日期即可创建，自动生成日期分段', async () => {
  const created = await api('/activities', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '集成测试培训', activity_date: '2026-11-18', tags: ['培训', '内部'] }),
  });
  assert.equal(created.status, 200);
  assert.ok(created.body.id);

  const detail = await api(`/activities/${created.body.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.activity.title, '集成测试培训');
  assert.deepEqual(detail.body.activity.tags, ['培训', '内部']);
  assert.equal(detail.body.days.length, 1);
  assert.match(detail.body.days[0].label, /第 1 天/);

  // 缺少名称或日期应 400
  const bad = await api('/activities', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '' }),
  });
  assert.equal(bad.status, 400);

  globalThis.__activityId = created.body.id;
  globalThis.__dayId = detail.body.days[0].id;
});

test('素材：图片直传后生成缩略图并可直接预览', async () => {
  const id = globalThis.__activityId;
  const buf = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#3b6ea5' } })
    .jpeg()
    .toBuffer();
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'image/jpeg' }), '现场照片.jpg');
  form.append('day_id', String(globalThis.__dayId));

  const up = await api(`/activities/${id}/assets`, { method: 'POST', body: form });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.asset.kind, 'image');
  assert.equal(up.body.asset.status, 'ready');
  assert.equal(up.body.asset.original_name, '现场照片.jpg');

  const thumb = await fetch(`${base}/api/activity/assets/${up.body.asset.id}/thumb?token=${token}`);
  assert.equal(thumb.status, 200);
  assert.match(thumb.headers.get('content-type') || '', /image\/jpeg/);
  const bytes = Buffer.from(await thumb.arrayBuffer());
  assert.ok(bytes.length > 1000, '缩略图应有内容');

  globalThis.__imageId = up.body.asset.id;
});

test('素材：6MB 文件走分片上传（2 片）并能断点续传', async () => {
  const id = globalThis.__activityId;
  const size = 6 * 1024 * 1024;
  const payload = Buffer.alloc(size, 7);

  const init = await api('/uploads/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activity_id: id, filename: '议程.pdf', size, mime: 'application/pdf', fingerprint: 'fp-agenda-1' }),
  });
  assert.equal(init.status, 200, JSON.stringify(init.body));
  assert.equal(init.body.total_chunks, 2);
  assert.deepEqual(init.body.received, []);

  // 只传第 1 片，模拟中断
  const part = payload.subarray(0, init.body.chunk_size);
  const c0 = await fetch(`${base}/api/activity/uploads/${init.body.upload_id}/chunk/0`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
    body: part,
  });
  assert.equal(c0.status, 200);

  // 重新 init：应识别同一文件并返回已收分片
  const resume = await api('/uploads/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activity_id: id, filename: '议程.pdf', size, mime: 'application/pdf', fingerprint: 'fp-agenda-1' }),
  });
  assert.equal(resume.body.resumed, true);
  assert.deepEqual(resume.body.received, [0]);

  const c1 = await fetch(`${base}/api/activity/uploads/${init.body.upload_id}/chunk/1`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
    body: payload.subarray(init.body.chunk_size),
  });
  assert.equal(c1.status, 200);

  const done = await api(`/uploads/${init.body.upload_id}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_id: globalThis.__dayId }),
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.asset.kind, 'doc');
  assert.equal(done.body.asset.size, size);
  globalThis.__docId = done.body.asset.id;
});

test('生成物：无 AI key 时走降级骨架，仍产出可读 HTML', async () => {
  const id = globalThis.__activityId;
  const req = await api(`/activities/${id}/summary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_id: globalThis.__dayId }),
  });
  assert.equal(req.status, 200, JSON.stringify(req.body));

  const worker = createActivityWorker(pool, { filesDir: FILES_DIR, intervalMs: 60000 });
  for (let i = 0; i < 4; i++) await worker.runOnce();

  const arts = await api(`/activities/${id}/artifacts`);
  assert.equal(arts.status, 200);
  assert.ok(arts.body.artifacts.length >= 1, '应生成一条生成物');
  const artId = arts.body.artifacts[0].id;

  const art = await api(`/artifacts/${artId}`);
  assert.equal(art.status, 200);
  assert.ok(art.body.html.includes('集成测试培训'), '渲染结果应包含活动名');
  assert.ok(art.body.html.includes('/api/activity/assets/'), '应引用素材图');
  assert.ok(art.body.html.includes('noindex'));
  assert.ok(!art.body.html.includes('__TOKEN__'), '预览时应已替换 token 占位');
});

test('权限：其他活动管理员只能在列表里看到，不能打开或修改', async () => {
  const id = globalThis.__activityId;

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'outsider', password: PASSWORD }),
  });
  const outsider = await login.json();
  assert.equal(outsider.user.role, 'activity_admin');
  const res = await fetch(`${base}/api/activity/activities/${id}`, {
    headers: { Authorization: `Bearer ${outsider.token}` },
  });
  assert.equal(res.status, 403);

  const list = await fetch(`${base}/api/activity/activities?page=1&page_size=10`, {
    headers: { Authorization: `Bearer ${outsider.token}` },
  });
  const listed = await list.json();
  assert.equal(list.status, 200);
  const row = listed.activities.find((item) => item.id === id);
  assert.ok(row, '列表里应能看到别人创建的活动');
  assert.equal(row.can_edit, false);

  const add = await api(`/activities/${id}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'viewer1', role: 'viewer' }),
  });
  assert.equal(add.status, 200);

  const vlogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'viewer1', password: PASSWORD }),
  });
  const viewer = await vlogin.json();
  const canView = await fetch(`${base}/api/activity/activities/${id}`, {
    headers: { Authorization: `Bearer ${viewer.token}` },
  });
  assert.equal(canView.status, 403);

  const cannotGenerate = await fetch(`${base}/api/activity/activities/${id}/summary`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${viewer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_id: globalThis.__dayId }),
  });
  assert.equal(cannotGenerate.status, 403);
});

test('列表、备注与删除', async () => {
  const id = globalThis.__activityId;
  const list = await api('/activities?page=1&page_size=10');
  assert.equal(list.status, 200);
  assert.ok(list.body.total >= 1);
  assert.equal(list.body.activities[0].asset_count, 2);

  const patch = await api(`/assets/${globalThis.__imageId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: '开班合影' }),
  });
  assert.equal(patch.status, 200);

  const del = await api(`/activities/${id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);

  const after = await api(`/activities/${id}`);
  assert.equal(after.status, 404);
});
