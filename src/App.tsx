import { useEffect, type ReactNode } from 'react';
import { Routes, Route, Navigate, Link, useLocation, useParams } from 'react-router-dom';
import Home from './pages/Home';
import CardPage from './pages/CardPage';
import { AdminAuthProvider, useAuth } from './admin/auth';
import AdminLayout from './admin/components/Layout';
import Login from './admin/pages/Login';
import Dashboard from './admin/pages/Dashboard';
import Cards from './admin/pages/Cards';
import Contracts from './admin/pages/Contracts';
import ContractDetail from './admin/pages/ContractDetail';
import Activities from './admin/pages/Activities';
import ActivityDetail from './admin/pages/ActivityDetail';
import SignupPage from './admin/pages/SignupPage';
import SignupEntries from './admin/pages/SignupEntries';
import ArtifactsList from './admin/pages/ArtifactsList';
import PublicActivityPage from './pages/PublicActivityPage';
import Users from './admin/pages/Users';
import CrmHome from './admin/pages/CrmHome';
import CrmPool from './admin/pages/CrmPool';
import CrmMine from './admin/pages/CrmMine';
import CrmLead from './admin/pages/CrmLead';
import CrmLeads from './admin/pages/CrmLeads';
import CrmReview from './admin/pages/CrmReview';
import CrmFetch from './admin/pages/CrmFetch';
import CrmRules from './admin/pages/CrmRules';
import { adminHome, rolesOf } from './admin/types';
import type { Role } from './admin/types';

/** 公开报名页：不走后台布局、不需要登录（转发出去的人没有账号） */
function SignupRoute() {
  const { token } = useParams();
  return <SignupPage token={token || ''} />;
}

/** 活动公开主页：同报名页，公开链接不走后台布局 */
function PublicActivityRoute() {
  const { token } = useParams();
  return <PublicActivityPage token={token || ''} />;
}

/** 路由切换时滚动到页面顶部（锚点滚动由组件内部处理） */
function ScrollToTop(): null {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [pathname]);
  return null;
}

/** 后台登录守卫：未登录跳登录页，角色不符回工作台 */
function Protected({ children, roles }: { children: ReactNode; roles?: Role[] }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-400">
        正在校验登录状态…
      </div>
    );
  }
  if (!user) return <Navigate to="/admin/login" replace />;
  if (roles && !roles.some((role) => rolesOf(user).includes(role))) return <Navigate to={adminHome(user)} replace />;
  return <AdminLayout>{children}</AdminLayout>;
}

/** 业务员的客户管理入口是共域中心；管理员仍看总览 */
function CrmHomeRoute() {
  const { user } = useAuth();
  if (!rolesOf(user).includes('admin')) return <Navigate to="/admin/crm/pool" replace />;
  return <CrmHome />;
}

/** 已登录时不再展示登录页 */
function LoginRoute() {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (user) return <Navigate to={adminHome(user)} replace />;
  return <Login />;
}

export default function App() {
  return (
    <AdminAuthProvider>
      <ScrollToTop />
      <Routes>
        {/* 对外站点与公开名片页 */}
        <Route path="/" element={<Home />} />
        <Route path="/card" element={<CardPage />} />
        <Route path="/card/:id" element={<CardPage />} />
        {/* 活动报名页：公开链接，手机端为主 */}
        <Route path="/signup/:token" element={<SignupRoute />} />
        {/* 活动公开主页：免登录聚合展示（日程/照片墙/总结/报名入口） */}
        <Route path="/pub/activity/:token" element={<PublicActivityRoute />} />

        {/* 统一后台：/admin/*，三端共用一个 users 账号体系 */}
        <Route path="/admin/login" element={<LoginRoute />} />
        <Route
          path="/admin"
          element={
            <Protected>
              <Dashboard />
            </Protected>
          }
        />
        <Route
          path="/admin/cards"
          element={
            <Protected roles={['admin']}>
              <Cards />
            </Protected>
          }
        />
        <Route
          path="/admin/contracts"
          element={
            <Protected roles={['admin', 'contract_admin']}>
              <Contracts />
            </Protected>
          }
        />
        <Route
          path="/admin/contracts/:id"
          element={
            <Protected roles={['admin', 'contract_admin']}>
              <ContractDetail />
            </Protected>
          }
        />
        <Route
          path="/admin/activities"
          element={
            <Protected roles={['admin', 'activity_admin']}>
              <Activities />
            </Protected>
          }
        />
        {/* 页签用可选参数：切页签时组件不卸载，已拉到的数据与选中日期都保留 */}
        <Route
          path="/admin/activities/:id/:tab?"
          element={
            <Protected roles={['admin', 'activity_admin']}>
              <ActivityDetail />
            </Protected>
          }
        />
        <Route
          path="/admin/activities/:id/entries"
          element={
            <Protected roles={['admin', 'activity_admin']}>
              <SignupEntries />
            </Protected>
          }
        />
        <Route
          path="/admin/activities/:id/artifacts-list"
          element={
            <Protected roles={['admin', 'activity_admin']}>
              <ArtifactsList />
            </Protected>
          }
        />
        <Route
          path="/admin/users"
          element={
            <Protected roles={['admin']}>
              <Users />
            </Protected>
          }
        />
        <Route
          path="/admin/crm"
          element={
            <Protected roles={['admin', 'sales']}>
              <CrmHomeRoute />
            </Protected>
          }
        />
        <Route
          path="/admin/crm/pool"
          element={
            <Protected roles={['admin', 'sales']}>
              <CrmPool />
            </Protected>
          }
        />
        <Route
          path="/admin/crm/mine"
          element={
            <Protected roles={['admin', 'sales']}>
              <CrmMine />
            </Protected>
          }
        />
        <Route
          path="/admin/crm/leads"
          element={
            <Protected roles={['admin']}>
              <CrmLeads />
            </Protected>
          }
        />
        <Route
          path="/admin/crm/leads/:id"
          element={
            <Protected roles={['admin', 'sales']}>
              <CrmLead />
            </Protected>
          }
        />
        <Route
          path="/admin/crm/review"
          element={
            <Protected roles={['admin']}>
              <CrmReview />
            </Protected>
          }
        />
        <Route
          path="/admin/crm/fetch"
          element={
            <Protected roles={['admin']}>
              <CrmFetch />
            </Protected>
          }
        />
        <Route path="/admin/crm/dynamics" element={<Navigate to="/admin/crm" replace />} />
        <Route
          path="/admin/*"
          element={
            <Protected>
              <div className="rounded-xl bg-white p-6 text-sm text-slate-600">
                <p>这个后台页面不存在。</p>
                <Link to="/admin/crm" className="mt-3 inline-block text-ad-700 hover:underline">
                  返回客户管理
                </Link>
              </div>
            </Protected>
          }
        />
        <Route
          path="/admin/crm/rules"
          element={
            <Protected roles={['admin']}>
              <CrmRules />
            </Protected>
          }
        />

        <Route path="*" element={<Home />} />
      </Routes>
    </AdminAuthProvider>
  );
}
