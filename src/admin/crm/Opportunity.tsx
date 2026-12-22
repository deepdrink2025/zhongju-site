import type { CrmLead, OpportunityPriority } from '../crmTypes';

function describe(priority: OpportunityPriority) {
  return priority.factors.map(f => f.label + ' ' + (f.points > 0 ? '+' : '') + f.points).join(' · ');
}

export function PriorityBadge({ priority, candidate }: { priority?: OpportunityPriority; candidate?: boolean }) {
  if (!priority) return null;
  const label = priority.estimated ? '按库内资料估算' : candidate ? '候选初评' : '按原文评分';
  const color = priority.score >= 60 ? 'bg-emerald-50 text-emerald-800' : 'bg-blue-50 text-blue-800';
  return <span className={'ml-1 inline-flex items-center rounded px-2 py-0.5 align-middle text-xs font-medium tabular-nums ' + color}
    title={[label, describe(priority)].filter(Boolean).join(' · ')}>{priority.score}分</span>;
}

export function PriorityDetails({ lead }: { lead: CrmLead }) {
  const priority = lead.priority;
  if (!priority) return null;
  return <details className="mt-2 text-xs leading-5 text-slate-600">
    <summary className="cursor-pointer font-medium text-slate-700">评分依据 · {priority.score} / 100</summary>
    <p className="mt-1">{describe(priority)}</p>
    <p className="text-slate-500">{priority.estimated ? '按库内现有资料估算。' : '按核对时的原文评分。'}总分限 0–100 分。联系方式是否公开不计分。置信度单独计算。</p>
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

export function SourceCount({ lead }: { lead: CrmLead }) {
  const count = lead.source_count ?? lead.sources?.length ?? (lead.source_url ? 1 : 0);
  return count > 0 ? <span className="ml-1 whitespace-nowrap text-xs font-normal text-slate-500">({count}来源)</span> : null;
}

export function SourceLinks({ lead }: { lead: CrmLead }) {
  if (lead.contact_masked) return lead.source_count
    ? <p className="text-xs text-slate-500">认领后可查看全部来源页面。</p> : null;
  const pages = lead.sources ?? (lead.source_url ? [{ url: lead.source_url, site: '', note: '' }] : []);
  const safe = pages.flatMap(page => {
    try {
      const u = new URL(page.url);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return [];
      return [{ ...page, host: u.hostname }];
    } catch { return []; }
  });
  if (!safe.length) return null;
  return <section className="mt-2 text-sm">
    <h3 className="mb-1 font-medium text-slate-700">来源页面 <span className="text-xs text-slate-500">共 {safe.length} 个</span></h3>
    <ol className="divide-y divide-slate-100 rounded-lg border border-slate-200 px-3">
      {safe.map((page, i) => <li key={page.url} className="py-2">
        <a href={page.url} target="_blank" rel="noopener noreferrer" title={page.url}
          className="flex flex-wrap items-baseline gap-x-2 gap-y-1 break-all text-ad-600 hover:underline">
          <span>{i + 1}. {page.site || page.host} ↗</span>
          {page.site && page.site !== page.host && <span className="text-xs text-slate-500">{page.host}</span>}
          {page.note && <span className="text-xs text-slate-700">{page.note}</span>}
        </a>
      </li>)}
    </ol>
  </section>;
}

export function ReviewReasons({ lead }: { lead: CrmLead }) {
  const review = lead.review;
  if (!review?.reasons?.length) return null;
  return <section className={'mt-3 rounded-lg border px-3 py-2 text-sm ' +
    (review.blocked ? 'border-red-200 bg-red-50 text-red-900' : 'border-amber-200 bg-amber-50 text-amber-950')}>
    <h3 className="font-medium">{review.blocked ? '命中排除规则，禁止发布' : '待审原因'}</h3>
    <ul className="mt-1 list-disc space-y-1 pl-4">
      {review.reasons.map(reason => <li key={reason}>{reason}</li>)}
    </ul>
    {review.evidence && <p className="mt-1 break-words text-xs leading-5">核对依据　{review.evidence}</p>}
  </section>;
}
