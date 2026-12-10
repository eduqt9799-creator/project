const assert = require('assert');
const http = require('http');

process.env.JWT_SECRET = 'period-attendance-test-secret-123456';
process.env.JWT_EXPIRES_IN = '1h';
process.env.APPS_SCRIPT_URL = 'https://example.test/exec';
process.env.APPS_SCRIPT_API_KEY = 'test-key';
process.env.PERIOD_ATTENDANCE_WINDOW_MINUTES = '0';
process.env.PERIOD_ATTENDANCE_GRACE_MINUTES = '0';
process.env.PERIOD_ATTENDANCE_REMINDER_MINUTES = '10';
process.env.PERIOD_ATTENDANCE_LOOKBACK_DAYS = '14';

const RealDate = Date;
const clock = { now: RealDate.parse('2026-10-05T10:30:00+05:30') };

class FakeDate extends RealDate {
  constructor(...args) {
    if (args.length) super(...args);
    else super(clock.now);
  }

  static now() {
    return clock.now;
  }
}

global.Date = FakeDate;

const setNow = (iso) => {
  clock.now = RealDate.parse(iso);
};

const nowIso = () => new Date().toISOString();
const upper = (value) => String(value || '').trim().toUpperCase();
const sectionOf = (value) => upper(value) || 'A';
const numeric = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const db = {
  alterations: [],
  timetable: [
    {
      timetableId: 'TT1',
      departmentId: 'CS01',
      day: 'Monday',
      semester: 3,
      section: 'A',
      periodNumber: 1,
      subjectId: 'SUB1',
      subjectCode: 'CS301',
      subjectName: 'Database Systems',
      facultyId: 'F1',
      facultyName: 'Ada Lovelace',
      startTime: '10:00',
      endTime: '11:00',
      room: 'R1',
      status: 'active',
    },
  ],
  subjects: [
    {
      subjectId: 'SUB1',
      subjectCode: 'CS301',
      subjectName: 'Database Systems',
      semester: 3,
      departmentId: 'CS01',
      departmentCode: 'CS01',
      departmentName: 'Computer Science',
      status: 'active',
    },
  ],
  allocations: [
    {
      allocationId: 'A1',
      facultyId: 'F1',
      facultyName: 'Ada Lovelace',
      subjectCode: 'CS301',
      semester: 3,
      departmentId: 'CS01',
      status: 'active',
    },
    {
      allocationId: 'A2',
      facultyId: 'F2',
      facultyName: 'Grace Hopper',
      subjectCode: 'CS301',
      semester: 3,
      departmentId: 'CS01',
      status: 'active',
    },
  ],
  faculty: [
    {
      facultyId: 'F1',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      employeeId: 'E1',
      departmentId: 'CS01',
      departmentCode: 'CS01',
      departmentName: 'Computer Science',
      status: 'active',
    },
    {
      facultyId: 'F2',
      name: 'Grace Hopper',
      email: 'grace@example.com',
      employeeId: 'E2',
      departmentId: 'CS01',
      departmentCode: 'CS01',
      departmentName: 'Computer Science',
      status: 'active',
    },
    {
      facultyId: 'F3',
      name: 'Alan Turing',
      email: 'alan@example.com',
      employeeId: 'E3',
      departmentId: 'CS01',
      departmentCode: 'CS01',
      departmentName: 'Computer Science',
      status: 'active',
    },
  ],
  users: [
    {
      userId: 'U1',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      role: 'faculty',
      facultyId: 'F1',
      departmentId: 'CS01',
      status: 'active',
    },
    {
      userId: 'U2',
      name: 'Grace Hopper',
      email: 'grace@example.com',
      role: 'faculty',
      facultyId: 'F2',
      departmentId: 'CS01',
      status: 'active',
    },
    {
      userId: 'U3',
      name: 'Alan Turing',
      email: 'alan@example.com',
      role: 'faculty',
      facultyId: 'F3',
      departmentId: 'CS01',
      status: 'active',
    },
    {
      userId: 'UH',
      name: 'HOD Computer Science',
      email: 'hod@example.com',
      role: 'hod',
      departmentId: 'CS01',
      status: 'active',
    },
    {
      userId: 'US',
      name: 'Student One',
      email: 'student@example.com',
      role: 'student',
      departmentId: 'CS01',
      status: 'active',
    },
  ],
  students: [
    {
      studentId: 'S1',
      registerNumber: 'CS001',
      name: 'Student One',
      semester: 3,
      section: 'A',
      departmentId: 'CS01',
      status: 'active',
    },
    {
      studentId: 'S2',
      registerNumber: 'CS002',
      name: 'Student Two',
      semester: 3,
      section: 'A',
      departmentId: 'CS01',
      status: 'active',
    },
  ],
  period: [],
  sessions: [],
  audit: [],
  notifications: [],
  settings: [],
};

