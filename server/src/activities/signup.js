/**
 * 活动报名纯函数（无数据库、无网络，便于单测）
 *
 * 设计要点（见 docs/活动报名功能方案.md）：
 * - 字段完全自定义，服务端按 fields 白名单校验答案，未声明的 key 一律丢弃
 * - 手机号默认选填；填了才唯一，未填存 NULL（空串会互相冲突）
 * - 有人报名后：类型/选项/key 不允许改，删除字段降级为隐藏，新增字段只能选填
 * - 代报人数（headcount）只影响名额占用，不影响表单校验
 */
import crypto from 'node:crypto';

const str = (v) => (v == null ? '' : String(v).trim());
const bool = (v) => v === true || v === 1 || v === '1' || v === 'true';

export const FIELD_TYPES = ['text', 'textarea', 'phone', 'number', 'date', 'radio', 'checkbox', 'select', 'section'];
const CHOICE_TYPES = ['radio', 'checkbox', 'select'];

export const MAX_FIELDS = 30;
const MAX_OPTIONS = 20;
export const DEFAULT_GROUP_MAX = 5;
export const MAX_GROUP_MAX = 50;

/** 默认只有两项：姓名必填、手机号选填（批注后手机号不再强制） */
export const DEFAULT_FIELDS = Object.freeze([
  { key: 'name', type: 'text', label: '姓名', required: true, maxLength: 20, map: 'name' },
  { key: 'phone', type: 'phone', label: '手机号', required: false, maxLength: 20, map: 'phone' },
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PHONE_RE = /^1[3-9]\d{9}$/;

/** 去掉空格、横线、括号，兼容 138-1234-5678 / +86 138... 这类输入 */
export function normalizePhone(input) {
  let s = str(input).replace(/[\s\-()（）]/g, '');
  if (s.startsWith('+86')) s = s.slice(3);
  else if (s.startsWith('0086')) s = s.slice(4);
  else if (s.length === 13 && s.startsWith('86')) s = s.slice(2);
  return s;
}

export const isValidPhone = (p) => PHONE_RE.test(normalizePhone(p));

/** 138****5678；不足 7 位原样返回，避免把短号打成一串星号 */
export function maskPhone(input) {
  const p = str(input);
  if (p.length < 7) return p;
  return `${p.slice(0, 3)}****${p.slice(-4)}`;
}

/** 报名号：去掉容易看错的 0/O/1/I/S/5 等，现场口述也不容易错 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRTUVWXY2346789';
export function makeEntryCode() {
  const bytes = crypto.randomBytes(6);
  let body = '';
  for (let i = 0; i < 6; i++) body += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `BM-${body}`;
}

/** 报名链接 token：16 位十六进制，不用自增 id，避免被遍历 */
export const makeSignupToken = () => crypto.randomBytes(8).toString('hex');

/** 日期时间统一成 MySQL DATETIME 可接受的形态；非法返回 undefined，空返回 null */
export function normalizeDateTime(input) {
  const s = str(input);
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(s);
  if (!m) return undefined;
  const [, date, hour = '23', minute = '59', second = '00', zone = '+08:00'] = m;
  const time = Date.parse(`${date}T${hour}:${minute}:${second}${zone}`);
  if (!Number.isFinite(time)) return undefined;
  return new Date(time).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * 字段归一化：类型白名单、key 稳定、选项去重、长度上限
 * 返回 { fields, errors }；fields 一定非空（否则回落默认两项）
 */
export function normalizeFields(input) {
  const errors = [];
  if (!Array.isArray(input)) {
    return { fields: DEFAULT_FIELDS.map((f) => ({ ...f })), errors };
  }

  const seen = new Set();
  const fields = [];
  input.slice(0, MAX_FIELDS).forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') return;
    const type = FIELD_TYPES.includes(str(raw.type)) ? str(raw.type) : null;
    if (!type) {
      errors.push(`第 ${i + 1} 个字段类型不支持`);
      return;
    }
    const label = str(raw.label || raw.placeholder).slice(0, 40);
    if (!label) {
      errors.push(`第 ${i + 1} 个字段缺少名称`);
      return;
    }
    let key = str(raw.key)
      .replace(/[^A-Za-z0-9_]/g, '')
      .slice(0, 32);
    if (!key || seen.has(key)) key = `f${i + 1}`;
    while (seen.has(key)) key = `${key}_`;

    const field = { key, type, label };
    if (str(raw.placeholder)) field.placeholder = str(raw.placeholder).slice(0, 60);
    if (type === 'section') {
      seen.add(key);
      fields.push(field);
      return;
    }

    field.required = bool(raw.required);
    if (type === 'text') field.maxLength = clampInt(raw.maxLength, 1, 200, 50);
    if (type === 'textarea') field.maxLength = clampInt(raw.maxLength, 1, 2000, 300);
    if (type === 'number') {
      if (Number.isFinite(Number(raw.min)) && str(raw.min) !== '') field.min = Number(raw.min);
      if (Number.isFinite(Number(raw.max)) && str(raw.max) !== '') field.max = Number(raw.max);
      if (field.min != null && field.max != null && field.min > field.max) {
        [field.min, field.max] = [field.max, field.min];
      }
    }
    if (CHOICE_TYPES.includes(type)) {
      const list = Array.isArray(raw.options) ? raw.options : [];
      const opts = [];
      for (const o of list.slice(0, MAX_OPTIONS * 2)) {
        const v = str(o).slice(0, 40);
        if (v && !opts.includes(v)) opts.push(v);
        if (opts.length >= MAX_OPTIONS) break;
      }
      if (!opts.length) {
        errors.push(`「${label}」至少需要一个选项`);
        return;
      }
      field.options = opts;
    }
    if (bool(raw.hidden)) field.hidden = true;
    if (['name', 'phone', 'unit'].includes(str(raw.map))) field.map = str(raw.map);
    if (type === 'phone') field.map = 'phone';

    seen.add(key);
    fields.push(field);
  });

  if (!fields.length) return { fields: DEFAULT_FIELDS.map((f) => ({ ...f })), errors };

  // map 去重：同一个身份位只能有一个字段，先到先得
  const mapped = new Set();
  for (const f of fields) {
    if (f.map && !mapped.has(f.map)) mapped.add(f.map);
    else if (f.map) delete f.map;
  }
  // 姓名必须有一个落点，否则名单里没有可展示的主体
  if (!mapped.has('name')) {
    const host = fields.find((f) => !f.hidden && ['text', 'textarea'].includes(f.type));
    if (host) host.map = 'name';
    else fields.unshift({ ...DEFAULT_FIELDS[0] });
  }
  // 手机号：优先用类型为 phone 的字段，其次用标了 map 的文本字段
  if (!mapped.has('phone')) {
    const host = fields.find((f) => f.type === 'phone' || f.map === 'phone');
    if (host) host.map = 'phone';
  }

  return { fields: fields.slice(0, MAX_FIELDS), errors };
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 有人报名后的字段编辑约束（方案 §3.3）
 * - 已有字段：类型/选项/key 一律沿用旧值，只能改 label/placeholder/隐藏/必填
 * - 新增字段：强制选填
 * - 删掉的字段：转为隐藏，数据保留
 */
export function applyFieldEdits(prevFields, nextFields, hasEntries) {
  if (!hasEntries) return nextFields;
  const prev = new Map((prevFields || []).map((f) => [f.key, f]));
  const kept = new Set();
  const out = [];
  for (const f of nextFields) {
    const old = prev.get(f.key);
    if (!old) {
      out.push({ ...f, required: false });
      continue;
    }
    kept.add(f.key);
    const merged = { ...old, label: f.label, required: f.required };
    if (f.placeholder) merged.placeholder = f.placeholder;
    else delete merged.placeholder;
    if (f.hidden) merged.hidden = true;
    else delete merged.hidden;
    out.push(merged);
  }
  for (const [key, old] of prev) {
    if (!kept.has(key)) out.push({ ...old, hidden: true });
  }
  return out;
}

/** 报名设置校验；prevFields / hasEntries 用于套用字段编辑规则 */
export function validateFormInput(body = {}, { prevFields = [], hasEntries = false } = {}) {
  const errors = [];

  const { fields, errors: fieldErrors } = normalizeFields(body.fields);
  errors.push(...fieldErrors);
  const finalFields = applyFieldEdits(prevFields, fields, hasEntries);

  let capacity = null;
  if (str(body.capacity) !== '') {
    const n = Number(body.capacity);
    if (!Number.isInteger(n) || n < 1 || n > 100000) errors.push('名额上限应为 1 - 100000 的整数');
    else capacity = n;
  }

  const open_at = normalizeDateTime(body.open_at);
  if (open_at === undefined) errors.push('开放时间格式不正确');
  const close_at = normalizeDateTime(body.close_at);
  if (close_at === undefined) errors.push('截止时间格式不正确');
  if (open_at && close_at && close_at <= open_at) errors.push('截止时间要晚于开放时间');

  const group_enabled = bool(body.group_enabled) ? 1 : 0;
  let group_max = clampInt(body.group_max, 2, MAX_GROUP_MAX, DEFAULT_GROUP_MAX);

  return {
    errors,
    values: {
      intro: str(body.intro).slice(0, 1000) || null,
      fields: finalFields,
      capacity,
      need_review: bool(body.need_review) ? 1 : 0,
      group_enabled,
      group_max,
      open_at,
      close_at,
      success_note: str(body.success_note).slice(0, 200) || null,
    },
  };
}

/**
 * 按字段定义校验答案：白名单、必填、长度、选项、手机号
 * 返回 { errors, values: { data, name, phone, unit } }
 */
export function validateAnswers(fields, answers = {}) {
  const errors = [];
  const data = {};

  for (const f of fields || []) {
    if (!f || f.hidden || f.type === 'section') continue;
    const raw = answers?.[f.key];
    const label = f.label || '该项';

    if (f.type === 'checkbox') {
      const picked = [];
      const list = Array.isArray(raw) ? raw : str(raw) ? [str(raw)] : [];
      for (const item of list) {
        const v = str(item);
        if (v && (f.options || []).includes(v) && !picked.includes(v)) picked.push(v);
      }
      if (f.required && !picked.length) errors.push(`${label}至少选一项`);
      if (picked.length) data[f.key] = picked;
      continue;
    }

    if (CHOICE_TYPES.includes(f.type)) {
      const v = str(raw);
      if (!v) {
        if (f.required) errors.push(`${label}必填`);
        continue;
      }
      if (!(f.options || []).includes(v)) {
        errors.push(`「${label}」的选项不合法`);
        continue;
      }
      data[f.key] = v;
      continue;
    }

    if (f.type === 'phone') {
      const v = normalizePhone(raw);
      if (!v) {
        if (f.required) errors.push(`${label}必填`);
        continue;
      }
      if (!PHONE_RE.test(v)) {
        errors.push(`${label}应为 11 位手机号`);
        continue;
      }
      data[f.key] = v;
      continue;
    }

    if (f.type === 'number') {
      const v = str(raw);
      if (!v) {
        if (f.required) errors.push(`${label}必填`);
        continue;
      }
      const n = Number(v);
      if (!Number.isFinite(n)) {
        errors.push(`${label}应为数字`);
        continue;
      }
      if (f.min != null && n < f.min) {
        errors.push(`${label}不能小于 ${f.min}`);
        continue;
      }
      if (f.max != null && n > f.max) {
        errors.push(`${label}不能大于 ${f.max}`);
        continue;
      }
      data[f.key] = String(n);
      continue;
    }

    if (f.type === 'date') {
      const v = str(raw);
      if (!v) {
        if (f.required) errors.push(`${label}必填`);
        continue;
      }
      if (!DATE_RE.test(v)) {
        errors.push(`${label}日期格式应为 YYYY-MM-DD`);
        continue;
      }
      data[f.key] = v;
      continue;
    }

    // text / textarea
    const v = str(raw);
    if (!v) {
      if (f.required) errors.push(`${label}必填`);
      continue;
    }
    const max = f.maxLength || 200;
    if (v.length > max) {
      errors.push(`${label}不超过 ${max} 字`);
      continue;
    }
    data[f.key] = v;
  }

  const keyOf = (mapName) => (fields || []).find((f) => f.map === mapName && !f.hidden)?.key;
  const nameKey = keyOf('name');
  const phoneKey = keyOf('phone');
  const unitKey = keyOf('unit');

  const name = str(data[nameKey]) || '';
  const phone = normalizePhone(data[phoneKey]) || '';
  const unit = str(data[unitKey]) || '';

  return { errors, values: { data, name, phone, unit } };
}

/**
 * 一次提交多人（代报）：每个人各填一份完整信息，各自成一条报名记录
 *
 * 不再用"人数"推算名额——代报的意思是把别人的信息也填对，不是填个数字。
 * 返回值：errors 带「第 N 位」前缀；rows 与入参顺序一一对应。
 */
export function validateAnswersBatch(fields, list) {
  const errors = [];
  const rows = [];
  const items = Array.isArray(list) ? list : [];
  const phoneAt = new Map();

  items.forEach((answers, i) => {
    const { errors: itemErrors, values } = validateAnswers(fields, answers || {});
    const prefix = items.length > 1 ? `第 ${i + 1} 位：` : '';
    for (const msg of itemErrors) errors.push(`${prefix}${msg}`);

    if (values.phone) {
      if (phoneAt.has(values.phone)) {
        errors.push(`第 ${i + 1} 位与第 ${phoneAt.get(values.phone) + 1} 位手机号重复`);
      } else {
        phoneAt.set(values.phone, i);
      }
    }
    rows.push(values);
  });

  return { errors, rows };
}


/** 报名开关状态：返回 { open, reason }，reason 用于前端文案 */
export function signupState(form, now = new Date()) {
  if (!form) return { open: false, reason: 'none' };
  if (form.status === 'draft') return { open: false, reason: 'draft' };
  if (form.status === 'closed') return { open: false, reason: 'closed' };
  const t = now instanceof Date ? now.getTime() : now;
  if (form.open_at) {
    const at = new Date(form.open_at).getTime();
    if (Number.isFinite(at) && t < at) return { open: false, reason: 'not_open' };
  }
  if (form.close_at) {
    const at = new Date(form.close_at).getTime();
    if (Number.isFinite(at) && t > at) return { open: false, reason: 'expired' };
  }
  return { open: true, reason: 'open' };
}

/** 名额占用按人数累加，不按报名条数（方案 §3.5） */
export function countHead(rows) {
  return (rows || []).reduce((sum, r) => sum + Math.max(1, Number(r.headcount) || 1), 0);
}

/** 报名设置校验里对 status 的宽松处理 */
export const SIGNUP_STATUSES = ['draft', 'open', 'closed'];

/** 数据库里的 JSON 列可能是字符串，统一解析；坏数据回落到默认两项，页面不至于白屏 */
export function safeParseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

/** 读表单字段：库里存的是 JSON 数组，读出来再过一遍归一化，防止历史脏数据带崩页面 */
export function safeParseFields(value) {
  const parsed = safeParseJson(value, null);
  if (!Array.isArray(parsed)) return DEFAULT_FIELDS.map((f) => ({ ...f }));
  const { fields } = normalizeFields(parsed);
  return fields;
}

export function normalizeEntryStatus(status) {
  const s = str(status);
  return ['pending', 'approved', 'rejected', 'checked_in', 'cancelled'].includes(s) ? s : null;
}

/** 导出用：把答案按字段顺序摊平成一行 */
export function flattenAnswers(fields, data = {}) {
  const out = {};
  for (const f of fields || []) {
    if (!f || f.type === 'section') continue;
    const v = data?.[f.key];
    out[f.key] = Array.isArray(v) ? v.join('、') : v == null ? '' : String(v);
  }
  return out;
}
