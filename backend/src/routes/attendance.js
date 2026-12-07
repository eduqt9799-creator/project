const router = require('express').Router();
const appsScript = require('../services/appsScriptClient');
const dataService = require('../services/dataService');
const { requireRole, actorOf } = require('../middleware/auth');
const { asyncHandler, badRequest, forbidden, notFound } = require('../middleware/error');
const { validate, SPECS, currentIstParts, isPastFacultyDeadline, facultyDeadlineMessage } = require('../utils/validate');
const { byRegisterNumber } = require('../utils/naturalSort');
const { resolveFacultyRow, allocationsFor, assertCanWriteForSubject } = require('../utils/facultyScope');
const { findStudentProfile } = require('../utils/profileLink');

const VALID_STATUS = ['present', 'absent', 'on_duty'];
const STATUS_LABELS = { present: 'Present', absent: 'Absent', on_duty: 'On Duty' };

const isSameDepartment = (user, row) => String(row.departmentId || '') === String(user.departmentId || '');
const sameText = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const sectionOf = (value) => String(value || '').trim().toUpperCase() || 'A';
const TZ = process.env.ATTENDANCE_TIMEZONE || 'Asia/Kolkata';
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayForDate = (value) => {
  const text = String(value || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
  const date = new Date(`${text}T12:00:00+05:30`);
  if (Number.isNaN(date.getTime())) return '';
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long' }).format(date);
  return WEEKDAYS.includes(weekday) ? weekday : '';
};
const sessionPdfMeta = (session, override = {}) => ({
  attendanceRecordId: session.sessionId || '',
  recordId: session.sessionId || '',
  day: dayForDate(session.date),
  date: session.date,
  periodNumber: session.periodNumber,
  facultyId: session.facultyId || '',
  facultyName: session.facultyName || '',
  subjectCode: session.subjectCode || '',
  subjectName: session.subjectName || '',
  semester: session.semester,
  section: sectionOf(session.section),
  departmentId: session.departmentId || '',
  departmentName: session.departmentName || '',
  correctionStatus: '',
  facultySubmissionTime: session.updatedAt || session.createdAt || '',
  ...override,
});
const timeToMinutes = (value) => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!match) return NaN;
  return Number(match[1]) * 60 + Number(match[2]);
};

/**
 * Best-effort in-app notification to the department HOD(s) and every admin
 * after attendance is saved, so the register reaches the HOD and admin portals
 * without anyone having to poll. Runs after the Apps Script write, and its own
 * failure never fails the save.
 */
const notifyManagers = async (departmentId, title, message, entityId) => {
  try {
    const users = await dataService.users();
    const targets = users.filter((u) => {
      const role = String(u.role || '').toLowerCase();
      const status = String(u.status || 'active').toLowerCase();
      if (status !== 'active') return false;
      if (role === 'admin') return true;
      return role === 'hod' && (!departmentId || String(u.departmentId || '') === String(departmentId));
    });
    if (!targets.length) return;
    await appsScript.post('create_notifications', {
      records: targets.map((u) => ({
        userId: u.userId,
        title,
        message,
        type: 'attendance',
        isRead: 'FALSE',
        readAt: '',
        createdAt: new Date().toISOString(),
        link: '',
        entityType: 'attendance',
        entityId: String(entityId || ''),
      })),
    });
  } catch (error) {
    // The register itself is already persisted; a missed ping must not undo it.
  }
};

const statusLabelOf = (status) => STATUS_LABELS[String(status || '').toLowerCase()] || String(status || '');

/** Student attendance register for one session — department scoped, register-number ordered. */
const buildSummary = (rows, registerNumber) => {
  const map = new Map();
  rows
    .filter((r) => String(r.registerNumber || '').toUpperCase() === registerNumber)
    .forEach((r) => {
      const key = `${r.subjectCode}__${Number(r.semester) || 0}`;
      if (!map.has(key)) {
        map.set(key, {
          subjectCode: r.subjectCode,
          subjectName: r.subjectName,
          semester: Number(r.semester) || 0,
          departmentId: r.departmentId,
          departmentName: r.departmentName,
          totalClasses: 0,
          present: 0,
          absent: 0,
          onDuty: 0,
          attendancePercentage: 0,
          lastMarkedDate: '',
        });
      }
      const entry = map.get(key);
      const status = String(r.status).toLowerCase();
      if (status === 'on_duty') {
        // OD is tracked separately and excluded from the percentage denominator
        // so an approved duty never distorts the present/absent ratio.
        entry.onDuty += 1;
        entry.totalClasses += 1;
      } else {
        entry.totalClasses += 1;
        if (status === 'present') entry.present += 1;
        else entry.absent += 1;
      }
      if (!entry.lastMarkedDate || String(r.date) > entry.lastMarkedDate) entry.lastMarkedDate = String(r.date);
    });
  return [...map.values()]
    .map((e) => {
      const graded = e.present + e.absent;
      return {
        ...e,
        attendancePercentage: graded ? Number(((e.present / graded) * 100).toFixed(2)) : 0,
      };
    })
    .sort((a, b) => a.semester - b.semester || a.subjectCode.localeCompare(b.subjectCode));
};

// ---------------------------------------------------------------------- GET
/** Resolves the authenticated student's own register number (never from the client). */
const resolveOwnRegisterNumber = async (req) => {
  const students = await dataService.students();
  const me = findStudentProfile(students, req.user);
  if (!me) throw notFound('Student record not found for this account');
  return String(me.registerNumber).toUpperCase();
};

