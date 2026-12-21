import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { activityApi, downloadActivityFile, uploadActivityFile } from '../api';
import Modal from '../components/Modal';
import { fmtDateCN, fmtSize } from '../activityTypes';
import type { PlanBundle, PlanCandidate, PlanJobRow, PlanSection } from '../activityTypes';
import type { PlanDraft, usePlanDraft } from './planDraft';
import { samePlanDraft } from './planDraft';

interface Props {
  activityId: number;
  canEdit: boolean;
  local: ReturnType<typeof usePlanDraft>;
  reload: () => void;
  goTab: (tab: string) => void;
}

const EMPTY_DRAFT: PlanDraft = {
  title: '',
  body: '',
};

function planText(sections: PlanSection[] = []) {
  const article = sections.find((section) => section.key === 'article' && section.content.trim());
  if (article) return article.content;
  return sections.map((section) => section.content.trim()).filter(Boolean).join('\n\n');
}

function draftFrom(bundle: PlanBundle): PlanDraft {
  const plan = bundle.plan;
  return {
    base_revision: bundle.meta.draft_revision,
    title: plan?.title || '',
    body: planText(plan?.sections || []),
  };
}

const JOB_LABEL: Record<string, string> = {
  policy_extract: '提炼政策口径',
  plan_generate: '生成方案',
  plan_revise: '修改整篇',
  promo_generate: '生成对外文案',
};

