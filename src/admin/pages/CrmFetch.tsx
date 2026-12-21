import { useCallback, useEffect, useRef, useState } from 'react';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import CandidateDetails from '../crm/CandidateDetails';
import Modal from '../components/Modal';
import type { CrmProfile } from '../crmTypes';

const RUN_STATUS: Record<string, string> = { queued: '排队中', running: '运行中', done: '完成', failed: '失败' };
const RUN_TRIGGER: Record<string, string> = { schedule: '每日自动', manual: '手动检索' };

type FetchRun = {
  id: number;
  profile_id?: number;
  profile_name?: string;
  status?: string;
  trigger_type?: string;
  attempted?: number;
  fetched?: number;
  tokens?: number;
  cost?: number | string | null;
  inserted?: number;
  review_count?: number;
  skipped?: number;
  error?: string | null;
  briefing?: string | null;
  started_at?: string;
  finished_at?: string | null;
};

function progressText(run: FetchRun) {
  if (run.status === 'queued') return '等待后台领取任务';
  if (run.status !== 'running') return '';
  const fetched = run.fetched || 0;
  const failed = (run.attempted || 0) - fetched;
  const counts = [`已核对 ${fetched} 页`];
  if (failed > 0) counts.push(`${failed} 页未能打开`);
  if (run.tokens) counts.push(`${run.tokens.toLocaleString()} Token`);
  return [run.briefing || '正在准备检索', ...counts].join(' · ');
}

function runClock(value?: string | null) {
  const d = value ? new Date(value) : null;
  if (!d || Number.isNaN(d.getTime())) return { date: '—', time: '—' };
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return { date: `${get('month')}月${get('day')}日`, time: `${get('hour')}:${get('minute')}` };
}

function recentSince() {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  return new Date(`${day}T00:00:00+08:00`).getTime() - 6 * 86400000;
}

const empty = {
  name: '',
  request_text: '',
  urls_text: '',
  run_time: '07:30',
  enabled: true,
  retrieve_prompt: '',
};

