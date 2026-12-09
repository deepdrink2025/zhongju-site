/**
 * 活动模块的权限与日志访问层
 * 从 router.js 抽出来，供活动路由与报名路由共用（避免两份权限判断走偏）
 */
const err = (status, message) => Object.assign(new Error(message), { status });
const int = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export function createAccess(pool) {
  /** 取活动并判定权限：admin > owner > member；need='edit' 时 viewer 被拒 */
  async function loadActivity(id, user, need = 'view') {
    const [rows] = await pool.query(
      `SELECT a.*, u.name AS owner_name FROM activities a LEFT JOIN users u ON u.id = a.owner_user_id
       WHERE a.id = ? AND a.deleted_at IS NULL`,
      [id]
    );
    const row = rows[0];
    if (!row) throw err(404, '活动不存在');
    let role = null;
    if (user.role === 'admin') role = 'admin';
    else if (row.owner_user_id === user.id) role = 'owner';
    else {
      const [m] = await pool.query('SELECT role FROM activity_members WHERE activity_id = ? AND user_id = ?', [id, user.id]);
      if (m.length) role = m[0].role;
    }
    if (!role) throw err(403, '没有访问该活动的权限');
    if (need === 'edit' && role === 'viewer') throw err(403, '只读权限，不能修改');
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
