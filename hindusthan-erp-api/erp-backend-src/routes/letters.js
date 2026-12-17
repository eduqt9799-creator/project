/**
 * Student letter requests.
 *
 * A student submits a Permission / Leave / On-Duty letter. It is first reviewed
 * by the faculty member allocated to their semester and then by the HOD. The
 * submitted letter text is frozen on the request row: resubmitting after a
 * rejection creates a brand new request that points back at the old one, so the
 * approval history is always an honest record of what was reviewed.
 *
 * All persistence goes through Apps Script. The composite bridge actions
 * (`submit_letter_request`, `submit_letter_decision`) write the request, its
 * history row and the notifications in one locked call.
 */
const express = require('express');
const appsScript = require('../services/appsScriptClient');
const dataService = require('../services/dataService');
const { requireRole, actorOf } = require('../middleware/auth');
const { asyncHandler, badRequest, forbidden, notFound, ApiError } = require('../middleware/error');
const { isDate } = require('../utils/validate');
const { loadStudentProfile } = require('../utils/studentScope');
const { resolveFacultyRow } = require('../utils/facultyScope');
const { SINGLE_DEPARTMENT, isSingleDepartment } = require('../config/department');
const { buildLetter, normaliseType, letterTypeLabel, formatDate } = require('../services/letterTemplate');
const { letterDocx, letterPdf, reportDocx, reportPdf, reportXlsx } = require('../services/letterDocuments');

const router = express.Router();

const STATUS = {
  PENDING_FACULTY: 'PENDING_FACULTY',
  FACULTY_APPROVED_PENDING_HOD: 'FACULTY_APPROVED_PENDING_HOD',
  REJECTED_BY_FACULTY: 'REJECTED_BY_FACULTY',
  APPROVED: 'APPROVED',
  REJECTED_BY_HOD: 'REJECTED_BY_HOD',
};

const STATUS_LABEL = {
  PENDING_FACULTY: 'Pending faculty approval',
  FACULTY_APPROVED_PENDING_HOD: 'Pending HOD approval',
  REJECTED_BY_FACULTY: 'Rejected by faculty',
  APPROVED: 'Approved',
  REJECTED_BY_HOD: 'Rejected by HOD',
};

const OPEN_STATUSES = new Set([STATUS.PENDING_FACULTY, STATUS.FACULTY_APPROVED_PENDING_HOD]);

const nowIso = () => new Date().toISOString();
const todayIso = () => nowIso().slice(0, 10);

const text = (value) => String(value === undefined || value === null ? '' : value).trim();
const same = (a, b) => String(a || '').trim() === String(b || '').trim();
const sameText = (a, b) => text(a).toLowerCase() === text(b).toLowerCase();

