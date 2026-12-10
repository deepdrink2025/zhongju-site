import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { cloudFixture, uploadClient } from './cloud-fixture.mjs';
import { cleanUploads } from '../src/uploads.js';
let cloud;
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
import { randomBytes } from 'node:crypto';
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
  cloud = await cloudFixture();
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
  await cloud.close();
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
  return uploadClient(base,token).small({purpose:'asset',target:id,day:dayId,mime:'image/jpeg',name:'现场照片.jpg',note},buf);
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

test('上传会话拒绝无权申请、跨账号提交及撤销后登记', async () => {
  const { id } = await fixture();
  const { request } = uploadClient(base, token);
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: account('outsider'), password: PASSWORD }),
  });
  const other = uploadClient(base, (await login.json()).token);
  const spec = { purpose: 'asset', target: id, mime: 'text/plain', name: 'note.txt', size: 5 };
  assert.equal((await other.request('', 'POST', spec)).status, 403);
  const init = await request('', 'POST', spec);
  assert.equal(init.status, 200);
  assert.equal((await other.request('/' + init.body.id + '/complete', 'POST')).status, 404);
  await api('/activities/' + id, { method: 'DELETE' });
  assert.equal((await request('/' + init.body.id + '/complete', 'POST')).status, 404);
  assert.equal(
    (
      await fetch(base + '/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spec),
      })
    ).status,
    401
  );
});