// Student: own summary only.
router.get(
  '/summary',
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const registerNumber = await resolveOwnRegisterNumber(req);
    const all = await dataService.attendance();
    const mine = all.filter((r) => String(r.registerNumber || '').toUpperCase() === registerNumber);
    return res.json({ success: true, message: 'Operation successful', data: buildSummary(mine, registerNumber) });
  })
);

// Student: own raw attendance history (cannot be widened by query parameters).
router.get(
  '/me',
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const registerNumber = await resolveOwnRegisterNumber(req);
    let rows = (await dataService.attendance()).filter(
      (r) => String(r.registerNumber || '').toUpperCase() === registerNumber
    );
    if (req.query.semester) rows = rows.filter((r) => Number(r.semester) === Number(req.query.semester));
    if (req.query.subjectCode) rows = rows.filter((r) => String(r.subjectCode).toUpperCase() === String(req.query.subjectCode).toUpperCase());
    if (req.query.status) rows = rows.filter((r) => String(r.status).toLowerCase() === String(req.query.status).toLowerCase());
    const sorted = [...rows].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return res.json({ success: true, message: 'Operation successful', data: sorted });
  })
);

// Faculty / HOD / Admin: filterable attendance history (department scope applied server-side).
router.get(
  '/',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const { date, startDate, endDate, semester, subjectCode, registerNumber, status } = req.query;
    let rows = await dataService.attendance();
    rows = rows.filter((r) => (req.user.role === 'admin' ? true : isSameDepartment(req.user, r)));
    if (req.query.departmentId) rows = rows.filter((r) => String(r.departmentId) === String(req.query.departmentId));
    if (date) rows = rows.filter((r) => String(r.date) === String(date));
    if (startDate) rows = rows.filter((r) => String(r.date) >= String(startDate));
    if (endDate) rows = rows.filter((r) => String(r.date) <= String(endDate));
    if (semester) rows = rows.filter((r) => Number(r.semester) === Number(semester));
    if (subjectCode) rows = rows.filter((r) => String(r.subjectCode).toUpperCase() === String(subjectCode).toUpperCase());
    if (registerNumber) rows = rows.filter((r) => String(r.registerNumber).toUpperCase() === String(registerNumber).toUpperCase());
    if (status) rows = rows.filter((r) => String(r.status).toLowerCase() === String(status).toLowerCase());
    if (req.query.search) {
      rows = rows.filter((r) => dataService.matchesSearch(r, req.query.search, ['registerNumber', 'studentName', 'subjectCode', 'subjectName', 'facultyName']));
    }
    const sorted = [...rows]
      .sort((a, b) => {
        const cmp = String(b.date).localeCompare(String(a.date));
        return cmp !== 0 ? cmp : byRegisterNumber(a, b);
      })
      .map((row) => ({
        ...row,
        day: dayForDate(row.date),
        attendanceRecordId: String(row.attendanceSessionId || row.attendanceId || ''),
        periodLabel: row.periodNumber ? `Period ${Number(row.periodNumber)}` : '',
        submissionTime: String(row.markedAt || row.updatedAt || ''),
      }));
    const { rows: pageRows, pagination } = dataService.paginate(sorted, req.query.page, req.query.limit);
    return res.json({ success: true, message: 'Operation successful', data: pageRows, pagination });
  })
);