const isActive = (row) => String((row && row.status) || 'active').toLowerCase() === 'active';
const departmentOf = (row) => text(row && (row.departmentId || row.departmentCode));
const inDepartment = (row, departmentId) => {
  const wanted = text(departmentId);
  if (!wanted) return true;
  const value = departmentOf(row);
  return !value || isSingleDepartment(value) || sameText(value, wanted);
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const URL_RE = /^https?:\/\/\S+$/i;

const longText = (errors, field, value, label, { required = false, max = 1000 } = {}) => {
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (!text) {
    if (required) errors[field] = `Enter the ${label}.`;
    return '';
  }
  if (text.length > max) {
    errors[field] = `Keep the ${label} under ${max} characters.`;
    return '';
  }
  return text;
};

// --------------------------------------------------------------- validation

const validateDetails = (body) => {
  const errors = {};
  const data = {};

  const type = normaliseType(body.letterType);
  if (!type) errors.letterType = 'Choose Permission, Leave or On Duty (OD).';
  else data.letterType = type;

  const fromDate = text(body.requestedFromDate);
  if (!fromDate) errors.requestedFromDate = 'Select the start date.';
  else if (!isDate(fromDate)) errors.requestedFromDate = 'Use a valid date (YYYY-MM-DD).';
  else data.requestedFromDate = fromDate;

  const support = text(body.supportingDocumentUrl);
  if (support) {
    if (!URL_RE.test(support)) errors.supportingDocumentUrl = 'Enter a valid URL starting with http:// or https://.';
    else data.supportingDocumentUrl = support;
  }

  if (type === 'permission') {
    const fromTime = text(body.requestedFromTime);
    const toTime = text(body.requestedToTime);
    if (!fromTime) errors.requestedFromTime = 'Select the permission start time.';
    else if (!TIME_RE.test(fromTime)) errors.requestedFromTime = 'Use 24-hour HH:MM.';
    else data.requestedFromTime = fromTime;

    if (!toTime) errors.requestedToTime = 'Select the permission end time.';
    else if (!TIME_RE.test(toTime)) errors.requestedToTime = 'Use 24-hour HH:MM.';
    else data.requestedToTime = toTime;

    if (data.requestedFromTime && data.requestedToTime && data.requestedToTime <= data.requestedFromTime) {
      errors.requestedToTime = 'The end time must be after the start time.';
    }

    data.requestedToDate = '';
    data.reason = longText(errors, 'reason', body.reason, 'reason for permission', { required: true });
    data.purpose = longText(errors, 'purpose', body.purpose, 'purpose of permission', { required: true });
    data.additionalInfo = longText(errors, 'additionalInfo', body.additionalInfo, 'additional remarks');
    return { errors, data };
  }

  const toDate = text(body.requestedToDate);
  if (!toDate) errors.requestedToDate = 'Select the end date.';
  else if (!isDate(toDate)) errors.requestedToDate = 'Use a valid date (YYYY-MM-DD).';
  else if (fromDate && isDate(fromDate) && toDate < fromDate) errors.requestedToDate = 'The end date cannot be before the start date.';
  else data.requestedToDate = toDate;

  if (data.requestedFromDate && data.requestedToDate) {
    const days = Math.round((new Date(`${data.requestedToDate}T00:00:00Z`) - new Date(`${data.requestedFromDate}T00:00:00Z`)) / 86400000) + 1;
    if (days > 90) errors.requestedToDate = 'A single request cannot span more than 90 days.';
  }

  if (type === 'od') {
    data.eventName = longText(errors, 'eventName', body.eventName, 'event or activity name', { required: true, max: 200 });
    data.eventOrganizer = longText(errors, 'eventOrganizer', body.eventOrganizer, 'event organizer', { required: true, max: 200 });
    data.eventLocation = longText(errors, 'eventLocation', body.eventLocation, 'event location', { required: true, max: 200 });
    data.purpose = longText(errors, 'purpose', body.purpose, 'purpose of participation', { required: true });
    data.participationDetails = longText(errors, 'participationDetails', body.participationDetails, 'participation details', { required: true, max: 2000 });
    data.reason = data.purpose;
    return { errors, data };
  }

  data.reason = longText(errors, 'reason', body.reason, 'reason for leave', { required: true });
  data.additionalInfo = longText(errors, 'additionalInfo', body.additionalInfo, 'additional information');
  return { errors, data };
};

const ensureValid = (errors) => {
  if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);
};

// -------------------------------------------------------------- resolution

/** The signed-in student's own profile row. */
const requireStudentProfile = async (req) => {
  const profile = await loadStudentProfile(req, dataService);
  if (!profile) {
    throw forbidden('No student record is linked to your account. Please contact the department office.');
  }
  return profile;
};

const facultyRowsFor = (faculty, departmentId) =>
  faculty.filter((f) => isActive(f) && inDepartment(f, departmentId));

const facultyUserIdFor = (users, facultyRow) => {
  const id = text(facultyRow.facultyId || facultyRow.id);
  const employeeId = text(facultyRow.employeeId);
  const email = text(facultyRow.email).toLowerCase();
  const user = users.find(
    (u) =>
      String(u.role || '').toLowerCase() === 'faculty' &&
      (same(u.facultyId, id) || (employeeId && same(u.employeeId, employeeId)) || (email && sameText(u.email, email)))
  );
  return text(user && user.userId);
};

/**
 * The faculty member responsible for the student's semester.
 *
 * Preference order: an active allocation for the student's semester (and
 * section, when the allocation records one), then any active faculty in the
 * department. The list is sorted by name so the same student always resolves to
 * the same reviewer instead of whichever row Google Sheets returned first.
 */
const resolveConcernedFaculty = async (student, departmentId) => {
  const [faculty, allocations, users] = await Promise.all([
    dataService.faculty(),
    dataService.subjectAllocations(),
    dataService.users(),
  ]);
  const semester = Number(student.semester);
  const section = text(student.section).toUpperCase();

  const activeAllocations = allocations.filter((a) => {
    if (String(a.status || 'active').toLowerCase() !== 'active') return false;
    if (!inDepartment(a, departmentId)) return false;
    if (Number.isFinite(semester) && semester > 0 && Number(a.semester) !== semester) return false;
    if (section && a.section && text(a.section).toUpperCase() !== section) return false;
    return true;
  });

  const allocatedIds = new Set(activeAllocations.map((a) => text(a.facultyId)).filter(Boolean));
  const active = facultyRowsFor(faculty, departmentId);
  const withAllocation = active.filter((f) => allocatedIds.has(text(f.facultyId)) || allocatedIds.has(text(f.employeeId)));
  const pool = (withAllocation.length ? withAllocation : active).slice().sort((a, b) => text(a.name).localeCompare(text(b.name)));
  const chosen = pool[0] || null;

  return {
    facultyId: chosen ? text(chosen.facultyId || chosen.employeeId) : '',
    facultyName: chosen ? text(chosen.name) : '',
    facultyUserId: chosen ? facultyUserIdFor(users, chosen) : '',
  };
};

