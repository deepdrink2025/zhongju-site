import { uploadSpec } from '../src/uploads.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createSession } from '../src/auth.js';
import { createContractRouter } from '../src/contracts/router.js';
import { fakePool } from './fakePool.mjs';
import {
  hashPassword,
  verifyPassword,
  sanitizeContract,
  computeDisplayStatus,
  validateContractInput,
  validateCustomerInput,
  CONTRACT_TYPES,
  DEFAULT_INTERNAL_INVOICE_TYPE,
  MAX_FILE_SIZE,
} from '../src/contracts/util.js';

test('密码哈希与校验', () => {
  const { salt, hash } = hashPassword('s3cretPass!');
  assert.equal(salt.length, 32);
  assert.equal(hash.length, 64);
  assert.equal(verifyPassword('s3cretPass!', salt, hash), true);
  assert.equal(verifyPassword('wrong', salt, hash), false);
});

test('金额对所有登录角色可见（业务员已退出账号体系）', () => {
  const row = { id: 1, amount: 12345.5, end_date: '2099-01-01', status: 'active', deleted_at: null };
  assert.equal('amount' in sanitizeContract(row, 'admin'), true);
  assert.equal('amount' in sanitizeContract(row, 'contract_admin'), true);
});

test('展示状态计算', () => {
  const now = new Date('2026-11-14T00:00:00');
  const mk = (end, status = 'active', deleted = null) => ({ end_date: end, status, deleted_at: deleted });
  assert.equal(computeDisplayStatus(mk('2027-06-30'), now), '生效中');
  assert.equal(computeDisplayStatus(mk('2026-12-01'), now), '即将到期');
  assert.equal(computeDisplayStatus(mk('2026-11-10'), now), '已到期');
  assert.equal(computeDisplayStatus(mk('2027-01-01', 'terminated'), now), '已终止');
  assert.equal(computeDisplayStatus(mk('2027-01-01', 'renewed'), now), '已续签');
  assert.equal(computeDisplayStatus(mk('2027-01-01', 'active', '2026-11-01'), now), '已删除');
});

test('续签保留标记，按新期限提醒，删除和终止优先于到期提醒', () => {
  const now = new Date('2026-12-31T16:00:00Z'); // 北京时间 1 月 1 日
  for (const status of ['active', 'renewed']) {
    for (const [end_date, days, display] of [
      ['2027-02-01', 31, status === 'renewed' ? '已续签' : '生效中'],
      ['2027-01-31', 30, '即将到期'],
      ['2027-01-01', 0, '即将到期'],
      ['2026-12-31', -1, '已到期'],
    ]) {
      const row = sanitizeContract({ status, end_date }, 'admin', now);
      assert.deepEqual([row.status, row.days_to_expiry, row.display_status], [status, days, display]);
    }
  }
  const expired = { status: 'renewed', end_date: '2026-12-31' };
  assert.equal(computeDisplayStatus({ ...expired, deleted_at: now }, now), '已删除');
  assert.equal(computeDisplayStatus({ ...expired, status: 'terminated' }, now), '已终止');
});

test('北京时间跨日时到期筛选和剩余天数同时切换，不依赖进程时区', () => {
  const row = { end_date: new Date('2026-12-31T00:00:00Z'), status: 'active' };
  const before = sanitizeContract(row, 'admin', new Date('2026-12-31T15:59:59Z'));
  const after = sanitizeContract(row, 'admin', new Date('2026-12-31T16:00:00Z'));
  assert.deepEqual([before.days_to_expiry, before.display_status], [0, '即将到期']);
  assert.deepEqual([after.days_to_expiry, after.display_status], [-1, '已到期']);
});

