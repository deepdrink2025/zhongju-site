import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { activityApi, downloadActivityFile, uploadActivityFile } from '../api';
import Modal from '../components/Modal';
import { fmtDateCN, fmtSize } from '../activityTypes';
import type { PlanBundle, PlanCandidate, PlanJobRow, PlanSection } from '../activityTypes';

interface Props {
  activityId: number;
  canEdit: boolean;
  reload: () => void;
  goTab: (tab: string) => void;
}

type SectionDraft = PlanSection[];
interface Draft {
  title: string;
  sections: SectionDraft;
}

const EMPTY_DRAFT: Draft = {
  title: '',
  sections: [],
};

function draftFrom(bundle: PlanBundle): Draft {
  const plan = bundle.plan;
  return {
    title: plan?.title || '',
    sections: plan?.sections?.length ? plan.sections.map((s) => ({ ...s })) : bundle.meta.sections.map((s) => ({ key: s.key, label: s.label, content: '' })),
  };
}

const AI_ACTION_LABEL: Record<string, string> = { polish: '润色', expand: '扩写', shorten: '精简' };
const JOB_LABEL: Record<string, string> = {
  policy_extract: '提炼政策口径',
  plan_generate: '生成方案',
  plan_polish: '改写段落',
  promo_generate: '生成对外文案',
};

