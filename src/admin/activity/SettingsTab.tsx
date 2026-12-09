import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { activityApi, needsSensitiveConfirm } from '../api';
import Modal from '../components/Modal';
import { STATUS_LABELS, fmtDateCN } from '../activityTypes';
import type { ActivityDetailData, Member } from '../activityTypes';

const LOG_LABELS: Record<string, string> = {
  create: '创建活动',
  update: '修改信息',
  status: '变更状态',
  delete: '删除活动',
  signup_submit: '有人报名',
  entry_reveal: '查看完整手机号',
  plan_save: '保存方案',
  plan_version: '存为新版本',
  plan_restore: '回滚方案版本',
  plan_generate: '生成方案',
  plan_source_add: '加入政策依据',
  plan_export: '导出方案',
  promo_generate: '生成文案',
  upload: '上传素材',
  summary: '生成总结',
  day_reschedule: '调整日程',
  day_highlight: '记录当日重点',
  budget_save: '保存预算',
  budget_from_plan: '引用策划预算',
  expense_add: '记一笔花销',
  expense_update: '修改花销',
  expense_delete: '删除花销',
  expense_file: '上传凭证',
  expense_file_delete: '删除凭证',
  artifact_generate: '生成宣传物/汇报材料',
  pub_toggle: '公开主页发布/下架',
};

const STATUS_CN: Record<string, string> = { ongoing: '进行中', ended: '已结束', archived: '已封存' };

/** 日志里的 detail 是 JSON，直接铺出来是给人看天书，这里挑关键字段说人话 */
function logDetail(action: string, raw: string | null): string {
  if (!raw) return '';
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw);
  } catch {
    return raw.slice(0, 60);
  }
  const n = (k: string) => Number(d[k] || 0);
  switch (action) {
    case 'signup_submit':
      return `${n('count') || 1} 人报名`;
    case 'plan_save':
    case 'plan_export':
      return `v${n('version')}`;
    case 'plan_version':
      return `v${n('from')} → v${n('version')}`;
    case 'plan_restore':
      return `v${n('from_version')} → v${n('to_version')}`;
    case 'plan_source_add':
      return Array.isArray(d.asset_ids) ? `${d.asset_ids.length} 份文件` : '';
    case 'plan_generate':
      return d.has_source ? '有政策依据' : '无依据';
    case 'status':
      return STATUS_CN[String(d.status)] || String(d.status || '');
    case 'update':
      return String(d.title || '');
    default: {
      const first = Object.values(d)[0];
      return typeof first === 'string' ? first.slice(0, 60) : '';
    }
  }
}

interface LogRow {
  id: number;
  action: string;
  detail: string | null;
  user_name: string | null;
  created_at: string;
}

