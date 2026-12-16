/**
 * 活动模块纯函数工具（无数据库、无网络，便于单测）
 */
import crypto from 'node:crypto';

export const KINDS = ['image', 'audio', 'video', 'doc', 'note', 'link'];

/** 单文件上限（按类型）。视频按确认结论放到 2GB，走分片上传；均可用 env 覆盖 */
const mb = (n) => Math.max(1, Number(n) || 1) * 1024 * 1024;
export const SIZE_LIMITS = {
  image: mb(process.env.IMAGE_MAX_MB || 20),
  audio: mb(process.env.AUDIO_MAX_MB || 200),
  video: mb(process.env.VIDEO_MAX_MB || 2048),
  doc: mb(process.env.DOC_MAX_MB || 50),
  note: 0,
  link: 0,
};

export const CHUNK_SIZE = 8 * 1024 * 1024;

const MIME_KIND = [
  [/^image\//i, 'image'],
  [/^audio\//i, 'audio'],
  [/^video\//i, 'video'],
  [/^application\/pdf$/i, 'doc'],
  [/^application\/msword$/i, 'doc'],
  [/^application\/vnd\.openxmlformats-officedocument/i, 'doc'],
  [/^application\/vnd\.ms-excel$/i, 'doc'],
  [/^application\/vnd\.ms-powerpoint$/i, 'doc'],
  [/^text\/plain$/i, 'doc'],
];

const EXT_KIND = [
  [/\.(jpe?g|png|webp|gif|heic|heif|bmp)$/i, 'image'],
  [/\.(mp3|m4a|wav|amr|aac|flac|ogg|opus)$/i, 'audio'],
  [/\.(mp4|mov|m4v|avi|mkv|3gp|webm)$/i, 'video'],
  [/\.(pdf|doc|docx|ppt|pptx|xls|xlsx|txt|md|csv)$/i, 'doc'],
];

/** 按 MIME 优先、扩展名兜底判断素材类型；不认识的返回 null */
export function detectKind(mime, filename) {
  const m = String(mime || '');
  for (const [re, kind] of MIME_KIND) if (re.test(m)) return kind;
  const name = String(filename || '');
  for (const [re, kind] of EXT_KIND) if (re.test(name)) return kind;
  return null;
}

export function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  return m ? `.${m[1].toLowerCase()}` : '';
}

export const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.amr': 'audio/amr',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
};

/** 标签：字符串或数组 → 去重、去空、限长，存库为逗号分隔 */
export function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/[,，、]/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const tag = String(item ?? '').trim().slice(0, 20);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 8) break;
  }
  return out;
}

export const tagsToText = (tags) => normalizeTags(tags).join(',');
export const tagsFromText = (text) => (String(text || '') ? String(text).split(',').filter(Boolean) : []);

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v) => (v == null ? '' : String(v).trim());
/** 正整数（用于 id 类参数）；0、负数、小数、非数字都返回 null */
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export function validateActivityInput(body = {}) {
  const errors = [];
  const title = str(body.title);
  if (!title) errors.push('活动名称必填');
  if (title.length > 200) errors.push('活动名称不超过 200 字');

  const activity_date = str(body.activity_date || body.date);
  if (!DATE_RE.test(activity_date)) errors.push('活动日期必填，格式 YYYY-MM-DD');

  let end_date = str(body.end_date) || null;
  if (end_date && !DATE_RE.test(end_date)) {
    errors.push('结束日期格式应为 YYYY-MM-DD');
    end_date = null;
  }
  if (end_date && activity_date && DATE_RE.test(activity_date) && end_date < activity_date) {
    errors.push('结束日期不能早于开始日期');
  }

  return {
    errors,
    values: {
      title: title.slice(0, 200),
      activity_date,
      end_date,
      tags: tagsToText(body.tags),
      ai_brief: str(body.ai_brief).slice(0, 2000) || null,
      public_intro: str(body.public_intro).slice(0, 500) || null,
      location: str(body.location).slice(0, 200) || null,
      organizer: str(body.organizer).slice(0, 200) || null,
      is_backfill: body.is_backfill ? 1 : 0,
    },
  };
}

