import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { activityApi, artifactDocxUrl, artifactPdfUrl } from '../api';
import ArtifactModal from '../activity/ArtifactModal';
import { ARTIFACT_KIND_LABELS, fmtDateCN } from '../activityTypes';
import type { ArtifactBrief, ArtifactKind } from '../activityTypes';

const KINDS: ArtifactKind[] = ['overview', 'daily_summary', 'timeline_page', 'gov_report', 'media_summary'];
const PAGE_SIZE = 10;

const chipBase =
  'inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-medium transition disabled:opacity-40 disabled:cursor-not-allowed';
const chipGo = `${chipBase} bg-white border-ct-100 text-ct-700 hover:bg-ct-50`;
const chipNeutral = `${chipBase} bg-white border-slate-200 text-slate-500 hover:bg-slate-50`;
const chipActive = `${chipBase} border-ct-600 bg-ct-600 text-white`;
const chipIdle = `${chipBase} bg-white border-slate-200 text-slate-500 hover:bg-slate-50`;

interface ListResp {
  artifacts: ArtifactBrief[];
  total: number;
  page: number;
  size: number;
  counts: Partial<Record<ArtifactKind, number>>;
  can_edit: boolean;
  activity: { title: string; activity_date: string; end_date: string | null };
}

/**
 * 独立的「生成物列表」页：类别筛选 + 分页 + 点击预览（发布切换/下载）。
 * 活动详情「生成物」页签只展示各类最近几条，点「查看全部」到这里看完整列表——
 * 生成次数多了之后页签不会越堆越长。
 */
export default function ArtifactsListPage() {
  const { id } = useParams();
  const activityId = Number(id);
  const [sp, setSp] = useSearchParams();
  const kindParam = sp.get('kind') as ArtifactKind | null;
  const kind = kindParam && KINDS.includes(kindParam) ? kindParam : '';
  const [pageNo, setPageNo] = useState(1);
  const [data, setData] = useState<ListResp | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [pdfOk, setPdfOk] = useState(false);

  // useCallback 固定引用：kind/pageNo 变化时引用随之更新，effect 统一由 [load] 触发
  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ page: String(pageNo), size: String(PAGE_SIZE) });
      if (kind) q.set('kind', kind);
      const r = await activityApi<ListResp>(`/activities/${activityId}/artifacts?${q}`);
      setData(r);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [activityId, kind, pageNo]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    let alive = true;
    activityApi<{ available: boolean }>('/artifacts/0/pdf-check')
      .then((r) => alive && setPdfOk(Boolean(r.available)))
      .catch(() => alive && setPdfOk(false));
    return () => {
      alive = false;
    };
  }, []);

  // 预览弹层里切换发布状态后刷新列表；useCallback 防止 ArtifactModal 的 props 变化引起重挂载
  const handleChanged = useCallback(() => load(), [load]);

  function switchKind(k: string) {
    setSp(k ? { kind: k } : {});
    setPageNo(1);
  }

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.size)) : 1;
  // total 是当前筛选下的条数（分页用）；全部数量按各类计数求和
  const allTotal = data ? Object.values(data.counts).reduce((s, n) => s + (n || 0), 0) : 0;

  return (
    <div className="space-y-4">
      <div>
        <Link to={`/admin/activities/${activityId}`} className="text-sm text-slate-500 hover:text-slate-700">
          ← 返回活动
        </Link>
        <h1 className="text-lg font-bold text-slate-800">{data ? `${data.activity.title} · 生成物列表` : '生成物列表'}</h1>
        {data && (
          <p className="mt-0.5 text-xs text-slate-400">
            共 {allTotal} 份生成物
            {kind ? ` · 当前筛选「${ARTIFACT_KIND_LABELS[kind]}」${data.total} 份` : ''}
          </p>
        )}
      </div>

      {/* 类别筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        <button className={!kind ? chipActive : chipIdle} onClick={() => switchKind('')}>
          全部{data ? `（${allTotal}）` : ''}
        </button>
        {KINDS.map((k) => (
          <button key={k} className={kind === k ? chipActive : chipIdle} onClick={() => switchKind(k)}>
            {ARTIFACT_KIND_LABELS[k]}
            {data?.counts[k] ? `（${data.counts[k]}）` : ''}
          </button>
        ))}
      </div>

      {error && <div className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">{error}</div>}

      {/* 列表 */}
      {data && (
        <div className="card">
          {data.artifacts.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-slate-400">这一类还没有生成过，去活动详情的「生成物」页签生成。</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-left text-xs text-slate-400">
                  <th className="px-4 py-2.5 font-medium">标题</th>
                  <th className="px-4 py-2.5 font-medium">类别</th>
                  <th className="px-4 py-2.5 font-medium">版本</th>
                  <th className="px-4 py-2.5 font-medium">状态</th>
                  <th className="px-4 py-2.5 font-medium">模型</th>
                  <th className="px-4 py-2.5 font-medium">生成时间</th>
                  <th className="px-4 py-2.5 font-medium text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.artifacts.map((a) => (
                  <tr key={a.id} className="hover:bg-slate-50/60">
                    <td className="w-[38%] px-4 py-2.5">
                      <button
                        className="block w-full max-w-full text-left"
                        title={a.title}
                        onClick={() => setOpen(a.id)}
                      >
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-slate-700 hover:text-ct-700">{a.title}</span>
                          {a.day_label && (
                            <span className="shrink-0 rounded bg-ct-50 px-1.5 py-0.5 text-[10px] font-normal text-ct-700">{a.day_label}</span>
                          )}
                        </span>
                      </button>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-500">{ARTIFACT_KIND_LABELS[a.kind]}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs tabular-nums text-slate-500">v{a.version}</td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className={`badge shrink-0 ${a.status === 'published' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                        {a.status === 'published' ? '已发布' : '草稿'}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-400">{a.model || '—'}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-400">{fmtDateCN(a.created_at)}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      {a.kind === 'gov_report' && (
                        <>
                          <button className={chipGo} onClick={() => window.open(artifactDocxUrl(a.id), '_blank')} title="下载 Word 版汇报材料">
                            Word
                          </button>{' '}
                          {pdfOk && (
                            <button className={chipGo} onClick={() => window.open(artifactPdfUrl(a.id), '_blank')} title="下载 PDF 版汇报材料">
                              PDF
                            </button>
                          )}{' '}
                        </>
                      )}
                      <button className={chipGo} onClick={() => setOpen(a.id)}>
                        预览
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {/* 分页 */}
          {data.total > data.size && (
            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3">
              <span className="text-xs text-slate-400">
                共 {data.total} 份 · 第 {data.page}/{totalPages} 页
              </span>
              <div className="flex gap-2">
                <button className={chipNeutral} disabled={pageNo <= 1} onClick={() => setPageNo((p) => p - 1)}>
                  上一页
                </button>
                <button className={chipNeutral} disabled={pageNo >= totalPages} onClick={() => setPageNo((p) => p + 1)}>
                  下一页
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {open != null && (
        <ArtifactModal
          artifactId={open}
          canEdit={data?.can_edit}
          onClose={() => setOpen(null)}
          onChanged={handleChanged}
        />
      )}
    </div>
  );
}
