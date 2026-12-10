import { api, ApiError } from './api';
import { CARD_API_BASE } from '../config';

type Target = {
  purpose: 'contract' | 'asset' | 'expense' | 'avatar';
  target: number | string;
  activity?: number;
  day?: number | null;
  note?: string;
};
type Session<T> = {
  result?: T;
  form?: { url: string; fields: Record<string, string> };
  received?: number[];
  partSize?: number;
  sealed?: boolean;
};

export async function directUpload<T>(
  file: File,
  target: Target,
  progress?: (n: number) => void
): Promise<T> {
  const base = (target.purpose === 'avatar' ? CARD_API_BASE : '') + '/api/uploads';
  const key = 'zj-upload:' + JSON.stringify([target, file.name, file.size, file.lastModified]);
  const call = <R>(path: string, method = 'GET', data?: unknown) =>
    api<R>(path, { method, body: data ? JSON.stringify(data) : undefined }, base);
  let id = sessionStorage.getItem(key);
  let session: Session<T> | undefined;
  if (id) {
    try {
      session = await call<Session<T>>('/' + id);
    } catch (e) {
      if (!(e instanceof ApiError) || ![403, 404].includes(e.status)) throw e;
      sessionStorage.removeItem(key);
      id = null;
    }
  }
  if (!session) {
    const created = await call<{ id: string }>('', 'POST', {
      ...target,
      name: file.name,
      size: file.size,
      mime: file.type,
    });
    id = created.id;
    sessionStorage.setItem(key, id);
    session = await call<Session<T>>('/' + id);
  }
  if (session.form) {
    const form = new FormData();
    for (const [k, v] of Object.entries(session.form.fields)) form.append(k, v);
    form.append('file', file);
    const response = await fetch(session.form.url, {
      method: 'POST',
      body: form,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new Error('OSS 上传失败，请重试');
  } else if (!session.result && !session.sealed && session.partSize) {
    const size = session.partSize;
    const count = Math.ceil(file.size / size);
    const received = new Set(session.received);
    const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !received.has(n));
    for (let i = 0; i < missing.length; i += 3) {
      const numbers = missing.slice(i, i + 3);
      const { urls } = await call<{ urls: Record<number, string> }>('/' + id + '/parts', 'POST', { numbers });
      await Promise.all(
        numbers.map(async (n) => {
          const part = file.slice((n - 1) * size, n * size, 'application/octet-stream');
          const response = await fetch(urls[n], {
            method: 'PUT',
            body: part,
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
          });
          if (!response.ok) throw new Error('OSS 分片上传失败，重新选择同一文件可续传');
          received.add(n);
          progress?.((0.97 * received.size) / count);
        })
      );
    }
  }
  let result: T;
  try {
    result = session.result ?? (await call<T>('/' + id + '/complete', 'POST'));
  } catch (error) {
    if (error instanceof ApiError && [400, 403, 413].includes(error.status)) {
      sessionStorage.removeItem(key);
      await call('/' + id, 'DELETE').catch(() => {});
    }
    throw error;
  }
  sessionStorage.removeItem(key);
  progress?.(1);
  return result;
}
