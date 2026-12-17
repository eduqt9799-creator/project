const router = require('express').Router();
const { crudFactory } = require('../services/crudFactory');
const appsScript = require('../services/appsScriptClient');
const dataService = require('../services/dataService');
const { SPECS, validate } = require('../utils/validate');
const { requireRole, actorOf } = require('../middleware/auth');
const { asyncHandler, badRequest, forbidden, notFound } = require('../middleware/error');
const { SINGLE_DEPARTMENT } = require('../config/department');
const { timetableConflicts } = require('../utils/timetableConflicts');
const { timeToMinutes } = require('./timetableInternal');
const { loadStudentProfile } = require('../utils/studentScope');

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const dayIndex = (day) => DAYS.indexOf(String(day));
const badRequestTime = () => badRequest('End time must be later than start time.', { endTime: 'Invalid time range' });
const sectionOf = (value) => String(value ?? '').trim().toUpperCase() || 'A';

const writeAudit = async (req, action, recordId, detail) => {
  try {
    await appsScript.post('audit_log', {
      record: {
        action,
        resource: 'Timetable',
        recordId: String(recordId || ''),
        performedBy: req.user.userId,
        performedByName: req.user.name,
        performedByRole: req.user.role,
        departmentId: req.user.departmentId || '',
        detail: typeof detail === 'string' ? detail : JSON.stringify(detail || {}),
      },
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[audit] failed to write audit log', error.message);
  }
};

const inScope = (user, row) => {
  if (user.role === 'admin') return true;
  const own = String(user.departmentId || SINGLE_DEPARTMENT.departmentId || '');
  const rowDept = String(row.departmentId || SINGLE_DEPARTMENT.departmentId || '');
  return own === '' || rowDept === own;
};

/** Everything the conflict rules need, loaded once per request. */
const conflictContext = async () => {
  const [rows, subjects, faculties, allocations] = await Promise.all([
    dataService.timetable(),
    dataService.subjects(),
    dataService.faculty(),
    dataService.subjectAllocations(),
  ]);
  return { rows, subjects, faculties, allocations };
};

/**
 * The specific save_/update_/delete_timetable_entry actions only exist in
 * newer Code.gs deployments. Older ones still expose the generic
 * create_/update_/delete_<table> dialect (used for every other resource), so
 * fall back to it instead of failing the whole write with a 502. Conflict
 * checks already ran on this side before either call.
 */
const writeTimetableAction = async (specificAction, fallbackAction, payload, actor) => {
  try {
    return await appsScript.post(specificAction, payload, actor);
  } catch (error) {
    if (!/Unknown (?:GET|POST) action/.test(String(error && error.message))) throw error;
    return appsScript.post(fallbackAction, payload, actor);
  }
};

// --------------------------------------------------------------- grid (read)
// The whole editable week for one section (or one faculty member): small enough
// to return unpaged, unlike the paginated CRUD list.
router.get(
  '/grid',
  requireRole('admin', 'hod', 'faculty', 'student'),
  asyncHandler(async (req, res) => {
    const { semester, section, facultyId, day, departmentId } = req.query;
    let rows = await dataService.timetable();
    rows = rows.filter((r) => inScope(req.user, r));

    if (req.user.role === 'student') {
      const profile = await loadStudentProfile(req, dataService);
      const own = profile ? Number(profile.semester) : NaN;
      if (Number.isFinite(own)) rows = rows.filter((r) => r.semester === undefined || r.semester === '' || Number(r.semester) === own);
    }
    if (semester) rows = rows.filter((r) => Number(r.semester) === Number(semester));
    if (section) rows = rows.filter((r) => sectionOf(r.section) === sectionOf(section));
    if (facultyId) rows = rows.filter((r) => String(r.facultyId || '') === String(facultyId));
    if (day) rows = rows.filter((r) => String(r.day || '').trim().toLowerCase() === String(day).trim().toLowerCase());
    if (departmentId) rows = rows.filter((r) => String(r.departmentId || '') === String(departmentId));

    // Derive periodNumber for legacy rows or deployments where Google Sheet has no periodNumber column
    const periodTimesByNumber = new Map();
    rows.forEach((r) => {
      const n = Number(r.periodNumber) || 0;
      if (n && r.startTime && r.endTime) {
        if (!periodTimesByNumber.has(n)) {
          periodTimesByNumber.set(n, { startTime: r.startTime, endTime: r.endTime });
        }
      }
    });

    const uniqueStartTimes = [...new Set(rows.map((r) => r.startTime).filter(Boolean))].sort(
      (a, b) => timeToMinutes(a) - timeToMinutes(b)
    );
    const periodByStartTime = new Map();
    uniqueStartTimes.forEach((st, idx) => {
      let matchedPNum = null;
      for (const [pNum, times] of periodTimesByNumber.entries()) {
        if (times.startTime === st) {
          matchedPNum = pNum;
          break;
        }
      }
      periodByStartTime.set(st, matchedPNum || idx + 1);
    });

    const normalizedRows = rows.map((r) => {
      let pNum = Number(r.periodNumber) || 0;
      if (!pNum && r.startTime) {
        pNum = periodByStartTime.get(r.startTime) || 0;
      }
      return {
        ...r,
        periodNumber: pNum || r.periodNumber || 1,
        section: sectionOf(r.section),
        departmentId: r.departmentId || SINGLE_DEPARTMENT.departmentId,
      };
    });

    const sorted = [...normalizedRows].sort(
      (a, b) => dayIndex(a.day) - dayIndex(b.day) || timeToMinutes(a.startTime) - timeToMinutes(b.startTime)
    );

    // Period rows for the grid: one entry per periodNumber with its time span.
    const periodMap = new Map();
    sorted.forEach((r) => {
      const n = Number(r.periodNumber) || 0;
      if (!n) return;
      const current = periodMap.get(n) || { periodNumber: n, startTime: r.startTime, endTime: r.endTime };
      if (r.startTime && (!current.startTime || timeToMinutes(r.startTime) < timeToMinutes(current.startTime))) current.startTime = r.startTime;
      if (r.endTime && (!current.endTime || timeToMinutes(r.endTime) > timeToMinutes(current.endTime))) current.endTime = r.endTime;
      periodMap.set(n, current);
    });
    const periods = [...periodMap.values()].sort((a, b) => a.periodNumber - b.periodNumber);

    return res.json({ success: true, message: 'Operation successful', data: { rows: sorted, periods, days: DAYS } });
  })
);

// -------------------------------------------------------- conflict validation
// Dry run for the grid: never writes, answers "may this cell exist?".
router.post(
  '/validate',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const { errors, data } = validate(req.body, SPECS.timetableEntry);
    if (Object.keys(errors).length) {
      return res.json({
        success: true,
        message: 'Operation successful',
        data: { valid: false, conflicts: Object.values(errors) },
      });
    }
    data.departmentId = SINGLE_DEPARTMENT.departmentId;
    const { rows, subjects, faculties, allocations } = await conflictContext();
    const conflicts = timetableConflicts({
      entry: data,
      excludeId: String(req.body.excludeId || ''),
      rows,
      subjects,
      faculties,
      allocations,
    });
    return res.json({ success: true, message: 'Operation successful', data: { valid: conflicts.length === 0, conflicts } });
  })
);

