const router = require('express').Router();
const appsScript = require('../services/appsScriptClient');
const dataService = require('../services/dataService');
const service = require('../services/periodAttendanceService');
const { requireRole, actorOf } = require('../middleware/auth');
const { asyncHandler, badRequest, forbidden, notFound } = require('../middleware/error');
const { resolveFacultyRow } = require('../utils/facultyScope');
const { toCsv } = require('./reports');

const EXPORT_COLUMNS = [
  'attendanceRecordId',
  'attendanceDate',
  'day',
  'periodNumber',
  'facultyId',
  'facultyName',
  'subjectCode',
  'subjectName',
  'semester',
  'section',
  'submissionStatus',
  'correctionStatus',
  'actualSubmissionTime',
  'submissionDeadline',
  'registerNumber',
  'studentName',
  'studentStatus',
];

/** Everything the PDF header needs, captured from the saved period record. */
const pdfMetaFor = (record) => ({
  attendanceRecordId: record.recordId,
  recordId: record.recordId,
  day: service.dayFor(record.attendanceDate),
  date: record.attendanceDate,
  periodNumber: record.periodNumber,
  facultyId: record.facultyId,
  facultyName: record.facultyName,
  subjectCode: record.subjectCode,
  subjectName: record.subjectName,
  semester: record.semester,
  section: record.section,
  departmentId: record.departmentId,
  departmentName: record.departmentName,
  correctionStatus: service.correctionLabel(record),
  facultySubmissionTime: record.actualSubmissionTime || record.updatedAt || record.createdAt || '',
});

const sessionForPdf = async (record) => {
  const session = await service.sessionForRecord(record);
  if (!session) {
    throw badRequest('No saved attendance session exists for this period yet. Mark and submit the attendance first.');
  }
  return session;
};

const visibleTo = async (record, user, options = {}) => {
  if (user.role === 'admin') return;
  if (record.departmentId && record.departmentId !== user.departmentId) {
    throw forbidden('This period belongs to another department.');
  }
  if (user.role === 'faculty') {
    const me = await resolveFacultyRow(user);
    const mine =
      me &&
      ((record.facultyId && record.facultyId === me.facultyId) ||
        (record.facultyName && String(record.facultyName).toLowerCase() === String(me.name || '').toLowerCase()));
    const approvedMine = options.allowApprovedCorrection && me && String(record.correctionApprovedFacultyId || '').trim() === String(me.facultyId || '').trim() && String(record.submissionStatus || '').toUpperCase() === 'CORRECTION_APPROVED' && !String(record.correctionEditUsedAt || '').trim();
    if (!mine && !approvedMine) throw forbidden('This period belongs to another faculty member.');
  }
};

router.get(
  '/today',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const data = await service.todayFor(req.user, actorOf(req));
    return res.json({ success: true, message: 'Operation successful', data });
  })
);

router.get(
  '/settings',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const departmentId = req.user.role === 'admin' ? req.query.departmentId : req.user.departmentId;
    const settings = await service.settingsFor(departmentId);
    return res.json({ success: true, message: 'Operation successful', data: settings });
  })
);

router.put(
  '/settings',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const limits = {
      submissionWindowMinutes: [0, 180, 'Submission window must be between 0 and 180 minutes.'],
      graceMinutes: [0, 180, 'Grace period must be between 0 and 180 minutes.'],
      reminderMinutes: [1, 180, 'Reminder lead time must be between 1 and 180 minutes.'],
      lookbackDays: [1, 60, 'Lookback must be between 1 and 60 days.'],
    };
    const errors = {};
    Object.entries(limits).forEach(([field, [min, max, message]]) => {
      if (body[field] === undefined || body[field] === '') return;
      const value = Number(body[field]);
      if (!Number.isFinite(value) || value < min || value > max) errors[field] = message;
    });
    if (body.notificationLeadTimes !== undefined && body.notificationLeadTimes !== '') {
      const raw = Array.isArray(body.notificationLeadTimes)
        ? body.notificationLeadTimes
        : String(body.notificationLeadTimes).split(',');
      const values = raw.map((item) => Number(String(item).trim()));
      if (!values.length || values.some((value) => !Number.isFinite(value) || value < 0 || value > 180) || values.length > 6) {
        errors.notificationLeadTimes = 'Use up to 6 comma-separated minute values between 0 and 180.';
      }
    }
    if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);
    const departmentId = req.user.role === 'admin' ? body.departmentId || req.query.departmentId : req.user.departmentId;
    const saved = await service.saveSettings({ ...body, departmentId }, req.user, actorOf(req));
    return res.json({ success: true, message: 'Attendance deadline settings saved', data: saved });
  })
);

