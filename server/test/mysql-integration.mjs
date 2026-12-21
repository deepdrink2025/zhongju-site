import { cloudFixture, uploadClient } from './cloud-fixture.mjs';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { pool, ensureSchema, migrateCardOwnership } from '../src/db.js';
import { createApp } from '../src/app.js';
import { contractDay, hashPassword } from '../src/contracts/util.js';

if (
  process.env.RUN_MYSQL_INTEGRATION !== '1' ||
  !/^zhongju_test_[a-f0-9]{8,}$/.test(process.env.DB_NAME || '')
)
  throw new Error(
    'Integration tests require an explicitly enabled, isolated zhongju_test_<random> database'
  );
const cloud = await cloudFixture();
let server;
try {
  // 1. 模拟升级前的旧表（无 owner_user_id、无 users 表）
  await pool.query(
    `CREATE TABLE cards (id VARCHAR(32) PRIMARY KEY, short_code VARCHAR(8) UNIQUE NOT NULL, name VARCHAR(64) NOT NULL, title VARCHAR(64) NOT NULL DEFAULT '', department VARCHAR(64) NOT NULL DEFAULT '', phone VARCHAR(16) NOT NULL, wechat VARCHAR(64) NOT NULL DEFAULT '', bio VARCHAR(128) NOT NULL DEFAULT '', avatar MEDIUMTEXT NULL, status ENUM('active','disabled') NOT NULL DEFAULT 'active', created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, owner_key CHAR(64) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
  await pool.query(
    'INSERT INTO cards (id,short_code,name,phone,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    ['history', 'abcd2345', '历史测试名片', '13800000000', 1, 1]
  );
  // 升级前的检索任务表，历史成功记录需保留，旧枚举需要支持排队。
  await pool.query(`CREATE TABLE crm_fetch_runs (
    id INT AUTO_INCREMENT PRIMARY KEY, profile_id INT NOT NULL,
    trigger_type ENUM('schedule','manual') NOT NULL DEFAULT 'manual',
    status ENUM('running','done','failed') NOT NULL DEFAULT 'running',
    fetched INT NOT NULL DEFAULT 0, inserted INT NOT NULL DEFAULT 0, review_count INT NOT NULL DEFAULT 0,
    skipped INT NOT NULL DEFAULT 0, error VARCHAR(500), started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME, INDEX idx_profile_started (profile_id, started_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query("INSERT INTO crm_fetch_runs (profile_id,status,started_at) VALUES (9999,'done','2020-01-01')");
  await ensureSchema();
  const [[legacyRun]] = await pool.query('SELECT status, tokens, heartbeat_at FROM crm_fetch_runs WHERE profile_id=9999');
  assert.deepEqual(legacyRun, { status: 'done', tokens: 0, heartbeat_at: null });
  const [[runType]] = await pool.query("SHOW COLUMNS FROM crm_fetch_runs LIKE 'status'");
  assert.ok(runType.Type.includes("'queued'"));

  // 2. 创建账号：仅 admin / contract_admin 两种登录角色
  const accounts = [
    ['主管理员', 'admin', 'admin', 'integration-admin-pass'],
    ['合同管理员', 'contract', 'contract_admin', 'integration-contract-pass'],
  ];
  for (const [name, username, role, password] of accounts) {
    const { salt, hash } = hashPassword(password);
    await pool.query(
      'INSERT INTO users (name, username, role, salt, password_hash) VALUES (?, ?, ?, ?, ?)',
      [name, username, role, salt, hash]
    );
  }
  // 3. 恢复旧版负责人外键，再验证存量合同和业务员账号的迁移
  await pool.query('ALTER TABLE contracts DROP FOREIGN KEY fk_ct_contracts_owner');
  await pool.query(
    'ALTER TABLE contracts ADD CONSTRAINT fk_legacy_contracts_owner FOREIGN KEY (owner_user_id) REFERENCES users(id)'
  );
  {
    const { salt, hash } = hashPassword('integration-staff-pass');
    const [staff] = await pool.query(
      'INSERT INTO users (name, username, role, salt, password_hash) VALUES (?, ?, ?, ?, ?)',
      ['业务员甲', 'staff', 'staff', salt, hash]
    );
    const [customer] = await pool.query('INSERT INTO contract_customers (name) VALUES (?)', ['历史单位']);
    await pool.query(
      `INSERT INTO contracts (code, name, type, customer_id, owner_user_id, sign_date, start_date, end_date)
       VALUES ('LEGACY-OWNER', '历史合同', '劳务派遣', ?, ?, '2025-12-31', '2026-01-01', '2026-12-31')`,
      [customer.insertId, staff.insertId],
    );
  }
  await ensureSchema(); // 幂等重跑：应停用 staff 并完成外键切换
  const [staffRow] = await pool.query("SELECT status FROM users WHERE username='staff'");
  assert.equal(staffRow[0].status, 'disabled');
  const [ownerRow] = await pool.query("SELECT id, status FROM contract_owners WHERE name='业务员甲'");
  assert.equal(ownerRow.length, 1);
  assert.equal(ownerRow[0].status, 'active');

  // 4. ensureSchema 已迁移存量名片归属，重复迁移应保持幂等
  assert.equal(await migrateCardOwnership(), 0);
  const [old] = await pool.query('SELECT name, owner_user_id FROM cards WHERE id=?', ['history']);
  assert.equal(old[0].name, '历史测试名片');
  assert.equal(Number(old[0].owner_user_id), 1);

  const app = createApp({ pool, dailyLimit: 2 });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (path, { method = 'GET', body, token } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() };
  };
  const login = async (username, password) => {
    const r = await req('/api/auth/login', { method: 'POST', body: { username, password } });
    return { status: r.status, token: r.data?.token };
  };
  const admin = (await login('admin', 'integration-admin-pass')).token;
  const contract = (await login('contract', 'integration-contract-pass')).token;
  assert.ok(admin && contract);
  assert.equal((await login('staff', 'integration-staff-pass')).status, 401);
  const legacy = await req('/api/contract/contracts?q=LEGACY-OWNER', { token: contract });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.data.contracts[0].owner_name, '业务员甲');

  // 5. 名片仅主管理员可创建，配额按账号统计
  const card = {
    name: '集成测试',
    phone: '13800000000',
    title: '原职位',
    department: '测试部',
    wechat: '',
    bio: '',
    avatar: '',
  };
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, () => req('/api/cards', { method: 'POST', body: card, token: admin }))
  );
  assert.equal(concurrent.filter((result) => result.status === 200).length, 2);
  assert.equal(concurrent.filter((result) => result.status === 429).length, 3);
  assert.equal((await req('/api/cards', { method: 'POST', body: card, token: contract })).status, 403);
  const code = concurrent.find((result) => result.status === 200).data.record.shortCode;
  const edited = await req(`/api/cards/${code}`, {
    method: 'PUT',
    body: { ...card, title: '新职位' },
    token: admin,
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.record.shortCode, code);

  // 6. 分页与转义搜索
  const seed = [];
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  for (let i = 0; i < 501; i++) {
    let n = i,
      s = '';
    for (let p = 0; p < 6; p++) {
      s = alphabet[n % alphabet.length] + s;
      n = Math.floor(n / alphabet.length);
    }
    seed.push(['seed' + i, 'zz' + s, i === 0 ? 'literal%_=' : '分页名片', '13800000000', i + 10, i + 10, 1]);
  }
  await pool.query(
    'INSERT INTO cards (id,short_code,name,phone,created_at,updated_at,owner_user_id) VALUES ?',
    [seed]
  );
  const last = await req('/api/cards?limit=100&offset=500', { token: admin });
  assert.equal(last.status, 200);
  assert.equal(last.data.total, 504);
  assert.equal(last.data.items.length, 4);
  const escaped = await req('/api/cards?q=' + encodeURIComponent('literal%_='), { token: admin });
  assert.equal(escaped.status, 200);
  assert.equal(escaped.data.total, 1);

  // 7. 合同业务负责人：新姓名自动建档、按 id 选择、非法 id 拒绝
  const future = (n) => contractDay(new Date(Date.now() + n * 86400000));
  const baseBody = {
    name: '集成测试合同',
    type: '劳务派遣',
    customer_name: '德州某某机械有限公司',
    sign_date: future(-1),
    start_date: future(0),
    end_date: future(365),
    invoice_type: '全额专票',
  };
  const created = await req('/api/contract/contracts', {
    method: 'POST',
    token: contract,
    body: { ...baseBody, owner_name: '王新员' },
  });
  assert.equal(created.status, 200);
  const owners = (await req('/api/contract/owners', { token: contract })).data.owners;
  const owner = owners.find((o) => o.name === '王新员');
  assert.ok(owner);

  const ownerFilter = `owner_id=${owner.id}`;
  const list = await req(`/api/contract/contracts?${ownerFilter}`, { token: contract });
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.contracts.map(({ id, owner_name }) => ({ id, owner_name })), [
    { id: created.data.id, owner_name: owner.name },
  ]);
  const detail = await req(`/api/contract/contracts/${created.data.id}`, { token: contract });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.contract.owner_name, owner.name);

  const contracts = '/api/contract/contracts';
  const exportSheet = async (query, token = admin) => {
    const exported = await fetch(`${base}${contracts}/export?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(exported.status, 200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await exported.arrayBuffer()));
    return workbook.getWorksheet('合同台账');
  };
  const sheet = await exportSheet(ownerFilter, contract);
  assert.equal(sheet.getCell('F1').value, '业务负责人');
  assert.equal(sheet.getCell('F2').value, owner.name);

  assert.equal(
    (
      await req('/api/contract/contracts', {
        method: 'POST',
        token: admin,
        body: { ...baseBody, owner_user_id: owner.id },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await req('/api/contract/contracts', {
        method: 'POST',
        token: admin,
        body: { ...baseBody, owner_user_id: 99999 },
      })
    ).status,
    400
  );

  // 回收站：主管理员可查看和导出，恢复后原附件仍能下载。
  const item = `${contracts}/${created.data.id}`;
  const pdf = Buffer.from('%PDF-1.4\ncontract fixture');
  const upload = await uploadClient(base, admin).small(
    { purpose: 'contract', target: created.data.id, mime: 'application/pdf', name: '合同.pdf' }, pdf
  );
  assert.equal(upload.status, 200);
  const fileId = upload.body.file.id;
  const download = () => fetch(`${base}/api/contract/files/${fileId}/download`, {
    headers: { Authorization: `Bearer ${admin}` },
  });
  assert.equal((await req(item, { method: 'DELETE', token: contract })).status, 200);
  const trash = `status=deleted&${ownerFilter}`;
  const deleted = await req(`${contracts}?${trash}`, { token: admin });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.data.contracts.map((c) => c.id), [created.data.id]);
  assert.equal((await req(`${contracts}?${trash}`, { token: contract })).data.total, 0);
  assert.equal((await req(item, { token: contract })).status, 404);
  assert.equal((await req(item, { token: admin })).data.contract.display_status, '已删除');
  assert.equal((await req(item + '/logs', { token: admin })).status, 200);
  assert.equal((await req(item + '/files', { token: admin })).status, 404);
  assert.equal((await download()).status, 404);
  const bin = await exportSheet(trash);
  assert.equal(bin.rowCount, 2);
  assert.equal(bin.getCell('A2').value, created.data.code);
  assert.equal(bin.getCell('O2').value, '已删除');
  assert.equal((await exportSheet(trash, contract)).rowCount, 1);
  const restored = await req(item + '/status', { method: 'PATCH', token: admin, body: { action: 'restore' } });
  assert.equal(restored.status, 200);
  assert.equal((await req(`${contracts}?${trash}`, { token: admin })).data.total, 0);
  assert.equal((await req(item + '/files', { token: admin })).data.files[0].id, fileId);
  assert.deepEqual(Buffer.from(await (await download()).arrayBuffer()), pdf);
  console.log('PASS contract recycle bin, export and attachment restoration');

  // 同一组期限分别走普通、续签流程，再对比筛选、统计、详情和导出。
  const overview = async () => (await req(contracts + '/stats', { token: admin })).data.overview;
  const before = await overview();
  const cases = [];
  for (const renewed of [false, true]) {
    for (const days of [31, 30, 0, -1]) {
      const code = `TERM-${renewed ? 'R' : 'A'}-${days}`;
      const dates = { sign_date: future(-60), start_date: future(-59), end_date: future(days) };
      const result = await req(contracts, {
        method: 'POST', token: admin,
        body: {
          ...baseBody, code, owner_user_id: owner.id,
          sign_date: future(-90), start_date: future(-89), end_date: renewed ? future(-61) : dates.end_date,
        },
      });
      assert.equal(result.status, 200);
      const path = `${contracts}/${result.data.id}`;
      if (renewed) {
        const renewal = await req(path + '/status', {
          method: 'PATCH', token: admin, body: { action: 'renew', ...dates },
        });
        assert.equal(renewal.status, 200);
      }
      const label = days < 0 ? '已到期' : days <= 30 ? '即将到期' : renewed ? '已续签' : '生效中';
      const row = (await req(path, { token: admin })).data.contract;
      assert.deepEqual([row.days_to_expiry, row.display_status], [days, label]);
      cases.push({ code, days, renewed, label });
    }
  }
  const after = await overview();
  for (const [status, include] of [
    ['active', (c) => c.days >= 0],
    ['expiring', (c) => c.days >= 0 && c.days <= 30],
    ['expired', (c) => c.days < 0],
    ['renewed', (c) => c.renewed],
  ]) {
    const query = `q=TERM-&status=${status}`;
    const expected = cases.filter(include).reverse();
    if (status !== 'renewed') assert.equal(after[status] - before[status], expected.length);
    const found = await req(`${contracts}?${query}`, { token: admin });
    assert.equal(found.status, 200);
    assert.deepEqual(found.data.contracts.map((c) => [c.code, c.display_status]),
      expected.map((c) => [c.code, c.label]));
    const exported = await exportSheet(query);
    assert.equal(exported.rowCount, expected.length + 1);
    expected.forEach((c, index) => {
      const row = exported.getRow(index + 2);
      assert.equal(row.getCell('A').value, c.code);
      assert.equal(row.getCell('O').value, c.label);
      assert.equal(row.getCell('R').value, c.renewed ? '已续签' : '');
    });
  }
  console.log('PASS original and renewed contract deadlines, filters, stats, detail and export');

  // 8. 归属改派（名片）：仅主管理员可改派
  assert.equal(
    (
      await req('/api/cards/abcd2345/owner', {
        method: 'PUT',
        body: { user_id: 1 },
        token: contract,
      })
    ).status,
    403
  );
  assert.equal(
    (
      await req('/api/cards/abcd2345/owner', {
        method: 'PUT',
        body: { user_id: 1 },
        token: admin,
      })
    ).status,
    200
  );
  const mine = await req('/api/cards/mine', { token: admin });
  assert.equal(mine.status, 200);
  assert.equal(mine.data.total, last.data.total);
  await req('/api/auth/logout', { method: 'POST', token: admin });
  assert.equal((await req('/api/auth/me', { token: admin })).status, 401);
  console.log(
    'PASS real MySQL: contract owner migration and display in list, detail and export, account migration, card quota, reassignment, search and pagination'
  );
} finally {
  await cloud.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end();
}
