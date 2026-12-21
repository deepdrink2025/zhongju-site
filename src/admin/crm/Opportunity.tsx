import type { CrmLead } from '../crmTypes';

const labels = { A: 'A组 · 明确合作需求', B: 'B组 · 企业用工缺口' };

export function OpportunityTag({ lead }: { lead: CrmLead }) {
  const group = lead.opportunity_group;
  if (!group) return null;
  return (
    <span className="ml-2 inline-flex flex-wrap gap-1 align-middle text-xs font-medium">
      <span className={group === 'A' ? 'rounded bg-teal-50 px-2 py-0.5 text-teal-800' : 'rounded bg-blue-50 px-2 py-0.5 text-blue-800'}>
        {labels[group]}
      </span>
      {lead.intermediary && <span className="rounded bg-amber-50 px-2 py-0.5 text-amber-800">中介观察</span>}
    </span>
  );
}

export function OpportunityFilter({ value, onChange }: { value: string; onChange: (group: string) => void }) {
  return (
    <select aria-label="商机分组" className="select max-w-[12rem]" value={value} onChange={e => onChange(e.target.value)}>
      <option value="">全部分组</option>
      <option value="A">{labels.A}</option>
      <option value="B">{labels.B}</option>
      <option value="observation">中介观察</option>
    </select>
  );
}