/**
 * 统一成 YYYY-MM-DD。
 * MySQL 的 DATE 列经 mysql2 取出来是 Date 对象，直接 String() 会得到
 * "Thu Nov 26 2026 ..." 这种字符串——喂给模型或写进文档都不对。
 */
export function dateOnly(v) {
  if (!v) return '';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    return v.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
}

export function fmtCNDate(d) {
  // mysql2 的 DATE 列会返回 Date 对象，先归一成 YYYY-MM-DD 再格式化
  const iso = dateOnly(d);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${Number(m[2])}月${Number(m[3])}日` : String(d || '');
}

/** 日期加天数（只处理 YYYY-MM-DD，避免时区漂移） */
export function addDays(dateStr, days) {  const [y, m, d] = String(dateStr).split('-').map(Number);
  const t = Date.UTC(y, (m || 1) - 1, d || 1) + days * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

export function daysBetween(startStr, endStr) {
  const s = Date.parse(`${startStr}T00:00:00Z`);
  const e = Date.parse(`${endStr}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 0;
  return Math.floor((e - s) / 86400000);
}

export function dayLabel(index, dateStr) {
  const md = dateStr ? `${dateStr.slice(5, 7)}-${dateStr.slice(8, 10)}` : '';
  return md ? `第 ${index} 天（${md}）` : `第 ${index} 天`;
}

