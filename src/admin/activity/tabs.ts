/** 活动详情页的页签定义（顺序即展示顺序） */
export interface ActivityTab {
  key: string;
  label: string;
  /** 有内容时才显示的角标数字来源 */
  badge?: 'assets' | 'signup' | 'artifacts' | 'plan' | 'expenses';
}

export const ACTIVITY_TABS: ActivityTab[] = [
  { key: 'overview', label: '概览' },
  { key: 'plan', label: '策划' },
  { key: 'promos', label: '对外文案' },
  { key: 'schedule', label: '日程' },
  { key: 'assets', label: '素材', badge: 'assets' },
  { key: 'signup', label: '报名', badge: 'signup' },
  { key: 'artifacts', label: '生成物', badge: 'artifacts' },
  { key: 'expenses', label: '花销台账', badge: 'expenses' },
  { key: 'settings', label: '设置' },
];

export const TAB_KEYS = ACTIVITY_TABS.map((t) => t.key);

export function normalizeTab(tab: string | undefined): string {
  return tab && TAB_KEYS.includes(tab) ? tab : 'overview';
}
