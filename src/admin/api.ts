import { directUpload } from './directUpload';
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

/** 共域客户管理接口（/api/crm/*） */
const CRM_BASE = '/api/crm';
export const crmApi = <T = unknown>(path: string, opts: RequestInit = {}) => api<T>(path, opts, CRM_BASE);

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

/** 媒体标签访问已鉴权的业务地址，浏览器随后直连 OSS。 */
export function activityMediaUrl(assetId: number, variant: 'thumb' | 'display' | 'play' = 'thumb') {
  return `${ACTIVITY_BASE}/assets/${assetId}/${variant}`;
}

/** 生成物公开分享链接：免登录访问，发布后有效、下架即失效 */
export function artifactPublicUrl(publicToken: string) {
  return `${window.location.origin}${ACTIVITY_BASE}/pub/a/${publicToken}`;
}

/** 浏览器通过受限的文件读取 Cookie 发起下载。 */
export function artifactDocxUrl(artifactId: number) {
  return `${ACTIVITY_BASE}/artifacts/${artifactId}/docx`;
}

export function artifactPdfUrl(artifactId: number) {
  return `${ACTIVITY_BASE}/artifacts/${artifactId}/pdf`;
}

export function activityDownloadUrl(assetId: number) {
  return `${ACTIVITY_BASE}/assets/${assetId}/download`;
}

/** 浏览器内直接播放/预览（inline）——音频用这个，避免被迫下载 */
export function activityInlineUrl(assetId: number) {
  return `${ACTIVITY_BASE}/assets/${assetId}/download?inline=1`;
}

/** 同一个业务地址支持媒体标签和带授权的预览请求。 */
export function activityExpenseFileUrl(activityId: number, fileId: number, disp: 'display' | 'download' = 'display') {
  const path = `${ACTIVITY_BASE}/activities/${activityId}/expenses/files/${fileId}/${disp}`;
  return path;
}

export function uploadExpenseFile(activity: number,target: number,file: File) {
  return directUpload(file,{purpose:'expense',activity,target});
}

export function uploadActivityFile(target: number,file: File,opts: {dayId?:number|null;note?:string;onProgress?:(ratio:number)=>void} = {}) {
  return directUpload<{asset:{id:number;kind:string;original_name:string}}>(file,{purpose:'asset',target,day:opts.dayId,note:opts.note},opts.onProgress);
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
