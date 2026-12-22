import type { CrmLead, OpportunityPriority } from '../crmTypes';

function describe(priority: OpportunityPriority) {
  return priority.factors.map(f => f.label + ' ' + (f.points > 0 ? '+' : '') + f.points).join(' · ');
}

export function PriorityBadge({ priority, candidate }: { priority?: OpportunityPriority; candidate?: boolean }) {
  if (!priority) return null;
  const label = priority.estimated ? '参考' : candidate ? '初评' : '商机';
  const color = priority.score >= 60 ? 'bg-emerald-50 text-emerald-800' : 'bg-blue-50 text-blue-800';
  return <span className={'ml-1 inline-flex items-center rounded px-2 py-0.5 align-middle text-xs font-medium tabular-nums ' + color}
    title={describe(priority)}>{label} {priority.score} 分</span>;
}

export function PriorityDetails({ lead }: { lead: CrmLead }) {
  const priority = lead.priority;
  if (!priority) return null;
  return <details className="mt-2 text-xs leading-5 text-slate-600">
    <summary className="cursor-pointer font-medium text-slate-700">评分依据 · {priority.score} / 100</summary>
    <p className="mt-1">{describe(priority)}</p>
    <p className="text-slate-500">{priority.estimated ? '按库内现有资料估算。' : '按核对时的原文评分。'}总分限 0–100 分，仅供安排跟进顺序。置信度单独计算。</p>
  </details>;
}

export function OpportunityTag({ lead }: { lead: CrmLead }) {
  return <>
    <PriorityBadge priority={lead.priority} />
    {lead.intermediary && <span className="ml-2 rounded bg-amber-50 px-2 py-0.5 align-middle text-xs font-medium text-amber-800">中介观察</span>}
  </>;
}

export function OpportunityFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <select aria-label="是否为中介转发" className="select max-w-[12rem]" value={value} onChange={e => onChange(e.target.value)}>
      <option value="">全部线索</option>
      <option value="1">中介观察</option>
    </select>
  );
}
