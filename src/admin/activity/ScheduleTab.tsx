import { useEffect, useMemo, useRef, useState } from 'react';
import { activityApi, activityMediaUrl } from '../api';
import { buildWeeks, dateOnly, fmtMD, todayStr, weekIndexOfDate } from './weeks';
import type { WeekBucket } from './weeks';
import type { ActivityDetailData, ArtifactBrief, Asset } from '../activityTypes';

interface Props {
  data: ActivityDetailData;
  reload: () => void;
  canEdit: boolean;
  onPreview: (asset: Asset) => void;
  onOpenArtifact: (id: number) => void;
  goTab: (tab: string, dayId?: number) => void;
  /** 选中的分段提到外层，切页签回来还在 */
  focusDay: number;
  onSelectDay: (id: number) => void;
}

function DayCell({
  cell,
  selected,
  assetCount,
  summary,
  isToday,
  inRange,
  onClick,
}: {
  cell: WeekBucket['cells'][number];
  selected: boolean;
  assetCount: number;
  summary: ArtifactBrief | null;
  isToday: boolean;
  inRange: boolean;
  onClick: () => void;
}) {
  const active = cell.items.length > 0;
  if (!cell.date) return <div />;
  return (
    <button
      onClick={onClick}
      className={[
        'flex min-h-[72px] flex-col rounded-xl px-1 py-1.5 text-left transition sm:min-h-[86px] sm:px-2 sm:py-2',
        active ? 'border bg-white hover:border-ad-500' : inRange ? 'border border-dashed bg-white hover:bg-slate-50' : 'border border-transparent bg-slate-50/40',
        selected ? 'border-ad-600 ring-2 ring-ad-100' : 'border-slate-200',
      ].join(' ')}
    >
      <span
        className={`whitespace-nowrap text-[10px] font-medium tabular-nums sm:text-[13px] ${
          active ? 'text-slate-800' : inRange ? 'text-slate-500' : 'text-slate-300'
        }`}
      >
        {fmtMD(cell.date)}
      </span>
      {isToday && <span className="mt-0.5 hidden text-[10px] text-ad-700 sm:block">今天</span>}
      <div className="mt-auto space-y-0.5">
        {active ? (
          <>
            <span className="hidden truncate text-[10px] text-slate-500 sm:block">{cell.items[0].label.replace(/（.*/, '')}</span>
            {assetCount > 0 ? (
              <span className="inline-block rounded bg-ad-50 px-1 text-[10px] tabular-nums text-ad-700">{assetCount}</span>
            ) : (
              <span className="hidden text-[10px] text-slate-300 sm:block">待上传</span>
            )}
            {summary && (
              <>
                <span className="block text-[10px] text-emerald-600 sm:hidden">·</span>
                <span className="hidden text-[10px] text-emerald-600 sm:block">已总结</span>
              </>
            )}
          </>
        ) : inRange ? (
          <span className="hidden text-[10px] text-slate-300 sm:block">未安排</span>
        ) : null}
      </div>
    </button>
  );
}