// ------------------------------------------------------------- grid (writes)
// Defined before the CRUD router so their paths can never be swallowed by its
// PUT /:id and DELETE /:id catch-alls.
router.post(
  '/entry',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const { errors, data } = validate(req.body, SPECS.timetableEntry);
    if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);
    data.departmentId = SINGLE_DEPARTMENT.departmentId;

    const { rows, subjects, faculties, allocations } = await conflictContext();
    const conflicts = timetableConflicts({ entry: data, rows, subjects, faculties, allocations });
    if (conflicts.length) throw badRequest(conflicts.join(' '));

    const record = dataService.removeUndefined(data);
    const result = await writeTimetableAction('save_timetable_entry', 'create_timetable', { record }, actorOf(req));
    const created = (result && result.data) || record;
    await writeAudit(req, 'create', created.timetableId || '', record);
    return res.status(201).json({ success: true, message: 'Timetable entry saved', data: created });
  })
);

router.put(
  '/entry/:id',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const { errors, data } = validate(req.body, SPECS.timetableEntry);
    if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);
    data.departmentId = SINGLE_DEPARTMENT.departmentId;

    const { rows, subjects, faculties, allocations } = await conflictContext();
    const existingRow = rows.find((r) => String(r.timetableId || '') === String(req.params.id));
    if (!existingRow) throw notFound('Timetable entry not found');
    if (!inScope(req.user, existingRow)) throw forbidden('You cannot modify records outside your department.');

    const conflicts = timetableConflicts({
      entry: data,
      excludeId: String(req.params.id),
      rows,
      subjects,
      faculties,
      allocations,
    });
    if (conflicts.length) throw badRequest(conflicts.join(' '));

    const patch = dataService.removeUndefined(data);
    const result = await writeTimetableAction(
      'update_timetable_entry',
      'update_timetable',
      { id: String(req.params.id), record: patch },
      actorOf(req)
    );
    const updated = (result && result.data) || { ...existingRow, ...patch };
    await writeAudit(req, 'update', req.params.id, patch);
    return res.json({ success: true, message: 'Timetable entry updated', data: updated });
  })
);

