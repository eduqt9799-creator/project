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
const { parseTimetableUpload, evaluateEntries, sectionOf: normalizeSection } = require('../services/timetableImport/validate');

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
      const ownSection = normalizeSection(profile?.section || '');
      if (ownSection) rows = rows.filter((r) => !r.section || normalizeSection(r.section) === ownSection);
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
const normalizeUploadEntries = (rows, defaults) => (Array.isArray(rows) ? rows : []).map((row) => ({
  ...row,
  section: normalizeSection(row.section || defaults.section),
  semester: row.semester === '' || row.semester === undefined || row.semester === null ? Number(defaults.semester) : Number(row.semester),
  departmentId: SINGLE_DEPARTMENT.departmentId,
  departmentName: SINGLE_DEPARTMENT.departmentName,
}));

const timetableHistoryRows = async () => {
  try {
    const rows = await dataService.timetableHistory();
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    if (/Unknown (?:GET|POST) action|not supported/i.test(String(error && error.message))) return [];
    throw error;
  }
};

router.post(
  '/import/parse',
  requireRole('admin', 'hod'),
  asyncHandler(async (req, res) => {
    const { fileName, mimeType, dataBase64, semester, section } = req.body || {};
    if (!dataBase64) throw badRequest('Choose a timetable file to upload.');
    const defaults = {
      semester: semester === undefined || semester === '' ? '' : Number(semester),
      section: normalizeSection(section || 'A'),
    };
    let parsed;
    try {
      parsed = await parseTimetableUpload({ fileName, mimeType, dataBase64, defaults });
    } catch (error) {
      const msg = String(error && error.message || 'Could not read the timetable file.');
      if (error && error.status) throw error;
      throw badRequest(msg);
    }

    const context = await conflictContext();
    const rows = normalizeUploadEntries(parsed.rows, defaults);
    const evaluated = evaluateEntries(rows, context);

    await writeAudit(req, 'timetable_import_parse', '', {
      fileName: parsed.file.fileName,
      semester: defaults.semester,
      section: defaults.section,
      rowCount: evaluated.length,
    });

    return res.json({
      success: true,
      message: 'Timetable file processed.',
      data: { file: parsed.file, rows: evaluated, warnings: parsed.warnings, rawText: parsed.rawText ? String(parsed.rawText).slice(0, 20000) : '' },
    });
  })
);

router.post(
  '/import/publish',
  requireRole('admin', 'hod'),
  asyncHandler(async (req, res) => {
    const { rows: inputRows, semester, section, fileName, replaceExisting = true } = req.body || {};
    const defaults = { semester: Number(semester), section: normalizeSection(section || 'A') };
    if (!Number.isFinite(defaults.semester) || defaults.semester < 1 || defaults.semester > 10) {
      throw badRequest('Select a valid semester before publishing.');
    }
    const rows = normalizeUploadEntries(inputRows, defaults);
    if (!rows.length) throw badRequest('No timetable rows to publish.');

    const context = await conflictContext();
    const evaluated = evaluateEntries(rows, context);
    const invalid = evaluated.filter((r) => r.errors && r.errors.length);
    if (invalid.length) {
      return res.status(400).json({
        success: false,
        message: 'Fix ' + invalid.length + ' row(s) before publishing.',
        errors: { rows: invalid.slice(0, 20).map((r) => ({ rowNumber: r.rowNumber, errors: r.errors })) },
        data: { rows: evaluated },
      });
    }

    const inScopeExisting = context.rows.filter((r) =>
      inScope(req.user, r) &&
      Number(r.semester) === defaults.semester &&
      normalizeSection(r.section) === defaults.section
    );

    const created = [];
    for (const row of evaluated) {
      const record = dataService.removeUndefined({
        day: row.day, startTime: row.startTime, endTime: row.endTime,
        subjectCode: row.subjectCode, subjectName: row.subjectName,
        semester: defaults.semester, section: defaults.section,
        periodNumber: Number(row.periodNumber), facultyId: row.facultyId || '',
        facultyName: row.facultyName || '',
        departmentId: SINGLE_DEPARTMENT.departmentId, departmentName: SINGLE_DEPARTMENT.departmentName, status: 'active',
      });
      const result = await writeTimetableAction('save_timetable_entry', 'create_timetable', { record }, actorOf(req));
      created.push((result && result.data) || record);
    }

    let replaced = 0;
    if (replaceExisting) {
      for (const row of inScopeExisting) {
        const id = String(row.timetableId || '').trim();
        if (!id) continue;
        await writeTimetableAction('delete_timetable_entry', 'delete_timetable', { id }, actorOf(req));
        replaced += 1;
      }
    }

    const historyRecord = {
      departmentId: SINGLE_DEPARTMENT.departmentId, departmentName: SINGLE_DEPARTMENT.departmentName,
      semester: defaults.semester, section: defaults.section,
      action: replaceExisting ? 'replace_publish' : 'publish',
      fileName: String(fileName || '').trim(),
      uploadedBy: req.user.userId || '', uploadedByName: req.user.name || '', uploadedByRole: req.user.role || '',
      rowCount: created.length, replacedRowCount: replaced,
      snapshotJson: JSON.stringify(evaluated.map((r) => ({
        day: r.day, periodNumber: r.periodNumber, startTime: r.startTime, endTime: r.endTime,
        subjectCode: r.subjectCode, subjectName: r.subjectName, facultyId: r.facultyId, facultyName: r.facultyName,
        semester: defaults.semester, section: defaults.section,
      }))).slice(0, 45000),
      notes: replaceExisting ? ('Replaced ' + replaced + ' existing row(s).') : 'Published without replacing existing rows.',
      createdAt: new Date().toISOString(),
    };
    try { await appsScript.post('create_timetable_history', { record: historyRecord }, actorOf(req)); } catch (error) { console.error('[timetable] failed to save history', error.message); }
    await writeAudit(req, 'timetable_import_publish', '', { fileName: historyRecord.fileName, semester: defaults.semester, section: defaults.section, rowCount: created.length, replacedRowCount: replaced });

    return res.status(201).json({ success: true, message: 'Timetable published (' + created.length + ' row(s)' + (replaceExisting ? ', replaced ' + replaced : '') + ').', data: { createdCount: created.length, replacedCount: replaced, semester: defaults.semester, section: defaults.section } });
  })
);

router.get(
  '/import/history',
  requireRole('admin', 'hod'),
  asyncHandler(async (req, res) => {
    const semester = req.query.semester ? Number(req.query.semester) : null;
    const section = req.query.section ? normalizeSection(req.query.section) : null;
    let rows = await timetableHistoryRows();
    rows = rows.filter((r) => inScope(req.user, r));
    if (semester) rows = rows.filter((r) => Number(r.semester) === semester);
    if (section) rows = rows.filter((r) => normalizeSection(r.section) === section);
    rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return res.json({ success: true, message: 'Operation successful', data: rows.slice(0, 50) });
  })
);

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
