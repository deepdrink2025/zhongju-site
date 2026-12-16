import { useCallback, useEffect, useState } from 'react';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import type { CrmLead } from '../crmTypes';

export default function CrmReview() {
  const [leads, setLeads] = useState<CrmLead[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const d = await crmApi<{ leads: CrmLead[] }>('/review');
      setLeads(d.leads);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(id: number, action: 'publish' | 'discard') {
    try {
      await crmApi(`/review/${id}/${action}`, { method: 'POST', body: '{}' });
      await load();
    } catch (e) {
      alert((e as Error).message);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">待审线索</h1>
        <CrmNav />
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="space-y-3">
        {!leads.length && <p className="rounded-xl bg-white px-4 py-8 text-center text-sm text-slate-400 shadow-sm">没有待审线索</p>}
        {leads.map((lead) => (
          <article key={lead.id} className="rounded-xl bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-semibold text-slate-900">{lead.company}</h2>
                <p className="mt-1 text-sm text-slate-600">{lead.summary}</p>
                <p className="mt-1 text-xs text-slate-400">
                  置信度 {lead.confidence ?? '—'} · {lead.source_name} · {lead.phone || '无电话'}
                </p>
                {lead.excerpt && <p className="mt-2 text-sm text-slate-500">{lead.excerpt}</p>}
                {lead.source_url && (
                  <a className="mt-1 inline-block text-xs text-ad-600 hover:underline" href={lead.source_url} target="_blank" rel="noreferrer">
                    {lead.source_url}
                  </a>
                )}
              </div>
              <div className="flex gap-2">
                <button className="btn-primary" onClick={() => act(lead.id, 'publish')}>
                  发布到共域
                </button>
                <button className="btn-plain" onClick={() => act(lead.id, 'discard')}>
                  丢弃
                </button>
              </div>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