const resolveHodRecipients = async (departmentId) => {
  const users = await dataService.users();
  return users
    .filter((u) => isActive(u) && String(u.role || '').toLowerCase() === 'hod' && inDepartment(u, departmentId))
    .map((u) => ({
      userId: text(u.userId),
      hodId: text(u.hodId) || text(u.userId),
      name: text(u.name),
      email: text(u.email),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * Older requests were saved before the HOD recipient was copied onto the row.
 * Fill the name from the current department HOD so the faculty portal always
 * shows who the request is routed to.
 */
const attachHodDetails = async (rows) => {
  const list = Array.isArray(rows) ? rows : [rows];
  const missing = list.filter((row) => row && !text(row.hodName));
  if (!missing.length) return rows;
  const departmentId = text(missing[0].departmentId);
  const hods = await resolveHodRecipients(departmentId);
  const primary = hods[0] || {};
  if (!primary.name) return rows;
  const patch = (row) => {
    if (!row || text(row.hodName)) return row;
    return {
      ...row,
      hodId: text(row.hodId) || text(primary.hodId),
      hodName: text(primary.name),
      hodUserId: text(row.hodUserId) || text(primary.userId),
    };
  };
  return Array.isArray(rows) ? rows.map(patch) : patch(rows);
};

const isOwnRequest = (row, req, student) =>
  same(row.studentUserId, req.user.userId) ||
  (student && same(row.studentId, student.studentId)) ||
  (student && sameText(row.registerNumber, student.registerNumber));

// ------------------------------------------------------------ notifications

const notificationRows = ({ userId, role, title, message, link, departmentId, letterRequestId, letterNotificationId }) => {
  const createdAt = nowIso();
  return {
    global: {
      userId,
      title,
      message,
      type: 'letter',
      isRead: 'FALSE',
      readAt: '',
      createdAt,
      link,
      entityType: 'letter_request',
      entityId: letterRequestId || '',
      recipientRole: role,
      eventType: 'letter',
      relatedRecordId: letterRequestId || '',
      readStatus: 'unread',
    },
    letter: {
      letterNotificationId: letterNotificationId || '',
      letterRequestId: letterRequestId || '',
      userId,
      recipientRole: role,
      title,
      message,
      type: 'letter',
      departmentId,
      isRead: 'FALSE',
      createdAt,
    },
  };
};

const collect = (items) => ({
  notifications: items.map((i) => i.global),
  letterNotifications: items.map((i) => i.letter),
});

// ------------------------------------------------------------------ scoping

/**
 * The requests a caller may see.
 *
 * student -> only their own
 * faculty -> only requests assigned to them in the department
 * hod     -> every request in the department
 * admin   -> every request
 */
const visibleRequests = async (req) => {
  const rows = await dataService.studentLetterRequests();
  if (req.user.role === 'admin') return rows;

  if (req.user.role === 'student') {
    const profile = await loadStudentProfile(req, dataService);
    return rows.filter((row) => isOwnRequest(row, req, profile));
  }

  return rows.filter((row) => {
    if (!inDepartment(row, req.user.departmentId)) return false;
    if (req.user.role === 'hod') return true;
    if (same(row.facultyUserId, req.user.userId)) return true;
    return Boolean(text(req.user.facultyId)) && same(row.facultyId, req.user.facultyId);
  });
};

const requireVisible = async (req, id) => {
  const rows = await dataService.studentLetterRequests();
  const row = rows.find((r) => same(r.letterRequestId, id));
  if (!row) throw notFound('Letter request not found');
  if (req.user.role === 'admin') return row;
  if (req.user.role === 'student') {
    const profile = await loadStudentProfile(req, dataService);
    if (!isOwnRequest(row, req, profile)) throw forbidden('This letter request belongs to another student.');
    return row;
  }
  if (!inDepartment(row, req.user.departmentId)) throw forbidden('This letter request is outside your department.');
  if (req.user.role === 'hod') return row;
  const assignedToMe =
    same(row.facultyUserId, req.user.userId) ||
    (Boolean(text(req.user.facultyId)) && same(row.facultyId, req.user.facultyId));
  if (!assignedToMe) {
    throw forbidden('This letter request is not assigned to you.');
  }
  return row;
};

// ------------------------------------------------------------------- routes

router.get(
  '/meta',
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const profile = await requireStudentProfile(req);
    const departmentId = text(profile.departmentId) || SINGLE_DEPARTMENT.departmentId;
    const [faculty, hods] = await Promise.all([resolveConcernedFaculty(profile, departmentId), resolveHodRecipients(departmentId)]);
    return res.json({
      success: true,
      message: 'Operation successful',
      data: {
        student: {
          studentId: text(profile.studentId),
          name: text(profile.name),
          registerNumber: text(profile.registerNumber),
          semester: Number(profile.semester) || '',
          section: text(profile.section),
          departmentId,
          departmentName: text(profile.departmentName) || SINGLE_DEPARTMENT.departmentName,
        },
        concernedFaculty: faculty,
        hods,
        letterTypes: [
          { value: 'permission', label: 'Permission Letter' },
          { value: 'leave', label: 'Leave Letter' },
          { value: 'od', label: 'On-Duty (OD) Letter' },
        ],
      },
    });
  })
);

/** Render the letter text for the live preview, without saving it. */
router.post(
  '/preview',
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const profile = await requireStudentProfile(req);
    const { errors, data } = validateDetails(req.body || {});
    ensureValid(errors);
    const details = {
      ...data,
      studentName: text(profile.name),
      registerNumber: text(profile.registerNumber),
      semester: Number(profile.semester) || '',
      section: text(profile.section),
      departmentName: text(profile.departmentName) || SINGLE_DEPARTMENT.departmentName,
      department: text(profile.departmentName) || SINGLE_DEPARTMENT.departmentName,
    };
    const letter = buildLetter(details);
    const faculty = await resolveConcernedFaculty(profile, text(profile.departmentId) || SINGLE_DEPARTMENT.departmentId);
    return res.json({
      success: true,
      message: 'Preview generated',
      data: {
        ...letter,
        subject: letter.subject,
        content: letter.content,
        containedFaculty: faculty,
        details,
      },
    });
  })
);