router.get(
  '/export',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const format = String(req.query.format || 'csv').toLowerCase();
    if (!['csv', 'pdf', 'docx', 'xlsx'].includes(format)) throw badRequest('Unsupported format. Use pdf, xlsx, docx, or csv.');
    const query = { ...req.query };
    if (req.user.role === 'faculty') {
      const me = await resolveFacultyRow(req.user);
      if (!me) throw forbidden('No faculty record is linked to your account.');
      query.facultyId = me.facultyId;
      delete query.faculty;
      delete query.departmentId;
    }
    const rows = await service.exportStudentRows(req.user, query);
    const suffix = [query.from || query.startDate || 'all', query.to || query.endDate || 'all'].join('-to-');
    const filters = { from: query.from || query.startDate || '', to: query.to || query.endDate || '', faculty: query.faculty || '', status: query.status || '', subject: query.subject || '' };
    if (format === 'pdf' || format === 'docx' || format === 'xlsx') {
      const { reportPdf, reportDocx, reportXlsx } = require('../services/letterDocuments');
      const title = req.user.role === 'faculty' ? 'My Attendance Report' : 'Faculty Period Attendance Report';
      const buffer = format === 'pdf' ? reportPdf({ title, columns: EXPORT_COLUMNS, rows, filters }) : format === 'xlsx' ? reportXlsx({ title, columns: EXPORT_COLUMNS, rows, filters }) : reportDocx({ title, columns: EXPORT_COLUMNS, rows, filters });
      const type = format === 'pdf' ? 'application/pdf' : format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Disposition', `attachment; filename="faculty-period-attendance-${suffix}.${format}"`);
      return res.send(buffer);
    }
    const csv = toCsv(EXPORT_COLUMNS, rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="faculty-period-attendance-${suffix}.csv"`);
    return res.send(csv);
  })
);

router.get(
  '/missed',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const data = await service.missedFor(req.user, req.query);
    return res.json({ success: true, message: 'Operation successful', data: data.rows, pagination: data.pagination, settings: data.settings, summary: data.summary });
  })
);

router.get(
  '/notification-monitoring',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const data = await service.notificationMonitoring(req.user, req.query);
    return res.json({
      success: true,
      message: 'Operation successful',
      data: data.rows,
      pagination: data.pagination,
      summary: data.summary,
    });
  })
);

router.post(
  '/reconcile',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const departmentId = req.user.role === 'admin' ? body.departmentId || req.query.departmentId || '' : req.user.departmentId;
    const result = await service.reconcile({
      actor: actorOf(req),
      departmentId,
      lookbackDays: body.lookbackDays,
      notify: body.notify !== false,
    });
    return res.json({ success: true, message: 'Period attendance reconciled', data: result });
  })
);

router.post(
  '/periods',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const data = await service.createPeriod({ input: req.body || {}, user: req.user, actor: actorOf(req) });
    return res.status(201).json({ success: true, message: 'Period added for faculty', data });
  })
);

router.put(
  '/:id/period',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const data = await service.updatePeriod({ record, input: req.body || {}, user: req.user, actor: actorOf(req) });
    return res.json({ success: true, message: 'Period updated', data });
  })
);

router.post(
  '/:id/cancel',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const data = await service.cancelPeriod({
      record,
      reason: (req.body || {}).reason,
      user: req.user,
      actor: actorOf(req),
    });
    return res.json({ success: true, message: 'Period cancelled', data });
  })
);

router.delete(
  '/:id',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const data = await service.deletePeriod({ record, user: req.user, actor: actorOf(req) });
    return res.json({ success: true, message: 'Period deleted', data });
  })
);

router.get(
  '/',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const data = await service.listRecords(req.user, req.query);
    return res.json({ success: true, message: 'Operation successful', data: data.rows, pagination: data.pagination, settings: data.settings, summary: data.summary });
  })
);

router.post(
  '/:id/pdf',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const session = await sessionForPdf(record);
    const result = await appsScript.post(
      'generate_attendance_pdf',
      {
        attendanceSessionId: session.sessionId,
        generatedByName: req.user.name,
        regenerate: true,
        meta: pdfMetaFor(record),
      },
      actorOf(req)
    );
    return res.json({
      success: true,
      message: `Attendance PDF generated (version ${(result.data && result.data.version) || 1}).`,
      data: result.data || {},
    });
  })
);

router.get(
  '/:id/pdf',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const session = await sessionForPdf(record);
    const pdf = (await dataService.attendancePdfs().catch(() => []))
      .find((row) => String(row.attendanceSessionId || '') === String(session.sessionId));
    if (!pdf) throw notFound('No PDF has been generated for this period yet. Generate it first.');
    const result = await appsScript.post(
      'download_attendance_pdf',
      { attendanceSessionId: session.sessionId },
      actorOf(req)
    );
    const file = result.data || {};
    if (!file.base64) throw notFound('The stored PDF could not be read from Drive. Generate it again.');
    const buffer = Buffer.from(String(file.base64), 'base64');
    const fileName = String(file.fileName || 'attendance.pdf').replace(/["\\]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    return res.send(buffer);
  })
);

router.get(
  '/:id',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const data = await service.detailFor(record, req.user);
    return res.json({
      success: true,
      message: 'Operation successful',
      data,
    });
  })
);

router.post(
  '/:id/correction-request',
  requireRole('faculty'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const result = await service.requestCorrection({
      record,
      reason: req.body.reason,
      entries: req.body.students,
      user: req.user,
      actor: actorOf(req),
    });
    return res.status(201).json({ success: true, message: 'Correction request sent to the HOD for approval', data: result });
  })
);

router.post(
  '/:id/correction-decision',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user);
    const result = await service.decideCorrection({
      record,
      decision: req.body.decision,
      reason: req.body.reason,
      user: req.user,
      actor: actorOf(req),
    });
    return res.json({
      success: true,
      message: result.decision === 'approved' ? 'Correction approved. Only the requesting faculty can now edit this attendance record once.' : 'Correction request rejected.',
      data: result,
    });
  })
);

router.post(
  '/:id/apply-correction',
  requireRole('faculty'),
  asyncHandler(async (req, res) => {
    const record = await service.findRecord(req.params.id);
    await visibleTo(record, req.user, { allowApprovedCorrection: true });
    const result = await service.applyApprovedCorrection({
      record,
      entries: req.body.students,
      user: req.user,
      actor: actorOf(req),
    });
    return res.json({ success: true, message: 'Attendance correction saved. Temporary edit access has been revoked.', data: result });
  })
);

router.post(
  '/submit',
  requireRole('faculty'),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const recordId = body.recordId || body.id;
    if (!recordId) throw badRequest('A period attendance recordId is required.', { recordId: 'Select a period' });
    const record = await service.findRecord(recordId);
    const result = await service.submitPeriod({
      record,
      entries: body.students,
      user: req.user,
      actor: actorOf(req),
    });
    return res.status(201).json({ success: true, message: 'Attendance submitted successfully', data: result });
  })
);

module.exports = router;
