const crypto = require('crypto');
const dataService = require('./dataService');
const appsScript = require('./appsScriptClient');
const cacheEpoch = require('./cacheEpoch');
const { SINGLE_DEPARTMENT } = require('../config/department');
const { ApiError, badRequest, forbidden, notFound } = require('../middleware/error');
const { resolveFacultyRow, allocationsFor } = require('../utils/facultyScope');
const { byRegisterNumber } = require('../utils/naturalSort');
const { applyPeriodAlterations, alterationForRecord, normalizeAlteration } = require('../utils/periodAlterations');

const TZ = process.env.ATTENDANCE_TIMEZONE || 'Asia/Kolkata';
const IST_OFFSET = '+05:30';
const VALID_MARKS = ['present', 'absent', 'on_duty'];

const STATUS = {
  UPCOMING: 'UPCOMING',
  OPEN: 'OPEN',
  SUBMITTED: 'SUBMITTED',
  MISSED: 'MISSED',
  CORRECTION_PENDING: 'CORRECTION_PENDING',
  CORRECTION_APPROVED: 'CORRECTION_APPROVED',
  CORRECTED: 'CORRECTED',
  CANCELLED: 'CANCELLED',
};

const TERMINAL = new Set([STATUS.SUBMITTED, STATUS.CORRECTED, STATUS.CANCELLED]);
const DEFAULT_LEAD_TIMES = [15, 5, 0];
const parseLeadTimes = (value, fallback = DEFAULT_LEAD_TIMES) => {
  const raw = Array.isArray(value) ? value : String(value === null || value === undefined ? '' : value).split(',');
  const items = raw.filter((item) => String(item).trim() !== '');
  const numbers = items
    .map((item) => Number(String(item).trim()))
    .filter((item) => Number.isFinite(item) && item >= 0 && item <= 180);
  const unique = Array.from(new Set(numbers)).sort((a, b) => b - a);
  return unique.length ? unique.slice(0, 6) : fallback.slice();
};
const toBool = (value, fallback = false) => {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(text)) return true;
  if (['false', '0', 'no', 'n'].includes(text)) return false;
  return fallback;
};
const DEFAULT_SETTINGS = {
  submissionWindowMinutes: Number(process.env.PERIOD_ATTENDANCE_WINDOW_MINUTES || 0),
  graceMinutes: Number(process.env.PERIOD_ATTENDANCE_GRACE_MINUTES || 0),
  reminderMinutes: Number(process.env.PERIOD_ATTENDANCE_REMINDER_MINUTES || 10),
  lookbackDays: Number(process.env.PERIOD_ATTENDANCE_LOOKBACK_DAYS || 14),
  notificationLeadTimes: parseLeadTimes(process.env.PERIOD_ATTENDANCE_NOTIFICATION_STAGES || '15,5,0'),
  notificationsEnabled: toBool(process.env.PERIOD_ATTENDANCE_NOTIFICATIONS, true),
};

const conflict = (message) => new ApiError(409, message);
const nowIso = () => new Date().toISOString();
const trim = (value) => String(value === null || value === undefined ? '' : value).trim();
const upper = (value) => trim(value).toUpperCase();
const sectionOf = (value) => upper(value) || 'A';
const numeric = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const WEEKDAY_BY_SHORT = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Wed: 'Wednesday',
  Thu: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
};

const istFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
});

const istParts = (date = new Date()) => {
  const parts = istFormatter.formatToParts(date).reduce((acc, part) => {
    if (part.type !== 'literal') acc[part.type] = part.value;
    return acc;
  }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    weekday: WEEKDAY_BY_SHORT[parts.weekday] || '',
  };
};

const istAt = (dateStr, timeStr) => {
  const date = trim(dateStr);
  const time = trim(timeStr);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const value = new Date(`${date}T${time}:00${IST_OFFSET}`);
  return Number.isNaN(value.getTime()) ? null : value;
};

const shiftDate = (dateStr, days) => {
  const base = istAt(dateStr, '12:00');
  if (!base) return dateStr;
  return istParts(new Date(base.getTime() + days * 86400000)).date;
};

