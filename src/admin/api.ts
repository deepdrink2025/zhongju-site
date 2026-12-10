/** 统一后台 API 客户端（名片 + 合同共用一个 token） */
const API_BASE = '/api';
const CONTRACT_BASE = '/api/contract';
const TOKEN_KEY = 'zj_admin_token';

export const AUTH_EXPIRED_EVENT = 'admin-auth-expired';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

function notifyExpired() {
  setToken(null);
  try {
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  } catch {
    /* ignore */
  }
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** 对外发布撞上手机号/身份证/银行卡时，后端用这句话要求再确认一次 */
export function needsSensitiveConfirm(e: unknown): e is ApiError {
  return e instanceof ApiError && e.status === 409 && e.message.includes('确认无误后可再次');
}

export async function api<T = unknown>(
  path: string,
  opts: RequestInit = {},
  base: string = API_BASE
): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers as Record<string, string>) };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (opts.body && !(opts.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, { ...opts, headers });
  if (res.status === 401) {
    notifyExpired();
    throw new ApiError(401, '登录已过期，请重新登录');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error || `请求失败（${res.status}）`);
  return data as T;
}

/** 合同模块接口（/api/contract/*） */
export const contractApi = <T = unknown>(path: string, opts: RequestInit = {}) =>
  api<T>(path, opts, CONTRACT_BASE);

/** 活动模块接口（/api/activity/*） */
const ACTIVITY_BASE = '/api/activity';
export const activityApi = <T = unknown>(path: string, opts: RequestInit = {}) =>
  api<T>(path, opts, ACTIVITY_BASE);

/**
 * 报名页是公开的，不能带登录头（转发出去的人没有账号）。
 * 注意别复用 activityApi，否则未登录时会被 401 拦回登录页。
 */
export async function publicSignupApi<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers as Record<string, string>) };
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${ACTIVITY_BASE}${path}`, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error || `请求失败（${res.status}）`);
  return data as T;
}

/** 导出 Excel 需要带 token，走 blob 下载 */
export async function downloadActivityFile(path: string, fallbackName: string) {
  const token = getToken();
  const res = await fetch(`${ACTIVITY_BASE}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (res.status === 401) {
    notifyExpired();
    throw new ApiError(401, '登录已过期，请重新登录');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, (data as { error?: string }).error || '导出失败');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fallbackName;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * 素材媒体地址：<img>/<video> 无法带 Authorization 头，
 * 因此沿用后端支持的 ?token= 方式（与下载接口一致）。
 */
export function activityMediaUrl(assetId: number, variant: 'thumb' | 'display' | 'play' = 'thumb') {
  const token = getToken() || '';
  return `${ACTIVITY_BASE}/assets/${assetId}/${variant}?token=${encodeURIComponent(token)}`;
}

/** 生成物公开分享链接：免登录访问，发布后有效、下架即失效 */
export function artifactPublicUrl(publicToken: string) {
  return `${window.location.origin}${ACTIVITY_BASE}/pub/a/${publicToken}`;
}

/** gov_report 下载地址：下载端点接受 ?token= 鉴权，浏览器直开即可下载 */
export function artifactDocxUrl(artifactId: number) {
  const token = getToken() || '';
  return `${ACTIVITY_BASE}/artifacts/${artifactId}/docx?token=${encodeURIComponent(token)}`;
}

export function artifactPdfUrl(artifactId: number) {
  const token = getToken() || '';
  return `${ACTIVITY_BASE}/artifacts/${artifactId}/pdf?token=${encodeURIComponent(token)}`;
}

export function activityDownloadUrl(assetId: number) {
  const token = getToken() || '';
  return `${ACTIVITY_BASE}/assets/${assetId}/download?token=${encodeURIComponent(token)}`;
}

