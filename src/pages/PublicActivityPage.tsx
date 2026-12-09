import { useEffect, useState } from 'react';

interface PubPhoto {
  id: number;
  day_id: number | null;
  thumb: string;
  full: string;
  caption: string;
}
interface PubDay {
  id: number;
  label: string;
  date: string;
  photo_count: number;
}
interface PubSummary {
  title?: string;
  subtitle?: string;
  lead?: string;
  sections?: { heading?: string; bullets?: string[]; paragraphs?: string[] }[];
  closing?: string;
}
interface PubData {
  activity: {
    title: string;
    activity_date: string;
    end_date: string | null;
    location: string | null;
    organizer: string | null;
    tags: string[];
    public_intro: string | null;
  };
  cover: { thumb: string; full: string } | null;
  days: PubDay[];
  photos: PubPhoto[];
  summary: PubSummary | null;
  signup: { url: string } | null;
  stats: { photo_count: number; day_count: number };
}

/** YYYY-MM-DD → M月D日；多天活动显示「M月D日 - M月D日」 */
function fmtDate(range: { start: string; end?: string | null }): string {
  const one = (iso: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    return m ? `${Number(m[2])}月${Number(m[3])}日` : '';
  };
  const s = one(range.start);
  if (!s) return '';
  const e = one(range.end || '');
  return e ? `${s} - ${e}` : s;
}

/**
 * 活动公开主页：免登录聚合展示（日程 / 照片墙 / 活动总结 / 报名入口）。
 * 数据来自 /pub/activity/:token 聚合接口，图片走公开素材路由。
 */
