const router = require('express').Router();
const bcrypt = require('bcryptjs');
const appsScript = require('../services/appsScriptClient');
const dataService = require('../services/dataService');
const sessionService = require('../services/sessionService');
const { verifyPasswordLegacyAware } = require('../services/passwordHash');
const { signToken, ROLE_PRIORITY, authenticateUser, actorOf } = require('../middleware/auth');
const { asyncHandler, badRequest } = require('../middleware/error');
const { validate, SPECS } = require('../utils/validate');
const { SINGLE_DEPARTMENT } = require('../config/department');
const { resolveLinkedProfile, findStudentProfile } = require('../utils/profileLink');

const loginAttempts = new Map();

const loginLimiter = (req, res, next) => {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const limit = 20;
  const key = req.ip || req.socket?.remoteAddress || 'unknown';

  let entry = loginAttempts.get(key);

  if (!entry || now - entry.startedAt >= windowMs) {
    entry = { startedAt: now, count: 0 };
  }

  entry.count += 1;
  loginAttempts.set(key, entry);

  if (entry.count > limit) {
    return res.status(429).json({
      success: false,
      message: 'Too many login attempts. Please try again in a few minutes.',
    });
  }

  next();
};

const publicUser = (user) => ({
  userId: user.userId,
  name: user.name,
  email: user.email,
  // Roles are compared verbatim on the client ("admin", "hod", ...), so the
  // stored casing is normalised here. Sheets rows created before role
  // lowercasing existed can hold "Admin"/"HOD" and must behave identically.
  role: String(user.role || '').toLowerCase(),
  departmentId: user.departmentId || '',
  departmentName: user.departmentName || '',
  status: user.status || 'active',
  photoDataUrl: user.photoDataUrl || '',
});

const findProfile = (all, user) => {
  if (user.role === 'student') {
    const found = findStudentProfile(all.students, user);
    return found ? { type: 'student', record: found } : null;
  }
  const key = user.role === 'faculty' ? all.faculty : all.hods;
  const email = String(user.email || '').toLowerCase();
  const found = key.find((f) => String(f.email || '').toLowerCase() === email);
  return found ? { type: user.role, record: found } : null;
};

/**
 * Loads the profile tables the signed-in role actually needs. Fetching all five
 * on every profile call wasted Apps Script round-trips and broke entirely on
 * deployments that have no HODs sheet, even for an admin who can never be one.
 */
const loadProfile = async (user) => {
  const role = String(user.role || '').toLowerCase();
  // Only the profile table the signed-in role needs is read; the department is a
  // deployment constant now, so it needs no bridge round-trip at all. Fetching
  // all five tables used to add 6-24s to every sign-in and broke entirely on
  // deployments that have no HODs sheet, even for an admin who can never be one.
  const [students, faculty, hods] = await Promise.all([
    role === 'student' ? dataService.students() : [],
    role === 'faculty' ? dataService.faculty() : [],
    role === 'hod' ? dataService.hods() : [],
  ]);
  const profile = findProfile({ students, faculty, hods }, user);
  return { user, profile };
};

const buildProfileResponse = async (user) => {
  const { profile } = await loadProfile(user);
  const record = profile ? profile.record : null;
  // The deployment has one department: every non-admin account is shown as the
  // canonical department, regardless of any legacy department value stored on
  // the row (the migration rewrites those, this keeps the UI correct meanwhile).
  const isAdmin = String(user.role || '').toLowerCase() === 'admin';
  const base = {
    ...publicUser(user),
    departmentId: isAdmin ? '' : SINGLE_DEPARTMENT.departmentId,
    departmentName: isAdmin ? '' : SINGLE_DEPARTMENT.departmentName,
    phone: record ? record.phone || '' : user.phone || '',
    registerNumber: record ? record.registerNumber || '' : '',
    employeeId: record ? record.employeeId || '' : '',
    semester: record && record.semester !== undefined ? Number(record.semester) : null,
    batch: record ? record.batch || '' : '',
    designation: record ? record.designation || '' : '',
    photoDataUrl: user.photoDataUrl || record?.photoDataUrl || '',
    department: isAdmin
      ? null
      : { departmentId: SINGLE_DEPARTMENT.departmentId, departmentCode: SINGLE_DEPARTMENT.departmentCode, departmentName: SINGLE_DEPARTMENT.departmentName },
  };
  return base;
};

// POST /api/auth/login
router.post(
  '/login',
  loginLimiter,
  asyncHandler(async (req, res) => {
    const { errors, data } = validate(req.body, SPECS.login);
    if (Object.keys(errors).length) throw badRequest('Email and password are required.', errors);

    const users = await dataService.users();
    const user = users.find((u) => String(u.email || '').toLowerCase() === data.email.toLowerCase());
    if (!user) return res.status(401).json({ success: false, message: 'Invalid email or password.' });

    const passwordHash = user.passwordHash || '';
    const ok = await verifyPasswordLegacyAware(data.password, passwordHash);
    if (!ok) return res.status(401).json({ success: false, message: 'Invalid email or password.' });

    if (String(user.status || 'active').toLowerCase() !== 'active') {
      return res.status(403).json({ success: false, message: 'This account is deactivated. Please contact the administrator.' });
    }
    if (!ROLE_PRIORITY.includes(String(user.role || '').toLowerCase())) {
      return res.status(403).json({ success: false, message: 'Account role is not recognised.' });
    }

    const profileUser = await buildProfileResponse(user);
    const session = await sessionService.createSession(profileUser, req);
    const token = signToken({ ...user, sessionId: session.sessionId });
    return res.json({ success: true, message: 'Login successful', token, sessionId: session.sessionId, user: profileUser });
  })
);

