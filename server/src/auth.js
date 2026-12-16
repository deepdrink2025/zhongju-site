/**
 * 统一认证模块（名片 + 合同共用）
 * - 账号来源：users 表（用户名 + scrypt 密码）
 * - 会话来源：contract_sessions 表（token hash + user_id）
 * - 防护：IP 限流 + 账号级失败锁定 + 登录日志
 */
import crypto from 'node:crypto';
import { sha256, verifyPassword, TOKEN_EXPIRE_HOURS, ROLES, parseRoles, hasAnyRole } from './contracts/util.js';

export const LOGIN_ROLES = ROLES; // 主管理员、合同管理员、活动管理员、业务员均可登录

const WINDOW = 10 * 60 * 1000;
const MAX_FAILS = Number(process.env.LOGIN_LIMIT || 10);
const attempts = new Map(); // ip -> { count, resetAt }

function cleanup(now = Date.now()) {
  for (const [ip, entry] of attempts) {
    if (entry.resetAt <= now) attempts.delete(ip);
  }
}

export function loginTooMany(ip) {
  cleanup();
  const entry = attempts.get(ip);
  return !!entry && entry.count >= MAX_FAILS;
}

export function recordFail(ip) {
  cleanup();
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt <= Date.now()) {
    attempts.set(ip, { count: 1, resetAt: Date.now() + WINDOW });
  } else {
    entry.count += 1;
  }
}

export function clearFails(ip) {
  attempts.delete(ip);
}

// ---------- 账号级失败锁定（内存态） ----------
const userFails = new Map(); // username -> { count, lockUntil }
const LOCK_FAILS = Number(process.env.LOGIN_LOCK_FAILS || 5);
const LOCK_MINUTES = Number(process.env.LOGIN_LOCK_MINUTES || 30);

export function userLockRemaining(username) {
  const entry = userFails.get(username);
  if (!entry || !entry.lockUntil) return 0;
  const remainMin = Math.ceil((entry.lockUntil - Date.now()) / 60000);
  if (remainMin <= 0) {
    userFails.delete(username);
    return 0;
  }
  return remainMin;
}

export function recordUserFail(username) {
  const entry = userFails.get(username) ?? { count: 0, lockUntil: 0 };
  entry.count += 1;
  if (entry.count >= LOCK_FAILS) {
    entry.lockUntil = Date.now() + LOCK_MINUTES * 60000;
    entry.count = 0;
  }
  userFails.set(username, entry);
}

export function clearUserFails(username) {
  userFails.delete(username);
}

// ---------- 登录 / 会话 ----------

export async function doLogin(pool, username, password) {
  const name = String(username || '').trim();
  if (!name || !password) return null;
  const [rows] = await pool.query('SELECT * FROM users WHERE username = ? LIMIT 1', [name]);
  const user = rows[0];
  const ok =
    user &&
    user.status === 'active' &&
    parseRoles(user.role).some((role) => LOGIN_ROLES.includes(role)) &&
    verifyPassword(password, user.salt, user.password_hash);
  return ok ? user : null;
}

export async function addLoginLog(pool, username, userId, ip, success) {
  try {
    await pool.query(
      'INSERT INTO contract_login_logs (username, user_id, ip, success) VALUES (?, ?, ?, ?)',
      [String(username || '').slice(0, 50), userId ?? null, ip, success ? 1 : 0]
    );
  } catch {
    // 日志失败不阻断登录
  }
}

export async function createSession(pool, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query(
    'INSERT INTO contract_sessions (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))',
    [sha256(token), userId, TOKEN_EXPIRE_HOURS]
  );
  await pool.query('DELETE FROM contract_sessions WHERE expires_at < NOW()');
  return token;
}

export async function destroySession(pool, token) {
  if (!token) return;
  await pool.query('DELETE FROM contract_sessions WHERE token_hash = ?', [sha256(token)]);
}

// 标签导航只在已授权的文件读取路由使用此 host-only Cookie。
export function mediaCookie(req,res,token) {
  res.cookie('zj_media',token,{ httpOnly:true,sameSite:'strict',secure:req.secure || process.env.NODE_ENV==='production',path:'/api' });
}
export function tokenFromReq(req) {
  const header = req.headers['authorization'] || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  if (req.query && req.query.token) return String(req.query.token);
  if (req.method === 'GET' && /^\/api\/(?:activity\/(?:assets\/\d+\/(?:thumb|display|play|download)|artifacts\/\d+\/(?:docx|pdf|html)|activities\/\d+\/expenses\/files\/\d+\/(?:display|download))|cards\/[a-z0-9]+\/avatar)(?:\?|$)/.test(req.originalUrl)) {
    return /(?:^|;\s*)zj_media=([a-f0-9]+)(?:;|$)/.exec(req.headers.cookie || '')?.[1] || null;
  }
  return null;
}

export function authRequired(pool) {
  return async (req, res, next) => {
    try {
      const token = tokenFromReq(req);
      if (!token) return res.status(401).json({ error: '未登录' });
      const [rows] = await pool.query(
        'SELECT s.id AS session_id, s.expires_at, u.id AS user_id, u.name, u.username, u.role, u.status FROM contract_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? LIMIT 1',
        [sha256(token)]
      );
      const row = rows[0];
      if (!row || new Date(row.expires_at) < new Date()) {
        return res.status(401).json({ error: '登录已过期，请重新登录' });
      }
      if (row.status !== 'active') {
        return res.status(401).json({ error: '账号已停用' });
      }
      if (req.headers.authorization && !req.headers.cookie?.includes('zj_media=' + token)) mediaCookie(req,res,token);
      req.user = {
        id: row.user_id,
        name: row.name,
        username: row.username,
        role: row.role,
        roles: parseRoles(row.role),
        session_id: row.session_id,
      };
      next();
    } catch (e) {
      next(e);
    }
  };
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !hasAnyRole(req.user, roles)) {
      return res.status(403).json({ error: '没有权限执行此操作' });
    }
    next();
  };
}