export default function ScheduleTab({ data, reload, canEdit, onPreview, onOpenArtifact, goTab, focusDay, onSelectDay }: Props) {
  const { days, assets, artifacts } = data;
  const { weeks, unscheduled } = useMemo(() => buildWeeks(days), [days]);

  const today = todayStr();
  const initialWeek = Math.max(0, weekIndexOfDate(weeks, today));
  const [weekIndex, setWeekIndex] = useState(initialWeek);
  const selectedDay = focusDay || null;
  const [mode, setMode] = useState<'week' | 'list'>('week');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const stripRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);

  // 默认选中"今天所在的那天"，今天不在区间就选第一天
  useEffect(() => {
    if (focusDay) return;
    const todayDay = days.find((d) => dateOnly(d.day_date) === today);
    const first = (todayDay || days[0])?.id;
    if (first) onSelectDay(first);
  }, [days, focusDay, today, onSelectDay]);

  // 外部数据变化（生成完总结刷新）时，保持滚动位置跟随当前周
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const target = weekIndex * el.clientWidth;
    if (Math.abs(el.scrollLeft - target) > 4) el.scrollLeft = target;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weeks.length]);

  function goWeek(next: number) {
    const el = stripRef.current;
    const i = Math.max(0, Math.min(weeks.length - 1, next));
    setWeekIndex(i);
    if (el) el.scrollTo({ left: i * el.clientWidth, behavior: 'smooth' });
  }

  function onScroll() {
    const el = stripRef.current;
    if (!el || !el.clientWidth) return;
    const i = Math.round(el.scrollLeft / el.clientWidth);
    if (i !== weekIndex) setWeekIndex(Math.max(0, Math.min(weeks.length - 1, i)));
  }

  function onPointerDown(e: React.PointerEvent) {
    const el = stripRef.current;
    if (!el) return;
    drag.current = { x: e.clientX, left: el.scrollLeft, moved: false };
    el.setPointerCapture?.(e.pointerId);
  }

  function onPointerMove(e: React.PointerEvent) {
    const el = stripRef.current;
    if (!el || !drag.current) return;
    const dx = e.clientX - drag.current.x;
    if (Math.abs(dx) > 4) drag.current.moved = true;
    el.scrollLeft = drag.current.left - dx;
  }

  function onPointerUp(e: React.PointerEvent) {
    const el = stripRef.current;
    if (!el || !drag.current) return;
    el.releasePointerCapture?.(e.pointerId);
    drag.current = null;
    // 拖动结束后吸附到最近一周
    if (!el.clientWidth) return;
    const i = Math.round(el.scrollLeft / el.clientWidth);
    setWeekIndex(i);
    el.scrollTo({ left: i * el.clientWidth, behavior: 'smooth' });
  }

  const current = weeks[weekIndex];
  const dayAssets = selectedDay ? assets.filter((a) => a.day_id === selectedDay) : [];
  const dayArtifacts = (id: number | null) =>
    id ? artifacts.filter((a) => a.day_id === id).sort((a, b) => b.version - a.version) : [];
  const selected = days.find((d) => d.id === selectedDay) || null;
  const activityStart = dateOnly(data.activity.activity_date);
  const activityEnd = dateOnly(data.activity.end_date) || activityStart;
  const totalAssets = assets.length;

  // 单段日期编辑：选中天变化时同步输入框
  const selectedId = selected?.id ?? null;
  const selectedDate = selected ? dateOnly(selected.day_date) : '';
  const [dayDate, setDayDate] = useState('');
  const [dayBusy, setDayBusy] = useState(false);
  const [dayMsg, setDayMsg] = useState('');
  useEffect(() => {
    setDayDate(selectedDate);
    setDayMsg('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedDate]);
  const dayDirty = dayDate !== selectedDate;

  async function saveDayDate() {
    if (!selected) return;
    setDayBusy(true);
    setDayMsg('');
    try {
      await activityApi(`/activities/${data.activity.id}/days/${selected.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ day_date: dayDate || null }),
      });
      setDayMsg('日期已更新');
      reload();
    } catch (e) {
      setDayMsg((e as Error).message);
    } finally {
      setDayBusy(false);
    }
  }

  async function generate(dayId: number | null) {
    setBusy(true);
    setMsg('');
    try {
      await activityApi(`/activities/${data.activity.id}/summary`, {
        method: 'POST',
        body: JSON.stringify({ day_id: dayId }),
      });
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!weeks.length && !unscheduled.length) {
    return <div className="card text-sm text-slate-400">这场活动还没有日期分段。</div>;
  }

  return (
    <div className="space-y-4">
      <div className="card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex overflow-hidden rounded-lg border border-slate-200">
            <button
              className={`px-3 py-1.5 text-sm ${mode === 'week' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-50'}`}
              onClick={() => setMode('week')}
            >
              周历
            </button>
            <button
              className={`px-3 py-1.5 text-sm ${mode === 'list' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-50'}`}
              onClick={() => setMode('list')}
            >
              全部
            </button>
          </div>
          {mode === 'week' && current && (
            <span className="text-xs text-slate-500">
              第 {current.index + 1} 周 · {current.label}
              <span className="ml-1 text-slate-400">（共 {weeks.length} 周 / {days.length} 天）</span>
            </span>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {mode === 'week' && (
              <>
                <button className="btn-plain px-2 py-1 text-sm" onClick={() => goWeek(weekIndex - 1)} disabled={weekIndex <= 0} aria-label="上一周">
                  ‹
                </button>
                <button className="btn-plain px-2 py-1 text-sm" onClick={() => goWeek(Math.max(0, weekIndexOfDate(weeks, today)))}>
                  今天
                </button>
                <button
                  className="btn-plain px-2 py-1 text-sm"
                  onClick={() => goWeek(weekIndex + 1)}
                  disabled={weekIndex >= weeks.length - 1}
                  aria-label="下一周"
                >
                  ›
                </button>
              </>
            )}
            {canEdit && (
              <button className="btn-primary ml-2" onClick={() => goTab('assets', selectedDay ?? undefined)}>
                上传素材
              </button>
            )}
          </div>
        </div>

        {msg && <p className="mt-2 text-sm text-red-600">{msg}</p>}

        {mode === 'week' ? (
          <>
            <div className="mt-3 grid grid-cols-7 gap-1 px-0.5 text-center text-[11px] text-slate-400">
              {['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <div
              ref={stripRef}
              className="mt-1 flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain scroll-smooth"
              style={{ scrollbarWidth: 'thin' }}
              onScroll={onScroll}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              {weeks.map((w) => (
                <div key={w.start} className="w-full flex-none snap-center px-0.5">
                  <div className="grid grid-cols-7 gap-1">
                    {w.cells.map((cell) => (
                      <DayCell
                        key={cell.date || `${w.start}-${cell.weekday}`}
                        cell={cell}
                        selected={!!cell.items.length && cell.items[0].id === selectedDay}
                        assetCount={cell.items.length ? assets.filter((a) => cell.items.some((i) => i.id === a.day_id)).length : 0}
                        summary={cell.items.length ? (dayArtifacts(cell.items[0].id)[0] ?? null) : null}
                        isToday={cell.date === today}
                        inRange={cell.date ? cell.date >= activityStart && cell.date <= activityEnd : false}
                        onClick={() => {
                          if (cell.items.length) onSelectDay(cell.items[0].id);
                        }}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-2 flex items-center gap-2">
              <div className="flex flex-1 items-center gap-1.5">
                {weeks.map((w) => (
                  <button
                    key={w.start}
                    onClick={() => goWeek(w.index)}
                    aria-label={`第 ${w.index + 1} 周`}
                    className={`h-1.5 rounded-full transition-all ${w.index === weekIndex ? 'w-6 bg-ad-600' : 'w-4 bg-slate-200 hover:bg-slate-300'}`}
                  />
                ))}
              </div>
              <span className="shrink-0 text-[11px] text-slate-400">按住左右拖动，或点 ‹ › 翻周</span>
            </div>
          </>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-left text-xs text-slate-400">
                  <th className="py-2 pr-3 font-normal">日期</th>
                  <th className="py-2 pr-3 font-normal">分段</th>
                  <th className="py-2 pr-3 font-normal">素材</th>
                  <th className="py-2 pr-3 font-normal">总结</th>
                  <th className="py-2 font-normal">操作</th>
                </tr>
              </thead>
              <tbody>
                {days.map((d) => {
                  const n = assets.filter((a) => a.day_id === d.id).length;
                  const art = dayArtifacts(d.id)[0] || null;
                  return (
                    <tr
                      key={d.id}
                      className={`cursor-pointer border-b border-slate-50 ${selectedDay === d.id ? 'bg-ad-50/40' : 'hover:bg-slate-50'}`}
                      onClick={() => onSelectDay(d.id)}
                    >
                      <td className="py-2 pr-3 tabular-nums text-slate-600">{dateOnly(d.day_date) || '未排期'}</td>
                      <td className="py-2 pr-3 text-slate-700">{d.label}</td>
                      <td className="py-2 pr-3 tabular-nums text-slate-600">{n}</td>
                      <td className="py-2 pr-3">
                        {art ? <span className="text-xs text-emerald-600">v{art.version}</span> : <span className="text-xs text-slate-400">未生成</span>}
                      </td>
                      <td className="py-2">
                        <button className="text-xs text-blue-700 hover:underline" onClick={(e) => { e.stopPropagation(); onSelectDay(d.id); }}>
                          查看
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 选中那天的详情 */}
      {selected && (
        <div className="card">
          <div className="flex flex-wrap items-center gap-2">
            <div>
              <div className="text-sm font-medium text-slate-700">
                {selected.label}
                {dateOnly(selected.day_date) ? <span className="ml-2 text-xs font-normal text-slate-400">{dateOnly(selected.day_date)}</span> : null}
              </div>
              <div className="text-xs text-slate-400">
                {dayAssets.length} 份素材 · {dayArtifacts(selected.id).length} 篇总结
              </div>
            </div>
            {canEdit && (
              <div className="ml-auto flex flex-wrap gap-2">
                <button className="btn-plain" onClick={() => goTab('assets', selected.id)}>
                  上传到这天
                </button>
                <button className="btn-primary" disabled={busy || !dayAssets.length} onClick={() => generate(selected.id)}>
                  {busy ? '提交中…' : dayArtifacts(selected.id).length ? '重新生成这天总结' : '生成这天总结'}
                </button>
              </div>
            )}
          </div>

          {dayAssets.length === 0 ? (
            <p className="mt-4 text-sm text-slate-400">这一天还没有素材。</p>
          ) : (
            <div className="mt-3 grid grid-cols-4 gap-2 sm:grid-cols-6 lg:grid-cols-8">
              {dayAssets.map((a) => (
                <button key={a.id} className="overflow-hidden rounded-lg border border-slate-200" onClick={() => onPreview(a)} title={a.original_name}>
                  <div className="flex aspect-[4/3] items-center justify-center bg-slate-50 text-xs text-slate-400">
                    {a.kind === 'image' ? (
                      <img src={activityMediaUrl(a.id, 'thumb')} alt="" className="h-full w-full object-cover" loading="lazy" />
                    ) : (
                      <span>{a.original_name.slice(-6)}</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          )}

          {canEdit && (
            <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-slate-100 pt-3">
              <div className="w-44">
                <label className="label">这天的日期</label>
                <input
                  type="date"
                  className="input"
                  value={dayDate}
                  onChange={(e) => setDayDate(e.target.value)}
                />
              </div>
              <button className="btn-plain" disabled={dayBusy || !dayDirty} onClick={saveDayDate}>
                {dayBusy ? '保存中…' : '保存日期'}
              </button>
              <span className="pb-1.5 text-[11px] text-slate-400">改后这天的素材、总结会跟着过去；留空则转为未排期</span>
              {dayMsg && <span className={`pb-1.5 text-xs ${dayMsg === '日期已更新' ? 'text-emerald-600' : 'text-red-600'}`}>{dayMsg}</span>}
            </div>
          )}

          {dayArtifacts(selected.id).length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-100 pt-3">
              {dayArtifacts(selected.id).map((a) => (
                <button key={a.id} className="rounded-lg border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50" onClick={() => onOpenArtifact(a.id)}>
                  {a.title} · v{a.version} {a.status === 'published' ? '（已发布）' : '（草稿）'}
                </button>
              ))}
            </div>
          )}

          <div className="mt-3 flex flex-wrap gap-3 text-[11px] text-slate-400">
            <span>整场共有 {totalAssets} 份素材</span>
            {canEdit && totalAssets > 0 && (
              <button className="text-blue-700 hover:underline" onClick={() => goTab('artifacts')}>
                生成整场总览 →
              </button>
            )}
          </div>
        </div>
      )}

      {unscheduled.length > 0 && (
        <div className="card">
          <div className="text-sm font-medium text-slate-700">未排期的分段</div>
          <div className="mt-2 flex flex-wrap gap-2">
            {unscheduled.map((d) => (
              <button key={d.id} className="rounded-lg border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50" onClick={() => onSelectDay(d.id)}>
                {d.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
