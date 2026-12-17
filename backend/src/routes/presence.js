const router = require('express').Router();
const dataService = require('../services/dataService');
const sessionService = require('../services/sessionService');
const { asyncHandler, forbidden } = require('../middleware/error');
const { requireRole } = require('../middleware/auth');

router.get(
  '/presence',
  requireRole('admin', 'hod'),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'hod' && !req.user.departmentId) throw forbidden('No department is assigned to this account.');
    const [users, students, faculty] = await Promise.all([dataService.users(), dataService.students(), dataService.faculty()]);
    const byEmail = new Map();
    for (const s of students) byEmail.set(String(s.email || '').toLowerCase(), s);
    for (const f of faculty) byEmail.set(String(f.email || '').toLowerCase(), f);
    const enriched = (Array.isArray(users) ? users : []).map((u) => {
      const profile = byEmail.get(String(u.email || '').toLowerCase()) || {};
      return {
        ...u,
        registerNumber: u.registerNumber || profile.registerNumber || '',
        employeeId: u.employeeId || profile.employeeId || profile.staffId || '',
      };
    });
    const rows = await sessionService.presenceForUsers(enriched, { role: req.user.role, departmentId: req.user.departmentId });
    const summary = {
      total: rows.length,
      active: rows.filter((r) => r.status === 'active').length,
      inactive: rows.filter((r) => r.status !== 'active').length,
      students: rows.filter((r) => r.role === 'student').length,
      faculty: rows.filter((r) => r.role === 'faculty').length,
      timeoutMs: sessionService.HEARTBEAT_TIMEOUT_MS,
    };
    return res.json({ success: true, message: 'Operation successful', data: rows, summary, sessionTracking: sessionService.storageAvailable() });
  })
);

module.exports = router;