/** Download a previewed/reviewed letter as PDF or Word. */
router.post(
  '/render-document',
  asyncHandler(async (req, res) => {
    const format = text(req.body && req.body.format).toLowerCase() || 'pdf';
    const content = req.body && req.body.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw badRequest('Nothing to render.', { content: 'Letter content is required' });
    }
    if (content.length > 200000) throw badRequest('The letter content is too large to render.');
    if (!['pdf', 'docx'].includes(format)) throw badRequest('Choose PDF or Word format.');

    const base = `letter-${todayIso()}`;
    if (format === 'docx') {
      const buffer = letterDocx(content);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.docx"`);
      return res.send(buffer);
    }
    const buffer = letterPdf(content);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.pdf"`);
    return res.send(buffer);
  })
);

/** The list filters, shared by the list endpoint and the CSV export. */
const filterRequests = (rows, query = {}) => {
  let out = rows;
  if (query.status) {
    const wanted = text(query.status).toUpperCase();
    out = out.filter((row) => String(row.requestStatus || '').toUpperCase() === wanted);
  }
  if (query.letterType) {
    const wanted = normaliseType(query.letterType);
    if (wanted) out = out.filter((row) => normaliseType(row.letterType) === wanted);
  }
  if (query.semester) out = out.filter((row) => Number(row.semester) === Number(query.semester));
  if (query.section) out = out.filter((row) => sameText(row.section, query.section));
  if (query.from) out = out.filter((row) => String(row.requestedFromDate || '') >= String(query.from));
  if (query.to) out = out.filter((row) => String(row.requestedToDate || row.requestedFromDate || '') <= String(query.to));
  if (query.facultyId) out = out.filter((row) => same(row.facultyId, query.facultyId));
  if (query.search) {
    out = out.filter((row) =>
      dataService.matchesSearch(row, query.search, ['letterRequestId', 'studentName', 'registerNumber', 'letterSubject', 'reason', 'facultyName', 'hodName'])
    );
  }
  return out;
};

const summarise = (rows) => ({
  pendingFaculty: rows.filter((r) => r.requestStatus === STATUS.PENDING_FACULTY).length,
  pendingHod: rows.filter((r) => r.requestStatus === STATUS.FACULTY_APPROVED_PENDING_HOD).length,
  approved: rows.filter((r) => r.requestStatus === STATUS.APPROVED).length,
  rejected: rows.filter((r) => r.requestStatus === STATUS.REJECTED_BY_FACULTY || r.requestStatus === STATUS.REJECTED_BY_HOD).length,
});

