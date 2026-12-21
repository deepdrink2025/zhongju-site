import type { CrmLead } from '../crmTypes';

export function OpportunityTag({ lead }: { lead: CrmLead }) {
  if (!lead.intermediary) return null;
  return <span className="ml-2 rounded bg-amber-50 px-2 py-0.5 align-middle text-xs font-medium text-amber-800">中介观察</span>;
}

export function OpportunityFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <select aria-label="是否为中介转发" className="select max-w-[12rem]" value={value} onChange={e => onChange(e.target.value)}>
      <option value="">全部线索</option>
      <option value="1">中介观察</option>
    </select>
  );
}
