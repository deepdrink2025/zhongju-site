/** 活动报名模块的类型与展示辅助 */
import { beijingDay } from './types';

export type SignupFieldType =
  | 'text'
  | 'textarea'
  | 'phone'
  | 'number'
  | 'date'
  | 'radio'
  | 'checkbox'
  | 'select'
  | 'section';

export interface SignupField {
  key: string;
  type: SignupFieldType;
  label: string;
  required?: boolean;
  placeholder?: string;
  maxLength?: number;
  min?: number;
  max?: number;
  options?: string[];
  hidden?: boolean;
  map?: 'name' | 'phone' | 'unit';
}

export type SignupFormStatus = 'draft' | 'open' | 'closed';
export type SignupEntryStatus = 'pending' | 'approved' | 'rejected' | 'checked_in' | 'cancelled';

export interface SignupForm {
  id: number;
  activity_id: number;
  intro: string | null;
  fields: SignupField[];
  capacity: number | null;
  need_review: boolean;
  group_enabled: boolean;
  group_max: number;
  open_at: string | null;
  close_at: string | null;
  status: SignupFormStatus;
  success_note: string | null;
  created_at: string;
  updated_at: string;
}

export type SignupState = 'none' | 'draft' | 'closed' | 'not_open' | 'expired' | 'full' | 'open';

export interface SignupStats {
  used: number;
  entries: number;
  capacity: number | null;
  remaining: number | null;
  checked_in: number;
  pending: number;
  state: SignupState;
  open: boolean;
}

export interface SignupConfig {
  enabled: boolean;
  form: SignupForm | null;
  stats: SignupStats;
  token: string | null;
  url: string | null;
  can_edit: boolean;
}

export interface SignupEntry {
  id: number;
  activity_id: number;
  name: string;
  phone: string;
  phone_masked: boolean;
  unit: string | null;
  data: Record<string, string | string[]>;
  headcount: number;
  code: string;
  batch_code: string | null;
  status: SignupEntryStatus;
  note: string | null;
  checked_in_at: string | null;
  created_at: string;
}

export interface PublicSignup {
  activity: {
    title: string;
    activity_date: string;
    end_date: string | null;
    location: string | null;
    organizer: string | null;
    tags: string[];
  };
  form: {
    intro: string | null;
    fields: SignupField[];
    capacity: number | null;
    group_enabled: boolean;
    group_max: number;
    close_at: string | null;
    success_note: string | null;
  };
  open: boolean;
  reason: SignupState;
  reason_text: string;
  stats: { used: number; capacity: number | null; remaining: number | null };
  cover_url: string | null;
}

export const FIELD_TYPE_LABELS: Record<SignupFieldType, string> = {
  text: '单行文本',
  textarea: '多行文本',
  phone: '手机号',
  number: '数字',
  date: '日期',
  radio: '单选',
  checkbox: '多选',
  select: '下拉选择',
  section: '说明文字',
};

export const ENTRY_STATUS_LABELS: Record<SignupEntryStatus, string> = {
  pending: '待审核',
  approved: '已报名',
  rejected: '未通过',
  checked_in: '已签到',
  cancelled: '已取消',
};

export const ENTRY_STATUS_CLASS: Record<SignupEntryStatus, string> = {
  pending: 'bg-amber-100 text-amber-700',
  approved: 'bg-emerald-100 text-emerald-700',
  rejected: 'bg-slate-200 text-slate-600',
  checked_in: 'bg-ad-100 text-ad-700',
  cancelled: 'bg-slate-100 text-slate-400',
};

export const SIGNUP_STATE_LABELS: Record<SignupState, string> = {
  none: '未开启',
  draft: '未发布',
  closed: '已关闭',
  not_open: '未开始',
  expired: '已截止',
  full: '名额已满',
  open: '报名中',
};

export const SIGNUP_STATE_CLASS: Record<SignupState, string> = {
  none: 'bg-slate-100 text-slate-500',
  draft: 'bg-slate-100 text-slate-500',
  closed: 'bg-slate-200 text-slate-600',
  not_open: 'bg-sky-100 text-sky-700',
  expired: 'bg-slate-200 text-slate-600',
  full: 'bg-amber-100 text-amber-700',
  open: 'bg-emerald-100 text-emerald-700',
};

/** 默认两项：姓名必填、手机号选填（与后端 DEFAULT_FIELDS 保持一致） */
export function defaultFields(): SignupField[] {
  return [
    { key: 'name', type: 'text', label: '姓名', required: true, maxLength: 20, map: 'name' },
    { key: 'phone', type: 'phone', label: '手机号', required: false, map: 'phone' },
  ];
}

/** 新字段 key 只允许字母数字下划线，且加完不再改（历史答案靠它对位） */
export function newFieldKey() {
  return `f${Date.now().toString(36).slice(-6)}`;
}