const istLabel = (iso) => {
  const value = iso ? new Date(iso) : null;
  if (!value || Number.isNaN(value.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(value);
};

/**
 * The weekday is always derived from the actual attendance date in the
 * attendance timezone (never from the report-generation date), so historical
 * records keep the correct day even when viewed much later.
 */
const dayFor = (dateStr) => {
  const at = istAt(dateStr, '12:00');
  return at ? istParts(at).weekday : '';
};

/** A correction label shared by the portals and every export. */
const correctionLabel = (record) => {
  const status = upper(record && record.submissionStatus);
  if (status === STATUS.CORRECTION_PENDING) return 'Correction pending';
  if (status === STATUS.CORRECTION_APPROVED) return 'Correction approved';
  if (status === STATUS.CORRECTED) return 'Correction approved';
  if (status === STATUS.MISSED && trim(record && record.correctionDecisionReason)) return 'Correction rejected';
  return trim(record && record.correctionReason) ? 'Correction requested' : '';
};

const deadlineFor = (dateStr, endTime, settings) => {
  const end = istAt(dateStr, endTime);
  if (!end) return '';
  const extra = numeric(settings && settings.submissionWindowMinutes) + numeric(settings && settings.graceMinutes);
  return new Date(end.getTime() + extra * 60000).toISOString();
};

const startFor = (record) => istAt(record.attendanceDate, record.scheduledStartTime);

const deadlineOf = (record, settings) => {
  const stored = trim(record.submissionDeadline);
  if (stored) {
    const value = new Date(stored);
    if (!Number.isNaN(value.getTime())) return value;
  }
  const computed = deadlineFor(record.attendanceDate, record.scheduledEndTime, settings);
  return computed ? new Date(computed) : null;
};

const normalizeRecord = (row) => {
  if (!row || typeof row !== 'object') return row;
  return {
    ...row,
    recordId: trim(row.recordId),
    facultyId: trim(row.facultyId),
    facultyName: trim(row.facultyName),
    timetableId: trim(row.timetableId),
    allocationId: trim(row.allocationId),
    classroom: trim(row.classroom),
    subjectId: trim(row.subjectId),
    subjectCode: upper(row.subjectCode),
    subjectName: trim(row.subjectName),
    semester: numeric(row.semester),
    section: sectionOf(row.section),
    periodNumber: numeric(row.periodNumber),
    attendanceDate: trim(row.attendanceDate).slice(0, 10),
    scheduledStartTime: trim(row.scheduledStartTime),
    scheduledEndTime: trim(row.scheduledEndTime),
    submissionDeadline: trim(row.submissionDeadline),
    actualSubmissionTime: trim(row.actualSubmissionTime),
    missedTimestamp: trim(row.missedTimestamp),
    submissionStatus: upper(row.submissionStatus),
    departmentId: trim(row.departmentId) || SINGLE_DEPARTMENT.departmentId,
    departmentCode: trim(row.departmentCode) || SINGLE_DEPARTMENT.departmentCode,
    departmentName: trim(row.departmentName) || SINGLE_DEPARTMENT.departmentName,
    correctionReason: trim(row.correctionReason),
    pendingAttendanceJson: trim(row.pendingAttendanceJson),
    correctionDecisionReason: trim(row.correctionDecisionReason),
    correctedBy: trim(row.correctedBy),
    correctedByName: trim(row.correctedByName),
    correctedAt: trim(row.correctedAt),
    originalStatus: upper(row.originalStatus),
    correctionRequestBy: trim(row.correctionRequestBy),
    correctionRequestByName: trim(row.correctionRequestByName),
    correctionRequestedAt: trim(row.correctionRequestedAt),
    correctionApprovedBy: trim(row.correctionApprovedBy),
    correctionApprovedByName: trim(row.correctionApprovedByName),
    correctionApprovedAt: trim(row.correctionApprovedAt),
    correctionApprovedFacultyId: trim(row.correctionApprovedFacultyId),
    correctionApprovedFacultyName: trim(row.correctionApprovedFacultyName),
    correctionAuthorizedRegisterNumbers: trim(row.correctionAuthorizedRegisterNumbers),
    correctionRemarks: trim(row.correctionRemarks),
    originalAttendanceJson: trim(row.originalAttendanceJson),
    correctedAttendanceJson: trim(row.correctedAttendanceJson),
    correctionEditUsedAt: trim(row.correctionEditUsedAt),
  };
};

const recordKeyOf = (row) =>
  [trim(row.timetableId), trim(row.attendanceDate).slice(0, 10), sectionOf(row.section), numeric(row.periodNumber)].join('|');

const recordIdFor = (row) => {
  const seed = [SINGLE_DEPARTMENT.departmentId, trim(row.timetableId), trim(row.attendanceDate), sectionOf(row.section), numeric(row.periodNumber), upper(row.subjectCode)].join('|');
  return `FPA-${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 16).toUpperCase()}`;
};

const isCancelled = (row) => ['inactive', 'cancelled', 'canceled', 'suspended'].includes(trim(row && row.status).toLowerCase());

const statusFor = (record, now = new Date(), settings = DEFAULT_SETTINGS) => {
  const raw = upper(record.submissionStatus);
  if (
    raw === STATUS.CANCELLED
    || raw === STATUS.SUBMITTED
    || raw === STATUS.CORRECTED
    || raw === STATUS.CORRECTION_PENDING
    || raw === STATUS.CORRECTION_APPROVED
  ) return raw;
  if (raw === STATUS.MISSED) return STATUS.MISSED;
  const start = startFor(record);
  const deadline = deadlineOf(record, settings);
  if (!start || !deadline) return raw || STATUS.OPEN;
  if (now.getTime() < start.getTime()) return STATUS.UPCOMING;
  if (now.getTime() <= deadline.getTime()) return STATUS.OPEN;
  return STATUS.MISSED;
};

const present = (record, now = new Date(), settings = DEFAULT_SETTINGS) => {
  const deadline = deadlineOf(record, settings);
  const status = statusFor(record, now, settings);
  return {
    ...record,
    submissionStatus: status,
    status,
    day: dayFor(record.attendanceDate),
    attendanceRecordId: record.recordId,
    periodLabel: record.periodNumber ? `Period ${record.periodNumber}` : '',
    correctionStatus: correctionLabel({ ...record, submissionStatus: status }),
    isMissed: status === STATUS.MISSED,
    canRequestCorrection: status === STATUS.MISSED,
    canApplyApprovedCorrection:
      status === STATUS.CORRECTION_APPROVED
      && Boolean(trim(record.correctionApprovedFacultyId)),
    isActionable: status === STATUS.OPEN || status === STATUS.UPCOMING,
    deadlineLabel: deadline ? istLabel(deadline.toISOString()) : '',
    startLabel: record.attendanceDate && record.scheduledStartTime ? `${record.attendanceDate} ${record.scheduledStartTime}` : '',
  };
};

const settingsFor = async (departmentId) => {
  const dept = trim(departmentId) || SINGLE_DEPARTMENT.departmentId;
  let rows = [];
  try {
    rows = await dataService.attendanceSettings();
  } catch (error) {
    rows = [];
  }
  const found = rows.find((row) => trim(row.departmentId) === dept || trim(row.departmentCode) === dept) || {};
  return {
    settingsId: trim(found.settingsId),
    departmentId: dept,
    departmentCode: trim(found.departmentCode) || SINGLE_DEPARTMENT.departmentCode,
    departmentName: trim(found.departmentName) || SINGLE_DEPARTMENT.departmentName,
    submissionWindowMinutes: numeric(found.submissionWindowMinutes, DEFAULT_SETTINGS.submissionWindowMinutes),
    graceMinutes: numeric(found.graceMinutes, DEFAULT_SETTINGS.graceMinutes),
    reminderMinutes: numeric(found.reminderMinutes, DEFAULT_SETTINGS.reminderMinutes),
    lookbackDays: Math.max(1, numeric(found.lookbackDays, DEFAULT_SETTINGS.lookbackDays)),
    notificationLeadTimes: parseLeadTimes(found.notificationLeadTimes, DEFAULT_SETTINGS.notificationLeadTimes),
    notificationsEnabled: toBool(found.notificationsEnabled, DEFAULT_SETTINGS.notificationsEnabled),
  };
};

const saveSettings = async (input, user, actor) => {
  const dept = trim(input.departmentId) || (user.role === 'admin' ? SINGLE_DEPARTMENT.departmentId : user.departmentId) || SINGLE_DEPARTMENT.departmentId;
  const record = {
    departmentId: dept,
    departmentCode: SINGLE_DEPARTMENT.departmentCode,
    departmentName: SINGLE_DEPARTMENT.departmentName,
    submissionWindowMinutes: numeric(input.submissionWindowMinutes, DEFAULT_SETTINGS.submissionWindowMinutes),
    graceMinutes: numeric(input.graceMinutes, DEFAULT_SETTINGS.graceMinutes),
    reminderMinutes: numeric(input.reminderMinutes, DEFAULT_SETTINGS.reminderMinutes),
    lookbackDays: Math.max(1, numeric(input.lookbackDays, DEFAULT_SETTINGS.lookbackDays)),
    notificationLeadTimes: parseLeadTimes(input.notificationLeadTimes, DEFAULT_SETTINGS.notificationLeadTimes).join(','),
    notificationsEnabled: toBool(input.notificationsEnabled, DEFAULT_SETTINGS.notificationsEnabled),
    updatedBy: user.userId,
  };
  const result = await appsScript.post('save_attendance_settings', { record }, actor);
  await settingsFor(dept);
  return result.data;
};

const isManager = (user) => ['hod', 'admin'].includes(trim(user && user.role).toLowerCase());

const managerDepartment = (user, input = {}) => {
  if (!isManager(user)) throw forbidden('Only the HOD or an admin can manage staff periods.');
  const role = trim(user.role).toLowerCase();
  return role === 'admin'
    ? trim(input.departmentId) || SINGLE_DEPARTMENT.departmentId
    : trim(user.departmentId) || SINGLE_DEPARTMENT.departmentId;
};

const timeValue = (time) => trim(time);
const overlaps = (startA, endA, startB, endB) =>
  timeValue(startA) < timeValue(endB) && timeValue(startB) < timeValue(endA);

const createPeriod = async ({ input = {}, user, actor }) => {
  const departmentId = managerDepartment(user, input);
  const attendanceDate = trim(input.attendanceDate || input.date);
  const semester = numeric(input.semester);
  const section = sectionOf(input.section);
  const periodNumber = numeric(input.periodNumber);
  const subjectCode = upper(input.subjectCode);
  const facultyId = trim(input.facultyId);
  const scheduledStartTime = trim(input.scheduledStartTime || input.startTime);
  const scheduledEndTime = trim(input.scheduledEndTime || input.endTime);

  const fields = {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate) || !istAt(attendanceDate, '12:00')) fields.attendanceDate = 'Select a valid date';
  if (!Number.isInteger(semester) || semester < 1 || semester > 8) fields.semester = 'Select a semester between 1 and 8';
  if (!/^[A-Z0-9]{1,3}$/.test(section)) fields.section = 'Select a section';
  if (!Number.isInteger(periodNumber) || periodNumber < 1 || periodNumber > 20) fields.periodNumber = 'Period must be between 1 and 20';
  if (!subjectCode) fields.subjectCode = 'Select a subject';
  if (!facultyId) fields.facultyId = 'Select a faculty member';
  const startAt = istAt(attendanceDate, scheduledStartTime);
  const endAt = istAt(attendanceDate, scheduledEndTime);
  if (!startAt) fields.scheduledStartTime = 'Use HH:MM (24-hour)';
  if (!endAt) fields.scheduledEndTime = 'Use HH:MM (24-hour)';
  if (startAt && endAt && endAt.getTime() <= startAt.getTime()) fields.scheduledEndTime = 'End time must be after the start time';
  if (Object.keys(fields).length) throw badRequest('Please correct the highlighted fields.', fields);

  const [subjects, faculty, timetable, records, settings] = await Promise.all([
    dataService.subjects(),
    dataService.faculty(),
    dataService.timetable(),
    dataService.facultyPeriodAttendance(),
    settingsFor(departmentId),
  ]);

  const subject = subjects.find(
    (row) =>
      upper(row.subjectCode) === subjectCode &&
      numeric(row.semester) === semester &&
      (!trim(row.departmentId) || trim(row.departmentId) === departmentId)
  );
  if (!subject) throw badRequest('That subject does not exist for the selected semester.', { subjectCode: 'Unknown subject' });

  const person = faculty.find(
    (row) =>
      trim(row.facultyId) === facultyId &&
      trim(row.status || 'active').toLowerCase() === 'active' &&
      (!trim(row.departmentId) || trim(row.departmentId) === departmentId)
  );
  if (!person) throw badRequest('Select an active faculty member in this department.', { facultyId: 'Unknown faculty' });

  const existing = records.find(
    (row) =>
      trim(row.attendanceDate).slice(0, 10) === attendanceDate &&
      sectionOf(row.section) === section &&
      numeric(row.periodNumber) === periodNumber
  );
  if (existing) {
    throw conflict(`A period already exists for section ${section}, period ${periodNumber} on ${attendanceDate}. Delete it before creating another.`);
  }

  const { weekday } = istParts(istAt(attendanceDate, '12:00'));
  const timetableConflict = timetable.find(
    (row) =>
      trim(row.day) === weekday &&
      !isCancelled(row) &&
      sectionOf(row.section) === section &&
      overlaps(row.startTime, row.endTime, scheduledStartTime, scheduledEndTime)
  );
  if (timetableConflict) {
    throw conflict(`The timetable already has a class for section ${section} at that time (${timetableConflict.startTime}-${timetableConflict.endTime}).`);
  }

  const now = new Date();
  const candidate = {
    recordId: '',
    timetableId: trim(input.timetableId) || `MANUAL|${departmentId}|${attendanceDate}|${section}|${periodNumber}`,
    facultyId: trim(person.facultyId),
    facultyName: trim(person.name),
    subjectId: trim(subject.subjectId),
    subjectCode,
    subjectName: trim(subject.subjectName),
    semester,
    section,
    periodNumber,
    attendanceDate,
    scheduledStartTime,
    scheduledEndTime,
    submissionDeadline: deadlineFor(attendanceDate, scheduledEndTime, settings),
    actualSubmissionTime: '',
    missedTimestamp: '',
    submissionStatus: '',
    departmentId,
    departmentCode: trim(subject.departmentCode) || SINGLE_DEPARTMENT.departmentCode,
    departmentName: trim(subject.departmentName) || SINGLE_DEPARTMENT.departmentName,
    originalStatus: '',
    correctionReason: '',
    pendingAttendanceJson: '',
    correctionDecisionReason: '',
    correctedBy: '',
    correctedByName: '',
    correctedAt: '',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  candidate.recordId = recordIdFor(candidate);
  candidate.submissionStatus = statusFor(candidate, now, settings);

  const result = await appsScript.post('save_faculty_period_attendance', { records: [candidate] }, actor);
  const saved = normalizeRecord((result.data && result.data[0]) || candidate);
  await recordAudit({
    record: saved,
    action: 'manager_create_period',
    previousStatus: '',
    newStatus: saved.submissionStatus,
    user,
    actor,
    reason: `Period added for ${saved.facultyName || saved.facultyId}`,
  });

  const index = await loadNotificationIndex();
  const ctx = { users: await dataService.users().catch(() => []), faculty: await dataService.faculty().catch(() => []) };
  notifyRecord(
    index,
    saved,
    ctx,
    'PERIOD_ASSIGNED',
    'New period added to your attendance',
    `${saved.subjectCode} semester ${saved.semester} section ${saved.section} period ${saved.periodNumber} was added for ${saved.attendanceDate}.`,
    'info'
  );
  await flushNotifications(index, actor);

  return present(saved, now, settings);
};

const updatePeriod = async ({ record, input = {}, user, actor }) => {
  managerDepartment(user, input);
  const status = upper(record.submissionStatus);
  if ([STATUS.SUBMITTED, STATUS.CORRECTED, STATUS.CORRECTION_PENDING, STATUS.CANCELLED].includes(status)) {
    throw conflict('Only upcoming, open or missed periods can be edited. Cancel or delete this record first.');
  }

  const departmentId = trim(record.departmentId) || SINGLE_DEPARTMENT.departmentId;
  const facultyId = trim(input.facultyId) || trim(record.facultyId);
  const scheduledStartTime = trim(input.scheduledStartTime || input.startTime) || trim(record.scheduledStartTime);
  const scheduledEndTime = trim(input.scheduledEndTime || input.endTime) || trim(record.scheduledEndTime);
  const startAt = istAt(record.attendanceDate, scheduledStartTime);
  const endAt = istAt(record.attendanceDate, scheduledEndTime);
  const fields = {};
  if (!facultyId) fields.facultyId = 'Select a faculty member';
  if (!startAt) fields.scheduledStartTime = 'Use HH:MM (24-hour)';
  if (!endAt) fields.scheduledEndTime = 'Use HH:MM (24-hour)';
  if (startAt && endAt && endAt.getTime() <= startAt.getTime()) fields.scheduledEndTime = 'End time must be after the start time';
  if (Object.keys(fields).length) throw badRequest('Please correct the highlighted fields.', fields);

  const [faculty, settings] = await Promise.all([dataService.faculty(), settingsFor(departmentId)]);
  const person = faculty.find(
    (row) =>
      trim(row.facultyId) === facultyId &&
      trim(row.status || 'active').toLowerCase() === 'active' &&
      (!trim(row.departmentId) || trim(row.departmentId) === departmentId)
  );
  if (!person) throw badRequest('Select an active faculty member in this department.', { facultyId: 'Unknown faculty' });

  const patch = {
    facultyId: trim(person.facultyId),
    facultyName: trim(person.name),
    scheduledStartTime,
    scheduledEndTime,
    submissionDeadline: deadlineFor(record.attendanceDate, scheduledEndTime, settings),
    updatedAt: nowIso(),
  };
  const candidate = { ...record, ...patch, submissionStatus: '' };
  patch.submissionStatus = statusFor(candidate, new Date(), settings);

  const updated = await updateRecord(record, patch, actor);
  await recordAudit({
    record: updated,
    action: 'manager_update_period',
    previousStatus: status,
    newStatus: updated.submissionStatus,
    user,
    actor,
    reason: `Period details updated${person.facultyId !== record.facultyId ? `; reassigned to ${person.name}` : ''}`,
  });
  return present(updated, new Date(), settings);
};

const cancelPeriod = async ({ record, reason, user, actor }) => {
  managerDepartment(user);
  const status = upper(record.submissionStatus);
  if (status === STATUS.CANCELLED) throw conflict('This period is already cancelled.');
  const updated = await updateRecord(
    record,
    { submissionStatus: STATUS.CANCELLED, updatedAt: nowIso() },
    actor
  );
  await recordAudit({
    record: updated,
    action: 'manager_cancel_period',
    previousStatus: status,
    newStatus: STATUS.CANCELLED,
    user,
    actor,
    reason: trim(reason) || 'Period cancelled by management',
  });
  return present(updated, new Date(), await settingsFor(updated.departmentId));
};

const deletePeriod = async ({ record, user, actor }) => {
  managerDepartment(user);
  await appsScript.post('delete_faculty_period_attendances', { id: record.recordId }, actor);
  await recordAudit({
    record,
    action: 'manager_delete_period',
    previousStatus: record.submissionStatus,
    newStatus: 'DELETED',
    user,
    actor,
    reason: 'Period deleted by management',
  });
  return { recordId: record.recordId };
};

const periodNumbersFor = (rows) => {
  const groups = new Map();
  rows.forEach((row) => {
    const key = [numeric(row.semester), sectionOf(row.section), trim(row.departmentId), trim(row.day)].join('|');
    if (!groups.has(key)) groups.set(key, new Set());
    if (row.startTime) groups.get(key).add(trim(row.startTime));
  });
  const positions = new Map();
  groups.forEach((times, key) => {
    [...times]
      .sort((a, b) => a.localeCompare(b))
      .forEach((time, index) => positions.set(`${key}|${time}`, index + 1));
  });
  return positions;
};

const facultyForSlot = (row, facultyRows, allocations) => {
  let id = trim(row.facultyId);
  let rowFaculty = id ? facultyRows.find((f) => trim(f.facultyId) === id) : null;
  if (!rowFaculty && !id) {
    const code = upper(row.subjectCode);
    const allocation = allocations.find(
      (a) =>
        upper(a.subjectCode) === code &&
        numeric(a.semester) === numeric(row.semester) &&
        trim(a.status || 'active').toLowerCase() === 'active' &&
        trim(a.facultyId)
    );
    if (allocation) {
      id = trim(allocation.facultyId);
      rowFaculty = facultyRows.find((f) => trim(f.facultyId) === id) || null;
    }
  }
  if (!rowFaculty && row.facultyName) {
    rowFaculty = facultyRows.find((f) => trim(f.name).toLowerCase() === trim(row.facultyName).toLowerCase()) || null;
    id = rowFaculty ? trim(rowFaculty.facultyId) : id;
  }
  return {
    facultyId: id,
    facultyName: rowFaculty ? trim(rowFaculty.name) : trim(row.facultyName),
  };
};

const buildCandidates = ({ date, timetable, subjects, allocations, faculty, alterations = [], now }) => {
  const dayDate = istAt(date, '12:00');
  const { weekday } = istParts(dayDate || now);
  const rows = timetable.filter((row) => {
    if (trim(row.day) !== weekday) return false;
    if (isCancelled(row)) return false;
    if (trim(row.departmentId) && trim(row.departmentId) !== SINGLE_DEPARTMENT.departmentId) return false;
    const createdOn = trim(row.createdAt).slice(0, 10);
    if (createdOn && createdOn > date) return false;
    const start = istAt(date, trim(row.startTime));
    const end = istAt(date, trim(row.endTime));
    return Boolean(start && end && end.getTime() > start.getTime());
  });
  const positions = periodNumbersFor(rows);
  const candidates = rows.map((row) => {
    const section = sectionOf(row.section);
    const periodNumber =
      numeric(row.periodNumber) ||
      positions.get([numeric(row.semester), section, trim(row.departmentId), trim(row.day), trim(row.startTime)].join('|')) ||
      0;
    const subject = subjects.find(
      (s) => upper(s.subjectCode) === upper(row.subjectCode) && numeric(s.semester) === numeric(row.semester)
    );
    const person = facultyForSlot(row, faculty, allocations);
    const allocation = allocations.find(
      (item) =>
        upper(item.subjectCode) === upper(row.subjectCode) &&
        numeric(item.semester) === numeric(row.semester) &&
        sectionOf(item.section) === section &&
        trim(item.status || 'active').toLowerCase() === 'active' &&
        (!person.facultyId || trim(item.facultyId) === person.facultyId)
    );
    return {
      timetableId: trim(row.timetableId),
      allocationId: allocation ? trim(allocation.allocationId) : '',
      subjectId: subject ? trim(subject.subjectId) : '',
      subjectCode: upper(row.subjectCode),
      subjectName: trim(row.subjectName) || (subject ? trim(subject.subjectName) : ''),
      semester: numeric(row.semester),
      section,
      periodNumber,
      facultyId: person.facultyId,
      facultyName: person.facultyName,
      classroom: trim(row.room || row.classroom),
      attendanceDate: date,
      scheduledStartTime: trim(row.startTime),
      scheduledEndTime: trim(row.endTime),
      departmentId: trim(row.departmentId) || SINGLE_DEPARTMENT.departmentId,
      departmentCode: SINGLE_DEPARTMENT.departmentCode,
      departmentName: trim(row.departmentName) || SINGLE_DEPARTMENT.departmentName,
    };
  });
  return applyPeriodAlterations(candidates, alterations, date);
};

const slotFields = (row) => ({
  facultyId: trim(row.facultyId),
  facultyName: trim(row.facultyName),
  allocationId: trim(row.allocationId),
  subjectId: trim(row.subjectId),
  subjectCode: upper(row.subjectCode),
  subjectName: trim(row.subjectName),
  semester: numeric(row.semester),
  section: sectionOf(row.section),
  periodNumber: numeric(row.periodNumber),
  classroom: trim(row.classroom),
  scheduledStartTime: trim(row.scheduledStartTime),
  scheduledEndTime: trim(row.scheduledEndTime),
});

const changedSlots = (existing, candidate, settings) => {
  const before = slotFields(existing);
  const after = slotFields(candidate);
  return Object.keys(after).some((key) => String(before[key]) !== String(after[key])) ||
    trim(existing.submissionDeadline) !== deadlineFor(candidate.attendanceDate, candidate.scheduledEndTime, settings);
};

const loadContext = async () => {
  const attendancePromise = typeof dataService.attendance === 'function'
    ? dataService.attendance().catch(() => [])
    : Promise.resolve([]);
  const alterationsPromise = typeof dataService.staffPeriodAlterations === 'function'
    ? dataService.staffPeriodAlterations().catch(() => [])
    : Promise.resolve([]);
  const [timetable, subjects, allocations, faculty, records, sessions, users, attendance, alterations] = await Promise.all([
    dataService.timetable(),
    dataService.subjects(),
    dataService.subjectAllocations(),
    dataService.faculty(),
    dataService.facultyPeriodAttendance(),
    dataService.attendanceSessions().catch(() => []),
    dataService.users().catch(() => []),
    attendancePromise,
    alterationsPromise,
  ]);
  return {
    timetable,
    subjects,
    allocations,
    faculty,
    sessions,
    users,
    attendance,
    alterations: (alterations || []).map(normalizeAlteration),
    records: records.map(normalizeRecord),
    notifications: null,
  };
};

const ensureDateRecords = async (date, ctx, settings, actor, now = new Date()) => {
  const existing = ctx.records.filter((row) => row.attendanceDate === date);
  const byKey = new Map(existing.map((row) => [recordKeyOf(row), row]));
  const candidates = buildCandidates({
    date,
    timetable: ctx.timetable,
    subjects: ctx.subjects,
    allocations: ctx.allocations,
    faculty: ctx.faculty,
    alterations: ctx.alterations || [],
    now,
  });

  const missing = [];
  const patches = [];
  candidates.forEach((candidate) => {
    const current = byKey.get(recordKeyOf(candidate));
    if (!current) {
      const deadline = deadlineFor(date, candidate.scheduledEndTime, settings);
      const initial = {
        ...candidate,
        recordId: recordIdFor(candidate),
        submissionDeadline: deadline,
        actualSubmissionTime: '',
        missedTimestamp: '',
        submissionStatus: '',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      initial.submissionStatus = statusFor(initial, now, settings);
      if (initial.submissionStatus === STATUS.MISSED) initial.missedTimestamp = now.toISOString();
      missing.push(initial);
      return;
    }
    if (TERMINAL.has(current.submissionStatus) || current.submissionStatus === STATUS.CORRECTION_PENDING) return;
    if (current.submissionStatus === STATUS.MISSED) return;
    if (!changedSlots(current, candidate, settings)) return;
    patches.push({
      id: current.recordId,
      record: {
        ...slotFields(candidate),
        submissionDeadline: deadlineFor(date, candidate.scheduledEndTime, settings),
        updatedAt: now.toISOString(),
      },
    });
  });

  let saved = [];
  if (missing.length) {
    const result = await appsScript.post('save_faculty_period_attendance', { records: missing }, actor);
    saved = (Array.isArray(result.data) ? result.data : [result.data]).filter(Boolean).map(normalizeRecord);
    ctx.records = ctx.records.concat(saved);
  }
  if (patches.length) {
    const result = await appsScript.post('bulk_update_faculty_period_attendance', { records: patches }, actor);
    const updated = (Array.isArray(result.data) ? result.data : [result.data]).filter(Boolean).map(normalizeRecord);
    const byId = new Map(updated.map((row) => [row.recordId, row]));
    ctx.records = ctx.records.map((row) => byId.get(row.recordId) || row);
  }

  return { created: saved, updated: patches.length, records: ctx.records.filter((row) => row.attendanceDate === date) };
};

const updateRecord = async (record, patch, actor) => {
  const result = await appsScript.post('update_faculty_period_attendance', { id: record.recordId, record: patch }, actor);
  return normalizeRecord(result.data || { ...record, ...patch });
};

const recordAudit = async ({ record, action, previousStatus, newStatus, user, reason, actor, detail }) => {
  const performedBy = user ? user.userId : 'SYSTEM';
  const performedByName = user ? user.name || user.email || 'User' : 'Deadline monitor';
  const performedByRole = user ? user.role : 'system';
  const row = {
    logId: `FAL-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1296).toString(36).toUpperCase()}`,
    recordId: record.recordId,
    action,
    previousStatus: previousStatus || '',
    newStatus: newStatus || '',
    performedBy,
    performedByName,
    performedByRole,
    reason: reason || detail || '',
    departmentId: record.departmentId || SINGLE_DEPARTMENT.departmentId,
    departmentCode: record.departmentCode || SINGLE_DEPARTMENT.departmentCode,
    timestamp: nowIso(),
  };
  await appsScript.post('create_attendance_audit_logs', { records: [row] }, actor);
  return row;
};

const notificationIndex = (rows) => {
  const seen = new Set(
    (rows || []).map((row) => `${trim(row.entityType)}|${trim(row.entityId)}|${trim(row.userId)}`)
  );
  return { seen, pending: [] };
};

const loadNotificationIndex = async () => {
  try {
    return notificationIndex(await dataService.notifications());
  } catch (error) {
    return notificationIndex([]);
  }
};

const notificationMetadata = (record, ctx) => {
  const timetable = (ctx.timetable || []).find((row) => trim(row.timetableId) === trim(record.timetableId));
  const allocation = (ctx.allocations || []).find(
    (row) =>
      (record.allocationId && trim(row.allocationId) === trim(record.allocationId)) ||
      (upper(row.subjectCode) === upper(record.subjectCode) &&
        numeric(row.semester) === numeric(record.semester) &&
        sectionOf(row.section) === sectionOf(record.section) &&
        trim(row.facultyId) === trim(record.facultyId))
  );
  return {
    recordId: trim(record.recordId),
    timetableId: trim(record.timetableId),
    allocationId: trim(record.allocationId) || (allocation ? trim(allocation.allocationId) : ''),
    facultyId: trim(record.facultyId),
    facultyName: trim(record.facultyName),
    subjectId: trim(record.subjectId),
    subjectCode: upper(record.subjectCode),
    subjectName: trim(record.subjectName),
    semester: numeric(record.semester),
    section: sectionOf(record.section),
    periodNumber: numeric(record.periodNumber),
    classroom: trim(record.classroom) || (timetable ? trim(timetable.room || timetable.classroom) : ''),
    notificationDate: trim(record.attendanceDate).slice(0, 10),
    scheduledPeriodStart: startFor(record) ? startFor(record).toISOString() : '',
    departmentId: trim(record.departmentId) || SINGLE_DEPARTMENT.departmentId,
    departmentCode: trim(record.departmentCode) || SINGLE_DEPARTMENT.departmentCode,
  };
};

const queueNotification = (index, recipient, record, eventType, title, message, type, extras = {}) => {
  if (!recipient || !recipient.userId) return false;
  const entityId = `${record.recordId}::${eventType}`;
  const key = `faculty_period_attendance|${entityId}|${recipient.userId}`;
  if (index.seen.has(key)) return false;
  index.seen.add(key);
  const role = trim(recipient.role).toLowerCase();
  index.pending.push({
    userId: recipient.userId,
    title,
    message,
    type: type || 'info',
    isRead: false,
    readAt: '',
    createdAt: nowIso(),
    link: role === 'faculty' ? '/faculty/period-attendance' : role === 'hod' ? '/hod/period-attendance' : '/admin/period-attendance',
    entityType: 'faculty_period_attendance',
    entityId,
    recipientRole: role,
    eventType,
    relatedRecordId: record.recordId,
    readStatus: 'UNREAD',
    ...extras,
  });
  return true;
};

const flushNotifications = async (index, actor) => {
  if (!index || !index.pending.length) return 0;
  const pending = index.pending.splice(0, index.pending.length);
  await appsScript.post('create_notifications', { records: pending }, actor);
  return pending.length;
};

const facultyRecipients = (record, ctx) => {
  const facultyRow = ctx.faculty.find((row) => trim(row.facultyId) === record.facultyId);
  const email = facultyRow ? trim(facultyRow.email).toLowerCase() : '';
  return ctx.users.filter((user) => {
    if (trim(user.status || 'active').toLowerCase() !== 'active') return false;
    if (trim(user.role).toLowerCase() !== 'faculty') return false;
    if (record.facultyId && trim(user.facultyId) === record.facultyId) return true;
    if (email && trim(user.email).toLowerCase() === email) return true;
    return false;
  });
};

const managerRecipients = (record, ctx) =>
  ctx.users.filter((user) => {
    if (trim(user.status || 'active').toLowerCase() !== 'active') return false;
    const role = trim(user.role).toLowerCase();
    if (role === 'admin') return true;
    if (role !== 'hod') return false;
    const dept = trim(user.departmentId);
    return !dept || dept === trim(record.departmentId);
  });

const notifyRecord = (index, record, ctx, eventType, title, message, type, stage) => {
  const metadata = {
    ...notificationMetadata(record, ctx),
    sentAt: nowIso(),
    deliveryStatus: 'IN_APP',
    notificationStage: stage === undefined || stage === null ? '' : String(stage),
    minutesBefore: stage === undefined || stage === null ? '' : numeric(stage),
  };
  facultyRecipients(record, ctx).forEach((recipient) => queueNotification(index, recipient, record, eventType, title, message, type, metadata));
  if ([ 'MISSED', 'CORRECTION_REQUESTED' ].includes(eventType)) {
    managerRecipients(record, ctx).forEach((recipient) => queueNotification(index, recipient, record, eventType, title, message, type, metadata));
  }
};

const sessionKeyOf = (row) =>
  [
    trim(row.departmentId),
    trim(row.date || row.attendanceDate),
    numeric(row.semester),
    sectionOf(row.section),
    upper(row.subjectCode),
    numeric(row.periodNumber),
  ].join('|');

const sessionForRecord = async (record) => {
  const sessions = await dataService.attendanceSessions().catch(() => []);
  return sessions.find((session) => sessionKeyOf(session) === sessionKeyOf(record)) || null;
};

const summarizeStudentList = (students) => {
  let presentCount = 0;
  let absentCount = 0;
  let odCount = 0;
  (students || []).forEach((student) => {
    const status = trim(student && student.status).toLowerCase();
    if (status === 'present') presentCount += 1;
    else if (status === 'absent') absentCount += 1;
    else if (status === 'on_duty') odCount += 1;
  });
  const graded = presentCount + absentCount;
  return {
    totalStudents: (students || []).length,
    present: presentCount,
    absent: absentCount,
    onDuty: odCount,
    percentage: graded ? Number(((presentCount / graded) * 100).toFixed(2)) : 0,
    hasAttendance: (students || []).some((student) => Boolean(trim(student && student.status))),
  };
};

const summarizeAttendanceRows = (rows) => {
  const students = (rows || []).map((row) => ({ status: trim(row.status).toLowerCase() }));
  return summarizeStudentList(students);
};

/** Session-key -> live counts, so every list row can show Total / P / A / OD. */
const buildAttendanceSummaryIndex = (sessions, attendance) => {
  const rowsBySession = new Map();
  (attendance || []).forEach((row) => {
    const sessionId = trim(row.attendanceSessionId);
    if (!sessionId) return;
    if (!rowsBySession.has(sessionId)) rowsBySession.set(sessionId, []);
    rowsBySession.get(sessionId).push(row);
  });
  const index = new Map();
  (sessions || []).forEach((session) => {
    const sessionId = trim(session.sessionId);
    index.set(sessionKeyOf(session), {
      ...summarizeAttendanceRows(rowsBySession.get(sessionId) || []),
      sessionId,
    });
  });
  return index;
};

const emptyAttendanceSummary = {
  totalStudents: 0,
  present: 0,
  absent: 0,
  onDuty: 0,
  percentage: 0,
  hasAttendance: false,
  sessionId: '',
};

const withAttendanceSummary = (row, index) => {
  const summary = index.get(sessionKeyOf(row)) || emptyAttendanceSummary;
  return {
    ...row,
    attendanceSessionId: summary.sessionId || '',
    attendanceSummary: summary,
    hasAttendance: summary.totalStudents > 0,
  };
};

const withAlteration = (row, alterations) => {
  const alteration = alterationForRecord(alterations, row);
  if (!alteration) return { ...row, isAltered: false, alterationId: '' };
  return {
    ...row,
    isAltered: true,
    alterationId: alteration.alterationId,
    alterationType: alteration.alterationType,
    originalFacultyId: alteration.originalFacultyId,
    originalFacultyName: alteration.originalFacultyName,
  };
};

const sessionEvidence = (record, ctx) => {
  const key = sessionKeyOf(record);
  return (ctx.sessions || []).find((session) => sessionKeyOf(session) === key) || null;
};

const loadRoster = async (record) => {
  const [students, subjects] = await Promise.all([dataService.students(), dataService.subjects()]);
  const departmentId = trim(record.departmentId) || SINGLE_DEPARTMENT.departmentId;
  const subject =
    subjects.find(
      (row) =>
        upper(row.subjectCode) === upper(record.subjectCode) &&
        numeric(row.semester) === numeric(record.semester) &&
        (!trim(row.departmentId) || trim(row.departmentId) === departmentId)
    ) || null;
  const roster = students
    .filter((row) => (trim(row.departmentId) === departmentId || !trim(row.departmentId)))
    .filter((row) => numeric(row.semester) === numeric(record.semester))
    .filter((row) => sectionOf(row.section) === sectionOf(record.section))
    .filter((row) => trim(row.status || 'active').toLowerCase() === 'active')
    .sort(byRegisterNumber);
  return { subject, roster, departmentId };
};

const rosterForRecord = (record, students) => {
  const departmentId = trim(record.departmentId) || SINGLE_DEPARTMENT.departmentId;
  return (students || [])
    .filter((row) => (trim(row.departmentId) === departmentId || !trim(row.departmentId)))
    .filter((row) => numeric(row.semester) === numeric(record.semester))
    .filter((row) => sectionOf(row.section) === sectionOf(record.section))
    .filter((row) => trim(row.status || 'active').toLowerCase() === 'active')
    .sort(byRegisterNumber);
};

const savedRowsForRecord = (record, attendance, session) => {
  const sessionId = trim(session && session.sessionId);
  return (attendance || []).filter((row) => {
    if (sessionId && trim(row.attendanceSessionId) === sessionId) return true;
    return trim(row.date || row.attendanceDate).slice(0, 10) === record.attendanceDate &&
      upper(row.subjectCode) === upper(record.subjectCode) &&
      numeric(row.semester) === numeric(record.semester) &&
      sectionOf(row.section) === sectionOf(record.section) &&
      numeric(row.periodNumber) === numeric(record.periodNumber);
  });
};

/** Student-wise list in ascending register-number order, with saved statuses. */
const studentListForRecord = (record, roster, savedRows) => {
  const byRegister = new Map();
  (roster || []).forEach((student) => {
    byRegister.set(upper(student.registerNumber), {
      registerNumber: trim(student.registerNumber),
      studentName: trim(student.name),
      status: '',
    });
  });
  (savedRows || []).forEach((row) => {
    const key = upper(row.registerNumber);
    const existing = byRegister.get(key);
    byRegister.set(key, {
      registerNumber: existing ? existing.registerNumber : trim(row.registerNumber),
      studentName: existing ? existing.studentName : trim(row.studentName),
      status: trim(row.status).toLowerCase(),
    });
  });
  return [...byRegister.values()].sort(byRegisterNumber);
};

const detailFor = async (record, user) => {
  const alterationsPromise = typeof dataService.staffPeriodAlterations === 'function'
    ? dataService.staffPeriodAlterations().catch(() => [])
    : Promise.resolve([]);
  const [subjects, students, sessions, attendance, audits, settings, alterations] = await Promise.all([
    dataService.subjects().catch(() => []),
    dataService.students().catch(() => []),
    dataService.attendanceSessions().catch(() => []),
    typeof dataService.attendance === 'function' ? dataService.attendance().catch(() => []) : Promise.resolve([]),
    dataService.attendanceAuditLogs().catch(() => []),
    settingsFor(record.departmentId),
    alterationsPromise,
  ]);
  const session = sessions.find((row) => sessionKeyOf(row) === sessionKeyOf(record)) || null;
  const savedRows = savedRowsForRecord(record, attendance, session);
  const roster = rosterForRecord(record, students);
  const studentList = studentListForRecord(record, roster, savedRows);
  const subject = subjects.find(
    (row) =>
      upper(row.subjectCode) === upper(record.subjectCode) &&
      numeric(row.semester) === numeric(record.semester) &&
      (!trim(row.departmentId) || trim(row.departmentId) === (trim(record.departmentId) || SINGLE_DEPARTMENT.departmentId))
  );
  return {
    ...withAlteration({ ...present(record, new Date(), settings), subjectName: trim(record.subjectName) || (subject ? trim(subject.subjectName) : '') }, alterations),
    attendanceSessionId: session ? trim(session.sessionId) : '',
    attendanceSummary: summarizeStudentList(studentList),
    students: studentList,
    audits: (audits || [])
      .filter((row) => trim(row.recordId) === record.recordId)
      .sort((a, b) => trim(a.timestamp).localeCompare(trim(b.timestamp))),
  };
};

const validateEntries = async (record, entries, user) => {
  if (!Array.isArray(entries) || !entries.length) {
    throw badRequest('No students were submitted.', { students: 'At least one student is required' });
  }
  const invalid = entries.find((entry) => !VALID_MARKS.includes(trim(entry && entry.status).toLowerCase()));
  if (invalid) {
    throw badRequest('Every student must be marked Present, Absent or On Duty.', { students: 'Incomplete attendance' });
  }

  const { subject, roster, departmentId } = await loadRoster(record);
  if (!subject) throw forbidden('That subject does not exist for this semester in your department.');

  let faculty = null;
  let substitute = false;
  if (user && !isManager(user)) {
    faculty = await resolveFacultyRow(user);
    if (!faculty) throw forbidden('No faculty record is linked to your account. Please contact your HOD.');
    const owner = record.facultyId && trim(record.facultyId) === trim(faculty.facultyId);
    if (!owner) {
      const mine = await allocationsFor(faculty, record.semester);
      const allocated = mine.find((row) => upper(row.subjectCode) === upper(record.subjectCode));
      if (!allocated) throw forbidden('This period is assigned to another faculty member.');
      substitute = true;
    }
  }

  const byRegister = new Map(roster.map((row) => [upper(row.registerNumber), row]));
  const unauthorized = entries.find((entry) => !byRegister.has(upper(entry.registerNumber)));
  if (unauthorized) throw forbidden('One or more students do not belong to this department, semester or section.');

  const sortedEntries = entries
    .map((entry) => {
      const student = byRegister.get(upper(entry.registerNumber));
      return {
        registerNumber: trim(entry.registerNumber),
        status: trim(entry.status).toLowerCase(),
        studentName: student ? trim(student.name) : trim(entry.studentName),
        studentId: student ? trim(student.studentId) : trim(entry.studentId),
      };
    })
    .sort(byRegisterNumber);

  return { subject, sortedEntries, departmentId, faculty, substitute };
};

const sessionHeaderFor = (record, subject, faculty) => ({
  date: record.attendanceDate,
  semester: numeric(record.semester),
  subjectCode: upper(record.subjectCode),
  subjectName: subject ? trim(subject.subjectName) : record.subjectName,
  section: sectionOf(record.section),
  periodNumber: numeric(record.periodNumber),
  startTime: record.scheduledStartTime,
  endTime: record.scheduledEndTime,
  departmentId: record.departmentId || SINGLE_DEPARTMENT.departmentId,
  departmentName: record.departmentName || (subject ? subject.departmentName : '') || SINGLE_DEPARTMENT.departmentName,
  facultyId: faculty ? trim(faculty.facultyId) : record.facultyId,
  facultyName: faculty ? trim(faculty.name) : record.facultyName,
});

const saveAttendance = async (record, entries, subject, faculty, actor) => {
  const result = await appsScript.post(
    'save_attendance_session',
    { record: sessionHeaderFor(record, subject, faculty), records: entries, override: true },
    actor
  );
  cacheEpoch.bump();
  return result.data || {};
};

const findRecord = async (recordId) => {
  const rows = await dataService.facultyPeriodAttendance();
  const row = rows.find((item) => trim(item.recordId) === trim(recordId));
  if (!row) throw notFound('Period attendance record not found.');
  return normalizeRecord(row);
};

const submitPeriod = async ({ record, entries, user, actor }) => {
  const settings = await settingsFor(record.departmentId);
  const status = statusFor(record, new Date(), settings);
  const manager = isManager(user);
  if (status === STATUS.CANCELLED) {
    throw badRequest('This class was cancelled, so attendance cannot be marked.');
  }
  if (!manager) {
    if (status === STATUS.SUBMITTED || status === STATUS.CORRECTED) {
      throw conflict('Attendance has already been submitted for this period.');
    }
    if (status === STATUS.CORRECTION_PENDING) {
      throw conflict('A correction request for this period is awaiting approval.');
    }
    if (status === STATUS.CORRECTION_APPROVED) {
      throw conflict('This correction has been approved by HOD. Use the approved correction action to apply it once.');
    }
  }

  const start = startFor(record);
  const deadline = deadlineOf(record, settings);
  if (!start || !deadline) throw badRequest('This period has no valid scheduled time.');
  const now = new Date();
  if (!manager && now.getTime() < start.getTime()) {
    throw forbidden('This period has not started yet. Attendance can be marked once the class begins.');
  }
  if (!manager && now.getTime() > deadline.getTime()) {
    const missedAt = nowIso();
    await updateRecord(record, { submissionStatus: STATUS.MISSED, missedTimestamp: record.missedTimestamp || missedAt, updatedAt: missedAt }, actor);
    await recordAudit({ record, action: 'missed', previousStatus: status, newStatus: STATUS.MISSED, user: null, actor, reason: 'Deadline passed' });
    throw forbidden(`The attendance deadline (${istLabel(deadline.toISOString())}) has passed. Submit a correction request for HOD approval.`);
  }

  const { subject, sortedEntries, faculty, substitute } = await validateEntries(record, entries, user);
  const session = await saveAttendance(record, sortedEntries, subject, faculty, actor);

  const patch = {
    submissionStatus: STATUS.SUBMITTED,
    actualSubmissionTime: nowIso(),
    missedTimestamp: '',
    originalStatus: status,
    updatedAt: nowIso(),
  };
  if (manager) {
    Object.assign(patch, {
      correctionReason: '',
      pendingAttendanceJson: '',
      correctionDecisionReason: '',
      correctedBy: '',
      correctedByName: '',
      correctedAt: '',
    });
  }
  const updated = await updateRecord(record, patch, actor);
  await recordAudit({
    record: updated,
    action: manager ? 'manager_submit' : substitute ? 'submit_substitute' : 'submit',
    previousStatus: status,
    newStatus: STATUS.SUBMITTED,
    user,
    actor,
    reason: manager
      ? `Attendance recorded by ${user.role === 'admin' ? 'admin' : 'HOD'} for ${record.facultyName || record.facultyId}`
      : substitute ? `Submitted as substitute for ${record.facultyName || record.facultyId}` : '',
  });

  const index = await loadNotificationIndex();
  const ctx = { users: await dataService.users().catch(() => []), faculty: await dataService.faculty().catch(() => []) };
  notifyRecord(
    index,
    updated,
    ctx,
    'SUBMITTED',
    'Attendance submitted successfully',
    `${updated.subjectCode} semester ${updated.semester} section ${updated.section} period ${updated.periodNumber} was submitted at ${istLabel(updated.actualSubmissionTime)}.`,
    'success'
  );
  await flushNotifications(index, actor);

  return { record: present(updated, new Date(), settings), session };
};

const persistMissedIfNeeded = async (record, actor) => {
  const settings = await settingsFor(record.departmentId);
  const status = statusFor(record, new Date(), settings);
  if (status !== STATUS.MISSED || record.submissionStatus === STATUS.MISSED) {
    return { record, settings, status };
  }
  const updated = await updateRecord(record, { submissionStatus: STATUS.MISSED, missedTimestamp: record.missedTimestamp || nowIso(), updatedAt: nowIso() }, actor);
  await recordAudit({ record: updated, action: 'missed', previousStatus: record.submissionStatus || STATUS.OPEN, newStatus: STATUS.MISSED, user: null, actor, reason: 'Deadline passed' });
  return { record: updated, settings, status: STATUS.MISSED };
};

const requestCorrection = async ({ record, reason, entries, user, actor }) => {
  const text = trim(reason);
  if (text.length < 3) throw badRequest('A correction reason is required.', { reason: 'Please explain the correction' });
  const persisted = await persistMissedIfNeeded(record, actor);
  const current = persisted.record;
  const status = upper(current.submissionStatus);
  const allowed = new Set([STATUS.MISSED, STATUS.SUBMITTED, STATUS.CORRECTED]);
  if (!allowed.has(status)) {
    if (status === STATUS.CORRECTION_PENDING) throw conflict('A correction request for this period is already pending HOD approval.');
    if (status === STATUS.CORRECTION_APPROVED) throw conflict('This correction was already approved. Apply the approved correction.');
    throw badRequest('Corrections can only be requested for submitted or missed attendance records.');
  }
  if (trim(current.correctionEditUsedAt)) {
    throw conflict('This attendance correction has already been used. Submit a new request if needed.');
  }
  const { subject, sortedEntries, faculty } = await validateEntries(current, entries, user);
  const requester = faculty || await resolveFacultyRow(user);
  if (!requester || !trim(requester.facultyId)) {
    throw forbidden('No faculty record is linked to your account. Please contact your HOD.');
  }
  const owner = current.facultyId && trim(current.facultyId) === trim(requester.facultyId);
  if (!owner) {
    const mine = await allocationsFor(requester, current.semester);
    const allocated = (mine || []).find((row) => upper(row.subjectCode) === upper(current.subjectCode));
    if (!allocated) throw forbidden('Only the assigned faculty member can request correction for this period.');
  }
  const requestedAt = nowIso();
  const authorized = sortedEntries.map((e) => upper(e.registerNumber)).filter(Boolean);
  const updated = await updateRecord(
    current,
    {
      submissionStatus: STATUS.CORRECTION_PENDING,
      originalStatus: status,
      correctionReason: text,
      pendingAttendanceJson: JSON.stringify(sortedEntries),
      correctionDecisionReason: '',
      correctionRemarks: '',
      correctedBy: '',
      correctedByName: '',
      correctedAt: '',
      correctionRequestBy: user.userId,
      correctionRequestByName: user.name || trim(requester.name) || user.email || '',
      correctionRequestedAt: requestedAt,
      correctionApprovedBy: '',
      correctionApprovedByName: '',
      correctionApprovedAt: '',
      correctionApprovedFacultyId: '',
      correctionApprovedFacultyName: '',
      correctionAuthorizedRegisterNumbers: JSON.stringify(authorized),
      originalAttendanceJson: '',
      correctedAttendanceJson: '',
      correctionEditUsedAt: '',
      updatedAt: requestedAt,
    },
    actor
  );
  await recordAudit({
    record: updated,
    action: 'correction_requested',
    previousStatus: status,
    newStatus: STATUS.CORRECTION_PENDING,
    user,
    reason: text,
    detail: JSON.stringify({ requestedBy: trim(requester.facultyId), requestedByName: trim(requester.name), authorizedStudents: authorized, requestedCount: authorized.length, requestedAt }),
    actor,
  });

  const index = await loadNotificationIndex();
  const ctx = { users: await dataService.users().catch(() => []), faculty: await dataService.faculty().catch(() => []) };
  notifyRecord(
    index,
    updated,
    ctx,
    'CORRECTION_REQUESTED',
    'Attendance correction requested',
    `${updated.facultyName || 'A faculty member'} requested a correction for ${subject.subjectCode} semester ${updated.semester} section ${updated.section} period ${updated.periodNumber} on ${updated.attendanceDate}.`,
    'warning'
  );
  await flushNotifications(index, actor);

  return { record: present(updated, new Date(), persisted.settings), entries: sortedEntries, faculty: requester };
};

const parseJsonArray = (value) => {
  try {
    const parsed = JSON.parse(trim(value) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
};

const approvedRegisterSet = (record) => new Set(parseJsonArray(record.correctionAuthorizedRegisterNumbers).map((v) => upper(v)).filter(Boolean));

const decideCorrection = async ({ record, decision, reason, user, actor }) => {
  const choice = trim(decision).toLowerCase();
  if (!['approve', 'approved', 'reject', 'rejected'].includes(choice)) {
    throw badRequest('Decision must be approve or reject.', { decision: 'Choose approve or reject' });
  }
  const text = trim(reason); // optional remarks

  const current = normalizeRecord(record);
  if (current.submissionStatus !== STATUS.CORRECTION_PENDING) {
    throw badRequest('This period has no pending correction request.');
  }

  const entries = parseJsonArray(current.pendingAttendanceJson);
  if (!entries.length) {
    throw badRequest('The stored correction request is incomplete. Ask the faculty member to submit it again.');
  }

  const approved = choice === 'approve' || choice === 'approved';
  const approvedAt = nowIso();
  const requesterFacultyId = trim(current.correctionRequestBy ? current.correctionApprovedFacultyId : '') || trim(current.facultyId);
  // requester is the faculty who submitted request; lock to that faculty.
  let requestFacultyId = trim(current.correctionApprovedFacultyId);
  if (!requestFacultyId) {
    // find by request user/faculty context from stored name? fallback to record faculty/owner in entries context
    requestFacultyId = trim(current.facultyId);
  }
  // Resolve requesting faculty (the only account allowed to use the one-time correction edit).
  const users = await dataService.users().catch(() => []);
  const facultyRows = await dataService.faculty().catch(() => []);
  const requesterUser = (users || []).find((u) => trim(u.userId) === trim(current.correctionRequestBy));
  let requesterFaculty = null;
  if (requesterUser) {
    const byId = trim(requesterUser.facultyId);
    requesterFaculty = (facultyRows || []).find((f) => byId && trim(f.facultyId) === byId)
      || (facultyRows || []).find((f) => trim(f.email).toLowerCase() && trim(f.email).toLowerCase() === trim(requesterUser.email).toLowerCase())
      || null;
  }
  if (!requesterFaculty && trim(current.correctionRequestByName)) {
    requesterFaculty = (facultyRows || []).find((f) => trim(f.name).toLowerCase() === trim(current.correctionRequestByName).toLowerCase()) || null;
  }
  const approvedFacultyId = trim((requesterFaculty && requesterFaculty.facultyId) || current.correctionApprovedFacultyId || current.facultyId);
  const approvedFacultyName = trim((requesterFaculty && requesterFaculty.name) || current.correctionRequestByName || current.facultyName);
  if (approved && !approvedFacultyId) {
    throw badRequest('Could not identify the requesting faculty for this correction. Ask the faculty to resubmit the request.');
  }

  if (approved) {
    // Validate requested entries belong to this record scope (no save yet).
    await validateEntries(current, entries, null);
    const updated = await updateRecord(
      current,
      {
        submissionStatus: STATUS.CORRECTION_APPROVED,
        correctionDecisionReason: text,
        correctionRemarks: text,
        correctedBy: '',
        correctedByName: '',
        correctedAt: '',
        correctionApprovedBy: user.userId,
        correctionApprovedByName: user.name || user.email || '',
        correctionApprovedAt: approvedAt,
        correctionApprovedFacultyId: approvedFacultyId,
        correctionApprovedFacultyName: approvedFacultyName,
        correctionAuthorizedRegisterNumbers: JSON.stringify(entries.map((e) => upper(e.registerNumber)).filter(Boolean)),
        originalAttendanceJson: '',
        correctedAttendanceJson: '',
        correctionEditUsedAt: '',
        updatedAt: approvedAt,
      },
      actor
    );
    await recordAudit({
      record: updated,
      action: 'correction_approved',
      previousStatus: STATUS.CORRECTION_PENDING,
      newStatus: STATUS.CORRECTION_APPROVED,
      user,
      reason: text,
      detail: JSON.stringify({ approvedBy: user.userId, approvedByName: user.name || user.email || '', approvedFacultyId, approvedFacultyName, authorizedStudents: entries.map((e)=>upper(e.registerNumber)), approvedAt }),
      actor,
    });
    const index = await loadNotificationIndex();
    const ctx = { users, faculty: facultyRows };
    notifyRecord(index, updated, ctx, 'CORRECTION_APPROVED', 'Attendance correction approved', `Your correction for ${updated.subjectCode} semester ${updated.semester} section ${updated.section} period ${updated.periodNumber} on ${updated.attendanceDate} was approved. You can now edit only this attendance record once.`, 'success');
    await flushNotifications(index, actor);
    return { record: present(updated, new Date(), await settingsFor(updated.departmentId)), decision: 'approved' };
  }

  const rejectedAt = approvedAt;
  const updated = await updateRecord(
    current,
    {
      submissionStatus: STATUS.MISSED,
      correctionDecisionReason: text,
      correctionRemarks: text,
      correctedBy: user.userId,
      correctedByName: user.name || user.email || '',
      correctedAt: rejectedAt,
      correctionApprovedBy: user.userId,
      correctionApprovedByName: user.name || user.email || '',
      correctionApprovedAt: rejectedAt,
      correctionApprovedFacultyId: '',
      correctionApprovedFacultyName: '',
      updatedAt: rejectedAt,
    },
    actor
  );
  await recordAudit({ record: updated, action: 'correction_rejected', previousStatus: STATUS.CORRECTION_PENDING, newStatus: STATUS.MISSED, user, reason: text, detail: JSON.stringify({ rejectedBy: user.userId, rejectedByName: user.name || user.email || '', rejectedAt }), actor });
  const index = await loadNotificationIndex();
  const ctx = { users: await dataService.users().catch(() => []), faculty: await dataService.faculty().catch(() => []) };
  notifyRecord(index, updated, ctx, 'CORRECTION_REJECTED', 'Attendance correction rejected', `Your correction for ${updated.subjectCode} semester ${updated.semester} section ${updated.section} period ${updated.periodNumber} on ${updated.attendanceDate} was rejected. Reason: ${text}`, 'warning');
  await flushNotifications(index, actor);
  return { record: present(updated, new Date(), await settingsFor(updated.departmentId)), decision: 'rejected' };
};


const applyApprovedCorrection = async ({ record, entries, user, actor }) => {
  const current = normalizeRecord(record);
  if (current.submissionStatus !== STATUS.CORRECTION_APPROVED) {
    throw badRequest('This period does not have an approved correction awaiting faculty edit.');
  }
  if (trim(current.correctionEditUsedAt)) {
    throw conflict('This approved correction has already been used and the temporary edit access is revoked.');
  }
  const me = await resolveFacultyRow(user);
  if (!me || !trim(me.facultyId)) {
    throw forbidden('No faculty record is linked to your account. Please contact your HOD.');
  }
  const approvedFacultyId = trim(current.correctionApprovedFacultyId);
  if (!approvedFacultyId || trim(me.facultyId) !== approvedFacultyId) {
    throw forbidden('Only the faculty member approved by the HOD can apply this correction.');
  }
  const authorized = approvedRegisterSet(current);
  if (!authorized.size) {
    throw badRequest('The approved correction has no authorized student list. Ask HOD to review the request again.');
  }
  const normalizedEntries = Array.isArray(entries) ? entries.map((e) => ({
    registerNumber: upper(e && (e.registerNumber || e.registerNo || e.id)),
    status: trim(e && e.status).toLowerCase(),
  })) : [];
  if (!normalizedEntries.length) throw badRequest('No corrected attendance entries were submitted.', { students: 'Submit corrected attendance' });
  const invalid = normalizedEntries.find((e) => !e.registerNumber || !VALID_MARKS.includes(e.status));
  if (invalid) throw badRequest('Every corrected student must include a valid Present/Absent/On Duty status.', { students: 'Invalid attendance entry' });
  const extra = normalizedEntries.find((e) => !authorized.has(e.registerNumber));
  if (extra) {
    throw forbidden('You can edit only the students authorized in this approved correction request.', { students: 'Unauthorized student edit attempt' });
  }
  const duplicates = new Set();
  for (const e of normalizedEntries) {
    if (duplicates.has(e.registerNumber)) throw badRequest('Duplicate student entries were submitted.', { students: 'Duplicate entry' });
    duplicates.add(e.registerNumber);
  }

  const { subject, roster, faculty } = await validateEntries(current, normalizedEntries, null);
  const rosterByReg = new Map((roster || []).map((s) => [upper(s.registerNumber), s]));
  const existing = await dataService.attendance().catch(() => []);
  const session = await sessionForRecord(current);
  const savedRows = savedRowsForRecord(current, existing, session);
  const beforeByReg = new Map();
  (savedRows || []).forEach((row) => {
    const reg = upper(row.registerNumber || row.registerNo);
    if (reg) beforeByReg.set(reg, { registerNumber: reg, studentName: trim(row.studentName || row.name), status: trim(row.status).toLowerCase() });
  });
  // also include roster students in before map for completeness
  (roster || []).forEach((stu) => {
    const reg = upper(stu.registerNumber);
    if (!reg) return;
    if (!beforeByReg.has(reg)) beforeByReg.set(reg, { registerNumber: reg, studentName: trim(stu.name), status: '' });
  });

  const originalAuthorized = Array.from(authorized).sort().map((reg) => {
    const b = beforeByReg.get(reg) || { registerNumber: reg, studentName: trim((rosterByReg.get(reg) || {}).name), status: '' };
    return { registerNumber: b.registerNumber, studentName: b.studentName || trim((rosterByReg.get(reg) || {}).name), status: b.status || '' };
  });
  const correctedAuthorized = normalizedEntries
    .map((e) => ({ registerNumber: e.registerNumber, studentName: trim((rosterByReg.get(e.registerNumber) || {}).name), status: e.status }))
    .sort(byRegisterNumber);

  // Merge: keep existing statuses for non-authorized students, override authorized ones.
  const requestedByReg = new Map(parseJsonArray(current.pendingAttendanceJson).map((e) => [upper(e.registerNumber), trim(e.status).toLowerCase()]));
  const merged = (roster || []).map((stu) => {
    const reg = upper(stu.registerNumber);
    const corrected = correctedAuthorized.find((e) => e.registerNumber === reg);
    const before = beforeByReg.get(reg);
    const beforeStatus = before && VALID_MARKS.includes(before.status) ? before.status : '';
    const requestedStatus = VALID_MARKS.includes(requestedByReg.get(reg) || '') ? requestedByReg.get(reg) : '';
    const safeStatus = corrected ? corrected.status : (beforeStatus || requestedStatus || null);
    return { registerNumber: reg, studentName: trim(stu.name), studentId: trim(stu.studentId), status: safeStatus };
  });
  const missing = merged.find((m) => !VALID_MARKS.includes(m.status));
  if (missing) {
    throw badRequest('Cannot apply correction because some existing attendance values are missing. Please contact HOD/Admin.', { students: missing.registerNumber });
  }

  const appliedAt = nowIso();
  const owner = faculty || { facultyId: approvedFacultyId, name: trim(current.correctionApprovedFacultyName) || trim(me.name) };
  await saveAttendance(current, merged, subject, owner, actor);

  const updated = await updateRecord(current, {
    submissionStatus: STATUS.CORRECTED,
    actualSubmissionTime: appliedAt,
    missedTimestamp: '',
    correctionDecisionReason: trim(current.correctionDecisionReason),
    correctionRemarks: trim(current.correctionRemarks || current.correctionDecisionReason),
    correctedBy: user.userId,
    correctedByName: user.name || trim(me.name) || user.email || '',
    correctedAt: appliedAt,
    originalAttendanceJson: JSON.stringify(originalAuthorized),
    correctedAttendanceJson: JSON.stringify(correctedAuthorized),
    correctionEditUsedAt: appliedAt,
    correctionApprovedFacultyId: approvedFacultyId,
    correctionApprovedFacultyName: trim(current.correctionApprovedFacultyName) || trim(me.name),
    updatedAt: appliedAt,
  }, actor);

  await recordAudit({
    record: updated,
    action: 'correction_applied',
    previousStatus: STATUS.CORRECTION_APPROVED,
    newStatus: STATUS.CORRECTED,
    user,
    reason: trim(current.correctionReason),
    detail: JSON.stringify({
      date: current.attendanceDate,
      period: current.periodNumber,
      subjectCode: current.subjectCode,
      section: current.section,
      approvedBy: current.correctionApprovedBy,
      approvedByName: current.correctionApprovedByName,
      approvedAt: current.correctionApprovedAt,
      facultyId: approvedFacultyId,
      facultyName: trim(current.correctionApprovedFacultyName) || trim(me.name),
      authorizedStudents: Array.from(authorized).sort(),
      originalAttendance: originalAuthorized,
      correctedAttendance: correctedAuthorized,
      appliedAt,
    }),
    actor,
  });

  const index = await loadNotificationIndex();
  const ctx = { users: await dataService.users().catch(() => []), faculty: await dataService.faculty().catch(() => []) };
  notifyRecord(index, updated, ctx, 'CORRECTION_APPLIED', 'Attendance correction applied', `Correction applied for ${updated.subjectCode} semester ${updated.semester} section ${updated.section} period ${updated.periodNumber} on ${updated.attendanceDate}. Temporary edit access has been revoked.`, 'info');
  await flushNotifications(index, actor);
  return { record: present(updated, new Date(), await settingsFor(updated.departmentId)), originalAttendance: originalAuthorized, correctedAttendance: correctedAuthorized };
};
const inScope = (record, user, departmentId) => {
  const dept = trim(departmentId);
  if (dept && trim(record.departmentId) && trim(record.departmentId) !== dept) return false;
  return true;
};

const facultyMatches = (record, me) => {
  if (!me) return false;
  if (record.facultyId && trim(record.facultyId) === trim(me.facultyId)) return true;
  if (record.facultyName && trim(record.facultyName).toLowerCase() === trim(me.name).toLowerCase()) return true;
  return false;
};

const subjectKey = (row) => `${numeric(row.semester)}|${upper(row.subjectCode)}`;

const facultyScopeFor = async (me) => {
  if (!me) return new Set();
  const allocations = await allocationsFor(me).catch(() => []);
  return new Set(allocations.map(subjectKey));
};

const queryRecords = async (user, query = {}) => {
  const departmentId = user.role === 'admin' ? trim(query.departmentId) : user.departmentId || SINGLE_DEPARTMENT.departmentId;
  const sessionsPromise = typeof dataService.attendanceSessions === 'function'
    ? dataService.attendanceSessions().catch(() => [])
    : Promise.resolve([]);
  const attendancePromise = typeof dataService.attendance === 'function'
    ? dataService.attendance().catch(() => [])
    : Promise.resolve([]);
  const alterationsPromise = typeof dataService.staffPeriodAlterations === 'function'
    ? dataService.staffPeriodAlterations().catch(() => [])
    : Promise.resolve([]);
  const [settings, rows, me, sessions, attendance, alterations] = await Promise.all([
    settingsFor(departmentId),
    dataService.facultyPeriodAttendance(),
    user.role === 'faculty' ? resolveFacultyRow(user) : Promise.resolve(null),
    sessionsPromise,
    attendancePromise,
    alterationsPromise,
  ]);
  const now = new Date();
  const allocated = user.role === 'faculty' ? await facultyScopeFor(me) : new Set();
  let records = rows.map(normalizeRecord).filter((row) => inScope(row, user, departmentId));
  if (user.role === 'faculty') records = records.filter((row) => facultyMatches(row, me) || allocated.has(subjectKey(row)));
  const summaryIndex = buildAttendanceSummaryIndex(sessions, attendance);

  const date = trim(query.date);
  const startDate = trim(query.startDate || query.from);
  const endDate = trim(query.endDate || query.to);
  const status = upper(query.status || query.submissionStatus);
  const missedOnly = trim(query.missedOnly).toLowerCase() === 'true' || upper(query.status) === STATUS.MISSED;
  const day = trim(query.day);

  let result = records.map((row) =>
    withAttendanceSummary(withAlteration(present(row, now, settings), alterations), summaryIndex)
  );
  if (date) result = result.filter((row) => row.attendanceDate === date);
  if (startDate) result = result.filter((row) => row.attendanceDate >= startDate);
  if (endDate) result = result.filter((row) => row.attendanceDate <= endDate);
  if (day) result = result.filter((row) => String(row.day || '').toLowerCase() === day.toLowerCase());
  if (status) result = result.filter((row) => row.submissionStatus === status);
  if (missedOnly && !status) result = result.filter((row) => row.submissionStatus === STATUS.MISSED);
  if (query.facultyId) result = result.filter((row) => trim(row.facultyId) === trim(query.facultyId));
  if (query.subjectCode) result = result.filter((row) => upper(row.subjectCode) === upper(query.subjectCode));
  if (query.subjectName) result = result.filter((row) => trim(row.subjectName).toLowerCase().includes(trim(query.subjectName).toLowerCase()));
  if (query.semester) result = result.filter((row) => numeric(row.semester) === numeric(query.semester));
  if (query.section) result = result.filter((row) => sectionOf(row.section) === sectionOf(query.section));
  if (query.periodNumber) result = result.filter((row) => numeric(row.periodNumber) === numeric(query.periodNumber));
  if (query.search) {
    result = result.filter((row) => dataService.matchesSearch(row, query.search, ['facultyName', 'facultyId', 'subjectCode', 'subjectName', 'section', 'attendanceDate', 'submissionStatus', 'day', 'recordId']));
  }

  result.sort((a, b) => {
    const dateCompare = String(b.attendanceDate).localeCompare(String(a.attendanceDate));
    if (dateCompare) return dateCompare;
    const periodCompare = numeric(a.periodNumber) - numeric(b.periodNumber);
    if (periodCompare) return periodCompare;
    return String(a.subjectCode).localeCompare(String(b.subjectCode)) || String(a.section).localeCompare(String(b.section));
  });

  return { rows: result, settings, me, now, departmentId, sessions, attendance };
};

const listRecords = async (user, query) => {
  const { rows, settings } = await queryRecords(user, query);
  const summary = summarize(rows);
  const { rows: pageRows, pagination } = dataService.paginate(rows, query.page, query.limit || 50);
  return { rows: pageRows, pagination, settings, summary };
};

/**
 * HOD/Admin view of the automatic period-notification history. The
 * Notifications sheet is the delivery log, so this deliberately reads the same
 * rows the faculty notification centre sees instead of rebuilding a second
 * history from the attendance record.
 */
const notificationMonitoring = async (user, query = {}) => {
  if (!isManager(user)) throw forbidden('Only the HOD or an admin can monitor period notifications.');
  const role = trim(user.role).toLowerCase();
  const departmentId = role === 'admin'
    ? trim(query.departmentId)
    : trim(user.departmentId) || SINGLE_DEPARTMENT.departmentId;
  const [rows, periodRows] = await Promise.all([
    dataService.notifications().catch(() => []),
    dataService.facultyPeriodAttendance().catch(() => []),
  ]);
  const records = new Map((periodRows || []).map((row) => [trim(row.recordId), normalizeRecord(row)]));
  const from = trim(query.from || query.startDate);
  const to = trim(query.to || query.endDate);
  const facultyId = trim(query.facultyId);
  const subjectCode = upper(query.subjectCode);
  const subjectName = trim(query.subjectName).toLowerCase();
  const periodNumber = trim(query.periodNumber);
  const semester = trim(query.semester);
  const section = sectionOf(query.section);
  const stage = trim(query.notificationStage ?? query.stage);
  const search = trim(query.search).toLowerCase();
  const notificationStatus = trim(query.notificationStatus || query.readStatus).toLowerCase();
  const attendanceStatus = upper(query.status);

  const enriched = (rows || [])
    .filter((row) => String(row.entityType || '') === 'faculty_period_attendance' || /^(PERIOD_REMINDER_|MISSED|DEADLINE_|WINDOW_|CORRECTION_|SUBMITTED)/.test(String(row.eventType || '')))
    .map((row) => {
      const record = records.get(trim(row.recordId || row.relatedRecordId));
      const date = trim(row.notificationDate) || trim(record && record.attendanceDate) || trim(row.createdAt).slice(0, 10);
      return {
        ...row,
        recordId: trim(row.recordId || row.relatedRecordId),
        notificationDate: date,
        facultyId: trim(row.facultyId) || trim(record && record.facultyId),
        facultyName: trim(row.facultyName) || trim(record && record.facultyName),
        subjectCode: upper(row.subjectCode) || upper(record && record.subjectCode),
        subjectName: trim(row.subjectName) || trim(record && record.subjectName),
        semester: numeric(row.semester || (record && record.semester)),
        section: sectionOf(row.section || (record && record.section)),
        periodNumber: numeric(row.periodNumber || (record && record.periodNumber)),
        notificationStage: trim(row.notificationStage),
        notificationStatus: toBool(row.isRead) ? 'READ' : 'UNREAD',
        deliveryStatus: trim(row.deliveryStatus) || 'IN_APP',
        attendanceStatus: record ? statusFor(record, new Date()) : '',
        departmentId: trim(row.departmentId) || (record ? trim(record.departmentId) : ''),
      };
    })
    .filter((row) => {
      if (departmentId && trim(row.departmentId) && trim(row.departmentId) !== departmentId) return false;
      if (facultyId && row.facultyId !== facultyId) return false;
      if (subjectCode && row.subjectCode !== subjectCode) return false;
      if (subjectName && !row.subjectName.toLowerCase().includes(subjectName)) return false;
      if (periodNumber && String(row.periodNumber) !== periodNumber) return false;
      if (semester && String(row.semester) !== semester) return false;
      if (query.section && row.section !== section) return false;
      if (stage && row.notificationStage !== stage) return false;
      if (attendanceStatus && row.attendanceStatus !== attendanceStatus) return false;
      if (from && row.notificationDate && row.notificationDate < from) return false;
      if (to && row.notificationDate && row.notificationDate > to) return false;
      if (notificationStatus === 'unread' && row.notificationStatus !== 'UNREAD') return false;
      if (notificationStatus === 'read' && row.notificationStatus !== 'READ') return false;
      if (search) {
        const haystack = [
          row.facultyName, row.facultyId, row.subjectCode, row.subjectName,
          row.recordId, row.eventType, row.notificationStage, row.attendanceStatus,
        ].map((value) => String(value || '').toLowerCase()).join(' ');
        if (!haystack.includes(search)) return false;
      }
      return true;
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

  const summary = {
    total: enriched.length,
    unread: enriched.filter((row) => row.notificationStatus === 'UNREAD').length,
    read: enriched.filter((row) => row.notificationStatus === 'READ').length,
    reminders: enriched.filter((row) => String(row.eventType || '').startsWith('PERIOD_REMINDER_')).length,
  };
  const { rows: pageRows, pagination } = dataService.paginate(enriched, query.page, query.limit || 50);
  return { rows: pageRows, pagination, summary };
};

const summarize = (rows) => {
  const summary = { total: rows.length };
  Object.values(STATUS).forEach((status) => {
    summary[status] = rows.filter((row) => row.submissionStatus === status).length;
  });
  return summary;
};

const todayFor = async (user, actor) => {
  const now = new Date();
  const today = istParts(now).date;
  const departmentId = user.role === 'admin' ? SINGLE_DEPARTMENT.departmentId : user.departmentId || SINGLE_DEPARTMENT.departmentId;
  const settings = await settingsFor(departmentId);
  const ctx = await loadContext();
  await ensureDateRecords(today, ctx, settings, actor, now);
  const me = user.role === 'faculty' ? await resolveFacultyRow(user) : null;
  const allocated = user.role === 'faculty' ? await facultyScopeFor(me) : new Set();
  const summaryIndex = buildAttendanceSummaryIndex(ctx.sessions, ctx.attendance);
  let rows = ctx.records
    .filter((row) => row.attendanceDate === today)
    .map((row) => withAttendanceSummary(withAlteration(present(row, now, settings), ctx.alterations), summaryIndex));
  if (user.role === 'faculty') rows = rows.filter((row) => facultyMatches(row, me) || allocated.has(subjectKey(row)));
  rows.sort((a, b) => numeric(a.periodNumber) - numeric(b.periodNumber) || String(a.subjectCode).localeCompare(String(b.subjectCode)));
  return { date: today, serverTime: now.toISOString(), timezone: TZ, settings, rows, summary: summarize(rows) };
};

const missedFor = async (user, query = {}) => {
  const merged = { ...query, status: query.status || STATUS.MISSED };
  return listRecords(user, merged);
};

const exportRows = async (user, query = {}) => {
  const { rows } = await queryRecords(user, query);
  return rows;
};

/**
 * Student-level export used by the Excel/Google Sheets friendly CSV download.
 * Every row repeats the full period header (including Attendance Record ID and
 * Day) so the file is self-describing even when opened as a flat sheet.
 */
const exportStudentRows = async (user, query = {}) => {
  const { rows } = await queryRecords(user, query);
  const attendancePromise = typeof dataService.attendance === 'function'
    ? dataService.attendance().catch(() => [])
    : Promise.resolve([]);
  const [students, sessions, attendance] = await Promise.all([
    dataService.students().catch(() => []),
    dataService.attendanceSessions().catch(() => []),
    attendancePromise,
  ]);
  const output = [];
  rows.forEach((record) => {
    const session = sessions.find((row) => sessionKeyOf(row) === sessionKeyOf(record)) || null;
    const roster = rosterForRecord(record, students);
    const savedRows = savedRowsForRecord(record, attendance, session);
    const studentList = studentListForRecord(record, roster, savedRows);
    studentList.forEach((student) => {
      output.push({
        attendanceRecordId: record.recordId,
        attendanceDate: record.attendanceDate,
        day: record.day || dayFor(record.attendanceDate),
        periodNumber: record.periodNumber,
        facultyId: record.facultyId,
        facultyName: record.facultyName,
        subjectCode: record.subjectCode,
        subjectName: record.subjectName,
        semester: record.semester,
        section: record.section,
        submissionStatus: record.submissionStatus,
        correctionStatus: correctionLabel(record),
        actualSubmissionTime: record.actualSubmissionTime,
        submissionDeadline: record.submissionDeadline,
        registerNumber: student.registerNumber,
        studentName: student.studentName,
        studentStatus: student.status,
      });
    });
  });
  return output;
};

const reconcile = async (options = {}) => {
  const actor = options.actor || { userId: 'SYSTEM', role: 'admin', departmentId: '' };
  const departmentId = trim(options.departmentId) || SINGLE_DEPARTMENT.departmentId;
  const settings = await settingsFor(departmentId);
  const now = new Date();
  const today = istParts(now).date;
  const lookback = Math.max(1, numeric(options.lookbackDays, settings.lookbackDays));
  const ctx = await loadContext();
  const oldStatus = new Map(ctx.records.map((row) => [row.recordId, row.submissionStatus]));

  let created = 0;
  let patched = 0;
  const createdRecords = [];
  for (let offset = lookback - 1; offset >= 0; offset -= 1) {
    const date = shiftDate(today, -offset);
    const result = await ensureDateRecords(date, ctx, settings, actor, now);
    created += result.created.length;
    patched += result.updated;
    createdRecords.push(...result.created);
  }

  const updates = [];
  const audits = [];
  const index = options.notify === false ? null : await loadNotificationIndex();
  const missedEvents = [];

  ctx.records.forEach((record) => {
    if (trim(record.departmentId) && trim(record.departmentId) !== departmentId) return;
    if (record.attendanceDate < shiftDate(today, -lookback) || record.attendanceDate > today) return;
    const current = upper(record.submissionStatus);
    const previous = oldStatus.get(record.recordId) || current;

    if (current === STATUS.SUBMITTED || current === STATUS.CORRECTED || current === STATUS.CORRECTION_PENDING) return;

    const slot = ctx.timetable.find((row) => trim(row.timetableId) === record.timetableId);
    if (slot && isCancelled(slot)) {
      if (current !== STATUS.CANCELLED) {
        updates.push({ id: record.recordId, record: { submissionStatus: STATUS.CANCELLED, updatedAt: now.toISOString() } });
        audits.push({ record, action: 'cancelled', previousStatus: current, newStatus: STATUS.CANCELLED, reason: 'Timetable slot is inactive' });
      }
      return;
    }

    const deadline = deadlineOf(record, settings);
    if (!deadline) return;

    if (current !== STATUS.SUBMITTED && current !== STATUS.CORRECTED) {
      const evidence = sessionEvidence(record, ctx);
      if (evidence) {
        const submittedAt = trim(evidence.updatedAt) || trim(evidence.createdAt) || now.toISOString();
        updates.push({ id: record.recordId, record: { submissionStatus: STATUS.SUBMITTED, actualSubmissionTime: submittedAt, missedTimestamp: '', updatedAt: now.toISOString() } });
        audits.push({ record, action: 'recovered_submission', previousStatus: current, newStatus: STATUS.SUBMITTED, reason: 'Attendance session already exists' });
        return;
      }
    }

    const next = statusFor(record, now, settings);
    if (next === current) return;
    if (next === STATUS.MISSED) {
      const missedAt = now.toISOString();
      updates.push({ id: record.recordId, record: { submissionStatus: STATUS.MISSED, missedTimestamp: record.missedTimestamp || missedAt, updatedAt: missedAt } });
      audits.push({ record, action: 'missed', previousStatus: current, newStatus: STATUS.MISSED, reason: 'Deadline passed' });
      if (deadline.getTime() >= now.getTime() - 86400000) missedEvents.push({ record, previous });
      return;
    }
    updates.push({ id: record.recordId, record: { submissionStatus: next, updatedAt: now.toISOString() } });
  });

  if (updates.length) {
    await appsScript.post('bulk_update_faculty_period_attendance', { records: updates }, actor);
    cacheEpoch.bump();
  }
  if (audits.length) {
    const rows = audits.map((item) => ({
      logId: `FAL-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1296).toString(36).toUpperCase()}`,
      recordId: item.record.recordId,
      action: item.action,
      previousStatus: item.previousStatus || '',
      newStatus: item.newStatus,
      performedBy: 'SYSTEM',
      performedByName: 'Deadline monitor',
      performedByRole: 'system',
      reason: item.reason,
      departmentId: item.record.departmentId || departmentId,
      departmentCode: item.record.departmentCode || SINGLE_DEPARTMENT.departmentCode,
      timestamp: now.toISOString(),
    }));
    await appsScript.post('create_attendance_audit_logs', { records: rows }, actor);
  }

  if (updates.length) {
    const patchById = new Map(updates.map((item) => [item.id, item.record]));
    ctx.records = ctx.records.map((row) => (patchById.has(row.recordId) ? normalizeRecord({ ...row, ...patchById.get(row.recordId) }) : row));
  }

  let notifications = 0;
  if (index) {
    const todayRows = ctx.records.filter((row) => row.attendanceDate === today);
    todayRows.forEach((record) => {
      if (trim(record.departmentId) && trim(record.departmentId) !== departmentId) return;
      const status = statusFor(record, now, settings);
      const start = startFor(record);
      const deadline = deadlineOf(record, settings);
      if (!start || !deadline) return;
      const reminderMs = settings.reminderMinutes * 60000;
      if (settings.notificationsEnabled) {
        const classLine = [
          record.facultyName,
          `${record.subjectCode}${record.subjectName ? ` - ${record.subjectName}` : ''}`,
          `Semester ${record.semester}`,
          `Section ${record.section}`,
          `Period ${record.periodNumber}`,
          `${record.scheduledStartTime}-${record.scheduledEndTime}`,
          record.classroom ? `Room ${record.classroom}` : '',
        ].filter(Boolean).join(' | ');
        parseLeadTimes(settings.notificationLeadTimes).forEach((stage) => {
          const stageStart = start.getTime() - stage * 60000;
          const due = stage > 0
            ? status === STATUS.UPCOMING && now.getTime() >= stageStart && now.getTime() < start.getTime()
            : status === STATUS.OPEN && now.getTime() >= start.getTime() && now.getTime() <= deadline.getTime();
          if (!due) return;
          const eventType = `PERIOD_REMINDER_${stage}`;
          const title = stage > 0 ? 'Upcoming Class Reminder' : 'Class Starts Now - Mark Attendance';
          const message = stage > 0
            ? `${classLine}. Class starts in ${stage} minute(s). Open period attendance and mark the register.`
            : `${classLine}. Attendance is due by ${istLabel(deadline.toISOString())}. Open period attendance now.`;
          notifyRecord(index, record, ctx, eventType, title, message, 'info', stage);
        });
      }
      if (status === STATUS.OPEN && deadline.getTime() - now.getTime() <= reminderMs && deadline.getTime() > now.getTime()) {
        notifyRecord(index, record, ctx, 'DEADLINE_APPROACHING', 'Attendance deadline approaching', `${record.subjectCode} semester ${record.semester} section ${record.section} period ${record.periodNumber} is due by ${istLabel(deadline.toISOString())}.`, 'warning');
      }
    });
    missedEvents.forEach(({ record }) => {
      notifyRecord(index, record, ctx, 'MISSED', 'Attendance marked missed', `${record.subjectCode} semester ${record.semester} section ${record.section} period ${record.periodNumber} on ${record.attendanceDate} was not submitted by the deadline.`, 'warning');
    });
    createdRecords.forEach((record) => {
      if (record.submissionStatus !== STATUS.MISSED) return;
      const deadline = deadlineOf(record, settings);
      if (deadline && deadline.getTime() < now.getTime() - 86400000) return;
      notifyRecord(index, record, ctx, 'MISSED', 'Attendance marked missed', `${record.subjectCode} semester ${record.semester} section ${record.section} period ${record.periodNumber} on ${record.attendanceDate} was not submitted by the deadline.`, 'warning');
    });
    notifications = await flushNotifications(index, actor);
  }

  return {
    success: true,
    checkedAt: now.toISOString(),
    dates: lookback,
    created,
    patched,
    updated: updates.length,
    audits: audits.length,
    notifications,
    missed: updates.filter((item) => item.record.submissionStatus === STATUS.MISSED).length,
    settings,
  };
};

module.exports = {
  STATUS,
  DEFAULT_SETTINGS,
  DEFAULT_LEAD_TIMES,
  parseLeadTimes,
  TZ,
  istParts,
  istAt,
  istLabel,
  deadlineFor,
  deadlineOf,
  statusFor,
  present,
  dayFor,
  correctionLabel,
  normalizeRecord,
  recordIdFor,
  settingsFor,
  saveSettings,
  createPeriod,
  updatePeriod,
  cancelPeriod,
  deletePeriod,
  findRecord,
  submitPeriod,
  requestCorrection,
  decideCorrection,
  applyApprovedCorrection,
  queryRecords,
  listRecords,
  notificationMonitoring,
  todayFor,
  missedFor,
  exportRows,
  exportStudentRows,
  detailFor,
  sessionForRecord,
  summarize,
  reconcile,
  loadContext,
  ensureDateRecords,
  persistMissedIfNeeded,
};
