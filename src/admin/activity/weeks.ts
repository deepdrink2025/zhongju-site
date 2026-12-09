/** 周历用到的日期工具（纯函数，单测覆盖） */

const DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/** 2026-11-26T00:00:00.000Z → 2026-11-26；无效返回 '' */
export function dateOnly(s: string | null | undefined): string {
  const m = DATE.exec(String(s || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

export function addDaysStr(date: string, days: number): string {
  const [y, m, d] = String(date).split('-').map(Number);
  const t = Date.UTC(y, (m || 1) - 1, d || 1) + days * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

/** 周一为一周起点（0=周一 … 6=周日） */
export function weekdayIndexMon(date: string): number {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t)) return 0;
  return (new Date(t).getUTCDay() + 6) % 7;
}

/** 所在周的周一 */
export function mondayOf(date: string): string {
  return addDaysStr(date, -weekdayIndexMon(date));
}

export const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export function fmtMD(date: string): string {
  const m = DATE.exec(date);
  return m ? `${Number(m[2])}/${Number(m[3])}` : date;
}

export function fmtMonthDayCN(date: string): string {
  const m = DATE.exec(date);
  return m ? `${Number(m[2])}月${Number(m[3])}日` : date;
}

export function weekLabel(start: string, end: string): string {
  return `${fmtMonthDayCN(start)} – ${fmtMonthDayCN(end)}`;
}

export interface WeekCell {
  date: string | null;
  weekday: string;
  /** 当天活动的分段（一天多段也能显示） */
  items: { id: number; label: string }[];
}

export interface WeekBucket {
  index: number;
  start: string;
  end: string;
  label: string;
  cells: WeekCell[];
}

interface DayLike {
  id: number;
  label: string;
  day_date: string | null;
}

/**
 * 把活动的分段按周铺成日历。
 * - 一天可能有多段（上午/下午），所以 cell.items 是数组
 * - 没填日期的分段单独返回，不硬塞进日历
 * - 周从活动首日所在周的周一开始，到末日所在周结束
 */
export function buildWeeks(days: DayLike[]): { weeks: WeekBucket[]; unscheduled: DayLike[] } {
  const byDate = new Map<string, { id: number; label: string }[]>();
  const unscheduled: DayLike[] = [];

  for (const d of days || []) {
    const key = dateOnly(d.day_date);
    if (!key) {
      unscheduled.push(d);
      continue;
    }
    const list = byDate.get(key) || [];
    list.push({ id: d.id, label: d.label });
    byDate.set(key, list);
  }

  const dates = [...byDate.keys()].sort();
  if (!dates.length) return { weeks: [], unscheduled };

  const first = mondayOf(dates[0]);
  const last = addDaysStr(mondayOf(dates[dates.length - 1]), 6);

  const weeks: WeekBucket[] = [];
  let cursor = first;
  let index = 0;
  while (cursor <= last) {
    const cells: WeekCell[] = [];
    for (let i = 0; i < 7; i++) {
      const date = addDaysStr(cursor, i);
      cells.push({ date, weekday: WEEKDAY_LABELS[i], items: byDate.get(date) || [] });
    }
    weeks.push({
      index,
      start: cursor,
      end: addDaysStr(cursor, 6),
      label: weekLabel(cursor, addDaysStr(cursor, 6)),
      cells,
    });
    cursor = addDaysStr(cursor, 7);
    index += 1;
  }
  return { weeks, unscheduled };
}

/** 今天落在第几周（不在活动区间内返回 -1） */
export function weekIndexOfDate(weeks: WeekBucket[], date: string): number {
  const key = dateOnly(date);
  if (!key) return -1;
  return weeks.findIndex((w) => key >= w.start && key <= w.end);
}

/** 本地时区的今天（YYYY-MM-DD）。用本地日期而不是 UTC，避免早上八点前跨天 */
export function todayStr(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