// Roster for marking one session: authorized department students, register-number ascending.
// With `periodNumber` the roster is scoped to one period + section (the session
// model); without it the legacy single-class behaviour is preserved exactly.
router.get(
  '/roster',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const { semester, subjectCode, date, section, periodNumber } = req.query;
    // Only the fields this GET accepts are validated — SPECS.attendance also
    // requires a body `date`, but a roster query carries it separately (checked
    // below with its own message).
    const { errors, data } = validate(
      { semester, subjectCode },
      { semester: SPECS.attendance.semester, subjectCode: SPECS.attendance.subjectCode }
    );
    if (Object.keys(errors).length) throw badRequest('Select a valid semester and subject.', errors);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw badRequest('Select a valid date.', { date: 'Use YYYY-MM-DD' });
    if (section !== undefined && section !== '' && !/^[A-Za-z0-9-]{1,5}$/.test(String(section))) {
      throw badRequest('Select a valid section.', { section: 'Use 1-5 letters or digits' });
    }
    const period = periodNumber !== undefined && periodNumber !== '' ? Number(periodNumber) : null;
    if (period !== null && (!Number.isInteger(period) || period < 1 || period > 20)) {
      throw badRequest('Select a valid period.', { periodNumber: 'Period must be between 1 and 20' });
    }
    // A period roster always has a section; blank students sections count as A.
    const scopedSection = period !== null ? sectionOf(section || 'A') : '';

    const students = await dataService.students();
    const subjects = await dataService.subjects();
    const subject = subjects.find(
      (s) =>
        String(s.subjectCode).toUpperCase() === data.subjectCode &&
        Number(s.semester) === Number(data.semester) &&
        (req.user.role === 'admin' ? String(s.departmentId || '') === String(req.query.departmentId || s.departmentId || '') : String(s.departmentId || '') === String(req.user.departmentId || ''))
    );
    if (!subject) throw notFound('Subject not found in your department for the selected semester');

    // A faculty member may only open the register for a subject allocated to them.
    if (req.user.role === 'faculty') {
      const me = await resolveFacultyRow(req.user);
      const mine = me ? await allocationsFor(me.facultyId) : [];
      const allocated = mine.some(
        (a) =>
          String(a.subjectCode || '').toUpperCase() === data.subjectCode &&
          Number(a.semester) === Number(data.semester)
      );
      if (!allocated) {
        throw forbidden('You are not allocated to that subject for this semester. Ask your HOD to allocate it first.');
      }
    }

    const scopedStudents = students
      .filter((s) => String(s.departmentId || '') === String(subject.departmentId || ''))
      .filter((s) => Number(s.semester) === Number(data.semester))
      .filter((s) => !scopedSection || sectionOf(s.section) === scopedSection)
      .filter((s) => String(s.status || 'active').toLowerCase() === 'active')
      .sort(byRegisterNumber);

    const allAttendance = await dataService.attendance();
    const sameClass = (r) =>
      String(r.date) === String(date) &&
      String(r.subjectCode).toUpperCase() === data.subjectCode &&
      Number(r.semester) === Number(data.semester) &&
      String(r.departmentId || '') === String(subject.departmentId || '');
    const existing = allAttendance.filter((r) => {
      if (!sameClass(r)) return false;
      if (period !== null) {
        // Rows written before periods existed carry no period; they surface as
        // legacy rows below so the page can offer an audited reopen instead of
        // silently double-counting the student.
        return Number(r.periodNumber) === period && sectionOf(r.section) === scopedSection;
      }
      return true;
    });
    const legacyRows = period === null ? [] : allAttendance.filter((r) => sameClass(r) && !String(r.attendanceSessionId || '').trim());

    let session = null;
    if (period !== null) {
      const sessions = await dataService.attendanceSessions();
      session =
        sessions.find(
          (s) =>
            sameClass(s) &&
            Number(s.periodNumber) === period &&
            sectionOf(s.section) === scopedSection
        ) || null;
    }

    const alreadySubmitted = existing.length > 0 || legacyRows.length > 0;
    const closed = isPastFacultyDeadline(date);

    return res.json({
      success: true,
      message: 'Operation successful',
      data: {
        subject: {
          subjectId: subject.subjectId,
          subjectCode: subject.subjectCode,
          subjectName: subject.subjectName,
          semester: Number(subject.semester),
          credits: Number(subject.credits || 0),
          departmentId: subject.departmentId,
          departmentName: subject.departmentName,
        },
        date: String(date),
        submissionClosed: closed,
        cutoffMessage: closed ? facultyDeadlineMessage(date) : '',
        alreadySubmitted,
        serverTimeIst: currentIstParts(),
        students: scopedStudents.map((s) => {
          const reg = String(s.registerNumber).toUpperCase();
          const saved =
            existing.find((r) => String(r.registerNumber).toUpperCase() === reg) ||
            legacyRows.find((r) => String(r.registerNumber).toUpperCase() === reg);
          return {
            registerNumber: s.registerNumber,
            name: s.name,
            status: saved ? String(saved.status).toLowerCase() : '',
            attendanceId: saved ? saved.attendanceId : '',
          };
        }),
        session: session
          ? {
              sessionId: session.sessionId,
              periodNumber: Number(session.periodNumber),
              section: sectionOf(session.section),
              startTime: session.startTime || '',
              endTime: session.endTime || '',
              facultyId: session.facultyId || '',
              facultyName: session.facultyName || '',
              totalStudents: Number(session.totalStudents || 0),
              presentCount: Number(session.presentCount || 0),
              absentCount: Number(session.absentCount || 0),
              odCount: Number(session.odCount || 0),
              percentage: Number(session.percentage || 0),
              verifiedAt: session.verifiedAt || '',
              verifiedByName: session.verifiedByName || '',
              updatedAt: session.updatedAt || '',
            }
          : null,
        hasLegacyRows: legacyRows.length > 0,
      },
    });
  })
);

// ---------------------------------------------------------------------- POST
/**
 * Write gate shared by both save endpoints. Faculty may submit and re-edit a
 * register freely until 5:00 PM IST on the day AFTER the class (one full day
 * after submission); after that only an HOD/admin "Reopen & update"
 * (overrideCutoff + written reason) may change anything. Returns null when a
 * 403 response has already been written.
 */
const attendanceWriteGate = (req, res, date) => {
  const override = String(req.body.overrideCutoff || '') === 'true';
  const deadlinePast = isPastFacultyDeadline(date);
  if (deadlinePast) {
    const message = facultyDeadlineMessage(date);
    if (req.user.role === 'faculty') {
      res.status(403).json({ success: false, message });
      return null;
    }
    if (!override) {
      res.status(403).json({ success: false, message });
      return null;
    }
  }
  const reason = String(req.body.reason || '').trim();
  if (override && deadlinePast && reason.length < 3) {
    throw badRequest('A reason is required to reopen submitted attendance.', { reason: 'Enter a reason' });
  }
  return { override, reason, deadlinePast, reopened: override && deadlinePast };
};

