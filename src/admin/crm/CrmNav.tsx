import { NavLink } from 'react-router-dom';
import { rolesOf } from '../types';
import { useAuth } from '../auth';

export default function CrmNav() {
  const { user } = useAuth();
  const admin = rolesOf(user).includes('admin');
  const item = (to: string, label: string, end = false) => (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        `rounded-lg px-1.5 py-1.5 text-center text-sm sm:px-3 ${isActive ? 'bg-blue-50 font-medium text-blue-700' : 'text-slate-600 hover:bg-slate-100'}`
      }
    >
      {label}
    </NavLink>
  );
  return (
    <div className={admin ? 'grid w-full grid-cols-4 gap-1 sm:flex sm:w-auto sm:flex-wrap' : 'flex flex-wrap gap-1'}>
      {!admin && item('/admin/crm/pool', '共域中心', true)}
      {admin && item('/admin/crm', '总览', true)}
      {admin && item('/admin/crm/leads', '客户追踪')}
      {admin && item('/admin/crm/pool', '共域中心')}
      {item('/admin/crm/mine', '我的线索')}
      {admin && item('/admin/crm/review', '待审')}
      {admin && item('/admin/crm/fetch', '商机检索')}
      {admin && item('/admin/crm/rules', '认领规则')}
    </div>
  );
}
