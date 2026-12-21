import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import { fmtTime } from '../crmTypes';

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
  kind: string;
  lead_id: number;
  company: string;
  text: string;
}

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function readDay(value: string | null, fallback: string) {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback;
}

export default function CrmDynamics() {
  const [params, setParams] = useSearchParams();
  const fallback = today();
  const from = readDay(params.get('from') || params.get('date'), fallback);
  const to = readDay(params.get('to') || params.get('date'), from);
  const rangeQuery = `from=${from}&to=${to}`;
  const ranged = from !== to;
  const [report, setReport] = useState<{ from: string; to: string; people: Person[] } | null>(null);
  const current = report?.from === from && report.to === to;
  const people = current ? report.people : [];
  const [picked, setPicked] = useState<Person | null>(null);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setReport(null);
    setError('');
    setPicked(null);
    setEvents([]);
    crmApi<NonNullable<typeof report>>(`/dynamics?${rangeQuery}`, { signal: controller.signal })
      .then((d) => {
        if (controller.signal.aborted) return;
        setReport(d);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      });
    return () => controller.abort();
  }, [rangeQuery]);

  async function open(person: Person) {
    setPicked(person);
    try {
      const d = await crmApi<{ events: EventRow[] }>(`/dynamics/${person.user_id}?${rangeQuery}`);
      setEvents(d.events);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function setRange(nextFrom: string, nextTo: string) {
    setParams({ from: nextFrom, to: nextTo });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">人员明细</h1>
        <CrmNav />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input className="input max-w-[12rem]" type="date" value={from} onChange={(e) => setRange(e.target.value, to < e.target.value ? e.target.value : to)} />
        <span className="text-sm text-slate-400">至</span>
        <input className="input max-w-[12rem]" type="date" value={to} onChange={(e) => setRange(from > e.target.value ? e.target.value : from, e.target.value)} />
        <Link to="/admin/crm" className="text-sm text-slate-500 hover:underline">
          返回总览
        </Link>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {people.length > 0 && (
        <p className="text-sm text-slate-600">
          {ranged ? '区间签约' : '当日签约'} {people.reduce((n, person) => n + person.signed, 0)} 条，按线索首次登记签约的时间和经办人统计。
        </p>
      )}
      <div className="overflow-x-auto rounded-xl bg-white shadow-sm">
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
            {people.map((person) => (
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
                  {error ? '加载失败' : current ? '本期没有可显示的人员' : '正在加载…'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {current && picked && (
        <section className="rounded-xl bg-white p-4 shadow-sm">
          <h2 className="font-semibold">
            {picked.name} · {ranged ? `${from} 至 ${to}` : from}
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
    </div>
  );
}