router.post(
  '/',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const { errors, data } = validate(req.body, SPECS.attendance);
    if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);

    const gate = attendanceWriteGate(req, res, data.date);
    if (!gate) return;
    const { override, reason: overrideReason, reopened } = gate;

    const entries = Array.isArray(req.body.students) ? req.body.students : [];
    if (!entries.length) throw badRequest('No students were submitted.', { students: 'At least one student is required' });
    const invalid = entries.find((e) => !VALID_STATUS.includes(String(e.status || '').toLowerCase()));
    if (invalid) throw badRequest(`Every student must be marked one of: ${Object.values(STATUS_LABELS).join(', ')}.`, { students: 'Incomplete attendance' });

    const subjects = await dataService.subjects();
    const subject = subjects.find(
      (s) =>
        String(s.subjectCode).toUpperCase() === data.subjectCode &&
        Number(s.semester) === Number(data.semester) &&
        (req.user.role === 'admin'
          ? !req.body.departmentId || String(s.departmentId || '') === String(req.body.departmentId)
          : String(s.departmentId || '') === String(req.user.departmentId || ''))
    );
    if (!subject) throw forbidden('Subject not found in your department for the selected semester.');
    const departmentId = subject.departmentId;

    // A faculty member may only submit a register for a subject allocated to them,
    // and the row must be stamped with their Faculty id (not their login userId)
    // so it links to subject allocations and materials.
    let markingFaculty = null;
    if (req.user.role === 'faculty') {
      await assertCanWriteForSubject(req.user, data.subjectCode, data.semester, departmentId);
      markingFaculty = await resolveFacultyRow(req.user);
    }

    const students = (await dataService.students())
      .filter((s) => String(s.departmentId || '') === String(departmentId) && Number(s.semester) === Number(data.semester))
      .sort(byRegisterNumber);
    const known = new Set(students.map((s) => String(s.registerNumber).toUpperCase()));

    const unauthorized = entries.find((e) => !known.has(String(e.registerNumber || '').toUpperCase()));
    if (unauthorized) throw forbidden('One or more students do not belong to your department/semester.');

    const existing = await dataService.attendance();
    const duplicates = entries.filter((e) =>
      existing.some(
        (r) =>
          String(r.date) === data.date &&
          String(r.subjectCode).toUpperCase() === data.subjectCode &&
          String(r.registerNumber).toUpperCase() === String(e.registerNumber).toUpperCase() &&
          String(r.departmentId || '') === String(departmentId)
      )
    );
    // Rows that already exist are updated in place (never duplicated): inside
    // the edit window that is a normal faculty resubmit; past the deadline the
    // write gate above already forced the audited HOD/admin reopen path.

    const markedAt = new Date().toISOString();
    const records = entries
      .filter((e) => known.has(String(e.registerNumber || '').toUpperCase()))
      .sort((a, b) => byRegisterNumber({ registerNumber: a.registerNumber }, { registerNumber: b.registerNumber }))
      .map((e) => {
        const student = students.find((s) => String(s.registerNumber).toUpperCase() === String(e.registerNumber).toUpperCase());
        return {
          date: data.date,
          registerNumber: student.registerNumber,
          studentName: student.name,
          studentId: student.studentId || '',
          subjectCode: subject.subjectCode,
          subjectName: subject.subjectName,
          semester: Number(subject.semester),
          departmentId,
          departmentName: subject.departmentName || '',
          status: String(e.status).toLowerCase(),
          facultyId: markingFaculty ? markingFaculty.facultyId : '',
          facultyName: markingFaculty ? markingFaculty.name : req.user.name,
          // The time this register was marked, plus the optional class window
          // when the faculty member supplied one.
          markedAt,
          startTime: data.startTime || '',
          endTime: data.endTime || '',
          markedById: req.user.userId,
          updatedBy: req.user.userId,
          updatedByRole: req.user.role,
        };
      });

    const isUpdate = duplicates.length > 0;
    const result = await appsScript.post(
      'save_attendance',
      { records, override: override || isUpdate },
      actorOf(req)
    );
    await appsScript.post('audit_log', {
      record: {
        action: reopened ? 'reopen_update' : isUpdate ? 'update' : 'create',
        resource: 'Attendance',
        recordId: `${subject.subjectCode}-${data.date}-${departmentId}`,
        performedBy: req.user.userId,
        performedByName: req.user.name,
        performedByRole: req.user.role,
        departmentId,
        detail: reopened
          ? `Reopened attendance for ${subject.subjectCode} on ${data.date}. Reason: ${overrideReason}`
          : isUpdate
            ? `Updated attendance for ${subject.subjectCode} on ${data.date} within the one-day edit window (${records.length} students)`
            : `Submitted attendance for ${subject.subjectCode} on ${data.date} (${records.length} students)`,
      },
    });

    // Notify each affected student with their own result.
    const notifications = records.map((r) => ({
      userId: r.studentId || r.registerNumber,
      title: `Attendance marked - ${r.subjectCode}`,
      message: `Your attendance for ${r.subjectName} on ${r.date} was marked as ${statusLabelOf(r.status)}.`,
      type: r.status === 'present' ? 'success' : r.status === 'on_duty' ? 'info' : 'warning',
    }));
    if (notifications.length) await appsScript.post('create_notifications', { records: notifications });

    const statusCounts = records.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    const timeWindow = data.startTime ? ` (${data.startTime}${data.endTime ? ` - ${data.endTime}` : ''})` : '';
    await notifyManagers(
      departmentId,
      `Attendance saved - ${subject.subjectCode}`,
      `${subject.subjectName} on ${data.date}${timeWindow}: ${statusCounts.present || 0} present, ` +
        `${statusCounts.absent || 0} absent, ${statusCounts.on_duty || 0} on duty.`,
      `${subject.subjectCode}-${data.date}-${departmentId}`
    );

    return res.status(201).json({ success: true, message: `Attendance saved for ${records.length} student(s)`, data: result.data || records });
  })
);

