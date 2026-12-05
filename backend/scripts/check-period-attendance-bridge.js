const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { FakeSheet } = require('./gas-harness');

const CODE_GS = path.join(__dirname, '..', '..', 'apps-script', 'Code.gs');
const KEY = 'test-key';
const HOD = { userId: 'USR-1', role: 'hod', departmentId: 'CSE' };
const OTHER_HOD = { userId: 'USR-2', role: 'hod', departmentId: 'ECE' };
const ADMIN = { userId: 'USR-9', role: 'admin', departmentId: '' };

const fresh = () => {
  const sheets = {};
  const store = { SPREADSHEET_ID: 'test-spreadsheet-id', API_KEY: KEY };
  const sandbox = {
    console,
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: (name) => sheets[name] || null,
        insertSheet: (name) => {
          sheets[name] = new FakeSheet(name);
          return sheets[name];
        },
      }),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => store[key] }) },
    Utilities: { Charset: { US_ASCII: 'US_ASCII' } },
    LockService: {
      getScriptLock: () => ({
        waitLock() {},
        releaseLock() {},
      }),
    },
    ContentService: {
      createTextOutput: () => {
        const output = {
          setMimeType() {
            return output;
          },
          setContent(value) {
            output.body = value;
            return output;
          },
          getContent() {
            return output.body;
          },
        };
        return output;
      },
      MimeType: { JSON: 'json' },
    },
  };
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CODE_GS, 'utf8'), sandbox, { filename: CODE_GS });
  const ctx = {
    sheets,
    store,
    get: (action, key = KEY) => JSON.parse(sandbox.doGet({ parameter: { action, key } }).getContent()),
    post: (body) => JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(body) } }).getContent()),
    setup: () => ctx.get('setup_sheets'),
  };
  ctx.setup();
  return ctx;
};

const period = (id, overrides = {}) => ({
  recordId: id,
  departmentId: 'CSE',
  departmentCode: 'CSE',
  departmentName: 'Computer Science',
  facultyId: 'FAC-1',
  facultyName: 'Asha',
  timetableId: 'TT-1',
  subjectId: 'SUB-1',
  subjectCode: 'CS301',
  subjectName: 'DBMS',
  semester: 3,
  section: 'A',
  periodNumber: 1,
  attendanceDate: '2026-10-05',
  scheduledStartTime: '10:00',
  scheduledEndTime: '11:00',
  submissionDeadline: '2026-10-05T05:30:00.000Z',
  submissionStatus: 'OPEN',
  ...overrides,
});

