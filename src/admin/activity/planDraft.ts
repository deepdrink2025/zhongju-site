import { useEffect, useState } from 'react';

export interface PlanDraft {
  base_revision?: string;
  title: string;
  body: string;
}

// 浏览器禁用存储或空间不足时，仍保留当前页面会话内的修改。
const fallback = new Map<string, PlanDraft | null>();

export function planDraftKey(userId: number, activityId: number) {
  return `zj_plan_draft:${userId}:${activityId}`;
}

export function readPlanDraft(key: string): PlanDraft | null {
  if (fallback.has(key)) return fallback.get(key) ?? null;
  try {
    const d = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (typeof d?.body !== 'string' || typeof d.title !== 'string' ||
        typeof d.base_revision !== 'string' || !d.base_revision) return null;
    return { title: d.title, body: d.body, base_revision: d.base_revision };
  } catch {
    return null;
  }
}

export function storePlanDraft(key: string, draft: PlanDraft | null) {
  if (draft && !draft.base_revision) {
    fallback.set(key, draft);
    return false;
  }
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
    fallback.delete(key);
    return true;
  } catch {
    fallback.set(key, draft);
    return false;
  }
}

export function samePlanDraft(a: PlanDraft | null, b: PlanDraft | null) {
  return a?.base_revision === b?.base_revision && a?.title === b?.title && a?.body === b?.body;
}

export function usePlanDraft(userId: number, activityId: number) {
  const key = planDraftKey(userId, activityId);
  const read = () => ({ key, draft: readPlanDraft(key), persisted: !fallback.has(key) });
  const [entry, setEntry] = useState(read);
  if (entry.key !== key) setEntry(read());
  const draft = entry.key === key ? entry.draft : null;
  const dirty = Boolean(draft);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  function update(next: PlanDraft | null) {
    // 保存请求返回前可能已切换页签并继续编辑，不能清掉后来的修改。
    if ((!next || next.base_revision !== draft?.base_revision) && !samePlanDraft(readPlanDraft(key), draft)) return;
    const persisted = storePlanDraft(key, next);
    setEntry(prev => prev.key === key ? { key, draft: next, persisted } : prev);
  }

  return { draft, persisted: entry.persisted, update };
}
