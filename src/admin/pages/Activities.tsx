import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { activityApi } from '../api';
import Modal from '../components/Modal';
import { STATUS_CLASS, STATUS_LABELS, fmtMonthDay, weekdayCN } from '../activityTypes';
import type { Activity, ModuleConfig } from '../activityTypes';
import { draftPayload, emptyDraft } from '../signupTypes';

function CreateModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const [form, setForm] = useState({
    title: '',
    activity_date: new Date().toISOString().slice(0, 10),
    end_date: '',
    tags: '',
    location: '',
    organizer: '',
    ai_brief: '',
    is_backfill: false,
  });
  const [needSignup, setNeedSignup] = useState(false);
  const [signup, setSignup] = useState(() => emptyDraft(new Date().toISOString().slice(0, 10)));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit() {
    setBusy(true);
    setMsg('');
    try {
      const d = await activityApi<{ id: number }>('/activities', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          tags: form.tags.split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
          end_date: form.end_date || null,
        }),
      });
      if (needSignup) {
        try {
          await activityApi(`/activities/${d.id}/signup`, {
            method: 'POST',
            body: JSON.stringify(draftPayload(signup)),
          });
        } catch (e) {
          // 活动已经建好了，别让用户重填一遍；提示去详情页补设置
          window.alert(`活动已创建，但报名设置没保存成功：${(e as Error).message}\n可在活动详情页右侧「报名」重新开启。`);
        }
      }
      onCreated(d.id);
      onClose();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="新建活动" onClose={onClose} wide>
      <div className="space-y-3">
        <div>
          <label className="label">活动名称（必填）</label>
          <input className="input" value={form.title} onChange={set('title')} placeholder="如：新员工岗前培训" autoFocus />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">开始日期（必填）</label>
            <input type="date" className="input" value={form.activity_date} onChange={set('activity_date')} />
          </div>
          <div>
            <label className="label">结束日期（多日时填）</label>
            <input type="date" className="input" value={form.end_date} onChange={set('end_date')} />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">类型标签（自由填写，逗号分隔）</label>
            <input className="input" value={form.tags} onChange={set('tags')} placeholder="培训、沙龙、交流、奖补项目…" />
          </div>
          <div>
            <label className="label">地点</label>
            <input className="input" value={form.location} onChange={set('location')} />
          </div>
        </div>
        <div>
          <label className="label">主办 / 承办</label>
          <input className="input" value={form.organizer} onChange={set('organizer')} placeholder="如：临邑中聚人力资源有限公司" />
        </div>
        <div>
          <label className="label">给 AI 的活动说明（写清目的、对象、要强调什么，直接影响生成质量）</label>
          <textarea
            className="input h-24 resize-y"
            value={form.ai_brief}
            onChange={set('ai_brief')}
            placeholder="例：新员工岗前培训，32 人，重点讲安全生产和派遣用工规范，面向公司内部留存"
          />
        </div>
        <div className="rounded-xl border border-slate-200 px-3 py-2.5">
          <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
            <input
              type="checkbox"
              checked={needSignup}
              onChange={(e) => {
                setNeedSignup(e.target.checked);
                if (e.target.checked && !signup.close_at) {
                  setSignup((s) => ({ ...s, close_at: emptyDraft(form.activity_date).close_at }));
                }
              }}
            />
            需要报名
            <span className="font-normal text-slate-400">开启后自动生成报名页、链接、二维码和空白报名表</span>
          </label>

          {needSignup && (
            <div className="mt-3 space-y-3 border-t border-slate-100 pt-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">名额上限（留空不限）</label>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    value={signup.capacity}
                    onChange={(e) => setSignup((s) => ({ ...s, capacity: e.target.value }))}
                    placeholder="如 30"
                  />
                </div>
                <div>
                  <label className="label">报名截止</label>
                  <input
                    className="input"
                    type="datetime-local"
                    value={signup.close_at}
                    onChange={(e) => setSignup((s) => ({ ...s, close_at: e.target.value }))}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-slate-600">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={signup.need_review}
                    onChange={(e) => setSignup((s) => ({ ...s, need_review: e.target.checked }))}
                  />
                  需要审核
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={signup.group_enabled}
                    onChange={(e) => setSignup((s) => ({ ...s, group_enabled: e.target.checked }))}
                  />
                  允许一人代多人报名
                </label>
                {signup.group_enabled && (
                  <span className="flex items-center gap-1.5">
                    最多
                    <input
                      className="input w-16"
                      type="number"
                      min={2}
                      max={50}
                      value={signup.group_max}
                      onChange={(e) =>
                        setSignup((s) => ({ ...s, group_max: Math.min(50, Math.max(2, Number(e.target.value) || 2)) }))
                      }
                    />
                    人
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400">
                字段默认「姓名 + 手机号」（手机号选填）。创建后可在活动详情页右侧「报名」里自定义字段、文案与链接。
              </p>
            </div>
          )}
        </div>

        <label className="flex items-center gap-2 text-sm text-slate-600">
          <input
            type="checkbox"
            checked={form.is_backfill}
            onChange={(e) => setForm((f) => ({ ...f, is_backfill: e.target.checked }))}
          />
          历史活动补录（只填基础信息，不上传素材）
        </label>
        {msg && <p className="text-sm text-red-600">{msg}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-plain" onClick={onClose}>
            取消
          </button>
          <button className="btn-primary" disabled={busy || !form.title || !form.activity_date} onClick={submit}>
            创建
          </button>
        </div>
      </div>
    </Modal>
  );
}

export default function ActivitiesPage() {
  const navigate = useNavigate();
  const [data, setData] = useState<{ total: number; activities: Activity[] }>({ total: 0, activities: [] });
  const [cfg, setCfg] = useState<ModuleConfig | null>(null);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [showCreate, setShowCreate] = useState(false);
  const [error, setError] = useState('');

  const fetchList = useCallback(async () => {
    try {
      const params = new URLSearchParams({ page: String(page), page_size: '24' });
      if (q) params.set('q', q);
      if (status) params.set('status', status);
      const d = await activityApi<{ total: number; activities: Activity[] }>(`/activities?${params}`);
      setData(d);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [q, status, page]);

  useEffect(() => {
    fetchList();
  }, [fetchList]);

  useEffect(() => {
    activityApi<ModuleConfig>('/config')
      .then(setCfg)
      .catch(() => {});
  }, []);

  const pages = Math.max(1, Math.ceil(data.total / 24));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-bold text-slate-800">活动管理</h1>
        <div className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto">
          <input
            className="input w-full min-w-0 sm:w-52"
            placeholder="搜索名称 / 标签 / 地点"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
          <select
            className="select w-28 shrink-0 sm:w-32"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部状态</option>
            <option value="ongoing">进行中</option>
            <option value="ended">已结束</option>
            <option value="archived">已封存</option>
          </select>
          <button className="btn-primary shrink-0" onClick={() => setShowCreate(true)}>
            新建活动
          </button>
        </div>
      </div>

      {cfg && (!cfg.ai.text || !cfg.ai.asr) && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          当前为降级模式：
          {!cfg.ai.text && ' 未配置文本模型（不生成 AI 内容，仅按素材清单汇总）'}
          {!cfg.ai.asr && ' 未配置语音转写（音视频只保存、不出文字）'}
          。配置服务器 `.env` 中的 `AI_API_KEY` / `ASR_PROVIDER` 后自动生效。
        </div>
      )}
      {cfg && !cfg.ffmpeg && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          服务器未安装 ffmpeg，音视频无法转码与转写。请重新构建后端镜像（Dockerfile 已加入 ffmpeg）。
        </div>
      )}
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}

      {data.activities.length === 0 ? (
        <div className="card text-center text-sm text-slate-400">
          还没有活动。点击右上角「新建活动」，活动名称和日期是仅有的必填项。
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl bg-white shadow-sm">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-2.5 text-xs text-slate-400">
            <span>按活动日期倒序 · 最近的在上面</span>
            <span className="tabular-nums">共 {data.total} 场</span>
          </div>
          <ul className="divide-y divide-slate-100">
            {data.activities.map((a) => {
              const d = a.activity_date;
              const multiDay = Boolean(a.end_date && a.end_date !== d);
              return (
                <li key={a.id} className="group flex items-stretch transition-colors hover:bg-slate-50/80">
                  <div className="w-[96px] shrink-0 py-4 pl-3 pr-2 text-right sm:w-[102px] sm:pl-5 sm:pr-3">
                    <div className="whitespace-nowrap text-[14px] font-semibold leading-5 tabular-nums text-slate-800 sm:text-[15px]">
                      {fmtMonthDay(d)}
                    </div>
                    <div className="mt-0.5 whitespace-nowrap text-[11px] leading-4 tabular-nums text-slate-400">
                      {d.slice(0, 4)} · {weekdayCN(d)}
                    </div>
                  </div>

                  <div className="relative w-4 shrink-0">
                    <span className="absolute left-1/2 top-0 h-full w-px -translate-x-1/2 bg-slate-200" />
                    <span
                      className={`absolute left-1/2 top-[24px] h-2 w-2 -translate-x-1/2 rounded-full ring-[3px] ring-white ${
                        a.status === 'ongoing' ? 'bg-ct-600' : a.status === 'ended' ? 'bg-sky-500' : 'bg-slate-300'
                      }`}
                    />
                  </div>

                  <Link
                    to={`/admin/activities/${a.id}`}
                    className="flex min-w-0 flex-1 items-center gap-3 py-3.5 pl-3 pr-4"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span
                          className={`min-w-0 max-w-full truncate text-[15px] font-medium ${
                            a.status === 'archived' ? 'text-slate-600' : 'text-slate-800'
                          }`}
                          title={a.title}
                        >
                          {a.title}
                        </span>
                        {a.is_backfill && <span className="badge shrink-0 bg-slate-100 text-slate-500">补录</span>}
                        <span className={`badge shrink-0 ${STATUS_CLASS[a.status]}`}>{STATUS_LABELS[a.status]}</span>
                        {a.need_signup && (
                          <span className="badge shrink-0 bg-ct-50 tabular-nums text-ct-700">
                            报名 {a.signup_head || 0}
                            {a.signup_capacity ? `/${a.signup_capacity}` : ''}
                          </span>
                        )}
                        {a.pending_jobs > 0 && (
                          <span className="badge hidden shrink-0 bg-amber-100 text-amber-700 sm:inline-block">
                            处理中 {a.pending_jobs}
                          </span>
                        )}
                      </div>

                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                        {multiDay && <span className="shrink-0 text-slate-400">至 {fmtMonthDay(a.end_date)}</span>}
                        {a.location && (
                          <span className="min-w-0 max-w-[220px] truncate" title={a.location}>
                            {a.location}
                          </span>
                        )}
                        <span className="shrink-0 text-slate-400">负责人 {a.owner_name || '—'}</span>
                        {a.tags.length > 0 && (
                          <span className="flex min-w-0 flex-wrap items-center gap-1">
                            {a.tags.slice(0, 4).map((t) => (
                              <span key={t} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
                                {t}
                              </span>
                            ))}
                            {a.tags.length > 4 && (
                              <span className="text-[11px] text-slate-400">+{a.tags.length - 4}</span>
                            )}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="hidden w-[96px] shrink-0 flex-col items-end gap-0.5 text-[11px] leading-4 text-slate-400 sm:flex">
                      <span className="whitespace-nowrap tabular-nums">
                        <span className="font-medium text-slate-600">{a.asset_count}</span> 件素材
                      </span>
                      <span className="whitespace-nowrap tabular-nums">
                        <span className="font-medium text-slate-600">{a.artifact_count}</span> 篇生成物
                      </span>
                    </div>

                    <span className="shrink-0 text-lg leading-none text-slate-300 transition group-hover:text-slate-400">
                      ›
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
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

      {showCreate && (
        <CreateModal
          onClose={() => setShowCreate(false)}
          onCreated={(id) => {
            fetchList();
            navigate(`/admin/activities/${id}`);
          }}
        />
      )}
    </div>
  );
}
