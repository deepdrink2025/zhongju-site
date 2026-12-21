import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { activityApi } from '../api';
import { STATUS_CLASS, STATUS_LABELS, fmtDayRange } from '../activityTypes';
import type { ActivityDetailData, Asset } from '../activityTypes';
import { ACTIVITY_TABS, normalizeTab } from '../activity/tabs';
import OverviewTab from '../activity/OverviewTab';
import PlanTab from '../activity/PlanTab';
import { usePlanDraft } from '../activity/planDraft';
import { useAuth } from '../auth';
import PromosTab from '../activity/PromosTab';
import type { PromosDraft } from '../activity/PromosTab';
import ScheduleTab from '../activity/ScheduleTab';
import AssetsTab from '../activity/AssetsTab';
import SignupTab from '../activity/SignupTab';
import ArtifactsTab from '../activity/ArtifactsTab';
import ExpensesTab from '../activity/ExpensesTab';
import SettingsTab from '../activity/SettingsTab';
import AssetPreviewModal from '../activity/AssetPreviewModal';
import ArtifactModal from '../activity/ArtifactModal';

export default function ActivityDetailPage() {
  const { id, tab } = useParams();
  const navigate = useNavigate();
  const activityId = Number(id);
  const active = normalizeTab(tab);
  const { user } = useAuth();
  const planDraft = usePlanDraft(user!.id, activityId);

  const [data, setData] = useState<ActivityDetailData | null>(null);
  const [error, setError] = useState('');
  const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
  const [openArtifact, setOpenArtifact] = useState<number | null>(null);
  // 从日程页点"上传到这天"时，把日期带进素材页的筛选；日程页的选中日期也放这里，切页签不丢
  const [focusDay, setFocusDay] = useState<number>(0);
  // 对外文案草稿放外壳层：策划/对外文案两个页签间切换不丢未保存内容；null 表示未初始化
  const [promosDraft, setPromosDraft] = useState<PromosDraft | null>(null);

  const request = useRef(0);
  const load = useCallback(async () => {
    const seq = ++request.current;
    try {
      const d = await activityApi<ActivityDetailData>(`/activities/${activityId}`);
      if (seq !== request.current) return;
      setData(d);
      setError('');
    } catch (e) {
      if (seq === request.current) setError((e as Error).message);
    }
  }, [activityId]);

  useEffect(() => {
    load();
  }, [load]);

  // 切活动时把预览状态清掉，避免串场
  useEffect(() => {
    setPreviewAsset(null);
    setOpenArtifact(null);
    setPromosDraft(null);
  }, [activityId]);

  const busy = useMemo(() => {
    if (!data) return false;
    return (
      data.jobs.some((j) => j.status === 'queued' || j.status === 'running') ||
      data.assets.some((a) => a.status === 'uploaded' || a.status === 'processing')
    );
  }, [data]);

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [busy, load]);

  const goTab = useCallback(
    (next: string, dayId?: number) => {
      if (dayId) setFocusDay(dayId);
      navigate(next === 'overview' ? `/admin/activities/${activityId}` : `/admin/activities/${activityId}/${next}`);
    },
    [navigate, activityId]
  );

  if (error) return <div className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">{error}</div>;
  if (!data || data.activity.id !== activityId) return <div className="text-sm text-slate-400">加载中…</div>;

  const { activity, signup, assets, artifacts, expenses } = data;
  const canEdit = activity.role !== 'viewer';

  const badgeOf = (key?: string) => {
    if (key === 'assets') return assets.length || '';
    if (key === 'artifacts') return artifacts.length || '';
    if (key === 'expenses') return expenses.length || '';
    if (key === 'signup') return signup ? `${signup.used}${signup.capacity != null ? `/${signup.capacity}` : ''}` : '';
    return '';
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/admin/activities" className="text-sm text-slate-500 hover:text-slate-700"
          onClick={event => {
            if (canEdit && planDraft.draft && !window.confirm('策划方案尚未保存到服务器。确认离开活动详情？')) event.preventDefault();
          }}>
          ← 活动列表
        </Link>
        <span className={`badge ${STATUS_CLASS[activity.status]}`}>{STATUS_LABELS[activity.status]}</span>
        <span className="text-xs text-slate-400">
          {fmtDayRange(activity.activity_date, activity.end_date)}
          {activity.location ? ` · ${activity.location}` : ''}
          {` · 负责人 ${activity.owner_name || '—'}`}
        </span>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-slate-800">{activity.title}</h1>
          {activity.tags.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {activity.tags.map((t) => (
                <span key={t} className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
                  {t}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button className="btn-plain" onClick={() => goTab('settings')}>
            设置
          </button>
        </div>
      </div>

      <div className="sticky top-0 z-10 -mx-1 overflow-x-auto border-b border-slate-200 bg-slate-50/95 px-1 backdrop-blur">
        <div className="flex min-w-max gap-1">
          {ACTIVITY_TABS.map((t) => {
            const isActive = t.key === active;
            const badge = badgeOf(t.badge);
            return (
              <button
                key={t.key}
                onClick={() => goTab(t.key)}
                className={[
                  'relative px-3 py-2.5 text-sm transition',
                  isActive ? 'font-medium text-blue-700' : 'text-slate-500 hover:text-slate-700',
                ].join(' ')}
              >
                {t.label}
                {t.key === 'plan' && canEdit && planDraft.draft && <span className="ml-1 text-xs text-amber-700">未保存</span>}
                {badge ? <span className="ml-1 text-[11px] tabular-nums text-slate-400">{badge}</span> : null}
                {isActive && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded bg-blue-600" />}
              </button>
            );
          })}
        </div>
      </div>

      {active === 'overview' && <OverviewTab data={data} goTab={goTab} />}
      {active === 'plan' && <PlanTab key={activityId} activityId={activityId} canEdit={canEdit} local={planDraft} reload={load} goTab={goTab} />}
      {active === 'promos' && (
        <PromosTab activityId={activityId} canEdit={canEdit} reload={load} draft={promosDraft} setDraft={setPromosDraft} goTab={goTab} />
      )}
      {active === 'schedule' && (
        <ScheduleTab
          data={data}
          reload={load}
          canEdit={canEdit}
          onPreview={setPreviewAsset}
          onOpenArtifact={setOpenArtifact}
          goTab={goTab}
          focusDay={focusDay}
          onSelectDay={setFocusDay}
        />
      )}
      {active === 'assets' && (
        <AssetsTab data={data} reload={load} canEdit={canEdit} onPreview={setPreviewAsset} initialDay={focusDay} />
      )}
      {active === 'signup' && <SignupTab data={data} reload={load} />}
      {active === 'artifacts' && <ArtifactsTab data={data} reload={load} canEdit={canEdit} onOpen={setOpenArtifact} />}
      {active === 'expenses' && <ExpensesTab data={data} reload={load} canEdit={canEdit} />}
      {active === 'settings' && <SettingsTab data={data} reload={load} goList={() => navigate('/admin/activities')} />}

      {previewAsset && <AssetPreviewModal asset={previewAsset} onClose={() => setPreviewAsset(null)} />}
      {openArtifact !== null && (
        <ArtifactModal artifactId={openArtifact} onClose={() => setOpenArtifact(null)} onChanged={load} canEdit={canEdit} />
      )}
    </div>
  );
}