/** 轻量 EXIF 拍摄时间抽取：在 JPEG 头部 APP1 里找 DateTimeOriginal 的 ASCII 形态 */
export function parseExifDate(buffer) {
  if (!buffer || !buffer.length) return null;
  const head = buffer.subarray(0, Math.min(buffer.length, 128 * 1024)).toString('latin1');
  const m = /(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(head);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const iso = `${y}-${mo}-${d} ${h}:${mi}:${s}`;
  const t = Date.parse(`${iso.replace(' ', 'T')}Z`);
  if (!Number.isFinite(t) || Number(y) < 1990 || Number(y) > 2100) return null;
  return iso;
}

export function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function safeJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function escapeHtml(input) {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 把生成物 JSON 里的字符串拼起来，数字跳过，避免把素材编号当成银行卡 */
export function flattenPublicText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(flattenPublicText).join('\n');
  if (typeof value === 'object') return Object.values(value).map(flattenPublicText).join('\n');
  return '';
}

export function isSensitiveConfirmed(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * 对外发布前检查手机号、身份证、银行卡。
 * 未确认时抛 409，前端据此再提交一次 confirm_sensitive。
 */
export function assertPublicSafe(text, confirmed) {
  if (isSensitiveConfirmed(confirmed)) return;
  const hits = findSensitive(text);
  if (!hits.length) return;
  const detail = hits.map((h) => `${h.label} ${h.count} 处`).join('、');
  throw Object.assign(new Error(`对外内容含${detail}。确认无误后可再次发布。`), { status: 409, sensitive: hits });
}

/** 发布/预览前的基础脱敏提示：返回命中的敏感串（不修改正文） */
export function findSensitive(text) {
  const s = String(text || '');
  const hits = [];
  const patterns = [
    [/1[3-9]\d{9}/g, '手机号'],
    [/\b\d{17}[\dXx]\b/g, '身份证号'],
    [/\b\d{16,19}\b/g, '银行卡号'],
  ];
  for (const [re, label] of patterns) {
    const m = s.match(re);
    if (m) hits.push({ label, count: m.length, sample: m[0] });
  }
  return hits;
}

/**
 * 活动日期变化后联动日程分段（整体平移策略）：
 * - 开始日期变化 → 所有有日期的分段平移相同天数（素材、总结挂 day_id，跟着走不丢）
 * - 新跨度大于现有分段数 → 末尾按新日期补建分段
 * - 新跨度小于现有分段数 → 超出范围的分段转为"未排期"（不删除）
 * - 名字是自动生成格式（第 N 天…）的分段 label 跟随日期重算；手动改过名字的不动
 *
 * conn 只需实现 query（mysql2 风格返回 [rows] / [result]），方便单测替换。
 */
export async function rescheduleDays(conn, { activityId, oldDate, newDate, newEnd }) {
  const oldStart = dateOnly(oldDate);
  const newStart = dateOnly(newDate);
  if (!oldStart || !newStart) return { shifted: 0, added: 0 };
  const [days] = await conn.query(
    'SELECT id, day_index, label, day_date FROM activity_days WHERE activity_id = ? ORDER BY day_index',
    [activityId]
  );
  const delta = daysBetween(oldStart, newStart);
  const newSpan = newEnd ? Math.min(60, daysBetween(newStart, newEnd) + 1) : null;
  const newEndDay = newSpan != null ? addDays(newStart, newSpan - 1) : null;
  let shifted = 0;
  let added = 0;
  for (const d of days) {
    const idx = Number(d.day_index);
    const shiftedDate = d.day_date ? addDays(dateOnly(d.day_date), delta) : null;
    // 收缩只按日期范围判断（手动改过日期的分段 index 不再对得上位置）；没填结束日期时不动已有排期
    const finalDate = shiftedDate && newEndDay && (shiftedDate < newStart || shiftedDate > newEndDay) ? null : shiftedDate;
    const label = /^第 \d+ 天/.test(String(d.label || '')) ? dayLabel(idx, finalDate) : d.label;
    // 无变化就跳过，避免无谓写库
    if (finalDate !== dateOnly(d.day_date) || label !== d.label) {
      await conn.query('UPDATE activity_days SET day_date = ?, label = ? WHERE id = ?', [finalDate, label, d.id]);
      shifted++;
    }
  }
  const maxIndex = days.reduce((m, d) => Math.max(m, Number(d.day_index)), 0);
  if (newSpan != null) {
    for (let i = maxIndex + 1; i <= newSpan; i++) {
      const date = addDays(newStart, i - 1);
      await conn.query('INSERT INTO activity_days (activity_id, day_index, label, day_date) VALUES (?, ?, ?, ?)', [
        activityId,
        i,
        dayLabel(i, date),
        date,
      ]);
      added++;
    }
  }
  return { shifted, added };
}

// ---------- 花销台账（M1.7） ----------

/** 花销类别：台账记账与预算比对共用同一套，避免口径对不上 */
export const EXPENSE_CATEGORIES = ['场地', '物料', '交通', '餐饮', '住宿', '劳务', '其他'];

/**
 * 校验一笔花销的入参。金额必须是 ≥0 的数，最多两位小数；
 * 类别必须在白名单里；归属分段 day_id 交给路由层对着 activity_days 验。
 */
export function validateExpenseInput(body = {}) {
  const errors = [];
  const category = str(body.category);
  if (!EXPENSE_CATEGORIES.includes(category)) errors.push('花销类别不正确');
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount < 0) errors.push('金额必须是大于等于 0 的数字');
  if (Math.round(amount * 100) !== amount * 100) errors.push('金额最多两位小数');
  let paid_at = str(body.paid_at) || null;
  if (paid_at && !DATE_RE.test(paid_at)) {
    errors.push('花费日期格式应为 YYYY-MM-DD');
    paid_at = null;
  }
  const day_id = int(body.day_id);
  if (body.day_id && !day_id) errors.push('归属分段参数不正确');
  return {
    errors,
    values: {
      category,
      item: str(body.item).slice(0, 200) || null,
      amount: Math.round(amount * 100) / 100,
      paid_at,
      day_id: body.day_id ? day_id : null,
      payer: str(body.payer).slice(0, 50) || null,
    },
  };
}

/**
 * 策划方案「预算」段是叙述，花销台账要的是分项数字。
 * 只认阿拉伯数字，类别对上台账的 7 个白名单（讲师费归劳务）。
 * 有「合计/总预算」就用那个数当总额，否则用分项相加；整段只有一个预算金额时只填总额。
 */
const PLAN_BUDGET_CATEGORIES = [
  ['劳务', ['讲师费', '讲课费', '专家费', '劳务费', '课酬', '讲酬', '讲师', '劳务']],
  ['餐饮', ['餐饮费', '茶歇费', '餐费', '茶歇', '用餐', '餐饮']],
  ['住宿', ['住宿费', '酒店', '住宿']],
  ['交通', ['交通费', '车费', '用车', '交通']],
  ['物料', ['物料费', '印刷费', '物资', '印刷', '物料']],
  ['场地', ['场地费', '场租', '会场', '场地']],
  ['其他', ['其他费用', '杂费', '其他']],
];

function planBudgetLabel(piece) {
  const head = String(piece || '').split(/[:：]/)[0].replace(/^[·•\-\s、,，]+/, '').trim();
  return head.slice(0, 16);
}

function matchPlanBudgetCategory(piece) {
  const scope = planBudgetLabel(piece);
  if (!scope) return null;
  for (const [cat, words] of PLAN_BUDGET_CATEGORIES) {
    if (words.some((w) => scope.includes(w))) return cat;
  }
  return null;
}

function isPlanBudgetTotal(piece) {
  if (matchPlanBudgetCategory(piece)) return false;
  return /总预算|预算合计|预算总额|合计|总计|共计|总共|预算控制|^预算|经费/.test(planBudgetLabel(piece));
}

/** 一行里的金额。人数、时刻、年份跳过；「含/包括」只取第一个数，避免括号里的明细被加两次 */
function planMoneyAmounts(text, { firstOnly = false } = {}) {
  const s = String(text || '');
  const out = [];
  const re = /(?<![.\d])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*(万)?(?:\s*(?:元|块))?/g;
  for (const m of s.matchAll(re)) {
    const after = s.slice(m.index + m[0].length);
    const hasUnit = Boolean(m[3]) || /元|块/.test(m[0]);
    if (/^\s*[:：]/.test(after)) continue;
    if (!hasUnit && /^\s*(人|家|位|名|场|次|天|日|小时|分钟|页|份|个|套|年)/.test(after)) continue;
    let n = Number(String(m[1]).replace(/,/g, ''));
    if (m[2]) n += Number(`0.${m[2]}`);
    if (m[3]) n *= 10000;
    if (!Number.isFinite(n) || n < 0 || n >= 1e9) continue;
    out.push(Math.round(n * 100) / 100);
    if (firstOnly) break;
  }
  return out;
}

export function parsePlanBudget(text) {
  const raw = String(text || '').replace(/\r/g, '').trim();
  if (!raw) return { total: null, items: {} };
  const items = {};
  let explicitTotal = null;
  const pieces = [];
  for (const line of raw.split('\n')) {
    for (const part of line.split(/[;；]/)) {
      const t = part.trim();
      if (t) pieces.push(t);
    }
  }
  for (const piece of pieces) {
    if (isPlanBudgetTotal(piece)) {
      const amounts = planMoneyAmounts(piece);
      if (amounts.length) explicitTotal = amounts[amounts.length - 1];
      continue;
    }
    const cat = matchPlanBudgetCategory(piece);
    if (!cat) continue;
    const amounts = planMoneyAmounts(piece, { firstOnly: /[含其中包括]/.test(piece) });
    if (!amounts.length) continue;
    const sum = amounts.reduce((a, b) => a + b, 0);
    items[cat] = Math.round(((items[cat] || 0) + sum) * 100) / 100;
  }
  if (explicitTotal == null && !Object.keys(items).length && /预算|费用|经费/.test(raw)) {
    const amounts = planMoneyAmounts(raw);
    if (amounts.length === 1) explicitTotal = amounts[0];
  }
  const itemSum = Math.round(Object.values(items).reduce((a, b) => a + b, 0) * 100) / 100;
  const total = explicitTotal != null ? explicitTotal : Object.keys(items).length ? itemSum : null;
  return { total, items };
}

/**
 * 把最新策划方案的预算写进花销台账。
 * 台账还没人定过（budget_from_plan 为空且数字也空）或仍跟方案走时才写。
 * 管理员在台账保存过后不再覆盖。force 用于「重新引用」，把台账重新交给方案。
 */
export async function applyPlanBudget(pool, activityId, sections, { force = false } = {}) {
  let text = '';
  if (Array.isArray(sections)) {
    text = String(sections.find((s) => s?.key === 'budget')?.content || sections.find((s) => s?.key === 'article')?.content || '');
  } else {
    const [rows] = await pool.query(
      'SELECT sections FROM activity_plans WHERE activity_id = ? ORDER BY version DESC LIMIT 1',
      [activityId]
    );
    const secs = safeJson(rows[0]?.sections, []);
    const list = Array.isArray(secs) ? secs : [];
    text = String(list.find((s) => s?.key === 'budget')?.content || list.find((s) => s?.key === 'article')?.content || '');
  }
  const parsed = parsePlanBudget(text);
  const [actRows] = await pool.query(
    'SELECT budget_total, budget_items, budget_from_plan FROM activities WHERE id = ?',
    [activityId]
  );
  const row = actRows[0];
  if (!row) return { copied: false, parsed, text };
  const flag = row.budget_from_plan == null ? null : Number(row.budget_from_plan);
  const currentItems = parseBudgetItems(row.budget_items);
  const hasLedger = row.budget_total != null || Object.keys(currentItems).length > 0;
  const hasParsed = parsed.total != null || Object.keys(parsed.items).length > 0;
  const currentTotal = row.budget_total == null ? null : Number(row.budget_total);

  if (!force && flag === 0) {
    return { copied: false, parsed, text, budget_from_plan: 0 };
  }
  if (!force && flag == null && hasLedger) {
    await pool.query('UPDATE activities SET budget_from_plan = 0 WHERE id = ? AND budget_from_plan IS NULL', [activityId]);
    return {
      copied: false,
      locked: true,
      parsed,
      text,
      budget_total: currentTotal,
      budget_items: Object.keys(currentItems).length ? JSON.stringify(currentItems) : null,
      budget_from_plan: 0,
    };
  }
  if (!force && flag == null && !hasParsed) {
    return { copied: false, parsed, text, budget_from_plan: null };
  }
  if (force && !hasParsed) {
    return { copied: false, parsed, text, budget_from_plan: flag };
  }

  const itemsJson = Object.keys(parsed.items).length ? JSON.stringify(parsed.items) : null;
  const itemsSame = EXPENSE_CATEGORIES.every((cat) => {
    const left = currentItems[cat] == null ? null : Number(currentItems[cat]);
    const right = parsed.items[cat] == null ? null : Number(parsed.items[cat]);
    return left === right;
  });
  const same = flag === 1 && currentTotal === parsed.total && itemsSame;
  if (!same || force) {
    await pool.query(
      'UPDATE activities SET budget_total = ?, budget_items = ?, budget_from_plan = 1 WHERE id = ?',
      [parsed.total, itemsJson, activityId]
    );
  }
  return {
    copied: !same,
    parsed,
    text,
    budget_total: parsed.total,
    budget_items: itemsJson,
    budget_from_plan: 1,
  };
}

/** 分类别预算 JSON：库里存 TEXT，读出来归一成 { 类别: 金额 }，脏数据丢弃 */
export function parseBudgetItems(raw) {
  if (!raw) return {};
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return {};
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const n = Number(v);
    if (EXPENSE_CATEGORIES.includes(k) && Number.isFinite(n) && n >= 0) out[k] = Math.round(n * 100) / 100;
  }
  return out;
}

