/**
 * Server-side login session tracking.
 *
 * Sessions are the source of truth for presence. A user is ACTIVE when they
 * have at least one active session whose heartbeat has not expired; they are
 * INACTIVE only when every session is logged out or expired.
 */
const crypto = require('crypto');
const appsScript = require('./appsScriptClient');
const dataService = require('./dataService');

const HEARTBEAT_TIMEOUT_MS = Number(process.env.PRESENCE_TIMEOUT_MS || 2 * 60 * 1000);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 12 * 60 * 60 * 1000);

const now = () => new Date();
const nowIso = () => now().toISOString();

const toIso = (value) => {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
};

const isExpired = (session, at = now()) => {
  const lastSeen = new Date(session.lastSeenAt || session.loginAt || session.createdAt || 0).getTime();
  if (!Number.isFinite(lastSeen) || lastSeen <= 0) return true;
  return (at.getTime() - lastSeen) > HEARTBEAT_TIMEOUT_MS;
};

const isActive = (session, at = now()) => {
  const status = String(session.status || '').toLowerCase();
  if (status === 'logged_out' || status === 'revoked' || status === 'inactive') return false;
  if (session.logoutAt) return false;
  const expiresAt = session.expiresAt ? new Date(session.expiresAt).getTime() : NaN;
  if (Number.isFinite(expiresAt) && expiresAt <= at.getTime()) return false;
  return !isExpired(session, at);
};

const normalize = (row) => ({
  sessionId: String(row.sessionId || row.id || '').trim(),
  userId: String(row.userId || '').trim(),
  email: String(row.email || '').trim().toLowerCase(),
  name: String(row.name || '').trim(),
  role: String(row.role || '').trim().toLowerCase(),
  departmentId: String(row.departmentId || '').trim(),
  registerNumber: String(row.registerNumber || row.studentId || '').trim(),
  employeeId: String(row.employeeId || row.staffId || '').trim(),
  deviceLabel: String(row.deviceLabel || '').trim(),
  loginAt: toIso(row.loginAt || row.createdAt),
  lastSeenAt: toIso(row.lastSeenAt || row.loginAt || row.createdAt),
  logoutAt: toIso(row.logoutAt),
  expiresAt: toIso(row.expiresAt),
  status: String(row.status || 'active').trim().toLowerCase(),
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
});

let sessionStoreSupported = true;

const isUnsupportedStoreError = (error) =>
  Boolean(
    error &&
      (
        error.reason === 'table_not_supported' ||
        /unknown|get action|not supported|invalid post action|sheet .*does not exist|setupsheets\(\)|usersessions/i.test(error.message || '')
      )
  );

const storageAvailable = () => sessionStoreSupported;

const listSessions = async () => {
  try {
    const rows = await dataService.userSessions();
    sessionStoreSupported = true;
    return (Array.isArray(rows) ? rows : []).map(normalize).filter((s) => s.sessionId);
  } catch (error) {
    if (isUnsupportedStoreError(error)) {
      sessionStoreSupported = false;
      return [];
    }
    throw error;
  }
};

const createSession = async (user, req) => {
  const sessionId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  const stamp = nowIso();
  const record = {
    sessionId,
    userId: String(user.userId || ''),
    email: String(user.email || '').toLowerCase(),
    name: String(user.name || ''),
    role: String(user.role || '').toLowerCase(),
    departmentId: String(user.departmentId || ''),
    registerNumber: String(user.registerNumber || ''),
    employeeId: String(user.employeeId || ''),
    deviceLabel: String((req && (req.headers['x-device-name'] || req.headers['user-agent'])) || '').slice(0, 180),
    loginAt: stamp,
    lastSeenAt: stamp,
    logoutAt: '',
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    status: 'active',
  };
  try {
    const result = await appsScript.post('create_user_session', { record }, { userId: user.userId, role: user.role, departmentId: user.departmentId || '' });
    sessionStoreSupported = true;
    return normalize((result && result.data) || record);
  } catch (error) {
    // Do not block login if session table is not deployed yet; fall back to JWT-only session.
    if (isUnsupportedStoreError(error)) {
      sessionStoreSupported = false;
      return { ...record, _ephemeral: true };
    }
    throw error;
  }
};

