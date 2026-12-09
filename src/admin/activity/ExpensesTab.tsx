import { useEffect, useMemo, useRef, useState } from 'react';
import { activityApi, activityExpenseFileUrl, uploadExpenseFile } from '../api';
import Modal from '../components/Modal';
import { EXPENSE_CATEGORIES, fmtDateCN, fmtSize } from '../activityTypes';
import type { ActivityDetailData, Expense, ExpenseCategory, ExpenseFile } from '../activityTypes';

const fmtMoney = (n: number) =>
  `¥${Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** 金额显示：万元起步太长时缩写 */
const fmtMoneyShort = (n: number) => (n >= 100000 ? `¥${(n / 10000).toFixed(1)} 万` : fmtMoney(n));

interface Props {
  data: ActivityDetailData;
  reload: () => void;
  canEdit: boolean;
}

/** 一行台账的编辑态（新增和修改共用） */
interface ExpenseDraft {
  category: ExpenseCategory;
  amount: string;
  item: string;
  paid_at: string;
  payer: string;
  day_id: string;
}

const emptyDraft = (): ExpenseDraft => ({
  category: '其他',
  amount: '',
  item: '',
  paid_at: new Date().toISOString().slice(0, 10),
  payer: '',
  day_id: '0',
});

export default function ExpensesTab({ data, reload, canEdit }: Props) {
  const { activity, days, expenses } = data;
  const [budgetTotal, setBudgetTotal] = useState(activity.budget_total == null ? '' : String(activity.budget_total));
  const [budgetItems, setBudgetItems] = useState<Record<string, string>>(
    Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c, activity.budget_items?.[c] != null ? String(activity.budget_items[c]) : '']))
  );
  const [budgetBusy, setBudgetBusy] = useState(false);
  const [budgetMsg, setBudgetMsg] = useState('');

  const [draft, setDraft] = useState<ExpenseDraft>(emptyDraft());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<ExpenseDraft>(emptyDraft());
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  // 行内 ＋ 上传凭证给已有花销用的隐藏 input
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploadingFor, setUploadingFor] = useState<number | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  // 提示自动消失，不能一直挂着
  const msgTimer = useRef<number | null>(null);
  const [fileMsg, setFileMsg] = useState('');
  const fileTimer = useRef<number | null>(null);
  const flashMsg = (text: string, ms = 4000) => {
    setMsg(text);
    if (msgTimer.current) window.clearTimeout(msgTimer.current);
    msgTimer.current = window.setTimeout(() => setMsg(''), ms);
  };
  const flashFileMsg = (text: string, ms = 5000) => {
    setFileMsg(text);
    if (fileTimer.current) window.clearTimeout(fileTimer.current);
    fileTimer.current = window.setTimeout(() => setFileMsg(''), ms);
  };
  // 在线预览：页面内弹窗看图/PDF，不用下载
  const [preview, setPreview] = useState<{ e: Expense; f: ExpenseFile } | null>(null);

  // 暂存凭证：选完只留在本地，点「记一笔」时才随记录一起上传——台账里不会提前冒出明细
  const stagedRef = useRef<HTMLInputElement>(null);
  const [staged, setStaged] = useState<File[]>([]);
  function pickStaged(files: FileList | null) {
    // 关键：同步快照——onChange 里会清 input.value，FileList 是活引用，不能留着后面再取
    const list = Array.from(files || []);
    if (list.length) setStaged((prev) => [...prev, ...list]);
  }

  async function handlePickFiles(files: FileList | null) {
    const list = Array.from(files || []);
    const expenseId = uploadingFor;
    setUploadingFor(null);
    if (!list.length || !expenseId) return;
    setFileBusy(true);
    setFileMsg('');
    try {
      for (const f of list) {
        await uploadExpenseFile(activity.id, expenseId, f);
      }
      reload();
    } catch (e) {
      flashFileMsg(`${(e as Error).message}`);
    } finally {
      setFileBusy(false);
    }
  }

  async function removeFile(e: Expense, f: ExpenseFile) {
    if (!confirm(`删除凭证「${f.original_name}」？文件会一并删除。`)) return;
    setFileBusy(true);
    setFileMsg('');
    try {
      await activityApi(`/activities/${activity.id}/expenses/${e.id}/files/${f.id}`, { method: 'DELETE' });
      reload();
    } catch (err) {
      setFileMsg((err as Error).message);
    } finally {
      setFileBusy(false);
    }
  }

  /** 一张凭证片：点击页面内弹窗在线预览（图片直接看，PDF 内嵌渲染） */
  function FileChip({ e, f }: { e: Expense; f: ExpenseFile }) {
    const downloadHref = activityExpenseFileUrl(activity.id, f.id, 'download');
    return (
      <span className="group/chip relative inline-flex">
        <button
          className="cursor-zoom-in"
          title={`${f.original_name}（点击在线预览）`}
          onClick={() => setPreview({ e, f })}
        >
          {f.is_image ? (
            <img src={activityExpenseFileUrl(activity.id, f.id, 'display')} alt={f.original_name} className="h-8 w-11 rounded border border-slate-200 object-cover" loading="lazy" />
          ) : (
            <span className="flex h-8 items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 text-[11px] text-slate-600 hover:bg-slate-100">
              📄 <span className="max-w-[80px] truncate">{f.original_name}</span>
            </span>
          )}
        </button>
        {canEdit && (
          <button
            className="absolute -right-1.5 -top-1.5 hidden h-4 w-4 items-center justify-center rounded-full bg-slate-600 text-[10px] leading-none text-white group-hover/chip:flex"
            title="删除凭证"
            onClick={() => removeFile(e, f)}
          >
            ✕
          </button>
        )}
        <a href={downloadHref} download className="absolute -bottom-1.5 -right-1.5 hidden" aria-label="下载">
          ↓
        </a>
      </span>
    );
  }

  const budgetKey = `${activity.budget_from_plan}|${activity.budget_total}|${JSON.stringify(activity.budget_items || {})}`;
  const dirtyBudgetRef = useRef(false);
  useEffect(() => {
    if (dirtyBudgetRef.current) return;
    setBudgetTotal(activity.budget_total == null ? '' : String(activity.budget_total));
    setBudgetItems(
      Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c, activity.budget_items?.[c] != null ? String(activity.budget_items[c]) : '']))
    );
  }, [budgetKey, activity]);

  const dirtyBudget = useMemo(() => {
    const origTotal = activity.budget_total == null ? '' : String(activity.budget_total);
    if (budgetTotal !== origTotal) return true;
    return EXPENSE_CATEGORIES.some((c) => {
      const orig = activity.budget_items?.[c] != null ? String(activity.budget_items[c]) : '';
      return (budgetItems[c] || '') !== orig;
    });
  }, [activity, budgetTotal, budgetItems]);
  dirtyBudgetRef.current = dirtyBudget;

  const planBudget = data.plan_budget;
  const planHasBudget = Boolean(
    planBudget && (planBudget.total != null || Object.keys(planBudget.items || {}).length > 0)
  );
  const planBudgetText = (() => {
    if (!planBudget) return '';
    const parts = EXPENSE_CATEGORIES.filter((c) => planBudget.items?.[c] != null).map((c) => `${c} ${planBudget.items[c]}`);
    if (planBudget.total != null) parts.push(`合计 ${planBudget.total}`);
    return parts.join('，');
  })();

  const totals = useMemo(() => {
    const byCategory: Record<string, number> = {};
    let sum = 0;
    for (const e of expenses) {
      byCategory[e.category] = (byCategory[e.category] || 0) + e.amount;
      sum += e.amount;
    }
    return { byCategory, sum };
  }, [expenses]);

  const shown = categoryFilter ? expenses.filter((e) => e.category === categoryFilter) : expenses;
  const dayName = (dayId: number | null) => days.find((d) => d.id === dayId)?.label || '';

  function draftToBody(d: ExpenseDraft) {
    return {
      category: d.category,
      // 金额留空按 0 记——什么都不填也能记一笔
      amount: d.amount === '' ? 0 : Number(d.amount),
      item: d.item,
      paid_at: d.paid_at || null,
      payer: d.payer,
      day_id: Number(d.day_id) || null,
    };
  }

  function draftValid(d: ExpenseDraft): string {
    // 只拦非法数字：留空允许（按 0 记），填了必须是合法的非负金额
    if (d.amount !== '' && (!Number.isFinite(Number(d.amount)) || Number(d.amount) < 0)) return '金额格式不对';
    return '';
  }

  async function saveBudget() {
    setBudgetBusy(true);
    setBudgetMsg('');
    try {
      await activityApi(`/activities/${activity.id}/budget`, {
        method: 'PUT',
        body: JSON.stringify({
          budget_total: budgetTotal === '' ? null : Number(budgetTotal),
          budget_items: Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c, budgetItems[c] === '' ? 0 : Number(budgetItems[c])])),
        }),
      });
      setBudgetMsg('预算已保存');
      dirtyBudgetRef.current = false;
      reload();
    } catch (e) {
      setBudgetMsg((e as Error).message);
    } finally {
      setBudgetBusy(false);
    }
  }

  async function citePlanBudget() {
    const hasLocal = budgetTotal !== '' || EXPENSE_CATEGORIES.some((c) => budgetItems[c]);
    if (
      hasLocal &&
      !window.confirm('用策划方案里的预算覆盖当前数字？覆盖后方案再改，这里会跟着变，直到你再次点「保存预算」。')
    ) {
      return;
    }
    setBudgetBusy(true);
    setBudgetMsg('');
    try {
      const r = await activityApi<{ budget_total: number | null; budget_items: Record<string, number> }>(
        `/activities/${activity.id}/budget`,
        { method: 'PUT', body: JSON.stringify({ follow_plan: true }) }
      );
      dirtyBudgetRef.current = false;
      setBudgetTotal(r.budget_total == null ? '' : String(r.budget_total));
      setBudgetItems(
        Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c, r.budget_items?.[c] != null ? String(r.budget_items[c]) : '']))
      );
      setBudgetMsg('已引用策划方案的预算');
      reload();
    } catch (e) {
      setBudgetMsg((e as Error).message);
    } finally {
      setBudgetBusy(false);
    }
  }

  async function addExpense() {
    const bad = draftValid(draft);
    if (bad) return flashMsg(bad);
    setBusy(true);
    try {
      const r = await activityApi<{ id: number }>(`/activities/${activity.id}/expenses`, {
        method: 'POST',
        body: JSON.stringify(draftToBody(draft)),
      });
      // 暂存的凭证此时才随记录上传；staged 是 state 快照，没有 FileList 活引用问题
      const fail: string[] = [];
      for (const f of staged) {
        try {
          await uploadExpenseFile(activity.id, r.id, f);
        } catch (e) {
          fail.push(`${f.name}：${(e as Error).message}`);
        }
      }
      setDraft({ ...emptyDraft(), category: draft.category, payer: draft.payer });
      setStaged([]);
      flashMsg(fail.length ? `已记账，但凭证没传上去：${fail.join('；')}（可稍后在该行点 ＋ 重传）` : '已记账');
      reload();
    } catch (e) {
      flashMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function updateExpense(id: number) {
    const bad = draftValid(editDraft);
    if (bad) return setMsg(bad);
    setBusy(true);
    setMsg('');
    try {
      await activityApi(`/activities/${activity.id}/expenses/${id}`, { method: 'PATCH', body: JSON.stringify(draftToBody(editDraft)) });
      setEditing(null);
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function removeExpense(e: Expense) {
    if (!confirm(`删除这笔「${e.category} ${fmtMoney(e.amount)}」的记录？`)) return;
    try {
      await activityApi(`/activities/${activity.id}/expenses/${e.id}`, { method: 'DELETE' });
      reload();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  function startEdit(e: Expense) {
    setEditing(e.id);
    setMsg('');
    setEditDraft({
      category: e.category,
      amount: String(e.amount),
      item: e.item || '',
      paid_at: e.paid_at ? String(e.paid_at).slice(0, 10) : '',
      payer: e.payer || '',
      day_id: e.day_id ? String(e.day_id) : '0',
    });
  }

  function exportCsv() {
    const head = ['日期', '类别', '用途', '金额', '归属分段', '经手人', '凭证数', '凭证文件', '录入时间'];
    const rows = [...expenses]
      .sort((a, b) => (a.paid_at || '').localeCompare(b.paid_at || '') || a.id - b.id)
      .map((e) => [
        e.paid_at || '',
        e.category,
        e.item || '',
        e.amount.toFixed(2),
        dayName(e.day_id),
        e.payer || '',
        String(e.files.length),
        e.files.map((f) => f.original_name).join('；'),
        fmtDateCN(e.created_at),
      ]);
    const summary = ['', '', '合计', totals.sum.toFixed(2), '', '', '', '', ''];
    const csv = '\uFEFF' + [head, ...rows, summary].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${activity.title}-花销台账.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div className="space-y-4">
      {/* 预算与比对 */}
      <div className="card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto">
            <div className="text-sm font-medium text-slate-700">预算与比对</div>
            <div className="text-xs text-slate-400">
              {activity.budget_from_plan
                ? `预算引自策划方案${planBudgetText ? `（${planBudgetText}）` : ''}。在这里改完并保存后，以台账为准，再改方案不会覆盖。`
                : planHasBudget
                  ? `策划方案里的预算：${planBudgetText}。引用后会填到下面，之后仍可修改。`
                  : '策划方案里还没有可识别的预算数字，可以直接在这里填写。实际花销会自动对着比。'}
            </div>
          </div>
          {canEdit && !activity.budget_from_plan && planHasBudget && (
            <button className="btn-plain" disabled={budgetBusy} onClick={citePlanBudget}>
              引用策划预算
            </button>
          )}
          {canEdit && (
            <button className="btn-primary" disabled={budgetBusy || !dirtyBudget} onClick={() => saveBudget()}>
              {budgetBusy ? '保存中…' : '保存预算'}
            </button>
          )}
        </div>
        {budgetMsg && <p className={`mt-2 text-sm ${budgetMsg === '预算已保存' ? 'text-emerald-600' : 'text-red-600'}`}>{budgetMsg}</p>}

        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl bg-slate-50 px-3 py-2">
            <label className="label">总预算</label>
            <input
              type="number"
              min="0"
              step="0.01"
              className="input"
              placeholder="未填"
              value={budgetTotal}
              disabled={!canEdit}
              onChange={(e) => setBudgetTotal(e.target.value)}
            />
          </div>
          <div className="rounded-xl bg-slate-50 px-3 py-2">
            <div className="label">已支出</div>
            <div className="py-1.5 text-lg font-semibold tabular-nums text-slate-800">{fmtMoneyShort(totals.sum)}</div>
          </div>
          <div className="rounded-xl bg-slate-50 px-3 py-2">
            <div className="label">结余（预算 − 支出）</div>
            <div className={`py-1.5 text-lg font-semibold tabular-nums ${budgetTotal === '' ? 'text-slate-300' : totals.sum > Number(budgetTotal) ? 'text-red-600' : 'text-emerald-600'}`}>
              {budgetTotal === '' ? '—' : fmtMoneyShort(Number(budgetTotal) - totals.sum)}
            </div>
          </div>
          <div className="rounded-xl bg-slate-50 px-3 py-2">
            <div className="label">记录笔数</div>
            <div className="py-1.5 text-lg font-semibold tabular-nums text-slate-800">{expenses.length}</div>
          </div>
        </div>

        {/* 分类别预算 vs 实际 */}
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
          {EXPENSE_CATEGORIES.map((c) => {
            const budget = Number(budgetItems[c] || 0);
            const used = totals.byCategory[c] || 0;
            const over = budget > 0 && used > budget;
            const ratio = budget > 0 ? Math.min(100, (used / budget) * 100) : used > 0 ? 100 : 0;
            return (
              <div key={c} className="rounded-lg border border-slate-100 px-2 py-1.5">
                {/* 类别名常驻显示，不能只靠 placeholder——填了数字之后就看不见是哪一项了 */}
                <div className="text-[11px] font-medium text-slate-500">{c}</div>
                {canEdit ? (
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="input h-7 border-0 bg-transparent px-0 text-xs font-medium shadow-none focus:ring-0"
                    placeholder="预算"
                    value={budgetItems[c] || ''}
                    onChange={(e) => setBudgetItems({ ...budgetItems, [c]: e.target.value })}
                  />
                ) : (
                  <div className="truncate text-xs font-medium text-slate-600">
                    {budget > 0 ? fmtMoneyShort(budget) : '未填'}
                  </div>
                )}
                <div className="mt-1 h-1 w-full rounded bg-slate-100">
                  <div className={`h-1 rounded ${over ? 'bg-red-500' : 'bg-ct-600'}`} style={{ width: `${ratio}%` }} />
                </div>
                <div className={`mt-1 text-[11px] tabular-nums ${over ? 'text-red-600' : 'text-slate-400'}`}>
                  {fmtMoneyShort(used)}
                  {budget > 0 ? ` / ${fmtMoneyShort(budget)}` : ''}
                </div>
              </div>
              );
          })}
        </div>
      </div>

      {/* 记一笔：每个字段上方都有说明标签 */}
      {canEdit && (
        <div className="card">
          <div className="text-sm font-medium text-slate-700">记一笔</div>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div className="w-28 shrink-0">
              <label className="label">类别</label>
              <select className="select" value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value as ExpenseCategory })}>
                {EXPENSE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="w-32 shrink-0">
              <label className="label">金额（元）</label>
              <input type="number" min="0" step="0.01" className="input" placeholder="0.00" value={draft.amount} onChange={(e) => setDraft({ ...draft, amount: e.target.value })} />
            </div>
            <div className="min-w-[180px] flex-1">
              <label className="label">用途</label>
              <input className="input" placeholder="这笔钱花在哪，如：横幅制作" value={draft.item} onChange={(e) => setDraft({ ...draft, item: e.target.value })} />
            </div>
            <div className="w-40 shrink-0">
              <label className="label">花费日期</label>
              <input type="date" className="input" value={draft.paid_at} onChange={(e) => setDraft({ ...draft, paid_at: e.target.value })} />
            </div>
            <div className="w-44 shrink-0">
              <label className="label">归属分段（可选）</label>
              <select className="select" value={draft.day_id} onChange={(e) => setDraft({ ...draft, day_id: e.target.value })}>
                <option value="0">不归属分段</option>
                {days.map((d) => (
                  <option key={d.id} value={d.id}>{d.label}</option>
                ))}
              </select>
            </div>
            <div className="w-32 shrink-0">
              <label className="label">经手人</label>
              <input className="input" placeholder="谁经手的" value={draft.payer} onChange={(e) => setDraft({ ...draft, payer: e.target.value })} />
            </div>
            <div className="flex items-end gap-2">
              <button
                className="btn-plain shrink-0"
                onClick={() => stagedRef.current?.click()}
                title="凭证先暂存，点「记一笔」时才随记录一起上传"
              >
                ＋ 上传凭证
              </button>
              <button className="btn-primary shrink-0" disabled={busy} onClick={addExpense}>
                {busy ? '保存中…' : '记一笔'}
              </button>
            </div>
            <input ref={stagedRef} type="file" accept="image/*,application/pdf" multiple className="hidden" onChange={(e) => { pickStaged(e.target.files); e.target.value = ''; }} />
          </div>
          {staged.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-400">暂存凭证（点「记一笔」后随记录上传）：</span>
              {staged.map((f, i) => (
                <span key={`${f.name}-${i}`} className="group/staged inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-600">
                  {f.type.startsWith('image/') ? '🖼️' : '📄'} <span className="max-w-[120px] truncate">{f.name}</span>
                  <span className="text-slate-300">·</span> {fmtSize(f.size)}
                  <button
                    className="text-slate-400 hover:text-red-500"
                    title="移除"
                    onClick={() => setStaged((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    ✕
                  </button>
                </span>
              ))}
              <button className="text-xs text-slate-400 hover:underline" onClick={() => setStaged([])}>
                全部移除
              </button>
            </div>
          )}
          {msg && <p className={`mt-2 text-sm ${msg === '已记账' ? 'text-emerald-600' : 'text-red-600'}`}>{msg}</p>}
        </div>
      )}

      {/* 台账列表 */}
      <div className="card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="text-sm font-medium text-slate-700">台账明细</div>
          <select className="select ml-auto w-36" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
            <option value="">全部类别</option>
            {EXPENSE_CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
          <button className="btn-plain" disabled={!expenses.length} onClick={exportCsv}>
            导出 CSV
          </button>
        </div>

        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-left text-xs text-slate-400">
                <th className="py-2 pr-3 font-normal">日期</th>
                <th className="py-2 pr-3 font-normal">类别</th>
                <th className="py-2 pr-3 font-normal">用途</th>
                <th className="py-2 pr-3 font-normal">凭证</th>
                <th className="py-2 pr-3 text-right font-normal">金额</th>
                <th className="hidden py-2 pr-3 font-normal sm:table-cell">归属分段</th>
                <th className="hidden py-2 pr-3 font-normal sm:table-cell">经手人</th>
                <th className="py-2 font-normal">操作</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-sm text-slate-400">
                    {expenses.length === 0
                      ? '还没有花销记录，活动中的每笔开销在上面记一笔，结束后就是现成的审计台账。'
                      : '这个类别下还没有记录。'}
                  </td>
                </tr>
              ) : (
                shown.map((e) =>
                  editing === e.id ? (
                    <tr key={e.id} className="border-b border-slate-50 bg-amber-50/40">
                      <td colSpan={7} className="py-2 pr-3">
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
                          <select className="select" value={editDraft.category} onChange={(ev) => setEditDraft({ ...editDraft, category: ev.target.value as ExpenseCategory })}>
                            {EXPENSE_CATEGORIES.map((c) => (
                              <option key={c} value={c}>{c}</option>
                            ))}
                          </select>
                          <input type="number" min="0" step="0.01" className="input" value={editDraft.amount} onChange={(ev) => setEditDraft({ ...editDraft, amount: ev.target.value })} />
                          <input className="input sm:col-span-2" placeholder="用途" value={editDraft.item} onChange={(ev) => setEditDraft({ ...editDraft, item: ev.target.value })} />
                          <input type="date" className="input" value={editDraft.paid_at} onChange={(ev) => setEditDraft({ ...editDraft, paid_at: ev.target.value })} />
                          <select className="select" value={editDraft.day_id} onChange={(ev) => setEditDraft({ ...editDraft, day_id: ev.target.value })}>
                            <option value="0">不归属分段</option>
                            {days.map((d) => (
                              <option key={d.id} value={d.id}>{d.label}</option>
                            ))}
                          </select>
                          <input className="input sm:col-span-2" placeholder="经手人" value={editDraft.payer} onChange={(ev) => setEditDraft({ ...editDraft, payer: ev.target.value })} />
                          <div className="flex gap-2 sm:col-span-2">
                            <button className="btn-primary" disabled={busy} onClick={() => updateExpense(e.id)}>保存</button>
                            <button className="btn-plain" onClick={() => setEditing(null)}>取消</button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  ) : (
                    <tr key={e.id} className="border-b border-slate-50 hover:bg-slate-50">
                      <td className="py-2 pr-3 tabular-nums text-slate-600">{e.paid_at || '—'}</td>
                      <td className="py-2 pr-3">
                        <span className="inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">{e.category}</span>
                      </td>
                      <td className="max-w-[240px] truncate py-2 pr-3 text-slate-700">{e.item || '—'}</td>
                      <td className="py-2 pr-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {e.files.map((f) => (
                            <FileChip key={f.id} e={e} f={f} />
                          ))}
                          {canEdit && (
                            <button
                              className="flex h-8 w-8 items-center justify-center rounded border border-dashed border-slate-300 text-slate-400 hover:border-ct-500 hover:text-ct-600"
                              title="上传凭证（图片/PDF，20MB 内）"
                              disabled={fileBusy}
                              onClick={() => {
                                setUploadingFor(e.id);
                                fileRef.current?.click();
                              }}
                            >
                              ＋
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2 pr-3 text-right font-medium tabular-nums text-slate-800">{fmtMoney(e.amount)}</td>
                      <td className="hidden py-2 pr-3 text-slate-500 sm:table-cell">{dayName(e.day_id) || '—'}</td>
                      <td className="hidden py-2 pr-3 text-slate-500 sm:table-cell">{e.payer || '—'}</td>
                      <td className="py-2">
                        {canEdit ? (
                          <div className="flex items-center gap-2">
                            <button className="text-xs text-ct-700 hover:underline" onClick={() => startEdit(e)}>改</button>
                            <button className="text-xs text-slate-400 hover:text-red-500 hover:underline" onClick={() => removeExpense(e)}>删</button>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-300">—</span>
                        )}
                      </td>
                    </tr>
                  )
                ))
              }
              </tbody>
              <tfoot>
                <tr className="border-t border-slate-200 text-sm">
                  <td colSpan={4} className="py-2 font-medium text-slate-600">合计（{shown.length} 笔）</td>
                  <td className="py-2 pr-3 text-right font-semibold tabular-nums text-slate-800">{fmtMoney(shown.reduce((s, e) => s + e.amount, 0))}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            </table>
          </div>
        {fileMsg && <p className="mt-2 text-sm text-red-600">{fileMsg}</p>}
        <input ref={fileRef} type="file" accept="image/*,application/pdf" multiple className="hidden" onChange={(e) => handlePickFiles(e.target.files)} />
      </div>

      {/* 凭证在线预览：图片直接看，PDF 内嵌渲染（浏览器原生） */}
      {preview && (
        <Modal title={`凭证预览 · ${preview.e.category}${preview.e.item ? `（${preview.e.item}）` : ''}`} wide onClose={() => setPreview(null)}>
          <div className="space-y-2">
            {preview.f.is_image ? (
              <img
                src={activityExpenseFileUrl(activity.id, preview.f.id, 'display')}
                alt={preview.f.original_name}
                className="max-h-[70vh] w-full rounded-lg border border-slate-200 bg-slate-50 object-contain"
              />
            ) : (
              <iframe
                src={activityExpenseFileUrl(activity.id, preview.f.id, 'display')}
                title={preview.f.original_name}
                className="h-[70vh] w-full rounded-lg border border-slate-200 bg-slate-50"
              />
            )}
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>
                {preview.f.original_name} · {fmtSize(preview.f.size)}
              </span>
              <a href={activityExpenseFileUrl(activity.id, preview.f.id, 'download')} download className="text-ct-700 hover:underline">
                下载原件 ↓
              </a>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