/**
 * 选项文本 → 选项数组：中英文逗号、顿号、换行都当分隔符
 *
 * 注意：这个函数只用于「解析」，不要把它反过来给输入框当 value——
 * 输入框必须绑定原始文本，否则刚敲下的分隔符会被"拆分再拼回"吃掉。
 */
export function splitOptions(raw: string) {
  const out: string[] = [];
  for (const piece of String(raw ?? '').split(/[,，、\n\r]+/)) {
    const v = piece.trim().slice(0, 40);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= 20) break;
  }
  return out;
}

/** 常见字段一键添加，避免每次都从零填 */
export const QUICK_FIELDS: { label: string; field: () => SignupField }[] = [
  { label: '单位', field: () => ({ key: newFieldKey(), type: 'text', label: '单位', maxLength: 60, map: 'unit' }) },
  { label: '职务', field: () => ({ key: newFieldKey(), type: 'text', label: '职务', maxLength: 30 }) },
  { label: '备注', field: () => ({ key: newFieldKey(), type: 'textarea', label: '备注', maxLength: 200 }) },
  {
    label: '是否用餐',
    field: () => ({ key: newFieldKey(), type: 'radio', label: '是否用餐', options: ['需要', '不需要'] }),
  },
  {
    label: '参加场次',
    field: () => ({ key: newFieldKey(), type: 'select', label: '参加场次', options: ['上午场', '下午场', '全天'] }),
  },
];

export function maskPhone(p: string | null | undefined) {
  const s = String(p || '');
  if (s.length < 7) return s;
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

/** 明细里某字段的展示值 */
export function answerText(v: string | string[] | undefined) {
  if (v == null || v === '') return '';
  return Array.isArray(v) ? v.join('、') : String(v);
}

/** 2026-11-25 23:59:00 → 11月25日 23:59 */
export function fmtDateTimeCN(s: string | null | undefined) {
  if (!s) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(toLocalInput(s));
  if (!m) return String(s).slice(0, 10);
  return `${Number(m[2])}月${Number(m[3])}日 ${m[4]}:${m[5]}`;
}

// ---------- 编辑草稿：表单里用字符串，提交时再转类型 ----------
export interface SignupDraft {
  intro: string;
  capacity: string;
  need_review: boolean;
  group_enabled: boolean;
  group_max: number;
  open_at: string;
  close_at: string;
  success_note: string;
  fields: SignupField[];
}

/** 默认在活动前一天 23:59 截止，当天活动允许报名至当天 23:59。 */
export function defaultCloseAt(activityDate: string, now = new Date()) {
  const day = activityDate.slice(0, 10);
  if (day === beijingDay(now)) return `${day}T23:59`;
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t - 86400000);
  return `${d.toISOString().slice(0, 10)}T23:59`;
}

/** datetime-local 输入的是北京时间。历史补录可保留过去的截止时间。 */
export function confirmSignupDeadline(closeAt: string, now = new Date()) {
  if (!closeAt || Date.parse(closeAt + '+08:00') > now.getTime()) return true;
  return window.confirm('报名截止时间已过，保存后报名页将显示「报名已截止」。仍要保存吗？');
}

export function emptyDraft(activityDate?: string): SignupDraft {
  return {
    intro: '',
    capacity: '',
    need_review: false,
    group_enabled: false,
    group_max: 5,
    open_at: '',
    close_at: activityDate ? defaultCloseAt(activityDate) : '',
    success_note: '',
    fields: defaultFields(),
  };
}

/** 后端回来的 DATETIME 带 Z 与秒，转成 datetime-local 能吃的形态 */
function toLocalInput(s: string | null | undefined) {
  if (!s) return '';
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(s)) return s.replace(' ', 'T').slice(0, 16);
  const instant = Date.parse(s);
  if (!Number.isFinite(instant)) return '';
  return new Date(instant + 8 * 3600_000).toISOString().slice(0, 16);
}

export function draftFromForm(form: SignupForm): SignupDraft {
  return {
    intro: form.intro || '',
    capacity: form.capacity == null ? '' : String(form.capacity),
    need_review: form.need_review,
    group_enabled: form.group_enabled,
    group_max: form.group_max || 5,
    open_at: toLocalInput(form.open_at),
    close_at: toLocalInput(form.close_at),
    success_note: form.success_note || '',
    fields: (form.fields || []).map((f) => ({ ...f })),
  };
}

export function draftPayload(d: SignupDraft) {
  return {
    intro: d.intro,
    capacity: d.capacity === '' ? null : Number(d.capacity),
    need_review: d.need_review,
    group_enabled: d.group_enabled,
    group_max: d.group_max,
    open_at: d.open_at || null,
    close_at: d.close_at || null,
    success_note: d.success_note,
    fields: d.fields,
  };
}