// POST /api/auth/logout
router.post(
  '/logout',
  authenticateUser,
  asyncHandler(async (req, res) => {
    await sessionService.endSession(req.user.sessionId, actorOf(req), 'logout');
    return res.json({ success: true, message: 'Logged out successfully' });
  })
);

// POST /api/auth/heartbeat
router.post(
  '/heartbeat',
  authenticateUser,
  asyncHandler(async (req, res) => {
    const session = await sessionService.touchSession(req.user.sessionId, actorOf(req));
    return res.json({ success: true, message: 'Session active', data: { sessionId: req.user.sessionId || '', active: true, lastSeenAt: session?.lastSeenAt || new Date().toISOString() } });
  })
);

// GET /api/auth/me
router.get(
  '/me',
  authenticateUser,
  asyncHandler(async (req, res) => {
    return res.json({ success: true, message: 'Operation successful', data: await buildProfileResponse(req.user) });
  })
);

// PUT /api/auth/password  (self service password change)
router.put(
  '/password',
  authenticateUser,
  asyncHandler(async (req, res) => {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    if (newPassword.length < 8) throw badRequest('New password must be at least 8 characters.', { newPassword: 'Too short' });
    const users = await dataService.users();
    const user = users.find((u) => String(u.userId || '') === String(req.user.userId));
    if (!user) throw badRequest('Account not found');
    const ok = await verifyPasswordLegacyAware(currentPassword, user.passwordHash);
    if (!ok) throw badRequest('Current password is incorrect.', { currentPassword: 'Incorrect password' });
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await appsScript.post('update_user', { id: String(user.userId), record: { passwordHash } }, actorOf(req));
    return res.json({ success: true, message: 'Password updated successfully' });
  })
);

/**
 * PUT /api/auth/me â€” self service profile update.
 * Role, department and status are administrator-controlled and are rejected here.
 */
router.put(
  '/me',
  authenticateUser,
  asyncHandler(async (req, res) => {
    const payload = {};
    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (name.length < 2) throw badRequest('Enter your name.', { name: 'Enter at least 2 characters' });
      payload.name = name;
    }
    if (req.body.email !== undefined) {
      const email = String(req.body.email).trim().toLowerCase();
      if (!SPECS.login.email.check(email)) throw badRequest('Enter a valid email address.', { email: 'Invalid email' });
      const users = await dataService.users();
      if (users.some((u) => String(u.userId) !== String(req.user.userId) && String(u.email || '').toLowerCase() === email)) {
        throw badRequest('An account with this email already exists.', { email: 'Already in use' });
      }
      payload.email = email;
    }
    if (req.body.phone !== undefined) {
      const phone = String(req.body.phone).trim();
      if (phone && !/^[0-9+\-\s]{6,15}$/.test(phone)) throw badRequest('Enter a valid phone number.', { phone: 'Invalid phone number' });
      payload.phone = phone;
    }
    if (req.body.photoDataUrl !== undefined) {
      const photoDataUrl = String(req.body.photoDataUrl || '').trim();
      if (photoDataUrl && !/^data:image\/(png|jpeg|jpg|webp);base64,/.test(photoDataUrl)) {
        throw badRequest('Invalid profile photo.', { photoDataUrl: 'Use a PNG, JPG, or WEBP image.' });
      }
      if (photoDataUrl.length > 2_000_000) {
        throw badRequest('Profile photo is too large.', { photoDataUrl: 'Please use a smaller image (max ~1.5 MB).' });
      }
      payload.photoDataUrl = photoDataUrl;
    }
    ['role', 'departmentId', 'status', 'passwordHash', 'userId'].forEach((field) => {
      if (req.body[field] !== undefined) {
        throw badRequest(`${field} is managed by an administrator and cannot be changed here.`, { [field]: 'Not permitted' });
      }
    });
    if (!Object.keys(payload).length) throw badRequest('Nothing to update.');

    const result = await appsScript.post('update_user', { id: String(req.user.userId), record: payload }, actorOf(req));

    // Keep the linked Students/Faculty/HOD record in sync so name, email and phone
    // stay identical everywhere they are displayed. The profile row is resolved by
    // its primary key (studentId / facultyId / hodId) or email, so a student who
    // changes their own email cannot orphan the account from its Students record.
    const [students, faculty, hods] = await Promise.all([dataService.students(), dataService.faculty(), dataService.hods()]);
    const { row: target, key } = resolveLinkedProfile(req.user.role, { students, faculty, hods }, req.user);
    const mirror = ['name', 'phone', ...(payload.email ? ['email'] : []), ...(payload.photoDataUrl !== undefined ? ['photoDataUrl'] : [])];
    if (target && key) {
      const profilePatch = {};
      mirror.forEach((field) => { if (payload[field] !== undefined) profilePatch[field] = payload[field]; });
      if (Object.keys(profilePatch).length) {
        await appsScript.post(`update_${key.replace('Id', '')}`, { id: String(target[key]), record: profilePatch }, actorOf(req));
      }
    }

    await appsScript.post('audit_log', {
      record: {
        action: 'update',
        resource: 'User',
        recordId: String(req.user.userId),
        performedBy: req.user.userId,
        performedByName: req.user.name,
        performedByRole: req.user.role,
        departmentId: req.user.departmentId || '',
        detail: `Self service profile update: ${Object.keys(payload).join(', ')}`,
      },
    });

    const users = await dataService.users();
    const updated = users.find((u) => String(u.userId) === String(req.user.userId));
    return res.json({
      success: true,
      message: 'Profile updated successfully',
      data: await buildProfileResponse(updated || { ...req.user, ...payload }),
    });
  })
);

module.exports = router;
