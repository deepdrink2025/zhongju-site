import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import { CRM_STATUS, fmtTime, type CrmLead } from '../crmTypes';

const STATUS_FILTERS = [
  ['', '全部状态'],
  ['active', '在跟'],
  ['pool', '待认领'],
  ['review', '待审'],
  ['claimed', '已认领待首联'],
  ['following', '跟进中'],
  ['intention', '有意向'],
  ['appointed', '已约访'],
  ['paused', '暂缓'],
  ['unreachable', '未接通'],
  ['closed', '已结束'],
  ['no_need', '无需求'],
  ['invalid', '无效'],
] as const;

export default function CrmLeads() {
  const [leads, setLeads] = useState<CrmLead[]>([]);
  const [owners, setOwners] = useState<{ id: number; name: string }[]>([]);
  const [q, setQ] = useState('');
  const [owner, setOwner] = useState('');
  const [status, setStatus] = useState('');
  const [overdue, setOverdue] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (q.trim()) params.set('q', q.trim());
    if (owner) params.set('owner', owner);
    if (status) params.set('status', status);
    if (overdue) params.set('overdue', '1');
    const query = params.toString();
    try {
      const d = await crmApi<{ leads: CrmLead[] }>(`/leads${query ? `?${query}` : ''}`);
      setLeads(d.leads);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [q, owner, status, overdue]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    crmApi<{ users: { id: number; name: string }[] }>('/assignees')
      .then((d) => setOwners(d.users))
      .catch(() => setOwners([]));
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">客户追踪</h1>
        <CrmNav />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input max-w-xs"
          placeholder="搜索单位、联系人、电话"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select className="select max-w-[10rem]" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">全部认领人</option>
          <option value="none">未认领</option>
          {owners.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
        <select className="select max-w-[10rem]" value={status} onChange={(e) => setStatus(e.target.value)}>
          {STATUS_FILTERS.map(([value, label]) => (
            <option key={value || 'all'} value={value}>
              {label}
            </option>
          ))}
        </select>
        <label className="inline-flex items-center gap-2 text-sm text-slate-600">
          <input type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} />
          只看逾期
        </label>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="overflow-x-auto rounded-xl bg-white shadow-sm">
        <table className="w-full min-w-[1180px] text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="px-4 py-3">单位</th>
              <th className="px-4 py-3">认领人</th>
              <th className="px-4 py-3">状态</th>
              <th className="px-4 py-3">最近结果</th>
              <th className="px-4 py-3">追踪备注</th>
              <th className="px-4 py-3">最近跟进</th>
              <th className="px-4 py-3">下次跟进</th>
              <th className="px-4 py-3">电话</th>
              <th className="px-4 py-3">来源</th>
            </tr>
          </thead>
          <tbody>
            {!leads.length && (
              <tr>
                <td className="px-4 py-8 text-center text-slate-400" colSpan={9}>
                  没有符合条件的客户
                </td>
              </tr>
            )}
            {leads.map((lead) => (
              <tr key={lead.id} className="border-b border-slate-100">
                <td className="px-4 py-3">
                  <Link to={`/admin/crm/leads/${lead.id}`} className="font-medium hover:underline">
                    {lead.company}
                  </Link>
                  <p className="max-w-xs text-xs text-slate-500">{lead.summary}</p>
                </td>
                <td className="px-4 py-3">{lead.owner_name || '—'}</td>
                <td className="px-4 py-3">
                  {CRM_STATUS[lead.status] || lead.status}
                  {lead.overdue && <span className="ml-2 text-xs text-red-600">逾期</span>}
                </td>
                <td className="px-4 py-3">{lead.last_result || '—'}</td>
                <td className="max-w-xs px-4 py-3 text-slate-600">
                  <p className="whitespace-pre-wrap break-words">{lead.last_note || '—'}</p>
                  {lead.last_reason ? <p className="mt-1 text-xs text-slate-400">原因：{lead.last_reason}</p> : null}
                  {(lead.note_count || 0) > 1 ? (
                    <p className="mt-1 text-xs text-slate-400">共 {lead.note_count} 条，点单位可看全部</p>
                  ) : null}
                </td>
                <td className="px-4 py-3 text-xs text-slate-500">{fmtTime(lead.last_follow_at)}</td>
                <td className="px-4 py-3 text-xs text-slate-500">
                  {lead.status === 'claimed' ? fmtTime(lead.first_contact_due_at) : fmtTime(lead.next_follow_at)}
                </td>
                <td className="px-4 py-3 font-mono text-xs">{lead.phone || '—'}</td>
                <td className="px-4 py-3 text-slate-500">{lead.source_name || lead.source_type}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