/** Export for monitoring. Supports pdf/docx/csv. Defined before `/:id`. */
router.get(
  ['/export', '/export.csv'],
  requireRole('admin', 'hod'),
  asyncHandler(async (req, res) => {
    const rows = await attachHodDetails(filterRequests(await visibleRequests(req), req.query));
    const columns = [
      'letterRequestId', 'studentName', 'registerNumber', 'semester', 'section',
      'letterType', 'requestStatus', 'facultyName', 'facultyDecision',
      'hodName', 'hodDecision', 'requestedFromDate', 'requestedToDate',
      'submittedAt', 'finalDecisionAt', 'resubmissionOf',
    ];
    const sorted = rows.slice().sort((a, b) => String(b.submittedAt || b.createdAt || '').localeCompare(String(a.submittedAt || a.createdAt || '')));
    const format = String(req.query.format || (req.path.endsWith('.csv') ? 'csv' : 'csv')).toLowerCase();
    if (!['csv', 'pdf', 'docx', 'xlsx'].includes(format)) throw badRequest('Unsupported format. Use pdf, xlsx, docx, or csv.');

    const filters = {
      status: req.query.status || '',
      letterType: req.query.letterType || '',
      semester: req.query.semester || '',
      section: req.query.section || '',
      from: req.query.from || '',
      to: req.query.to || '',
      search: req.query.search || '',
    };

    if (format === 'pdf' || format === 'docx' || format === 'xlsx') {
      const title = 'Student Leave / Permission / OD Letters Report';
      const buffer = format === 'pdf'
        ? reportPdf({ title, columns, rows: sorted, filters })
        : format === 'xlsx'
          ? reportXlsx({ title, columns, rows: sorted, filters })
          : reportDocx({ title, columns, rows: sorted, filters });
      const type = format === 'pdf' ? 'application/pdf' : format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Disposition', `attachment; filename="student-letter-requests.${format}"`);
      return res.send(buffer);
    }

    const escape = (value) => {
      let cell = value === null || value === undefined ? '' : String(value);
      if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
      return /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
    };
    const header = ['letter_request_id', 'student_name', 'register_number', 'semester', 'section', 'letter_type', 'status', 'faculty_name', 'faculty_decision', 'hod_name', 'hod_decision', 'from_date', 'to_date', 'submitted_at', 'final_decision_at', 'resubmission_of'];
    const lines = [header.join(',')];
    sorted.forEach((row) => lines.push(columns.map((col) => escape(row[col])).join(',')));
    const csv = `\uFEFF${lines.join('\r\n')}\r\n`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="student-letter-requests.csv"');
    return res.send(csv);
  })
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const all = await visibleRequests(req);
    const rows = await attachHodDetails(filterRequests(all, req.query)
      .slice()
      .sort((a, b) => String(b.submittedAt || b.createdAt || '').localeCompare(String(a.submittedAt || a.createdAt || ''))));

    return res.json({
      success: true,
      message: 'Operation successful',
      data: rows,
      count: rows.length,
      summary: summarise(all),
    });
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await attachHodDetails(await requireVisible(req, req.params.id));
    const history = (await dataService.letterApprovalHistory())
      .filter((h) => same(h.letterRequestId, row.letterRequestId))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return res.json({
      success: true,
      message: 'Operation successful',
      data: {
        ...row,
        statusLabel: STATUS_LABEL[row.requestStatus] || row.requestStatus,
        letterTypeLabel: letterTypeLabel(row.letterType),
        history,
      },
    });
  })
);

const persistRequest = async (req, record, historyEntry, notificationItems) => {
  const { notifications, letterNotifications } = collect(notificationItems);
  const result = await appsScript.post(
    'submit_letter_request',
    { record, history: [historyEntry], notifications, letterNotifications },
    actorOf(req)
  );
  return result.data;
};

router.post(
  '/',
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const profile = await requireStudentProfile(req);
    const { errors, data } = validateDetails(req.body || {});
    ensureValid(errors);

    const departmentId = text(profile.departmentId) || SINGLE_DEPARTMENT.departmentId;
    const departmentName = text(profile.departmentName) || SINGLE_DEPARTMENT.departmentName;
    const details = {
      ...data,
      studentName: text(profile.name),
      registerNumber: text(profile.registerNumber),
      semester: Number(profile.semester) || '',
      section: text(profile.section),
      departmentName,
      department: departmentName,
    };
    const letter = buildLetter(details);
    const faculty = await resolveConcernedFaculty(profile, departmentId);
    if (!faculty.facultyId) {
      throw badRequest('No faculty member is available to review letters right now. Please contact the department office.');
    }
    const hods = await resolveHodRecipients(departmentId);
    const primaryHod = hods[0] || {};

    const timestamp = nowIso();
    const record = {
      studentId: text(profile.studentId),
      studentUserId: text(req.user.userId),
      registerNumber: text(profile.registerNumber),
      studentName: text(profile.name),
      departmentId,
      departmentCode: SINGLE_DEPARTMENT.departmentCode,
      departmentName,
      semester: Number(profile.semester) || '',
      section: text(profile.section),
      letterType: letter.letterType,
      letterSubject: letter.subject,
      letterContent: letter.content,
      detailsJson: JSON.stringify(details),
      requestDate: todayIso(),
      requestedFromDate: data.requestedFromDate,
      requestedToDate: data.requestedToDate || '',
      requestedFromTime: data.requestedFromTime || '',
      requestedToTime: data.requestedToTime || '',
      reason: data.reason,
      supportingDocumentUrl: data.supportingDocumentUrl || '',
      facultyId: faculty.facultyId,
      facultyName: faculty.facultyName,
      facultyUserId: faculty.facultyUserId,
      facultyDecision: '',
      facultyRemarks: '',
      facultyReviewedAt: '',
      hodId: text(primaryHod.hodId),
      hodName: text(primaryHod.name),
      hodUserId: text(primaryHod.userId),
      hodDecision: '',
      hodRemarks: '',
      hodReviewedAt: '',
      requestStatus: STATUS.PENDING_FACULTY,
      finalDecisionAt: '',
      resubmissionOf: '',
      submittedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const range = formatDate(data.requestedFromDate);
    const message = `${record.studentName} (${record.registerNumber || 'student'}) submitted a ${letter.label}${range ? ` for ${range}` : ''}.`;

    const notificationItems = [];
    if (faculty.facultyUserId) {
      notificationItems.push(
        notificationRows({
          userId: faculty.facultyUserId,
          role: 'faculty',
          title: `New ${letter.label}`,
          message,
          link: '/faculty/letter-approvals',
          departmentId,
        })
      );
    }

    const historyEntry = {
      action: 'SUBMITTED',
      previousStatus: '',
      newStatus: STATUS.PENDING_FACULTY,
      actorId: text(req.user.userId),
      actorName: text(req.user.name),
      actorRole: 'student',
      remarks: '',
      departmentId,
      createdAt: timestamp,
    };

    const saved = await persistRequest(req, record, historyEntry, notificationItems);
    return res.status(201).json({
      success: true,
      message: 'Letter request submitted for faculty approval.',
      data: saved,
    });
  })
);