// ---------------------------------------------------------------------- PUT (reopen / correct one record)
router.put(
  '/:id',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 3) throw badRequest('A reason is required when reopening attendance.', { reason: 'Enter a reason' });
    const status = String(req.body.status || '').toLowerCase();
    if (!VALID_STATUS.includes(status)) throw badRequest(`Status must be one of: ${Object.values(STATUS_LABELS).join(', ')}.`, { status: 'Invalid status' });

    const rows = await dataService.attendance();
    const row = rows.find((r) => String(r.attendanceId || '') === String(req.params.id));
    if (!row) throw notFound('Attendance record not found');
    if (req.user.role !== 'admin' && !isSameDepartment(req.user, row)) throw forbidden('You cannot modify attendance outside your department.');

    const result = await appsScript.post('update_attendance', {
      id: String(req.params.id),
      record: { status, updatedBy: req.user.userId, updatedByRole: req.user.role },
    }, actorOf(req));
    await appsScript.post('audit_log', {
      record: {
        action: 'reopen_update',
        resource: 'Attendance',
        recordId: String(row.attendanceId),
        performedBy: req.user.userId,
        performedByName: req.user.name,
        performedByRole: req.user.role,
        departmentId: row.departmentId,
        detail: `Status changed from ${row.status} to ${status}. Reason: ${reason}`,
      },
    });
    const students = await dataService.students();
    const student = students.find((s) => String(s.registerNumber).toUpperCase() === String(row.registerNumber).toUpperCase());
    if (student) {
      await appsScript.post('create_notifications', {
        records: [
          {
            userId: student.studentId || row.registerNumber,
            title: `Attendance updated - ${row.subjectCode}`,
            message: `Your attendance for ${row.subjectName} on ${row.date} was updated to ${status}. Reason: ${reason}`,
            type: 'info',
          },
        ],
      });
    }
    return res.json({ success: true, message: 'Attendance record updated', data: result.data });
  })
);

// ---------------------------------------------------------------------- DELETE (HOD / Admin only, audited)
router.delete(
  '/:id',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const reason = String(req.body && req.body.reason ? req.body.reason : '').trim();
    if (reason.length < 3) throw badRequest('A reason is required to remove an attendance record.', { reason: 'Enter a reason' });
    const rows = await dataService.attendance();
    const row = rows.find((r) => String(r.attendanceId || '') === String(req.params.id));
    if (!row) throw notFound('Attendance record not found');
    if (req.user.role !== 'admin' && !isSameDepartment(req.user, row)) throw forbidden('You cannot remove attendance outside your department.');

    const result = await appsScript.post('delete_attendance', { id: String(req.params.id) }, actorOf(req));
    await appsScript.post('audit_log', {
      record: {
        action: 'delete',
        resource: 'Attendance',
        recordId: String(row.attendanceId),
        performedBy: req.user.userId,
        performedByName: req.user.name,
        performedByRole: req.user.role,
        departmentId: row.departmentId,
        detail: `Removed attendance for ${row.registerNumber} (${row.subjectCode}, ${row.date}). Reason: ${reason}`,
      },
    });
    return res.json({ success: true, message: 'Attendance record removed', data: result.data });
  })
);

// ------------------------------------------------------- attendance sessions
/** Uniqueness key of a period session: dept + date + semester + section + subject + period. */
const sessionKey = (row) =>
  [
    String(row.departmentId || '').trim(),
    String(row.date || '').trim(),
    String(Number(row.semester) || ''),
    sectionOf(row.section),
    String(row.subjectCode || '').trim().toUpperCase(),
    String(Number(row.periodNumber) || ''),
  ].join('|');

const findSessionOr404 = async (req, id) => {
  const rows = await dataService.attendanceSessions();
  const session = rows.find((r) => String(r.sessionId || '') === String(id));
  if (!session) throw notFound('Attendance session not found');
  if (req.user.role !== 'admin' && !isSameDepartment(req.user, session)) {
    throw forbidden('You cannot access attendance outside your department.');
  }
  return session;
};

/** Faculty may only touch sessions they marked themselves or subjects allocated to them. */
const assertFacultySessionAccess = async (req, session) => {
  if (req.user.role !== 'faculty') return;
  const me = await resolveFacultyRow(req.user);
  if (me && session.facultyId && String(session.facultyId) === String(me.facultyId)) return;
  const mine = me ? await allocationsFor(me.facultyId) : [];
  const allocated = mine.some(
    (a) =>
      String(a.subjectCode || '').toUpperCase() === String(session.subjectCode || '').toUpperCase() &&
      Number(a.semester) === Number(session.semester)
  );
  if (!allocated) {
    throw forbidden('Only the faculty member who marked this attendance, or a faculty member allocated to this subject, can do that.');
  }
};