test('头像直传重新编码，草稿只绑定一次，停用名片停止公开签名', async () => {
  const image = await sharp({ create: { width: 20, height: 16, channels: 3, background: '#fb2' } })
    .png()
    .toBuffer();
  const spec = { purpose: 'avatar', target: '', mime: 'image/png', name: 'avatar.png' };
  const { small } = uploadClient(base, token);
  assert.equal((await small(spec, Buffer.from('invalid image'))).status, 400);
  const up = await small(spec, image);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const body = { name: '头像测试', phone: '13800000000', avatarUpload: up.body.avatarUpload };
  const post = () =>
    fetch(base + '/api/cards', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
  const created = await post();
  assert.equal(created.status, 200);
  assert.equal((await post()).status, 403);
  const { record } = await created.json();
  const avatar = await fetch(base + record.avatar, { redirect: 'manual' });
  assert.equal(avatar.status, 302);
  const bytes = Buffer.from(await (await fetch(avatar.headers.get('location'))).arrayBuffer());
  const m = await sharp(bytes).metadata();
  assert.deepEqual([m.format, m.width, m.height], ['jpeg', 180, 180]);
  await fetch(base + '/api/cards/' + record.shortCode + '/status', {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: '{"status":"disabled"}',
  });
  assert.equal((await fetch(base + record.avatar)).status, 401);
});

test('合同及凭证原件签读、历史文件校验迁移与重复执行', async () => {
  const { id } = await fixture();
  const [[user]] = await pool.query('SELECT id FROM users WHERE username=?', [account('actadmin')]);
  const [customer] = await pool.query('INSERT INTO contract_customers (name) VALUES (?)', [
    account('合同客户'),
  ]);
  const [contract] = await pool.query(
    "INSERT INTO contracts (code,name,type,customer_id,owner_user_id,sign_date,start_date,end_date) VALUES (?,'样例','劳务派遣',?,1,CURDATE(),CURDATE(),CURDATE())",
    [account('OSS'), customer.insertId]
  );
  const [exp] = await pool.query(
    "INSERT INTO activity_expenses (activity_id,category,amount) VALUES (?,'其他',1)",
    [id]
  );
  const pdf = Buffer.from('%PDF-1.4\nfixture'),
    mime = 'application/pdf';
  const { small } = uploadClient(base, token);
  const c = await small({ purpose: 'contract', target: contract.insertId, mime, name: '合同.pdf' }, pdf);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const e = await small(
    { purpose: 'expense', target: exp.insertId, activity: id, mime, name: '收据.pdf' },
    pdf
  );
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const routes = [
    '/api/contract/files/' + c.body.file.id + '/download?inline=1',
    '/api/activity/activities/' + id + '/expenses/files/' + e.body.id + '/display',
  ];
  for (const route of routes) {
    const r = await fetch(base + route, { headers: authHeaders({ 'X-File-Location': '1' }) });
    assert.equal(r.status, 200);
    const { url } = await r.json();
    const signed = new URL(url);
    assert.equal(signed.searchParams.get('x-oss-expires'), '300');
    assert.ok(!url.includes(token));
    assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), pdf);
  }
  const old = 'legacy-' + suffix + '.pdf';
  fs.writeFileSync(path.join(FILES_DIR, old), pdf);
  const sha = createHash('sha256').update(pdf).digest('hex');
  const [insert] = await pool.query(
    'INSERT INTO contract_files (contract_id,original_name,stored_name,size,sha256,uploaded_by) VALUES (?,?,?,?,?,?)',
    [contract.insertId, '旧合同.pdf', old, pdf.length, sha, user.id]
  );
  const migrate = (args) =>
    promisify(execFile)(process.execPath, [
      new URL('../src/migrate-storage.js', import.meta.url).pathname,
      '--table=contract_files',
      ...args,
    ]);
  assert.match((await migrate([])).stdout, /"applied":false/);
  await migrate(['--apply']);
  const [[row]] = await pool.query('SELECT stored_name FROM contract_files WHERE id=?', [insert.insertId]);
  assert.ok(row.stored_name.startsWith('objects/contract/'));
  assert.deepEqual(cloud.objects.get(row.stored_name), pdf);
  assert.equal((await migrate(['--apply'])).stdout, '');
  assert.deepEqual(fs.readFileSync(path.join(FILES_DIR, old)), pdf);
  const extra = await small(
    { purpose: 'expense', target: exp.insertId, activity: id, mime, name: '补充.pdf' },
    pdf
  );
  const extraUrl = '/activities/' + id + '/expenses/' + exp.insertId + '/files/' + extra.body.id;
  assert.equal((await api(extraUrl, { method: 'DELETE' })).status, 200);
  assert.equal((await api(extraUrl, { method: 'DELETE' })).status, 404);
  await api('/activities/' + id + '/expenses/' + exp.insertId, { method: 'DELETE' });
  await cleanUploads(pool);
  assert.equal((await fetch(base + routes[1], { headers: authHeaders() })).status, 404);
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

test('OSS 分片续传、重复完成与过期清理', async () => {
  const {id,dayId} = await fixture();
  const {request} = uploadClient(base,token);
  const size = 16*1024**2+1;
  const spec = {purpose:'asset',target:id,day:dayId,mime:'text/plain',name:'议程.txt',size};
  const {body:created,status} = await request('','POST',spec);
  assert.equal(status,200,JSON.stringify(created));
  const p = '/'+created.id;
  const {body:{partSize}} = await request(p);
  assert.equal((await request(p+'/parts','POST',{numbers:[4]})).status,400);
  for (let n=1;n<=3;n++) {
    const {body:{urls}} = await request(p+'/parts','POST',{numbers:[n]});
    const b=Buffer.alloc(Math.min(partSize,size-(n-1)*partSize),65);
    assert.equal((await fetch(urls[n],{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:b})).status,200);
    const resume=await request(p);
    assert.deepEqual(resume.body.received,Array.from({length:n},(_,i)=>i+1));
  }
  const [a,b]=await Promise.all([request(p+'/complete','POST'),request(p+'/complete','POST')]);
  assert.equal(a.status,200,JSON.stringify(a.body));
  assert.deepEqual(a.body,b.body);
  const next=await request('','POST',spec);
  await request('/'+next.body.id,'DELETE');
  await cleanUploads(pool);
  assert.equal((await request('/'+next.body.id)).status,404);
  assert.equal(cloud.uploads.size,0);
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
  assert.ok(art.body.html.includes('x-oss-signature='), '应引用素材图');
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

test('无音轨视频经 IMS 异步处理，重启后接续同一云任务',async()=>{
  const {id}=await fixture();
  const video=Buffer.alloc(2048);
  video.write('ftyp',4);
  const up=await uploadClient(base,token).small({purpose:'asset',target:id,mime:'video/mp4',name:'silent.mp4',note:'无声录像'},video);
  assert.equal(up.status,200,JSON.stringify(up.body));
  const assetId=up.body.asset.id;
  for(let i=0;i<8;i++){
    await pool.query("UPDATE activity_jobs SET started_at=NULL WHERE asset_id=? AND status='queued'",[assetId]);
    await createActivityWorker(pool,{filesDir:FILES_DIR}).runOnce();
  }
  const [[asset]]=await pool.query('SELECT * FROM activity_assets WHERE id=?',[assetId]);
  assert.equal(asset.status,'ready',asset.status_note);
  assert.equal(Number(asset.duration),2);
  assert.notEqual(asset.stored_name,asset.playback_name);
  assert.ok(asset.thumb_name);
  assert.equal(cloud.submitted.length,1);
  const play=await fetch(base+'/api/activity/assets/'+assetId+'/play',{headers:authHeaders()});
  assert.equal(play.status,200);
  assert.deepEqual(Buffer.from(await play.arrayBuffer()),video);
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
