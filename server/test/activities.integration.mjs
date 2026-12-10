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
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { pool, ensureSchema } from '../src/db.js';
import { createApp } from '../src/app.js';
import { cleanExpiredUploads, createActivityWorker } from '../src/activities/worker.js';
import { hashPassword } from '../src/contracts/util.js';

if (process.env.RUN_ACTIVITY_INTEGRATION !== '1' || !/^zhongju_test_[a-f0-9]{8,}$/.test(process.env.DB_NAME || '')) {
  throw new Error('需要开启 RUN_ACTIVITY_INTEGRATION=1 且使用隔离库 zhongju_test_<random>');
}

const FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-act-'));
process.env.FILES_DIR = FILES_DIR;
process.env.ASR_PROVIDER = 'off';
delete process.env.AI_API_KEY;

const account = (name) => name + suffix;
const suffix = randomBytes(4).toString('hex');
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
      account(username),
      role,
      salt,
      hash,
    ]);
  }

  const app = createApp({ pool, dailyLimit: 5, loginLimit: 50 });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: account('actadmin'), password: PASSWORD }),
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

async function fixture() {
  const created = await api('/activities', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '集成测试培训', activity_date: '2026-11-18' }),
  });
  assert.equal(created.status, 200);
  const { body } = await api(`/activities/${created.body.id}`);
  return { id: created.body.id, dayId: body.days[0].id };
}

async function uploadPhoto(id, dayId, note = '活动现场') {
  const buf = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#3b6ea5' } }).jpeg().toBuffer();
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'image/jpeg' }), '现场照片.jpg');
  form.append('day_id', String(dayId));
  if (note) form.append('note', note);
  return api(`/activities/${id}/assets`, { method: 'POST', body: form });
}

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

});

test('素材：图片直传需要说明，成功后可以预览', async () => {
  const { id, dayId } = await fixture();
  assert.equal((await uploadPhoto(id, dayId, '')).status, 400);
  const up = await uploadPhoto(id, dayId);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.asset.kind, 'image');
  assert.equal(up.body.asset.status, 'ready');
  assert.equal(up.body.asset.original_name, '现场照片.jpg');

  const thumb = await fetch(`${base}/api/activity/assets/${up.body.asset.id}/thumb?token=${token}`);
  assert.equal(thumb.status, 200);
  assert.match(thumb.headers.get('content-type') || '', /image\/jpeg/);
  const bytes = Buffer.from(await thumb.arrayBuffer());
  assert.ok(bytes.length > 1000, '缩略图应有内容');

});

test('素材：6MB 文件走分片上传（2 片）并能断点续传', async () => {
  const { id, dayId } = await fixture();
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
    body: JSON.stringify({ day_id: dayId }),
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.asset.kind, 'doc');
  assert.equal(done.body.asset.size, size);
});

test('政府汇报下载：中文跨页、原生 PDF 与实时台账', async () => {
  const { id } = await fixture();
  const content = {
    title: '中文汇报', subtitle: '活动总结',
    sections: [{ heading: '一、基本情况', paragraphs: Array(45).fill('本次活动已完成。'), bullets: ['后续工作安排'] }],
    closing: '特此报告。',
  };
  const [art] = await pool.query(
    "INSERT INTO activity_artifacts (activity_id, kind, title, content_json, html) VALUES (?, 'gov_report', ?, ?, ?)",
    [id, content.title, JSON.stringify(content), '<p>预览稿：旧金额 6789.00</p>']
  );
  await pool.query('INSERT INTO activity_expenses (activity_id, category, amount) VALUES (?, ?, ?)', [id, '其他', 120.35]);
  const url = `${base}/api/activity/artifacts/${art.insertId}/pdf`;
  assert.equal((await fetch(url)).status, 401);
  const res = await fetch(url, { headers: authHeaders() });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/pdf/);
  assert.match(res.headers.get('content-disposition'), /attachment/);
  const { extractText } = await import('unpdf');
  const { totalPages, text } = await extractText(new Uint8Array(await res.arrayBuffer()), { mergePages: true });
  assert.ok(totalPages > 1);
  const normalized = text.replace(/\s/g, '');
  for (const part of ['中文汇报', '基本情况', '后续工作安排', '财务台账', '120.35', '共1笔支出', '特此报告']) {
    assert.ok(normalized.includes(part), part);
  }
  assert.doesNotMatch(normalized, /预览稿|6789/);
});