export default function CrmFetch() {
  const [profiles, setProfiles] = useState<CrmProfile[]>([]);
  const [runs, setRuns] = useState<FetchRun[]>([]);
  const [selectedRun, setSelectedRun] = useState<FetchRun | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<CrmProfile | null>(null);
  const [form, setForm] = useState(empty);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [deletingRunId, setDeletingRunId] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [activeId, setActiveId] = useState<number | null>(null);

  const promptController = useRef<AbortController | null>(null);
  const loading = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loading.current;
    try {
      const [p, r] = await Promise.all([
        crmApi<{ profiles: CrmProfile[] }>('/profiles'),
        crmApi<{ runs: FetchRun[]; has_more?: boolean }>('/fetch/runs?scope=all'),
      ]);
      if (seq !== loading.current) return;
      setProfiles(p.profiles);
      setSelectedRun(prev => r.runs.find(run => run.id === prev?.id) || prev);
      setActiveId((current) => (p.profiles.some((item) => item.id === current) ? current : p.profiles[0]?.id ?? null));
      setRuns(r.runs);
      setError('');
    } catch (e) {
      if (seq === loading.current) setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const pending = (id: number) => runs.find(r => r.profile_id === id && ['queued', 'running'].includes(r.status || ''));
  const polling = runs.some(r => r.status === 'queued' || r.status === 'running');
  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    let timer: number;
    async function poll() {
      await load();
      if (!stopped) timer = window.setTimeout(poll, 3000);
    }
    timer = window.setTimeout(poll, 3000);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [polling, load]);
  useEffect(() => () => promptController.current?.abort(), []);

  function startEdit(profile?: CrmProfile) {
    setEditing(profile || null);
    setForm(
      profile
        ? {
            name: profile.name,
            request_text: profile.request_text || '',
            urls_text: profile.urls_text || profile.sources.map((s) => s.url).join('\n'),
            run_time: profile.run_time,
            enabled: profile.enabled,
            retrieve_prompt: profile.retrieve_prompt || '',
          }
        : empty
    );
    setOpen(true);
  }

  async function generatePrompt() {
    const controller = new AbortController();
    promptController.current = controller;
    const { signal } = controller;
    setGenerating(true);
    try {
      let { run } = await crmApi<{ run: FetchRun }>('/profiles/optimize-prompt', {
        signal,
        method: 'POST',
        body: JSON.stringify({
          request_text: form.request_text,
          urls_text: form.urls_text,
          current_prompt: form.retrieve_prompt,
        }),
      });
      while (!signal.aborted && (run.status === 'queued' || run.status === 'running')) {
        await new Promise(resolve => window.setTimeout(resolve, 2000));
        if (signal.aborted) return;
        ({ run } = await crmApi<{ run: FetchRun }>(`/fetch/runs/${run.id}`, { signal }));
      }
      if (signal.aborted) return;
      if (run.status !== 'done' || !run.briefing) throw new Error(run.error || '生成提示词失败');
      const prompt = run.briefing;
      setForm(current => ({ ...current, retrieve_prompt: prompt }));
    } catch (e) {
      if (!signal.aborted) alert((e as Error).message);
    } finally {
      if (!signal.aborted) setGenerating(false);
    }
  }

  async function save() {
    setBusy(true);
    try {
      const body = {
        name: form.name,
        request_text: form.request_text,
        urls_text: form.urls_text,
        run_time: form.run_time,
        enabled: form.enabled,
        retrieve_prompt: form.retrieve_prompt,
      };
      if (editing) await crmApi(`/profiles/${editing.id}`, { method: 'PUT', body: JSON.stringify(body) });
      else await crmApi('/profiles', { method: 'POST', body: JSON.stringify(body) });
      setOpen(false);
      await load();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(profile: CrmProfile) {
    const next = !profile.enabled;
    setTogglingId(profile.id);
    setProfiles((list) => list.map((item) => (item.id === profile.id ? { ...item, enabled: next } : item)));
    try {
      await crmApi(`/profiles/${profile.id}/enabled`, { method: 'PATCH', body: JSON.stringify({ enabled: next }) });
    } catch (e) {
      setProfiles((list) => list.map((item) => (item.id === profile.id ? { ...item, enabled: profile.enabled } : item)));
      alert((e as Error).message);
    } finally {
      setTogglingId(null);
    }
  }

  async function remove(profile: CrmProfile) {
    if (!window.confirm(`删除定时任务「${profile.name}」？每日检索将停止，相关记录从列表移除。已入库的线索和已用额度会保留。`)) return;
    setDeletingId(profile.id);
    try {
      await crmApi(`/profiles/${profile.id}`, { method: 'DELETE' });
      if (selectedRun && Number(selectedRun.profile_id) === profile.id) setSelectedRun(null);
      await load();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setDeletingId(null);
    }
  }

  function canRemoveRun(run: FetchRun) {
    return run.status === 'done' || run.status === 'failed';
  }

  async function removeRun(run: FetchRun) {
    if (!canRemoveRun(run)) return;
    const label = run.status === 'failed' ? '这条失败记录' : '这条检索记录';
    if (!window.confirm(`删除${label}？记录将从列表移除，已入库的线索、今日调度状态和已用额度会保留。`)) return;
    setDeletingRunId(run.id);
    try {
      await crmApi(`/fetch/runs/${run.id}`, { method: 'DELETE' });
      loading.current++;
      if (selectedRun?.id === run.id) setSelectedRun(null);
      setRuns((list) => list.filter((item) => item.id !== run.id));
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setDeletingRunId(null);
    }
  }

  async function run(id: number) {
    setBusy(true);
    setRunningId(id);
    try {
      const { run } = await crmApi<{ run: FetchRun }>('/fetch/run', { method: 'POST', body: JSON.stringify({ profile_id: id }) });
      setRuns(prev => [run, ...prev]);
      await load();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
      setRunningId(null);
    }
  }

  const activeProfile = profiles.find((profile) => profile.id === activeId) || null;
  const activeRuns = runs.filter((run) => activeProfile && Number(run.profile_id) === activeProfile.id);
  const since = recentSince();
  const showAllRuns = Boolean(activeProfile && expanded[activeProfile.id]);
  const visibleRuns = activeRuns.filter((run) => showAllRuns || new Date(run.started_at || 0).getTime() >= since);
  const hasOlderRuns = activeRuns.some((run) => new Date(run.started_at || 0).getTime() < since);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">商机检索</h1>
        <CrmNav />
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <section className="rounded-xl bg-white p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-semibold">
            定时任务
            <span className="ml-2 text-sm font-normal text-slate-500">
              {profiles.filter((profile) => profile.enabled).length} 个运行中
              {profiles.some((profile) => !profile.enabled) ? ` · 共 ${profiles.length} 个` : ''}
            </span>
          </h2>
          <button className="btn-soft" onClick={() => startEdit()}>
            新建检索方案
          </button>
        </div>
        {profiles.length ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {profiles.map((profile) => {
              const latest = runs.find((run) => Number(run.profile_id) === profile.id);
              const current = pending(profile.id);
              const latestClock = latest ? runClock(latest.started_at) : null;
              const latestStatus = latest ? RUN_STATUS[String(latest.status)] || String(latest.status || '') : '';
              const selected = profile.id === activeId;
              return (
                <article
                  key={profile.id}
                  className={`flex min-w-0 flex-col rounded-xl border p-3 ${selected ? 'border-blue-600 bg-blue-50' : 'border-slate-200'}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setActiveId(profile.id)}>
                      <h3 className="font-semibold">
                        {profile.name}
                        <span className={`ml-2 text-xs font-normal ${profile.enabled ? 'text-slate-400' : 'text-slate-300'}`}>{profile.enabled ? '运行中' : '已停用'}</span>
                      </h3>
                      <p className="mt-1 text-sm text-slate-500">每天 {profile.run_time}</p>
                      <p className="mt-1 line-clamp-2 text-xs text-slate-500">{profile.request_text || '未填写想要的信息'}</p>
                      <p className="mt-2 text-xs text-slate-400">
                        {latestClock ? `最近显示记录 ${latestClock.date} ${latestClock.time} ${latestStatus}` : '暂无可见检索记录'}
                      </p>
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={profile.enabled}
                      aria-label={profile.enabled ? `关闭${profile.name}` : `打开${profile.name}`}
                      title={profile.enabled ? '关闭每日检索' : '打开每日检索'}
                      disabled={togglingId === profile.id}
                      onClick={() => void toggleEnabled(profile)}
                      className={`relative mt-0.5 h-6 w-11 shrink-0 rounded-full transition disabled:opacity-60 ${profile.enabled ? 'bg-blue-600' : 'bg-slate-300'}`}
                    >
                      <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition ${profile.enabled ? 'left-[22px]' : 'left-0.5'}`} />
                    </button>
                  </div>
                  {current && (
                    <p role="status" className="mt-3 flex items-start gap-2 text-sm font-medium tabular-nums text-blue-700">
                      <span aria-hidden className="mt-1 h-3 w-3 shrink-0 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin" />
                      {progressText(current)}
                    </p>
                  )}
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button className="btn-plain" disabled={Boolean(pending(profile.id))} onClick={() => startEdit(profile)}>
                      编辑
                    </button>
                    <button className="btn-danger" disabled={deletingId === profile.id || runningId === profile.id || Boolean(pending(profile.id))} onClick={() => void remove(profile)}>
                      {deletingId === profile.id ? '正在删除…' : '删除'}
                    </button>
                    <button className="btn-primary" disabled={busy || deletingId === profile.id || Boolean(pending(profile.id))} onClick={() => run(profile.id)}>
                      {pending(profile.id)?.status === 'queued' ? '排队中' : runningId === profile.id || pending(profile.id) ? '正在检索…' : '立即检索'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-slate-400">还没有检索方案。共域仍可手工入库。</p>
        )}
      </section>
      {activeProfile && (
        <section className="overflow-hidden rounded-xl bg-white shadow-sm">
          <div className="flex gap-1 overflow-x-auto border-b border-slate-100 px-2 pt-2">
            {profiles.map((profile) => (
              <button
                key={profile.id}
                type="button"
                className={`shrink-0 rounded-t-lg px-4 py-2 text-sm ${profile.id === activeId ? 'bg-slate-100 font-medium text-slate-900' : 'text-slate-500 hover:bg-slate-50'}`}
                onClick={() => setActiveId(profile.id)}
              >
                {profile.name}
              </button>
            ))}
          </div>
          <ul className="divide-y divide-slate-100">
            {visibleRuns.map((run) => {
              const clock = runClock(run.started_at);
              const status = RUN_STATUS[String(run.status)] || String(run.status || '');
              const preview = String(progressText(run) || run.error || run.briefing || '没有当日说明').replace(/\s+/g, ' ').trim();
              return (
                <li key={run.id} className="flex items-center gap-2 px-2 py-2 hover:bg-slate-50">
                  <button type="button" className="flex min-w-0 flex-1 items-center gap-4 px-2 py-1 text-left" onClick={() => setSelectedRun(run)}>
                    <div className="w-20 shrink-0">
                      <p className="text-xl font-semibold tabular-nums leading-none text-slate-900">{clock.time}</p>
                      <p className="mt-1 text-xs text-slate-500">{clock.date}</p>
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-slate-900">
                        {status}
                        <span className="ml-2 text-xs font-normal text-slate-400">{RUN_TRIGGER[String(run.trigger_type)] || ''}</span>
                      </p>
                      <p className="mt-1 truncate text-sm text-slate-500">{preview}</p>
                    </div>
                    <p className="hidden shrink-0 text-sm text-slate-500 sm:block">
                      入库 {run.inserted || 0}
                      <span className="mx-1 text-slate-300">·</span>
                      待审 {run.review_count || 0}
                    </p>
                    <span className="text-lg text-slate-300" aria-hidden>
                      ›
                    </span>
                  </button>
                  {canRemoveRun(run) && (
                    <button
                      type="button"
                      className="btn-plain shrink-0 px-3 py-1 text-sm"
                      disabled={deletingRunId === run.id}
                      onClick={() => void removeRun(run)}
                    >
                      {deletingRunId === run.id ? '正在删除…' : '删除'}
                    </button>
                  )}
                </li>
              );
            })}
            {!visibleRuns.length && (
              <li className="px-4 py-6 text-center text-sm text-slate-400">{hasOlderRuns ? '最近一周没有检索记录' : '还没有检索记录'}</li>
            )}
          </ul>
          {(hasOlderRuns || showAllRuns) && (
            <div className="border-t border-slate-100 px-4 py-3 text-center">
              <button className="btn-plain" onClick={() => setExpanded((current) => ({ ...current, [activeProfile.id]: !showAllRuns }))}>
                {showAllRuns ? '只看最近一周' : '查看更多'}
              </button>
            </div>
          )}
        </section>
      )}
      {selectedRun && (
        <Modal title={`${selectedRun.profile_name || '检索'} · ${runClock(selectedRun.started_at).date} ${runClock(selectedRun.started_at).time}`} onClose={() => setSelectedRun(null)} wide>
          <div className="space-y-4 text-sm">
            <p className="text-slate-500">
              {RUN_TRIGGER[String(selectedRun.trigger_type)] || '检索'}
              <span className="mx-1 text-slate-300">·</span>
              <span className={selectedRun.status === 'failed' ? 'text-red-600' : ''}>{RUN_STATUS[String(selectedRun.status)] || selectedRun.status}</span>
            </p>
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                ['尝试打开', selectedRun.attempted || 0],
                ['成功打开', selectedRun.fetched || 0],
                ['打开失败', Math.max(0, (selectedRun.attempted || 0) - (selectedRun.fetched || 0))],
                ['模型用量（Token）', selectedRun.tokens || 0],
                ['估算费用（元）', selectedRun.cost ?? '—'],
                ['入库', selectedRun.inserted || 0],
                ['待审', selectedRun.review_count || 0],
                ['跳过', selectedRun.skipped || 0],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-lg bg-slate-50 px-3 py-2">
                  <dt className="text-xs text-slate-400">{label}</dt>
                  <dd className="mt-1 text-lg font-semibold text-slate-900">{value}</dd>
                </div>
              ))}
            </dl>
            {selectedRun.error ? <p className="text-red-600">{selectedRun.error}</p> : null}
            <div>
              <h3 className="font-medium text-slate-900">{progressText(selectedRun) ? '检索进度' : '当日说明'}</h3>
              <p className="mt-2 whitespace-pre-wrap break-words text-slate-600">{progressText(selectedRun) || selectedRun.briefing || '没有当日说明'}</p>
            </div>
            {['done', 'failed'].includes(selectedRun.status || '') && <CandidateDetails key={selectedRun.id} id={selectedRun.id} />}
            {canRemoveRun(selectedRun) && (
              <div className="flex justify-end">
                <button
                  type="button"
                  className="btn-danger"
                  disabled={deletingRunId === selectedRun.id}
                  onClick={() => void removeRun(selectedRun)}
                >
                  {deletingRunId === selectedRun.id ? '正在删除…' : '删除这条记录'}
                </button>
              </div>
            )}
          </div>
        </Modal>
      )}
      {open && (
        <Modal title={editing ? '编辑检索方案' : '新建检索方案'} onClose={() => { promptController.current?.abort(); setGenerating(false); setOpen(false); }} wide>
          <div className="space-y-3">
            <div>
              <label className="label">方案名称</label>
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div>
              <label className="label">想要的信息</label>
              <textarea
                disabled={generating}
                className="input min-h-28"
                placeholder="例如：每天找德州、济南近 10 天还没截止的劳务派遣和外包招标，尽量补全电话。"
                value={form.request_text}
                onChange={(e) => setForm({ ...form, request_text: e.target.value })}
              />
              <p className="mt-1 text-xs text-slate-400">用自己的话写清要找什么。生成后还可以继续改提示词。</p>
            </div>
            <div>
              <label className="label">必须先打开的公开网址</label>
              <textarea
                disabled={generating}
                className="input min-h-20"
                placeholder="可选。每行一个无需登录就能打开的网址。"
                value={form.urls_text}
                onChange={(e) => setForm({ ...form, urls_text: e.target.value })}
              />
              <p className="mt-1 text-xs text-slate-400">最多 18 个公开网址，每行一个。必访页无法核对时，任务会标记失败。</p>
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between gap-3">
                <label className="label mb-0">检索提示词</label>
                <button className="btn-soft" type="button" disabled={generating || busy} onClick={() => void generatePrompt()}>
                  {generating ? '正在生成…' : '生成提示词'}
                </button>
              </div>
              <textarea
                disabled={generating}
                className="input min-h-64"
                value={form.retrieve_prompt}
                onChange={(e) => setForm({ ...form, retrieve_prompt: e.target.value })}
              />
              <p className="mt-1 text-xs text-slate-400">A 组收录明确合作需求，B 组收录企业单次直招至少 10 人、扩产投产或新增产线等用工需求。两组都核对详情页，排除已委托项目和同行招聘广告。中介转发的企业需求进入待审。</p>
            </div>
            <div>
              <label className="label">每日执行时间</label>
              <input className="input" type="time" value={form.run_time} onChange={(e) => setForm({ ...form, run_time: e.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
              启用每日检索
            </label>
            <button className="btn-primary" disabled={busy || generating} onClick={save}>
              保存
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
