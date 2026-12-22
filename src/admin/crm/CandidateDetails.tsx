import { useEffect, useState } from 'react';
import { PriorityBadge } from './Opportunity';
import type { OpportunityPriority } from '../crmTypes';
import { crmApi } from '../api';

const stages = {
  reuse: '合并或复用', rule: '入库拦截', model: '模型未采纳', duplicate: '重复需求', open: '打开失败', reserve: '未核对', screen: '初筛排除',
};

type Candidate = {
  stage: keyof typeof stages;
  priority?: OpportunityPriority;
  title?: string;
  company?: string;
  url?: string;
  query?: string;
  date?: string;
  signal?: string;
  reason: string;
  excerpt?: string;
};
type Report = {
  links: number;
  shortlisted: number;
  checked: number;
  reused?: number;
  submitted: number;
  qualified: number;
  usage?: Record<string, { calls: number; ms: number; tokens?: number }>;
  items: Candidate[];
};

const phaseLabels: Record<string, string> = {
  plan: '规划检索词', search: '联网搜索与初筛', open: '读取详情', review: '核对与提取', conversation: '模型对话',
};

function reserveReason(item: Candidate) {
  return item.reason.includes('Token') ? '预计继续核对会超过 Token 预算' : item.reason || '本轮未选中';
}

export default function CandidateDetails({ id }: { id: number }) {
  const [report, setReport] = useState<Report | null>();
  const [error, setError] = useState('');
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
  return <CandidateReport report={report} />;
}

