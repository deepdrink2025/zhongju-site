export const CRM_RESULTS = ['未接通', '已接通无需求', '有意向', '已约访', '暂缓', '已签订合同', '无效信息'] as const;
export const NEED_NEXT = new Set(['未接通', '有意向', '已约访', '暂缓']);
export const CLOSED_STATUSES = new Set(['no_need', 'invalid', 'signed']);
export const MANUAL_SOURCES = ['转介绍', '展会', '陌拜', '老客户', '其他'];

export const CRM_STATUS: Record<string, string> = {
  pool: '待认领',
  review: '待审',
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

export type OpportunityPriority = {
  score: number;
  factors: { label: string; points: number }[];
  estimated?: boolean;
};

export interface CrmLead {
  priority?: OpportunityPriority;
  review?: { reasons: string[]; blocked?: boolean; checked_at?: string; evidence?: string };
  id: number;
  company: string;
  summary: string;
  region: string;
  demand_type: string;
  intermediary: boolean;
  contact_name: string;
  phone: string;
  wechat: string;
  contact_masked: boolean;
  source_type: string;
  source_name: string;
  source_url: string;
  source_count?: number;
  sources?: { url: string; site: string; note?: string }[];
  excerpt: string;
  confidence: number | null;
  status: string;
  owner_user_id: number | null;
  owner_name: string | null;
  claimed_at: string | null;
  first_contact_due_at: string | null;
  next_follow_at: string | null;
  last_follow_at: string | null;
  last_result: string;
  last_note?: string;
  last_reason?: string;
  note_count?: number;
  seen_count: number;
  overdue: boolean;
  created_at: string;
}

export interface CrmFollowup {
  id: number;
  result: string;
  note: string;
  reason: string;
  next_follow_at: string | null;
  user_name: string | null;
  created_at: string;
}

export interface CrmClaimLog {
  id: number;
  action: string;
  detail: string;
  user_name: string | null;
  created_at: string;
}

export interface CrmQuota {
  daily_limit: number;
  claimed_today: number;
  remaining: number;
}

export interface CrmRules {
  daily_limit: number;
  first_contact_hours: number;
  cooldown_days: number;
  overdue_release_days: number;
  work_start: string;
  work_end: string;
}

export interface CrmProfile {
  id: number;
  name: string;
  request_text: string;
  run_time: string;
  enabled: boolean;
  retrieve_prompt: string;
}

export function fmtTime(value?: string | null) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 16).replace('T', ' ');
  return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

export function toLocalInput(value?: string | null) {
  const d = value ? new Date(value) : new Date(Date.now() + 24 * 3600000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

export function fromLocalInput(value: string) {
  if (!value) return '';
  return new Date(`${value}:00+08:00`).toISOString();
}