test('生成物：无 AI key 时走降级骨架，仍产出可读 HTML', async () => {
  const { id, dayId } = await fixture();
  const photo = await uploadPhoto(id, dayId);
  assert.equal(photo.status, 200);
  const req = await api(`/activities/${id}/summary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_id: dayId }),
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
  const exported = await fetch(`${base}/api/activity/artifacts/${artId}/html`, { headers: authHeaders() });
  assert.equal(exported.status, 200);
  const html = await exported.text();
  assert.match(html, /data:image\/jpeg;base64,/);
  assert.ok(!html.includes(token) && !html.includes('__TOKEN__') && !html.includes('/api/activity/assets/'));

  const hidden = await uploadPhoto(id, dayId, '后台资料');
  assert.equal(hidden.status, 200);
  // 正文中的数字不能为另一张图片授权，即便这张图片另在活动主页公开。
  const hiddenId = hidden.body.asset.id;
  await pool.query('UPDATE activity_artifacts SET html = CONCAT(html, ?) WHERE id = ?', [`现场 ${hiddenId} 人`, artId]);
  await pool.query('UPDATE activity_assets SET pub_visible = 1 WHERE id = ?', [hiddenId]);
  const published = await api(`/artifacts/${artId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'published' }),
  });
  assert.equal(published.status, 200);
  const pub = published.body.public_token;
  const publicPhoto = (assetId) => fetch(`${base}/api/activity/pub/assets/${assetId}/display?token=${pub}`);
  assert.equal((await publicPhoto(photo.body.asset.id)).status, 200);
  assert.equal((await publicPhoto(hiddenId)).status, 404);
  await api(`/activities/${id}`, { method: 'DELETE' });
  assert.equal((await fetch(`${base}/api/activity/pub/a/${pub}`)).status, 404);
  assert.equal((await publicPhoto(photo.body.asset.id)).status, 404);

});

