import { OpportunityTag, PriorityDetails, SourceCount, SourceLinks, ReviewReasons } from '../crm/Opportunity';
import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { crmApi } from '../api';
import CrmNav from '../crm/CrmNav';
import FollowForm from '../crm/FollowForm';
import Modal from '../components/Modal';
import { CLOSED_STATUSES, CRM_STATUS, fmtTime, type CrmClaimLog, type CrmFollowup, type CrmLead } from '../crmTypes';
import { rolesOf } from '../types';
import { useAuth } from '../auth';

function followTime(value?: string | null) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 16).replace('T', ' ');
  return d.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function FollowRecord({ item, seq, latest }: { item: CrmFollowup; seq: number; latest: boolean }) {
  return (
    <li className={`rounded-lg border p-3 ${latest ? 'border-slate-300 bg-slate-50' : 'border-slate-100'}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium text-slate-900">
          第 {seq} 次 · {item.result}
        </p>
        {latest && <span className="text-xs text-slate-500">最近一次</span>}
      </div>
      <p className="mt-1 text-xs text-slate-500">
        {followTime(item.created_at)} · {item.user_name || '未署名'}
      </p>
      <p className="mt-2 text-sm text-slate-700">{item.note || '这次没有写备注'}</p>
      {item.reason ? <p className="mt-1 text-sm text-slate-600">无效原因：{item.reason}</p> : null}
      <p className="mt-2 text-xs text-slate-500">
        {item.next_follow_at ? `当时约定下次跟进：${followTime(item.next_follow_at)}` : '这次没有约定下次跟进'}
      </p>
    </li>
  );
}

export default function CrmLeadPage() {
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const admin = rolesOf(user).includes('admin');
  const [lead, setLead] = useState<CrmLead | null>(null);
  const [followups, setFollowups] = useState<CrmFollowup[]>([]);
  const [logs, setLogs] = useState<CrmClaimLog[]>([]);
  const [error, setError] = useState('');
  const [assignees, setAssignees] = useState<{ id: number; name: string }[]>([]);
  const [target, setTarget] = useState('');
  const [writing, setWriting] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await crmApi<{ lead: CrmLead; followups: CrmFollowup[]; logs?: CrmClaimLog[] }>(`/leads/${id}`);
      if (String(d.lead.id) !== id) {
        navigate(`/admin/crm/leads/${d.lead.id}${location.hash}`, { replace: true });
        return;
      }
      setLead(d.lead);
      setFollowups(d.followups || []);
      setLogs(d.logs || []);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id, navigate, location.hash]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!admin) return;
    crmApi<{ users: { id: number; name: string }[] }>('/assignees')
      .then((d) => setAssignees(d.users))
      .catch(() => setAssignees([]));
  }, [admin]);

  const mine = Boolean(lead && lead.owner_user_id != null && user?.id != null && Number(lead.owner_user_id) === Number(user.id));
  const closed = Boolean(lead && CLOSED_STATUSES.has(lead.status));
  const canFollow = Boolean(mine && lead && !['pool', 'review'].includes(lead.status) && !closed);
  const firstContact = Boolean(canFollow && lead?.status === 'claimed');
  const canReturn = Boolean(mine && lead?.status === 'claimed');
  const returnLogs = logs.filter((item) => ['sales_return', 'timeout_release', 'overdue_release', 'admin_recall'].includes(item.action));
  const records = [...followups].reverse();
  const latest = records[0];

  useEffect(() => {
    if (location.hash === '#follow' && canFollow) setWriting(true);
  }, [location.hash, canFollow]);

  async function saveFollow(body: Record<string, string>) {
    if (!lead) return;
    await crmApi(`/leads/${lead.id}/followups`, { method: 'POST', body: JSON.stringify(body) });
    setWriting(false);
    await load();
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900">{lead?.company || '线索详情'}</h1>
        <CrmNav />
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {lead && (
        <div className="space-y-4">
          <section className="space-y-3 rounded-xl bg-white p-5 shadow-sm">
            <p className="text-sm text-slate-500">
              {CRM_STATUS[lead.status] || lead.status}
              <OpportunityTag lead={lead} />
              {lead.owner_name ? ` · ${lead.owner_name}` : ''}
              {lead.overdue ? ' · 已逾期' : ''}
            </p>
            <p className="text-slate-800">{lead.summary}</p>
            <PriorityDetails lead={lead} />
            <ReviewReasons lead={lead} />
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div>地区：{lead.region || '—'}</div>
              <div>类型：{lead.demand_type || '—'}</div>
              <div>联系人：{lead.contact_name || '—'}</div>
              <div>电话：{lead.phone || '—'}</div>
              <div>微信：{lead.wechat || '—'}</div>
              <div>来源：{lead.source_name || lead.source_type}<SourceCount lead={lead} /></div>
              <div>首联截止：{fmtTime(lead.first_contact_due_at)}</div>
              <div>下次跟进：{fmtTime(lead.next_follow_at)}</div>
            </dl>
            <SourceLinks lead={lead} />
            {lead.excerpt && <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">{lead.excerpt}</p>}
            {lead.contact_masked && <p className="text-xs text-slate-400">认领后显示完整联系方式。</p>}
            <div className="flex flex-wrap gap-2">
              {lead.status === 'pool' && (
                <button
                  className="btn-primary"
                  onClick={async () => {
                    if (!admin && !window.confirm(`确认认领「${lead.company}」？认领后需要按时完成首次联系。`)) return;
                    try {
                      await crmApi(`/leads/${lead.id}/claim`, { method: 'POST', body: '{}' });
                      await load();
                      setWriting(true);
                    } catch (e) {
                      alert((e as Error).message);
                    }
                  }}
                >
                  认领
                </button>
              )}
              {canReturn && (
                <button
                  className="btn-plain"
                  onClick={async () => {
                    if (!window.confirm(`确认把「${lead.company}」退回共域中心？退回后会留下一条退回记录，冷却期内不能再次认领。`)) return;
                    try {
                      await crmApi(`/leads/${lead.id}/return`, { method: 'POST', body: '{}' });
                      navigate('/admin/crm/pool');
                    } catch (e) {
                      alert((e as Error).message);
                    }
                  }}
                >
                  退回共域
                </button>
              )}
              {admin && lead.owner_user_id && lead.status !== 'review' && !closed && (
                <button
                  className="btn-danger"
                  onClick={async () => {
                    if (!window.confirm('确认收回这条线索？原认领人进入冷却期。')) return;
                    try {
                      await crmApi(`/leads/${lead.id}/recall`, { method: 'POST', body: '{}' });
                      await load();
                    } catch (e) {
                      alert((e as Error).message);
                    }
                  }}
                >
                  收回共域
                </button>
              )}
            </div>
            {admin && lead.status !== 'review' && !closed && (
              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <label className="label">改派给</label>
                  <select className="select" value={target} onChange={(e) => setTarget(e.target.value)}>
                    <option value="">选择业务员</option>
                    {assignees.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  className="btn-plain"
                  disabled={!target}
                  onClick={async () => {
                    try {
                      await crmApi(`/leads/${lead.id}/reassign`, { method: 'POST', body: JSON.stringify({ user_id: Number(target) }) });
                      await load();
                    } catch (e) {
                      alert((e as Error).message);
                    }
                  }}
                >
                  改派
                </button>
              </div>
            )}
            <Link
              to={admin ? '/admin/crm/leads' : mine ? '/admin/crm/mine' : '/admin/crm/pool'}
              className="inline-block text-sm text-slate-500 hover:underline"
            >
              {admin ? '返回客户追踪' : mine ? '返回我的线索' : '返回共域'}
            </Link>
          </section>
          <section className="space-y-4 rounded-xl bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-semibold">跟进记录</h2>
                <p className="mt-1 text-sm text-slate-500">
                  {records.length ? `一共联系了 ${records.length} 次，最新的在上面。` : '还没有联系记录。写下第一次联系结果后，会按次记在这里。'}
                </p>
                {firstContact && lead && (
                  <p className="mt-1 text-sm text-slate-500">认领后可以先离开，回来仍能补写。首联截止 {fmtTime(lead.first_contact_due_at)}。</p>
                )}
              </div>
              {canFollow && (
                <button id="follow" className="btn-primary" onClick={() => setWriting(true)}>
                  {firstContact ? '写联系结果' : '再记一次联系结果'}
                </button>
              )}
            </div>
            {latest && (
              <div className="rounded-lg bg-slate-50 p-3 text-sm">
                <p className="text-xs text-slate-500">最近一次联系</p>
                <p className="mt-1 font-medium text-slate-900">{latest.result}</p>
                <p className="text-slate-500">
                  {followTime(latest.created_at)} · {latest.user_name || '未署名'}
                </p>
                <p className="mt-2 text-slate-700">{latest.note || '这次没有写备注'}</p>
                {latest.reason ? <p className="mt-1 text-slate-600">无效原因：{latest.reason}</p> : null}
                <p className="mt-2 text-slate-600">
                  {latest.next_follow_at ? `约定下次跟进：${followTime(latest.next_follow_at)}` : '这次没有约定下次跟进'}
                </p>
              </div>
            )}
            {records.length > 0 && (
              <ol className="space-y-3">
                {records.map((item, index) => (
                  <FollowRecord key={item.id} item={item} seq={records.length - index} latest={index === 0} />
                ))}
              </ol>
            )}
            {!canFollow && admin && lead.owner_user_id && !mine && !closed && (
              <p className="text-sm text-slate-500">这条线索由 {lead.owner_name || '其他同事'} 认领。要更新对接状态，请先改派给自己。</p>
            )}
            {returnLogs.length > 0 && (
              <div>
                <h3 className="font-semibold">退回记录</h3>
                <ul className="mt-2 space-y-2">
                  {[...returnLogs].reverse().map((item) => (
                    <li key={item.id} className="rounded-lg border border-slate-100 p-3 text-sm">
                      <p className="font-medium text-slate-900">{item.detail || '退回共域'}</p>
                      <p className="mt-1 text-xs text-slate-500">
                        {followTime(item.created_at)} · {item.user_name || '未署名'}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </div>
      )}
      {writing && canFollow && lead && (
        <Modal title={firstContact ? '写联系结果' : '再记一次联系结果'} onClose={() => setWriting(false)}>
          <p className="mb-3 text-sm text-slate-500">选择这次的联系结果。备注里写对方说了什么，以及下次要做什么。</p>
          <FollowForm onSubmit={saveFollow} />
        </Modal>
      )}
    </div>
  );
}