const periodKey = (row) =>
  [String(row.timetableId || '').trim(), String(row.attendanceDate || '').slice(0, 10), sectionOf(row.section), numeric(row.periodNumber)].join('|');

const upsertPeriod = (record) => {
  const key = periodKey(record);
  let index = db.period.findIndex((row) => periodKey(row) === key || (record.recordId && row.recordId === record.recordId));
  const row = {
    ...record,
    recordId: record.recordId || `FPA-TEST-${db.period.length + 1}`,
    section: sectionOf(record.section),
    semester: numeric(record.semester),
    periodNumber: numeric(record.periodNumber),
    createdAt: record.createdAt || nowIso(),
    updatedAt: record.updatedAt || nowIso(),
  };
  if (index >= 0) db.period[index] = { ...db.period[index], ...row };
  else {
    db.period.push(row);
    index = db.period.length - 1;
  }
  return { ...db.period[index] };
};

const upsertById = (id, patch) => {
  const index = db.period.findIndex((row) => row.recordId === id);
  if (index < 0) throw new Error(`Unknown period attendance record ${id}`);
  db.period[index] = { ...db.period[index], ...patch, recordId: id, updatedAt: patch.updatedAt || nowIso() };
  return { ...db.period[index] };
};

const fakeDataService = {
  timetable: async () => db.timetable,
  subjects: async () => db.subjects,
  subjectAllocations: async () => db.allocations,
  faculty: async () => db.faculty,
  users: async () => db.users,
  students: async () => db.students,
  facultyPeriodAttendance: async () => db.period,
  attendanceSessions: async () => db.sessions,
  attendanceAuditLogs: async () => db.audit,
  attendanceSettings: async () => db.settings,
  staffPeriodAlterations: async () => db.alterations || [],
  notifications: async () => db.notifications,
  matchesSearch: (row, term, fields) => {
    const needle = String(term || '').toLowerCase();
    return fields.some((field) => String(row[field] || '').toLowerCase().includes(needle));
  },
  paginate: (rows, page = 1, limit = 50) => {
    const size = Math.max(1, numeric(limit, 50));
    const current = Math.max(1, numeric(page, 1));
    return {
      rows: rows.slice((current - 1) * size, current * size),
      pagination: {
        page: current,
        limit: size,
        total: rows.length,
        totalPages: Math.max(1, Math.ceil(rows.length / size)),
      },
    };
  },
};

let failAction = '';

