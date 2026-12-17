const crypto = require('crypto');
const dataService = require('./dataService');
const appsScript = require('./appsScriptClient');
const periodService = require('./periodAttendanceService');
const { SINGLE_DEPARTMENT } = require('../config/department');
const { ApiError, badRequest, forbidden, notFound } = require('../middleware/error');
const { timetableConflicts } = require('../utils/timetableConflicts');
const { normalizeAlteration, isApproved, coversDate } = require('../utils/periodAlterations');

const TYPES = new Set(['TEMPORARY', 'SUBSTITUTION', 'PERMANENT', 'EXCHANGE']);
const TERMINAL_STATUSES = new Set(['SUBMITTED', 'CORRECTED', 'CORRECTION_PENDING', 'CANCELLED', 'MISSED']);
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const trim = (value) => String(value === null || value === undefined ? '' : value).trim();
const upper = (value) => trim(value).toUpperCase();
const numeric = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const sectionOf = (value) => upper(value) || 'A';
const nowIso = () => new Date().toISOString();
const conflict = (message) => new ApiError(409, message);
const isManager = (user) => ['hod', 'admin'].includes(trim(user && user.role).toLowerCase());

const newId = () =>
  `SPA-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

const dayForDate = (date) => periodService.dayFor(date);

const assertManager = (user) => {
  if (!isManager(user)) throw forbidden('Only the HOD or an admin can alter staff periods.');
};

const inScope = (user, row) => {
  if (user.role === 'admin') return true;
  const own = trim(user.departmentId) || SINGLE_DEPARTMENT.departmentId;
  const rowDept = trim(row.departmentId) || SINGLE_DEPARTMENT.departmentId;
  return own === rowDept;
};

/** Faculty accounts may not carry facultyId on older Users rows; resolve by email. */
const facultyIdentityFor = async (user) => {
  const direct = trim(user && user.facultyId);
  if (direct) return direct;
  const email = trim(user && user.email).toLowerCase();
  if (!email) return '';
  const faculty = await dataService.faculty().catch(() => []);
  const match = (faculty || []).find((row) => trim(row.email).toLowerCase() === email);
  return match ? trim(match.facultyId) : '';
};

const resolveFaculty = (row, faculties, allocations) => {
  let id = trim(row.facultyId);
  let person = id ? faculties.find((f) => trim(f.facultyId) === id) : null;
  if (!person && !id) {
    const allocation = (allocations || []).find(
      (a) =>
        upper(a.subjectCode) === upper(row.subjectCode) &&
        numeric(a.semester) === numeric(row.semester) &&
        trim(a.status || 'active').toLowerCase() === 'active' &&
        trim(a.facultyId)
    );
    if (allocation) {
      id = trim(allocation.facultyId);
      person = faculties.find((f) => trim(f.facultyId) === id) || null;
    }
  }
  if (!person && trim(row.facultyName)) {
    person = faculties.find((f) => trim(f.name).toLowerCase() === trim(row.facultyName).toLowerCase()) || null;
    id = person ? trim(person.facultyId) : id;
  }
  return {
    facultyId: id,
    facultyName: person ? trim(person.name) : trim(row.facultyName),
    email: person ? trim(person.email).toLowerCase() : '',
  };
};

const allocationFor = (allocations, facultyId, subjectCode, semester) =>
  (allocations || []).find(
    (row) =>
      trim(row.facultyId) === trim(facultyId) &&
      upper(row.subjectCode) === upper(subjectCode) &&
      numeric(row.semester) === numeric(semester) &&
      trim(row.status || 'active').toLowerCase() === 'active'
  ) || null;

const uniqueDay = (value) => {
  const match = DAYS.find((day) => day.toLowerCase() === trim(value).toLowerCase());
  return match || trim(value);
};

const validateDate = (value) => {
  const date = trim(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !periodService.istAt(date, '12:00')) {
    throw badRequest('Select a valid date.', { date: 'Use YYYY-MM-DD' });
  }
  return date;
};

const targetFieldsFrom = (input, original, subject, faculty) => {
  const newSubjectCode = upper(input.newSubjectCode || input.replacementSubjectCode) || upper(original.subjectCode);
  const newSemester = numeric(input.newSemester || input.replacementSemester, numeric(original.semester));
  return {
    day: uniqueDay(input.newDay || input.replacementDay || original.day),
    periodNumber: numeric(input.newPeriodNumber || input.replacementPeriodNumber, numeric(original.periodNumber)),
    startTime: trim(input.newStartTime || input.replacementStartTime) || trim(original.startTime),
    endTime: trim(input.newEndTime || input.replacementEndTime) || trim(original.endTime),
    subjectCode: newSubjectCode,
    subjectName: trim(input.newSubjectName || input.replacementSubjectName) || trim(subject ? subject.subjectName : original.subjectName),
    semester: newSemester,
    section: sectionOf(input.newSection || input.replacementSection || original.section),
    facultyId: trim(faculty.facultyId),
    facultyName: trim(faculty.facultyName),
  };
};

const slotChanged = (original, target) =>
  ['day', 'periodNumber', 'startTime', 'endTime', 'subjectCode', 'semester', 'section', 'facultyId'].some(
    (key) => String(original[key] ?? '') !== String(target[key] ?? '')
  );

const createRecord = async (record, actor) => {
  const result = await appsScript.post('create_staff_period_alteration', { record }, actor);
  return normalizeAlteration((result && result.data) || record);
};

const writeAudit = async ({ entity, action, user, detail }) => {
  try {
    await appsScript.post('audit_log', {
      record: {
        action,
        resource: 'StaffPeriodAlteration',
        recordId: entity.alterationId || '',
        performedBy: user.userId,
        performedByName: user.name || user.email || '',
        performedByRole: user.role,
        departmentId: entity.departmentId || SINGLE_DEPARTMENT.departmentId,
        detail: JSON.stringify(detail || {}),
      },
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[audit] failed to write staff period alteration log', error.message);
  }
};

const recipientsFor = (facultyId, facultyName, facultyRows, users) => {
  const person = facultyRows.find((row) => trim(row.facultyId) === trim(facultyId));
  const email = person ? trim(person.email).toLowerCase() : '';
  return (users || []).filter((user) => {
    if (trim(user.status || 'active').toLowerCase() !== 'active') return false;
    if (trim(user.role).toLowerCase() !== 'faculty') return false;
    if (facultyId && trim(user.facultyId) === trim(facultyId)) return true;
    if (email && trim(user.email).toLowerCase() === email) return true;
    if (!facultyId && facultyName && trim(user.name).toLowerCase() === trim(facultyName).toLowerCase()) return true;
    return false;
  });
};

const notificationFor = (alteration, recipient, title, message, eventType) => ({
  userId: recipient.userId,
  title,
  message,
  type: eventType === 'PERIOD_EXCHANGED' ? 'warning' : 'info',
  isRead: false,
  readAt: '',
  createdAt: nowIso(),
  link: '/faculty/period-attendance',
  entityType: 'staff_period_alteration',
  entityId: `${alteration.alterationId}::${eventType}`,
  recipientRole: 'faculty',
  eventType,
  relatedRecordId: alteration.alterationId,
  readStatus: 'UNREAD',
});

const notifyAlteration = async ({ alterations, originalFaculty, replacementFaculty, user, actor }) => {
  const [facultyRows, users] = await Promise.all([dataService.faculty(), dataService.users().catch(() => [])]);
  const notifications = [];
  const seen = new Set();

  const push = (faculty, title, message, eventType) => {
    recipientsFor(faculty.facultyId, faculty.facultyName, facultyRows, users).forEach((recipient) => {
      const key = `${recipient.userId}|${eventType}`;
      if (seen.has(key)) return;
      seen.add(key);
      notifications.push(
        notificationFor(alterations[0], recipient, title, message, eventType)
      );
    });
  };

  const first = alterations[0];
  if (first.alterationType === 'EXCHANGE') {
    const message =
      `${first.subjectCode} ${first.subjectName || ''} period exchange is approved for ${dayForDate(first.originalDate)} ${first.originalDate}. ` +
      `Your period moves from ${first.originalStartTime}-${first.originalEndTime} to ${first.newStartTime}-${first.newEndTime}. ` +
      `Reason: ${first.reason}. Authorized by ${first.alteredByName || user.name || 'the department'}.`;
    if (originalFaculty) push(originalFaculty, 'Period exchange approved', message, 'PERIOD_EXCHANGED');
    if (replacementFaculty) push(replacementFaculty, 'Period exchange approved', message, 'PERIOD_EXCHANGED');
  } else {
    const message =
      `${first.subjectCode} - ${first.subjectName || 'Subject'}: ${first.originalDay} ${first.originalDate}, ` +
      `Period ${first.originalPeriodNumber} (${first.originalStartTime}-${first.originalEndTime}) is now ` +
      `${first.newDay} ${first.newDate}, Period ${first.newPeriodNumber} (${first.newStartTime}-${first.newEndTime}). ` +
      `Replacement: ${first.replacementFacultyName || first.replacementFacultyId}. Reason: ${first.reason}. ` +
      `Authorized by ${first.alteredByName || user.name || 'the department'}.`;
    if (originalFaculty) {
      push(
        originalFaculty,
        'Your period was altered',
        `Your assignment has changed. ${message}`,
        'PERIOD_ALTERED'
      );
    }
    if (replacementFaculty) {
      push(
        replacementFaculty,
        'New period assigned',
        `You have been assigned an altered period. ${message}`,
        'PERIOD_ASSIGNED'
      );
    }
  }

  if (notifications.length) {
    await appsScript.post('create_notifications', { records: notifications }, actor);
  }
  return notifications.length;
};

const syncAttendance = async ({ recordsToPatch, target, date, permanent, actor, settings }) => {
  const rows = await dataService.facultyPeriodAttendance();
  const updates = [];
  (rows || []).forEach((row) => {
    if (!recordsToPatch.includes(trim(row.timetableId))) return;
    const attendanceDate = trim(row.attendanceDate).slice(0, 10);
    if (permanent ? attendanceDate < date : attendanceDate !== date) return;
    const status = upper(row.submissionStatus);
    if (TERMINAL_STATUSES.has(status)) return;
    const patch = {
      facultyId: target.facultyId,
      facultyName: target.facultyName,
      subjectCode: target.subjectCode,
      subjectName: target.subjectName,
      semester: target.semester,
      section: target.section,
      periodNumber: target.periodNumber,
      scheduledStartTime: target.startTime,
      scheduledEndTime: target.endTime,
      submissionDeadline: periodService.deadlineFor(attendanceDate, target.endTime, settings),
      updatedAt: nowIso(),
    };
    if (status === 'UPCOMING' || status === 'OPEN' || !status) {
      patch.submissionStatus = periodService.statusFor({ ...row, ...patch, submissionStatus: '' }, new Date(), settings);
    }
    updates.push({ id: trim(row.recordId), record: patch });
  });
  if (updates.length) {
    await appsScript.post('bulk_update_faculty_period_attendance', { records: updates }, actor);
  }
  return updates.length;
};

const updateTimetable = async (id, record, actor) => {
  const payload = { id, record };
  try {
    return await appsScript.post('update_timetable_entry', payload, actor);
  } catch (error) {
    if (!/Unknown (?:GET|POST) action/.test(String(error && error.message))) throw error;
    return appsScript.post('update_timetable', payload, actor);
  }
};

const baseRecordFor = ({ original, target, user, type, date }) => ({
  alterationStatus: 'APPROVED',
  alterationType: type,
  originalTimetableId: trim(original.timetableId),
  originalAllocationId: '',
  replacementAllocationId: '',
  originalFacultyId: trim(original.facultyId),
  originalFacultyName: trim(original.facultyName),
  replacementFacultyId: trim(target.facultyId),
  replacementFacultyName: trim(target.facultyName),
  subjectId: trim(original.subjectId),
  subjectCode: upper(original.subjectCode),
  subjectName: trim(original.subjectName),
  newSubjectCode: upper(target.subjectCode),
  newSubjectName: trim(target.subjectName),
  semester: numeric(original.semester),
  section: sectionOf(original.section),
  newSemester: numeric(target.semester),
  newSection: sectionOf(target.section),
  originalDay: trim(original.day),
  originalPeriodNumber: numeric(original.periodNumber),
  originalDate: date,
  originalStartTime: trim(original.startTime),
  originalEndTime: trim(original.endTime),
  newDay: trim(target.day),
  newPeriodNumber: numeric(target.periodNumber),
  newDate: date,
  newStartTime: trim(target.startTime),
  newEndTime: trim(target.endTime),
  reason: '',
  alteredBy: user.userId,
  alteredByName: user.name || user.email || '',
  alteredByRole: user.role,
  approvedBy: user.userId,
  approvedByName: user.name || user.email || '',
  approvedAt: nowIso(),
  departmentId: SINGLE_DEPARTMENT.departmentId,
  departmentName: SINGLE_DEPARTMENT.departmentName,
  createdAt: nowIso(),
  updatedAt: nowIso(),
});

const loadInputs = async () => {
  const [timetable, subjects, faculty, allocations, alterations] = await Promise.all([
    dataService.timetable(),
    dataService.subjects(),
    dataService.faculty(),
    dataService.subjectAllocations(),
    dataService.staffPeriodAlterations().catch(() => []),
  ]);
  return { timetable, subjects, faculty, allocations, alterations };
};

const ensureNoDuplicate = (alterations, timetableId, date, type) => {
  const duplicate = (alterations || [])
    .map(normalizeAlteration)
    .find(
      (row) =>
        isApproved(row) &&
        row.originalTimetableId === trim(timetableId) &&
        (row.alterationType === 'PERMANENT' || type === 'PERMANENT' || coversDate(row, date))
    );
  if (duplicate) {
    throw conflict('An approved alteration already exists for this period. Review the alteration history before creating another.');
  }
};

const createSingleAlteration = async ({ input, user, actor, type, date, loaded }) => {
  const { timetable, subjects, faculty, allocations, alterations } = loaded;
  const original = timetable.find((row) => trim(row.timetableId) === trim(input.originalTimetableId || input.timetableId));
  if (!original) throw notFound('The selected timetable period was not found.');
  if (!inScope(user, original)) throw forbidden('That timetable period belongs to another department.');
  ensureNoDuplicate(alterations, original.timetableId, date, type);

  const originalFaculty = resolveFaculty(original, faculty, allocations);
  const replacementId = trim(input.replacementFacultyId);
  if (!replacementId) throw badRequest('Select a replacement faculty member.', { replacementFacultyId: 'Required' });
  const replacement = faculty.find((row) => trim(row.facultyId) === replacementId);
  if (!replacement) throw badRequest('The replacement faculty member does not exist.', { replacementFacultyId: 'Unknown faculty' });
  if (trim(replacement.status || 'active').toLowerCase() !== 'active') {
    throw badRequest('The replacement faculty member is not active.', { replacementFacultyId: 'Inactive faculty' });
  }
  if (trim(replacement.departmentId) && trim(replacement.departmentId) !== SINGLE_DEPARTMENT.departmentId) {
    throw forbidden('The replacement faculty member belongs to another department.');
  }

  const target = targetFieldsFrom(input, original, null, {
    facultyId: replacement.facultyId,
    facultyName: replacement.name,
  });
  const subject = subjects.find(
    (row) =>
      upper(row.subjectCode) === target.subjectCode &&
      numeric(row.semester) === target.semester &&
      (!trim(row.departmentId) || trim(row.departmentId) === SINGLE_DEPARTMENT.departmentId)
  );
  if (!subject) {
    throw badRequest('The selected subject does not exist for that semester.', { newSubjectCode: 'Unknown subject' });
  }
  target.subjectName = trim(subject.subjectName) || target.subjectName;

  if (type === 'TEMPORARY' && target.day !== uniqueDay(original.day)) {
    throw badRequest('A temporary alteration must stay on the same weekday. Use a permanent alteration to move the class to another day.', {
      newDay: 'Temporary changes must keep the original weekday',
    });
  }
  if (type === 'TEMPORARY' && trim(replacementId) === originalFaculty.facultyId && !slotChanged(original, target)) {
    throw badRequest('Select a different faculty member or change the period details.');
  }
  if (!slotChanged(original, target)) {
    throw badRequest('The alteration does not change any period details.');
  }

  const targetEntry = {
    ...original,
    ...target,
    facultyId: replacement.facultyId,
    facultyName: replacement.name,
    departmentId: SINGLE_DEPARTMENT.departmentId,
  };
  const conflicts = timetableConflicts({
    entry: targetEntry,
    excludeId: trim(original.timetableId),
    rows: timetable,
    subjects,
    faculties: faculty,
    allocations,
  });
  if (conflicts.length) throw conflict(conflicts.join(' '));

  const record = baseRecordFor({ original, target, user, type, date });
  record.originalAllocationId = trim(
    (allocationFor(allocations, originalFaculty.facultyId, original.subjectCode, original.semester) || {}).allocationId
  );
  record.replacementAllocationId = trim(
    (allocationFor(allocations, replacement.facultyId, target.subjectCode, target.semester) || {}).allocationId
  );
  record.reason = trim(input.reason);
  if (!record.reason || record.reason.length < 3) {
    throw badRequest('A reason is required.', { reason: 'Explain why the period is being altered' });
  }

  if (type === 'PERMANENT') {
    await updateTimetable(
      original.timetableId,
      {
        day: target.day,
        startTime: target.startTime,
        endTime: target.endTime,
        subjectCode: target.subjectCode,
        subjectName: target.subjectName,
        semester: target.semester,
        section: target.section,
        periodNumber: target.periodNumber,
        facultyId: target.facultyId,
        facultyName: target.facultyName,
        updatedBy: user.userId,
        updatedAt: nowIso(),
      },
      actor
    );
  }

  const created = await createRecord(record, actor);
  const settings = await periodService.settingsFor(SINGLE_DEPARTMENT.departmentId);
  const patched = await syncAttendance({
    recordsToPatch: [original.timetableId],
    target,
    date,
    permanent: type === 'PERMANENT',
    actor,
    settings,
  });
  await writeAudit({ entity: created, action: 'create', user, detail: created });
  const notifications = await notifyAlteration({
    alterations: [created],
    originalFaculty,
    replacementFaculty: { facultyId: replacement.facultyId, facultyName: replacement.name },
    user,
    actor,
  });
  return { ...created, attendanceRecordsUpdated: patched, notificationsSent: notifications };
};

const createExchangeAlteration = async ({ input, user, actor, type, date, loaded }) => {
  const { timetable, faculty, allocations, alterations } = loaded;
  const original = timetable.find((row) => trim(row.timetableId) === trim(input.originalTimetableId || input.timetableId));
  if (!original) throw notFound('The selected timetable period was not found.');
  if (!inScope(user, original)) throw forbidden('That timetable period belongs to another department.');
  const counterpartId = trim(input.exchangeWithTimetableId);
  if (!counterpartId) throw badRequest('Select a second period to exchange.', { exchangeWithTimetableId: 'Required' });
  const counterpart = timetable.find((row) => trim(row.timetableId) === counterpartId);
  if (!counterpart) throw notFound('The period to exchange was not found.');
  if (!inScope(user, counterpart)) throw forbidden('The second period belongs to another department.');
  if (trim(original.timetableId) === trim(counterpart.timetableId)) {
    throw badRequest('Select two different periods to exchange.');
  }
  if (uniqueDay(original.day) !== uniqueDay(counterpart.day)) {
    throw badRequest('Both periods in an exchange must be on the same day.', { exchangeWithTimetableId: 'Select a same-day period' });
  }
  if (type === 'TEMPORARY' && uniqueDay(dayForDate(date)) !== uniqueDay(original.day)) {
    throw badRequest('The exchange date must fall on the weekday of the selected periods.', { date: 'Date does not match the timetable day' });
  }
  ensureNoDuplicate(alterations, original.timetableId, date, type);
  ensureNoDuplicate(alterations, counterpart.timetableId, date, type);

  const firstFaculty = resolveFaculty(original, faculty, allocations);
  const secondFaculty = resolveFaculty(counterpart, faculty, allocations);
  if (!firstFaculty.facultyId || !secondFaculty.facultyId) {
    throw badRequest('Both periods need an assigned faculty member before they can be exchanged.');
  }

  const firstTarget = targetFieldsFrom(
    {
      newPeriodNumber: counterpart.periodNumber,
      newStartTime: counterpart.startTime,
      newEndTime: counterpart.endTime,
      newDay: counterpart.day,
      newSection: original.section,
      newSemester: original.semester,
      newSubjectCode: original.subjectCode,
    },
    original,
    null,
    firstFaculty
  );
  const secondTarget = targetFieldsFrom(
    {
      newPeriodNumber: original.periodNumber,
      newStartTime: original.startTime,
      newEndTime: original.endTime,
      newDay: original.day,
      newSection: counterpart.section,
      newSemester: counterpart.semester,
      newSubjectCode: counterpart.subjectCode,
    },
    counterpart,
    null,
    secondFaculty
  );

  if (!slotChanged(original, firstTarget) && !slotChanged(counterpart, secondTarget)) {
    throw badRequest('The selected periods already occupy the same slot.');
  }

  const remaining = timetable.filter(
    (row) => ![trim(original.timetableId), trim(counterpart.timetableId)].includes(trim(row.timetableId))
  );
  const firstConflicts = timetableConflicts({
    entry: { ...original, ...firstTarget, departmentId: SINGLE_DEPARTMENT.departmentId },
    rows: remaining,
    subjects: loaded.subjects,
    faculties: faculty,
    allocations,
  });
  const secondConflicts = timetableConflicts({
    entry: { ...counterpart, ...secondTarget, departmentId: SINGLE_DEPARTMENT.departmentId },
    rows: remaining,
    subjects: loaded.subjects,
    faculties: faculty,
    allocations,
  });
  const conflicts = [...firstConflicts, ...secondConflicts];
  if (conflicts.length) throw conflict(conflicts.join(' '));

  const reason = trim(input.reason);
  if (!reason || reason.length < 3) {
    throw badRequest('A reason is required.', { reason: 'Explain why the periods are being exchanged' });
  }
  const groupId = `EXG-${Date.now().toString(36).toUpperCase()}`;
  const firstRecord = {
    ...baseRecordFor({ original, target: firstTarget, user, type: 'EXCHANGE', date }),
    exchangeWithTimetableId: trim(counterpart.timetableId),
    exchangeGroupId: groupId,
    reason,
  };
  const secondRecord = {
    ...baseRecordFor({ original: counterpart, target: secondTarget, user, type: 'EXCHANGE', date }),
    exchangeWithTimetableId: trim(original.timetableId),
    exchangeGroupId: groupId,
    reason,
  };

  if (type === 'PERMANENT') {
    await updateTimetable(
      original.timetableId,
      {
        startTime: firstTarget.startTime,
        endTime: firstTarget.endTime,
        periodNumber: firstTarget.periodNumber,
        facultyId: firstTarget.facultyId,
        facultyName: firstTarget.facultyName,
        updatedBy: user.userId,
        updatedAt: nowIso(),
      },
      actor
    );
    await updateTimetable(
      counterpart.timetableId,
      {
        startTime: secondTarget.startTime,
        endTime: secondTarget.endTime,
        periodNumber: secondTarget.periodNumber,
        facultyId: secondTarget.facultyId,
        facultyName: secondTarget.facultyName,
        updatedBy: user.userId,
        updatedAt: nowIso(),
      },
      actor
    );
  }

  const first = await createRecord(firstRecord, actor);
  const second = await createRecord(secondRecord, actor);
  const settings = await periodService.settingsFor(SINGLE_DEPARTMENT.departmentId);
  const firstPatched = await syncAttendance({
    recordsToPatch: [original.timetableId],
    target: firstTarget,
    date,
    permanent: type === 'PERMANENT',
    actor,
    settings,
  });
  const secondPatched = await syncAttendance({
    recordsToPatch: [counterpart.timetableId],
    target: secondTarget,
    date,
    permanent: type === 'PERMANENT',
    actor,
    settings,
  });
  await writeAudit({ entity: first, action: 'exchange', user, detail: { first, second } });
  const notifications = await notifyAlteration({
    alterations: [first, second],
    originalFaculty: firstFaculty,
    replacementFaculty: secondFaculty,
    user,
    actor,
  });
  return {
    exchangeGroupId: groupId,
    alterations: [first, second],
    attendanceRecordsUpdated: firstPatched + secondPatched,
    notificationsSent: notifications,
  };
};

const createAlteration = async ({ input = {}, user, actor }) => {
  assertManager(user);
  const requestedType = upper(input.alterationType || input.type || 'TEMPORARY');
  if (!TYPES.has(requestedType)) {
    throw badRequest('Select a valid alteration type.', { alterationType: 'Use Temporary, Permanent or Exchange' });
  }
  const type = requestedType === 'SUBSTITUTION' ? 'TEMPORARY' : requestedType;
  const date = validateDate(input.originalDate || input.date || input.effectiveDate || new Date().toISOString().slice(0, 10));
  const today = periodService.istParts(new Date()).date;
  if (date < today) {
    throw badRequest('The alteration date cannot be in the past.', { originalDate: 'Choose today or a future date' });
  }
  const loaded = await loadInputs();
  if (type === 'EXCHANGE') {
    return createExchangeAlteration({ input, user, actor, type, date, loaded });
  }
  return createSingleAlteration({ input, user, actor, type, date, loaded });
};

const listAlterations = async ({ user, query = {} }) => {
  const role = trim(user && user.role).toLowerCase();
  if (role !== 'faculty') assertManager(user);
  let rows = (await dataService.staffPeriodAlterations().catch(() => []))
    .map(normalizeAlteration)
    .filter((row) => inScope(user, row));
  if (role === 'faculty') {
    const ownFacultyId = await facultyIdentityFor(user);
    rows = ownFacultyId
      ? rows.filter(
          (row) => row.originalFacultyId === ownFacultyId || row.replacementFacultyId === ownFacultyId
        )
      : [];
  }

  const from = trim(query.from || query.startDate).slice(0, 10);
  const to = trim(query.to || query.endDate).slice(0, 10);
  const facultyId = trim(query.facultyId);
  const subjectCode = upper(query.subjectCode);
  const periodNumber = numeric(query.periodNumber);
  const status = upper(query.status || query.alterationStatus);
  const type = upper(query.alterationType);
  const date = trim(query.date).slice(0, 10);
  const search = trim(query.search).toLowerCase();

  let filtered = rows;
  if (from) filtered = filtered.filter((row) => (row.newDate || row.originalDate) >= from);
  if (to) filtered = filtered.filter((row) => (row.originalDate || row.newDate) <= to);
  if (date) filtered = filtered.filter((row) => row.originalDate === date || row.newDate === date);
  if (facultyId) {
    filtered = filtered.filter(
      (row) => row.originalFacultyId === facultyId || row.replacementFacultyId === facultyId
    );
  }
  if (subjectCode) {
    filtered = filtered.filter((row) => row.subjectCode === subjectCode || row.newSubjectCode === subjectCode);
  }
  if (periodNumber) {
    filtered = filtered.filter(
      (row) => row.originalPeriodNumber === periodNumber || row.newPeriodNumber === periodNumber
    );
  }
  if (status) filtered = filtered.filter((row) => row.alterationStatus === status);
  if (type) filtered = filtered.filter((row) => row.alterationType === type);
  if (search) {
    filtered = filtered.filter((row) =>
      [
        row.alterationId,
        row.originalFacultyName,
        row.replacementFacultyName,
        row.subjectCode,
        row.subjectName,
        row.newSubjectCode,
        row.newSubjectName,
        row.reason,
        row.originalDate,
        row.newDate,
      ].some((value) => String(value || '').toLowerCase().includes(search))
    );
  }

  filtered.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.alterationId).localeCompare(String(a.alterationId)));
  const summary = {
    total: filtered.length,
    temporary: filtered.filter((row) => row.alterationType === 'TEMPORARY' || row.alterationType === 'SUBSTITUTION').length,
    permanent: filtered.filter((row) => row.alterationType === 'PERMANENT').length,
    exchange: filtered.filter((row) => row.alterationType === 'EXCHANGE').length,
    approved: filtered.filter((row) => row.alterationStatus === 'APPROVED').length,
  };
  const { rows: pageRows, pagination } = dataService.paginate(filtered, query.page, query.limit || 25);
  return { rows: pageRows, pagination, summary };
};

const optionsFor = async ({ user, query = {} }) => {
  assertManager(user);
  const date = validateDate(query.date || new Date().toISOString().slice(0, 10));
  const day = uniqueDay(query.day || dayForDate(date));
  const [timetable, subjects, faculty, allocations, alterations] = await Promise.all([
    dataService.timetable(),
    dataService.subjects(),
    dataService.faculty(),
    dataService.subjectAllocations(),
    dataService.staffPeriodAlterations().catch(() => []),
  ]);
  const activeFaculty = faculty
    .filter((row) => trim(row.status || 'active').toLowerCase() === 'active')
    .filter((row) => !trim(row.departmentId) || trim(row.departmentId) === SINGLE_DEPARTMENT.departmentId)
    .map((row) => ({
      facultyId: trim(row.facultyId),
      name: trim(row.name),
      email: trim(row.email),
      designation: trim(row.designation),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const rows = timetable
    .filter((row) => inScope(user, row))
    .filter((row) => uniqueDay(row.day) === day)
    .filter((row) => trim(row.status || 'active').toLowerCase() === 'active')
    .map((row) => {
      const person = resolveFaculty(row, faculty, allocations);
      const subject = subjects.find(
        (item) => upper(item.subjectCode) === upper(row.subjectCode) && numeric(item.semester) === numeric(row.semester)
      );
      const alteration = (alterations || [])
        .map(normalizeAlteration)
        .find(
          (item) =>
            isApproved(item) &&
            item.originalTimetableId === trim(row.timetableId) &&
            coversDate(item, date)
        );
      return {
        ...row,
        day: uniqueDay(row.day),
        section: sectionOf(row.section),
        periodNumber: numeric(row.periodNumber),
        facultyId: person.facultyId,
        facultyName: person.facultyName,
        email: person.email,
        subjectName: trim(row.subjectName) || trim(subject && subject.subjectName),
        isAltered: Boolean(alteration),
        alterationId: alteration ? alteration.alterationId : '',
      };
    })
    .sort(
      (a, b) =>
        numeric(a.periodNumber) - numeric(b.periodNumber) ||
        numeric(a.semester) - numeric(b.semester) ||
        sectionOf(a.section).localeCompare(sectionOf(b.section))
    );
  const activeAlterations = (alterations || [])
    .map(normalizeAlteration)
    .filter((row) => isApproved(row) && coversDate(row, date));
  return { date, day, days: DAYS, rows, faculty: activeFaculty, subjects, alterations: activeAlterations };
};

module.exports = {
  TYPES,
  DAYS,
  createAlteration,
  listAlterations,
  optionsFor,
};