router.post(
  '/:id/resubmit',
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const previous = await requireVisible(req, req.params.id);
    if (![STATUS.REJECTED_BY_FACULTY, STATUS.REJECTED_BY_HOD].includes(previous.requestStatus)) {
      throw new ApiError(409, 'Only a rejected letter request can be resubmitted.');
    }
    const profile = await requireStudentProfile(req);

    const previousDetails = (() => {
      try {
        return JSON.parse(previous.detailsJson || '{}');
      } catch (error) {
        return {};
      }
    })();
    const supplied = req.body && req.body.details ? req.body.details : {};
    const pick = (key, fallback) => (supplied[key] !== undefined ? supplied[key] : previousDetails[key] !== undefined ? previousDetails[key] : fallback);
    const merged = {
      letterType: pick('letterType', previous.letterType),
      requestedFromDate: pick('requestedFromDate', previous.requestedFromDate),
      requestedToDate: pick('requestedToDate', previous.requestedToDate),
      requestedFromTime: pick('requestedFromTime', previous.requestedFromTime),
      requestedToTime: pick('requestedToTime', previous.requestedToTime),
      reason: pick('reason', previous.reason),
      purpose: pick('purpose', ''),
      additionalInfo: pick('additionalInfo', ''),
      eventName: pick('eventName', ''),
      eventOrganizer: pick('eventOrganizer', ''),
      eventLocation: pick('eventLocation', ''),
      participationDetails: pick('participationDetails', ''),
      supportingDocumentUrl: pick('supportingDocumentUrl', previous.supportingDocumentUrl),
    };
    const { errors, data } = validateDetails(merged);
    ensureValid(errors);

    const departmentId = text(profile.departmentId) || SINGLE_DEPARTMENT.departmentId;
    const departmentName = text(profile.departmentName) || SINGLE_DEPARTMENT.departmentName;
    const details = {
      ...data,
      studentName: text(profile.name),
      registerNumber: text(profile.registerNumber),
      semester: Number(profile.semester) || '',
      section: text(profile.section),
      departmentName,
      department: departmentName,
    };
    const letter = buildLetter(details);
    const faculty = await resolveConcernedFaculty(profile, departmentId);
    if (!faculty.facultyId) {
      throw badRequest('No faculty member is available to review letters right now. Please contact the department office.');
    }
    const hods = await resolveHodRecipients(departmentId);
    const primaryHod = hods[0] || {};

    const timestamp = nowIso();
    const record = {
      studentId: text(profile.studentId),
      studentUserId: text(req.user.userId),
      registerNumber: text(profile.registerNumber),
      studentName: text(profile.name),
      departmentId,
      departmentCode: SINGLE_DEPARTMENT.departmentCode,
      departmentName,
      semester: Number(profile.semester) || '',
      section: text(profile.section),
      letterType: letter.letterType,
      letterSubject: letter.subject,
      letterContent: letter.content,
      detailsJson: JSON.stringify(details),
      requestDate: todayIso(),
      requestedFromDate: data.requestedFromDate,
      requestedToDate: data.requestedToDate || '',
      requestedFromTime: data.requestedFromTime || '',
      requestedToTime: data.requestedToTime || '',
      reason: data.reason,
      supportingDocumentUrl: data.supportingDocumentUrl || '',
      facultyId: faculty.facultyId,
      facultyName: faculty.facultyName,
      facultyUserId: faculty.facultyUserId,
      facultyDecision: '',
      facultyRemarks: '',
      facultyReviewedAt: '',
      hodId: text(primaryHod.hodId),
      hodName: text(primaryHod.name),
      hodUserId: text(primaryHod.userId),
      hodDecision: '',
      hodRemarks: '',
      hodReviewedAt: '',
      requestStatus: STATUS.PENDING_FACULTY,
      resubmissionOf: previous.letterRequestId,
      submittedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const notificationItems = [];
    const message = `${record.studentName} (${record.registerNumber || 'student'}) resubmitted a ${letter.label}.`;
    if (faculty.facultyUserId) {
      notificationItems.push(
        notificationRows({
          userId: faculty.facultyUserId,
          role: 'faculty',
          title: `Resubmitted ${letter.label}`,
          message,
          link: '/faculty/letter-approvals',
          departmentId,
        })
      );
    }

    const historyEntry = {
      action: 'RESUBMITTED',
      previousStatus: previous.requestStatus,
      newStatus: STATUS.PENDING_FACULTY,
      actorId: text(req.user.userId),
      actorName: text(req.user.name),
      actorRole: 'student',
      remarks: '',
      departmentId,
      createdAt: timestamp,
    };

    const saved = await persistRequest(req, record, historyEntry, notificationItems);
    return res.status(201).json({
      success: true,
      message: 'Letter request resubmitted for faculty approval.',
      data: saved,
    });
  })
);