export function CandidateReport({ report }: { report: Report }) {
  const [stage, setStage] = useState('');
  const [query, setQuery] = useState('');
  const [reason, setReason] = useState('');
  const term = query.trim().toLowerCase();
  const matches = report.items.filter(item =>
    [item.company, item.title, item.query, item.reason, item.excerpt, item.url, item.signal,
      item.stage === 'reserve' ? reserveReason(item) : ''].join(' ').toLowerCase().includes(term));
  const reserved = matches.filter(item => item.stage === 'reserve');
  const reasons = new Map<string, Candidate[]>();
  for (const item of reserved) {
    const reason = reserveReason(item);
    if (!reasons.has(reason)) reasons.set(reason, []);
    reasons.get(reason)!.push(item);
  }
  const reused = matches.filter(item => item.stage === 'reuse');
  const excluded = matches.filter(item => item.stage !== 'reserve' && item.stage !== 'reuse');
  const selected = excluded.filter(item => !stage || item.stage === stage);
  const breakdown = new Map<string, number>();
  for (const item of selected) {
    const key = item.reason.match(/^本次招聘.*明确少于10人/) ? '招聘明确少于10人' : item.reason;
    breakdown.set(key, (breakdown.get(key) || 0) + 1);
  }
  const filtered = selected.filter(item => !reason || (reason === '招聘明确少于10人'
    ? /^本次招聘.*明确少于10人/.test(item.reason) : item.reason === reason));
  const counts = Object.entries(stages).filter(([key]) => key !== 'reserve').map(([key, label]) => ({
    key, label, count: excluded.filter(item => item.stage === key).length,
  })).filter(s => s.count > 0);
  return (
    <section className="space-y-3 border-t border-slate-200 pt-4">
      {report.usage && <div>
        <h3 className="font-medium text-slate-900">分阶段用量与耗时</h3>
        <table className="mt-2 w-full text-right text-xs tabular-nums text-slate-600">
          <thead className="bg-slate-50"><tr>
            <th className="p-2 text-left">阶段</th><th>次数</th><th>模型 Token</th><th className="pr-2">耗时</th>
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {Object.entries(phaseLabels).map(([key, label]) => {
              const phase = report.usage?.[key];
              return phase && <tr key={key}>
                <td className="p-2 text-left">{label}</td><td>{phase.calls}</td>
                <td>{phase.tokens?.toLocaleString() ?? '—'}</td>
                <td className="pr-2">{phase.ms < 100 ? '<0.1' : (phase.ms / 1000).toFixed(1)} 秒</td>
              </tr>;
            })}
          </tbody>
        </table>
        <p className="mt-1 text-xs text-slate-500">仅统计接口返回的模型 Token。阶段耗时不含排队、进度更新和入库。</p>
      </div>}
      <h3 className="font-medium text-slate-900">候选核对明细</h3>
      <p className="text-sm leading-6 text-slate-600">
        去重链接 {report.links} · 初筛入选 {report.shortlisted} · 合并或复用 {report.reused ?? 0} 页 · 模型核对 {report.checked} 页 · 模型提交 {report.submitted} 条
        <br />通过校验 {report.qualified} 条（含重复需求）
      </p>
      {report.items.length > 0 && <>
        <input value={query} onChange={e => { setQuery(e.target.value); setStage(''); setReason(''); }}
          type="search" placeholder="搜索企业、来源、检索词或原因" aria-label="筛选候选明细"
          className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        {reused.length > 0 && <details className="rounded-lg bg-blue-50 px-3">
          <summary className="cursor-pointer py-2 text-blue-900">核对前合并或复用 {reused.length} 页 · 未重复提交模型</summary>
          <CandidateList key={term} items={reused} />
        </details>}
        {reserved.length > 0 && <div className="space-y-2 rounded-lg bg-slate-50 p-3">
          <p className="font-medium text-slate-800">未核对 {reserved.length} 页</p>
          <p className="text-xs leading-5 text-slate-500">这些页面未完成详情核对，不计入商机或淘汰结果。展开可查看来源和检索词。</p>
          {[...reasons].map(([reason, items]) => (
            <details key={reason} className="rounded-md bg-white px-3">
              <summary className="cursor-pointer py-2 text-sm text-slate-700">{reason} · {items.length} 页</summary>
              <CandidateList key={term} items={items} />
            </details>
          ))}
        </div>}
        {excluded.length > 0 && <div className="flex flex-wrap gap-1.5">
          {[{ key: '', label: '全部淘汰', count: excluded.length }, ...counts].map(s => (
            <button key={s.key} type="button" aria-pressed={stage === s.key}
              onClick={() => { setStage(s.key); setReason(''); }}
              className={'rounded-md px-2.5 py-1.5 text-xs font-medium ' +
                (stage === s.key ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200')}>
              {s.label} {s.count}
            </button>
          ))}
        </div>}
        {breakdown.size > 1 && <select className="select w-full text-sm" aria-label="按淘汰原因筛选"
          value={reason} onChange={e => setReason(e.target.value)}>
          <option value="">全部原因（{selected.length}）</option>
          {[...breakdown].sort((a, b) => b[1] - a[1]).map(([label, n]) =>
            <option key={label} value={label}>{label}（{n}）</option>)}
        </select>}
        {excluded.length > 0 && <p className="text-xs text-slate-500">入库拦截和重复需求按条统计，其他按页面统计。</p>}
      </>}
      {filtered.length > 0 && <CandidateList key={stage + term + reason} items={filtered} />}
      {!filtered.length && !reserved.length && !reused.length && <p className="text-slate-500">{report.items.length ? '没有匹配的记录' : '本次没有淘汰记录'}</p>}
    </section>
  );
}

function CandidateList({ items }: { items: Candidate[] }) {
  const [limit, setLimit] = useState(12);
  return (
    <>
      <ul className="divide-y divide-slate-100">
        {items.slice(0, limit).map((item, index) => (
          <li className="space-y-1.5 py-3" key={index}>
            {item.stage !== 'reserve' && <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">{stages[item.stage]}</span>
              <span className="font-medium text-slate-800">{item.reason}</span>
            </div>}
            <p className="break-words">{[item.company, item.title].filter(Boolean).join(' · ') || '未取得标题'}</p>
            {item.excerpt && <p className="break-words border-l-2 border-slate-200 pl-2 text-xs leading-5 text-slate-600">{item.excerpt}</p>}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 break-all text-xs text-slate-500">
              <PriorityBadge priority={item.priority} candidate={item.stage !== 'duplicate'} />
              {item.signal && item.signal !== '待核对' && <span>{item.signal}</span>}
              {item.date && <span>{item.date.slice(0, 10)}</span>}
              {item.query && <span>检索词「{item.query}」</span>}
              {item.url && /^https?:\/\//i.test(item.url) &&
                <a className="text-blue-700 hover:underline" href={item.url} target="_blank" rel="noopener noreferrer">查看来源 ↗</a>}
            </div>
          </li>
        ))}
      </ul>
      {items.length > limit && <button className="btn-plain w-full" onClick={() => setLimit(limit + 20)}>
        加载更多（已显示 {limit} / {items.length}）
      </button>}
    </>
  );
}