const touchSession = async (sessionId, actor, patch = {}) => {
  if (!sessionId) return null;
  if (!sessionStoreSupported) return { sessionId, status: 'active', lastSeenAt: nowIso(), _ephemeral: true };
  const record = { lastSeenAt: nowIso(), status: 'active', ...patch, updatedAt: nowIso() };
  try {
    const result = await appsScript.post('update_user_session', { id: String(sessionId), record }, actor || null);
    sessionStoreSupported = true;
    return result && result.data ? normalize(result.data) : { sessionId, ...record };
  } catch (error) {
    if (isUnsupportedStoreError(error)) {
      sessionStoreSupported = false;
      return { sessionId, ...record, _ephemeral: true };
    }
    throw error;
  }
};

const endSession = async (sessionId, actor, reason = 'logout') => {
  if (!sessionId) return null;
  return touchSession(sessionId, actor, { status: 'logged_out', logoutAt: nowIso(), endReason: reason });
};

const resolveSession = async (sessionId) => {
  if (!sessionId) return null;
  if (!sessionStoreSupported) return { sessionId, status: 'active', _ephemeral: true, lastSeenAt: nowIso() };

  // Read directly from Google Sheets to avoid stale isolate-local cache.
  try {
    const rows = await appsScript.get('user_sessions');
    sessionStoreSupported = true;
    const sessions = (Array.isArray(rows) ? rows : []).map(normalize);
    return sessions.find((session) => session.sessionId === String(sessionId)) || null;
  } catch (error) {
    if (isUnsupportedStoreError(error)) {
      sessionStoreSupported = false;
      return { sessionId, status: 'active', _ephemeral: true, lastSeenAt: nowIso() };
    }
    throw error;
  }
};


const presenceForUsers = async (users, { role, departmentId }) => {
  const sessions = await listSessions();
  const at = now();
  const activeByUser = new Map();

  // Mark expired active sessions as inactive lazily in response calculation only.
  for (const session of sessions) {
    if (!session.userId) continue;
    const active = isActive(session, at);
    if (!active) continue;
    const current = activeByUser.get(session.userId) || [];
    current.push(session);
    activeByUser.set(session.userId, current);
  }

  const scoped = (Array.isArray(users) ? users : []).filter((u) => {
    const uRole = String(u.role || '').toLowerCase();
    if (!['student', 'faculty'].includes(uRole)) return false;
    if (String(u.status || 'active').toLowerCase() !== 'active') return false;
    if (role === 'admin') return true;
    if (role === 'hod') return String(u.departmentId || '') === String(departmentId || '');
    return false;
  });

  return scoped.map((u) => {
    const activeSessions = activeByUser.get(String(u.userId || '')) || [];
    const latest = activeSessions
      .slice()
      .sort((a, b) => String(b.lastSeenAt || b.loginAt || '').localeCompare(String(a.lastSeenAt || a.loginAt || '')))[0];
    return {
      userId: u.userId,
      name: u.name || '',
      email: u.email || '',
      role: String(u.role || '').toLowerCase(),
      departmentId: u.departmentId || '',
      departmentName: u.departmentName || '',
      registerNumber: u.registerNumber || u.rollNumber || '',
      employeeId: u.employeeId || u.staffId || '',
      status: activeSessions.length > 0 ? 'active' : 'inactive',
      activeSessionCount: activeSessions.length,
      lastSeenAt: latest ? latest.lastSeenAt : '',
      lastLoginAt: latest ? latest.loginAt : '',
    };
  }).sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    if (a.role !== b.role) return a.role.localeCompare(b.role);
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
};

module.exports = {
  HEARTBEAT_TIMEOUT_MS,
  SESSION_TTL_MS,
  createSession,
  touchSession,
  endSession,
  resolveSession,
  listSessions,
  isActive,
  presenceForUsers,
  storageAvailable,
  normalizeSession: normalize,
};
