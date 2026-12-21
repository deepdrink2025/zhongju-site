/**
 * 共域认领规则。时间一律按 Asia/Shanghai 计算，工作日为周一至周五。
 * 纯函数，方便单测，不碰数据库。
 */

export const TZ = 'Asia/Shanghai';

export const DEFAULT_RULES = {
  daily_limit: 8,
  first_contact_hours: 4,
  cooldown_days: 7,
  overdue_release_days: 2,
  work_start: '09:00',
  work_end: '18:00',
};

export const RESULTS = ['未接通', '已接通无需求', '有意向', '已约访', '暂缓', '已签订合同', '无效信息'];
export const NEED_NEXT = new Set(['未接通', '有意向', '已约访', '暂缓']);
export const ACTIVE_STATUSES = ['claimed', 'following', 'intention', 'appointed', 'paused', 'unreachable'];
export const CLOSED_STATUSES = ['no_need', 'invalid', 'signed'];
export const MANUAL_SOURCES = ['转介绍', '展会', '陌拜', '老客户', '其他'];

export const STATUS_LABELS = {
  pool: '待认领',
  review: '待审',
  discarded: '已丢弃',
  claimed: '已认领待首联',
  following: '跟进中',
  intention: '有意向',
  appointed: '已约访',
  paused: '暂缓',
  unreachable: '未接通',
  no_need: '无需求',
  invalid: '无效',
  signed: '已签订合同',
};

const RESULT_STATUS = {
  未接通: 'unreachable',
  已接通无需求: 'no_need',
  有意向: 'intention',
  已约访: 'appointed',
  暂缓: 'paused',
  已签订合同: 'signed',
  无效信息: 'invalid',
};

export function statusFromResult(result) {
  return RESULT_STATUS[result] || null;
}

const shanghaiFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
});

export function shanghaiParts(date = new Date()) {
  const parts = Object.fromEntries(shanghaiFormatter.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: parts.weekday,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

export function shanghaiDate(day, minutes) {
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return new Date(`${day}T${hh}:${mm}:00+08:00`);
}

/** 最近检索的默认起点：上海时间今天 0 点往前 6 天，含今天共 7 个自然日。 */
export function recentFetchSince(now = new Date()) {
  const start = shanghaiDate(shanghaiParts(now).day, 0);
  return new Date(start.getTime() - 6 * 86400000);
}

function parseHm(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return fallback;
  return h * 60 + min;
}

export function workWindow(rules = DEFAULT_RULES) {
  const start = parseHm(rules.work_start, 9 * 60);
  const end = parseHm(rules.work_end, 18 * 60);
  return end > start ? { start, end } : { start: 9 * 60, end: 18 * 60 };
}

export function isWorkday(date) {
  const wd = shanghaiParts(date).weekday;
  return wd !== 'Sat' && wd !== 'Sun';
}

function addCalendarDays(day, n) {
  const d = new Date(`${day}T12:00:00+08:00`);
  d.setTime(d.getTime() + n * 86400000);
  return shanghaiParts(d).day;
}

/** 从 from 起，把工作时段内的分钟数往后推。非工作时间不计入。 */
export function addWorkingMinutes(from, minutes, rules = DEFAULT_RULES) {
  const { start, end } = workWindow(rules);
  let left = Math.max(0, Math.round(minutes));
  let cursor = new Date(from);
  for (let guard = 0; guard < 400 && left > 0; guard += 1) {
    const p = shanghaiParts(cursor);
    if (!isWorkday(cursor) || p.minutes >= end) {
      const nextDay = addCalendarDays(p.day, 1);
      cursor = shanghaiDate(nextDay, start);
      continue;
    }
    if (p.minutes < start) {
      cursor = shanghaiDate(p.day, start);
      continue;
    }
    const available = end - p.minutes;
    if (left <= available) {
      return shanghaiDate(p.day, p.minutes + left);
    }
    left -= available;
    cursor = shanghaiDate(addCalendarDays(p.day, 1), start);
  }
  return cursor;
}

export function firstContactDue(claimedAt, rules = DEFAULT_RULES) {
  const hours = Number(rules.first_contact_hours) || DEFAULT_RULES.first_contact_hours;
  return addWorkingMinutes(new Date(claimedAt), hours * 60, rules);
}

/** 从某时刻起再过 n 个工作日，时刻保持不变（落到非工作日则顺延到下一工作日同一时刻）。 */
export function addWorkingDays(from, days) {
  let cursor = new Date(from);
  let left = Math.max(0, Number(days) || 0);
  while (left > 0) {
    cursor = new Date(cursor.getTime() + 86400000);
    if (isWorkday(cursor)) left -= 1;
  }
  while (!isWorkday(cursor)) cursor = new Date(cursor.getTime() + 86400000);
  return cursor;
}

export function overdueReleaseAt(nextFollowAt, rules = DEFAULT_RULES) {
  if (!nextFollowAt) return null;
  return addWorkingDays(new Date(nextFollowAt), Number(rules.overdue_release_days) || DEFAULT_RULES.overdue_release_days);
}

export function isOverdue(lead, now = new Date()) {
  if (!lead || !ACTIVE_STATUSES.includes(lead.status) || lead.status === 'claimed') return false;
  if (!lead.next_follow_at) return false;
  if (lead.status === 'appointed' && new Date(lead.next_follow_at) > now) return false;
  return new Date(lead.next_follow_at) <= now;
}

export function normalizeCompany(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（）()]/g, '');
}

