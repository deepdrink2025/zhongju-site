import { useEffect, useState } from 'react';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import type { CrmRules } from '../crmTypes';

export default function CrmRulesPage() {
  const [rules, setRules] = useState<CrmRules | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    crmApi<{ rules: CrmRules }>('/rules')
      .then((d) => setRules(d.rules))
      .catch((e) => setMsg((e as Error).message));
  }, []);

  async function save() {
    if (!rules) return;
    setBusy(true);
    setMsg('');
    try {
      const d = await crmApi<{ rules: CrmRules }>('/rules', { method: 'PUT', body: JSON.stringify(rules) });
      setRules(d.rules);
      setMsg('已保存');
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const field = (key: keyof CrmRules, label: string, type: 'number' | 'time' = 'number') =>
    rules && (
      <div>
        <label className="label">{label}</label>
        <input
          className="input"
          type={type}
          value={rules[key]}
          onChange={(e) => setRules({ ...rules, [key]: type === 'number' ? Number(e.target.value) : e.target.value })}
        />
      </div>
    );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">认领规则</h1>
        <CrmNav />
      </div>
      <div className="max-w-xl space-y-3 rounded-xl bg-white p-5 shadow-sm">
        {field('daily_limit', '每人每天最多认领')}
        {field('first_contact_hours', '首联时限（工作小时）')}
        {field('cooldown_days', '退回后冷却天数')}
        {field('overdue_release_days', '逾期后几个工作日退回')}
        {field('work_start', '上班时间', 'time')}
        {field('work_end', '下班时间', 'time')}
        {msg && <p className="text-sm text-slate-600">{msg}</p>}
        <button className="btn-primary" disabled={busy || !rules} onClick={save}>
          保存
        </button>
      </div>
    </div>
  );
}
