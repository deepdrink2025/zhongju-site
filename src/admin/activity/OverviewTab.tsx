import { Link } from 'react-router-dom';
import { fmtDateCN, fmtDayRange } from '../activityTypes';
import type { ActivityDetailData } from '../activityTypes';

interface Props {
  data: ActivityDetailData;
  goTab: (tab: string) => void;
}

function Metric({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: string }) {
  return (
    <div className="rounded-xl bg-slate-50 px-4 py-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className={`mt-1 text-xl font-semibold tabular-nums ${tone || 'text-slate-800'}`}>{value}</div>
      {hint && <div className="mt-0.5 text-[11px] text-slate-400">{hint}</div>}
    </div>
  );
}

export default function OverviewTab({ data, goTab }: Props) {
  const { activity, days, assets, artifacts, signup } = data;

  const dayCount = days.length;
  const signupValue = signup ? `${signup.used}${signup.capacity != null ? `/${signup.capacity}` : ''}` : activity.need_signup ? '—' : '未开启';
  const drafts = artifacts.filter((a) => a.status === 'draft').length;
  const emptyDays = days.filter((d) => !assets.some((a) => a.day_id === d.id)).length;

  const todos: { text: string; tab: string; done?: boolean }[] = [];
  if (!signup) todos.push({ text: '还没开报名入口', tab: 'signup' });
  if (assets.length === 0) todos.push({ text: '还没有上传素材', tab: 'assets' });
  else if (artifacts.length === 0) todos.push({ text: '素材已上传，还没有生成总结', tab: 'artifacts' });
  if (emptyDays > 0 && days.length > 1) todos.push({ text: `${emptyDays} 天还没有素材`, tab: 'schedule' });
  if (drafts > 0) todos.push({ text: `${drafts} 篇生成物还是草稿`, tab: 'artifacts' });

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Metric label="活动天数" value={`${dayCount || 1} 天`} hint={fmtDayRange(activity.activity_date, activity.end_date)} />
        <Metric label="素材" value={String(assets.length)} hint={assets.length ? '图片 / 音频 / 文档' : '还没有素材'} />
        <Metric
          label="报名"
          value={signupValue}
          hint={signup ? `${signup.entries} 条记录` : activity.need_signup ? '已开启，暂无报名' : '未开启报名'}
          tone={signup ? 'text-ad-700' : undefined}
        />
        <Metric label="生成物" value={String(artifacts.length)} hint={drafts ? `草稿 ${drafts} 篇` : artifacts.length ? '均已发布' : '还没有生成'} />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="card lg:col-span-2">
          <div className="text-sm font-medium text-slate-700">活动信息</div>
          <dl className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-slate-400">时间</dt>
              <dd className="mt-0.5 text-slate-700">{fmtDateCN(activity.activity_date)}{activity.end_date ? ` – ${fmtDateCN(activity.end_date)}` : ''}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-400">地点</dt>
              <dd className="mt-0.5 text-slate-700">{activity.location || '—'}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-400">主办</dt>
              <dd className="mt-0.5 text-slate-700">{activity.organizer || '—'}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-400">负责人</dt>
              <dd className="mt-0.5 text-slate-700">{activity.owner_name || '—'}</dd>
            </div>
          </dl>
          {activity.tags.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {activity.tags.map((t) => (
                <span key={t} className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
                  {t}
                </span>
              ))}
            </div>
          )}
          <div className="mt-4 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
            <span className="text-xs text-slate-400">活动说明：</span>
            {activity.ai_brief || '未填写。这段说明只喂给 AI 做总结和策划，不会出现在公开页。'}
          </div>
        </div>

        <div className="space-y-4">
          <div className="card">
            <div className="text-sm font-medium text-slate-700">下一步</div>
            {todos.length === 0 ? (
              <p className="mt-2 text-xs text-slate-400">该做的都做完了。</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {todos.map((t) => (
                  <li key={t.text}>
                    <button className="text-left text-sm text-blue-700 hover:underline" onClick={() => goTab(t.tab)}>
                      · {t.text}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-100 pt-3">
              <button className="btn-plain text-xs" onClick={() => goTab('plan')}>
                去策划
              </button>
              <button className="btn-plain text-xs" onClick={() => goTab('schedule')}>
                看日程
              </button>
            </div>
          </div>

          <div className="card">
            <div className="text-sm font-medium text-slate-700">最近生成物</div>
            {artifacts.length === 0 ? (
              <p className="mt-2 text-xs text-slate-400">还没有生成内容。</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {artifacts.slice(0, 4).map((a) => (
                  <li key={a.id}>
                    <button className="w-full text-left text-sm text-slate-700 hover:text-blue-700" onClick={() => goTab('artifacts')}>
                      <span className="block truncate">{a.title}</span>
                      <span className="text-[11px] text-slate-400">
                        {a.kind === 'overview' ? '整场总览' : '单日总结'} · v{a.version} · {fmtDateCN(a.created_at)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="flex items-center justify-between">
          <div className="text-sm font-medium text-slate-700">素材进度</div>
          <Link to="#" className="text-xs text-blue-700 hover:underline" onClick={(e) => { e.preventDefault(); goTab('assets'); }}>
            全部素材
          </Link>
        </div>
        <div className="mt-3 space-y-2">
          {days.slice(0, 8).map((d) => {
            const n = assets.filter((a) => a.day_id === d.id).length;
            return (
              <div key={d.id} className="flex items-center gap-3">
                <span className="w-32 shrink-0 truncate text-xs text-slate-500">{d.label}</span>
                <div className="h-1.5 flex-1 rounded bg-slate-100">
                  <div className="h-1.5 rounded bg-ad-600" style={{ width: `${Math.min(100, n * 12)}%` }} />
                </div>
                <span className="w-10 shrink-0 text-right text-xs tabular-nums text-slate-500">{n} 份</span>
              </div>
            );
          })}
          {days.length > 8 && <p className="text-[11px] text-slate-400">还有 {days.length - 8} 天，去日程页看完整安排。</p>}
          {days.length === 0 && <p className="text-xs text-slate-400">这场活动还没有日期分段。</p>}
        </div>
      </div>
    </div>
  );
}
