import { OpportunityTag, SourceCount } from '../crm/Opportunity';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import { PeopleBars, StatIcon, StatusBars, TrendChart } from '../crm/Charts';
import { CRM_STATUS, fmtTime, type CrmLead } from '../crmTypes';
import { rolesOf } from '../types';
import { useAuth } from '../auth';

interface SalesDash {
  role: 'sales';
  pending: CrmLead[];
  due_today: CrmLead[];
  overdue: CrmLead[];
}

interface Person {
  user_id: number;
  name: string;
  claims: number;
  on_time: number;
  timeouts: number;
  followups: number;
  manuals: number;
  intentions: number;
  signed: number;
  invalids: number;
  overdue: number;
}

interface EventRow {
  at: string;
  lead_id: number;
  company: string;
  text: string;
}

interface AdminDash {
  role: 'admin';
  date: string;
  from: string;
  to: string;
  summary: {
    inflow: number;
    pool: number;
    review: number;
    claims: number;
    pending_first: number;
    signed: number;
    overdue: number;
    on_time_rate: number | null;
    claim_rate: number | null;
  };
  composition: { key: string; label: string; value: number }[];
  trend: { day: string; inflow: number; claims: number; followups: number }[];
  pending_first: CrmLead[];
  overdue: CrmLead[];
}

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function shiftDay(day: string, delta: number) {
  const date = new Date(`${day}T12:00:00+08:00`);
  date.setTime(date.getTime() + delta * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date);
}

type RangeMode = 'day' | 'week' | 'month' | 'custom';
const HOME_PEOPLE_LIMIT = 8;

