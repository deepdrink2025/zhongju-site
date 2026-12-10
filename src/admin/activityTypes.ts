/** 活动管理模块的类型与展示辅助 */

export type AssetKind = 'image' | 'audio' | 'video' | 'doc' | 'note' | 'link';
export type AssetStatus = 'uploaded' | 'processing' | 'ready' | 'failed';
export type ActivityStatus = 'ongoing' | 'ended' | 'archived';

export interface Activity {
  id: number;
  title: string;
  activity_date: string;
  end_date: string | null;
  tags: string[];
  ai_brief: string | null;
  /** 公开主页上的简介。和喂给 AI 的活动说明分开 */
  public_intro?: string | null;
  location: string | null;
  organizer: string | null;
  cover_asset_id: number | null;
  status: ActivityStatus;
  is_backfill: boolean;
  owner_user_id: number;
  owner_name: string | null;
  role: string | null;
  /** 主管理员恒为 true；活动管理员只有自己创建的活动为 true */
  can_edit?: boolean;
  asset_count: number;
  artifact_count: number;
  pending_jobs: number;
  /** 报名（M1.5）：开启后才有值 */
  need_signup?: boolean;
  signup_count?: number;
  signup_head?: number;
  signup_capacity?: number | null;
  signup_state?: 'draft' | 'open' | 'closed' | null;
  /** 公开主页（M1.10）：token 固定不变，下架只关 pub_enabled */
  public_token?: string | null;
  pub_enabled?: boolean;
  /** 花销台账（M1.7）：预算总额与分类别预算 */
  budget_total?: number | null;
  budget_items?: Record<string, number>;
  /** true：数字仍跟策划方案走；false：已在台账里保存过 */
  budget_from_plan?: boolean | null;
  created_at: string;
  updated_at: string;
}

export type ExpenseCategory = '场地' | '物料' | '交通' | '餐饮' | '住宿' | '劳务' | '其他';

export interface ExpenseFile {
  id: number;
  expense_id: number;
  original_name: string;
  mime: string | null;
  size: number;
  is_image: boolean;
  created_at: string;
}

export interface Expense {
  id: number;
  activity_id: number;
  day_id: number | null;
  category: ExpenseCategory;
  item: string | null;
  amount: number;
  paid_at: string | null;
  payer: string | null;
  created_by: number | null;
  created_at: string;
  files: ExpenseFile[];
}

export const EXPENSE_CATEGORIES: ExpenseCategory[] = ['场地', '物料', '交通', '餐饮', '住宿', '劳务', '其他'];

export interface ActivityDay {
  id: number;
  activity_id: number;
  day_index: number;
  label: string;
  day_date: string | null;
  /** 素材页手写的当日重点，生成时间轴时优先采纳 */
  highlight?: string | null;
}

export interface Asset {
  id: number;
  activity_id: number;
  day_id: number | null;
  kind: AssetKind;
  original_name: string;
  mime: string | null;
  size: number;
  duration: number | null;
  width: number | null;
  height: number | null;
  captured_at: string | null;
  status: AssetStatus;
  status_note: string | null;
  ai_text: string | null;
  ai_json: Record<string, unknown> | null;
  note: string | null;
  /** 勾选后才出现在公开主页和报名封面 */
  pub_visible?: boolean;
  has_thumb: boolean;
  has_playback: boolean;
  created_at: string;
}

export type ArtifactKind = 'daily_summary' | 'overview' | 'timeline_page' | 'gov_report' | 'media_summary';

export const ARTIFACT_KIND_LABELS: Record<ArtifactKind, string> = {
  daily_summary: '单日总结',
  overview: '整场总览',
  timeline_page: '时间轴宣传页',
  gov_report: '汇报总结与财务台账',
  media_summary: '宣传总结文案',
};

export interface ArtifactBrief {
  id: number;
  day_id: number | null;
  /** 单日总结对应的天次（多日活动区分是哪一天） */
  day_label?: string | null;
  day_date?: string | null;
  kind: ArtifactKind;
  title: string;
  status: 'draft' | 'published';
  version: number;
  model: string | null;
  created_at: string;
}

export interface JobRow {
  id: number;
  asset_id: number | null;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts?: number;
  error: string | null;
  result: { step?: string } | null;
  payload?: { kind?: string; day_id?: number | null } | null;
  model?: string | null;
  tokens?: number | null;
  created_at: string;
  finished_at?: string | null;
}

export interface Member {
  id: number;
  user_id: number;
  role: 'owner' | 'editor' | 'viewer';
  name: string;
  username: string;
}

export interface AiConfig {
  text: boolean;
  vision: boolean;
  asr: boolean;
  model: string | null;
  asr_model: string | null;
}

/** 活动详情接口的完整返回（detail 页一次性拉取） */
export interface ActivityDetailData {
  activity: Activity;
  days: ActivityDay[];
  assets: Asset[];
  artifacts: ArtifactBrief[];
  jobs: JobRow[];
  signup: SignupSummary | null;
  expenses: Expense[];
  /** 策划方案预算段里识别出的金额，台账可引用 */
  plan_budget?: { total: number | null; items: Record<string, number> };
  ai: AiConfig & { base?: string; visionModel?: string; asrProvider?: string; maxTokens?: number };
}

