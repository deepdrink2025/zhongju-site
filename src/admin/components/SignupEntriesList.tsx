import { useCallback, useEffect, useState } from 'react';
import { activityApi, downloadActivityFile } from '../api';
import {
  ENTRY_STATUS_CLASS,
  ENTRY_STATUS_LABELS,
  answerText,
  fmtDateTimeCN,
} from '../signupTypes';
import type { SignupEntry, SignupForm, SignupStats } from '../signupTypes';

export interface EntriesResp {
  total: number;
  page: number;
  page_size: number;
  entries: SignupEntry[];
  form: SignupForm | null;
  stats: SignupStats;
  activity: { id: number; title: string; activity_date: string; end_date: string | null };
}

interface Props {
  activityId: number;
  /** 每次加载成功后把响应交给父级（页面头部要用 stats/activity） */
  onLoaded?: (d: EntriesResp) => void;
  /** 名单发生变化（审核/签到/删除）后通知父级刷新 */
  onChanged?: () => void;
}

const PAGE_SIZE = 50;

/** 行内小操作按钮：带边框比纯文字明显，颜色区分动作性质 */
const chipBase =
  'inline-flex items-center rounded-md border bg-white px-2 py-0.5 text-xs font-medium transition disabled:opacity-40 disabled:cursor-not-allowed';
const chipGo = `${chipBase} border-blue-200 text-blue-700 hover:bg-blue-50`;
const chipNeutral = `${chipBase} border-slate-200 text-slate-500 hover:bg-slate-50`;
const chipApprove = `${chipBase} border-emerald-200 text-emerald-700 hover:bg-emerald-50`;
const chipDanger = `${chipBase} border-red-200 text-red-500 hover:bg-red-50`;

/**
 * 报名人员名单：筛选、打码手机号、审核/签到/删除、分页、导出。
 * 既被独立的「报名名单」页面使用，也直接嵌在活动详情的「报名」页签底部——
 * 不用导出 Excel 也能在页签里直接看到谁报了名。
 */