function LeadRows({ rows, empty }: { rows: CrmLead[]; empty: string }) {
  if (!rows.length) return <p className="px-4 py-6 text-sm text-slate-400">{empty}</p>;
  return (
    <ul className="divide-y divide-slate-100">
      {rows.map((lead) => (
        <li key={lead.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="min-w-0 break-words">
            <Link to={`/admin/crm/leads/${lead.id}`} className="font-medium text-slate-900 hover:underline">
              {lead.company}
            </Link>
            <OpportunityTag lead={lead} /><SourceCount lead={lead} />
            <p className="text-sm text-slate-500">{lead.summary}</p>
          </div>
          <div className="text-right text-xs text-slate-500">
            <p>{CRM_STATUS[lead.status] || lead.status}</p>
            <p>{lead.status === 'claimed' ? `首联截止 ${fmtTime(lead.first_contact_due_at)}` : `下次跟进 ${fmtTime(lead.next_follow_at)}`}</p>
            {lead.owner_name && <p>{lead.owner_name}</p>}
            <Link to={`/admin/crm/leads/${lead.id}`} className="mt-1 inline-block text-sm font-medium text-slate-700 hover:underline">
              详情
            </Link>
          </div>
        </li>
      ))}
    </ul>
  );
}

export default function CrmHome() {
  const { user } = useAuth();
  const admin = rolesOf(user).includes('admin');
  const [mode, setMode] = useState<RangeMode>('day');
  const [date, setDate] = useState(today);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [response, setResponse] = useState<SalesDash | AdminDash | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [picked, setPicked] = useState<Person | null>(null);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [error, setError] = useState('');

  const rangeFrom = mode === 'day' ? date : from;
  const rangeTo = mode === 'day' ? date : to;
  const rangeQuery = `from=${rangeFrom}&to=${rangeTo}`;
  const ranged = rangeFrom !== rangeTo;
  // 切换范围的首帧也不能用新标题展示旧数字。
  const data = response?.role === 'admin' && (response.from !== rangeFrom || response.to !== rangeTo)
    ? null : response;
  const previewPeople = people.slice(0, HOME_PEOPLE_LIMIT);

  function applyMode(next: RangeMode) {
    const end = today();
    setMode(next);
    if (next === 'day') {
      setDate(end);
      return;
    }
    if (next === 'week') {
      setFrom(shiftDay(end, -6));
      setTo(end);
      return;
    }
    if (next === 'month') {
      setFrom(shiftDay(end, -29));
      setTo(end);
      return;
    }
    setFrom(shiftDay(end, -6));
    setTo(end);
  }

  useEffect(() => {
    const query = admin ? `?${rangeQuery}` : '';
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setResponse(null);
    setPicked(null);
    setEvents([]);
    Promise.all([
      crmApi<SalesDash | AdminDash>(`/dashboard${query}`, { signal }),
      admin ? crmApi<{ people: Person[] }>(`/dynamics?${rangeQuery}`, { signal }) : null,
    ]).then(([dashboard, detail]) => {
      if (signal.aborted) return;
      setResponse(dashboard);
      setPeople(detail?.people ?? []);
    }).catch((e) => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [admin, rangeQuery]);

  async function open(person: Person) {
    setPicked(person);
    try {
      const d = await crmApi<{ events: EventRow[] }>(`/dynamics/${person.user_id}?${rangeQuery}`);
      setEvents(d.events);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const cards =
    data?.role === 'admin'
      ? [
          ['inflow', '新入库', String(data.summary.inflow), false],
          ['pool', '待认领', String(data.summary.pool), false],
          ['review', '待审', String(data.summary.review), data.summary.review > 0],
          ['claims', ranged ? '区间认领' : '当日认领', String(data.summary.claims), false],
          ['pending', '待首联', String(data.summary.pending_first), data.summary.pending_first > 0],
          ['signed', ranged ? '区间签约' : '当日签约', String(data.summary.signed), false],
          ['overdue', '已逾期', String(data.summary.overdue), data.summary.overdue > 0],
        ]
      : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">客户管理</h1>
        <CrmNav />
      </div>
      {admin && (
        <div className="flex flex-wrap items-center gap-1.5 max-sm:[&>button]:px-1.5 sm:gap-2">
          {(
            [
              ['day', '按日'],
              ['week', '近一周'],
              ['month', '近一个月'],
              ['custom', '自定义区间'],
            ] as const
          ).map(([key, label]) => (
            <button key={key} className={mode === key ? 'btn-primary' : 'btn-plain'} onClick={() => applyMode(key)}>
              {label}
            </button>
          ))}
          {mode === 'day' && (
            <input className="input max-w-[12rem]" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          )}
          {mode === 'custom' && (
            <>
              <input className="input max-w-[12rem]" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              <span className="text-sm text-slate-400">至</span>
              <input className="input max-w-[12rem]" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </>
          )}
          {mode !== 'day' && mode !== 'custom' && (
            <p className="text-sm text-slate-500">
              {rangeFrom} 至 {rangeTo}
            </p>
          )}
          {data?.role === 'admin' && (
            <p className="text-sm text-slate-500">
              认领率 {data.summary.claim_rate == null ? '—' : `${data.summary.claim_rate}%`} · 区间内认领的按时首联率{' '}
              {data.summary.on_time_rate == null ? '—' : `${data.summary.on_time_rate}%`}
            </p>
          )}
        </div>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
      {!data && !error && <p className="text-sm text-slate-400">正在加载…</p>}
      {data?.role === 'sales' && (
        <div className="grid gap-4 lg:grid-cols-3">
          <section className="rounded-xl bg-white shadow-sm">
            <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">待首联</h2>
            <LeadRows rows={data.pending} empty="没有待首联的线索" />
          </section>
          <section className="rounded-xl bg-white shadow-sm">
            <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">今日应跟进</h2>
            <LeadRows rows={data.due_today} empty="今天没有到期跟进" />
          </section>
          <section className="rounded-xl bg-white shadow-sm">
            <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">已逾期</h2>
            <LeadRows rows={data.overdue} empty="没有逾期跟进" />
          </section>
        </div>
      )}
      {data?.role === 'admin' && (
        <>
          <section aria-label="客户总览指标" className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-7">
            {cards.map(([icon, label, value, warn]) => (
              <div key={String(label)} className={`min-w-0 rounded-xl bg-white p-3 shadow-sm max-sm:last:col-span-2 max-sm:last:flex max-sm:last:items-center max-sm:last:justify-between ${warn ? 'ring-1 ring-red-200' : ''}`}>
                <div className={`flex items-center gap-1.5 ${warn ? 'text-red-600' : 'text-ad-600'}`}>
                  <StatIcon name={String(icon)} />
                  <p className="text-sm text-slate-600">{label}</p>
                </div>
                <p className={`break-words text-2xl font-bold tabular-nums text-slate-900 ${icon === 'overdue' ? 'sm:mt-2' : 'mt-2'}`}>{value}</p>
              </div>
            ))}
          </section>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.4fr_0.8fr]">
            <section className="flex flex-col rounded-xl bg-white p-4 shadow-sm">
              <h2 className="mb-2 font-semibold text-slate-900">{ranged ? '区间走势' : '当日走势'}</h2>
              <div className="min-h-0 flex-1">
                <TrendChart points={data.trend} />
              </div>
            </section>
            <section className="rounded-xl bg-white p-4 shadow-sm">
              <h2 className="mb-3 font-semibold text-slate-900">当前状态</h2>
              <StatusBars items={data.composition} />
            </section>
          </div>
          <section className="rounded-xl bg-white p-4 shadow-sm">
            <h2 className="mb-1 font-semibold text-slate-900">人员对比</h2>
            <p className="mb-3 text-xs text-slate-500">签约按线索计数，记在首次登记「已签订合同」的日期和经办人名下。每列可独立排序。</p>
            <PeopleBars people={people} />
          </section>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="rounded-xl bg-white shadow-sm">
              <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">即将到期未首联 <Link className="ml-2 text-sm text-ad-600" to="/admin/crm/leads?status=claimed">查看全部</Link></h2>
              <LeadRows rows={data.pending_first} empty="没有待首联线索" />
            </section>
            <section className="rounded-xl bg-white shadow-sm">
              <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">跟进已逾期 <Link className="ml-2 text-sm text-ad-600" to="/admin/crm/leads?overdue=1">查看全部</Link></h2>
              <LeadRows rows={data.overdue} empty="没有逾期跟进" />
            </section>
          </div>
          <section className="overflow-x-auto rounded-xl bg-white shadow-sm">
            <h2 className="border-b border-slate-100 px-4 py-3 font-semibold">
              人员明细
              {people.length > HOME_PEOPLE_LIMIT && (
                <Link className="ml-2 text-sm font-medium text-ad-600" to={`/admin/crm/dynamics?${rangeQuery}`}>
                  查看全部 {people.length} 人
                </Link>
              )}
            </h2>
            <table className="w-full min-w-[960px] text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
                  <th className="px-3 py-3">人员</th>
                  <th className="px-3 py-3">认领</th>
                  <th className="px-3 py-3">按时首联</th>
                  <th className="px-3 py-3">超时退回</th>
                  <th className="px-3 py-3">跟进</th>
                  <th className="px-3 py-3">线下新增</th>
                  <th className="px-3 py-3">有意向</th>
                  <th className="px-3 py-3">签约线索</th>
                  <th className="px-3 py-3">无效</th>
                  <th className="px-3 py-3">当前逾期</th>
                </tr>
              </thead>
              <tbody>
                {previewPeople.map((person) => (
                  <tr key={person.user_id} className="cursor-pointer border-b border-slate-100 hover:bg-slate-50" onClick={() => open(person)}>
                    <td className="px-3 py-3 font-medium">{person.name}</td>
                    <td className="px-3 py-3">{person.claims}</td>
                    <td className="px-3 py-3">{person.on_time}</td>
                    <td className="px-3 py-3">{person.timeouts}</td>
                    <td className="px-3 py-3">{person.followups}</td>
                    <td className="px-3 py-3">{person.manuals}</td>
                    <td className="px-3 py-3">{person.intentions}</td>
                    <td className="px-3 py-3">{person.signed}</td>
                    <td className="px-3 py-3">{person.invalids}</td>
                    <td className="px-3 py-3">{person.overdue}</td>
                  </tr>
                ))}
                {!people.length && (
                  <tr>
                    <td className="px-3 py-8 text-center text-slate-400" colSpan={10}>
                      还没有业务员账号。请在用户管理里授予业务员。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
          {picked && (
            <section className="rounded-xl bg-white p-4 shadow-sm">
              <h2 className="font-semibold">
                {picked.name} · {ranged ? `${rangeFrom} 至 ${rangeTo}` : rangeFrom}
              </h2>
              <ul className="mt-3 space-y-2 text-sm">
                {events.map((event, index) => (
                  <li key={`${event.at}-${index}`}>
                    <span className="text-xs text-slate-400">{fmtTime(event.at)}</span>
                    <Link to={`/admin/crm/leads/${event.lead_id}`} className="ml-2 font-medium hover:underline">
                      {event.company}
                    </Link>
                    <span className="ml-2 text-slate-600">{event.text}</span>
                  </li>
                ))}
                {!events.length && <li className="text-slate-400">{ranged ? '这个区间没有动作' : '这一天没有动作'}</li>}
              </ul>
            </section>
          )}
        </>
      )}
      {!admin && (
        <p className="text-sm text-slate-500">
          先完成待首联和逾期跟进，才能继续认领。线下线索请到「我的线索」补录。
        </p>
      )}
    </div>
  );
}