// Session list (filterable, PDF state joined) — used by the marking history,
// the HOD verification view and the PDF history page.
router.get(
  '/sessions',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const { date, startDate, endDate, semester, section, subjectCode, periodNumber, facultyId, verified, search } = req.query;
    let rows = await dataService.attendanceSessions();
    rows = rows.filter((r) => (req.user.role === 'admin' ? true : isSameDepartment(req.user, r)));
    if (req.query.departmentId) rows = rows.filter((r) => String(r.departmentId) === String(req.query.departmentId));
    if (date) rows = rows.filter((r) => String(r.date) === String(date));
    if (startDate) rows = rows.filter((r) => String(r.date) >= String(startDate));
    if (endDate) rows = rows.filter((r) => String(r.date) <= String(endDate));
    if (semester) rows = rows.filter((r) => Number(r.semester) === Number(semester));
    if (section) rows = rows.filter((r) => sectionOf(r.section) === sectionOf(section));
    if (subjectCode) rows = rows.filter((r) => String(r.subjectCode).toUpperCase() === String(subjectCode).toUpperCase());
    if (periodNumber) rows = rows.filter((r) => Number(r.periodNumber) === Number(periodNumber));
    if (facultyId) rows = rows.filter((r) => String(r.facultyId) === String(facultyId));
    if (verified === 'true') rows = rows.filter((r) => Boolean(r.verifiedAt));
    if (verified === 'false') rows = rows.filter((r) => !r.verifiedAt);
    if (search) rows = rows.filter((r) => dataService.matchesSearch(r, search, ['subjectCode', 'subjectName', 'facultyName', 'section']));

    const pdfs = await dataService.attendancePdfs();
    const enriched = rows
      .map((s) => {
        const pdf = pdfs.find((p) => String(p.attendanceSessionId) === String(s.sessionId));
        return {
          ...s,
          day: dayForDate(s.date),
          attendanceRecordId: String(s.sessionId || ''),
          periodLabel: s.periodNumber ? `Period ${Number(s.periodNumber)}` : '',
          submissionTime: String(s.updatedAt || s.createdAt || ''),
          hasPdf: Boolean(pdf),
          pdfFileName: pdf ? pdf.fileName : '',
          pdfVersion: pdf ? Number(pdf.version || 0) : 0,
          pdfGeneratedAt: pdf ? pdf.generatedAt : '',
        };
      })
      .sort((a, b) => {
        const cmp = String(b.date).localeCompare(String(a.date));
        if (cmp !== 0) return cmp;
        const p = Number(a.periodNumber || 0) - Number(b.periodNumber || 0);
        if (p !== 0) return p;
        return String(a.subjectCode).localeCompare(String(b.subjectCode));
      });
    const { rows: pageRows, pagination } = dataService.paginate(enriched, req.query.page, req.query.limit);
    return res.json({ success: true, message: 'Operation successful', data: pageRows, pagination });
  })
);

// One session with its per-student rows — the HOD verification / detail view.
router.get(
  '/sessions/:id',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const session = await findSessionOr404(req, req.params.id);
    const records = (await dataService.attendance())
      .filter((r) => String(r.attendanceSessionId || '') === String(session.sessionId))
      .sort(byRegisterNumber);
    const pdf = (await dataService.attendancePdfs()).find((p) => String(p.attendanceSessionId) === String(session.sessionId)) || null;
    return res.json({ success: true, message: 'Operation successful', data: { session, records, pdf } });
  })
);

// PDF history (department scoped through its session).
router.get(
  '/pdfs',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const { date, subjectCode, attendanceSessionId, semester, section, periodNumber, search } = req.query;
    let sessions = await dataService.attendanceSessions();
    sessions = sessions.filter((r) => (req.user.role === 'admin' ? true : isSameDepartment(req.user, r)));
    const byId = new Map(sessions.map((s) => [String(s.sessionId), s]));
    let pdfs = (await dataService.attendancePdfs()).filter((p) => byId.has(String(p.attendanceSessionId)));
    if (date) pdfs = pdfs.filter((p) => String(p.date) === String(date));
    if (subjectCode) pdfs = pdfs.filter((p) => String(p.subjectCode).toUpperCase() === String(subjectCode).toUpperCase());
    if (attendanceSessionId) pdfs = pdfs.filter((p) => String(p.attendanceSessionId) === String(attendanceSessionId));
    if (semester) pdfs = pdfs.filter((p) => Number(p.semester) === Number(semester));
    if (section) pdfs = pdfs.filter((p) => sectionOf(p.section) === sectionOf(section));
    if (periodNumber) pdfs = pdfs.filter((p) => Number(p.periodNumber) === Number(periodNumber));
    if (search) pdfs = pdfs.filter((p) => dataService.matchesSearch(p, search, ['fileName', 'subjectCode', 'generatedByName']));
    const sorted = pdfs
      .map((p) => ({ ...p, verifiedAt: (byId.get(String(p.attendanceSessionId)) || {}).verifiedAt || '' }))
      .sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')));
    const { rows: pageRows, pagination } = dataService.paginate(sorted, req.query.page, req.query.limit);
    return res.json({ success: true, message: 'Operation successful', data: pageRows, pagination });
  })
);