export default function SignupEntriesList({ activityId, onLoaded, onChanged }: Props) {
  const [data, setData] = useState<EntriesResp | null>(null);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [reveal, setReveal] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ page: String(page), page_size: String(PAGE_SIZE) });
      if (q) params.set('q', q);
      if (status) params.set('status', status);
      if (reveal) params.set('reveal', '1');
      const d = await activityApi<EntriesResp>(`/activities/${activityId}/entries?${params}`);
      setData(d);
      setError('');
      onLoaded?.(d);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [activityId, q, status, page, reveal, onLoaded]);

  useEffect(() => {
    load();
  }, [load]);

  async function patch(entry: SignupEntry, body: Record<string, unknown>) {
    setBusyId(entry.id);
    setMsg('');
    try {
      await activityApi(`/entries/${entry.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      await load();
      onChanged?.();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  async function remove(entry: SignupEntry) {
    if (!window.confirm(`删除「${entry.name}」的报名记录？删除后该手机号可以重新报名。`)) return;
    setBusyId(entry.id);
    try {
      await activityApi(`/entries/${entry.id}`, { method: 'DELETE' });
      await load();
      onChanged?.();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  async function exportFile(kind: 'entries' | 'full' | 'blank') {
    setMsg('');
    try {
      const path =
        kind === 'entries'
          ? `/activities/${activityId}/entries/export`
          : kind === 'full'
            ? `/activities/${activityId}/entries/export?reveal=1`
            : `/activities/${activityId}/entries/blank`;
      const name = data?.activity.title
        ? `${data.activity.title}${kind === 'blank' ? '_报名表' : '_报名名单'}.xlsx`
        : '报名名单.xlsx';
      await downloadActivityFile(path, name);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  if (error) return <div className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">{error}</div>;
  if (!data) return <div className="text-sm text-slate-400">名单加载中…</div>;

  const { form } = data;
  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const visibleFields = (form?.fields || []).filter(
    (f) => !f.hidden && f.type !== 'section' && !f.map
  );

  // 报名从未开启且没有任何记录：页签里放一句说明就行，不摆空表格
  if (!form && data.entries.length === 0) {
    return (
      <div className="card text-center text-xs text-slate-400">
        报名还没开启。开启后这里会直接显示报名人员，不用导出也能看。
      </div>
    );
  }

  return (
    <div className="card">
      {/* 头部：标题 + 统计 + 导出，与其他卡片的标题行对齐 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-slate-700">报名人员名单</span>
        <span className="text-xs tabular-nums text-slate-400">
          共 {data.total} 条{data.stats.checked_in > 0 ? ` · 已签到 ${data.stats.checked_in} 人` : ''}
          {data.stats.pending > 0 ? ` · 待审核 ${data.stats.pending} 条` : ''}
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <button className="btn-plain" onClick={() => exportFile('entries')}>
            导出名单
          </button>
          <button className="btn-plain" onClick={() => exportFile('full')}>
            导出完整号码
          </button>
          <button className="btn-plain" onClick={() => exportFile('blank')}>
            空白报名表
          </button>
        </div>
      </div>

      {/* 筛选行 */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          className="input w-full min-w-0 sm:w-56"
          placeholder="搜索姓名 / 手机号 / 单位 / 报名号"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(1);
          }}
        />
        <select
          className="select w-28 shrink-0"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="">全部状态</option>
          <option value="pending">待审核</option>
          <option value="approved">已报名</option>
          <option value="checked_in">已签到</option>
          <option value="rejected">未通过</option>
          <option value="cancelled">已取消</option>
        </select>
        <button
          className={`btn-plain shrink-0 ${reveal ? 'ring-1 ring-ad-500' : ''}`}
          onClick={() => setReveal((v) => !v)}
          title="查看完整手机号会记入操作日志"
        >
          {reveal ? '隐藏号码' : '显示完整号码'}
        </button>
      </div>

      {msg && <div className="mt-3 rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{msg}</div>}

      {data.entries.length === 0 ? (
        <div className="mt-3 rounded-lg border border-dashed border-slate-200 py-10 text-center text-sm text-slate-400">
          还没有人报名。把报名链接或二维码发到群里，收到报名后这里会实时出现。
        </div>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-left text-xs text-slate-400">
                <th className="px-3 py-2.5 font-normal">报名号</th>
                <th className="px-3 py-2.5 font-normal">姓名</th>
                <th className="px-3 py-2.5 font-normal">手机号</th>
                <th className="px-3 py-2.5 font-normal">单位</th>
                {visibleFields.map((f) => (
                  <th key={f.key} className="px-3 py-2.5 font-normal">
                    {f.label}
                  </th>
                ))}
                <th className="px-3 py-2.5 font-normal">人数</th>
                <th className="px-3 py-2.5 font-normal">报名时间</th>
                <th className="px-3 py-2.5 font-normal">状态</th>
                <th className="px-3 py-2.5 text-right font-normal">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.entries.map((e) => (
                <tr key={e.id} className="hover:bg-slate-50/70">
                  <td className="whitespace-nowrap px-3 py-2.5 text-xs tabular-nums text-slate-500">
                    <span className="inline-flex items-center gap-1">
                      {e.code}
                      {e.batch_code && (
                        <span className="rounded bg-slate-100 px-1 text-[10px] text-slate-500" title="同一次提交的多人报名">
                          同批
                        </span>
                      )}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-slate-800">{e.name || '—'}</td>
                  <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-slate-600">
                    {e.phone || <span className="text-slate-300">—</span>}
                  </td>
                  <td className="max-w-[180px] truncate px-3 py-2.5 text-slate-600" title={e.unit || ''}>
                    {e.unit || '—'}
                  </td>
                  {visibleFields.map((f) => (
                    <td key={f.key} className="max-w-[200px] truncate px-3 py-2.5 text-slate-600" title={answerText(e.data[f.key])}>
                      {answerText(e.data[f.key]) || '—'}
                    </td>
                  ))}
                  <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-slate-600">{e.headcount}</td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-xs text-slate-400">{fmtDateTimeCN(e.created_at)}</td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <span className={`badge ${ENTRY_STATUS_CLASS[e.status]}`}>{ENTRY_STATUS_LABELS[e.status]}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right text-xs">
                    <span className="inline-flex items-center justify-end gap-1.5">
                      <button
                        className={e.status === 'checked_in' ? chipNeutral : chipGo}
                        disabled={busyId === e.id}
                        onClick={() => patch(e, { checked_in: e.status !== 'checked_in' })}
                      >
                        {e.status === 'checked_in' ? '取消签到' : '签到'}
                      </button>
                      {form?.need_review && e.status === 'pending' && (
                        <button
                          className={chipApprove}
                          disabled={busyId === e.id}
                          onClick={() => patch(e, { status: 'approved' })}
                        >
                          通过
                        </button>
                      )}
                      <button
                        className={chipDanger}
                        disabled={busyId === e.id}
                        onClick={() => remove(e)}
                      >
                        删除
                      </button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && (
        <div className="mt-3 flex items-center justify-center gap-2 text-sm">
          <button className="btn-plain" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            上一页
          </button>
          <span className="text-slate-500">
            {page} / {pages}
          </span>
          <button className="btn-plain" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
            下一页
          </button>
        </div>
      )}

      <p className="mt-3 border-t border-slate-100 pt-3 text-[11px] leading-5 text-slate-400">
        名单里的手机号默认打码；点「显示完整号码」或导出完整号码会记入活动操作日志。
        一次报多人时每人各占一行、各自一个报名号，可分别签到。
      </p>
    </div>
  );
}