export default function PublicActivityPage({ token }: { token: string }) {
  const [data, setData] = useState<PubData | null>(null);
  const [error, setError] = useState('');
  const [dayTab, setDayTab] = useState<'all' | number>('all');
  const [lightbox, setLightbox] = useState<PubPhoto | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError('');
    // 公开页不走 activityApi：访客没有账号，请求也不该携带登录态
    fetch(`/api/activity/pub/activity/${encodeURIComponent(token)}`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((body as { error?: string }).error || '加载失败');
        return body as PubData;
      })
      .then((r) => alive && setData(r))
      .catch((e) => alive && setError((e as Error).message));
    return () => {
      alive = false;
    };
  }, [token]);

  // Escape 关大图
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [lightbox]);

  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-6 text-center">
        <div>
          <p className="text-4xl">🔗</p>
          <p className="mt-3 text-sm text-slate-500">{error}</p>
        </div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-400">加载中…</div>
    );
  }

  const { activity, cover, days, photos, summary, signup, stats } = data;
  const visiblePhotos = dayTab === 'all' ? photos : photos.filter((p) => p.day_id === dayTab);
  const dayTabs = days.filter((d) => d.photo_count > 0);
  const looseCount = photos.filter((p) => !p.day_id || !days.some((d) => d.id === p.day_id)).length;

  return (
    <div className="min-h-screen bg-slate-50 pb-16">
      {/* Hero */}
      <header className="relative overflow-hidden bg-gradient-to-br from-ct-700 via-ct-600 to-ct-500 px-6 py-12 text-white">
        <div className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-white/10" />
        <div className="pointer-events-none absolute -bottom-20 -left-10 h-40 w-40 rounded-full bg-white/10" />
        <div className="relative mx-auto max-w-3xl">
          <span className="inline-block rounded-full bg-white/15 px-3.5 py-1 text-xs tracking-widest">活动回顾</span>
          <h1 className="mt-4 text-2xl font-semibold leading-snug sm:text-3xl">{activity.title}</h1>
          <p className="mt-2 text-sm opacity-85">
            {[fmtDate({ start: activity.activity_date, end: activity.end_date }), activity.location, activity.organizer]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {activity.tags.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
              {activity.tags.map((t) => (
                <span key={t} className="rounded-full border border-white/30 px-2.5 py-0.5 text-xs opacity-90">
                  {t}
                </span>
              ))}
            </div>
          )}
          {signup && (
            <a
              href={signup.url}
              className="mt-5 inline-flex items-center gap-2 rounded-full bg-white px-6 py-2.5 text-sm font-medium text-ct-700 shadow-lg transition hover:bg-ct-50"
            >
              立即报名 →
            </a>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-4 px-4 sm:px-6">
        {/* 封面 + 活动说明 */}
        {cover && (
          <img src={cover.full} alt="" className="-mt-8 w-full rounded-xl object-cover shadow-lg" style={{ aspectRatio: '16/9' }} />
        )}
        {activity.public_intro && (
          <div className="rounded-xl border-l-4 border-ct-600 bg-white p-4 text-sm leading-7 text-slate-700 shadow-sm">
            {activity.public_intro}
          </div>
        )}

        {/* 日程 */}
        {days.length > 0 && (
          <section className="rounded-xl bg-white p-5 shadow-sm">
            <h2 className="mb-4 flex items-center gap-2 text-base font-semibold text-slate-800">
              <span className="h-4 w-1 rounded bg-ct-600" /> 日程安排
            </h2>
            <ol className="relative ml-1.5 border-l-2 border-slate-100 pl-6">
              {days.map((d) => (
                <li key={d.id} className="relative pb-5 last:pb-0">
                  <span className="absolute -left-[31px] top-1 h-3 w-3 rounded-full border-[3px] border-ct-600 bg-white" />
                  <div className="text-sm font-medium text-slate-700">{d.label}</div>
                  <div className="mt-0.5 text-xs text-slate-400">
                    {d.date ? fmtDate({ start: d.date }) : '日期待定'}
                    {d.photo_count > 0 && ` · ${d.photo_count} 张照片`}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}

        {/* 照片墙 */}
        {photos.length > 0 && (
          <section className="rounded-xl bg-white p-5 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-base font-semibold text-slate-800">
                <span className="h-4 w-1 rounded bg-ct-600" /> 现场照片
              </h2>
              <span className="text-xs text-slate-400">共 {stats.photo_count} 张</span>
            </div>
            <div className="mb-4 flex flex-wrap gap-2">
              <button
                className={`rounded-full border px-3.5 py-1 text-xs transition ${
                  dayTab === 'all' ? 'border-ct-600 bg-ct-600 text-white' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                }`}
                onClick={() => setDayTab('all')}
              >
                全部 {photos.length} 张
              </button>
              {dayTabs.map((d) => (
                <button
                  key={d.id}
                  className={`rounded-full border px-3.5 py-1 text-xs transition ${
                    dayTab === d.id ? 'border-ct-600 bg-ct-600 text-white' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                  }`}
                  onClick={() => setDayTab(d.id)}
                >
                  {d.label} {d.photo_count} 张
                </button>
              ))}
              {looseCount > 0 && (
                <button
                  className={`rounded-full border px-3.5 py-1 text-xs transition ${
                    dayTab === -1 ? 'border-ct-600 bg-ct-600 text-white' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                  }`}
                  onClick={() => setDayTab(-1)}
                >
                  现场花絮 {looseCount} 张
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {visiblePhotos.map((p) => (
                <figure
                  key={p.id}
                  className="relative aspect-[4/3] cursor-zoom-in overflow-hidden rounded-lg bg-slate-100"
                  onClick={() => setLightbox(p)}
                >
                  <img src={p.thumb} alt={p.caption} loading="lazy" className="h-full w-full object-cover transition hover:scale-105" />
                  {p.caption && (
                    <figcaption className="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/55 to-transparent px-2.5 pb-1.5 pt-6 text-[11px] text-white">
                      {p.caption}
                    </figcaption>
                  )}
                </figure>
              ))}
              {visiblePhotos.length === 0 && (
                <p className="col-span-full py-6 text-center text-sm text-slate-400">这一天还没有照片。</p>
              )}
            </div>
          </section>
        )}

        {/* 活动总结 */}
        {summary && (
          <section className="rounded-xl bg-white p-5 shadow-sm">
            <h2 className="mb-3 flex items-center gap-2 text-base font-semibold text-slate-800">
              <span className="h-4 w-1 rounded bg-ct-600" /> {summary.title || '活动总结'}
            </h2>
            {summary.subtitle && <p className="mb-2 text-sm text-slate-500">{summary.subtitle}</p>}
            {summary.lead && <p className="mb-4 rounded-lg bg-ct-50 p-3 text-sm leading-7 text-slate-700">{summary.lead}</p>}
            {(summary.sections || []).map((s, i) => (
              <div key={i} className="mb-4">
                {s.heading && <h3 className="mb-1.5 text-sm font-semibold text-slate-700">{s.heading}</h3>}
                {s.paragraphs?.map((p, j) => (
                  <p key={j} className="mb-1.5 text-sm leading-7 text-slate-600">
                    {p}
                  </p>
                ))}
                {s.bullets && s.bullets.length > 0 && (
                  <ul className="list-disc space-y-1 pl-5 text-sm leading-7 text-slate-600">
                    {s.bullets.map((b, j) => (
                      <li key={j}>{b}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
            {summary.closing && <p className="mt-3 text-sm leading-7 text-slate-600">{summary.closing}</p>}
          </section>
        )}

        {/* 报名入口 */}
        {signup && (
          <section className="rounded-xl bg-gradient-to-br from-ct-600 to-ct-500 p-6 text-center text-white shadow-sm">
            <p className="text-base font-medium">对本活动感兴趣？</p>
            <p className="mt-1 text-xs opacity-85">点击下方按钮填写报名信息</p>
            <a
              href={signup.url}
              className="mt-4 inline-block rounded-full bg-white px-8 py-2.5 text-sm font-medium text-ct-700 transition hover:bg-ct-50"
            >
              去报名
            </a>
          </section>
        )}

        <footer className="pt-6 text-center text-xs text-slate-400">{activity.organizer || ''}</footer>
      </main>

      {/* 大图预览 */}
      {lightbox && (
        <div
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-slate-900/90 p-6"
          onClick={() => setLightbox(null)}
        >
          <img src={lightbox.full} alt={lightbox.caption} className="max-h-[80vh] max-w-[92vw] rounded-lg shadow-2xl" />
          {lightbox.caption && <p className="max-w-[80vw] text-center text-sm text-slate-200">{lightbox.caption}</p>}
        </div>
      )}
    </div>
  );
}
