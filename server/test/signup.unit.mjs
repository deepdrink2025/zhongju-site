/**
 * 报名模块纯函数单测（node --test）
 * 覆盖：字段归一化、字段编辑约束、答案校验、手机号选填语义、报名号与 token、开关状态
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as s from '../src/activities/signup.js';

test('手机号清洗：空格、横线、+86 前缀都能识别', () => {
  assert.equal(s.normalizePhone(' 138-1234-5678 '), '13812345678');
  assert.equal(s.normalizePhone('+86 138 1234 5678'), '13812345678');
  assert.equal(s.normalizePhone('008613812345678'), '13812345678');
  assert.equal(s.isValidPhone('13812345678'), true);
  assert.equal(s.isValidPhone('12812345678'), false);
  assert.equal(s.isValidPhone('1381234567'), false);
});

test('手机号脱敏：保留前三后四，短号原样返回', () => {
  assert.equal(s.maskPhone('13812345678'), '138****5678');
  assert.equal(s.maskPhone('123456'), '123456');
  assert.equal(s.maskPhone(''), '');
});

test('报名号：BM- 前缀 + 6 位，排除易混字符，1000 次不重复', () => {
  const seen = new Set();
  for (let i = 0; i < 1000; i++) {
    const code = s.makeEntryCode();
    assert.match(code, /^BM-[ABCDEFGHJKLMNPQRTUVWXY2346789]{6}$/);
    seen.add(code);
  }
  assert.ok(seen.size > 990, `重复率过高：${seen.size}`);
});

test('报名 token：16 位十六进制', () => {
  assert.match(s.makeSignupToken(), /^[0-9a-f]{16}$/);
});

test('字段归一化：不传则回落默认两项，手机号选填', () => {
  const { fields, errors } = s.normalizeFields(undefined);
  assert.deepEqual(errors, []);
  assert.equal(fields.length, 2);
  assert.equal(fields[0].key, 'name');
  assert.equal(fields[0].required, true);
  assert.equal(fields[1].type, 'phone');
  assert.equal(fields[1].required, false, '手机号默认选填');
});

test('字段归一化：姓名必须有落点（用户把姓名删掉也能兜住）', () => {
  const { fields } = s.normalizeFields([{ key: 'unit', type: 'text', label: '单位' }]);
  assert.equal(fields.length, 1);
  assert.equal(fields[0].map, 'name', '唯一的文本框自动承接姓名');
});

test('字段归一化：类型不合法 / 选项为空要报错并跳过', () => {
  const { fields, errors } = s.normalizeFields([
    { key: 'a', type: 'file', label: '附件' },
    { key: 'b', type: 'radio', label: '用餐' },
    { key: 'c', type: 'text', label: '姓名' },
  ]);
  assert.equal(errors.length, 2);
  assert.equal(fields.length, 1);
  assert.equal(fields[0].key, 'c');
});

test('字段归一化：key 重复会自动改，选项去重且限 20 个', () => {
  const opts = Array.from({ length: 30 }, (_, i) => `选项${i}`);
  const { fields } = s.normalizeFields([
    { key: 'x', type: 'text', label: '甲' },
    { key: 'x', type: 'text', label: '乙' },
    { key: 'sel', type: 'select', label: '下拉', options: [...opts, '选项0'] },
  ]);
  assert.equal(new Set(fields.map((f) => f.key)).size, fields.length);
  assert.equal(fields[2].options.length, 20);
});

test('有人报名后：类型与选项锁死，新增字段强制选填，删掉的转隐藏', () => {
  const prev = [
    { key: 'name', type: 'text', label: '姓名', required: true, maxLength: 20, map: 'name' },
    { key: 'diet', type: 'radio', label: '用餐', required: false, options: ['需要', '不需要'] },
  ];
  const next = [
    { key: 'name', type: 'textarea', label: '姓名', required: true },
    { key: 'diet', type: 'checkbox', label: '用餐', required: false, options: ['需要'] },
    { key: 'newbie', type: 'text', label: '新问题', required: true },
  ];
  const out = s.applyFieldEdits(prev, next, true);
  const name = out.find((f) => f.key === 'name');
  const diet = out.find((f) => f.key === 'diet');
  const newbie = out.find((f) => f.key === 'newbie');
  assert.equal(name.type, 'text', '类型沿用旧值');
  assert.deepEqual(diet.options, ['需要', '不需要'], '选项沿用旧值');
  assert.equal(newbie.required, false, '新增字段只能选填');
  assert.equal(out.length, 3);
});

test('有人报名后：删掉的字段变成隐藏而不是消失', () => {
  const prev = [
    { key: 'name', type: 'text', label: '姓名', required: true, map: 'name' },
    { key: 'unit', type: 'text', label: '单位', required: false },
  ];
  const next = [{ key: 'name', type: 'text', label: '姓名', required: true }];
  const out = s.applyFieldEdits(prev, next, true);
  const unit = out.find((f) => f.key === 'unit');
  assert.ok(unit, '单位仍在数组里');
  assert.equal(unit.hidden, true);
});

test('报名设置校验：名额/时间/代报上限', () => {
  const bad = s.validateFormInput({ capacity: 0, open_at: '2026-11-20 10:00', close_at: '2026-11-19 10:00' });
  assert.equal(bad.errors.length >= 2, true);

  const good = s.validateFormInput({
    intro: '限 30 人',
    capacity: '30',
    need_review: true,
    group_enabled: true,
    group_max: 8,
    open_at: '2026-11-18',
    close_at: '2026-11-19T23:59',
  });
  assert.deepEqual(good.errors, []);
  assert.equal(good.values.capacity, 30);
  assert.equal(good.values.need_review, 1);
  assert.equal(good.values.group_enabled, 1);
  assert.equal(good.values.group_max, 8);
  assert.equal(good.values.open_at, '2026-11-18 23:59:00');
  assert.equal(good.values.close_at, '2026-11-19 23:59:00');
});

test('报名设置校验：代报上限夹到 2-50', () => {
  assert.equal(s.validateFormInput({ group_enabled: true, group_max: 1 }).values.group_max, 2);
  assert.equal(s.validateFormInput({ group_enabled: true, group_max: 999 }).values.group_max, 50);
  assert.equal(s.validateFormInput({ group_enabled: true }).values.group_max, 5);
});

test('答案校验：手机号选填，不填也能通过', () => {
  const fields = s.safeParseFields(null);
  const { errors, values } = s.validateAnswers(fields, { name: '张三' });
  assert.deepEqual(errors, []);
  assert.equal(values.name, '张三');
  assert.equal(values.phone, '', '未填手机号返回空串，入库时转 NULL');
});

test('答案校验：姓名必填', () => {
  const { errors } = s.validateAnswers(s.safeParseFields(null), { phone: '13812345678' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /姓名/);
});

test('答案校验：手机号填了要合法', () => {
  const fields = s.safeParseFields(null);
  const { errors } = s.validateAnswers(fields, { name: '张三', phone: '138' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /11 位手机号/);
});

test('答案校验：未声明的 key 一律丢弃（防绕过前端塞数据）', () => {
  const fields = s.safeParseFields(null);
  const { values } = s.validateAnswers(fields, { name: '张三', evil: 'x', __proto__: 'y' });
  assert.equal('evil' in values.data, false);
  assert.deepEqual(Object.keys(values.data), ['name']);
});

test('答案校验：单选/多选按选项白名单过滤', () => {
  const fields = s.safeParseFields([
    { key: 'name', type: 'text', label: '姓名', required: true },
    { key: 'diet', type: 'radio', label: '用餐', options: ['需要', '不需要'] },
    { key: 'topics', type: 'checkbox', label: '主题', options: ['用工风险', '社保'] },
  ]);
  const bad = s.validateAnswers(fields, { name: '张三', diet: '随便' });
  assert.equal(bad.errors.length, 1);

  const ok = s.validateAnswers(fields, { name: '张三', diet: '需要', topics: ['社保', '乱填'] });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.values.data.diet, '需要');
  assert.deepEqual(ok.values.data.topics, ['社保']);
});

test('答案校验：姓名/手机号/单位能从自定义字段里正确映射', () => {
  const fields = s.safeParseFields([
    { key: 'n', type: 'text', label: '联系人', map: 'name' },
    { key: 'p', type: 'phone', label: '联系电话' },
    { key: 'c', type: 'text', label: '所属单位', map: 'unit' },
  ]);
  const { values } = s.validateAnswers(fields, { n: '李四', p: '13800001111', c: '某某公司' });
  assert.equal(values.name, '李四');
  assert.equal(values.phone, '13800001111');
  assert.equal(values.unit, '某某公司');
});

test('名额按人数累加，不按条数', () => {
  assert.equal(s.countHead([{ headcount: 1 }, { headcount: 3 }, { headcount: 2 }]), 6);
  assert.equal(s.countHead([]), 0);
  assert.equal(s.countHead([{ headcount: 0 }, { headcount: null }]), 2, '异常值按 1 人兜底');
});

test('开关状态：五种情况各有明确原因', () => {
  const now = new Date('2026-11-19T12:00:00Z');
  assert.deepEqual(s.signupState(null, now), { open: false, reason: 'none' });
  assert.equal(s.signupState({ status: 'draft' }, now).reason, 'draft');
  assert.equal(s.signupState({ status: 'closed' }, now).reason, 'closed');
  assert.equal(s.signupState({ status: 'open', open_at: '2026-11-20 00:00:00' }, now).reason, 'not_open');
  assert.equal(s.signupState({ status: 'open', close_at: '2026-11-18 00:00:00' }, now).reason, 'expired');
  assert.equal(s.signupState({ status: 'open', open_at: '2026-11-18 00:00:00', close_at: '2026-11-25 00:00:00' }, now).open, true);
});

test('表单字段读取：坏 JSON 回落到默认两项，不白屏', () => {
  assert.equal(s.safeParseFields('not-json').length, 2);
  assert.equal(s.safeParseFields('{"a":1}').length, 2);
  assert.equal(s.safeParseFields(JSON.stringify([{ key: 'name', type: 'text', label: '姓名' }])).length, 1);
});

test('一次报多人：每人各校验一份，错误带「第 N 位」前缀', () => {
  const fields = s.safeParseFields(null);
  const { errors, rows } = s.validateAnswersBatch(fields, [
    { name: '甲', phone: '13800000001' },
    { name: '' },
    { name: '丙', phone: '138' },
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].name, '甲');
  assert.equal(errors.length, 2);
  assert.match(errors[0], /^第 2 位：姓名必填$/);
  assert.match(errors[1], /^第 3 位：手机号应为 11 位手机号$/);
});

test('一次报多人：本批内部手机号重复要拦住，且不影响其他人的校验', () => {
  const fields = s.safeParseFields(null);
  const { errors } = s.validateAnswersBatch(fields, [
    { name: '甲', phone: '13800000001' },
    { name: '乙', phone: '13800000001' },
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /第 2 位与第 1 位手机号重复/);
});

test('单人提交时错误不加「第 1 位」前缀', () => {
  const fields = s.safeParseFields(null);
  const { errors } = s.validateAnswersBatch(fields, [{ phone: '13800000001' }]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0], '姓名必填');
});