router.delete(
  '/entry/:id',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const rows = await dataService.timetable();
    const existingRow = rows.find((r) => String(r.timetableId || '') === String(req.params.id));
    if (!existingRow) throw notFound('Timetable entry not found');
    if (!inScope(req.user, existingRow)) throw forbidden('You cannot modify records outside your department.');

    const result = await writeTimetableAction(
      'delete_timetable_entry',
      'delete_timetable',
      { id: String(req.params.id) },
      actorOf(req)
    );
    await writeAudit(req, 'delete', req.params.id, {
      day: existingRow.day,
      startTime: existingRow.startTime,
      endTime: existingRow.endTime,
      subjectCode: existingRow.subjectCode,
      semester: existingRow.semester,
      section: existingRow.section,
      periodNumber: existingRow.periodNumber,
      facultyId: existingRow.facultyId,
    });
    return res.json({ success: true, message: 'Timetable entry deleted', data: result && result.data });
  })
);

// ---------------------------------------------- subject options per faculty
// Active subject allocations for the grid's subject/faculty pickers. Anyone who
// may edit the timetable (including faculty) needs the whole department's list,
// otherwise they could only ever schedule their own subjects.
router.get(
  '/allocations',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    let rows = await dataService.subjectAllocations();
    rows = rows.filter((r) => inScope(req.user, r) && String(r.status || 'active').toLowerCase() === 'active');

    const facultyId = String(req.query.facultyId || '').trim();
    if (facultyId) rows = rows.filter((r) => String(r.facultyId || '') === facultyId);
    if (req.query.semester) rows = rows.filter((r) => Number(r.semester) === Number(req.query.semester));
    if (req.query.subjectCode) {
      rows = rows.filter((r) => String(r.subjectCode || '').toUpperCase() === String(req.query.subjectCode).toUpperCase());
    }

    const sorted = [...rows].sort(
      (a, b) => Number(a.semester) - Number(b.semester) || String(a.subjectCode).localeCompare(String(b.subjectCode))
    );
    return res.json({ success: true, message: 'Operation successful', data: sorted });
  })
);

router.use(
  crudFactory({
    resource: 'Timetable',
    table: 'timetable',
    idField: 'timetableId',
    createSpec: { ...SPECS.timetable },
    updateSpec: { ...SPECS.timetable },
    listSpec: { day: {}, semester: {}, subjectCode: {}, departmentId: {} },
    searchFields: ['day', 'subjectCode', 'subjectName'],
    // One subject can only occupy a given day + start time + semester + department once.
    uniqueKeys: [['day', 'startTime', 'semester', 'departmentId', 'subjectCode']],
    roles: {
      read: ['admin', 'hod', 'faculty', 'student'],
      create: ['admin', 'hod', 'faculty'],
      update: ['admin', 'hod', 'faculty'],
      delete: ['admin', 'hod', 'faculty'],
    },
    sort: (a, b) => dayIndex(a.day) - dayIndex(b.day) || timeToMinutes(a.startTime) - timeToMinutes(b.startTime),
    beforeCreate: (data) => {
      if (timeToMinutes(data.endTime) <= timeToMinutes(data.startTime)) badRequestTime();
    },
    beforeUpdate: (data) => {
      if (data.startTime && data.endTime && timeToMinutes(data.endTime) <= timeToMinutes(data.startTime)) badRequestTime();
    },
  })
);

module.exports = router;
module.exports.DAYS = DAYS;
