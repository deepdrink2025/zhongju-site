import { useState } from 'react';
import {
  FIELD_TYPE_LABELS,
  QUICK_FIELDS,
  newFieldKey,
  splitOptions,
} from '../signupTypes';
import type { SignupDraft, SignupField, SignupFieldType } from '../signupTypes';

interface Props {
  draft: SignupDraft;
  onChange: (next: SignupDraft) => void;
  /** 已经有人报名：类型/选项/key 锁死，删字段降级为隐藏（方案 §3.3） */
  locked?: boolean;
  /** 已存在的字段 key，用来区分"老字段"与"这次新加的" */
  originalKeys?: string[];
  disabled?: boolean;
}

const CHOICE: SignupFieldType[] = ['radio', 'checkbox', 'select'];
const hasOptions = (t: SignupFieldType) => CHOICE.includes(t);

export default function SignupEditor({ draft, onChange, locked = false, originalKeys = [], disabled = false }: Props) {
  const [openField, setOpenField] = useState<number | null>(null);
  /**
   * 选项输入框单独留一份原始文本。
   * 直接拿 options 数组反拼的话，刚敲下的逗号会被"拆分 → 拼回"吃掉，根本打不出分隔符。
   */
  const [optionText, setOptionText] = useState<Record<string, string>>({});
  const set = (patch: Partial<SignupDraft>) => onChange({ ...draft, ...patch });

  const readOptions = (f: SignupField) => optionText[f.key] ?? (f.options || []).join('，');

  const writeOptions = (index: number, f: SignupField, raw: string) => {
    setOptionText((m) => ({ ...m, [f.key]: raw }));
    setField(index, { options: splitOptions(raw) });
  };

  const tidyOptions = (index: number, f: SignupField) => {
    const options = splitOptions(readOptions(f));
    setOptionText((m) => ({ ...m, [f.key]: options.join('，') }));
    setField(index, { options });
  };

  const setField = (index: number, patch: Partial<SignupField>) => {
    const fields = draft.fields.map((f, i) => (i === index ? { ...f, ...patch } : f));
    set({ fields });
  };

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= draft.fields.length) return;
    const fields = [...draft.fields];
    [fields[index], fields[target]] = [fields[target], fields[index]];
    set({ fields });
  };

  const remove = (index: number) => {
    const f = draft.fields[index];
    if (locked && originalKeys.includes(f.key)) {
      // 有历史答案的字段只隐藏，不删——删了数据就对不上了
      setField(index, { hidden: !f.hidden });
      return;
    }
    set({ fields: draft.fields.filter((_, i) => i !== index) });
  };

  const addField = (field?: SignupField) => {
    set({ fields: [...draft.fields, field || { key: newFieldKey(), type: 'text', label: '' }] });
    setOpenField(draft.fields.length);
  };

  return (
    <div className="space-y-4">
      {/* 基础设置 */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="label">名额上限（留空表示不限）</label>
          <input
            className="input"
            type="number"
            min={1}
            value={draft.capacity}
            disabled={disabled}
            onChange={(e) => set({ capacity: e.target.value })}
            placeholder="如 30"
          />
        </div>
        <div>
          <label className="label">报名截止（留空表示不限）</label>
          <input
            className="input"
            type="datetime-local"
            value={draft.close_at}
            disabled={disabled}
            onChange={(e) => set({ close_at: e.target.value })}
          />
        </div>
      </div>

      <div>
        <label className="label">报名说明（显示在报名页顶部）</label>
        <textarea
          className="input h-16 resize-y"
          value={draft.intro}
          disabled={disabled}
          onChange={(e) => set({ intro: e.target.value })}
          placeholder="如：限 30 人，先报先得；请提前 15 分钟到场"
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="label">报名成功后显示的话</label>
          <input
            className="input"
            value={draft.success_note}
            disabled={disabled}
            onChange={(e) => set({ success_note: e.target.value })}
            placeholder="如：报名成功，届时请提前 15 分钟到场"
          />
        </div>
        <div className="space-y-2 pt-1">
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input
              type="checkbox"
              checked={draft.need_review}
              disabled={disabled}
              onChange={(e) => set({ need_review: e.target.checked })}
            />
            需要审核（提交后为「待审核」，通过才算报名成功）
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input
              type="checkbox"
              checked={draft.group_enabled}
              disabled={disabled}
              onChange={(e) => set({ group_enabled: e.target.checked })}
            />
            允许一次报多人（每人各填一份完整信息）
          </label>
          {draft.group_enabled && (
            <div className="pl-6 text-sm text-slate-500">
              <div className="flex items-center gap-2">
                一次最多报
                <input
                  className="input w-20"
                  type="number"
                  min={2}
                  max={50}
                  value={draft.group_max}
                  disabled={disabled}
                  onChange={(e) => set({ group_max: Math.min(50, Math.max(2, Number(e.target.value) || 2)) })}
                />
                人
              </div>
              <div className="mt-1 text-[11px] leading-4 text-slate-400">
                报名页会出现 N 份表单，每人各自一个报名号；名额按人扣，不按次扣。
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 字段编辑 */}
      <div className="rounded-xl border border-slate-200">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-3 py-2">
          <span className="text-sm font-medium text-slate-700">报名字段</span>
          <span className="text-xs text-slate-400">共 {draft.fields.filter((f) => !f.hidden).length} 项</span>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {QUICK_FIELDS.map((q) => (
              <button
                key={q.label}
                type="button"
                className="rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-600 hover:bg-slate-200 disabled:opacity-50"
                disabled={disabled}
                onClick={() => addField(q.field())}
              >
                + {q.label}
              </button>
            ))}
            <button
              type="button"
              className="rounded-md bg-blue-50 px-2 py-1 text-xs text-blue-700 hover:bg-blue-100 disabled:opacity-50"
              disabled={disabled}
              onClick={() => addField()}
            >
              + 自定义
            </button>
          </div>
        </div>

        {locked && (
          <div className="border-b border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-700">
            已经有人报名了：字段类型、选项不能改；删除字段只会隐藏，历史答案保留；新增字段只能是选填。
          </div>
        )}

        <ul className="divide-y divide-slate-100">
          {draft.fields.map((f, i) => {
            const isOld = originalKeys.includes(f.key);
            const typeLocked = locked && isOld;
            const expanded = openField === i;
            return (
              <li key={f.key} className={`px-3 py-2 ${f.hidden ? 'opacity-50' : ''}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex shrink-0 flex-col">
                    <button
                      type="button"
                      className="text-[10px] leading-3 text-slate-400 hover:text-slate-600 disabled:opacity-30"
                      disabled={disabled || i === 0}
                      onClick={() => move(i, -1)}
                      aria-label="上移"
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      className="text-[10px] leading-3 text-slate-400 hover:text-slate-600 disabled:opacity-30"
                      disabled={disabled || i === draft.fields.length - 1}
                      onClick={() => move(i, 1)}
                      aria-label="下移"
                    >
                      ▼
                    </button>
                  </div>

                  <input
                    className="input min-w-0 flex-1"
                    value={f.label}
                    disabled={disabled}
                    onChange={(e) => setField(i, { label: e.target.value })}
                    placeholder="字段名称，如 单位"
                  />

                  <select
                    className="select w-28 shrink-0"
                    value={f.type}
                    disabled={disabled || typeLocked}
                    onChange={(e) => setField(i, { type: e.target.value as SignupFieldType })}
                  >
                    {(Object.keys(FIELD_TYPE_LABELS) as SignupFieldType[]).map((t) => (
                      <option key={t} value={t}>
                        {FIELD_TYPE_LABELS[t]}
                      </option>
                    ))}
                  </select>

                  {f.type !== 'section' && (
                    <label className="shrink-0 whitespace-nowrap text-xs text-slate-500">
                      <input
                        type="checkbox"
                        className="mr-1"
                        checked={Boolean(f.required)}
                        disabled={disabled}
                        onChange={(e) => setField(i, { required: e.target.checked })}
                      />
                      必填
                    </label>
                  )}

                  <button
                    type="button"
                    className="shrink-0 text-xs text-slate-400 hover:text-slate-600"
                    onClick={() => setOpenField(expanded ? null : i)}
                  >
                    {expanded ? '收起' : '更多'}
                  </button>
                  <button
                    type="button"
                    className="shrink-0 text-xs text-red-500 hover:text-red-600 disabled:opacity-40"
                    disabled={disabled}
                    onClick={() => remove(i)}
                  >
                    {locked && isOld ? (f.hidden ? '恢复' : '隐藏') : '删除'}
                  </button>
                </div>

                {expanded && (
                  <div className="mt-2 space-y-2 rounded-lg bg-slate-50 px-3 py-2">
                    {f.type !== 'section' && (
                      <div>
                        <label className="label">输入提示（可不填）</label>
                        <input
                          className="input"
                          value={f.placeholder || ''}
                          disabled={disabled}
                          onChange={(e) => setField(i, { placeholder: e.target.value })}
                        />
                      </div>
                    )}
                    {hasOptions(f.type) && (
                      <div>
                        <label className="label">选项（逗号或换行隔开，最多 20 个）</label>
                        <textarea
                          className="input h-16 resize-y"
                          value={readOptions(f)}
                          disabled={disabled || typeLocked}
                          placeholder={'如：需要，不需要\n或一行一个'}
                          onChange={(e) => writeOptions(i, f, e.target.value)}
                          onBlur={() => tidyOptions(i, f)}
                        />
                        <div className="mt-1 text-[11px] text-slate-400">
                          已识别 {splitOptions(readOptions(f)).length} 个选项
                        </div>
                      </div>
                    )}
                    {f.type === 'text' || f.type === 'textarea' ? (
                      <div>
                        <label className="label">最多字数</label>
                        <input
                          className="input w-28"
                          type="number"
                          min={1}
                          value={f.maxLength ?? (f.type === 'textarea' ? 300 : 50)}
                          disabled={disabled}
                          onChange={(e) => setField(i, { maxLength: Number(e.target.value) || undefined })}
                        />
                      </div>
                    ) : null}
                    <div className="text-[11px] text-slate-400">字段标识：{f.key}（创建后不再变，历史答案靠它对位）</div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
