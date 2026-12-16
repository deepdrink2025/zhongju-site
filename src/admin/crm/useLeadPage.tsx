import { useEffect, useState } from 'react';
import { crmApi } from '../api';
import type { CrmLead, CrmQuota } from '../crmTypes';

type Page = {
  leads: CrmLead[];
  categories?: string[];
  quota?: CrmQuota;
  pagination: { page: number; limit: number; total: number };
};

export function useLeadPage(path: string, filters: Record<string, string> = {}) {
  const query = new URLSearchParams(filters).toString();
  const [cursor, setCursor] = useState({ query, page: 1 });
  const page = cursor.query === query ? cursor.page : 1;
  const [revision, refresh] = useState(0);
  const [data, setData] = useState<Page>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError('');
    const timer = window.setTimeout(async () => {
      try {
        const result = await crmApi<Page>(`${path}?page=${page}&${query}`, { signal });
        if (signal.aborted) return;
        const { limit, total } = result.pagination;
        const last = Math.max(1, Math.ceil(total / limit));
        if (page > last) setCursor({ query, page: last });
        else setData(result);
      } catch (e) {
        if (!signal.aborted) setError((e as Error).message);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }, filters.q ? 250 : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [path, page, query, revision, filters.q]);

  const { total = 0, limit = 50 } = data?.pagination || {};
  const pages = Math.max(1, Math.ceil(total / limit));
  const pager = (
    <nav aria-label="线索分页" className="flex items-center justify-end gap-3 text-sm text-slate-500">
      <span aria-live="polite">{loading ? '加载中…' : `共 ${total} 条 · 第 ${page} / ${pages} 页`}</span>
      <button className="btn-soft" disabled={loading || page <= 1} onClick={() => setCursor({ query, page: page - 1 })}>上一页</button>
      <button className="btn-soft" disabled={loading || page >= pages} onClick={() => setCursor({ query, page: page + 1 })}>下一页</button>
    </nav>
  );
  return { leads: data?.leads || [], quota: data?.quota, categories: data?.categories || [], pager, error, reload: () => refresh(n => n + 1) };
}
