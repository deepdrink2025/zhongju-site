import { useEffect, useState } from 'react';
import { crmApi } from '../api';

const stages = {
  rule: '入库拦截', model: '模型未采纳', duplicate: '重复需求', open: '打开失败', reserve: '未核对', screen: '初筛排除',
};

type Candidate = {
  stage: keyof typeof stages;
  title?: string;
  company?: string;
  url?: string;
  query?: string;
  date?: string;
  signal?: string;
  group?: string;
  reason: string;
  excerpt?: string;
};
type Report = {
  links: number;
  shortlisted: number;
  checked: number;
  submitted: number;
  qualified: number;
  A: number;
  B: number;
  items: Candidate[];
};

export default function CandidateDetails({ id }: { id: number }) {
  const [report, setReport] = useState<Report | null>();
  const [error, setError] = useState('');
  const [stage, setStage] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(12);
  useEffect(() => {
    const controller = new AbortController();
    crmApi<{ run: { candidate_details: Report | null } }>('/fetch/runs/' + id, { signal: controller.signal })
      .then(({ run }) => setReport(run.candidate_details))
      .catch(e => { if (!controller.signal.aborted) setError((e as Error).message); });
    return () => controller.abort();
  }, [id]);

  if (error) return <p role="alert" className="text-red-600">淘汰明细加载失败，{error}</p>;
  if (report === undefined) return <p className="text-slate-500">正在读取候选明细…</p>;
  if (!report) return <p className="text-slate-500">本次记录未保存候选明细。</p>;
  const term = query.trim().toLowerCase();
  const filtered = report.items.filter(item => (!stage || item.stage === stage) &&
    [item.company, item.title, item.query, item.reason, item.excerpt, item.url, item.signal].join(' ').toLowerCase().includes(term));
  const counts = Object.entries(stages).map(([key, label]) => ({
    key, label, count: report.items.filter(item => item.stage === key).length,
  })).filter(s => s.count > 0);
  return (
    <section className="space-y-3 border-t border-slate-200 pt-4">
      <h3 className="font-medium text-slate-900">候选淘汰明细</h3>
      <p className="text-sm leading-6 text-slate-600">
        去重链接 {report.links} · 初筛入选 {report.shortlisted} · 已核对 {report.checked} 页 · 模型提交 {report.submitted} 条
        <br />通过校验 {report.qualified} 条（A 组 {report.A} · B 组 {report.B}，含重复需求）
      </p>
      {report.items.length > 0 && <>
        <div className="flex flex-wrap gap-1.5">
          {[{ key: '', label: '全部', count: report.items.length }, ...counts].map(s => (
            <button key={s.key} type="button" aria-pressed={stage === s.key}
              onClick={() => { setStage(s.key); setLimit(12); }}
              className={'rounded-md px-2.5 py-1.5 text-xs font-medium ' +
                (stage === s.key ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200')}>
              {s.label} {s.count}
            </button>
          ))}
        </div>
        <input value={query} onChange={e => { setQuery(e.target.value); setLimit(12); }}
          type="search" placeholder="搜索企业、来源、检索词或淘汰原因" aria-label="筛选候选明细"
          className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        <p className="text-xs text-slate-500">入库拦截和重复需求按条统计，其他按页面统计。未核对的页面仅供排查，不能作为商机依据。</p>
      </>}
      <ul className="divide-y divide-slate-100">
        {filtered.slice(0, limit).map((item, index) => (
          <li className="space-y-1.5 py-3" key={index}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">{stages[item.stage]}</span>
              <span className="font-medium text-slate-800">{item.reason}</span>
            </div>
            <p className="break-words">{[item.company, item.title].filter(Boolean).join(' · ') || '未取得标题'}</p>
            {item.excerpt && <p className="break-words border-l-2 border-slate-200 pl-2 text-xs leading-5 text-slate-600">{item.excerpt}</p>}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 break-all text-xs text-slate-500">
              {item.group && <span>{item.group} 组候选</span>}
              {item.signal && <span>{item.signal}</span>}
              {item.date && <span>{item.date.slice(0, 10)}</span>}
              {item.query && <span>检索词「{item.query}」</span>}
              {item.url && /^https?:\/\//i.test(item.url) &&
                <a className="text-blue-700 hover:underline" href={item.url} target="_blank" rel="noopener noreferrer">查看来源 ↗</a>}
            </div>
          </li>
        ))}
      </ul>
      {!filtered.length && <p className="text-slate-500">{report.items.length ? '没有匹配的记录' : '本次没有淘汰记录'}</p>}
      {filtered.length > limit && <button className="btn-plain w-full" onClick={() => setLimit(limit + 20)}>
        加载更多（已显示 {limit} / {filtered.length}）
      </button>}
    </section>
  );
}