// Mark (or reopen, audited) the attendance of ONE period for one section.
router.post(
  '/sessions',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const { errors, data } = validate(req.body, SPECS.attendanceSession);
    if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);

    const gate = attendanceWriteGate(req, res, data.date);
    if (!gate) return;
    const { override, reason: overrideReason, reopened } = gate;

    const entries = Array.isArray(req.body.students) ? req.body.students : [];
    if (!entries.length) throw badRequest('No students were submitted.', { students: 'At least one student is required' });
    const invalid = entries.find((e) => !VALID_STATUS.includes(String(e.status || '').toLowerCase()));
    if (invalid) throw badRequest(`Every student must be marked one of: ${Object.values(STATUS_LABELS).join(', ')}.`, { students: 'Incomplete attendance' });

    if (data.startTime && data.endTime && !(timeToMinutes(data.endTime) > timeToMinutes(data.startTime))) {
      throw badRequest('The period end time must be later than its start time.', { endTime: 'Must be after the start time' });
    }
    const section = String(data.section || 'A').toUpperCase();

    const subjects = await dataService.subjects();
    const subject = subjects.find(
      (s) =>
        String(s.subjectCode).toUpperCase() === data.subjectCode &&
        Number(s.semester) === Number(data.semester) &&
        (req.user.role === 'admin'
          ? !req.body.departmentId || String(s.departmentId || '') === String(req.body.departmentId)
          : String(s.departmentId || '') === String(req.user.departmentId || ''))
    );
    if (!subject) throw forbidden('Subject not found in your department for the selected semester.');
    const departmentId = subject.departmentId;

    let markingFaculty = null;
    if (req.user.role === 'faculty') {
      await assertCanWriteForSubject(req.user, data.subjectCode, data.semester, departmentId);
      markingFaculty = await resolveFacultyRow(req.user);
    }

    const students = (await dataService.students())
      .filter((s) => String(s.departmentId || '') === String(departmentId) && Number(s.semester) === Number(data.semester))
      .filter((s) => sectionOf(s.section) === section)
      .sort(byRegisterNumber);
    const known = new Set(students.map((s) => String(s.registerNumber).toUpperCase()));
    const unauthorized = entries.find((e) => !known.has(String(e.registerNumber || '').toUpperCase()));
    if (unauthorized) throw forbidden('One or more students do not belong to your department, semester or section.');

    // A session may only exist once per department/date/semester/section/subject/period.
    const key = sessionKey({
      departmentId,
      date: data.date,
      semester: data.semester,
      section,
      subjectCode: data.subjectCode,
      periodNumber: data.periodNumber,
    });
    const sessions = await dataService.attendanceSessions();
    const existingSession = sessions.find((s) => sessionKey(s) === key);
    // An existing session is updated in place (never duplicated): a resubmit
    // inside the edit window is a normal faculty update, while past the
    // deadline the write gate above already forced the audited reopen path.

    // Rows marked without a period (legacy path) would duplicate this session's
    // students; inside the window they are adopted into the session on save.
    const entryRegs = new Set(entries.map((e) => String(e.registerNumber || '').toUpperCase()));
    const legacyRows = (await dataService.attendance()).filter(
      (r) =>
        String(r.date) === data.date &&
        String(r.subjectCode).toUpperCase() === data.subjectCode &&
        Number(r.semester) === Number(data.semester) &&
        String(r.departmentId || '') === String(departmentId) &&
        !String(r.attendanceSessionId || '').trim() &&
        entryRegs.has(String(r.registerNumber || '').toUpperCase())
    );

    const header = {
      date: data.date,
      semester: Number(data.semester),
      subjectCode: data.subjectCode,
      subjectName: subject.subjectName,
      section,
      periodNumber: Number(data.periodNumber),
      startTime: data.startTime || '',
      endTime: data.endTime || '',
      departmentId,
      departmentName: subject.departmentName || '',
      facultyId: markingFaculty ? markingFaculty.facultyId : '',
      facultyName: markingFaculty ? markingFaculty.name : req.user.name,
    };

    // Build a map from registerNumber -> student row so we can attach the
    // authoritative studentName + studentId to every entry going into Google
    // Sheets (the client only sends registerNumber + status).
    const studentByReg = new Map(
      students.map((s) => [String(s.registerNumber).toUpperCase(), s])
    );
    const sortedEntries = [...entries]
      .sort((a, b) =>
        byRegisterNumber({ registerNumber: a.registerNumber }, { registerNumber: b.registerNumber })
      )
      .map((e) => {
        const reg = String(e.registerNumber || '').toUpperCase();
        const stu = studentByReg.get(reg) || {};
        return {
          registerNumber: e.registerNumber,
          status: String(e.status || '').toLowerCase(),
          studentName: stu.name || e.studentName || '',
          studentId: stu.studentId || e.studentId || '',
        };
      });

    // The bridge only overwrites when override is set: pass it whenever rows
    // already exist so an in-window resubmit updates them in place too.
    const overwrite = override || Boolean(existingSession) || legacyRows.length > 0;
    const isUpdate = Boolean(existingSession) || legacyRows.length > 0;
    const result = await appsScript.post(
      'save_attendance_session',
      { record: header, records: sortedEntries, override: overwrite },
      actorOf(req)
    );

    const savedSession = (result.data && result.data.session) || {};
    await appsScript.post('audit_log', {
      record: {
        action: reopened ? 'reopen_update' : isUpdate ? 'update' : 'create',
        resource: 'AttendanceSessions',
        recordId:
          savedSession.sessionId ||
          `${departmentId}-${data.date}-${data.subjectCode}-P${data.periodNumber}-${section}`,
        performedBy: req.user.userId,
        performedByName: req.user.name,
        performedByRole: req.user.role,
        departmentId,
        detail: reopened
          ? `Reopened attendance session for ${data.subjectCode} section ${section} period ${data.periodNumber} on ${data.date}. Reason: ${overrideReason}`
          : isUpdate
            ? `Updated attendance session for ${data.subjectCode} section ${section} period ${data.periodNumber} on ${data.date} within the one-day edit window (${sortedEntries.length} students)`
            : `Submitted attendance session for ${data.subjectCode} section ${section} period ${data.periodNumber} on ${data.date} (${sortedEntries.length} students)`,
      },
    });

    // The saved register becomes a signed A4 PDF in Drive (Apps Script renders
    // and stores it) so the HOD can verify and download it from the portal.
    // Best effort: the attendance rows are already persisted without it.
    let pdf = null;
    if (savedSession.sessionId) {
      try {
        const pdfResult = await appsScript.post(
          'generate_attendance_pdf',
          {
            attendanceSessionId: savedSession.sessionId,
            generatedByName: req.user.name,
            meta: sessionPdfMeta(savedSession),
          },
          actorOf(req)
        );
        pdf = pdfResult.data || null;
        if (pdf && !pdf.reused) {
          await appsScript.post('audit_log', {
            record: {
              action: 'create',
              resource: 'AttendancePdfs',
              recordId: String(pdf.pdfId || ''),
              performedBy: req.user.userId,
              performedByName: req.user.name,
              performedByRole: req.user.role,
              departmentId,
              detail: `Auto-generated attendance PDF (version ${pdf.version || 1}) for ${data.subjectCode} section ${section} period ${data.periodNumber} on ${data.date}`,
            },
          });
        }
      } catch (error) {
        pdf = null;
      }
    }

    const timeWindow = data.startTime ? ` (${data.startTime}${data.endTime ? ` - ${data.endTime}` : ''})` : '';
    await notifyManagers(
      departmentId,
      `Attendance saved - ${data.subjectCode}`,
      `Section ${section}, period ${data.periodNumber}${timeWindow} on ${data.date}: ` +
        `${Number(savedSession.presentCount || 0)} present, ${Number(savedSession.absentCount || 0)} absent, ` +
        `${Number(savedSession.odCount || 0)} on duty` +
        (pdf ? `. PDF ${pdf.reused ? 'reused' : 'generated'}: ${pdf.fileName || 'attendance register'} (version ${pdf.version || 1}).` : '.'),
      savedSession.sessionId || ''
    );

    return res.status(201).json({
      success: true,
      message: `Attendance session saved for ${sortedEntries.length} student(s)`,
      data: { ...result.data, pdf },
    });
  })
);

