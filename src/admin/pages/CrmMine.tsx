import { OpportunityTag, SourceCount } from '../crm/Opportunity';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import FollowForm from '../crm/FollowForm';
import Modal from '../components/Modal';
import { CRM_STATUS, MANUAL_SOURCES, fmtTime, type CrmLead } from '../crmTypes';

const emptyForm = {
  company: '', summary: '', region: '', phone: '', contact_name: '', source_name: '转介绍', source_note: '',
};

export default function CrmMine() {
  const [leads, setLeads] = useState<CrmLead[]>([]);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const d = await crmApi<{ leads: CrmLead[] }>('/mine');
      setLeads(d.leads);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">我的线索</h1>
        <CrmNav />
      </div>
      <button className="btn bg-blue-600 text-white hover:bg-blue-700" onClick={() => { setNotice(''); setOpen(true); }}>
        补录线下线索
      </button>
      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="overflow-x-auto rounded-xl bg-white shadow-sm">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="px-4 py-3">单位</th>
              <th className="px-4 py-3">状态</th>
              <th className="px-4 py-3">电话</th>
              <th className="px-4 py-3">时限</th>
              <th className="px-4 py-3">来源</th>
              <th className="px-4 py-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            {!leads.length && (
              <tr>
                <td className="px-4 py-8 text-center text-slate-400" colSpan={6}>
                  还没有在办线索
                </td>
              </tr>
            )}
            {leads.map((lead) => (
              <tr key={lead.id} className="border-b border-slate-100">
                <td className="px-4 py-3">
                  <Link to={`/admin/crm/leads/${lead.id}`} className="font-medium hover:underline">
                    {lead.company}
                  </Link>
                  <OpportunityTag lead={lead} />
                  <p className="text-xs text-slate-500">{lead.summary}</p>
                </td>
                <td className="px-4 py-3">
                  {CRM_STATUS[lead.status] || lead.status}
                  {lead.overdue && <span className="ml-2 text-xs text-red-600">逾期</span>}
                </td>
                <td className="px-4 py-3 font-mono text-xs">{lead.phone || '—'}</td>
                <td className="px-4 py-3 text-xs text-slate-500">
                  {lead.status === 'claimed' ? fmtTime(lead.first_contact_due_at) : fmtTime(lead.next_follow_at)}
                </td>
                <td className="px-4 py-3 text-xs text-slate-500">{lead.source_name || lead.source_type}<SourceCount lead={lead} /></td>
                <td className="px-4 py-3 text-right">
                  <Link to={`/admin/crm/leads/${lead.id}`} className="btn-soft">
                    详情
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open && (
        <Modal title="补录线下线索" onClose={() => setOpen(false)} wide>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label">单位 *</label>
              <input className="input" value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} />
            </div>
            <div>
              <label className="label">电话</label>
              <input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className="label">需求摘要 *</label>
              <textarea className="input min-h-20" value={form.summary} onChange={(e) => setForm({ ...form, summary: e.target.value })} />
            </div>
            <div>
              <label className="label">联系人</label>
              <input className="input" value={form.contact_name} onChange={(e) => setForm({ ...form, contact_name: e.target.value })} />
            </div>
            <div>
              <label className="label">地区</label>
              <input className="input" value={form.region} onChange={(e) => setForm({ ...form, region: e.target.value })} />
            </div>
            <div>
              <label className="label">信息来源 *</label>
              <select className="select" value={form.source_name} onChange={(e) => setForm({ ...form, source_name: e.target.value })}>
                {MANUAL_SOURCES.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </div>
            {form.source_name === '其他' && (
              <div>
                <label className="label">来源说明 *</label>
                <input className="input" value={form.source_note} onChange={(e) => setForm({ ...form, source_note: e.target.value })} />
              </div>
            )}
          </div>
          <div className="mt-4 border-t border-slate-100 pt-4">
            <p className="mb-3 text-sm font-medium text-slate-700">第一条对接结果</p>
            <FollowForm
              onSubmit={async (follow) => {
                await crmApi('/leads/manual', { method: 'POST', body: JSON.stringify({ ...form, ...follow }) });
                setNotice(`${form.company} 已保存，联系结果为「${follow.result}」。`);
                setForm(emptyForm);
                setOpen(false);
                await load();
              }}
            />
          </div>
        </Modal>
      )}
    </div>
  );
}
