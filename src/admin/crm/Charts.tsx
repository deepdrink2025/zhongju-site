import { useEffect, useRef, useState, type PointerEvent } from 'react';

interface TrendPoint {
  day: string;
  inflow: number;
  claims: number;
  followups: number;
}

interface BarItem {
  key: string;
  label: string;
  value: number;
}

interface PersonBar {
  user_id?: number;
  name: string;
  claims: number;
  followups: number;
  timeouts: number;
  signed: number;
}

const SERIES = [
  { key: 'inflow' as const, label: '新入库', color: '#2a9d8f' },
  { key: 'claims' as const, label: '认领', color: '#e07a3d' },
  { key: 'followups' as const, label: '跟进', color: '#4c7dff' },
];

function smoothPath(xs: number[], ys: number[]) {
  const n = xs.length;
  if (!n) return '';
  if (n === 1) return `M ${xs[0].toFixed(1)} ${ys[0].toFixed(1)}`;
  const dx = xs.slice(1).map((value, i) => value - xs[i]);
  const slope = ys.slice(1).map((value, i) => (value - ys[i]) / (dx[i] || 1));
  const tangent = Array.from({ length: n }, (_, i) => {
    if (i === 0) return slope[0];
    if (i === n - 1) return slope[n - 2];
    return slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
  });
  for (let i = 0; i < n - 1; i += 1) {
    if (slope[i] === 0) {
      tangent[i] = 0;
      tangent[i + 1] = 0;
      continue;
    }
    const a = tangent[i] / slope[i];
    const b = tangent[i + 1] / slope[i];
    const size = a * a + b * b;
    if (size > 9) {
      const scale = 3 / Math.sqrt(size);
      tangent[i] = scale * a * slope[i];
      tangent[i + 1] = scale * b * slope[i];
    }
  }
  let path = `M ${xs[0].toFixed(1)} ${ys[0].toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const c1x = xs[i] + dx[i] / 3;
    const c1y = ys[i] + (tangent[i] * dx[i]) / 3;
    const c2x = xs[i + 1] - dx[i] / 3;
    const c2y = ys[i + 1] - (tangent[i + 1] * dx[i]) / 3;
    path += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${xs[i + 1].toFixed(1)} ${ys[i + 1].toFixed(1)}`;
  }
  return path;
}

function trendLabels(count: number, width: number) {
  if (count <= 0) return [];
  if (count === 1) return [0];
  // 标签只放在实际数据点上，窄屏按可用宽度减少刻度，保留首尾日期。
  const step = Math.max(1, Math.ceil(42 * (count - 1) / Math.max(width, 42)));
  const slots = Math.min(count <= 8 ? count : 7, Math.floor((count - 1) / step) + 1);
  return Array.from({ length: slots }, (_, i) => Math.round(i * (count - 1) / (slots - 1)));
}