const decisionError = (status) => {
  if (status === STATUS.PENDING_FACULTY) return 'This request is still waiting for faculty approval.';
  if (status === STATUS.FACULTY_APPROVED_PENDING_HOD) return 'This request is already with the HOD.';
  return 'This letter request has already been processed.';
};

const canFacultyAct = async (req, row) => {
  if (req.user.role !== 'faculty') return false;
  if (same(row.facultyUserId, req.user.userId)) return true;
  const me = await resolveFacultyRow(req.user);
  if (!me) return false;
  return same(row.facultyId, me.facultyId) || same(row.facultyId, me.employeeId);
};

router.post(
  '/:id/faculty-decision',
  requireRole('faculty'),
  asyncHandler(async (req, res) => {
    const row = await requireVisible(req, req.params.id);
    if (!(await canFacultyAct(req, row))) throw forbidden('This letter request is not assigned to you.');
    if (row.requestStatus !== STATUS.PENDING_FACULTY) throw new ApiError(409, decisionError(row.requestStatus));

    const decision = text(req.body && req.body.decision).toLowerCase();
    if (!['approve', 'reject'].includes(decision)) {
      throw badRequest('Choose approve or reject.', { decision: 'Decision is required' });
    }
    const remarks = text(req.body && req.body.remarks);
    if (decision === 'reject' && !remarks) {
      throw badRequest('Add a remark explaining the rejection.', { remarks: 'Remarks are required when rejecting' });
    }

    const timestamp = nowIso();
    const approved = decision === 'approve';
    const newStatus = approved ? STATUS.FACULTY_APPROVED_PENDING_HOD : STATUS.REJECTED_BY_FACULTY;
    const patch = {
      facultyDecision: approved ? 'approved' : 'rejected',
      facultyRemarks: remarks,
      facultyReviewedAt: timestamp,
      requestStatus: newStatus,
      updatedAt: timestamp,
      ...(approved ? {} : { finalDecisionAt: timestamp }),
    };

    const notificationItems = [];
    const title = approved ? 'Letter approved by faculty' : 'Letter rejected by faculty';
    const message = approved
      ? `Your ${letterTypeLabel(row.letterType)} was approved by ${req.user.name} and forwarded to the HOD.`
      : `Your ${letterTypeLabel(row.letterType)} was rejected by ${req.user.name}${remarks ? `: ${remarks}` : '.'}`;
    const link = approved ? '/student/letter-history' : '/student/letter-history';
    if (row.studentUserId) {
      notificationItems.push(
        notificationRows({
          userId: row.studentUserId,
          role: 'student',
          title,
          message,
          link,
          departmentId: row.departmentId,
        })
      );
    }
    if (approved) {
      const hods = await resolveHodRecipients(row.departmentId);
      hods.forEach((hod) => {
        notificationItems.push(
          notificationRows({
            userId: hod.userId,
            role: 'hod',
            title: `Pending HOD approval: ${letterTypeLabel(row.letterType)}`,
            message: `${row.studentName} (${row.registerNumber}) has a ${letterTypeLabel(row.letterType)} approved by ${req.user.name} awaiting your approval.`,
            link: '/hod/letter-approvals',
            departmentId: row.departmentId,
          })
        );
      });
    }

    const historyEntry = {
      action: approved ? 'FACULTY_APPROVED' : 'FACULTY_REJECTED',
      previousStatus: row.requestStatus,
      newStatus,
      actorId: text(req.user.userId),
      actorName: text(req.user.name),
      actorRole: 'faculty',
      remarks,
      departmentId: row.departmentId,
      createdAt: timestamp,
    };

    const { notifications, letterNotifications } = collect(notificationItems);
    const result = await appsScript.post(
      'submit_letter_decision',
      {
        id: row.letterRequestId,
        expectedStatus: STATUS.PENDING_FACULTY,
        patch,
        history: [historyEntry],
        notifications,
        letterNotifications,
      },
      actorOf(req)
    );
    return res.json({
      success: true,
      message: approved ? 'Letter approved and forwarded to the HOD.' : 'Letter rejected.',
      data: result.data,
    });
  })
);

