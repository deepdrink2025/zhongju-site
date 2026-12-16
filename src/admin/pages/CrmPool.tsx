import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import Modal from '../components/Modal';
import { CRM_STATUS, fmtTime, type CrmLead, type CrmQuota } from '../crmTypes';
import { rolesOf } from '../types';
import { useAuth } from '../auth';

interface SalesDash {
  role: 'sales';
  pending: CrmLead[];
  due_today: CrmLead[];
  overdue: CrmLead[];
}

function TodoRows({ rows, empty }: { rows: CrmLead[]; empty: string }) {
  if (!rows.length) return <p className="px-4 py-6 text-sm text-slate-400">{empty}</p>;
  return (
    <ul className="divide-y divide-slate-100">
      {rows.map((lead) => (
        <li key={lead.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div>
            <Link to={`/admin/crm/leads/${lead.id}`} className="font-medium text-slate-900 hover:underline">
              {lead.company}
            </Link>
            <p className="text-sm text-slate-500">{lead.summary}</p>
          </div>
          <div className="text-right text-xs text-slate-500">
            <p>{CRM_STATUS[lead.status] || lead.status}</p>
            <p>{lead.status === 'claimed' ? `首联截止 ${fmtTime(lead.first_contact_due_at)}` : `下次跟进 ${fmtTime(lead.next_follow_at)}`}</p>
            <Link to={`/admin/crm/leads/${lead.id}`} className="mt-1 inline-block text-sm font-medium text-slate-700 hover:underline">
              详情
            </Link>
          </div>
        </li>
      ))}
    </ul>
  );
}

export default function CrmPool() {
  const { user } = useAuth();
  const admin = rolesOf(user).includes('admin');
  const navigate = useNavigate();
  const [leads, setLeads] = useState<CrmLead[]>([]);
  const [q, setQ] = useState('');
  const [source, setSource] = useState('all');
  const [categories, setCategories] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [todo, setTodo] = useState<SalesDash | null>(null);
  const [todoError, setTodoError] = useState('');
  const [quota, setQuota] = useState<CrmQuota | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ company: '', summary: '', region: '', demand_type: '', contact_name: '', phone: '', source_name: '', source_url: '' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set('q', q.trim());
      if (source !== 'all') params.set('source', source);
      const query = params.toString();
      const d = await crmApi<{ leads: CrmLead[]; quota?: CrmQuota; categories?: string[] }>(`/pool${query ? `?${query}` : ''}`);
      setLeads(d.leads);
      setCategories(d.categories || []);
      setQuota(d.quota || null);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [q, source]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (admin) return;
    crmApi<SalesDash>('/dashboard')
      .then((data) => {
        setTodo(data);
        setTodoError('');
      })
      .catch((e) => setTodoError((e as Error).message));
  }, [admin]);

  async function claim(lead: CrmLead) {
    if (!admin && !window.confirm(`确认认领「${lead.company}」？认领后需要按时完成首次联系。`)) return;
    try {
      await crmApi(`/leads/${lead.id}/claim`, { method: 'POST', body: '{}' });
      navigate(`/admin/crm/leads/${lead.id}#follow`);
    } catch (e) {
      alert((e as Error).message);
    }
  }

  async function create() {
    setBusy(true);
    try {
      await crmApi('/leads', { method: 'POST', body: JSON.stringify(form) });
      setCreating(false);
      setForm({ company: '', summary: '', region: '', demand_type: '', contact_name: '', phone: '', source_name: '', source_url: '' });
      await load();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">共域中心</h1>
        <CrmNav />
      </div>
      {!admin && todoError && <p className="text-sm text-red-600">{todoError}</p>}
      {!admin && !todo && !todoError && <p className="text-sm text-slate-400">正在加载待办…</p>}
      {!admin && todo && (
        <div className="grid gap-4 lg:grid-cols-3">
          <section className="rounded-xl bg-white shadow-sm">
            <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">待首联</h2>
            <TodoRows rows={todo.pending} empty="没有待首联的线索" />
          </section>
          <section className="rounded-xl bg-white shadow-sm">
            <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">今日应跟进</h2>
            <TodoRows rows={todo.due_today} empty="今天没有到期跟进" />
          </section>
          <section className="rounded-xl bg-white shadow-sm">
            <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">已逾期</h2>
            <TodoRows rows={todo.overdue} empty="没有逾期跟进" />
          </section>
        </div>
      )}
      {!admin && (
        <p className="text-sm text-slate-500">先完成待首联和逾期跟进，才能继续认领。线下线索请到「我的线索」补录。</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select className="select w-44" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="all">全部任务</option>
          {categories.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
          <option value="manual">手工录入</option>
        </select>
        <input className="input max-w-xs" placeholder="搜索单位、需求、地区" value={q} onChange={(e) => setQ(e.target.value)} />
        {admin && (
          <button className="btn-soft" onClick={() => setCreating(true)}>
            手工入库
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {quota && (
        <p className="rounded-xl bg-white px-4 py-3 text-sm text-slate-700 shadow-sm">
          本账号每天可认领 {quota.daily_limit} 家企业，今日已认领 {quota.claimed_today} 家，还可认领 {quota.remaining} 家。
        </p>
      )}
      <div className="overflow-x-auto rounded-xl bg-white shadow-sm">
        <table className="w-full min-w-[760px] text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="px-4 py-3">单位</th>
              <th className="px-4 py-3">需求</th>
              <th className="px-4 py-3">地区 / 类型</th>
              <th className="px-4 py-3">联系方式</th>
              <th className="px-4 py-3">来源</th>
              <th className="px-4 py-3">入库</th>
              <th className="px-4 py-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            {!leads.length && (
              <tr>
                <td className="px-4 py-8 text-center text-slate-400" colSpan={7}>
                  {source === 'all' ? '共域里暂时没有待认领线索' : '这个类别里暂时没有待认领线索'}
                </td>
              </tr>
            )}
            {leads.map((lead) => (
              <tr key={lead.id} className="border-b border-slate-100">
                <td className="px-4 py-3 font-medium">
                  <Link to={`/admin/crm/leads/${lead.id}`} className="hover:underline">
                    {lead.company}
                  </Link>
                  {lead.seen_count > 1 && <span className="ml-1 text-xs text-slate-400">再次出现 {lead.seen_count}</span>}
                </td>
                <td className="max-w-xs px-4 py-3 text-slate-600">{lead.summary}</td>
                <td className="px-4 py-3 text-slate-500">
                  {lead.region || '—'}
                  <span className="block text-xs">{lead.demand_type || '—'}</span>
                </td>
                <td className="px-4 py-3 font-mono text-xs text-slate-500">{lead.phone || '未公开'}</td>
                <td className="px-4 py-3 text-xs text-slate-500">{lead.source_name || lead.source_type}</td>
                <td className="px-4 py-3 text-xs text-slate-400">{fmtTime(lead.created_at)}</td>
                <td className="px-4 py-3 text-right">
                  <button className="btn-primary" onClick={() => claim(lead)}>
                    认领
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {creating && (
        <Modal title="手工推入共域" onClose={() => setCreating(false)}>
          <div className="space-y-3">
            {(
              [
                ['company', '单位 *'],
                ['summary', '需求摘要 *'],
                ['region', '地区'],
                ['demand_type', '需求类型'],
                ['contact_name', '联系人'],
                ['phone', '电话'],
                ['source_name', '来源名称'],
                ['source_url', '来源网址'],
              ] as const
            ).map(([key, label]) => (
              <div key={key}>
                <label className="label">{label}</label>
                <input className="input" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
              </div>
            ))}
            <button className="btn-primary" disabled={busy || !form.company || !form.summary} onClick={create}>
              推入共域
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
