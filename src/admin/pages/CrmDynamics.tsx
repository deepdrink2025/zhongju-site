import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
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

export default function CrmDynamics() {
  const [date, setDate] = useState(today);
  const [people, setPeople] = useState<Person[]>([]);
  const [picked, setPicked] = useState<Person | null>(null);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    crmApi<{ people: Person[] }>(`/dynamics?date=${date}`)
      .then((d) => {
        setPeople(d.people);
        setError('');
      })
      .catch((e) => setError((e as Error).message));
  }, [date]);

  async function open(person: Person) {
    setPicked(person);
    try {
      const d = await crmApi<{ events: EventRow[] }>(`/dynamics/${person.user_id}?date=${date}`);
      setEvents(d.events);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">人员动态</h1>
        <CrmNav />
      </div>
      <input className="input max-w-[12rem]" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      {error && <p className="text-sm text-red-600">{error}</p>}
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
              <th className="px-3 py-3">已签订合同</th>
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
                  还没有业务员账号。请在用户管理里授予业务员。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {picked && (
        <section className="rounded-xl bg-white p-4 shadow-sm">
          <h2 className="font-semibold">
            {picked.name} · {date}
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
            {!events.length && <li className="text-slate-400">这一天没有动作</li>}
          </ul>
        </section>
      )}
    </div>
  );
}