// Generate (or reuse) the session's PDF in Google Drive.
router.post(
  '/sessions/:id/pdf',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const session = await findSessionOr404(req, req.params.id);
    await assertFacultySessionAccess(req, session);
    const result = await appsScript.post(
      'generate_attendance_pdf',
      {
        attendanceSessionId: session.sessionId,
        generatedByName: req.user.name,
        regenerate: true,
        meta: sessionPdfMeta(session),
      },
      actorOf(req)
    );
    const pdf = result.data || {};
    if (!pdf.reused) {
      await appsScript.post('audit_log', {
        record: {
          action: 'create',
          resource: 'AttendancePdfs',
          recordId: String(pdf.pdfId || ''),
          performedBy: req.user.userId,
          performedByName: req.user.name,
          performedByRole: req.user.role,
          departmentId: session.departmentId,
          detail: `Generated attendance PDF (version ${pdf.version || 1}) for ${session.subjectCode} section ${sectionOf(session.section)} period ${session.periodNumber} on ${session.date}`,
        },
      });
    }
    return res.json({
      success: true,
      message: pdf.reused
        ? `Existing PDF reused (version ${pdf.version}). Regenerate after attendance changes.`
        : `Attendance PDF generated (version ${pdf.version}).`,
      data: pdf,
    });
  })
);

// Stream the stored Drive file back as application/pdf.
router.get(
  '/sessions/:id/pdf',
  requireRole('faculty', 'hod', 'admin'),
  asyncHandler(async (req, res) => {
    const session = await findSessionOr404(req, req.params.id);
    await assertFacultySessionAccess(req, session);
    const pdf = (await dataService.attendancePdfs()).find((p) => String(p.attendanceSessionId) === String(session.sessionId));
    if (!pdf) throw notFound('No PDF has been generated for this session yet. Generate it first.');

    const result = await appsScript.post('download_attendance_pdf', { attendanceSessionId: session.sessionId }, actorOf(req));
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

// HOD verification of one session.
router.post(
  '/sessions/:id/verify',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const session = await findSessionOr404(req, req.params.id);
    const records = (await dataService.attendance()).filter((r) => String(r.attendanceSessionId || '') === String(session.sessionId));
    if (!records.length) throw badRequest('There is no attendance in this session to verify.');

    const result = await appsScript.post(
      'verify_attendance_session',
      { attendanceSessionId: session.sessionId, verifiedByName: req.user.name },
      actorOf(req)
    );
    await appsScript.post('audit_log', {
      record: {
        action: 'update',
        resource: 'AttendanceSessions',
        recordId: session.sessionId,
        performedBy: req.user.userId,
        performedByName: req.user.name,
        performedByRole: req.user.role,
        departmentId: session.departmentId,
        detail: `Verified attendance for ${session.subjectCode} section ${sectionOf(session.section)} period ${session.periodNumber} on ${session.date}`,
      },
    });
    return res.json({ success: true, message: 'Attendance session verified', data: result.data });
  })
);

module.exports = router;