test('权限：其他活动管理员只能在列表里看到，不能打开或修改', async () => {
  const { id, dayId } = await fixture();

  await pool.query('UPDATE activities SET budget_total = 125, budget_items = ?, budget_from_plan = 1 WHERE id = ?', ['{"其他":125}', id]);
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: account('outsider'), password: PASSWORD }),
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
  for (const key of ['budget_total', 'budget_items', 'budget_from_plan', 'ai_brief', 'public_token']) {
    assert.ok(!Object.hasOwn(row, key), key);
  }

  const add = await api(`/activities/${id}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: account('viewer1'), role: 'viewer' }),
  });
  assert.equal(add.status, 404);

  const vlogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: account('viewer1'), password: PASSWORD }),
  });
  const viewer = await vlogin.json();
  const canView = await fetch(`${base}/api/activity/activities/${id}`, {
    headers: { Authorization: `Bearer ${viewer.token}` },
  });
  assert.equal(canView.status, 403);

  const cannotGenerate = await fetch(`${base}/api/activity/activities/${id}/summary`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${viewer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_id: dayId }),
  });
  assert.equal(cannotGenerate.status, 403);
});

test('列表、备注与删除', async () => {
  const { id, dayId } = await fixture();
  const photo = await uploadPhoto(id, dayId);
  assert.equal(photo.status, 200);
  const list = await api('/activities?page=1&page_size=10');
  assert.equal(list.status, 200);
  assert.ok(list.body.total >= 1);
  assert.equal(list.body.activities.find((row) => row.id === id).asset_count, 1);

  const patch = await api(`/assets/${photo.body.asset.id}`, {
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

test('旧素材的客户端 MIME 不参与内联展示，公开入口拒绝无效图片', async () => {
  const { id } = await fixture();
  const dir = path.join(FILES_DIR, 'activities', String(id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sample.jpg'), 'ordinary text fixture');
  const [row] = await pool.query(
    "INSERT INTO activity_assets (activity_id, kind, original_name, stored_name, mime, pub_visible) VALUES (?, 'image', 'sample.jpg', 'sample.jpg', 'text/plain', 1)",
    [id]
  );
  const display = await fetch(`${base}/api/activity/assets/${row.insertId}/display`, { headers: authHeaders() });
  assert.match(display.headers.get('content-disposition'), /attachment/);
  assert.match(display.headers.get('content-type'), /application\/octet-stream/);
  const pub = await api(`/activities/${id}/pub`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":true}' });
  assert.equal(pub.status, 200);
  assert.equal((await fetch(`${base}/api/activity/pub/assets/${row.insertId}/display?token=${pub.body.public_token}`)).status, 404);
});

test('无音轨视频在中断重试后保存完整播放版', async () => {
  const { id } = await fixture();
  const file = path.join(FILES_DIR, 'silent.mp4');
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:d=2', '-an', '-c:v', 'libx264', file]);
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(file), Buffer.alloc(65536)], { type: 'video/mp4' }), 'silent.mp4');
  form.append('note', '无声录像');
  const uploaded = await api(`/activities/${id}/assets`, { method: 'POST', body: form });
  assert.equal(uploaded.status, 200);
  const assetId = uploaded.body.asset.id;
  const [[job]] = await pool.query('SELECT id FROM activity_jobs WHERE asset_id = ?', [assetId]);
  const dir = path.join(FILES_DIR, 'activities', String(id));
  const [[original]] = await pool.query('SELECT stored_name FROM activity_assets WHERE id = ?', [assetId]);
  fs.writeFileSync(path.join(dir, `p_${path.parse(original.stored_name).name}.mp4`), 'interrupted');
  const staging = path.join(dir, 'tmp', `job-${job.id}`);
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, `video-${assetId}.mp4`), 'interrupted');
  const worker = createActivityWorker(pool, { filesDir: FILES_DIR });
  await worker.runOnce();
  const [[asset]] = await pool.query('SELECT * FROM activity_assets WHERE id = ?', [assetId]);
  assert.equal(asset.status, 'ready', asset.status_note);
  assert.equal(asset.stored_name, `video-${assetId}.mp4`);
  assert.match(asset.status_note, /没有音轨/);
  assert.ok(Number(asset.duration) >= 1.9);
  const play = await fetch(`${base}/api/activity/assets/${assetId}/play`, { headers: authHeaders() });
  assert.equal(play.status, 200);
  assert.ok((await play.arrayBuffer()).byteLength > 1000);
});

test('清理过期会话、孤立分片和合并文件，同时保留有效会话', async () => {
  const { id } = await fixture();
  const tmp = path.join(FILES_DIR, 'activities', '_tmp');
  const ids = [];
  for (const state of ['expired', 'active', 'orphan']) {
    const session = randomBytes(16).toString('hex');
    ids.push(session);
    if (state !== 'orphan') {
      await pool.query(`INSERT INTO upload_sessions
        (id, activity_id, fingerprint, filename, size, chunk_size, total_chunks, expires_at)
        VALUES (?, ?, ?, 'photo.jpg', 10, 10, 1, TIMESTAMPADD(DAY, ?, NOW()))`, [session, id, session, state === 'expired' ? -1 : 1]);
    }
    fs.mkdirSync(path.join(tmp, session));
    fs.writeFileSync(path.join(tmp, session, '0.part'), 'part');
    fs.writeFileSync(path.join(tmp, session + '-full'), 'assembled');
    for (const name of [session, session + '-full']) fs.utimesSync(path.join(tmp, name), 1, 1);
  }
  await cleanExpiredUploads(pool, FILES_DIR);
  await cleanExpiredUploads(pool, FILES_DIR);
  for (const session of ids) {
    assert.equal(fs.existsSync(path.join(tmp, session)), session === ids[1]);
    assert.equal(fs.existsSync(path.join(tmp, session + '-full')), session === ids[1]);
    const [rows] = await pool.query('SELECT id FROM upload_sessions WHERE id = ?', [session]);
    assert.equal(rows.length, session === ids[1] ? 1 : 0);
  }
});

test('双角色账号可以进入两个模块，活动设置仍按创建人授权', async () => {
  const post = (data) => ({ method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(data) });
  const username = account('dual');
  const created = await fetch(`${base}/api/contract/users`, post({
    name: '双角色账号', username, password: PASSWORD, roles: ['activity_admin', 'contract_admin'],
  }));
  assert.equal(created.status, 200);
  const login = await fetch(`${base}/api/auth/login`, post({ username, password: PASSWORD }));
  const dual = await login.json();
  assert.deepEqual(dual.user.roles, ['contract_admin', 'activity_admin']);
  const headers = { Authorization: `Bearer ${dual.token}` };
  for (const url of ['/api/contract/contracts', '/api/activity/activities']) {
    assert.equal((await fetch(base + url, { headers })).status, 200);
  }
  const other = await fixture();
  assert.equal((await api(`/activities/${other.id}`, { headers })).status, 403);
  const own = await api('/activities', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '双角色活动', activity_date: '2026-11-18' }),
  });
  assert.equal(own.status, 200);
  const detail = await api(`/activities/${own.body.id}`, { headers });
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.body.ai).sort(), ['asr', 'asr_model', 'model', 'text', 'vision']);
});