const fakeAppsScript = {
  get: async () => {
    throw new Error('Unexpected bridge read in period attendance tests');
  },
  post: async (action, payload = {}) => {
    if (failAction === action) {
      failAction = '';
      const error = new Error('Bridge unavailable');
      error.status = 502;
      throw error;
    }
    if (action === 'save_faculty_period_attendance') {
      return { data: (payload.records || []).map(upsertPeriod) };
    }
    if (action === 'update_faculty_period_attendance') {
      return { data: upsertById(payload.id, payload.record || {}) };
    }
    if (action === 'bulk_update_faculty_period_attendance') {
      return { data: (payload.records || []).map((entry) => upsertById(entry.id, entry.record || {})) };
    }
    if (action === 'save_attendance_session') {
      const header = payload.record || {};
      const key = [
        String(header.departmentId || '').trim(),
        String(header.date || '').trim(),
        numeric(header.semester),
        sectionOf(header.section),
        upper(header.subjectCode),
        numeric(header.periodNumber),
      ].join('|');
      let session = db.sessions.find(
        (row) =>
          [
            String(row.departmentId || '').trim(),
            String(row.date || '').trim(),
            numeric(row.semester),
            sectionOf(row.section),
            upper(row.subjectCode),
            numeric(row.periodNumber),
          ].join('|') === key
      );
      if (session) session = { ...session, ...header, updatedAt: nowIso() };
      else {
        session = { ...header, sessionId: `SES-${db.sessions.length + 1}`, createdAt: nowIso(), updatedAt: nowIso() };
        db.sessions.push(session);
      }
      return { data: { session, records: payload.records || [] } };
    }
    if (action === 'create_attendance_audit_logs') {
      (payload.records || []).forEach((record) => {
        db.audit.push({ ...record, logId: record.logId || `AUD-${db.audit.length + 1}` });
      });
      return { data: payload.records || [] };
    }
    if (action === 'create_notifications') {
      (payload.records || []).forEach((record) => {
        db.notifications.push({ ...record, notificationId: record.notificationId || `NOT-${db.notifications.length + 1}` });
      });
      return { data: payload.records || [] };
    }
    if (action === 'create_staff_period_alteration') {
      const record = { ...(payload.record || {}) };
      record.alterationId = record.alterationId || `SPA-${db.alterations.length + 1}`;
      record.createdAt = record.createdAt || nowIso();
      record.updatedAt = nowIso();
      db.alterations.push(record);
      return { data: record };
    }
    if (action === 'update_timetable_entry') {
      const index = db.timetable.findIndex((row) => String(row.timetableId) === String(payload.id));
      if (index >= 0) db.timetable[index] = { ...db.timetable[index], ...(payload.record || {}) };
      return { data: db.timetable[index] };
    }
    if (action === 'audit_log') {
      const record = { ...(payload.record || {}), auditId: `AUD-${db.audit.length + 1}` };
      db.audit.push(record);
      return { data: record };
    }
    if (action === 'save_attendance_settings') {
      const record = payload.record || payload;
      const index = db.settings.findIndex((row) => String(row.departmentId || '') === String(record.departmentId || ''));
      if (index >= 0) db.settings[index] = { ...db.settings[index], ...record };
      else db.settings.push({ ...record, settingsId: `SET-${db.settings.length + 1}` });
      return { data: db.settings[index >= 0 ? index : db.settings.length - 1] };
    }
    throw new Error(`Unexpected bridge action ${action}`);
  },
};

require.cache[require.resolve('../src/services/dataService')] = {
  id: require.resolve('../src/services/dataService'),
  filename: require.resolve('../src/services/dataService'),
  loaded: true,
  exports: fakeDataService,
};
require.cache[require.resolve('../src/services/appsScriptClient')] = {
  id: require.resolve('../src/services/appsScriptClient'),
  filename: require.resolve('../src/services/appsScriptClient'),
  loaded: true,
  exports: fakeAppsScript,
};

const service = require('../src/services/periodAttendanceService');
const alterationService = require('../src/services/staffPeriodAlterationService');
const { applyPeriodAlterations } = require('../src/utils/periodAlterations');
const { authenticateUser, signToken } = require('../src/middleware/auth');

const actor = { userId: 'SYSTEM', role: 'admin', departmentId: '' };
const facultyUser = (userId) => db.users.find((row) => row.userId === userId);
const entries = () => [
  { registerNumber: 'CS001', status: 'present' },
  { registerNumber: 'CS002', status: 'absent' },
];

const expectApiError = async (promise, status, label) => {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `${label} should have failed`);
  assert.strictEqual(caught.status, status, `${label}: expected HTTP ${status}, got ${caught.status} (${caught.message})`);
  return caught;
};

