import { useState } from 'react';
import { CRM_RESULTS, NEED_NEXT, fromLocalInput, toLocalInput } from '../crmTypes';

export default function FollowForm({
  busy,
  onSubmit,
}: {
  busy?: boolean;
  onSubmit: (body: Record<string, string>) => Promise<void>;
}) {
  const [result, setResult] = useState('未接通');
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [next, setNext] = useState(toLocalInput());
  const [msg, setMsg] = useState('');

  const [saving, setSaving] = useState(false);
  async function submit() {
    if (busy || saving) return;
    setSaving(true);
    setMsg('');
    try {
      await onSubmit({
        result,
        note,
        reason,
        next_follow_at: NEED_NEXT.has(result) ? fromLocalInput(next) : '',
      });
      setNote('');
      setReason('');
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      <div>
        <label className="label">联系结果</label>
        <select className="select" value={result} onChange={(e) => setResult(e.target.value)}>
          {CRM_RESULTS.map((item) => (
            <option key={item}>{item}</option>
          ))}
        </select>
      </div>
      {NEED_NEXT.has(result) && (
        <div>
          <label className="label">下次跟进时间</label>
          <input className="input" type="datetime-local" value={next} onChange={(e) => setNext(e.target.value)} />
        </div>
      )}
      {result === '无效信息' && (
        <div>
          <label className="label">无效原因</label>
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
      )}
      <div>
        <label className="label">备注</label>
        <textarea className="input min-h-20" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      {msg && <p className="text-sm text-red-600">{msg}</p>}
      <button className="btn-primary" disabled={busy || saving} onClick={submit}>
        保存联系结果
      </button>
    </div>
  );
}