router.post(
  '/:id/hod-decision',
  requireRole('hod', 'admin'),
  asyncHandler(async (req, res) => {
    const row = await requireVisible(req, req.params.id);
    if (row.requestStatus !== STATUS.FACULTY_APPROVED_PENDING_HOD) throw new ApiError(409, decisionError(row.requestStatus));

    const decision = text(req.body && req.body.decision).toLowerCase();
    if (!['approve', 'reject'].includes(decision)) {
      throw badRequest('Choose approve or reject.', { decision: 'Decision is required' });
    }
    const remarks = text(req.body && req.body.remarks);
    if (decision === 'reject' && !remarks) {
      throw badRequest('Add a remark explaining the rejection.', { remarks: 'Remarks are required when rejecting' });
    }

    const timestamp = nowIso();
    const approved = decision === 'approve';
    const newStatus = approved ? STATUS.APPROVED : STATUS.REJECTED_BY_HOD;
    const patch = {
      hodId: text(req.user.hodId) || text(req.user.userId),
      hodName: text(req.user.name),
      hodUserId: text(req.user.userId),
      hodDecision: approved ? 'approved' : 'rejected',
      hodRemarks: remarks,
      hodReviewedAt: timestamp,
      requestStatus: newStatus,
      finalDecisionAt: timestamp,
      updatedAt: timestamp,
    };

    const notificationItems = [];
    const title = approved ? 'Letter approved' : 'Letter rejected by HOD';
    const message = approved
      ? `Your ${letterTypeLabel(row.letterType)} has been approved by the HOD. You can download the approved letter from your history.`
      : `Your ${letterTypeLabel(row.letterType)} was rejected by the HOD${remarks ? `: ${remarks}` : '.'}`;
    if (row.studentUserId) {
      notificationItems.push(
        notificationRows({
          userId: row.studentUserId,
          role: 'student',
          title,
          message,
          link: '/student/letter-history',
          departmentId: row.departmentId,
        })
      );
    }
    if (row.facultyUserId) {
      notificationItems.push(
        notificationRows({
          userId: row.facultyUserId,
          role: 'faculty',
          title,
          message: `${row.studentName}'s ${letterTypeLabel(row.letterType)} was ${approved ? 'approved' : 'rejected'} by the HOD.`,
          link: '/faculty/letter-approvals',
          departmentId: row.departmentId,
        })
      );
    }

    const historyEntry = {
      action: approved ? 'HOD_APPROVED' : 'HOD_REJECTED',
      previousStatus: row.requestStatus,
      newStatus,
      actorId: text(req.user.userId),
      actorName: text(req.user.name),
      actorRole: req.user.role,
      remarks,
      departmentId: row.departmentId,
      createdAt: timestamp,
    };

    const { notifications, letterNotifications } = collect(notificationItems);
    const result = await appsScript.post(
      'submit_letter_decision',
      {
        id: row.letterRequestId,
        expectedStatus: STATUS.FACULTY_APPROVED_PENDING_HOD,
        patch,
        history: [historyEntry],
        notifications,
        letterNotifications,
      },
      actorOf(req)
    );
    return res.json({
      success: true,
      message: approved ? 'Letter approved.' : 'Letter rejected.',
      data: result.data,
    });
  })
);

router.get(
  '/:id/download',
  asyncHandler(async (req, res) => {
    const row = await requireVisible(req, req.params.id);
    if (row.requestStatus !== STATUS.APPROVED) {
      throw forbidden('This letter can only be downloaded after final approval.');
    }
    const format = text(req.query.format).toLowerCase() === 'docx' ? 'docx' : 'pdf';
    const content = text(row.letterContent);
    if (!content) throw notFound('This letter request has no stored letter content.');
    const safeName = `${text(row.letterRequestId) || 'letter'}-${text(row.registerNumber) || 'student'}`.replace(/[^a-z0-9-]+/gi, '-');
    if (format === 'docx') {
      const buffer = letterDocx(content);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.docx"`);
      return res.send(buffer);
    }
    const buffer = letterPdf(content);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
    return res.send(buffer);
  })
);

module.exports = router;
module.exports.STATUS = STATUS;
module.exports.STATUS_LABEL = STATUS_LABEL;
module.exports.OPEN_STATUSES = OPEN_STATUSES;