test('合同字段校验', () => {
  const ok = validateContractInput({
    name: '测试合同', type: CONTRACT_TYPES[0], customer_name: '德州某某机械有限公司', owner_user_id: 2,
    invoice_type: '全额专票', amount: '120000', amount_unit: '元/月/人', headcount: '30',
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01',
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.values.amount, 120000);
  assert.equal(ok.values.amount_unit, '元/月/人');
  assert.equal(ok.values.headcount, 30);
  assert.equal(ok.values.customer_name, '德州某某机械有限公司');

  const bad = validateContractInput({ name: '', type: '不存在', customer_name: '' });
  assert.ok(bad.errors.length >= 4);

  const noInvoice = validateContractInput({
    name: 'x', type: '其他', customer_name: '某单位', owner_user_id: 1,
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01',
  });
  assert.ok(noInvoice.errors.some((e) => e.includes('发票类型')));

  const badAmount = validateContractInput({
    name: 'x', type: '其他', customer_name: '某单位', owner_user_id: 1, invoice_type: '差额普票',
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01',
    amount: 'abc',
  });
  assert.ok(badAmount.errors.some((e) => e.includes('金额')));
});

test('业务负责人支持 owner_user_id 或 owner_name（新姓名自动建档）', () => {
  // 按 id 选择
  const byId = validateContractInput({
    name: 'x', type: '其他', customer_name: '某单位', owner_user_id: 1,
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01', invoice_type: '全额专票',
  });
  assert.deepEqual(byId.errors, []);
  assert.equal(byId.values.owner_user_id, 1);
  assert.equal(byId.values.owner_name, null);

  // 新姓名：无 id，仅传 name
  const byName = validateContractInput({
    name: 'x', type: '其他', customer_name: '某单位', owner_name: '王新员',
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01', invoice_type: '全额专票',
  });
  assert.deepEqual(byName.errors, []);
  assert.equal(byName.values.owner_user_id, null);
  assert.equal(byName.values.owner_name, '王新员');

  // 两者都没有 → 报错
  const missing = validateContractInput({
    name: 'x', type: '其他', customer_name: '某单位',
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01', invoice_type: '全额专票',
  });
  assert.ok(missing.errors.some((e) => e.includes('业务负责人')));

  // id 与 name 同时存在时以 id 为准
  const both = validateContractInput({
    name: 'x', type: '其他', customer_name: '某单位', owner_user_id: 3, owner_name: '王新员',
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01', invoice_type: '全额专票',
  });
  assert.deepEqual(both.errors, []);
  assert.equal(both.values.owner_user_id, 3);
});

test('内部管理类合同不校验发票类型与合同金额', () => {
  for (const type of ['合伙人合作协议', '内部人员劳动合同']) {
    // 前端隐藏「发票类型」「合同金额」，不传这两个字段也应通过校验
    const r = validateContractInput({
      name: '内部合同', type, customer_name: '某单位', owner_user_id: 1,
      sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01',
    });
    assert.deepEqual(r.errors, []);
    assert.equal(r.values.invoice_type, DEFAULT_INTERNAL_INVOICE_TYPE);
    assert.equal(r.values.amount, null);
    assert.equal(r.values.amount_unit, null);

    // 绕过前端直接提交发票类型 / 金额，服务端强制归一
    const bypass = validateContractInput({
      name: '内部合同', type, customer_name: '某单位', owner_user_id: 1,
      invoice_type: '全额普票', amount: '99999', amount_unit: '元',
      sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01',
    });
    assert.deepEqual(bypass.errors, []);
    assert.equal(bypass.values.invoice_type, DEFAULT_INTERNAL_INVOICE_TYPE);
    assert.equal(bypass.values.amount, null);
    assert.equal(bypass.values.amount_unit, null);
  }

  // 对外业务合同仍必须选发票类型
  const external = validateContractInput({
    name: 'x', type: '劳务派遣', customer_name: '某单位', owner_user_id: 1,
    sign_date: '2026-01-01', start_date: '2026-01-02', end_date: '2027-01-01',
  });
  assert.ok(external.errors.some((e) => e.includes('发票类型')));
});

test('客户字段校验', () => {
  const ok = validateCustomerInput({ name: '某用工单位', phone: '0534-1234567' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.values.status, 'active');
  const bad = validateCustomerInput({ name: '' });
  assert.ok(bad.errors.length > 0);
});

test('合同接口返回附件大小上限，恰好达到上限可上传', async (t) => {
  const filesDir = await mkdtemp(join(tmpdir(), 'contract-upload-'));
  const pool = fakePool();
  const query = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (sql.startsWith('SELECT * FROM contracts WHERE id = ? AND deleted_at IS NULL')) return [[{ id: 1 }]];
    if (sql.startsWith('SELECT owner_user_id, deleted_at FROM contracts WHERE id = ?')) return [[{ id: 1 }]];
    if (sql.startsWith('INSERT INTO contract_files ')) return [{ insertId: 1 }];
    return query(sql, params);
  };
  const app = express();
  app.use('/api/contract', createContractRouter(pool, { filesDir }));
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(filesDir, { recursive: true });
  });
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const token = await createSession(pool, 1);
  const contractsUrl = `http://127.0.0.1:${server.address().port}/api/contract/contracts`;
  const filesUrl = `${contractsUrl}/1/files`;
  const headers = { Authorization: `Bearer ${token}` };
  for (const url of [contractsUrl, filesUrl]) {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).max_file_size, MAX_FILE_SIZE);
  }
  const spec = {purpose:'contract',target:1,name:'签署附件.pdf',mime:'application/pdf',size:MAX_FILE_SIZE};
  assert.equal(uploadSpec(spec).size, MAX_FILE_SIZE);
  assert.throws(() => uploadSpec({...spec,size:MAX_FILE_SIZE+1}), {status:413});
  const body = new FormData();
  body.append('file',new Blob(['abc']),'contract.pdf');
  assert.equal((await fetch(filesUrl,{method:'POST',headers,body})).status,404);
  assert.deepEqual(await readdir(filesDir),[]);
});