const rowsFor = (date) => db.period.filter((row) => row.attendanceDate === date);
const auditFor = (recordId, action) => db.audit.filter((row) => row.recordId === recordId && (!action || row.action === action));
const pass = (name) => console.log(`  ok  ${name}`);

const run = async () => {
  console.log('Period attendance checks');

  const overlaid = applyPeriodAlterations(
    [{ timetableId: 'TT1', facultyId: 'F1', facultyName: 'Ada Lovelace', subjectCode: 'CS301', periodNumber: 1, scheduledStartTime: '10:00', scheduledEndTime: '11:00' }],
    [{
      alterationId: 'SPA-1',
      alterationStatus: 'APPROVED',
      alterationType: 'TEMPORARY',
      originalTimetableId: 'TT1',
      originalDate: '2026-10-05',
      newDate: '2026-10-05',
      replacementFacultyId: 'F2',
      replacementFacultyName: 'Grace Hopper',
      newSubjectCode: 'CS301',
      newPeriodNumber: 2,
      newStartTime: '11:00',
      newEndTime: '12:00',
    }],
    '2026-10-05'
  );
  assert.strictEqual(overlaid[0].facultyId, 'F2');
  assert.strictEqual(overlaid[0].periodNumber, 2);
  assert.strictEqual(overlaid[0].isAltered, true);
  assert.strictEqual(
    applyPeriodAlterations(
      [{ timetableId: 'TT1' }],
      [{ alterationStatus: 'APPROVED', alterationType: 'TEMPORARY', originalTimetableId: 'TT1', originalDate: '2026-10-05', newDate: '2026-10-05', replacementFacultyId: 'F2' }],
      '2026-10-06'
    )[0].timetableId,
    'TT1'
  );
  pass('temporary alterations overlay only the affected date and slot');

  setNow('2026-10-05T10:30:00+05:30');
  const first = await service.todayFor(facultyUser('U1'), actor);
  assert.strictEqual(first.rows.length, 1);
  assert.strictEqual(first.rows[0].submissionStatus, 'OPEN');
  const firstId = first.rows[0].recordId;
  const second = await service.todayFor(facultyUser('U1'), actor);
  assert.strictEqual(second.rows[0].recordId, firstId);
  assert.strictEqual(rowsFor('2026-10-05').length, 1);
  pass('deadline window opens and generation is idempotent across restarts');

  assert.strictEqual(service.deadlineFor('2026-10-05', '11:00', service.DEFAULT_SETTINGS), '2026-10-05T05:30:00.000Z');
  assert.strictEqual(service.statusFor(service.normalizeRecord(rowsFor('2026-10-05')[0]), new Date('2026-10-05T09:30:00+05:30')), 'UPCOMING');
  assert.strictEqual(service.statusFor(service.normalizeRecord(rowsFor('2026-10-05')[0]), new Date('2026-10-05T11:01:00+05:30')), 'MISSED');
  pass('deadline arithmetic and UPCOMING/OPEN/MISSED status transitions');

  const submitted = await service.submitPeriod({
    record: service.normalizeRecord(rowsFor('2026-10-05')[0]),
    entries: entries(),
    user: facultyUser('U1'),
    actor,
  });
  assert.strictEqual(submitted.record.submissionStatus, 'SUBMITTED');
  assert.strictEqual(db.sessions.length, 1);
  assert.strictEqual(auditFor(firstId, 'submit').length, 1);
  assert.ok(db.notifications.some((row) => row.eventType === 'SUBMITTED'));
  pass('faculty submits inside the window and attendance/audit/notification are persisted');

  await expectApiError(
    service.submitPeriod({
      record: service.normalizeRecord(rowsFor('2026-10-05')[0]),
      entries: entries(),
      user: facultyUser('U1'),
      actor,
    }),
    409,
    'duplicate submission'
  );
  pass('duplicate submission is rejected');

  setNow('2026-10-12T10:30:00+05:30');
  await service.todayFor(facultyUser('U1'), actor);
  await expectApiError(
    service.submitPeriod({
      record: service.normalizeRecord(rowsFor('2026-10-12')[0]),
      entries: entries(),
      user: facultyUser('U3'),
      actor,
    }),
    403,
    'unallocated faculty'
  );
  pass('a faculty member who neither owns nor is allocated the period is rejected');

  setNow('2026-10-19T10:30:00+05:30');
  await service.todayFor(facultyUser('U1'), actor);
  const substituted = await service.submitPeriod({
    record: service.normalizeRecord(rowsFor('2026-10-19')[0]),
    entries: entries(),
    user: facultyUser('U2'),
    actor,
  });
  assert.strictEqual(substituted.record.submissionStatus, 'SUBMITTED');
  assert.strictEqual(auditFor(substituted.record.recordId, 'submit_substitute').length, 1);
  pass('an allocated substitute faculty member can submit');

  setNow('2026-10-26T10:30:00+05:30');
  db.timetable[0].status = 'canceled';
  const cancelled = await service.todayFor(facultyUser('U1'), actor);
  assert.strictEqual(cancelled.rows.length, 0);
  assert.strictEqual(rowsFor('2026-10-26').length, 0);
  pass('a cancelled timetable slot generates no attendance record');
  db.timetable[0].status = 'active';

  setNow('2026-11-02T10:30:00+05:30');
  await service.todayFor(facultyUser('U1'), actor);
  const alteredId = rowsFor('2026-11-02')[0].recordId;
  db.timetable[0].endTime = '11:30';
  const altered = await service.todayFor(facultyUser('U1'), actor);
  assert.strictEqual(altered.rows[0].scheduledEndTime, '11:30');
  assert.strictEqual(rowsFor('2026-11-02')[0].recordId, alteredId);
  assert.ok(String(rowsFor('2026-11-02')[0].submissionDeadline).endsWith('06:00:00.000Z'));
  db.timetable[0].endTime = '11:00';
  pass('an approved timetable alteration patches the open record without duplicating it');

  setNow('2026-11-09T10:30:00+05:30');
  await service.todayFor(facultyUser('U1'), actor);
  setNow('2026-11-09T12:00:00+05:30');
  const missedSummary = await service.reconcile({ notify: false, lookbackDays: 1 });
  assert.ok(missedSummary.missed >= 1);
  assert.strictEqual(rowsFor('2026-11-09')[0].submissionStatus, 'MISSED');
  assert.strictEqual(auditFor(rowsFor('2026-11-09')[0].recordId, 'missed').length, 1);
  pass('the deadline scheduler marks an unsubmitted period MISSED');

  setNow('2026-11-16T10:30:00+05:30');
  await service.todayFor(facultyUser('U1'), actor);
  setNow('2026-11-16T12:00:00+05:30');
  await expectApiError(
    service.submitPeriod({
      record: service.normalizeRecord(rowsFor('2026-11-16')[0]),
      entries: entries(),
      user: facultyUser('U1'),
      actor,
    }),
    403,
    'late submission'
  );
  assert.strictEqual(rowsFor('2026-11-16')[0].submissionStatus, 'MISSED');
  pass('a late submission is refused and persisted as MISSED');

  setNow('2026-11-09T13:00:00+05:30');
  const correction = await service.requestCorrection({
    record: service.normalizeRecord(rowsFor('2026-11-09')[0]),
    reason: 'The attendance register was completed after class.',
    entries: entries(),
    user: facultyUser('U1'),
    actor,
  });
  assert.strictEqual(correction.record.submissionStatus, 'CORRECTION_PENDING');
  const approved = await service.decideCorrection({
    record: correction.record,
    decision: 'approve',
    reason: 'Verified against the physical register.',
    user: facultyUser('UH'),
    actor,
  });
  assert.strictEqual(approved.record.submissionStatus, 'CORRECTED');
  assert.ok(db.sessions.some((row) => row.date === '2026-11-09' && row.periodNumber === 1));
  assert.strictEqual(auditFor(correction.record.recordId, 'correction_approved').length, 1);
  pass('HOD approval of a correction saves attendance and marks CORRECTED');

  setNow('2026-11-16T13:00:00+05:30');
  const rejectedRequest = await service.requestCorrection({
    record: service.normalizeRecord(rowsFor('2026-11-16')[0]),
    reason: 'Requesting a late correction.',
    entries: entries(),
    user: facultyUser('U1'),
    actor,
  });
  const rejected = await service.decideCorrection({
    record: rejectedRequest.record,
    decision: 'reject',
    reason: 'The evidence does not match the timetable.',
    user: facultyUser('UH'),
    actor,
  });
  assert.strictEqual(rejected.record.submissionStatus, 'MISSED');
  assert.strictEqual(auditFor(rejectedRequest.record.recordId, 'correction_rejected').length, 1);
  pass('HOD rejection leaves the period MISSED with an audited reason');

  setNow('2026-11-23T10:30:00+05:30');
  await service.todayFor(facultyUser('U1'), actor);
  const outageId = rowsFor('2026-11-23')[0].recordId;
  failAction = 'save_attendance_session';
  await expectApiError(
    service.submitPeriod({
      record: service.normalizeRecord(rowsFor('2026-11-23')[0]),
      entries: entries(),
      user: facultyUser('U1'),
      actor,
    }),
    502,
    'bridge outage'
  );
  assert.notStrictEqual(rowsFor('2026-11-23')[0].submissionStatus, 'SUBMITTED');
  assert.strictEqual(auditFor(outageId, 'submit').length, 0);
  pass('a bridge outage fails the submission without reporting false success');

  rowsFor('2026-11-23')[0].subjectCode = 'CS999';
  await expectApiError(
    service.submitPeriod({
      record: service.normalizeRecord(rowsFor('2026-11-23')[0]),
      entries: entries(),
      user: facultyUser('U1'),
      actor,
    }),
    403,
    'unknown subject'
  );
  rowsFor('2026-11-23')[0].subjectCode = 'CS301';
  pass('an unknown/unallocated subject is rejected');

  const beforeReconcile = db.period.length;
  setNow('2026-11-23T10:00:00+05:30');
  await service.reconcile({ notify: false, lookbackDays: 3 });
  await service.reconcile({ notify: false, lookbackDays: 3 });
  assert.strictEqual(db.period.length, beforeReconcile);
  pass('repeated reconciliation is idempotent and creates no duplicate records');

  setNow('2026-12-07T10:30:00+05:30');
  db.alterations = [{
    alterationId: 'SPA-TEST',
    alterationStatus: 'APPROVED',
    alterationType: 'TEMPORARY',
    originalTimetableId: 'TT1',
    originalFacultyId: 'F1',
    originalFacultyName: 'Ada Lovelace',
    replacementFacultyId: 'F2',
    replacementFacultyName: 'Grace Hopper',
    subjectCode: 'CS301',
    subjectName: 'Database Systems',
    semester: 3,
    section: 'A',
    originalDate: '2026-12-07',
    newDate: '2026-12-07',
    originalDay: 'Monday',
    newDay: 'Monday',
    originalPeriodNumber: 1,
    newPeriodNumber: 2,
    originalStartTime: '10:00',
    originalEndTime: '11:00',
    newStartTime: '11:00',
    newEndTime: '12:00',
    reason: 'Medical leave',
    departmentId: 'CS01',
  }];
  const replacementDay = await service.todayFor(facultyUser('U2'), actor);
  assert.strictEqual(replacementDay.rows.length, 1);
  assert.strictEqual(replacementDay.rows[0].facultyId, 'F2');
  assert.strictEqual(replacementDay.rows[0].periodNumber, 2);
  assert.strictEqual(replacementDay.rows[0].isAltered, true);
  const unrelatedDay = await service.todayFor(facultyUser('U3'), actor);
  assert.strictEqual(unrelatedDay.rows.length, 0);
  db.alterations = [];
  db.period = db.period.filter((row) => row.attendanceDate !== '2026-12-07');
  pass('a temporary alteration reassigns the generated period only on its date');

  const notificationsBefore = db.notifications.length;
  const createdAlteration = await alterationService.createAlteration({
    input: {
      alterationType: 'TEMPORARY',
      originalDate: '2026-12-14',
      originalTimetableId: 'TT1',
      replacementFacultyId: 'F2',
      reason: 'Original faculty is on approved medical leave.',
    },
    user: facultyUser('UH'),
    actor,
  });
  assert.match(createdAlteration.alterationId, /^SPA-/);
  assert.strictEqual(createdAlteration.alterationStatus, 'APPROVED');
  assert.strictEqual(createdAlteration.replacementFacultyId, 'F2');
  assert.strictEqual(createdAlteration.notificationsSent, 2);
  assert.ok(db.notifications.length >= notificationsBefore + 2);
  assert.ok(db.audit.some((row) => row.resource === 'StaffPeriodAlteration'));
  pass('HOD creates a temporary substitution, notifies both faculty and audits it');

  const managerAlterations = await alterationService.listAlterations({
    user: facultyUser('UH'),
    query: { limit: 100 },
  });
  assert.ok(managerAlterations.rows.some((row) => row.alterationId === createdAlteration.alterationId));
  const originalFacultyAlterations = await alterationService.listAlterations({
    user: facultyUser('U1'),
    query: { limit: 100 },
  });
  assert.ok(originalFacultyAlterations.rows.some((row) => row.alterationId === createdAlteration.alterationId));
  const replacementFacultyAlterations = await alterationService.listAlterations({
    user: facultyUser('U2'),
    query: { limit: 100 },
  });
  assert.ok(replacementFacultyAlterations.rows.some((row) => row.alterationId === createdAlteration.alterationId));
  const unrelatedFacultyAlterations = await alterationService.listAlterations({
    user: facultyUser('U3'),
    query: { limit: 100 },
  });
  assert.strictEqual(unrelatedFacultyAlterations.rows.length, 0);
  pass('faculty alteration history is scoped to original and replacement faculty');

  setNow('2026-11-23T10:30:00+05:30');
  const hodList = await service.listRecords(facultyUser('UH'), { limit: 100 });
  assert.ok(hodList.rows.length >= 1);
  const facultyList = await service.listRecords(facultyUser('U1'), { limit: 100 });
  assert.ok(facultyList.rows.every((row) => row.facultyId === 'F1' || row.facultyName === 'Ada Lovelace'));
  const substituteList = await service.listRecords(facultyUser('U2'), { limit: 100 });
  assert.ok(substituteList.rows.some((row) => row.recordId === substituted.record.recordId));
  const outsiderList = await service.listRecords(facultyUser('U3'), { limit: 100 });
  assert.strictEqual(outsiderList.rows.length, 0);
  assert.ok((await service.exportRows(facultyUser('UH'), {}))[0].attendanceDate);
  pass('HOD/admin monitoring sees department rows while faculty is scoped to owned or allocated periods');

  setNow('2026-12-21T09:47:00+05:30');
  await service.todayFor(facultyUser('U1'), actor);
  const stage15 = await service.reconcile({ notify: true, lookbackDays: 1 });
  assert.ok(stage15.notifications >= 1);
  const stage15Rows = db.notifications.filter(
    (row) => row.eventType === 'PERIOD_REMINDER_15' && row.notificationDate === '2026-12-21'
  );
  assert.strictEqual(stage15Rows.length, 1);
  assert.strictEqual(stage15Rows[0].userId, 'U1');
  assert.strictEqual(stage15Rows[0].facultyId, 'F1');
  assert.strictEqual(stage15Rows[0].subjectCode, 'CS301');
  assert.strictEqual(stage15Rows[0].periodNumber, 1);
  assert.strictEqual(stage15Rows[0].semester, 3);
  assert.strictEqual(stage15Rows[0].section, 'A');
  assert.strictEqual(stage15Rows[0].classroom, 'R1');
  assert.strictEqual(stage15Rows[0].notificationStage, '15');
  assert.strictEqual(stage15Rows[0].minutesBefore, 15);
  assert.strictEqual(stage15Rows[0].deliveryStatus, 'IN_APP');
  assert.match(stage15Rows[0].link, /faculty\/period-attendance/);
  const duplicateStage = await service.reconcile({ notify: true, lookbackDays: 1 });
  assert.strictEqual(duplicateStage.notifications, 0);
  pass('15-minute reminder is sent once with full class metadata and deduplicated');

  setNow('2026-12-21T09:56:00+05:30');
  await service.reconcile({ notify: true, lookbackDays: 1 });
  assert.strictEqual(
    db.notifications.filter((row) => row.eventType === 'PERIOD_REMINDER_5' && row.notificationDate === '2026-12-21').length,
    1
  );
  setNow('2026-12-21T10:00:00+05:30');
  await service.reconcile({ notify: true, lookbackDays: 1 });
  assert.strictEqual(
    db.notifications.filter((row) => row.eventType === 'PERIOD_REMINDER_0' && row.notificationDate === '2026-12-21').length,
    1
  );
  assert.strictEqual(
    db.notifications.filter((row) => row.notificationDate === '2026-12-21' && String(row.eventType).startsWith('PERIOD_REMINDER_')).length,
    3
  );
  pass('5-minute and class-start reminders are each delivered once');

  const monitored = await service.notificationMonitoring(facultyUser('UH'), {
    from: '2026-12-21',
    to: '2026-12-21',
    limit: 100,
  });
  assert.strictEqual(monitored.summary.total, 3);
  assert.strictEqual(monitored.summary.unread, 3);
  assert.strictEqual(monitored.rows[0].attendanceStatus, 'OPEN');
  assert.ok(monitored.rows.every((row) => row.departmentId === 'CS01'));
  await expectApiError(
    service.notificationMonitoring(facultyUser('U3'), {}),
    403,
    'faculty notification monitoring'
  );
  pass('HOD/admin notification monitoring is department-scoped and rejects faculty');

  setNow('2026-12-28T09:55:00+05:30');
  db.settings = [{
    settingsId: 'SET-TEST',
    departmentId: 'CS01',
    departmentCode: 'CS01',
    departmentName: 'Computer Science',
    notificationLeadTimes: '15,5,0',
    notificationsEnabled: 'FALSE',
    reminderMinutes: 10,
  }];
  const beforeDisabled = db.notifications.length;
  await service.reconcile({ notify: true, lookbackDays: 1 });
  assert.strictEqual(
    db.notifications.filter((row) => row.notificationDate === '2026-12-28' && String(row.eventType).startsWith('PERIOD_REMINDER_')).length,
    0
  );
  assert.ok(db.notifications.length >= beforeDisabled);
  db.settings = [];
  pass('disabling automatic notifications suppresses class reminders');

  const express = require('express');
  const router = require('../src/routes/facultyPeriodAttendance');
  const { errorHandler } = require('../src/middleware/error');
  const app = express();
  app.use(express.json());
  app.use('/api', authenticateUser);
  app.use('/api/faculty-period-attendance', router);
  app.use(errorHandler);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const token = signToken({ userId: 'US', email: 'student@example.com', role: 'student', departmentId: 'CS01' });
    const response = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ recordId: firstId, entries: entries() });
      const request = http.request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path: '/api/faculty-period-attendance/submit',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
        }
      );
      request.on('error', reject);
      request.write(body);
      request.end();
    });
    assert.strictEqual(response.status, 403, `student guard returned ${response.status}: ${response.body && response.body.message}`);
    assert.match(response.body.message, /permission/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  pass('a student token is forbidden by the route guard');

  console.log('All period attendance assertions passed.');
};

run().catch((error) => {
  global.Date = RealDate;
  console.error(error);
  process.exit(1);
});
