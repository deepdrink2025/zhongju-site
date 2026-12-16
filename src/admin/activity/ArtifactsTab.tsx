import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { activityApi } from '../api';
import { ARTIFACT_KIND_LABELS, fmtDateCN } from '../activityTypes';
import type { ArtifactBrief, ArtifactKind, ActivityDetailData, JobRow } from '../activityTypes';

/** 页签内最多展示的条数，更多的去独立列表页看 */
const PREVIEW_COUNT = 3;

/** 生成物列表（整场总览/单日总结/时间轴宣传页/汇报台账/媒体文案共用） */
function ArtifactList({ items, onOpen }: { items: ArtifactBrief[]; onOpen: (id: number) => void }) {
  if (!items.length) return <p className="mt-2 text-xs text-slate-400">还没有生成过。</p>;
  return (
    <ul className="mt-2 space-y-2">
      {items.map((a) => (
        <li key={a.id}>
          <button
            className="flex w-full items-start justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-left hover:bg-slate-50"
            onClick={() => onOpen(a.id)}
          >
            <span className="min-w-0">
              <span className="block truncate text-sm text-slate-700">
                {a.title}
                {a.day_label && (
                  <span className="ml-1.5 inline-block rounded bg-ad-50 px-1.5 py-0.5 align-middle text-[10px] font-normal text-ad-700">
                    {a.day_label}
                  </span>
                )}
              </span>
              <span className="mt-0.5 block text-[11px] text-slate-400">
                v{a.version} · {fmtDateCN(a.created_at)}
                {a.model ? ` · ${a.model}` : ''}
              </span>
            </span>
            <span className={`badge shrink-0 ${a.status === 'published' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
              {a.status === 'published' ? '已发布' : '草稿'}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** 一类生成物卡片：说明 + 生成按钮 + 运行中提示 + 最近几条 + 查看全部入口 */
function ArtifactGroup({
  kind,
  activityId,
  title,
  desc,
  items,
  jobs,
  canEdit,
  busy,
  onGenerate,
  onOpen,
}: {
  kind: ArtifactKind;
  activityId: number;
  title: string;
  desc: string;
  items: ArtifactBrief[];
  jobs: JobRow[];
  canEdit: boolean;
  busy: boolean;
  onGenerate: (kind: ArtifactKind) => void;
  onOpen: (id: number) => void;
}) {
  const navigate = useNavigate();
  const running = jobs.filter((j) => j.kind === 'artifact_generate' && j.payload?.kind === kind);
  const generating = running.length > 0;
  return (
    <div className="card">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto">
          <div className="text-sm font-medium text-slate-700">{title}（{items.length}）</div>
          <div className="text-xs text-slate-400">{desc}</div>
        </div>
        {canEdit && (
          <button className="btn-primary shrink-0" disabled={busy || generating} onClick={() => onGenerate(kind)}>
            {busy ? '提交中…' : generating ? '生成中…' : '生成'}
          </button>
        )}
      </div>
      {generating && (
        <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
          {running.map((j) => (
            <div key={j.id}>
              正在生成{j.result?.step ? ` · ${j.result.step}` : j.status === 'queued' ? ' · 排队中' : ' · 运行中'}
            </div>
          ))}
        </div>
      )}
      <ArtifactList items={items.slice(0, PREVIEW_COUNT)} onOpen={onOpen} />
      {items.length > 0 && (
        <button
          className="mt-2 text-xs text-blue-700 hover:underline"
          onClick={() => navigate(`/admin/activities/${activityId}/artifacts-list?kind=${kind}`)}
        >
          查看全部 {items.length} 份 →
        </button>
      )}
    </div>
  );
}

export default function ArtifactsTab({
  data,
  reload,
  canEdit,
  onOpen,
}: {
  data: ActivityDetailData;
  reload: () => void;
  canEdit: boolean;
  onOpen: (id: number) => void;
}) {
  const { activity, artifacts, assets, days, jobs } = data;
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const daily = artifacts.filter((a) => a.kind === 'daily_summary');
  const overview = artifacts.filter((a) => a.kind === 'overview');
  const timeline = artifacts.filter((a) => a.kind === 'timeline_page');
  const gov = artifacts.filter((a) => a.kind === 'gov_report');
  const media = artifacts.filter((a) => a.kind === 'media_summary');
  const runningSummary = jobs.filter((j) => j.kind === 'summary_generate');
  const summaryGenerating = runningSummary.length > 0;

  // 多日活动：单日总结可指定生成哪一天，默认第一天；单日活动不显示选择框
  const [genDayId, setGenDayId] = useState<number | null>(days[0]?.id ?? null);
  const genDay = days.find((d) => d.id === genDayId) || days[0] || null;

  async function generate(dayId: number | null) {
    setBusy(true);
    setMsg('');
    try {
      await activityApi(`/activities/${activity.id}/summary`, { method: 'POST', body: JSON.stringify({ day_id: dayId }) });
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function generateNew(kind: ArtifactKind) {
    setBusy(true);
    setMsg('');
    try {
      await activityApi(`/activities/${activity.id}/artifacts/generate`, { method: 'POST', body: JSON.stringify({ kind }) });
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto">
            <div className="text-sm font-medium text-slate-700">生成总结</div>
            <div className="text-xs text-slate-400">整场总览和单日总结都会通读全部上传资料，素材说明和当日重点优先</div>
          </div>
          {canEdit && (
            <>
              <button className="btn-plain" disabled={busy || summaryGenerating || !assets.length} onClick={() => generate(null)}>
                {busy ? '提交中…' : summaryGenerating ? '生成中…' : '生成整场总览'}
              </button>
              {days.length > 1 && (
                <select
                  className="select w-40"
                  value={String(genDay?.id ?? '')}
                  disabled={busy || summaryGenerating}
                  onChange={(e) => setGenDayId(Number(e.target.value) || null)}
                >
                  {days.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label}
                    </option>
                  ))}
                </select>
              )}
              <button className="btn-primary" disabled={busy || summaryGenerating || !assets.length} onClick={() => generate(genDay?.id ?? null)}>
                {busy ? '提交中…' : summaryGenerating ? '生成中…' : days.length > 1 ? '生成所选天总结' : '生成单日总结'}
              </button>
            </>
          )}
          <button className="btn-plain" onClick={() => navigate(`/admin/activities/${activity.id}/artifacts-list`)}>
            全部生成物（{artifacts.length}）→
          </button>
        </div>
        {!assets.length && <p className="mt-2 text-xs text-amber-600">还没有素材，先上传再生成。</p>}
        {msg && <p className="mt-2 text-sm text-red-600">{msg}</p>}
        {runningSummary.length > 0 && (
          <div className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
            {runningSummary.map((j) => (
              <div key={j.id}>
                正在生成{j.result?.step ? ` · ${j.result.step}` : j.status === 'queued' ? ' · 排队中' : ' · 运行中'}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="card">
          <div className="flex flex-wrap items-center gap-2">
            <div className="mr-auto text-sm font-medium text-slate-700">整场总览（{overview.length}）</div>
            {overview.length > 0 && (
              <button className="text-xs text-blue-700 hover:underline" onClick={() => navigate(`/admin/activities/${activity.id}/artifacts-list?kind=overview`)}>
                查看全部 {overview.length} 份 →
              </button>
            )}
          </div>
          <ArtifactList items={overview.slice(0, PREVIEW_COUNT)} onOpen={onOpen} />
        </div>
        <div className="card">
          <div className="flex flex-wrap items-center gap-2">
            <div className="mr-auto text-sm font-medium text-slate-700">单日总结（{daily.length}）</div>
            {daily.length > 0 && (
              <button className="text-xs text-blue-700 hover:underline" onClick={() => navigate(`/admin/activities/${activity.id}/artifacts-list?kind=daily_summary`)}>
                查看全部 {daily.length} 份 →
              </button>
            )}
          </div>
          <ArtifactList items={daily.slice(0, PREVIEW_COUNT)} onOpen={onOpen} />
        </div>
      </div>

      <div className="card border-l-4 border-l-ad-500">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto">
            <div className="text-sm font-medium text-slate-700">对外宣传 · 生成</div>
            <div className="text-xs text-slate-400">时间轴会通盘使用全部资料。素材说明和手写的当日重点会优先当作参考，AI 再把重点单独标出</div>
          </div>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-4 xl:grid-cols-2">
          <ArtifactGroup
            kind="timeline_page"
            activityId={activity.id}
            title={ARTIFACT_KIND_LABELS.timeline_page}
            desc="根据全部上传资料整理。AI 标出有重点作用的环节并放大展示，照片和对得上的录音挂在对应环节旁，没被写到的资料仍会留在页面里"
            items={timeline}
            jobs={jobs}
            canEdit={canEdit}
            busy={busy}
            onGenerate={generateNew}
            onOpen={onOpen}
          />
          <ArtifactGroup
            kind="media_summary"
            activityId={activity.id}
            title={ARTIFACT_KIND_LABELS.media_summary}
            desc="通读全部上传资料后写总体通稿、朋友圈短版和微博短讯。素材说明和当日重点优先，按渠道复制取用"
            items={media}
            jobs={jobs}
            canEdit={canEdit}
            busy={busy}
            onGenerate={generateNew}
            onOpen={onOpen}
          />
        </div>
      </div>

      <ArtifactGroup
        kind="gov_report"
        activityId={activity.id}
        title={`政府汇报 · ${ARTIFACT_KIND_LABELS.gov_report}`}
        desc="通读全部上传资料后写正式总结，并附上花销台账里的真实数字。AI 只写叙述，不改金额"
        items={gov}
        jobs={jobs}
        canEdit={canEdit}
        busy={busy}
        onGenerate={generateNew}
        onOpen={onOpen}
      />
    </div>
  );
}