export function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

export function maskPhone(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  const digits = normalizePhone(raw);
  if (digits.length >= 11) return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  if (digits.length >= 5) return `${digits.slice(0, 2)}****${digits.slice(-2)}`;
  if (raw.length <= 2) return '*'.repeat(raw.length);
  return `${raw.slice(0, 1)}***${raw.slice(-1)}`;
}

// 公海的自由文本也可能带着录入人粘贴的联系方式。
export function publicText(value, lead) {
  let text = String(value || '');
  for (const field of [lead.phone, lead.wechat, lead.contact_name]) {
    if (field) text = text.replaceAll(field, '***');
  }
  return text.replace(/[\w.+-]+@[\w.-]+\.[a-z]+/gi, '***')
    .replace(/(?:微信号?|微号|weixin|wechat|vx)\s*[:：]?\s*[\w.-]+/gi, '微信***')
    .replace(/\+?\d[\d\s()（）-]{5,}\d/g, '***');
}

export function maskWechat(wechat) {
  const raw = String(wechat || '').trim();
  if (!raw) return '';
  if (raw.length === 1) return '*';
  return `${raw.slice(0, 1)}***`;
}

export function validateFollowup(body = {}, now = new Date()) {
  const result = String(body.result || '').trim();
  if (!RESULTS.includes(result)) return '请选择联系结果';
  const reason = String(body.reason || '').trim();
  if (result === '无效信息' && !reason) return '无效信息必须填写原因';
  if (reason.length > 200) return '原因不超过 200 字';
  const note = String(body.note || '').trim();
  if (note.length > 1000) return '备注不超过 1000 字';
  if (NEED_NEXT.has(result)) {
    const next = body.next_follow_at ? new Date(body.next_follow_at) : null;
    if (!next || Number.isNaN(next.getTime())) return '请填写下次跟进时间';
    if (next <= now) return '下次跟进时间必须晚于当前时间';
  }
  return null;
}

export function claimBlockReason({ rules = DEFAULT_RULES, claimsToday = 0, pendingFirst = 0, overdueCount = 0, cooling = false }) {
  if (pendingFirst > 0) return '还有已认领但未写联系结果的线索，先完成首联再认领';
  if (overdueCount > 0) return '还有跟进已逾期的线索，先更新结果再认领';
  if (claimsToday >= (Number(rules.daily_limit) || DEFAULT_RULES.daily_limit)) {
    return `今天已认领 ${claimsToday} 条，达到每日上限`;
  }
  if (cooling) return '这条线索刚被你退回，冷却期内不能再次认领';
  return null;
}

/** 总览筛选区间。只传 date 时按单日；from/to 为含首尾的日期。最长 366 天。 */
export function parseCrmRange(query = {}, today) {
  const ok = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
  let from = ok(query.from) ? String(query.from) : ok(query.date) ? String(query.date) : today;
  let to = ok(query.to) ? String(query.to) : from;
  if (from > to) {
    const swap = from;
    from = to;
    to = swap;
  }
  const start = new Date(`${from}T00:00:00+08:00`);
  const endDay = new Date(`${to}T00:00:00+08:00`);
  const days = Math.round((endDay.getTime() - start.getTime()) / 86400000) + 1;
  if (!Number.isFinite(days) || days < 1 || shanghaiParts(start).day !== from || shanghaiParts(endDay).day !== to) return { error: '日期区间不正确' };
  if (days > 366) return { error: '筛选区间不能超过 366 天' };
  return { from, to, days };
}

export function eachDay(from, to) {
  const days = [];
  let cursor = from;
  while (cursor <= to) {
    days.push(cursor);
    if (cursor === to) break;
    const next = new Date(`${cursor}T12:00:00+08:00`);
    next.setTime(next.getTime() + 86400000);
    cursor = shanghaiParts(next).day;
  }
  return days;
}

const LIST_STATUSES = new Set([
  'pool',
  'review',
  'claimed',
  'following',
  'intention',
  'appointed',
  'paused',
  'unreachable',
  'no_need',
  'invalid',
  'signed',
  'active',
  'closed',
]);

export function parseLeadListQuery(query = {}) {
  const q = String(query.q || '').trim().slice(0, 80);
  const status = String(query.status || '').trim();
  if (status && !LIST_STATUSES.has(status)) return { error: '状态筛选不正确' };
  const ownerRaw = String(query.owner || '').trim();
  let owner = null;
  if (ownerRaw === 'none') owner = 'none';
  else if (ownerRaw) {
    const id = Number(ownerRaw);
    if (!Number.isInteger(id) || id <= 0) return { error: '认领人不正确' };
    owner = id;
  }
  return { q, status, owner, overdue: String(query.overdue || '') === '1' };
}

export function normalizeRules(input = {}, base = DEFAULT_RULES) {
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const hm = (v, fallback) => (/^\d{2}:\d{2}$/.test(String(v || '')) ? String(v) : fallback);
  return {
    daily_limit: num(input.daily_limit, base.daily_limit, 1, 50),
    first_contact_hours: num(input.first_contact_hours, base.first_contact_hours, 1, 24),
    cooldown_days: num(input.cooldown_days, base.cooldown_days, 0, 60),
    overdue_release_days: num(input.overdue_release_days, base.overdue_release_days, 1, 14),
    work_start: hm(input.work_start, base.work_start),
    work_end: hm(input.work_end, base.work_end),
  };
}