/** 浏览器内直接播放/预览（inline）——音频用这个，避免被迫下载 */
export function activityInlineUrl(assetId: number) {
  const token = getToken() || '';
  return `${ACTIVITY_BASE}/assets/${assetId}/download?inline=1&token=${encodeURIComponent(token)}`;
}

/** 标签直接访问需要查询参数鉴权，fetch 预览使用 Authorization。 */
export function activityExpenseFileUrl(activityId: number, fileId: number, disp: 'display' | 'download' = 'display', withToken = true) {
  const path = `${ACTIVITY_BASE}/activities/${activityId}/expenses/files/${fileId}/${disp}`;
  return withToken ? `${path}?token=${encodeURIComponent(getToken() || '')}` : path;
}

/** 上传花销凭证：单文件直传（凭证都是图片/PDF，不走分片） */
export async function uploadExpenseFile(activityId: number, expenseId: number, file: File) {
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch(`${ACTIVITY_BASE}/activities/${activityId}/expenses/${expenseId}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${getToken() || ''}` },
    body: fd,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `上传失败（${res.status}）`);
  return data;
}

/** 大文件分片上传：<= 5MB 直传，其余分片 + 断点续传（按 文件名|大小|修改时间 识别同一份文件） */
export async function uploadActivityFile(
  activityId: number,
  file: File,
  opts: { dayId?: number | null; note?: string; onProgress?: (ratio: number) => void } = {}
): Promise<{ asset: { id: number; kind: string; original_name: string } }> {
  const token = getToken();
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const dayId = opts.dayId ?? null;

  if (file.size <= 5 * 1024 * 1024) {
    const form = new FormData();
    form.append('file', file);
    if (dayId) form.append('day_id', String(dayId));
    if (opts.note) form.append('note', opts.note);
    const res = await fetch(`${ACTIVITY_BASE}/activities/${activityId}/assets`, { method: 'POST', headers, body: form });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      notifyExpired();
      throw new ApiError(401, '登录已过期，请重新登录');
    }
    if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error || '上传失败');
    opts.onProgress?.(1);
    return data as { asset: { id: number; kind: string; original_name: string } };
  }

  const fingerprint = `${file.name}|${file.size}|${file.lastModified}`.slice(0, 160);
  const init = await activityApi<{ upload_id: string; chunk_size: number; total_chunks: number; received: number[] }>(
    '/uploads/init',
    {
      method: 'POST',
      body: JSON.stringify({
        activity_id: activityId,
        filename: file.name,
        size: file.size,
        mime: file.type || '',
        fingerprint,
      }),
    }
  );

  const done = new Set(init.received || []);
  for (let i = 0; i < init.total_chunks; i++) {
    if (done.has(i)) {
      opts.onProgress?.(Math.min(0.98, (i + 1) / init.total_chunks));
      continue;
    }
    const chunk = file.slice(i * init.chunk_size, (i + 1) * init.chunk_size);
    const res = await fetch(`${ACTIVITY_BASE}/uploads/${init.upload_id}/chunk/${i}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/octet-stream' },
      body: chunk,
    });
    if (res.status === 401) {
      notifyExpired();
      throw new ApiError(401, '登录已过期，请重新登录');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(res.status, (data as { error?: string }).error || `第 ${i + 1} 片上传失败`);
    }
    opts.onProgress?.(Math.min(0.98, (i + 1) / init.total_chunks));
  }

  const result = await activityApi<{ asset: { id: number; kind: string; original_name: string } }>(
    `/uploads/${init.upload_id}/complete`,
    { method: 'POST', body: JSON.stringify({ day_id: dayId, note: opts.note || '' }) }
  );
  opts.onProgress?.(1);
  return result;
}

export async function downloadFile(fileId: number, name: string) {
  const token = getToken();
  const res = await fetch(`${CONTRACT_BASE}/files/${fileId}/download`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (res.status === 401) {
    notifyExpired();
    throw new Error('登录已过期，请重新登录');
  }
  if (!res.ok) throw new Error('下载失败');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