export default function PlanTab({ activityId, canEdit, reload, goTab }: Props) {
  const [bundle, setBundle] = useState<PlanBundle | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [pickFiles, setPickFiles] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [dictateOpen, setDictateOpen] = useState(false);
  const [dictate, setDictate] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [staffDraft, setStaffDraft] = useState('');
  const [staffSaving, setStaffSaving] = useState(false);
  const staffDirtyRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const b = await activityApi<PlanBundle>(`/activities/${activityId}/plan`);
      setBundle(b);
      if (!staffDirtyRef.current) setStaffDraft(b.meta?.staff_names || '');
      setError('');
      return b;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, [activityId]);

  useEffect(() => {
    load().then((b) => {
      if (b && !dirty) setDraft(draftFrom(b));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activityId]);

  // 首次拿到方案时展开：有内容的段落 + 第一个空段
  useEffect(() => {
    if (!bundle || Object.keys(open).length) return;
    const next: Record<string, boolean> = {};
    let firstEmpty = '';
    for (const s of draft.sections) {
      if (s.content.trim()) next[s.key] = true;
      else if (!firstEmpty) firstEmpty = s.key;
    }
    if (firstEmpty) next[firstEmpty] = true;
    setOpen(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bundle]);

  const runningJob = useMemo<PlanJobRow | null>(() => {
    if (!bundle) return null;
    return bundle.jobs.find((j) => j.status === 'queued' || j.status === 'running') || null;
  }, [bundle]);

  // 有任务在跑就轮询；跑完刷新整包并重置草稿
  useEffect(() => {
    if (!runningJob) return;
    const timer = setInterval(async () => {
      const jobId = runningJob.id;
      try {
        const r = await activityApi<PlanJobRow & { result?: Record<string, unknown> }>(`/activities/${activityId}/plan/jobs/${jobId}`);
        if (r.status === 'done') {
          const fresh = await load();
          if (fresh) setDraft(draftFrom(fresh));
          setDirty(false);
          applyJobResult(r);
          setBusy('');
        } else if (r.status === 'failed') {
          setMsg(`${JOB_LABEL[r.kind] || '任务'}失败：${r.error || '未知原因'}`);
          setBusy('');
          await load();
        }
      } catch {
        /* 轮询失败下一轮再来 */
      }
    }, 1800);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningJob?.id, activityId]);

  /** 润色与文案是即时结果，直接落到草稿里，由用户点保存 */
  function applyJobResult(job: PlanJobRow) {
    const result = job.result as { section_key?: string; content?: string } | null;
    if (!result) return;
    if (job.kind === 'plan_polish' && result.section_key && typeof result.content === 'string') {
      setDraft((d) => ({
        ...d,
        sections: d.sections.map((s) => (s.key === result.section_key ? { ...s, content: String(result.content) } : s)),
      }));
      setDirty(true);
      setMsg('已按 AI 建议改写，确认后点保存');
    }
  }

  async function refreshAfterJob() {
    const fresh = await load();
    if (fresh) {
      setDraft(draftFrom(fresh));
      setDirty(false);
    }
    reload();
  }

  async function startJob(label: string, fn: () => Promise<{ job_id: number }>) {
    setBusy(label);
    setMsg('');
    try {
      await fn();
      // 立刻重拉一次，把刚排队的任务带出来，轮询才有依据
      await load();
    } catch (e) {
      setMsg((e as Error).message);
      setBusy('');
    }
  }

  async function save(bump = false) {
    setBusy(bump ? 'version' : 'save');
    setMsg('');
    try {
      await activityApi(`/activities/${activityId}/plan${bump ? '/version' : ''}`, {
        method: 'POST',
        body: JSON.stringify({ title: draft.title, sections: draft.sections }),
      });
      setDirty(false);
      await refreshAfterJob();
      setMsg(bump ? '已存为新版本' : '已保存');
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy('');
    }
  }

  async function restore(planId: number) {
    if (!confirm('把这版内容复制成最新一版？当前未保存的修改会丢失。')) return;
    try {
      await activityApi(`/activities/${activityId}/plan/restore`, { method: 'POST', body: JSON.stringify({ plan_id: planId }) });
      setVersionsOpen(false);
      await refreshAfterJob();
      setMsg('已回滚到所选版本');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function addSources(ids: number[]) {
    await startJob('source', () => activityApi(`/activities/${activityId}/plan/sources`, { method: 'POST', body: JSON.stringify({ asset_ids: ids }) }));
    setPickFiles(false);
  }

  async function removeSource(assetId: number) {
    try {
      await activityApi(`/activities/${activityId}/plan/sources/${assetId}`, { method: 'DELETE' });
      await refreshAfterJob();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function refreshDigest() {
    await startJob('digest', () => activityApi(`/activities/${activityId}/plan/sources/refresh`, { method: 'POST' }));
  }

  async function saveStaff(value: string) {
    if (!bundle || value === (bundle.meta.staff_names || '')) return;
    setStaffSaving(true);
    setMsg('');
    try {
      await activityApi(`/activities/${activityId}/staff`, { method: 'PUT', body: JSON.stringify({ staff_names: value }) });
      staffDirtyRef.current = false;
      await load();
      setMsg('名单已保存，生成方案时会按名单分工');
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setStaffSaving(false);
    }
  }

  async function polish(key: string, action: string) {
    const section = draft.sections.find((s) => s.key === key);
    if (!section?.content.trim()) {
      setMsg('这一段还是空的，先写两句再让 AI 改');
      return;
    }
    await startJob(`polish:${key}:${action}`, () =>
      activityApi(`/activities/${activityId}/plan/polish`, {
        method: 'POST',
        body: JSON.stringify({ section_key: key, action, content: section.content }),
      })
    );
  }

  async function showPreview() {
    try {
      const r = await activityApi<{ html: string; version: number }>(`/activities/${activityId}/plan/preview`);
      setPreview(r.html);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  if (error) return <div className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">{error}</div>;
  if (!bundle) return <div className="text-sm text-slate-400">加载中…</div>;

  const ai = bundle.meta.ai;
  const plan = bundle.plan;
  const filled = draft.sections.filter((s) => s.content.trim()).length;
  const usableSources = bundle.sources.filter((s) => s.usable);
  const pending = Boolean(busy) || Boolean(runningJob);

  return (
    <div className="space-y-4">
      {!ai.text && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          这台机器还没配 AI（文本 {ai.text ? '已启用' : '未配置'} / 图片 {ai.vision ? '已启用' : '未配置'}）。
          方案的书写、分段编辑、版本、导出都能正常用；「AI 生成 / 润色」要等服务端补上 <code className="rounded bg-white px-1">AI_API_KEY</code> 才会出内容。
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          {/* 生成入口：放最顶上，窄屏也不用往下滚 */}
          <div className="card">
            <div className="flex flex-wrap items-center gap-2">
              <div className="mr-auto">
                <div className="text-sm font-medium text-slate-700">生成方案</div>
                <div className="text-xs text-slate-400">三种起法，结果都进下面七段；已有内容时自动开新版本，不覆盖旧稿</div>
              </div>
              <button
                className="btn-primary"
                disabled={!canEdit || pending}
                onClick={() => startJob('gen', () => activityApi(`/activities/${activityId}/plan/generate`, { method: 'POST', body: JSON.stringify({ brief: '' }) }))}
              >
                {busy === 'gen'
                  ? '生成中…'
                  : !ai.text
                    ? '生成方案骨架（本地）'
                    : usableSources.length
                      ? `依据政策文件生成（${usableSources.length} 份）`
                      : '直接生成（无依据）'}
              </button>
              <button className="btn-plain" disabled={!canEdit || pending} onClick={() => setDictateOpen(true)}>
                口述思路
              </button>
              <button
                className="btn-plain"
                disabled={!canEdit || pending}
                onClick={() => {
                  setOpen(Object.fromEntries(draft.sections.map((s) => [s.key, true])));
                  setMsg('七段骨架已展开，直接写就行');
                }}
              >
                从空模版写
              </button>
              <button className="btn-plain" onClick={() => goTab('promos')}>
                对外文案 →
              </button>
            </div>

            <div className="mt-3">
              <label className="label">
                参与人员名单
                <span className="ml-1 font-normal text-slate-400">直接写姓名，顿号分隔，不用建系统账号；AI 分工只用名单里的人</span>
              </label>
              <div className="flex gap-2">
                <input
                  className="input flex-1"
                  value={staffDraft}
                  disabled={!canEdit}
                  placeholder="例：张伟、李娜、王芳"
                  onChange={(e) => {
                    setStaffDraft(e.target.value);
                    staffDirtyRef.current = true;
                  }}
                  onBlur={() => saveStaff(staffDraft)}
                />
                <button
                  className="btn-plain shrink-0"
                  disabled={!canEdit || staffDraft === (bundle.meta.staff_names || '')}
                  onClick={() => saveStaff(staffDraft)}
                >
                  {staffSaving ? '保存中…' : '保存名单'}
                </button>
              </div>
            </div>

            {pending && (
              <p className="mt-2 text-xs text-ct-700">
                正在{runningJob ? JOB_LABEL[runningJob.kind] || '处理' : '提交'}…
                {runningJob?.result?.step ? ` ${String(runningJob.result.step)}` : ''}
              </p>
            )}
          </div>

          {/* 依据 */}
          <div className="card">
            <div className="flex flex-wrap items-center gap-2">
              <div className="mr-auto">
                <div className="text-sm font-medium text-slate-700">政策依据</div>
                <div className="text-xs text-slate-400">上传通知、办法、补贴文件，先提炼出会约束这场活动的条款</div>
              </div>
              {canEdit && (
                <>
                  <button className="btn-plain" onClick={() => setPickFiles(true)}>
                    添加文件
                  </button>
                  <button className="btn-plain" disabled={!bundle.sources.length || pending} onClick={refreshDigest}>
                    重新提炼
                  </button>
                </>
              )}
            </div>

            {plan?.sources?.length ? (
              <div className="mt-3 flex flex-wrap gap-2">
                {plan.sources.map((s) => {
                  const info = bundle.sources.find((c) => c.asset_id === s.asset_id);
                  return (
                    <span key={s.asset_id} className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-600">
                      {s.name}
                      {info && (
                        <span className={info.usable ? 'text-emerald-600' : 'text-amber-600'}>
                          {info.usable ? `${info.chars} 字` : info.chars ? `${info.chars} 字（偏少）` : '未读出文字'}
                        </span>
                      )}
                      {canEdit && (
                        <button className="text-slate-400 hover:text-red-500" onClick={() => removeSource(s.asset_id)} aria-label="移除">
                          ✕
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            ) : (
              <p className="mt-2 text-xs text-slate-400">还没有依据文件。没有也能写方案，只是「背景与依据」这段得自己填。</p>
            )}

            {plan?.digest?.points?.length ? (
              <div className="mt-3 rounded-lg bg-ct-50/60 px-3 py-2">
                <div className="text-xs font-medium text-ct-700">已提炼 {plan.digest.points.length} 条口径</div>
                <ul className="mt-1 space-y-0.5 text-xs leading-5 text-slate-600">
                  {plan.digest.points.map((p, i) => (
                    <li key={i}>
                      · {p.text}
                      {p.source && <span className="text-slate-400">（{p.source}）</span>}
                    </li>
                  ))}
                </ul>
              </div>
            ) : plan?.sources?.length ? (
              <p className="mt-3 text-xs text-amber-600">
                文件已上传，{ai.text ? '还没提炼出口径，点「重新提炼」再试一次' : '但没配 AI，暂时提炼不出口径；可以先手动写'}
              </p>
            ) : null}
          </div>

          {/* 方案 */}
          <div className="card">
            <div className="flex flex-wrap items-center gap-2">
              <div className="mr-auto">
                <div className="text-sm font-medium text-slate-700">活动方案</div>
                <div className="text-xs text-slate-400">
                  {filled}/7 段已填
                  {plan ? ` · v${plan.version}${dirty ? '（有未保存修改）' : ''}` : ' · 还没开始'}
                </div>
              </div>
              <button className="btn-plain" onClick={() => setOpen(Object.fromEntries(draft.sections.map((s) => [s.key, true])))}>
                全部展开
              </button>
              <button className="btn-plain" onClick={() => setOpen({})}>
                全部收起
              </button>
            </div>

            <div className="mt-3">
              <label className="label">方案标题</label>
              <input
                className="input"
                value={draft.title}
                disabled={!canEdit}
                placeholder="不填就默认用活动名称"
                onChange={(e) => {
                  setDraft({ ...draft, title: e.target.value });
                  setDirty(true);
                }}
              />
            </div>

            <div className="mt-3 divide-y divide-slate-100 rounded-xl border border-slate-200">
              {draft.sections.map((s, i) => {
                const meta = bundle.meta.sections.find((m) => m.key === s.key);
                const isOpen = Boolean(open[s.key]);
                const working = busy.startsWith(`polish:${s.key}`);
                return (
                  <div key={s.key}>
                    <button
                      className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
                      onClick={() => setOpen({ ...open, [s.key]: !isOpen })}
                    >
                      <span className="w-5 shrink-0 text-xs text-slate-400">{i + 1}</span>
                      <span className="w-20 shrink-0 pr-2 text-sm text-slate-700">{s.label}</span>
                      <span className="min-w-0 flex-1 truncate text-xs text-slate-400">
                        {s.content.trim() ? s.content.replace(/\s+/g, ' ').slice(0, 46) : `待填写：${meta?.hint || ''}`}
                      </span>
                      <span className="shrink-0 text-[11px] tabular-nums text-slate-300">{s.content.length || ''}</span>
                      <span className="shrink-0 text-xs text-slate-400">{isOpen ? '收起' : '展开'}</span>
                    </button>

                    {isOpen && (
                      <div className="px-3 pb-3">
                        <textarea
                          className="input h-40 font-normal leading-6"
                          value={s.content}
                          disabled={!canEdit}
                          placeholder={meta?.hint}
                          onChange={(e) => {
                            setDraft({
                              ...draft,
                              sections: draft.sections.map((x) => (x.key === s.key ? { ...x, content: e.target.value } : x)),
                            });
                            setDirty(true);
                          }}
                        />
                        {canEdit && (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            {(['polish', 'expand', 'shorten'] as const).map((action) => (
                              <button
                                key={action}
                                className="btn-plain text-xs"
                                disabled={pending || !ai.text || !s.content.trim()}
                                onClick={() => polish(s.key, action)}
                              >
                                {working && busy.endsWith(action) ? '处理中…' : AI_ACTION_LABEL[action]}
                              </button>
                            ))}
                            {!s.content.trim() && ai.text && <span className="text-[11px] text-slate-400">空段落先写两句，AI 才有东西可改</span>}
                            {!ai.text && <span className="text-[11px] text-amber-600">AI 未配置，按钮不可用</span>}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {canEdit && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button className="btn-primary" disabled={pending} onClick={() => save(false)}>
                  {busy === 'save' ? '保存中…' : '保存'}
                </button>
                <button className="btn-plain" disabled={pending} onClick={() => save(true)}>
                  存为新版本
                </button>
                <button className="btn-plain" onClick={showPreview}>
                  预览
                </button>
                <button
                  className="btn-plain"
                  onClick={() => downloadActivityFile(`/activities/${activityId}/plan/export`, '策划方案.doc').catch((e) => setMsg((e as Error).message))}
                >
                  导出 Word
                </button>
                <button className="btn-plain" onClick={() => setVersionsOpen(true)}>
                  历史版本（{bundle.versions.length}）
                </button>
              </div>
            )}
            {msg && <p className="mt-2 text-sm text-ct-700">{msg}</p>}
          </div>
        </div>

        {/* 右栏 */}
        <div className="space-y-4">
          <div className="card">
            <div className="text-sm font-medium text-slate-700">当前版本</div>
            {plan ? (
              <dl className="mt-2 space-y-1.5 text-sm">
                <div className="flex justify-between">
                  <dt className="text-slate-500">版本</dt>
                  <dd className="text-slate-700">v{plan.version}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">更新时间</dt>
                  <dd className="text-slate-700">{fmtDateCN(plan.updated_at)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">模型</dt>
                  <dd className="max-w-[9rem] truncate text-slate-700">{plan.model || '—'}</dd>
                </div>
              </dl>
            ) : (
              <p className="mt-2 text-xs text-slate-400">还没有保存过方案。</p>
            )}
          </div>

          {bundle.sources.length > 0 && (
            <div className="card">
              <div className="text-sm font-medium text-slate-700">素材里能当依据的</div>
              <ul className="mt-2 space-y-1 text-xs text-slate-500">
                {bundle.sources.slice(0, 6).map((s) => (
                  <li key={s.asset_id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">{s.name}</span>
                    <span className={s.usable ? 'shrink-0 text-emerald-600' : 'shrink-0 text-slate-400'}>{s.usable ? '可读' : s.chars ? '文字少' : '未解析'}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      {dictateOpen && (
        <Modal title="口述思路" onClose={() => setDictateOpen(false)}>
          <p className="text-xs leading-5 text-slate-400">
            想到哪写到哪：为什么办、请谁讲、请谁来、卡在哪一步。AI 会按七段归类，缺的地方标注待确认。
          </p>
          <textarea
            className="input mt-2 h-40"
            value={dictate}
            onChange={(e) => setDictate(e.target.value)}
            placeholder="例如：想办一场面向园区用工单位的灵活用工合规沙龙，30 家左右，请人社局劳动监察的同志讲政策，我们自己讲案例，上午半天，预算控制在 5000 以内……"
          />
          <div className="mt-3 flex justify-end gap-2">
            <button className="btn-plain" onClick={() => setDictateOpen(false)}>
              取消
            </button>
            <button
              className="btn-primary"
              disabled={!dictate.trim() || pending}
              onClick={async () => {
                setDictateOpen(false);
                await startJob('gen', () =>
                  activityApi(`/activities/${activityId}/plan/generate`, { method: 'POST', body: JSON.stringify({ dictate }) })
                );
              }}
            >
              生成方案
            </button>
          </div>
        </Modal>
      )}

      {pickFiles && (
        <PickSourcesModal
          activityId={activityId}
          candidates={bundle.sources}
          existing={plan?.sources || []}
          onClose={() => setPickFiles(false)}
          onAdd={addSources}
        />
      )}

      {versionsOpen && (
        <Modal title="历史版本" onClose={() => setVersionsOpen(false)}>
          {bundle.versions.length === 0 ? (
            <p className="text-sm text-slate-400">还没有版本记录。</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {bundle.versions.map((v) => (
                <li key={v.id} className="flex items-center justify-between py-2 text-sm">
                  <span className="min-w-0">
                    <span className="text-slate-700">v{v.version}</span>
                    <span className="ml-2 text-xs text-slate-400">{fmtDateCN(v.updated_at)}{v.model ? ` · ${v.model}` : ''}</span>
                    <span className="block truncate text-xs text-slate-400">{v.title}</span>
                  </span>
                  <button className="shrink-0 text-xs text-ct-700 hover:underline" onClick={() => restore(v.id)}>
                    回滚到这版
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-[11px] text-slate-400">回滚是把它复制成最新一版，中间版本不会被删掉。</p>
        </Modal>
      )}

      {preview !== null && (
        <Modal title="方案预览" onClose={() => setPreview(null)} wide>
          <div className="space-y-2">
            <p className="text-xs text-slate-400">预览的是已保存的版本；有未保存修改时先点保存。</p>
            <iframe title="方案预览" srcDoc={preview} className="h-[65vh] w-full rounded-lg border border-slate-200 bg-white" sandbox="allow-same-origin" />
          </div>
        </Modal>
      )}
    </div>
  );
}

function PickSourcesModal({
  activityId,
  candidates,
  existing,
  onClose,
  onAdd,
}: {
  activityId: number;
  candidates: PlanCandidate[];
  existing: { asset_id: number }[];
  onClose: () => void;
  onAdd: (ids: number[]) => Promise<void>;
}) {
  const [picked, setPicked] = useState<number[]>([]);
  const [uploading, setUploading] = useState(false);
  const [msg, setMsg] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const list = candidates;

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
    setMsg('');
    try {
      const ids: number[] = [];
      for (const f of Array.from(files)) {
        const r = await uploadActivityFile(activityId, f, { note: '活动策划依据' });
        ids.push(r.asset.id);
      }
      // 上传完直接加入依据，省一次点击
      await onAdd(ids);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setUploading(false);
    }
  }

  return (
    <Modal title="选择依据文件" onClose={onClose} wide>
      <div className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2">
        <span className="text-xs text-slate-500">支持 PDF / Word / TXT；扫描件用图片上传（需配视觉模型）</span>
        <input ref={inputRef} type="file" multiple accept=".pdf,.docx,.txt,.md,image/*" className="hidden" onChange={(e) => upload(e.target.files)} />
        <button className="btn-primary ml-auto text-xs" disabled={uploading} onClick={() => inputRef.current?.click()}>
          {uploading ? '上传中…' : '上传新文件'}
        </button>
      </div>
      {msg && <p className="mt-2 text-sm text-red-600">{msg}</p>}

      <div className="mt-3 max-h-72 overflow-y-auto">
        {list.length === 0 ? (
          <p className="text-sm text-slate-400">这场活动还没有文档类素材，直接上传就行。</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {list.map((c) => {
              const already = existing.some((e) => Number(e.asset_id) === c.asset_id);
              return (
                <li key={c.asset_id} className="flex items-center gap-2 py-2 text-sm">
                  <input
                    type="checkbox"
                    disabled={already}
                    checked={already || picked.includes(c.asset_id)}
                    onChange={(e) => setPicked(e.target.checked ? [...picked, c.asset_id] : picked.filter((x) => x !== c.asset_id))}
                  />
                  <span className="min-w-0 flex-1 truncate text-slate-700">{c.name}</span>
                  <span className="shrink-0 text-xs text-slate-400">{fmtSize(c.size)}</span>
                  <span className={`shrink-0 text-xs ${already ? 'text-emerald-600' : c.usable ? 'text-slate-400' : 'text-amber-600'}`}>
                    {already ? '已加入' : c.usable ? `${c.chars} 字` : c.chars ? '文字较少' : '未解析'}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="mt-3 flex justify-end gap-2 border-t border-slate-100 pt-3">
        <button className="btn-plain" onClick={onClose}>
          取消
        </button>
        <button className="btn-primary" disabled={!picked.length} onClick={() => onAdd(picked)}>
          加入依据（{picked.length}）
        </button>
      </div>
    </Modal>
  );
}
