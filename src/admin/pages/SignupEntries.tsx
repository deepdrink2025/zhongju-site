import { useCallback, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import SignupEntriesList from '../components/SignupEntriesList';
import type { EntriesResp } from '../components/SignupEntriesList';
import { SIGNUP_STATE_CLASS, SIGNUP_STATE_LABELS } from '../signupTypes';
import type { SignupStats } from '../signupTypes';
import { fmtDayRange } from '../activityTypes';

type PageActivity = EntriesResp['activity'];

/**
 * 独立的「报名名单」页：只负责页面头部（返回、标题、统计），
 * 名单本体（筛选、打码、审核/签到/删除、分页、导出）复用 SignupEntriesList——
 * 与活动详情「报名」页签底部嵌入的是同一份列表。
 */
export default function SignupEntriesPage() {
  const { id } = useParams();
  const activityId = Number(id);
  const [info, setInfo] = useState<{ activity: PageActivity; stats: SignupStats } | null>(null);
  // 必须用 useCallback 固定引用——内联箭头函数会让列表的 load 依赖变化，触发无限重拉
  const handleLoaded = useCallback((d: EntriesResp) => setInfo({ activity: d.activity, stats: d.stats }), []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link to={`/admin/activities/${activityId}`} className="text-sm text-slate-500 hover:text-slate-700">
          ← 返回活动
        </Link>
        {info && (
          <span className={`badge ${SIGNUP_STATE_CLASS[info.stats.state]}`}>
            {SIGNUP_STATE_LABELS[info.stats.state]}
          </span>
        )}
      </div>

      <div>
        <h1 className="text-lg font-bold text-slate-800">
          {info ? `${info.activity.title} · 报名名单` : '报名名单'}
        </h1>
        {info && (
          <p className="mt-0.5 text-xs text-slate-400">
            {fmtDayRange(info.activity.activity_date, info.activity.end_date)} · 共 {info.stats.entries} 条 / {info.stats.used} 人
            {info.stats.capacity != null ? `（上限 ${info.stats.capacity}）` : ''}
            {info.stats.checked_in > 0 ? ` · 已签到 ${info.stats.checked_in} 人` : ''}
            {info.stats.pending > 0 ? ` · 待审核 ${info.stats.pending} 条` : ''}
          </p>
        )}
      </div>

      <SignupEntriesList activityId={activityId} onLoaded={handleLoaded} />
    </div>
  );
}