/**
 * 花销台账汇总：按 7 类别白名单归并实际支出与预算，供政府汇报（HTML/Word/PDF）与生成物共用。
 * activityRow 需含 budget_items（JSON 字符串）与 budget_total；exps 为花销行（amount/category/paid_at）。
 */
export function buildExpenseData(activityRow, exps) {
  const budgetItems = safeJson(activityRow?.budget_items, {}) || {};
  const budgetTotal = activityRow?.budget_total != null ? Number(activityRow.budget_total) : null;
  const byCategory = {};
  let total = 0;
  let minDate = null;
  let maxDate = null;
  for (const row of exps || []) {
    const amt = Number(row.amount) || 0;
    byCategory[row.category] = (byCategory[row.category] || 0) + amt;
    total += amt;
    const d = dateOnly(row.paid_at);
    if (d) {
      minDate = minDate ? (d < minDate ? d : minDate) : d;
      maxDate = maxDate ? (d > maxDate ? d : maxDate) : d;
    }
  }
  const cats = EXPENSE_CATEGORIES.filter((cat) => budgetItems[cat] != null || byCategory[cat] != null);
  const categories = cats.map((cat) => ({
    category: cat,
    budget: budgetItems[cat] != null ? Number(budgetItems[cat]) : null,
    actual: byCategory[cat] || 0,
  }));
  return {
    categories,
    byCategory,
    total: Math.round(total * 100) / 100,
    count: (exps || []).length,
    budgetTotal,
    range: minDate ? `${minDate} 至 ${maxDate}` : '',
  };
}