export default function PlanTab({ activityId, canEdit, local, reload, goTab }: Props) {
  const [bundle, setBundle] = useState<PlanBundle | null>(null);
  const saved = useMemo(() => bundle ? draftFrom(bundle) : EMPTY_DRAFT, [bundle]);
  const dirty = canEdit && Boolean(local.draft);
  const draft = (canEdit && local.draft) || saved;
  const conflict = dirty && draft.base_revision !== saved.base_revision;

  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [submittedId, setSubmittedId] = useState<number | null>(null);
  const [busy, setBusy] = useState('');
  const [pickFiles, setPickFiles] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [dictateOpen, setDictateOpen] = useState(false);
  const [dictate, setDictate] = useState('');
  const [revision, setRevision] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [staffDraft, setStaffDraft] = useState('');
  const [staffSaving, setStaffSaving] = useState(false);
  const staffDirtyRef = useRef(false);

  function edit(change: Partial<PlanDraft>) {
    const next = { ...draft, ...change };
    local.update(samePlanDraft(next, saved) ? null : next);
    setMsg('');
  }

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
    void load();
  }, [load]);

  const runningJob = useMemo<PlanJobRow | null>(() => {
    if (!bundle) return null;
    return bundle.jobs.find((j) => j.status === 'queued' || j.status === 'running') || null;
  }, [bundle]);

  // 后台任务只刷新服务器版本，不能清除本地未提交的修改。
  useEffect(() => {
    const jobId = submittedId ?? runningJob?.id;
    if (!jobId) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const r = await activityApi<PlanJobRow & { result?: Record<string, unknown> }>(`/activities/${activityId}/plan/jobs/${jobId}`);
        if (cancelled) return;
        if (r.status === 'done') {
          const fresh = await load();
          if (cancelled) return;
          if (fresh && ['plan_generate', 'plan_revise'].includes(r.kind)) {
            reload();
          }
          setSubmittedId(null);
          applyJobResult(r);
          setBusy('');
        } else if (r.status === 'failed') {
          setSubmittedId(null);
          setMsg(`${JOB_LABEL[r.kind] || '任务'}失败：${r.error || '未知原因'}`);
          setBusy('');
          await load();
        }
      } catch {
        /* 轮询失败下一轮再来 */
      }
    }, 1800);
    return () => { cancelled = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submittedId, runningJob?.id, activityId]);

  function applyJobResult(job: PlanJobRow) {
    if (job.kind === 'plan_generate') {
      setMsg(`${job.result?.fallback ? '已使用活动资料生成骨架' : '已生成方案'}，已保存到 v${job.result?.version}`);
    }
    if (job.kind === 'plan_revise') {
      setRevision('');
      setMsg(`已按意见修改并保存到 v${job.result?.version}`);
    }
  }

  async function refreshAfterJob() {
    local.update(null);
    await load();
    reload();
  }

  async function startJob(label: string, fn: () => Promise<{ job_id: number }>) {
    setBusy(label);
    setMsg('');
    try {
      if (label === 'gen' && dirty) {
        if (!draft.body.trim()) throw new Error('草稿正文为空。请先填写正文，或放弃草稿后再生成方案。');
        await activityApi(`/activities/${activityId}/plan/version`, { method: 'POST', body: JSON.stringify(draft) });
        local.update(null);
        await load();
      }
      const { job_id } = await fn();
      // 修改任务入队前，服务端已将提交的原稿保存为快照。
      if (label === 'revise') local.update(null);
      setSubmittedId(job_id);
      const fresh = await load();
      // 首次添加依据会创建空稿。沿用编辑框中的未保存正文，只更新该空稿的修订标识。
      if (dirty && !conflict && fresh && !bundle?.plan && !fresh.plan?.sections.length && label === 'source') {
        local.update({ ...draft, base_revision: fresh.meta.draft_revision });
      }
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
        body: JSON.stringify(draft),
      });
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

  async function deletePolicyFile(assetId: number, name: string) {
    if (!window.confirm(`删除「${name}」？它会从政策依据列表和这场活动的素材里去掉。`)) return false;
    try {
      await activityApi(`/assets/${assetId}`, { method: 'DELETE' });
      await load();
      return true;
    } catch (e) {
      setMsg((e as Error).message);
      return false;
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

  async function revisePlan() {
    const instruction = revision.trim();
    if (!instruction) {
      setMsg('请先写下要怎么改整篇方案');
      return;
    }
    if (!draft.body.trim()) {
      setMsg('还没有方案正文，先生成一版再改');
      return;
    }
    await startJob('revise', () =>
      activityApi(`/activities/${activityId}/plan/revise`, {
        method: 'POST',
        body: JSON.stringify({ instruction, ...draft }),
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
  const filled = draft.body.trim().length;
  const usableSources = bundle.sources.filter((s) => s.usable);
  const pending = Boolean(busy || runningJob || submittedId);
  const limit = bundle.meta.body_limit ?? 20000;
  const tooLong = filled > limit;

  return (
    <div className="space-y-4">
      {!ai.text && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          这台机器还没配 AI（文本 {ai.text ? '已启用' : '未配置'} / 图片 {ai.vision ? '已启用' : '未配置'}）。
          方案仍可手改、保存和导出；「AI 生成 / 按意见修改整篇」要等服务端补上 <code className="rounded bg-white px-1">AI_API_KEY</code> 才会出内容。
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          {/* 生成入口：放最顶上，窄屏也不用往下滚 */}
          <div className="card">
            <div className="flex flex-wrap items-center gap-2">
              <div className="mr-auto">
                <div className="text-sm font-medium text-slate-700">生成方案</div>
                <div className="text-xs text-slate-400">AI 会按这场活动写成一整篇方案。已有内容时自动开新版本，不覆盖旧稿</div>
              </div>
              <button
                className="btn-primary"
                disabled={!canEdit || pending || conflict || tooLong || staffSaving}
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
              <button className="btn-plain" disabled={!canEdit || pending || conflict} onClick={() => setDictateOpen(true)}>
                口述思路
              </button>
              <button className="btn-plain" onClick={() => goTab('promos')}>
                对外文案 →
              </button>
            </div>

            <div className="mt-3">
              <label className="label">
                参与人员名单
                <span className="ml-1 font-normal text-slate-400">姓名用顿号分隔，无需系统账号。请核对生成的分工。</span>
              </label>
              <div className="flex gap-2">
                <input
                  className="input flex-1"
                  value={staffDraft}
                  disabled={!canEdit || pending || staffSaving}
                  placeholder="例：张伟、李娜、王芳"
                  onChange={(e) => {
                    setStaffDraft(e.target.value);
                    staffDirtyRef.current = true;
                  }}
                  onBlur={() => saveStaff(staffDraft)}
                />
                <button
                  className="btn-plain shrink-0"
                  disabled={!canEdit || pending || staffSaving || staffDraft === (bundle.meta.staff_names || '')}
                  onClick={() => saveStaff(staffDraft)}
                >
                  {staffSaving ? '保存中…' : '保存名单'}
                </button>
              </div>
            </div>

            {pending && (
              <p className="mt-2 text-xs text-ad-700">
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
                  <button className="btn-plain" disabled={pending} onClick={() => setPickFiles(true)}>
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
                        <button
                          type="button"
                          className="text-slate-400 hover:text-red-600"
                          disabled={pending}
                          onClick={() => void deletePolicyFile(s.asset_id, s.name)}
                        >
                          删除
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            ) : (
              <p className="mt-2 text-xs text-slate-400">还没有依据文件。没有也能写方案，AI 会按活动说明决定正文里写什么。</p>
            )}

            {plan?.digest?.points?.length ? (
              <div className="mt-3 rounded-lg bg-ad-50/60 px-3 py-2">
                <div className="text-xs font-medium text-ad-700">已提炼 {plan.digest.points.length} 条口径</div>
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
                  {filled ? `全文 ${filled} 字` : '生成后整篇显示'}
                  {plan ? ` · v${plan.version}` : ' · 尚未保存版本'}
                </div>
              </div>
            </div>

            {dirty && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                <span role="status">
                  {conflict ? '服务器上的方案已有更新。请将草稿存为新版本，或放弃草稿查看最新方案。'
                    : local.persisted ? '草稿暂存在当前标签页，关闭前请保存到服务器。'
                    : '浏览器无法暂存草稿，刷新或离开前请先保存。'}
                </span>
                <button className="btn-plain" disabled={pending} onClick={() => {
                  if (window.confirm('放弃本地草稿并重新加载服务器上的方案？')) {
                    local.update(null);
                    setMsg('');
                    void load();
                  }
                }}>放弃草稿</button>
              </div>
            )}
            <div className="mt-3">
              <label className="label">方案标题</label>
              <input
                className="input"
                value={draft.title}
                disabled={!canEdit || pending}
                placeholder="不填就默认用活动名称"
                onChange={(e) => edit({ title: e.target.value })}
              />
            </div>

            <textarea
              className="input mt-3 min-h-96 font-normal leading-7"
              value={draft.body}
              disabled={!canEdit || pending}
              placeholder="生成后，方案会整篇出现在这里。也可以直接写。"
              onChange={(e) => edit({ body: e.target.value })}
            />

            {tooLong && <p role="alert" className="text-sm text-red-600">正文超过 {limit} 字，请缩短后再保存或修改。</p>}
            {canEdit && filled > 0 && (
              <div className="mt-3">
                <label className="label">对整篇的修改意见</label>
                <textarea
                  className="input min-h-24"
                  value={revision}
                  disabled={pending}
                  placeholder="例如：这是内部培训，去掉预算和风险预案；议程改成下午两点开始；分工只保留名单里的三个人。"
                  onChange={(e) => setRevision(e.target.value)}
                />
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button className="btn-primary" disabled={pending || conflict || staffSaving || tooLong || !ai.text || !revision.trim()} onClick={() => void revisePlan()}>
                    {busy === 'revise' || runningJob?.kind === 'plan_revise' ? '正在修改整篇…' : '按意见修改整篇'}
                  </button>
                  {!ai.text && <span className="text-xs text-amber-600">AI 未配置，暂时不能修改整篇</span>}
                </div>
              </div>
            )}

            {canEdit && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button className="btn-primary" disabled={pending || conflict || tooLong} onClick={() => save(false)}>
                  {busy === 'save' ? '保存中…' : '保存'}
                </button>
                <button className="btn-plain" disabled={pending || tooLong} onClick={() => save(true)}>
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
                <button className="btn-plain" disabled={pending} onClick={() => setVersionsOpen(true)}>
                  历史版本（{bundle.versions.length}）
                </button>
              </div>
            )}
            {msg && <p className="mt-2 text-sm text-ad-700">{msg}</p>}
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
            想到哪写到哪：为什么办、请谁讲、请谁来、卡在哪一步。AI 会写成一整篇方案。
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
          onDelete={deletePolicyFile}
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
                  <button className="shrink-0 text-xs text-blue-700 hover:underline" onClick={() => restore(v.id)}>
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
  onDelete,
}: {
  activityId: number;
  candidates: PlanCandidate[];
  existing: { asset_id: number }[];
  onClose: () => void;
  onAdd: (ids: number[]) => Promise<void>;
  onDelete: (assetId: number, name: string) => Promise<boolean>;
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
        <span className="text-xs text-slate-500">支持 PDF / Word / TXT。扫描版 PDF 不用改文件，会按页交给视觉模型识别。</span>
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
                  <button
                    type="button"
                    className="shrink-0 text-xs text-slate-400 hover:text-red-600"
                    onClick={async () => {
                      if (await onDelete(c.asset_id, c.name)) setPicked((ids) => ids.filter((id) => id !== c.asset_id));
                    }}
                  >
                    删除
                  </button>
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
