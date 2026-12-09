import { useCallback, useEffect, useRef, useState } from 'react';
import { activityApi, needsSensitiveConfirm } from '../api';
import Modal from '../components/Modal';
import type { PlanBundle, PlanJobRow } from '../activityTypes';

/** 对外文案草稿：三项短文案 + 结构化的公众号正式文案 */
export interface PromosDraft {
  moment: string;
  article: string;
  article_full: { title: string; paragraphs: string[] };
  signup: string;
}

export const EMPTY_PROMOS: PromosDraft = { moment: '', article: '', article_full: { title: '', paragraphs: [] }, signup: '' };

function toArticleFull(v: unknown): { title: string; paragraphs: string[] } {
  if (v && typeof v === 'object') {
    const o = v as { title?: string; paragraphs?: unknown };
    return { title: String(o.title || ''), paragraphs: Array.isArray(o.paragraphs) ? o.paragraphs.map(String) : [] };
  }
  const text = String(v || '').trim();
  if (!text) return { title: '', paragraphs: [] };
  const blocks = text.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  const title = blocks.length >= 2 && blocks[0].length <= 40 ? blocks[0] : '';
  return { title, paragraphs: title ? blocks.slice(1) : blocks };
}

function draftFromPlan(plan: PlanBundle['plan']): PromosDraft {
  const p = plan?.promos || {};
  return {
    moment: String(p.moment || ''),
    article: String(p.article || ''),
    article_full: toArticleFull(p.article_full),
    signup: String(p.signup || ''),
  };
}

const JOB_LABEL: Record<string, string> = { promo_generate: '生成对外文案' };

/** 公众号文案预览页：本地拼 HTML，转义后进 iframe srcDoc（和策划预览同一体验） */
function articlePreviewHtml(af: { title: string; paragraphs: string[] }) {
  const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = af.paragraphs
    .filter((t) => t.trim())
    .map((t) => `<p style="text-indent:2em;margin:0 0 14px;">${esc(t)}</p>`)
    .join('');
  return (
    `<!DOCTYPE html><html><head><meta charset="utf-8"><style>` +
    `body{font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#333;max-width:680px;margin:32px auto;padding:0 24px;line-height:1.9;font-size:16px;}` +
    `h1{font-size:22px;line-height:1.5;margin:0 0 20px;}</style></head><body>` +
    (af.title ? `<h1>${esc(af.title)}</h1>` : '') +
    (body || '<p style="color:#999;">还没有正文段落</p>') +
    `</body></html>`
  );
}

interface Props {
  activityId: number;
  canEdit: boolean;
  reload: () => void;
  /** 草稿放在外壳层：切页签不丢未保存内容；null 表示还没从服务端初始化过 */
  draft: PromosDraft | null;
  setDraft: (d: PromosDraft) => void;
  goTab: (tab: string) => void;
}

