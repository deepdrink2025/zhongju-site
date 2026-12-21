import { useCallback, useEffect, useState } from 'react';
import { api as apiRoot, contractApi as api } from '../api';
import Modal from '../components/Modal';
import { fmtBeijingTime, roleText, rolesOf } from '../types';
import type { LoginLogRow, UserRow } from '../types';
import { useAuth } from '../auth';

function LoginLogsModal({ onClose }: { onClose: () => void }) {
  const [logs, setLogs] = useState<LoginLogRow[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    apiRoot<{ logs: LoginLogRow[] }>('/auth/login-logs')
      .then((d) => setLogs(d.logs))
      .catch((e) => setError((e as Error).message));
  }, []);

  return (
    <Modal title="登录日志（最近 100 条）" onClose={onClose} wide>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {!error && !logs && <p className="text-sm text-slate-400">加载中…</p>}
      {logs?.length === 0 && <p className="text-sm text-slate-400">暂无记录</p>}
      {logs && logs.length > 0 && (
        <div className="max-h-[60vh] overflow-y-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
                <th className="px-3 py-2">时间（北京时间）</th>
                <th className="px-3 py-2">登录名</th>
                <th className="px-3 py-2">姓名</th>
                <th className="px-3 py-2">IP</th>
                <th className="px-3 py-2">结果</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l) => (
                <tr key={l.id} className="border-b border-slate-100">
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-slate-500">{fmtBeijingTime(l.created_at)}</td>
                  <td className="px-3 py-2 font-mono text-xs">{l.username}</td>
                  <td className="px-3 py-2">{l.user_name ?? '—'}</td>
                  <td className="px-3 py-2 font-mono text-xs text-slate-500">{l.ip}</td>
                  <td className="px-3 py-2">
                    <span className={`badge ${l.success ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>
                      {l.success ? '成功' : '失败'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

function ResetPasswordModal({ account, onClose, onSaved }: {
  account: UserRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit() {
    if (saving || password.length < 8) return;
    setSaving(true);
    setError('');
    try {
      const result = await api<{ ok: boolean }>(`/users/${account.id}`, {
        method: 'PATCH', body: JSON.stringify({ password }),
      });
      if (!result.ok) throw new Error('未收到重置成功的确认，请核实后重试。');
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  return (
    <Modal title="重置密码" onClose={() => { if (!saving) onClose(); }}>
      <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <p className="text-sm text-slate-600">为 {account.name}（{account.username}）设置新密码</p>
        <label className="block">
          <span className="label">新密码（至少 8 位）</span>
          <input className="input" type="password" autoComplete="new-password" minLength={8} required autoFocus
            value={password} disabled={saving} onChange={event => { setPassword(event.target.value); setError(''); }} />
        </label>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-plain" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={saving || password.length < 8}>
            {saving ? '重置中…' : '确认重置'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export default function UsersPage() {
  const { user } = useAuth();
  const isMainAdmin = rolesOf(user).includes('admin');
  const [list, setList] = useState<UserRow[]>([]);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [showLoginLogs, setShowLoginLogs] = useState(false);
  const [resetAccount, setResetAccount] = useState<UserRow | null>(null);
  const [form, setForm] = useState({ name: '', username: '', admin: false, contract: false, activity: false, sales: false, password: '' });
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const [role, setRole] = useState('');
  const [status, setStatus] = useState('');
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [editForm, setEditForm] = useState({ admin: false, contract: false, activity: false, sales: false });

  const fetchList = useCallback(async () => {
    try {
      const d = await api<{ users: UserRow[] }>('/users');
      setList(d.users);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    fetchList();
  }, [fetchList]);

  async function create() {
    setBusy(true);
    try {
      const roles = form.admin
        ? ['admin']
        : [form.contract ? 'contract_admin' : '', form.activity ? 'activity_admin' : '', form.sales ? 'sales' : ''].filter(Boolean);
      await api('/users', {
        method: 'POST',
        body: JSON.stringify({ name: form.name, username: form.username, roles, password: form.password }),
      });
      setCreating(false);
      setForm({ name: '', username: '', admin: false, contract: false, activity: false, sales: false, password: '' });
      fetchList();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function patch(id: number, body: Record<string, unknown>, confirmMsg?: string) {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    try {
      await api(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
      fetchList();
    } catch (e) {
      alert((e as Error).message);
    }
  }

  function openRoleEdit(u: UserRow) {
    const roles = rolesOf(u);
    setEditing(u);
    setEditForm({
      admin: roles.includes('admin'),
      contract: roles.includes('contract_admin'),
      activity: roles.includes('activity_admin'),
      sales: roles.includes('sales'),
    });
  }

  async function saveRoles() {
    if (!editing) return;
    const roles = editForm.admin
      ? ['admin']
      : [editForm.contract ? 'contract_admin' : '', editForm.activity ? 'activity_admin' : '', editForm.sales ? 'sales' : ''].filter(Boolean);
    if (!roles.length) {
      window.alert('至少保留合同管理、活动管理或业务员中的一个');
      return;
    }
    if (rolesOf(editing).some(r => r === 'admin' || r === 'sales') && !editForm.admin && !editForm.sales &&
        !window.confirm('移除客户管理权限后，该账号在跟的线索将转给你。确认继续？')) return;
    setBusy(true);
    try {
      await api(`/users/${editing.id}`, { method: 'PATCH', body: JSON.stringify({ roles }) });
      setEditing(null);
      fetchList();
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const keyword = q.trim().toLowerCase();
  const shown = list.filter((u) => {
    if (keyword && !`${u.name} ${u.username}`.toLowerCase().includes(keyword)) return false;
    if (status && u.status !== status) return false;
    const roles = rolesOf(u);
    if (role === 'admin' && !roles.includes('admin')) return false;
    if (role === 'contract_admin' && !roles.includes('contract_admin')) return false;
    if (role === 'activity_admin' && !roles.includes('activity_admin')) return false;
    if (role === 'sales' && !roles.includes('sales')) return false;
    if (role === 'both' && !(roles.includes('contract_admin') && roles.includes('activity_admin'))) return false;
    return true;
  });
  const filtering = Boolean(keyword || role || status);

  return (
    <div className="space-y-4">
      <div className="flex min-h-10 flex-wrap items-center gap-3">
        <h1 className="shrink-0 text-xl font-bold leading-none text-slate-900">用户管理</h1>
        <p className="min-w-0 flex-1 text-sm text-slate-500">
          {filtering ? `筛选出 ${shown.length} 个，共 ${list.length} 个登录账号。` : `共 ${list.length} 个登录账号。`}
          合同管理、活动管理和业务员可以同时授予。业务负责人不属于账号，在合同表单中输入或选择，新姓名保存合同时自动归档。
        </p>
        <div className="flex shrink-0 gap-2">
          {isMainAdmin && (
            <button className="btn-plain" onClick={() => setShowLoginLogs(true)}>
              登录日志
            </button>
          )}
          <button className="btn-soft" onClick={() => setCreating(true)}>
            ＋ 新增账号
          </button>
        </div>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input max-w-xs"
          placeholder="搜索姓名 / 登录名"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select className="select max-w-[12rem]" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="">全部角色</option>
          <option value="admin">主管理员</option>
          <option value="contract_admin">合同管理员</option>
          <option value="activity_admin">活动管理员</option>
          <option value="sales">业务员</option>
          <option value="both">同时拥有合同与活动</option>
        </select>
        <select className="select max-w-[8rem]" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">全部状态</option>
          <option value="active">启用</option>
          <option value="disabled">停用</option>
        </select>
        {filtering && (
          <button
            className="btn-plain"
            onClick={() => {
              setQ('');
              setRole('');
              setStatus('');
            }}
          >
            清除筛选
          </button>
        )}
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm">
        <table className="w-full min-w-[700px] text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="px-4 py-3">姓名</th>
              <th className="px-4 py-3">登录名</th>
              <th className="px-4 py-3">角色</th>
              <th className="px-4 py-3">状态</th>
              <th className="px-4 py-3">创建时间</th>
              <th className="px-4 py-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            {!shown.length && (
              <tr>
                <td className="px-4 py-8 text-center text-sm text-slate-400" colSpan={6}>
                  {filtering ? '没有符合条件的账号' : '还没有登录账号'}
                </td>
              </tr>
            )}
            {shown.map((u) => {
              return (
                <tr key={u.id} className="border-b border-slate-100 hover:bg-slate-50">
                  <td className="px-4 py-3 font-medium">
                    {u.name}
                    {u.id === user!.id && <span className="ml-1 text-xs text-ad-600">（我）</span>}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-500">{u.username}</td>
                  <td className="px-4 py-3 text-slate-700">{roleText(u)}</td>
                  <td className="px-4 py-3">
                    <span className={`badge ${u.status === 'active' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-500'}`}>
                      {u.status === 'active' ? '启用' : '停用'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-400">{fmtBeijingTime(u.created_at).slice(0, 10)}</td>
                  <td className="px-4 py-3 text-right">
                    {isMainAdmin && u.id !== user!.id && (
                      <button className="btn-plain" onClick={() => openRoleEdit(u)}>
                        修改
                      </button>
                    )}
                    {isMainAdmin && (
                      <button className="btn-plain ml-2" onClick={() => setResetAccount(u)}>
                        重置密码
                      </button>
                    )}
                    {u.id !== user!.id && (
                      <button
                        className={
                          u.status === 'active'
                            ? 'btn-danger ml-2'
                            : 'btn ml-2 bg-emerald-600 text-white hover:bg-emerald-700'
                        }
                        onClick={() =>
                          patch(
                            u.id,
                            { status: u.status === 'active' ? 'disabled' : 'active' },
                            u.status === 'active'
                              ? `确认停用「${u.name}」？该账号将无法登录，在跟的线索将转给你。`
                              : `确认启用「${u.name}」？`
                          )
                        }
                      >
                        {u.status === 'active' ? '停用' : '启用'}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {showLoginLogs && <LoginLogsModal onClose={() => setShowLoginLogs(false)} />}
      {isMainAdmin && resetAccount && (
        <ResetPasswordModal account={resetAccount} onClose={() => setResetAccount(null)} onSaved={() => {
          setResetAccount(null);
          window.alert(`「${resetAccount.name}」的密码已重置`);
        }} />
      )}

      {editing && (
        <Modal title={`修改「${editing.name}」的权限`} onClose={() => setEditing(null)}>
          <div className="space-y-3">
            <p className="text-sm text-slate-500">登录名 {editing.username}。主管理员与模块权限不能同时保留。</p>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={editForm.admin}
                onChange={(e) => setEditForm({ ...editForm, admin: e.target.checked })}
              />
              主管理员（可看全部页面）
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={!editForm.admin && editForm.contract}
                disabled={editForm.admin}
                onChange={(e) => setEditForm({ ...editForm, contract: e.target.checked })}
              />
              合同管理员
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={!editForm.admin && editForm.activity}
                disabled={editForm.admin}
                onChange={(e) => setEditForm({ ...editForm, activity: e.target.checked })}
              />
              活动管理员
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={!editForm.admin && editForm.sales}
                disabled={editForm.admin}
                onChange={(e) => setEditForm({ ...editForm, sales: e.target.checked })}
              />
              业务员
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button className="btn-plain" onClick={() => setEditing(null)}>
                取消
              </button>
              <button
                className="btn-primary"
                disabled={busy || (!editForm.admin && !editForm.contract && !editForm.activity && !editForm.sales)}
                onClick={saveRoles}
              >
                保存
              </button>
            </div>
          </div>
        </Modal>
      )}

      {creating && (
        <Modal title="新增登录账号" onClose={() => setCreating(false)}>
          <div className="space-y-3">
            <div className="space-y-2">
              <label className="label">角色</label>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={form.admin}
                  onChange={(e) => setForm({ ...form, admin: e.target.checked })}
                />
                主管理员（可看全部页面）
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={!form.admin && form.contract}
                  disabled={form.admin}
                  onChange={(e) => setForm({ ...form, contract: e.target.checked })}
                />
                合同管理员
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={!form.admin && form.activity}
                  disabled={form.admin}
                  onChange={(e) => setForm({ ...form, activity: e.target.checked })}
                />
                活动管理员
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={!form.admin && form.sales}
                  disabled={form.admin}
                  onChange={(e) => setForm({ ...form, sales: e.target.checked })}
                />
                业务员
              </label>
              <p className="text-xs text-slate-400">合同、活动、业务员可以同时勾选。只选业务员时，登录后进入客户管理。</p>
            </div>
            <div>
              <label className="label">姓名 *</label>
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">登录名 *（3-30 位字母/数字/中划线/下划线）</label>
                <input className="input" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
              </div>
              <div>
                <label className="label">初始密码 *（至少 8 位）</label>
                <input className="input" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button className="btn-plain" onClick={() => setCreating(false)}>
                取消
              </button>
              <button
                className="btn-primary"
                disabled={
                  busy ||
                  !form.name ||
                  !/^[a-zA-Z0-9_-]{3,30}$/.test(form.username) ||
                  form.password.length < 8 ||
                  (!form.admin && !form.contract && !form.activity && !form.sales)
                }
                onClick={create}
              >
                创建
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
