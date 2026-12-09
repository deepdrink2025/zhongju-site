import { useEffect, useMemo, useRef, useState } from 'react';
import { publicSignupApi } from '../api';
import { fmtDateCN, fmtDayRange, weekdayCN } from '../activityTypes';
import { fmtDateTimeCN } from '../signupTypes';
import type { PublicSignup, SignupField } from '../signupTypes';

type Answers = Record<string, string | string[]>;

interface SubmitResult {
  code: string;
  codes: string[];
  people: { name: string; code: string }[];
  count: number;
  status: string;
  status_text: string;
  note: string;
  remaining: number | null;
}

const PHONE_RE = /^1[3-9]\d{9}$/;

function normalizePhone(v: string) {
  let s = v.replace(/[\s\-()（）]/g, '');
  if (s.startsWith('+86')) s = s.slice(3);
  else if (s.startsWith('0086')) s = s.slice(4);
  return s;
}

/** 新加一个人时，多选字段要先给空数组，否则受控 input 会报错 */
function emptyAnswers(fields: SignupField[]): Answers {
  const init: Answers = {};
  for (const f of fields) if (f.type === 'checkbox') init[f.key] = [];
  return init;
}

export default function SignupPage({ token }: { token: string }) {
  const [data, setData] = useState<PublicSignup | null>(null);
  const [error, setError] = useState('');
  const [people, setPeople] = useState<Answers[]>([{}]);
  const [agree, setAgree] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  const [lookup, setLookup] = useState<{ code: string; text: string } | null>(null);
  const [lookupCode, setLookupCode] = useState('');
  const [lookupMsg, setLookupMsg] = useState('');
  const [hp, setHp] = useState('');
  const mountedAt = useRef(Date.now());
  /** 提交锁：busy 是 state，同一帧内的两次点击都会看到 false，必须用 ref 兜一道 */
  const submitting = useRef(false);
  const localKey = `zj_signup_${token}`;

  useEffect(() => {
    // 报名页是"知道链接才能进"的页面，不该被搜索引擎收录
    let meta = document.querySelector('meta[name="robots"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'robots');
      document.head.appendChild(meta);
    }
    meta.setAttribute('content', 'noindex,nofollow');

    publicSignupApi<PublicSignup>(`/signup/${token}`)
      .then((d) => {
        setData(d);
        document.title = `${d.activity.title} · 报名`;
        setPeople([emptyAnswers(d.form.fields)]);
        // 同一浏览器报过名就提示一下，避免重复填
        try {
          const saved = localStorage.getItem(localKey);
          if (saved) setLookup({ code: saved, text: '' });
        } catch {
          /* 隐私模式下 localStorage 可能不可用 */
        }
      })
      .catch((e) => setError((e as Error).message));
  }, [token, localKey]);

  const fields = useMemo(() => (data?.form.fields || []).filter((f) => !f.hidden), [data]);
  const count = people.length;

  function setAnswer(personIndex: number, key: string, value: string | string[]) {
    setPeople((list) => list.map((p, i) => (i === personIndex ? { ...p, [key]: value } : p)));
    setErrors((e) => {
      const k = `${personIndex}:${key}`;
      if (!e[k]) return e;
      const next = { ...e };
      delete next[k];
      return next;
    });
  }

  function resize(next: number) {
    const target = Math.max(1, next);
    setPeople((list) => {
      if (target <= list.length) return list.slice(0, target);
      const add = Array.from({ length: target - list.length }, () => emptyAnswers(fields));
      return [...list, ...add];
    });
    setErrors({});
  }

  function validate() {
    const next: Record<string, string> = {};
    const prefix = (i: number) => (count > 1 ? `第 ${i + 1} 位：` : '');

    people.forEach((ans, i) => {
      for (const f of fields) {
        if (f.type === 'section') continue;
        const key = `${i}:${f.key}`;
        const v = ans[f.key];
        const empty = Array.isArray(v) ? v.length === 0 : !String(v ?? '').trim();
        if (f.required && empty) {
          next[key] = `${prefix(i)}请填写${f.label}`;
          continue;
        }
        if (empty) continue;
        if (f.type === 'phone' && !PHONE_RE.test(normalizePhone(String(v)))) {
          next[key] = `${prefix(i)}请填写 11 位手机号`;
        }
        if ((f.type === 'text' || f.type === 'textarea') && f.maxLength && String(v).length > f.maxLength) {
          next[key] = `${prefix(i)}不超过 ${f.maxLength} 字`;
        }
        if (f.type === 'number') {
          const n = Number(v);
          if (!Number.isFinite(n)) next[key] = `${prefix(i)}请填写数字`;
          else if (f.min != null && n < f.min) next[key] = `${prefix(i)}不能小于 ${f.min}`;
          else if (f.max != null && n > f.max) next[key] = `${prefix(i)}不能大于 ${f.max}`;
        }
      }
    });

    // 本批内部手机号不能重复（后端也会拦，这里先给个即时反馈）
    const phones = new Map<string, number>();
    people.forEach((ans, i) => {
      const pf = fields.find((f) => f.map === 'phone' && !f.hidden);
      if (!pf) return;
      const p = normalizePhone(String(ans[pf.key] ?? ''));
      if (!p) return;
      if (phones.has(p)) {
        next[`${i}:${pf.key}`] = `第 ${i + 1} 位与第 ${phones.get(p)! + 1} 位手机号重复`;
      } else {
        phones.set(p, i);
      }
    });

    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function submit() {
    if (submitting.current) return;
    setError('');
    if (!agree) {
      setError('请先勾选同意信息使用说明');
      return;
    }
    if (!validate()) {
      const first = document.querySelector('[data-field-error="1"]');
      first?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    submitting.current = true;
    setBusy(true);
    try {
      const r = await publicSignupApi<SubmitResult>(`/signup/${token}`, {
        method: 'POST',
        body: JSON.stringify({
          answers_list: people,
          _hp: hp,
          _t: Date.now() - mountedAt.current,
        }),
      });
      setResult(r);
      try {
        localStorage.setItem(localKey, r.code);
      } catch {
        /* ignore */
      }
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function queryByCode() {
    const code = lookupCode.trim().toUpperCase();
    if (!code) return;
    setLookupMsg('');
    try {
      const r = await publicSignupApi<{ status_text: string; name: string; headcount: number }>(
        `/signup/${token}/entry/${encodeURIComponent(code)}`
      );
      setLookup({ code, text: `${r.name} · ${r.status_text}` });
    } catch (e) {
      setLookupMsg((e as Error).message);
    }
  }

  if (error && !data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-6">
        <div className="max-w-sm text-center">
          <div className="text-base font-medium text-slate-700">打不开这个报名页</div>
          <p className="mt-2 text-sm text-slate-500">{error}</p>
          <p className="mt-4 text-xs text-slate-400">请向活动组织方确认链接是否正确，或让对方重新发送。</p>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-400">加载中…</div>
    );
  }

  const { activity, form } = data;

  // 报名成功页
  if (result) {
    const multi = result.people.length > 1;
    return (
      <div className="min-h-screen bg-slate-50 px-4 py-10">
        <div className="mx-auto max-w-[520px]">
          <div className="rounded-2xl bg-white px-6 py-8 text-center shadow-sm">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-2xl text-emerald-600">
              ✓
            </div>
            <h1 className="mt-4 text-lg font-bold text-slate-800">{result.status_text}</h1>
            <p className="mt-1 text-sm text-slate-500">{activity.title}</p>

            {multi ? (
              <div className="mt-5 space-y-2 rounded-xl bg-slate-50 px-4 py-3 text-left">
                <div className="text-xs text-slate-400">共 {result.people.length} 人，各自的报名号</div>
                {result.people.map((p) => (
                  <div key={p.code} className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-sm text-slate-700">{p.name}</span>
                    <span className="shrink-0 text-base font-semibold tracking-wider text-ct-700 tabular-nums">{p.code}</span>
                  </div>
                ))}
                <div className="pt-1 text-[11px] text-slate-400">签到时报各自的号，或截图保存</div>
              </div>
            ) : (
              <div className="mt-5 rounded-xl bg-slate-50 px-4 py-3">
                <div className="text-xs text-slate-400">报名号</div>
                <div className="mt-0.5 text-2xl font-bold tracking-wider text-ct-700 tabular-nums">{result.code}</div>
                <div className="mt-1 text-[11px] text-slate-400">现场签到时报这个号，或截图保存</div>
              </div>
            )}

            {result.note && <p className="mt-3 text-sm text-slate-600">{result.note}</p>}
            <p className="mt-2 text-xs text-slate-400">
              {fmtDayRange(activity.activity_date, activity.end_date)}
              {activity.location ? ` · ${activity.location}` : ''}
            </p>

            <div className="mt-6 border-t border-slate-100 pt-4 text-left">
              <div className="text-xs text-slate-400">查询报名状态</div>
              <div className="mt-1.5 flex gap-2">
                <input
                  className="input flex-1"
                  value={lookupCode}
                  onChange={(e) => setLookupCode(e.target.value)}
                  placeholder="输入报名号，如 BM-7F3K2A"
                />
                <button className="btn-plain shrink-0" onClick={queryByCode}>
                  查询
                </button>
              </div>
              {lookup?.text && <p className="mt-2 text-sm text-slate-600">{lookup.text}</p>}
              {lookupMsg && <p className="mt-2 text-xs text-red-500">{lookupMsg}</p>}
            </div>
          </div>
          <p className="mt-4 text-center text-[11px] text-slate-400">
            信息仅用于本次活动组织与联系，活动结束后按公司要求归档
          </p>
        </div>
      </div>
    );
  }

  const remaining = data.stats.remaining;

  return (
    <div className="min-h-screen bg-slate-50 pb-10">
      {data.cover_url && (
        <div className="h-40 w-full overflow-hidden bg-slate-200 sm:h-56">
          <img src={data.cover_url} alt="" className="h-full w-full object-cover" />
        </div>
      )}

      <div className="mx-auto max-w-[560px] px-4">
        <div className={`rounded-2xl bg-white px-5 py-5 shadow-sm ${data.cover_url ? '-mt-8 relative' : 'mt-4'}`}>
          <h1 className="text-lg font-bold leading-snug text-slate-800">{activity.title}</h1>
          <div className="mt-2 space-y-0.5 text-sm text-slate-500">
            <div>
              {fmtDateCN(activity.activity_date)}
              {weekdayCN(activity.activity_date) ? ` ${weekdayCN(activity.activity_date)}` : ''}
              {activity.end_date && activity.end_date !== activity.activity_date
                ? ` 至 ${fmtDateCN(activity.end_date)}`
                : ''}
            </div>
            {activity.location && <div>{activity.location}</div>}
            {activity.organizer && <div className="text-xs text-slate-400">主办：{activity.organizer}</div>}
          </div>
          {activity.tags.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {activity.tags.map((t) => (
                <span key={t} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-500">
                  {t}
                </span>
              ))}
            </div>
          )}
        </div>

        {!data.open ? (
          <div className="mt-4 rounded-2xl bg-white px-5 py-8 text-center shadow-sm">
            <div className="text-base font-medium text-slate-700">{data.reason_text || '报名已结束'}</div>
            <p className="mt-2 text-sm text-slate-500">如需参加，请联系活动组织方。</p>
            {data.stats.capacity != null && (
              <p className="mt-3 text-xs text-slate-400 tabular-nums">
                已报 {data.stats.used} / {data.stats.capacity} 人
              </p>
            )}
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            {lookup?.code && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs leading-5 text-amber-800">
                这台设备已经报过一次名（报名号 {lookup.code}）。
                如果是帮同事报，可以继续填写；同一手机号不能重复报名。
              </div>
            )}
            <div className="rounded-2xl bg-white px-5 py-5 shadow-sm">
              {form.intro && <p className="mb-4 whitespace-pre-wrap text-sm text-slate-600">{form.intro}</p>}
              {remaining != null && (
                <p className="mb-3 text-xs text-amber-600 tabular-nums">剩余名额 {remaining} 人</p>
              )}

              {form.group_enabled && (
                <div className="mb-4 flex items-center justify-between rounded-xl bg-slate-50 px-4 py-3">
                  <div>
                    <div className="text-sm text-slate-700">报名人数</div>
                    <div className="text-[11px] leading-4 text-slate-400">
                      替同事一起报，每人填一份信息，各自出报名号
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <button
                      className="h-8 w-8 rounded-full bg-white text-lg leading-none text-slate-600 ring-1 ring-slate-200 disabled:opacity-40"
                      disabled={count <= 1}
                      onClick={() => resize(count - 1)}
                      aria-label="减少一人"
                    >
                      −
                    </button>
                    <span className="w-6 text-center text-base font-medium tabular-nums text-slate-800">{count}</span>
                    <button
                      className="h-8 w-8 rounded-full bg-white text-lg leading-none text-slate-600 ring-1 ring-slate-200 disabled:opacity-40"
                      disabled={count >= form.group_max}
                      onClick={() => resize(count + 1)}
                      aria-label="增加一人"
                    >
                      +
                    </button>
                  </div>
                </div>
              )}

              <div className="space-y-4">
                {people.map((person, pi) => (
                  <div
                    key={pi}
                    className={count > 1 ? 'rounded-xl border border-slate-200 px-3 py-3' : ''}
                  >
                    {count > 1 && (
                      <div className="mb-3 flex items-center justify-between">
                        <span className="text-sm font-medium text-slate-700">
                          第 {pi + 1} 位
                          {pi === 0 && <span className="ml-1 text-xs font-normal text-slate-400">（本人）</span>}
                        </span>
                        {pi > 0 && (
                          <button
                            className="text-xs text-slate-400 hover:text-red-500"
                            onClick={() => resize(count - 1)}
                          >
                            移除
                          </button>
                        )}
                      </div>
                    )}
                    <div className="space-y-4">
                      {fields.map((f) => (
                        <FieldInput
                          key={f.key}
                          field={f}
                          value={person[f.key]}
                          error={errors[`${pi}:${f.key}`]}
                          onChange={(v) => setAnswer(pi, f.key, v)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <label className="mt-5 flex items-start gap-2 text-xs leading-5 text-slate-500">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={agree}
                  onChange={(e) => setAgree(e.target.checked)}
                />
                <span>
                  我已阅读并同意：所填信息仅用于本次活动组织与联系，不会用于其他用途；活动结束后按公司要求归档。
                  {form.group_enabled && '代他人报名时，已取得对方同意。'}
                </span>
              </label>

              {/* 蜜罐：正常用户看不见，机器人会填 */}
              <input
                type="text"
                name="_hp"
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                className="pointer-events-none absolute h-0 w-0 opacity-0"
                onChange={(e) => setHp(e.target.value)}
              />

              {error && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

              <button className="btn-primary mt-4 w-full py-3 text-base" disabled={busy} onClick={submit}>
                {busy ? '提交中…' : count > 1 ? `提交 ${count} 人报名` : '提交报名'}
              </button>

              {form.close_at && (
                <p className="mt-2 text-center text-[11px] text-slate-400">报名截止 {fmtDateTimeCN(form.close_at)}</p>
              )}
            </div>

            <p className="px-2 text-center text-[11px] leading-5 text-slate-400">
              {activity.organizer || '活动组织方'} · 如有疑问请直接联系组织方
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function FieldInput({
  field,
  value,
  error,
  onChange,
}: {
  field: SignupField;
  value: string | string[] | undefined;
  error?: string;
  onChange: (v: string | string[]) => void;
}) {
  if (field.type === 'section') {
    return (
      <div className="pt-1">
        <div className="text-sm font-medium text-slate-700">{field.label}</div>
        {field.placeholder && <div className="mt-0.5 text-xs text-slate-400">{field.placeholder}</div>}
      </div>
    );
  }

  const label = (
    <div className="mb-1.5 flex items-baseline gap-1">
      <span className="text-sm text-slate-700">{field.label}</span>
      {field.required && <span className="text-xs text-red-500">*</span>}
    </div>
  );

  const border = error ? 'ring-1 ring-red-300' : '';

  if (field.type === 'textarea') {
    return (
      <div data-field-error={error ? '1' : undefined}>
        {label}
        <textarea
          className={`input h-20 resize-y ${border}`}
          value={String(value ?? '')}
          maxLength={field.maxLength}
          placeholder={field.placeholder || ''}
          onChange={(e) => onChange(e.target.value)}
        />
        {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
      </div>
    );
  }

  if (field.type === 'radio' || field.type === 'select') {
    if (field.type === 'select') {
      return (
        <div data-field-error={error ? '1' : undefined}>
          {label}
          <select className={`input ${border}`} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
            <option value="">请选择</option>
            {(field.options || []).map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
          {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
        </div>
      );
    }
    return (
      <div data-field-error={error ? '1' : undefined}>
        {label}
        <div className="space-y-1.5">
          {(field.options || []).map((o) => (
            <label key={o} className="flex items-center gap-2 text-sm text-slate-600">
              <input type="radio" name={field.key} checked={value === o} onChange={() => onChange(o)} />
              {o}
            </label>
          ))}
        </div>
        {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
      </div>
    );
  }

  if (field.type === 'checkbox') {
    const list = Array.isArray(value) ? value : [];
    return (
      <div data-field-error={error ? '1' : undefined}>
        {label}
        <div className="space-y-1.5">
          {(field.options || []).map((o) => (
            <label key={o} className="flex items-center gap-2 text-sm text-slate-600">
              <input
                type="checkbox"
                checked={list.includes(o)}
                onChange={(e) => onChange(e.target.checked ? [...list, o] : list.filter((x) => x !== o))}
              />
              {o}
            </label>
          ))}
        </div>
        {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
      </div>
    );
  }

  const inputType =
    field.type === 'phone' ? 'tel' : field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text';

  return (
    <div data-field-error={error ? '1' : undefined}>
      {label}
      <input
        className={`input ${border}`}
        type={inputType}
        inputMode={field.type === 'phone' ? 'numeric' : undefined}
        maxLength={field.type === 'phone' ? 13 : field.maxLength}
        value={String(value ?? '')}
        placeholder={field.placeholder || (field.type === 'phone' ? '用于接收活动通知（选填）' : '')}
        onChange={(e) => onChange(e.target.value)}
      />
      {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
    </div>
  );
}