const run = () => {
  const ctx = fresh();
  const pass = (name) => console.log(`  ok  ${name}`);

  assert.ok(ctx.sheets.FacultyPeriodAttendance);
  assert.ok(ctx.sheets.AttendanceAuditLogs);
  assert.ok(ctx.sheets.AttendanceSettings);
  pass('setup creates the period attendance, audit and settings sheets');

  const saved = ctx.post({
    action: 'save_faculty_period_attendance',
    key: KEY,
    actor: HOD,
    records: [period('FPA-1')],
  });
  assert.strictEqual(saved.success, true, saved.message);
  assert.strictEqual(ctx.get('faculty_period_attendance').data.length, 1);

  const updatedKey = ctx.post({
    action: 'save_faculty_period_attendance',
    key: KEY,
    actor: HOD,
    records: [period('FPA-1', { facultyName: 'Asha Rao', submissionStatus: 'UPCOMING' })],
  });
  assert.strictEqual(updatedKey.success, true, updatedKey.message);
  const rows = ctx.get('faculty_period_attendance').data;
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].facultyName, 'Asha Rao');
  pass('saving the same timetable/date/section/period upserts instead of duplicating');

  const single = ctx.post({
    action: 'update_faculty_period_attendance',
    key: KEY,
    actor: HOD,
    id: 'FPA-1',
    record: { submissionStatus: 'SUBMITTED', actualSubmissionTime: '2026-10-05T04:45:00.000Z' },
  });
  assert.strictEqual(single.success, true, single.message);
  assert.strictEqual(single.data.submissionStatus, 'SUBMITTED');
  pass('single-row status update persists');

  ctx.post({
    action: 'save_faculty_period_attendance',
    key: KEY,
    actor: HOD,
    records: [period('FPA-2', { periodNumber: 2 }), period('FPA-3', { periodNumber: 3 })],
  });
  const bulk = ctx.post({
    action: 'bulk_update_faculty_period_attendance',
    key: KEY,
    actor: HOD,
    records: [
      { id: 'FPA-2', record: { submissionStatus: 'MISSED' } },
      { id: 'FPA-3', record: { submissionStatus: 'MISSED' } },
    ],
  });
  assert.strictEqual(bulk.success, true, bulk.message);
  assert.strictEqual(bulk.data.length, 2);
  const statuses = ctx.get('faculty_period_attendance').data.map((row) => row.recordId + ':' + row.submissionStatus);
  assert.ok(statuses.includes('FPA-2:MISSED'));
  assert.ok(statuses.includes('FPA-3:MISSED'));
  pass('bulk status updates persist for reconciliation');

  const audit = ctx.post({
    action: 'create_attendance_audit_logs',
    key: KEY,
    actor: HOD,
    records: [
      {
        recordId: 'FPA-1',
        action: 'submit',
        previousStatus: 'OPEN',
        newStatus: 'SUBMITTED',
        performedBy: 'USR-1',
        performedByName: 'HOD',
        performedByRole: 'hod',
        reason: '',
        departmentId: 'CSE',
        departmentCode: 'CSE',
        timestamp: '2026-10-05T04:45:00.000Z',
      },
    ],
  });
  assert.strictEqual(audit.success, true, audit.message);
  assert.strictEqual(ctx.get('attendance_audit_logs').data.length, 1);
  assert.ok(ctx.get('attendance_audit_logs').data[0].logId);
  pass('attendance audit logs are appended with a generated logId');

  const firstSettings = ctx.post({
    action: 'save_attendance_settings',
    key: KEY,
    actor: HOD,
    record: {
      departmentId: 'CSE',
      departmentCode: 'CSE',
      departmentName: 'Computer Science',
      submissionWindowMinutes: 15,
      graceMinutes: 5,
      reminderMinutes: 10,
      lookbackDays: 14,
      updatedBy: 'USR-1',
    },
  });
  assert.strictEqual(firstSettings.success, true, firstSettings.message);
  const secondSettings = ctx.post({
    action: 'save_attendance_settings',
    key: KEY,
    actor: ADMIN,
    record: {
      departmentId: 'CSE',
      departmentCode: 'CSE',
      departmentName: 'Computer Science',
      submissionWindowMinutes: 30,
      graceMinutes: 10,
      reminderMinutes: 15,
      lookbackDays: 21,
      updatedBy: 'USR-9',
    },
  });
  assert.strictEqual(secondSettings.success, true, secondSettings.message);
  const settings = ctx.get('attendance_settings').data;
  assert.strictEqual(settings.length, 1);
  assert.strictEqual(Number(settings[0].submissionWindowMinutes), 30);
  pass('attendance settings upsert one row per department');

  const blocked = ctx.post({
    action: 'update_faculty_period_attendance',
    key: KEY,
    actor: OTHER_HOD,
    id: 'FPA-1',
    record: { submissionStatus: 'CORRECTED' },
  });
  assert.strictEqual(blocked.success, false);
  assert.match(blocked.message, /Unauthorized|department/i);
  assert.strictEqual(ctx.get('faculty_period_attendance').data.find((row) => row.recordId === 'FPA-1').submissionStatus, 'SUBMITTED');
  pass('another department cannot update the record');

  console.log('All period attendance bridge assertions passed.');
};

try {
  run();
} catch (error) {
  console.error(error);
  process.exit(1);
}