export default function PromosTab({ activityId, canEdit, reload, draft, setDraft, goTab }: Props) {
  const [bundle, setBundle] = useState<PlanBundle | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState<Record<number, boolean>>({});
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  // AI 调整：block 为 null 表示弹窗关闭；调整基于前端当前草稿，结果合并回草稿（保存才落库）
  const [revBlock, setRevBlock] = useState<string | null>(null);
  const [revInstruction, setRevInstruction] = useState('');
  const [revJobId, setRevJobId] = useState<number | null>(null);
  const [revStep, setRevStep] = useState('');

  /**
   * init=true：仅挂载且草稿还没初始化时，用服务端 plan 打底；
   * init=false：只刷新 bundle（任务列表等），绝不碰草稿——
   * 以前生成完成后调 load()，闭包里的 draft 还是首屏的 null，
   * 会把刚合并进来的 AI 文案覆盖成空（表现为"已生成但内容空白"）。
   */
  const load = useCallback(
    async (init = false) => {
      try {
        const b = await activityApi<PlanBundle>(`/activities/${activityId}/plan`);
        setBundle(b);
        setError('');
        if (init) setDraft(draftFromPlan(b.plan));
        return b;
      } catch (e) {
        setError((e as Error).message);
        return null;
      }
    },
    [activityId]
  );

  useEffect(() => {
    load(draft === null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  // 首次拿到文案时展开：第一个空段（照策划页的习惯）
  const initOpenRef = useRef(false);
  useEffect(() => {
    if (initOpenRef.current || !bundle || !draft) return;
    initOpenRef.current = true;
    const firstEmpty = draft.article_full.paragraphs.findIndex((t) => !t.trim());
    if (firstEmpty >= 0) setOpen({ [firstEmpty]: true });
  }, [bundle, draft]);

  const runningJob = useRef<PlanJobRow | null>(null);
  if (bundle) {
    runningJob.current = bundle.jobs.find((j) => j.kind === 'promo_generate' && (j.status === 'queued' || j.status === 'running')) || null;
  }
  const pendingJob = runningJob.current;

  // 有生成任务在跑就轮询；文案是即时结果不落库，完成后合并进草稿
  useEffect(() => {
    if (!pendingJob) return;
    const jobId = pendingJob.id;
    const timer = setInterval(async () => {
      try {
        const r = await activityApi<PlanJobRow & { result?: { promos?: Partial<PromosDraft> } }>(`/activities/${activityId}/plan/jobs/${jobId}`);
        if (r.status === 'done') {
          const base = draft || EMPTY_PROMOS;
          const gen = r.result?.promos || {};
          setDraft({
            moment: String(gen.moment ?? base.moment ?? ''),
            article: String(gen.article ?? base.article ?? ''),
            article_full: toArticleFull(gen.article_full ?? base.article_full),
            signup: String(gen.signup ?? base.signup ?? ''),
          });
          setMsg('四份文案已生成，确认后点保存');
          setBusy('');
          await load(false);
          reload();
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
  }, [pendingJob?.id, activityId]);

  // 调整任务轮询必须放在提前返回之前，否则加载完成后会多出一个 Hook
  useEffect(() => {
    if (revJobId == null) return;
    const jobId = revJobId;
    const timer = setInterval(async () => {
      try {
        const r = await activityApi<PlanJobRow & { result?: { block?: string; value?: unknown } }>(
          `/activities/${activityId}/plan/jobs/${jobId}`
        );
        if (r.status === 'done') {
          const block = r.result?.block;
          const value = r.result?.value;
          if (draft && block && value != null) {
            if (block === 'article_full') {
              const v = value as { title?: string; paragraphs?: string[] };
              setDraft({ ...draft, article_full: { title: String(v.title || ''), paragraphs: Array.isArray(v.paragraphs) ? v.paragraphs.map(String) : [] } });
            } else {
              setDraft({ ...draft, [block]: String(value) });
            }
          }
          setMsg('调整完成，已合并进草稿（记得点保存）');
          setRevJobId(null);
          setRevStep('');
          setRevBlock(null);
          setRevInstruction('');
        } else if (r.status === 'failed') {
          setMsg(`调整失败：${r.error || '请稍后重试'}`);
          setRevJobId(null);
          setRevStep('');
        } else {
          setRevStep(r.result && typeof r.result === 'object' && (r.result as { step?: string }).step ? String((r.result as { step?: string }).step) : '处理中…');
        }
      } catch {
        /* 轮询失败下一轮再来 */
      }
    }, 2000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revJobId, activityId]);

  if (error) return <div className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">{error}</div>;
  if (!bundle || draft === null) return <div className="text-sm text-slate-400">加载中…</div>;

  const ai = bundle.meta.ai;
  const plan = bundle.plan;
  const filled = (plan?.sections || []).filter((s) => s.content.trim()).length;
  const pending = Boolean(busy) || Boolean(pendingJob);
  const dirty = plan ? JSON.stringify(draft) !== JSON.stringify(draftFromPlan(plan)) : true;
  const af = draft.article_full;

  const setShort = (key: 'moment' | 'article' | 'signup', value: string) => setDraft({ ...draft, [key]: value });

  async function generate() {
    setBusy('promo');
    setMsg('');
    try {
      await activityApi(`/activities/${activityId}/plan/promos`, { method: 'POST' });
      await load();
    } catch (e) {
      setMsg((e as Error).message);
      setBusy('');
    }
  }

  /** AI 调整提交：基于当前草稿的指定块，后端产出后前端合并回草稿 */
  async function submitRevise() {
    if (!revBlock || !revInstruction.trim() || !draft) return;
    setMsg('');
    try {
      const r = await activityApi<{ job_id: number }>(`/activities/${activityId}/plan/promos/revise`, {
        method: 'POST',
        body: JSON.stringify({ block: revBlock, instruction: revInstruction.trim(), base: draft }),
      });
      setRevJobId(r.job_id);
      setRevStep('排队中…');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function save(confirmSensitive = false) {
    setBusy('save');
    setMsg('');
    try {
      await activityApi(`/activities/${activityId}/plan`, {
        method: 'POST',
        body: JSON.stringify({
          title: plan?.title || '',
          sections: plan?.sections || [],
          promos: draft,
          confirm_sensitive: confirmSensitive,
        }),
      });
      await load();
      reload();
      setMsg('文案已保存');
    } catch (e) {
      if (!confirmSensitive && needsSensitiveConfirm(e) && window.confirm((e as Error).message)) {
        setBusy('');
        await save(true);
        return;
      }
      setMsg((e as Error).message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="space-y-4">
      {!ai.text && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          服务端还没配 AI（文本 {ai.text ? '已启用' : '未配置'}）。手写和保存不受影响，「AI 生成」要等配好 <code className="rounded bg-white px-1">AI_API_KEY</code> 才会出内容。
        </div>
      )}

      {/* 顶部：生成与保存 */}
      <div className="card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto">
            <div className="text-sm font-medium text-slate-700">对外文案</div>
            <div className="text-xs text-slate-400">
              {plan ? `依据当前方案 v${plan.version}` : '还没有方案'}
              {plan ? `（${filled}/7 段已填）` : ''}
              {dirty ? ' · 有未保存修改' : ''}
            </div>
          </div>
          {canEdit && (
            <button className="btn-primary" disabled={pending || !ai.text || filled === 0} onClick={generate}>
              {busy === 'promo' || pendingJob ? '生成中…' : filled === 0 || !plan ? '方案还没写，先生成不了' : plan.model ? `依据方案 v${plan.version} 重新生成四份` : '生成四份文案'}
            </button>
          )}
          {canEdit && (
            <button className="btn-plain" disabled={busy === 'save'} onClick={() => save()}>
              {busy === 'save' ? '保存中…' : '保存'}
            </button>
          )}
        </div>
        {filled === 0 && canEdit && (
          <p className="mt-2 text-xs text-slate-400">
            文案是从方案派生的——先去
            <button className="mx-1 text-ct-700 underline-offset-2 hover:underline" onClick={() => goTab('plan')}>
              「策划」
            </button>
            把七段写出来（至少写一段），再回来生成。
          </p>
        )}
        {pendingJob && (
          <p className="mt-2 text-xs text-ct-700">
            正在生成四份文案…
            {pendingJob.result?.step ? ` ${String(pendingJob.result.step)}` : ''}
          </p>
        )}
        {msg && <p className="mt-2 text-sm text-ct-700">{msg}</p>}
      </div>

      {/* 三项短文案 */}
      <div className="card">
        <div className="text-sm font-medium text-slate-700">短文案</div>
        <div className="mt-3 space-y-3">
          {(
            [
              { key: 'moment', label: '朋友圈话术', hint: '100 字内，口语，带时间地点和报名方式' },
              { key: 'article', label: '公众号摘要', hint: '200 字内，一句标题加一段摘要' },
              { key: 'signup', label: '报名页介绍', hint: '150 字内，说清谁该来、来了能拿到什么' },
            ] as const
          ).map((p) => (
            <div key={p.key}>
              <div className="flex items-center">
                <label className="label flex-1">
                  {p.label}
                  <span className="ml-1 font-normal text-slate-300">{p.hint}</span>
                </label>
                {canEdit && ai.text && draft[p.key].trim() && (
                  <button
                    className="text-xs text-ct-700 hover:underline"
                    disabled={revJobId != null}
                    onClick={() => {
                      setRevBlock(p.key);
                      setRevInstruction('');
                      setMsg('');
                    }}
                  >
                    AI 调整
                  </button>
                )}
              </div>
              <textarea className="input h-24" value={draft[p.key]} disabled={!canEdit} onChange={(e) => setShort(p.key, e.target.value)} />
            </div>
          ))}
        </div>
      </div>

      {/* 公众号正式文案：策划同款折叠列表 */}
      <div className="card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto">
            <div className="text-sm font-medium text-slate-700">公众号正式文案</div>
            <div className="text-xs text-slate-400">{af.paragraphs.filter((t) => t.trim()).length} 段正文 · 一句标题，可直接排版发布</div>
          </div>
          <button className="btn-plain text-xs" onClick={() => setOpen(Object.fromEntries(af.paragraphs.map((_, i) => [i, true])))}>
            全部展开
          </button>
          <button className="btn-plain text-xs" onClick={() => setOpen({})}>
            全部收起
          </button>
          <button
            className="btn-plain text-xs"
            disabled={!af.title.trim() && !af.paragraphs.some((t) => t.trim())}
            onClick={() => setPreviewHtml(articlePreviewHtml(af))}
          >
            预览
          </button>
          {canEdit && ai.text && (af.title.trim() || af.paragraphs.some((t) => t.trim())) && (
            <button
              className="text-xs text-ct-700 hover:underline"
              disabled={revJobId != null}
              onClick={() => {
                setRevBlock('article_full');
                setRevInstruction('');
                setMsg('');
              }}
            >
              AI 调整
            </button>
          )}
        </div>

        <div className="mt-3">
          <label className="label">文章标题</label>
          <input
            className="input"
            value={af.title}
            disabled={!canEdit}
            placeholder="不超过 25 字"
            onChange={(e) => setDraft({ ...draft, article_full: { ...af, title: e.target.value } })}
          />
        </div>

        <div className="mt-3 divide-y divide-slate-100 rounded-xl border border-slate-200">
          {af.paragraphs.map((t, i) => {
            const isOpen = Boolean(open[i]);
            return (
              <div key={i}>
                <button className="flex w-full items-center gap-2 px-3 py-2.5 text-left" onClick={() => setOpen({ ...open, [i]: !isOpen })}>
                  <span className="w-5 shrink-0 text-xs text-slate-400">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-slate-400">{t.trim() ? t.replace(/\s+/g, ' ').slice(0, 46) : '待填写：这一段讲什么'}</span>
                  <span className="shrink-0 text-[11px] tabular-nums text-slate-300">{t.length || ''}</span>
                  <span className="shrink-0 text-xs text-slate-400">{isOpen ? '收起' : '展开'}</span>
                </button>
                {isOpen && (
                  <div className="px-3 pb-3">
                    <textarea
                      className="input h-40 font-normal leading-6"
                      value={t}
                      disabled={!canEdit}
                      onChange={(e) =>
                        setDraft({ ...draft, article_full: { ...af, paragraphs: af.paragraphs.map((x, j) => (j === i ? e.target.value : x)) } })
                      }
                    />
                    {canEdit && (
                      <div className="mt-2">
                        <button
                          className="text-xs text-slate-400 hover:text-red-500"
                          onClick={() => setDraft({ ...draft, article_full: { ...af, paragraphs: af.paragraphs.filter((_, j) => j !== i) } })}
                        >
                          删除本段
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {af.paragraphs.length === 0 && <p className="px-3 py-4 text-xs text-slate-400">还没有段落，点下面"加一段"开始写。</p>}
        </div>
        {canEdit && (
          <button
            className="btn-plain mt-2 w-full border-dashed text-xs"
            onClick={() => {
              const i = af.paragraphs.length;
              setDraft({ ...draft, article_full: { ...af, paragraphs: [...af.paragraphs, ''] } });
              setOpen({ ...open, [i]: true });
            }}
          >
            ＋ 加一段
          </button>
        )}
      </div>

      {previewHtml && (
        <Modal title="公众号文案预览" wide onClose={() => setPreviewHtml(null)}>
          <iframe srcDoc={previewHtml} title="公众号文案预览" className="h-[70vh] w-full rounded-lg border border-slate-200" />
        </Modal>
      )}

      {revBlock && (
        <Modal
          title={`AI 调整 · ${{ moment: '朋友圈话术', article: '公众号摘要', article_full: '公众号正式文案', signup: '报名页介绍' }[revBlock] || '文案'}`}
          onClose={() => {
            if (revJobId == null) setRevBlock(null);
          }}
        >
          {revJobId != null ? (
            <p className="flex items-center gap-2 py-4 text-sm text-ct-700">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-ct-600 border-t-transparent" />
              {revStep || '处理中…'}（完成后自动合并进草稿）
            </p>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-slate-400">基于当前草稿的这一块按指令修改，其他块不受影响；完成后可继续手改，点「保存」才落库。</p>
              <textarea
                className="input h-24"
                value={revInstruction}
                placeholder="例如：语气更正式 / 突出补贴政策 / 换个开头"
                maxLength={500}
                onChange={(e) => setRevInstruction(e.target.value)}
              />
              <div className="flex justify-end">
                <button className="btn-primary" disabled={!revInstruction.trim()} onClick={submitRevise}>
                  提交调整
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