export function TrendChart({ points }: { points: TrendPoint[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const chart = useRef<SVGSVGElement>(null);
  const [{ width, height }, setSize] = useState({ width: 640, height: 340 });
  const hasPoints = points.length > 0;
  useEffect(() => {
    if (!chart.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ width, height });
    });
    observer.observe(chart.current);
    return () => observer.disconnect();
  }, [hasPoints]);
  const pad = { top: 18, right: 20, bottom: 34, left: 38 };
  const max = Math.max(1, ...points.flatMap((point) => [point.inflow, point.claims, point.followups]));
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const x = (index: number) => pad.left + (points.length <= 1 ? innerW / 2 : (index * innerW) / (points.length - 1));
  const y = (value: number) => pad.top + innerH - (value / max) * innerH;
  const xs = points.map((_, index) => x(index));
  const active = hover != null ? points[hover] : null;

  function move(event: PointerEvent<SVGSVGElement>) {
    if (!points.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / rect.width) * width;
    if (points.length === 1) {
      setHover(0);
      return;
    }
    const index = Math.round(((px - pad.left) / innerW) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, index)));
  }

  if (!points.length) return <p className="text-sm text-slate-400">还没有走势</p>;

  return (
    <div className="flex h-full min-h-[20rem] flex-col">
      <div className="relative min-h-0 flex-1">
        <svg
          ref={chart}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full"
          role="img"
          aria-label="区间内每日新入库、认领和跟进"
          onPointerDown={move}
          onPointerMove={move}
          onPointerLeave={event => { if (event.pointerType !== 'touch') setHover(null); }}
          onPointerCancel={() => setHover(null)}
        >
          {[0, 0.5, 1].map((ratio) => {
            const yy = pad.top + innerH * (1 - ratio);
            return (
              <g key={ratio}>
                <line x1={pad.left} x2={width - pad.right} y1={yy} y2={yy} stroke="#e8eef3" strokeDasharray={ratio === 0 ? undefined : '3 5'} />
                <text x={2} y={yy + 4} className="fill-slate-400" fontSize="11">
                  {Math.round(max * ratio)}
                </text>
              </g>
            );
          })}
          {SERIES.map((series) => (
            <path
              key={series.key}
              d={smoothPath(xs, points.map((point) => y(point[series.key])))}
              fill="none"
              stroke={series.color}
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}
          {points.length <= 8 &&
            SERIES.map((series) =>
              points.map((point, index) => (
                <circle key={`${series.key}-${point.day}`} cx={x(index)} cy={y(point[series.key])} r="3" fill="white" stroke={series.color} strokeWidth="2" />
              ))
            )}
          {hover != null && <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={y(0)} stroke="#94a3b8" strokeDasharray="2 3" />}
          {trendLabels(points.length, innerW).map((index) => {
            const point = points[index];
            return (
              <text key={point.day} x={x(index)} y={height - 10} textAnchor="middle" className="fill-slate-500" fontSize="11">
                {point.day.slice(5)}
              </text>
            );
          })}
        </svg>
        {active && hover != null && (
          <div
            className="pointer-events-none absolute top-2 z-10 rounded-lg bg-white/95 px-2.5 py-1.5 text-xs shadow-md ring-1 ring-slate-200"
            style={{ left: `${(x(hover) / width) * 100}%`, transform: x(hover) > width / 2 ? 'translateX(-105%)' : 'translateX(8px)' }}
          >
            <p className="mb-1 font-medium text-slate-700">{active.day.slice(5)}</p>
            {SERIES.map((series) => (
              <p key={series.key} className="flex items-center justify-between gap-3">
                <span style={{ color: series.color }}>{series.label}</span>
                <span className="font-medium text-slate-800">{active[series.key]}</span>
              </p>
            ))}
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-4 px-1 text-xs text-slate-600">
        {SERIES.map((series) => (
          <span key={series.key} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full" style={{ background: series.color }} />
            {series.label}
          </span>
        ))}
      </div>
    </div>
  );
}

const STATUS_COLORS: Record<string, string> = {
  pool: '#5ea8a0',
  claimed: '#6b8fd6',
  following: '#6aab78',
  intention: '#d4a24a',
  appointed: '#8b84c7',
  signed: '#0e7c66',
  overdue: '#dc2626',
  closed: '#8b97a3',
};

export function StatusBars({ items }: { items: BarItem[] }) {
  const max = Math.max(1, ...items.map((item) => item.value));
  return (
    <ul className="space-y-3">
      {items.map((item) => (
        <li key={item.key}>
          <div className="mb-1 flex items-center justify-between text-sm">
            <span className="text-slate-600">{item.label}</span>
            <span className="font-medium text-slate-900">{item.value}</span>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-slate-100">
            <div
              className="h-full rounded-full"
              style={{ width: `${(item.value / max) * 100}%`, background: STATUS_COLORS[item.key] || '#7d92a3' }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

const PEOPLE_METRICS = [
  { key: 'claims' as const, label: '认领', bar: 'bg-emerald-600' },
  { key: 'followups' as const, label: '跟进', bar: 'bg-blue-600' },
  { key: 'timeouts' as const, label: '超时退回', bar: 'bg-red-600' },
  { key: 'signed' as const, label: '签约线索', bar: 'bg-teal-700' },
];

type PeopleMetric = (typeof PEOPLE_METRICS)[number]['key'];
type SortDir = 'desc' | 'asc';

export function PeopleBars({ people }: { people: PersonBar[] }) {
  const [dirs, setDirs] = useState<Record<PeopleMetric, SortDir>>({
    claims: 'desc',
    followups: 'desc',
    timeouts: 'desc',
    signed: 'desc',
  });
  if (!people.length) return <p className="text-sm text-slate-400">还没有可对比的人员</p>;
  return (
    <div className="grid gap-5 lg:grid-cols-2 xl:grid-cols-4">
      {PEOPLE_METRICS.map((metric) => {
        const dir = dirs[metric.key];
        const ranked = [...people].sort((a, b) => {
          const diff = dir === 'desc' ? b[metric.key] - a[metric.key] : a[metric.key] - b[metric.key];
          return diff || a.name.localeCompare(b.name, 'zh');
        });
        const max = Math.max(1, ...ranked.map((person) => person[metric.key]));
        return (
          <div key={metric.key}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-800">
                <span className={`inline-block h-2.5 w-2.5 rounded-full ${metric.bar}`} />
                {metric.label}
              </span>
              <div className="flex overflow-hidden rounded-md border border-slate-200 text-xs">
                <button
                  type="button"
                  className={`px-2 py-1 ${dir === 'desc' ? 'bg-blue-600 text-white' : 'bg-white text-slate-500'}`}
                  onClick={() => setDirs((prev) => ({ ...prev, [metric.key]: 'desc' }))}
                >
                  高到低
                </button>
                <button
                  type="button"
                  className={`px-2 py-1 ${dir === 'asc' ? 'bg-blue-600 text-white' : 'bg-white text-slate-500'}`}
                  onClick={() => setDirs((prev) => ({ ...prev, [metric.key]: 'asc' }))}
                >
                  低到高
                </button>
              </div>
            </div>
            <ul className="space-y-2.5">
              {ranked.map((person, index) => (
                <li key={person.user_id ?? person.name} className="grid grid-cols-[1.25rem_4.5rem_1fr_minmax(2.5rem,auto)] items-center gap-2">
                  <span className="text-xs text-slate-400">{index + 1}</span>
                  <span className="truncate text-sm font-medium text-slate-800" title={person.name}>
                    {person.name}
                  </span>
                  <div className="h-2.5 overflow-hidden rounded-full bg-slate-100">
                    <div
                      className={`h-full rounded-full ${metric.bar}`}
                      style={{ width: `${(person[metric.key] / max) * 100}%` }}
                    />
                  </div>
                  <span className="text-right text-sm font-semibold text-slate-800">{person[metric.key]}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

export function StatIcon({ name }: { name: string }) {
  const common = 'h-5 w-5';
  if (name === 'inflow') {
    return (
      <svg className={common} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <path d="M4 19V5" />
        <path d="M4 19h16" />
        <path d="M8 15l3-4 3 2 4-6" />
      </svg>
    );
  }
  if (name === 'pool') {
    return (
      <svg className={common} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <circle cx="9" cy="8" r="3" />
        <circle cx="16" cy="9" r="2.5" />
        <path d="M4 19c.6-3 2.6-4.5 5-4.5S13.4 16 14 19" />
        <path d="M14 19c.4-2 1.6-3.2 3.2-3.2 1.5 0 2.6 1 3 3.2" />
      </svg>
    );
  }
  if (name === 'review') {
    return (
      <svg className={common} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <path d="M7 4h10v16H7z" />
        <path d="M10 8h4M10 12h4M10 16h2" />
      </svg>
    );
  }
  if (name === 'claims') {
    return (
      <svg className={common} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        <rect x="5" y="11" width="14" height="9" rx="2" />
      </svg>
    );
  }
  if (name === 'pending') {
    return (
      <svg className={common} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <circle cx="12" cy="12" r="8" />
        <path d="M12 8v5l3 2" />
      </svg>
    );
  }
  if (name === 'signed') {
    return (
      <svg className={common} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <path d="M7 4h10v16H7z" />
        <path d="M9 12l2 2 4-4" />
      </svg>
    );
  }
  return (
    <svg className={common} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M12 4 3 20h18L12 4z" />
      <path d="M12 10v4M12 17h.01" />
    </svg>
  );
}