export default function SettingsTab({ data, reload, goList }: { data: ActivityDetailData; reload: () => void; goList: () => void }) {
  const { activity } = data;
  const canEdit = activity.role !== 'viewer';
  const canManage = activity.role === 'admin' || activity.role === 'owner';

  const [form, setForm] = useState({
    title: activity.title,
    activity_date: String(activity.activity_date).slice(0, 10),
    end_date: activity.end_date ? String(activity.end_date).slice(0, 10) : '',
    location: activity.location || '',
    organizer: activity.organizer || '',
    tags: activity.tags.join('，'),
    ai_brief: activity.ai_brief || '',
    public_intro: activity.public_intro || '',
  });
  const [msg, setMsg] = useState('');
  const [ok, setOk] = useState('');
  const [busy, setBusy] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<LogRow[] | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (!showMembers && logs) return;
    if (!logs) {
      activityApi<{ logs: LogRow[] }>(`/activities/${activity.id}/logs`)
        .then((r) => setLogs(r.logs))
        .catch(() => setLogs([]));
    }
  }, [activity.id, logs, showMembers]);

  async function save(confirmSensitive = false) {
    setBusy(true);
    setMsg('');
    setOk('');
    try {
      await activityApi(`/activities/${activity.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...form,
          end_date: form.end_date || null,
          tags: form.tags,
          confirm_sensitive: confirmSensitive,
        }),
      });
      setOk('已保存');
      reload();
    } catch (e) {
      if (!confirmSensitive && needsSensitiveConfirm(e) && window.confirm((e as Error).message)) {
        setBusy(false);
        await save(true);
        return;
      }
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function changeStatus(status: string) {
    try {
      await activityApi(`/activities/${activity.id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  // ---------- 公开主页（M1.10） ----------
  const [pubMsg, setPubMsg] = useState('');
  const [pubError, setPubError] = useState('');

  async function togglePub(enabled: boolean, confirmSensitive = false) {
    setPubMsg('');
    setPubError('');
    try {
      await activityApi(`/activities/${activity.id}/pub`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled, confirm_sensitive: confirmSensitive }),
      });
      setPubMsg(enabled ? '已发布。公开页只含对外简介、已勾选的照片和已发布的总览。' : '已下架，公开链接已失效');
      reload();
    } catch (e) {
      if (enabled && !confirmSensitive && needsSensitiveConfirm(e) && window.confirm((e as Error).message)) {
        return togglePub(true, true);
      }
      setPubError((e as Error).message);
    }
  }

  async function copyPubLink() {
    if (!activity.public_token) return;
    const url = `${window.location.origin}/pub/activity/${activity.public_token}`;
    try {
      await navigator.clipboard.writeText(url);
      setPubMsg('公开主页链接已复制');
    } catch {
      window.prompt('复制以下链接：', url);
    }
  }

  async function remove() {
    if (!confirm('删除这场活动？活动的素材、报名、方案会一并从列表里隐去，操作不可撤销。')) return;
    try {
      await activityApi(`/activities/${activity.id}`, { method: 'DELETE' });
      goList();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        <div className="card">
          <div className="text-sm font-medium text-slate-700">基本信息</div>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="label">活动名称</label>
              <input className="input" value={form.title} disabled={!canEdit} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            </div>
            <div>
              <label className="label">开始日期</label>
              <input type="date" className="input" value={form.activity_date} disabled={!canEdit} onChange={(e) => setForm({ ...form, activity_date: e.target.value })} />
            </div>
            <div>
              <label className="label">结束日期（可选，跨天活动才填）</label>
              <input type="date" className="input" value={form.end_date} disabled={!canEdit} onChange={(e) => setForm({ ...form, end_date: e.target.value })} />
            </div>
            <div>
              <label className="label">地点</label>
              <input className="input" value={form.location} disabled={!canEdit} onChange={(e) => setForm({ ...form, location: e.target.value })} />
            </div>
            <div>
              <label className="label">主办</label>
              <input className="input" value={form.organizer} disabled={!canEdit} onChange={(e) => setForm({ ...form, organizer: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className="label">标签（逗号分隔）</label>
              <input className="input" value={form.tags} disabled={!canEdit} onChange={(e) => setForm({ ...form, tags: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className="label">活动说明（只喂给 AI，不会出现在公开页）</label>
              <textarea className="input h-24" value={form.ai_brief} disabled={!canEdit} onChange={(e) => setForm({ ...form, ai_brief: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className="label">对外简介（公开主页上显示，不要写内部口径）</label>
              <textarea className="input h-20" value={form.public_intro} disabled={!canEdit} onChange={(e) => setForm({ ...form, public_intro: e.target.value })} />
            </div>
          </div>
          {msg && <p className="mt-2 text-sm text-red-600">{msg}</p>}
          {ok && <p className="mt-2 text-sm text-emerald-600">{ok}</p>}
          {canEdit && (
            <div className="mt-3 flex gap-2">
              <button className="btn-primary" disabled={busy} onClick={() => save()}>
                {busy ? '保存中…' : '保存'}
              </button>
            </div>
          )}
          <p className="mt-2 text-[11px] text-slate-400">
            改开始日期后，日程分段的日期会自动整体平移（素材和总结跟着走）；跨度变大末尾自动补分段，变小则多出的分段转为"未排期"。要单独调某一天的日期，去「日程」页操作。
          </p>
        </div>

        <div className="card">
          <div className="flex items-center">
            <div className="mr-auto text-sm font-medium text-slate-700">操作日志</div>
            {logs !== null && logs.length > 5 && (
              <button className="text-xs text-ct-600 hover:text-ct-700" onClick={() => setShowLogs(true)}>
                查看全部 {logs.length} 条 →
              </button>
            )}
          </div>
          {logs === null ? (
            <p className="mt-2 text-xs text-slate-400">加载中…</p>
          ) : logs.length === 0 ? (
            <p className="mt-2 text-xs text-slate-400">还没有记录。</p>
          ) : (
            <LogList logs={logs.slice(0, 5)} />
          )}
        </div>
      </div>

      <div className="space-y-4">
        <div className="card">
          <div className="text-sm font-medium text-slate-700">状态</div>
          <div className="mt-2 flex flex-wrap gap-2">
            {(['ongoing', 'ended', 'archived'] as const).map((s) => (
              <button
                key={s}
                className={`rounded-lg px-3 py-1.5 text-sm ${activity.status === s ? 'bg-ct-600 text-white' : 'border border-slate-200 text-slate-600 hover:bg-slate-50'}`}
                disabled={!canEdit}
                onClick={() => changeStatus(s)}
              >
                {STATUS_LABELS[s]}
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-slate-400">封存后仍可查看，只是不再出现在"进行中"。</p>
        </div>

        <div className="card">
          <div className="text-sm font-medium text-slate-700">公开主页</div>
          <p className="mt-1 text-xs text-slate-400">
            公开页只放对外简介、素材里勾选过的照片、已发布的总览和报名入口。活动说明不会出去。发布和下架只有活动负责人可以操作。
          </p>
          {activity.pub_enabled && activity.public_token ? (
            <>
              <span className="badge mt-2 bg-emerald-100 text-emerald-700">已发布</span>
              <div className="mt-2 flex gap-2">
                <button className="btn-plain flex-1 text-sm" onClick={copyPubLink}>
                  复制公开链接
                </button>
                {canManage && (
                  <button className="btn-plain text-sm text-red-600 hover:text-red-700" onClick={() => togglePub(false)}>
                    下架
                  </button>
                )}
              </div>
            </>
          ) : canManage ? (
            <button className="btn-primary mt-2 w-full text-sm" onClick={() => togglePub(true)}>
              发布公开主页
            </button>
          ) : (
            <p className="mt-2 text-xs text-slate-400">当前未发布。请联系活动负责人打开发布。</p>
          )}
          {pubMsg && <p className="mt-2 text-xs text-slate-500">{pubMsg}</p>}
          {!pubMsg && pubError && <p className="mt-2 text-xs text-red-600">{pubError}</p>}
        </div>

        <div className="card">
          <div className="text-sm font-medium text-slate-700">成员</div>
          <p className="mt-1 text-xs text-slate-400">负责人可编辑，其他人按成员权限访问。</p>
          <button className="btn-plain mt-2 w-full text-sm" onClick={() => setShowMembers(true)}>
            管理成员
          </button>
        </div>

        {canManage && (
          <div className="card">
            <div className="text-sm font-medium text-slate-700">危险操作</div>
            <button className="mt-2 w-full rounded-lg border border-red-200 px-3 py-2 text-sm text-red-600 hover:bg-red-50" onClick={remove}>
              删除这场活动
            </button>
            <button className="mt-2 w-full text-xs text-slate-400 hover:text-slate-600" onClick={() => navigate('/admin/activities')}>
              返回活动列表
            </button>
          </div>
        )}
      </div>

      {showMembers && <MembersModal activityId={activity.id} onClose={() => setShowMembers(false)} onChanged={reload} />}
      {showLogs && <LogsModal logs={logs ?? []} onClose={() => setShowLogs(false)} />}
    </div>
  );
}

/** 日志条目渲染，设置页主列表和「查看全部」弹窗共用 */
function LogList({ logs }: { logs: LogRow[] }) {
  return (
    <ul className="mt-2 divide-y divide-slate-50 text-sm">
      {logs.map((l) => (
        <li key={l.id} className="flex items-center justify-between py-1.5">
          <span className="text-slate-600">
            {LOG_LABELS[l.action] || l.action}
            {logDetail(l.action, l.detail) && (
              <span className="ml-2 text-[11px] text-slate-400">{logDetail(l.action, l.detail)}</span>
            )}
          </span>
          <span className="shrink-0 text-[11px] text-slate-400">
            {l.user_name || '系统'} · {fmtDateCN(l.created_at)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function LogsModal({ logs, onClose }: { logs: LogRow[]; onClose: () => void }) {
  return (
    <Modal title={`操作日志（共 ${logs.length} 条）`} onClose={onClose}>
      {logs.length === 0 ? (
        <p className="text-sm text-slate-400">还没有记录。</p>
      ) : (
        <div className="max-h-[60vh] overflow-y-auto pr-1">
          <LogList logs={logs} />
        </div>
      )}
    </Modal>
  );
}

function MembersModal({ activityId, onClose, onChanged }: { activityId: number; onClose: () => void; onChanged: () => void }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [username, setUsername] = useState('');
  const [role, setRole] = useState('editor');
  const [msg, setMsg] = useState('');

  async function load() {
    try {
      const r = await activityApi<{ members: Member[] }>(`/activities/${activityId}/members`);
      setMembers(r.members);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activityId]);

  async function add() {
    setMsg('');
    try {
      await activityApi(`/activities/${activityId}/members`, { method: 'POST', body: JSON.stringify({ username, role }) });
      setUsername('');
      await load();
      onChanged();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function remove(userId: number) {
    try {
      await activityApi(`/activities/${activityId}/members/${userId}`, { method: 'DELETE' });
      await load();
      onChanged();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <Modal title="活动成员" onClose={onClose}>
      <div className="space-y-3">
        {!members ? (
          <p className="text-sm text-slate-400">加载中…</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {members.map((m) => (
              <li key={m.id} className="flex items-center justify-between py-2 text-sm">
                <span>
                  {m.name}
                  <span className="ml-2 text-xs text-slate-400">{m.username}</span>
                </span>
                <span className="flex items-center gap-2">
                  <span className="badge bg-slate-100 text-slate-600">
                    {m.role === 'owner' ? '负责人' : m.role === 'editor' ? '可编辑' : '只读'}
                  </span>
                  {m.role !== 'owner' && (
                    <button className="text-xs text-red-500 hover:text-red-600" onClick={() => remove(m.user_id)}>
                      移除
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end gap-2 border-t border-slate-100 pt-3">
          <div className="flex-1">
            <label className="label">登录名</label>
            <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="对方的登录账号" />
          </div>
          <select className="select w-28" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="editor">可编辑</option>
            <option value="viewer">只读</option>
          </select>
          <button className="btn-primary" disabled={!username} onClick={add}>
            添加
          </button>
        </div>
        {msg && <p className="text-sm text-red-600">{msg}</p>}
      </div>
    </Modal>
  );
}
