/**
 * 活动模块的权限与日志访问层
 * 从 router.js 抽出来，供活动路由与报名路由共用（避免两份权限判断走偏）
 */
import { hasRole } from '../contracts/util.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** 能进入活动模块的账号。只带合同管理员角色的账号不在其中。 */
export function assertActivityUser(user) {
  if (!hasRole(user, 'admin') && !hasRole(user, 'activity_admin')) throw err(403, '没有活动管理权限');
}

/** 主管理员可改全部；带活动管理员角色的账号只能改自己创建的。 */
export function activityEditable(user, row) {
  if (!user || !row) return false;
  if (hasRole(user, 'admin')) return true;
  return hasRole(user, 'activity_admin') && row.owner_user_id === user.id;
}

export async function withTransaction(pool, operation, { readCommitted = false } = {}) {
  const conn = await pool.getConnection();
  try {
    // 企业键已有唯一行锁，避免对尚不存在的需求加间隙锁，阻塞其他企业并发入库。
    if (readCommitted) await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction();
    const result = await operation(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

export function createAccess(pool) {
  /**
   * 打开某一场活动：主管理员任意场次；活动管理员只能打开自己创建的。
   * 别人创建的活动只出现在列表里，这里直接拒绝。
   */
  async function loadActivity(id, user, need = 'view') {
    assertActivityUser(user);
    const [rows] = await pool.query(
      `SELECT a.*, u.name AS owner_name FROM activities a LEFT JOIN users u ON u.id = a.owner_user_id
       WHERE a.id = ? AND a.deleted_at IS NULL`,
      [id]
    );
    const row = rows[0];
    if (!row) throw err(404, '活动不存在');
    if (!activityEditable(user, row)) throw err(403, '只能查看列表，不能打开别人创建的活动');
    const role = hasRole(user, 'admin') ? 'admin' : 'owner';
    if (need === 'manage' && role !== 'admin' && role !== 'owner') throw err(403, '只有活动负责人可以操作');
    return { ...row, _role: role };
  }

  const loadMw = (need = 'view') => async (req, _res, next) => {
    try {
      req.activity = await loadActivity(int(req.params.id), req.user, need);
      next();
    } catch (e) {
      next(e);
    }
  };

  async function addLog(activityId, userId, action, detail) {
    await pool
      .query('INSERT INTO activity_logs (activity_id, user_id, action, detail) VALUES (?, ?, ?, ?)', [
        activityId,
        userId,
        action,
        detail == null ? null : JSON.stringify(detail),
      ])
      .catch(() => {});
  }

  return { loadActivity, loadMw, addLog };
}