export interface SignupSummary {
  id: number;
  intro: string | null;
  fields: unknown[];
  capacity: number | null;
  need_review: boolean;
  group_enabled: boolean;
  group_max: number;
  open_at: string | null;
  close_at: string | null;
  status: 'draft' | 'open' | 'closed';
  success_note: string | null;
  used: number;
  entries: number;
}

// ---------- 策划（M1.6） ----------

export interface PlanSection {
  key: string;
  label: string;
  content: string;
}

export interface PlanPoint {
  text: string;
  source?: string;
}

export interface PlanDigest {
  points?: PlanPoint[];
  chars?: number;
  model?: string | null;
  skipped?: boolean;
  at?: string;
}

export interface ArticleFull {
  title: string;
  paragraphs: string[];
}

export interface PlanPromos {
  moment?: string;
  article?: string;
  /** 公众号正式文案：结构化保持版式；旧数据可能是字符串 */
  article_full?: string | ArticleFull;
  signup?: string;
}

export interface ActivityPlan {
  id: number;
  activity_id: number;
  version: number;
  title: string;
  sections: PlanSection[];
  digest: PlanDigest;
  promos: PlanPromos;
  sources: { asset_id: number; name: string; kind: string }[];
  status: 'draft' | 'final';
  model: string | null;
  updated_at: string;
}

export interface PlanVersion {
  id: number;
  version: number;
  title: string;
  status: string;
  model: string | null;
  updated_at: string;
}

export interface PlanJobRow {
  id: number;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  error: string | null;
  result: Record<string, unknown> | null;
  model?: string | null;
  created_at: string;
  finished_at?: string | null;
}

export interface PlanCandidate {
  asset_id: number;
  name: string;
  kind: AssetKind;
  mime: string | null;
  size: number;
  ready: boolean;
  chars: number;
  usable: boolean;
}

export interface PlanBundle {
  plan: ActivityPlan | null;
  versions: PlanVersion[];
  sources: PlanCandidate[];
  jobs: PlanJobRow[];
  stats: { total: number; filled: number; chars: number; missing: { key: string; label: string }[] };
  meta: {
    sections: { key: string; label: string; hint: string }[];
    promos: { key: string; label: string; hint: string }[];
    ai: { text: boolean; vision: boolean; model: string | null };
    staff_names?: string;
  };
}

export interface ModuleConfig {
  ai: AiConfig;
  ffmpeg: boolean;
  limits: Record<string, number>;
  chunk_size: number;
}

export const KIND_LABELS: Record<AssetKind, string> = {
  image: '图片',
  audio: '音频',
  video: '视频',
  doc: '文档',
  note: '速记',
  link: '链接',
};

export const STATUS_LABELS: Record<ActivityStatus, string> = {
  ongoing: '进行中',
  ended: '已结束',
  archived: '已封存',
};

export const STATUS_CLASS: Record<ActivityStatus, string> = {
  ongoing: 'bg-emerald-100 text-emerald-700',
  ended: 'bg-sky-100 text-sky-700',
  archived: 'bg-slate-200 text-slate-600',
};

export const ASSET_STATUS_LABELS: Record<AssetStatus, string> = {
  uploaded: '排队中',
  processing: '处理中',
  ready: '就绪',
  failed: '处理失败',
};

export function fmtSize(n: number) {
  if (!n) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function fmtDuration(seconds: number | null) {
  if (!seconds) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

export function fmtTs(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fmtDate(s: string | null | undefined) {
  if (!s) return '—';
  return String(s).slice(0, 10);
}

const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})/;

/** 2026-11-18 → 2026年11月18日 */
export function fmtDateCN(s: string | null | undefined) {
  if (!s) return '—';
  const m = DATE_PARTS.exec(String(s));
  return m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日` : String(s);
}

/** 2026-11-18 → 11月18日（时间轴左侧用，省掉年份） */
export function fmtMonthDay(s: string | null | undefined) {
  if (!s) return '—';
  const m = DATE_PARTS.exec(String(s));
  return m ? `${Number(m[2])}月${Number(m[3])}日` : String(s);
}

/** 单日返回「11月18日」，同年跨日返回「11月18日 – 11月19日」，跨年返回完整日期 */
export function fmtDayRange(start: string | null | undefined, end: string | null | undefined) {
  if (!start) return '—';
  if (!end || String(start).slice(0, 10) === String(end).slice(0, 10)) return fmtMonthDay(start);
  if (String(start).slice(0, 4) === String(end).slice(0, 4)) return `${fmtMonthDay(start)} – ${fmtMonthDay(end)}`;
  return `${fmtDateCN(start)} – ${fmtDateCN(end)}`;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 星期（按 UTC 解析，避免本地时区把日期挪一天） */
export function weekdayCN(s: string | null | undefined) {
  if (!s) return '';
  const t = Date.parse(`${String(s).slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? WEEKDAYS[new Date(t).getUTCDay()] : '';
}

export const JOB_LABELS: Record<string, string> = {
  image_describe: '图片识别',
  audio_transcribe: '音频转写',
  video_prepare: '视频处理',
  summary_generate: '生成总结',
};
