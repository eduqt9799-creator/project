/**
 * Hindusthan Department ERP - Google Apps Script bridge.
 *
 * The Node backend is the only writer. This script is the transport: it turns
 * snake_case actions into reads and writes on one spreadsheet, and re-checks
 * department authority on every department-scoped write so a backend bug still
 * cannot put one department's data into another's rows.
 *
 * Deploy: Deploy > New deployment > Web app > Execute as Me >
 *         Who has access: Anyone.
 * Then run setupSheets() ONCE from the editor, and set the API_KEY Script
 * Property to the same value as APPS_SCRIPT_API_KEY in backend/.env.
 *
 * Everything here resolves columns by header NAME, never by position in SCHEMA,
 * so a column that was dragged or appended still reads and writes the right
 * cells. setupSheets() only ever appends; it never renames, reorders or
 * rewrites a header that already exists.
 */

// ---------------------------------------------------------------- settings

var SETTINGS = {
  SPREADSHEET_ID: '',
  API_KEY: '',
};

/**
 * The deployment serves exactly one academic department. departmentId is the
 * permanent relationship key used across the frontend, backend, this bridge and
 * Google Sheets; it intentionally equals departmentCode so the two can never
 * drift apart in a record or a dropdown. Keep these four values in sync with
 * backend/src/config/department.js.
 */
var SINGLE_DEPARTMENT = {
  departmentId: 'CS01',
  departmentCode: 'CS01',
  departmentName: 'Computer Science and Engineering',
  status: 'active',
};

/** Every table whose rows carry departmentId/departmentName columns. */
var DEPARTMENT_OWNED_TABLES = [
  'Students', 'Users', 'Faculty', 'HODs', 'Subjects', 'Attendance',
  'AttendanceSessions', 'AttendancePdfs', 'FacultyPeriodAttendance',
  'AttendanceAuditLogs', 'AttendanceSettings', 'SubjectAllocations',
  'Materials', 'Assignments', 'AssignmentSubmissions', 'Marks', 'Timetable',
  'Exams', 'ExamNumberOptions', 'Announcements', 'StudentLetterRequests', 'LetterApprovalHistory',
  'LetterNotifications',
];

// ------------------------------------------------------------------ schema

var SCHEMA = {
  Students: [
    'studentId', 'registerNumber', 'name', 'email', 'phone', 'semester',
    'departmentId', 'departmentName', 'batch', 'section', 'status', 'createdAt', 'updatedAt',
  ],
  Users: [
    'userId', 'name', 'email', 'role', 'departmentId', 'departmentName',
    'passwordHash', 'status', 'studentId', 'facultyId', 'hodId', 'createdAt',
    'updatedAt', 'lastLoginAt',
  ],
  Departments: ['departmentId', 'departmentCode', 'departmentName', 'status', 'createdAt', 'updatedAt'],
  Faculty: [
    'facultyId', 'employeeId', 'name', 'email', 'phone', 'designation',
    'departmentId', 'departmentName', 'status', 'createdAt', 'updatedAt',
  ],
  HODs: [
    'hodId', 'employeeId', 'name', 'email', 'phone', 'designation',
    'departmentId', 'departmentName', 'status', 'createdAt', 'updatedAt',
  ],
  Subjects: [
    'subjectId', 'subjectCode', 'subjectName', 'semester', 'credits',
    'departmentId', 'departmentName', 'status', 'createdAt', 'updatedAt',
  ],
  Attendance: [
    'attendanceId', 'date', 'registerNumber', 'studentName', 'studentId',
    'subjectCode', 'subjectName', 'semester', 'departmentId', 'departmentName',
    'status', 'facultyId', 'facultyName', 'createdAt', 'updatedAt',
    'updatedBy', 'updatedByRole', 'attendanceSessionId', 'section',
    'periodNumber', 'startTime', 'endTime', 'markedAt',
  ],
  AttendanceSessions: [
    'sessionId', 'departmentId', 'departmentName', 'date', 'semester', 'section',
    'subjectCode', 'subjectName', 'periodNumber', 'startTime', 'endTime',
    'facultyId', 'facultyName', 'totalStudents', 'presentCount', 'absentCount',
    'odCount', 'percentage', 'verifiedAt', 'verifiedBy', 'verifiedByName',
    'createdAt', 'updatedAt', 'updatedBy',
  ],
  AttendancePdfs: [
    'pdfId', 'attendanceSessionId', 'fileName', 'fileId', 'version',
    'sourceUpdatedAt', 'subjectCode', 'date', 'periodNumber', 'semester',
    'section', 'generatedBy', 'generatedByName', 'generatedAt',
  ],
  FacultyPeriodAttendance: [
    'recordId', 'facultyId', 'facultyName', 'timetableId', 'subjectId',
    'subjectCode', 'subjectName', 'semester', 'section', 'periodNumber',
    'classroom', 'attendanceDate', 'scheduledStartTime', 'scheduledEndTime',
    'submissionDeadline', 'actualSubmissionTime', 'missedTimestamp',
    'submissionStatus', 'departmentId', 'departmentCode', 'departmentName',
    'createdAt', 'updatedAt', 'originalStatus', 'correctionReason',
    'pendingAttendanceJson', 'correctionDecisionReason', 'correctedBy',
    'correctedByName', 'correctedAt',
    'correctionRequestBy', 'correctionRequestByName', 'correctionRequestedAt',
    'correctionApprovedBy', 'correctionApprovedByName', 'correctionApprovedAt',
    'correctionApprovedFacultyId', 'correctionApprovedFacultyName',
    'correctionAuthorizedRegisterNumbers', 'correctionRemarks',
    'originalAttendanceJson', 'correctedAttendanceJson', 'correctionEditUsedAt',
  ],
  AttendanceAuditLogs: [
    'logId', 'recordId', 'action', 'previousStatus', 'newStatus', 'performedBy',
    'performedByName', 'performedByRole', 'reason', 'departmentId',
    'departmentCode', 'timestamp',
  ],
  AttendanceSettings: [
    'settingsId', 'departmentId', 'departmentCode', 'departmentName',
    'submissionWindowMinutes', 'graceMinutes', 'reminderMinutes', 'lookbackDays',
    'notificationLeadTimes', 'notificationsEnabled',
    'updatedBy', 'createdAt', 'updatedAt',
  ],
  StaffPeriodAlterations: [
    'alterationId', 'alterationType', 'alterationStatus', 'originalTimetableId',
    'exchangeWithTimetableId', 'exchangeGroupId', 'originalAllocationId',
    'replacementAllocationId', 'originalFacultyId', 'originalFacultyName',
    'replacementFacultyId', 'replacementFacultyName', 'subjectId', 'subjectCode',
    'subjectName', 'newSubjectCode', 'newSubjectName', 'semester', 'section',
    'newSemester', 'newSection', 'originalDay', 'originalPeriodNumber',
    'originalDate', 'originalStartTime', 'originalEndTime', 'newDay',
    'newPeriodNumber', 'newDate', 'newStartTime', 'newEndTime', 'reason',
    'alteredBy', 'alteredByName', 'alteredByRole', 'approvedBy', 'approvedByName',
    'approvedAt', 'departmentId', 'departmentName', 'createdAt', 'updatedAt',
  ],
  
  UserSessions: [
    'sessionId', 'userId', 'email', 'name', 'role', 'departmentId',
    'registerNumber', 'employeeId', 'deviceLabel', 'loginAt',
    'lastSeenAt', 'logoutAt', 'expiresAt', 'status',
  ],

  SubjectAllocations: [
    'allocationId', 'departmentId', 'departmentName', 'semester', 'subjectCode',
    'subjectName', 'facultyId', 'facultyName', 'assignedDate', 'assignedBy',
    'note', 'status', 'createdAt', 'updatedAt', 'section',
  ],
  Materials: [
    'materialId', 'title', 'description', 'subjectCode', 'subjectName', 'semester',
    'fileUrl', 'fileId', 'fileName', 'mimeType', 'fileSize', 'uploadedBy', 'uploadedById', 'departmentId',
    'departmentName', 'createdAt', 'updatedAt', 'facultyId', 'facultyName',
    'visibility', 'status', 'uploadDate', 'uploadedDate',
  ],
  Assignments: [
    'assignmentId', 'title', 'description', 'subjectCode', 'subjectName',
    'semester', 'assignedDate', 'dueDate', 'assignedBy', 'assignedById',
    'status', 'departmentId', 'departmentName', 'createdAt', 'updatedAt',
  ],
  AssignmentSubmissions: [
    'submissionId', 'assignmentId', 'studentId', 'registerNumber', 'studentName',
    'submittedAt', 'submissionNote', 'fileUrl', 'status', 'departmentId',
    'createdAt', 'updatedAt',
  ],
  Marks: [
    'marksId', 'registerNumber', 'studentName', 'studentId', 'subjectCode',
    'subjectName', 'semester', 'internalMark', 'assignmentMark', 'examMark',
    'semesterResult', 'departmentId', 'departmentName', 'createdAt', 'updatedAt',
    'updatedBy', 'updatedByRole',
  ],
  Timetable: [
    'timetableId', 'day', 'startTime', 'endTime', 'subjectCode', 'subjectName',
    'semester', 'facultyName', 'departmentId', 'departmentName',
    'createdAt', 'updatedAt', 'section', 'periodNumber', 'facultyId', 'updatedBy',
    'status',
  ],
  TimetableHistory: [
    'historyId', 'departmentId', 'departmentName', 'semester', 'section',
    'action', 'fileName', 'uploadedBy', 'uploadedByName', 'uploadedByRole',
    'rowCount', 'replacedRowCount', 'snapshotJson', 'notes', 'createdAt',
  ],
  Exams: [
    'examId', 'examName', 'examType', 'examNumber', 'subjectCode', 'subjectName', 'semester',
    'date', 'startTime', 'endTime', 'duration', 'examDetails', 'publishStatus',
    'room', 'departmentId', 'departmentName', 'createdAt', 'updatedAt',
  ],
  ExamNumberOptions: [
    'optionId', 'examType', 'examNumber', 'status', 'departmentId', 'departmentName',
    'createdAt', 'updatedAt',
  ],
  Announcements: [
    'announcementId', 'title', 'description', 'category', 'priority',
    'publishDate', 'targetRole', 'departmentId', 'departmentName', 'createdBy',
    'createdByName', 'createdAt', 'updatedAt', 'updatedBy',
  ],
  StudentLetterRequests: [
    'letterRequestId', 'studentId', 'studentUserId', 'registerNumber',
    'studentName', 'departmentId', 'departmentCode', 'departmentName',
    'semester', 'section', 'letterType', 'letterSubject', 'letterContent',
    'detailsJson', 'requestDate', 'requestedFromDate', 'requestedToDate',
    'requestedFromTime', 'requestedToTime', 'reason', 'supportingDocumentUrl',
    'documentUrl', 'pdfUrl', 'wordUrl', 'facultyId', 'facultyName',
    'facultyUserId', 'facultyDecision', 'facultyRemarks', 'facultyReviewedAt',
    'hodId', 'hodName', 'hodUserId', 'hodDecision', 'hodRemarks',
    'hodReviewedAt', 'requestStatus', 'finalDecisionAt', 'resubmissionOf',
    'submittedAt', 'createdAt', 'updatedAt',
  ],
  LetterApprovalHistory: [
    'historyId', 'letterRequestId', 'action', 'previousStatus', 'newStatus',
    'actorId', 'actorName', 'actorRole', 'remarks', 'departmentId', 'createdAt',
  ],
  LetterNotifications: [
    'letterNotificationId', 'letterRequestId', 'userId', 'recipientRole',
    'title', 'message', 'type', 'departmentId', 'isRead', 'createdAt',
  ],
  Notifications: [
    'notificationId', 'userId', 'title', 'message', 'type', 'isRead', 'readAt',
    'createdAt', 'link', 'entityType', 'entityId', 'recipientRole',
    'eventType', 'relatedRecordId', 'readStatus', 'recordId', 'timetableId',
    'allocationId', 'facultyId', 'facultyName', 'subjectId', 'subjectCode',
    'subjectName', 'semester', 'section', 'periodNumber', 'classroom',
    'notificationDate', 'scheduledPeriodStart', 'notificationStage',
    'minutesBefore', 'sentAt', 'deliveryStatus', 'departmentId', 'departmentCode',
  ],
  AuditLog: [
    'auditId', 'action', 'resource', 'recordId', 'performedBy',
    'performedByName', 'performedByRole', 'departmentId', 'detail', 'createdAt',
  ],
};

var PK = {
  Students: 'studentId',
  Users: 'userId',
  Departments: 'departmentId',
  Faculty: 'facultyId',
  HODs: 'hodId',
  Subjects: 'subjectId',
  Attendance: 'attendanceId',
  AttendanceSessions: 'sessionId',
  AttendancePdfs: 'pdfId',
  FacultyPeriodAttendance: 'recordId',
  AttendanceAuditLogs: 'logId',
  AttendanceSettings: 'settingsId',
  SubjectAllocations: 'allocationId',
  StaffPeriodAlterations: 'alterationId',
  UserSessions: 'sessionId',
  Materials: 'materialId',
  Assignments: 'assignmentId',
  AssignmentSubmissions: 'submissionId',
  Marks: 'marksId',
  Timetable: 'timetableId',
  TimetableHistory: 'historyId',
  Exams: 'examId',
  ExamNumberOptions: 'optionId',
  Announcements: 'announcementId',
  StudentLetterRequests: 'letterRequestId',
  LetterApprovalHistory: 'historyId',
  LetterNotifications: 'letterNotificationId',
  Notifications: 'notificationId',
  AuditLog: 'auditId',
};

var ID_PREFIX = {
  Students: 'STU',
  Users: 'USR',
  Departments: 'DEP',
  Faculty: 'FAC',
  HODs: 'HOD',
  Subjects: 'SUB',
  Attendance: 'ATT',
  AttendanceSessions: 'ATS',
  AttendancePdfs: 'PDF',
  FacultyPeriodAttendance: 'FPA',
  AttendanceAuditLogs: 'FAL',
  AttendanceSettings: 'FAS',
  SubjectAllocations: 'ALC',
  StaffPeriodAlterations: 'SPA',
  UserSessions: 'SES',
  Materials: 'MAT',
  Assignments: 'ASG',
  AssignmentSubmissions: 'SUBM',
  Marks: 'MRK',
  Timetable: 'TTB',
  TimetableHistory: 'TTH',
  Exams: 'EXM',
  ExamNumberOptions: 'EXN',
  Announcements: 'ANN',
  StudentLetterRequests: 'SLR',
  LetterApprovalHistory: 'LAH',
  LetterNotifications: 'LNT',
  Notifications: 'NTF',
  AuditLog: 'AUD',
};

/**
 * Every action name the backend sends -> the sheet that holds it.
 *
 * Both the singular and plural spelling are listed because the backend derives
 * write actions from a singular resource ("create_department") while reads use
 * the dataService table name ("departments"). Capitalising the token instead
 * would yield `Department`, which is not a sheet, so the mapping is explicit.
 *
 * The backend sends lowercase action names; the lookup is still lowered here so
 * "create_HOD", "create_hod" and "create_Hods" all resolve to the same sheet.
 */
var TABLE_BY_RESOURCE = {
  user: 'Users',
  users: 'Users',
  student: 'Students',
  students: 'Students',
  faculty: 'Faculty',
  hods: 'HODs',
  hod: 'HODs',
  department: 'Departments',
  departments: 'Departments',
  subject: 'Subjects',
  subjects: 'Subjects',
  subject_allocation: 'SubjectAllocations',
  subject_allocations: 'SubjectAllocations',
  staff_period_alteration: 'StaffPeriodAlterations',
  staff_period_alterations: 'StaffPeriodAlterations',
  user_session: 'UserSessions',
  user_sessions: 'UserSessions',
  attendance: 'Attendance',
  attendance_session: 'AttendanceSessions',
  attendance_sessions: 'AttendanceSessions',
  attendance_pdf: 'AttendancePdfs',
  attendance_pdfs: 'AttendancePdfs',
  faculty_period_attendance: 'FacultyPeriodAttendance',
  faculty_period_attendances: 'FacultyPeriodAttendance',
  attendance_audit_log: 'AttendanceAuditLogs',
  attendance_audit_logs: 'AttendanceAuditLogs',
  attendance_setting: 'AttendanceSettings',
  attendance_settings: 'AttendanceSettings',
  material: 'Materials',
  materials: 'Materials',
  assignment: 'Assignments',
  assignments: 'Assignments',
  assignment_submission: 'AssignmentSubmissions',
  assignment_submissions: 'AssignmentSubmissions',
  mark: 'Marks',
  marks: 'Marks',
  timetable: 'Timetable',
  timetable_history: 'TimetableHistory',
  timetablehistory: 'TimetableHistory',
  exam: 'Exams',
  exams: 'Exams',
  exam_number_option: 'ExamNumberOptions',
  exam_number_options: 'ExamNumberOptions',
  examnumberoption: 'ExamNumberOptions',
  examnumberoptions: 'ExamNumberOptions',
  announcement: 'Announcements',
  announcements: 'Announcements',
  student_letter_request: 'StudentLetterRequests',
  student_letter_requests: 'StudentLetterRequests',
  letter_approval_history: 'LetterApprovalHistory',
  letter_notifications: 'LetterNotifications',
  letter_notification: 'LetterNotifications',
  notification: 'Notifications',
  notifications: 'Notifications',
  audit_log: 'AuditLog',
};

/** Tables whose writes carry a departmentId that must match the actor's. */
var DEPARTMENT_FIELD = {
  Students: 'departmentId',
  Users: 'departmentId',
  Faculty: 'departmentId',
  HODs: 'departmentId',
  Subjects: 'departmentId',
  Attendance: 'departmentId',
  AttendanceSessions: 'departmentId',
  FacultyPeriodAttendance: 'departmentId',
  AttendanceAuditLogs: 'departmentId',
  AttendanceSettings: 'departmentId',
  SubjectAllocations: 'departmentId',
  StaffPeriodAlterations: 'departmentId',
  UserSessions: 'departmentId',
  Materials: 'departmentId',
  Assignments: 'departmentId',
  AssignmentSubmissions: 'departmentId',
  Marks: 'departmentId',
  Timetable: 'departmentId',
  TimetableHistory: 'departmentId',
  Exams: 'departmentId',
  ExamNumberOptions: 'departmentId',
  Announcements: 'departmentId',
  StudentLetterRequests: 'departmentId',
  LetterApprovalHistory: 'departmentId',
  LetterNotifications: 'departmentId',
};

// ----------------------------------------------------------------- plumbing

function props_() {
  return PropertiesService.getScriptProperties();
}

function setting_(name) {
  var stored = props_().getProperty(name);
  return String(stored || SETTINGS[name] || '').trim();
}

function getSpreadsheet_() {
  var id = setting_('SPREADSHEET_ID');
  if (id) return SpreadsheetApp.openById(id);

  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;

  throw new Error(
    'Spreadsheet is not connected. Set the SPREADSHEET_ID Script Property, ' +
      'or bind this script to the target spreadsheet.'
  );
}

function getSheet_(table) {
  var sheet = getSpreadsheet_().getSheetByName(table);
  if (!sheet) {
    throw new Error(
      'Sheet "' + table + '" does not exist. Run setupSheets() once from the ' +
        'Apps Script editor, then redeploy.'
    );
  }
  return sheet;
}

/** Header names in sheet order, trimmed. Empty when the sheet is untouched. */
function headers_(sheet) {
  if (sheet.getLastRow() === 0) return [];
  var width = sheet.getLastColumn();
  if (!width) return [];
  return sheet
    .getRange(1, 1, 1, width)
    .getValues()[0]
    .map(function (cell) {
      return String(cell === null || cell === undefined ? '' : cell).trim();
    });
}

/** Sheets coerce anything date-looking into a Date; the API contract is ISO. */
function normalizeCell_(value) {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function nowIso_() {
  return new Date().toISOString();
}

function newId_(table) {
  var prefix = ID_PREFIX[table] || 'ROW';
  return prefix + '-' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();
}

function cellValue_(value) {
  return value === undefined || value === null ? '' : normalizeCell_(value);
}

/**
 * Fail closed: no API_KEY Script Property means nothing is served, because an
 * open bridge would let anyone read every user's row and rewrite the sheets.
 */
function assertAuthorized_(key) {
  var expected = setting_('API_KEY');
  if (!expected) {
    throw new Error(
      'Unauthorized request. The API_KEY Script Property is not set on this ' +
        'deployment, so every call is refused. Set it to the same value as ' +
        'APPS_SCRIPT_API_KEY in backend/.env.'
    );
  }
  var given = String(key || '').trim();
  if (!given || given !== expected) {
    throw new Error('Unauthorized request');
  }
}

// --------------------------------------------------------------- read/write

/**
 * Every declared column is present on the row, even when the sheet predates it
 * and has no such column - those read as '' rather than undefined, so the
 * backend never has to guard for a missing key.
 */
function readSheet_(table) {
  var sheet = getSheet_(table);
  var cols = headers_(sheet);
  if (!cols.length) return [];

  var declared = SCHEMA[table] || cols;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  var values = sheet.getRange(2, 1, lastRow - 1, cols.length).getValues();
  var rows = [];
  for (var r = 0; r < values.length; r += 1) {
    var row = {};
    for (var c = 0; c < cols.length; c += 1) {
      if (!cols[c]) continue;
      var cell = values[r][c];
      // A TIME cell reads back as a Date on the 1899-12-30 epoch; toISOString()
      // stamps it with that century's historical timezone offset and mangles the
      // wall clock (09:00 becomes 1899-12-30T03:38:50Z for Asia/Kolkata's LMT).
      // Every consumer of startTime/endTime expects plain "HH:MM".
      if (cell instanceof Date && (cols[c] === 'startTime' || cols[c] === 'endTime')) {
        row[cols[c]] = Utilities.formatDate(cell, Session.getScriptTimeZone(), 'HH:mm');
      } else {
        row[cols[c]] = normalizeCell_(cell);
      }
    }
    for (var d = 0; d < declared.length; d += 1) {
      if (!(declared[d] in row)) row[declared[d]] = '';
    }
    rows.push(row);
  }
  return rows;
}

function findRowNumber_(sheet, table, id) {
  var cols = headers_(sheet);
  var pk = PK[table];
  var pkIndex = cols.indexOf(pk);
  if (pkIndex < 0) {
    throw new Error('Sheet "' + table + '" has no "' + pk + '" column. Run setupSheets().');
  }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  var ids = sheet.getRange(2, pkIndex + 1, lastRow - 1, 1).getValues();
  var target = String(id === null || id === undefined ? '' : id).trim();
  for (var i = 0; i < ids.length; i += 1) {
    if (String(ids[i][0] === null || ids[i][0] === undefined ? '' : ids[i][0]).trim() === target) {
      return i + 2;
    }
  }
  return -1;
}

/** Patch only the columns the sheet actually has; everything else is left alone. */
function updateRow_(table, id, patch) {
  var sheet = getSheet_(table);
  var rowNumber = findRowNumber_(sheet, table, id);
  if (rowNumber < 0) return null;

  var cols = headers_(sheet);
  var fields = patch || {};
  var applied = {};

  Object.keys(fields).forEach(function (key) {
    var index = cols.indexOf(key);
    if (index < 0) return;
    var value = cellValue_(fields[key]);
    sheet.getRange(rowNumber, index + 1, 1, 1).setValue(value);
    applied[key] = value;
  });

  if (cols.indexOf('updatedAt') >= 0 && !('updatedAt' in fields)) {
    sheet.getRange(rowNumber, cols.indexOf('updatedAt') + 1, 1, 1).setValue(nowIso_());
  }

  return readSheet_(table)[rowNumber - 2] || applied;
}

function appendRows_(table, records) {
  var list = (records || []).filter(function (r) {
    return r && typeof r === 'object';
  });
  if (!list.length) return [];

  var sheet = getSheet_(table);
  var cols = headers_(sheet);
  if (!cols.length) {
    cols = SCHEMA[table] || [];
    sheet.getRange(1, 1, 1, cols.length).setValues([cols]);
  }

  var width = cols.length;
  var matrix = list.map(function (record) {
    var line = new Array(width);
    for (var i = 0; i < width; i += 1) line[i] = cellValue_(record[cols[i]]);
    return line;
  });

  sheet.getRange(sheet.getLastRow() + 1, 1, list.length, width).setValues(matrix);
  return list;
}

/** Defaults applied on create so a row is never born with a blank status. */
function stampDefaults_(table, record, cols) {
  var out = {};
  Object.keys(record || {}).forEach(function (key) {
    out[key] = cellValue_(record[key]);
  });

  if (cols.indexOf(PK[table]) >= 0 && !out[PK[table]]) out[PK[table]] = newId_(table);
  if (cols.indexOf('createdAt') >= 0 && !out.createdAt) out.createdAt = nowIso_();
  if (cols.indexOf('updatedAt') >= 0 && !out.updatedAt) out.updatedAt = out.createdAt || nowIso_();
  if (cols.indexOf('status') >= 0 && !out.status) out.status = 'active';
  if (cols.indexOf('isRead') >= 0 && !out.isRead) out.isRead = 'FALSE';

  return out;
}

function createRows_(table, records) {
  var list = (records || []).filter(function (r) {
    return r && typeof r === 'object';
  });
  if (!list.length) return [];

  var sheet = getSheet_(table);
  var cols = headers_(sheet);
  if (!cols.length) {
    cols = SCHEMA[table] || [];
    sheet.getRange(1, 1, 1, cols.length).setValues([cols]);
  }

  return appendRows_(table, list.map(function (record) {
    return stampDefaults_(table, record, cols);
  }));
}

/**
 * Update the first row matching every key column, or append when none matches.
 * The patch never has to carry the primary key: it comes from the matched row,
 * so an upsert cannot blank the id or duplicate the row.
 */
function upsertBy_(table, keys, patch) {
  var sheet = getSheet_(table);
  var cols = headers_(sheet);
  var keyCols = (keys || []).filter(function (k) {
    return cols.indexOf(k) >= 0;
  });

  if (cols.length && keyCols.length) {
    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var values = sheet.getRange(2, 1, lastRow - 1, cols.length).getValues();
      for (var r = 0; r < values.length; r += 1) {
        var matched = keyCols.every(function (key) {
          var index = cols.indexOf(key);
          return String(values[r][index] === null || values[r][index] === undefined ? '' : values[r][index]).trim() ===
            String(patch[key] === null || patch[key] === undefined ? '' : patch[key]).trim();
        });
        if (matched) {
          var pkIndex = cols.indexOf(PK[table]);
          return updateRow_(table, values[r][pkIndex], patch);
        }
      }
    }
  }

  return createRows_(table, [patch])[0];
}

function deleteRow_(table, id) {
  var sheet = getSheet_(table);
  var rowNumber = findRowNumber_(sheet, table, id);
  if (rowNumber < 0) return null;
  var existing = readSheet_(table)[rowNumber - 2] || null;
  sheet.deleteRow(rowNumber);
  return existing;
}

// -------------------------------------------------------------- permissions

/**
 * The backend already scopes every write by the authenticated session, but it
 * is not the only thing standing between a bug and cross-department data. This
 * is the second gate: an admin may write any department, anyone else may only
 * write their own, and a write with no actor at all is refused.
 */
function assertDepartment_(table, record, id, actor) {
  var field = DEPARTMENT_FIELD[table];
  if (!field) return;

  if (!actor || !actor.userId) {
    throw new Error(
      'Unauthorized write to ' + table + '. The actor is missing, so the ' +
        'department cannot be verified.'
    );
  }

  var role = String(actor.role || '').toLowerCase();
  if (role === 'admin') return;

  var actorDepartment = String(actor.departmentId || '').trim();

  // A patch may not restate the department, so fall back to the stored row.
  var rowDepartment = String(record && record[field] ? record[field] : '').trim();
  if (!rowDepartment && id !== undefined && id !== null && id !== '') {
    var existing = readSheet_(table).filter(function (row) {
      return String(row[PK[table]] === null || row[PK[table]] === undefined ? '' : row[PK[table]]).trim() ===
        String(id).trim();
    })[0];
    if (existing) rowDepartment = String(existing[field] || '').trim();
  }

  if (!rowDepartment) return;
  if (!actorDepartment) {
    throw new Error(
      'Unauthorized write to ' + table + '. Your account has no department, so it ' +
        'cannot write a row that belongs to ' + rowDepartment + '.'
    );
  }
  if (actorDepartment !== rowDepartment) {
    throw new Error(
      'Unauthorized write to ' + table + '. Your department (' + actorDepartment +
        ') does not match the row department (' + rowDepartment + ').'
    );
  }
}


/**
 * Send in-app notifications only to active users in the same department.
 * The frontend must read the Notifications sheet for these to appear in the UI.
 */
function notifyDepartment_(departmentId, title, message, type, targetRoles, entity) {
  var dept = String(departmentId || '').trim();
  if (!dept) return [];
  var allowed = (targetRoles || ['student', 'faculty', 'hod'])
    .map(function (role) { return String(role).toLowerCase(); });
  var users = readSheet_('Users');
  var now = nowIso_();
  // Deep-link target for the notification, so the student portal can open the
  // actual content record instead of a dead-end text line.
  var link = (entity && entity.link) || '';
  var entityType = (entity && entity.entityType) || '';
  var entityId = (entity && entity.entityId) || '';
  var notifications = users.filter(function (user) {
    var role = String(user.role || '').toLowerCase();
    var status = String(user.status || 'active').toLowerCase();
    return String(user.departmentId || '').trim() === dept &&
      allowed.indexOf(role) >= 0 &&
      status !== 'inactive' && status !== 'disabled';
  }).map(function (user) {
    return {
      notificationId: newId_('Notifications'),
      userId: user.userId,
      title: title,
      message: message,
      type: type || 'update',
      isRead: 'FALSE',
      readAt: '',
      createdAt: now,
      link: link,
      entityType: entityType,
      entityId: entityId
    };
  });
  return notifications.length ? createRows_('Notifications', notifications) : [];
}

function notifyAttendanceStudents_(records) {
  var users = readSheet_('Users');
  var created = [];
  (records || []).forEach(function (record) {
    var studentId = String(record.studentId || '').trim();
    var regNo = String(record.registerNumber || '').trim();
    var user = users.filter(function (u) {
      return String(u.role || '').toLowerCase() === 'student' &&
        String(u.departmentId || '').trim() === String(record.departmentId || '').trim() &&
        ((studentId && String(u.studentId || '').trim() === studentId) ||
         (!studentId && regNo && String(u.registerNumber || '').trim() === regNo));
    })[0];
    if (user && user.userId) {
      created = created.concat(createRows_('Notifications', [{
        notificationId: newId_('Notifications'),
        userId: user.userId,
        title: 'Attendance updated',
        message: 'Attendance for ' + String(record.subjectName || record.subjectCode || 'your subject') +
          ' on ' + String(record.date || '') + ' is ' + String(record.status || 'updated') + '.',
        type: 'attendance',
        isRead: 'FALSE',
        readAt: '',
        createdAt: nowIso_(),
        link: '/student/attendance',
        entityType: 'attendance',
        entityId: String(record.attendanceId || record.studentId || record.registerNumber || '')
      }]));
    }
  });
  return created;
}

// ------------------------------------------------------------------- setup

/**
 * Create any missing sheet and append any missing column. Safe to run
 * repeatedly: it never renames, reorders or rewrites a header that already
 * exists, so data under those headers keeps its meaning.
 *
 * Run it once per deployment that changes SCHEMA.
 */
function setupSheets() {
  var ss = getSpreadsheet_();
  var created = [];
  var appended = [];
  var outOfOrder = [];

  Object.keys(SCHEMA).forEach(function (table) {
    var declared = SCHEMA[table];
    var sheet = ss.getSheetByName(table);

    if (!sheet) {
      sheet = ss.insertSheet(table);
      sheet.getRange(1, 1, 1, declared.length).setValues([declared]);
      try {
        sheet.setFrozenRows(1);
        sheet.getRange(1, 1, 1, declared.length).setFontWeight('bold');
      } catch (error) {
        // Formatting is cosmetic; never let it abort the migration.
      }
      created.push(table);
      return;
    }

    var cols = headers_(sheet);
    if (!cols.length) {
      sheet.getRange(1, 1, 1, declared.length).setValues([declared]);
      created.push(table + ' (header row)');
      return;
    }

    var missing = declared.filter(function (name) {
      return cols.indexOf(name) < 0;
    });
    if (missing.length) {
      // Appended to the RIGHT of the current last column so existing values
      // never end up under a different label.
      sheet.getRange(1, cols.length + 1, 1, missing.length).setValues([missing]);
      appended.push(table + ': ' + missing.join(', '));
    }

    var present = declared.filter(function (name) {
      return cols.indexOf(name) >= 0;
    });
    var sheetOrder = cols.filter(function (name) {
      return present.indexOf(name) >= 0;
    });
    if (present.join('|') !== sheetOrder.join('|')) outOfOrder.push(table);
  });

  return { created: created, appended: appended, outOfOrder: outOfOrder };
}

function listSheets_() {
  var ss = getSpreadsheet_();
  var names = Object.keys(SCHEMA);
  return names.filter(function (table) {
    return !!ss.getSheetByName(table);
  });
}

/**
 * Bootstrap the first administrator account.
 *
 * Run ONCE from the Apps Script editor (Run > Run function >
 * createInitialAdmin_) while signed in as the deploying account. It writes the
 * Users row directly, so it works before the bridge key is set and before any
 * admin exists who could authorise a normal create.
 *
 * Apps Script cannot run bcrypt, so - exactly as passwordHash.js expects - the
 * password is stored as an iterated HMAC-SHA256 digest
 * (`hmac-sha256$<iterations>$<salt>$<digest>`). The backend accepts that format
 * for the first sign-in and rewrites it as bcrypt the first time the password is
 * changed from the account's own profile page.
 *
 * Defaults to the project's first administrator when called with no arguments.
 * Refuses to run while an active administrator already exists, so it can never
 * silently reset the password of a live admin account.
 */
function createInitialAdmin_(email, name, password) {
  var adminEmail = String(email || 'admin9799@gmail.com').trim().toLowerCase();
  var adminName = String(name || 'Administrator').trim() || 'Administrator';
  var adminPassword = String(password || 'pass@9799');

  var existing = readSheet_('Users').filter(function (user) {
    return String(user.role || '').toLowerCase() === 'admin' &&
      String(user.status || 'active').toLowerCase() === 'active';
  });
  if (existing.length) {
    return 'An active administrator already exists (' + existing[0].email +
      '). createInitialAdmin_ only runs while none exists.';
  }

  var salt = Utilities.getUuid();
  var iterations = 20000;
  createRows_('Users', [{
    name: adminName,
    email: adminEmail,
    role: 'admin',
    departmentId: '',
    departmentName: '',
    passwordHash: bootstrapHash_(adminPassword, salt, iterations),
    status: 'active',
  }]);
  return 'Administrator created: ' + adminEmail;
}

/**
 * Iterated HMAC-SHA256 KDF, byte-for-byte compatible with verifyPassword() in
 * backend/src/services/passwordHash.js. bcrypt is unavailable on the Apps Script
 * runtime, so this is the only place a non-bcrypt hash is written, and only for
 * the very first administrator.
 */
function bootstrapHash_(plain, salt, iterations) {
  var digest = String(plain);
  for (var i = 0; i < iterations; i += 1) {
    digest = Utilities.base64Encode(
      Utilities.computeHmacSha256Signature(digest, salt, Utilities.Charset.US_ASCII)
    );
  }
  return 'hmac-sha256$' + iterations + '$' + salt + '$' + digest;
}

// ----------------------------------------------------------------- single department

/**
 * Collapse the spreadsheet to the one supported department (CS01).
 *
 * 1. Delivers exactly one Departments row, carrying the canonical id / code /
 *    name / status, and removes every other department row.
 * 2. Reassigns every department-scoped row (Students, Users except admins,
 *    Faculty, HODs, Subjects, Attendance, ... ) to departmentId CS01 and the
 *    canonical departmentName, so no record can belong to a department the UI can
 *    no longer represent.
 *
 * Idempotent and safe to re-run: rows that already carry CS01 are left
 * untouched, and running it when everything is already CS01 changes nothing.
 */
function ensureSingleDepartment_() {
  // Guarantee every declared table exists so the migration cannot hit a
  // "sheet does not exist" error halfway through. setupSheets() only appends
  // missing columns and never rewrites existing values.
  setupSheets();

  var report = {
    departmentId: SINGLE_DEPARTMENT.departmentId,
    departmentRowsRemoved: 0,
    rowsReassigned: 0,
    usersReassigned: 0,
    tablesSkipped: [],
  };

  report.departmentRowsRemoved = collapseDepartments_();

  DEPARTMENT_OWNED_TABLES.forEach(function (table) {
    var changed = reassignDepartment_(table);
    if (changed === null) {
      report.tablesSkipped.push(table);
    } else if (table === 'Users') {
      report.usersReassigned += changed;
    } else {
      report.rowsReassigned += changed;
    }
  });

  return report;
}

/**
 * Rewrite the Departments sheet so it holds exactly one row with the canonical
 * values. Returns the number of other department rows that were removed.
 */
function collapseDepartments_() {
  var sheet = getSheet_('Departments');
  var cols = headers_(sheet);
  var lastRow = sheet.getLastRow();
  var kept = null;
  var keptIndex = -1;

  if (lastRow >= 2 && cols.length) {
    var idIdx = cols.indexOf('departmentId');
    var codeIdx = cols.indexOf('departmentCode');
    var values = sheet.getRange(2, 1, lastRow - 1, cols.length).getValues();
    for (var r = 0; r < values.length; r += 1) {
      var id = String(idIdx >= 0 ? values[r][idIdx] : '').trim().toUpperCase();
      var code = String(codeIdx >= 0 ? values[r][codeIdx] : '').trim().toUpperCase();
      if (id === SINGLE_DEPARTMENT.departmentId || code === SINGLE_DEPARTMENT.departmentCode) {
        kept = values[r];
        keptIndex = r;
        break;
      }
    }
    // Delete every other row bottom-up so row indices stay valid.
    var removed = 0;
    for (var r2 = lastRow - 1; r2 >= 0; r2 -= 1) {
      if (r2 === keptIndex) continue;
      sheet.deleteRow(r2 + 2);
      removed += 1;
    }
  }

  var patch = {
    departmentId: SINGLE_DEPARTMENT.departmentId,
    departmentCode: SINGLE_DEPARTMENT.departmentCode,
    departmentName: SINGLE_DEPARTMENT.departmentName,
    status: SINGLE_DEPARTMENT.status,
  };
  if (kept && cols.indexOf('createdAt') >= 0 && kept[cols.indexOf('createdAt')]) {
    patch.createdAt = kept[cols.indexOf('createdAt')];
  }

  var rows = readSheet_('Departments');
  if (rows.length) {
    // The remaining row (if any) gets its id/code/name normalised in place.
    updateRow_('Departments', String(rows[0].departmentId || ''), patch);
  } else {
    createRows_('Departments', [patch]);
  }

  return lastRow >= 2 && cols.length ? lastRow - 1 - (kept ? 1 : 0) : 0;
}

/**
 * Reassign every row of `table` to departmentId CS01 / the canonical name.
 * Admin rows on Users keep an empty department. Returns the number of rows whose
 * departmentId actually changed, or null when the table is not present.
 */
function reassignDepartment_(table) {
  var sheet;
  try {
    sheet = getSheet_(table);
  } catch (error) {
    return null;
  }

  var cols = headers_(sheet);
  if (!cols.length) return 0;
  var idIdx = cols.indexOf('departmentId');
  var nameIdx = cols.indexOf('departmentName');
  if (idIdx < 0 && nameIdx < 0) return 0;

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;

  var roleIdx = cols.indexOf('role');
  var values = sheet.getRange(2, 1, lastRow - 1, cols.length).getValues();
  var idCol = [];
  var nameCol = [];
  var changed = 0;

  for (var r = 0; r < values.length; r += 1) {
    if (table === 'Users' && roleIdx >= 0 && String(values[r][roleIdx] || '').toLowerCase() === 'admin') {
      if (idIdx >= 0) idCol.push('');
      if (nameIdx >= 0) nameCol.push('');
      continue;
    }
    if (String(idIdx >= 0 ? values[r][idIdx] || '' : '').trim() !== SINGLE_DEPARTMENT.departmentId) {
      changed += 1;
    }
    if (idIdx >= 0) idCol.push(SINGLE_DEPARTMENT.departmentId);
    if (nameIdx >= 0) nameCol.push(SINGLE_DEPARTMENT.departmentName);
  }

  if (idIdx >= 0) {
    sheet.getRange(2, idIdx + 1, values.length, 1).setValues(idCol.map(function (v) { return [v]; }));
  }
  if (nameIdx >= 0) {
    sheet.getRange(2, nameIdx + 1, values.length, 1).setValues(nameCol.map(function (v) { return [v]; }));
  }
  return changed;
}

/**
 * Run from the Apps Script editor (Run > Run function > setupSingleDepartment)
 * or, once the API_KEY Script Property is set, via the backend
 * (POST /api/departments/migrate as an admin). Idempotent.
 */
function setupSingleDepartment() {
  return JSON.stringify(ensureSingleDepartment_());
}

// ------------------------------------------------- attendance + timetable

/**
 * Concurrency guard. A period's attendance and a timetable cell are read-modify-
 * write operations, so two simultaneous saves would otherwise interleave and
 * leave the session totals (or a conflict check) computed from stale rows.
 */
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (error) {
    throw new Error('Another save is in progress. Wait a moment and try again.');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function timeToMinutes_(value) {
  var parts = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!parts) return NaN;
  return Number(parts[1]) * 60 + Number(parts[2]);
}

function sectionOf_(value) {
  var section = String(value === null || value === undefined ? '' : value).trim().toUpperCase();
  return section || 'A';
}

function periodNumber_(value) {
  var n = Number(value);
  return Number.isFinite(n) && n >= 1 && n <= 20 ? Math.floor(n) : '';
}

function round2_(n) {
  return Math.round(n * 100) / 100;
}

/** Live totals for one session, recomputed from its Attendance rows. */
function sessionTotals_(sessionId) {
  var rows = readSheet_('Attendance').filter(function (r) {
    return String(r.attendanceSessionId || '').trim() === String(sessionId).trim();
  });
  var present = 0;
  var absent = 0;
  var od = 0;
  rows.forEach(function (r) {
    var status = String(r.status || '').toLowerCase();
    if (status === 'present') present += 1;
    else if (status === 'absent') absent += 1;
    else if (status === 'on_duty') od += 1;
  });
  // OD students attended, but the percentage stays present / (present + absent)
  // so an approved duty never inflates or deflates the attendance ratio.
  var graded = present + absent;
  return {
    totalStudents: rows.length,
    presentCount: present,
    absentCount: absent,
    odCount: od,
    percentage: graded ? round2_((present / graded) * 100) : 0,
  };
}

function findSessionByUniqueKey_(filters) {
  var departmentId = String(filters.departmentId || '').trim();
  var date = String(filters.date || '').trim();
  var semester = String(Number(filters.semester) || '');
  var section = sectionOf_(filters.section);
  var subjectCode = String(filters.subjectCode || '').trim().toUpperCase();
  var period = String(periodNumber_(filters.periodNumber));
  return readSheet_('AttendanceSessions').filter(function (row) {
    return String(row.departmentId || '').trim() === departmentId &&
      String(row.date || '').trim() === date &&
      String(Number(row.semester) || '') === semester &&
      sectionOf_(row.section) === section &&
      String(row.subjectCode || '').trim().toUpperCase() === subjectCode &&
      String(periodNumber_(row.periodNumber)) === period;
  })[0] || null;
}

function findSessionById_(sessionId) {
  return readSheet_('AttendanceSessions').filter(function (row) {
    return String(row.sessionId || '').trim() === String(sessionId || '').trim();
  })[0] || null;
}

function findPdfForSession_(sessionId) {
  return readSheet_('AttendancePdfs').filter(function (row) {
    return String(row.attendanceSessionId || '').trim() === String(sessionId || '').trim();
  })[0] || null;
}

/**
 * save_attendance_session — create or reopen the attendance of ONE period.
 *
 * A session is uniquely identified by department + date + semester + section +
 * subject + period. When one already exists the same rows are updated in place
 * (never duplicated), and body.override must be true — the same audited-reopen
 * policy the legacy save_attendance path follows.
 */
function saveAttendanceSession_(body, actor) {
  var header = body.record || {};
  var entries = Array.isArray(body.records) ? body.records : [];
  if (!entries.length) throw new Error('No student attendance rows were supplied.');

  assertDepartment_('AttendanceSessions', header, null, actor);

  var now = nowIso_();
  var section = sectionOf_(header.section);
  var period = periodNumber_(header.periodNumber);
  if (period === '') throw new Error('A valid period number (1-20) is required.');
  var start = String(header.startTime || '').trim();
  var end = String(header.endTime || '').trim();
  if (start && end && !(timeToMinutes_(end) > timeToMinutes_(start))) {
    throw new Error('Period end time must be later than the start time.');
  }

  var existingSession = findSessionByUniqueKey_(header);
  if (existingSession && !body.override) {
    throw new Error(
      'Attendance for this subject, section and period on ' + String(header.date) +
      ' already exists. Resubmit with override to reopen it.'
    );
  }

  // Rows marked before sessions existed (or by the legacy path) carry no
  // attendanceSessionId. They are adopted into this session instead of being
  // duplicated: a student must never end up with two rows for one class.
  var entryReg = {};
  entries.forEach(function (entry) {
    entryReg[String(entry.registerNumber || '').trim().toUpperCase()] = true;
  });
  var adoption = readSheet_('Attendance').filter(function (r) {
    if (!entryReg[String(r.registerNumber || '').trim().toUpperCase()]) return false;
    if (String(r.date || '').trim() !== String(header.date || '').trim()) return false;
    if (String(r.subjectCode || '').trim().toUpperCase() !== String(header.subjectCode || '').trim().toUpperCase()) return false;
    if (Number(r.semester) !== Number(header.semester)) return false;
    if (String(header.departmentId || '').trim() && String(r.departmentId || '').trim() !== String(header.departmentId || '').trim()) return false;
    var rowSession = String(r.attendanceSessionId || '').trim();
    // Rows from a different period's session on the same day stay untouched.
    if (rowSession && (!existingSession || rowSession !== existingSession.sessionId)) return false;
    return true;
  });
  if (!existingSession && adoption.length && !body.override) {
    throw new Error(
      'Attendance for ' + adoption.length + ' student(s) already exists for this subject on ' +
      String(header.date) + ' (marked without a period). Resubmit with override to move it ' +
      'into this session.'
    );
  }
  var adoptedByReg = {};
  adoption.forEach(function (r) {
    adoptedByReg[String(r.registerNumber || '').trim().toUpperCase()] = r;
  });

  var sessionId = existingSession ? existingSession.sessionId : newId_('AttendanceSessions');
  var sessionPatch = {
    sessionId: sessionId,
    departmentId: String(header.departmentId || '').trim(),
    departmentName: String(header.departmentName || '').trim(),
    date: String(header.date || '').trim(),
    semester: Number(header.semester),
    section: section,
    subjectCode: String(header.subjectCode || '').trim().toUpperCase(),
    subjectName: String(header.subjectName || '').trim(),
    periodNumber: period,
    startTime: start,
    endTime: end,
    facultyId: String(header.facultyId || '').trim(),
    facultyName: String(header.facultyName || '').trim(),
    updatedBy: String((actor && actor.userId) || ''),
    updatedAt: now,
  };

  var session;
  if (existingSession) {
    session = updateRow_('AttendanceSessions', sessionId, sessionPatch);
  } else {
    sessionPatch.createdAt = now;
    session = createRows_('AttendanceSessions', [sessionPatch])[0];
  }

  var saved = entries.map(function (entry) {
    var reg = String(entry.registerNumber || '').trim().toUpperCase();
    var patch = {
      attendanceSessionId: sessionId,
      date: sessionPatch.date,
      registerNumber: String(entry.registerNumber || '').trim(),
      studentName: String(entry.studentName || '').trim(),
      studentId: String(entry.studentId || '').trim(),
      subjectCode: sessionPatch.subjectCode,
      subjectName: sessionPatch.subjectName,
      semester: sessionPatch.semester,
      section: section,
      periodNumber: period,
      startTime: start,
      endTime: end,
      departmentId: sessionPatch.departmentId,
      departmentName: sessionPatch.departmentName,
      status: String(entry.status || '').toLowerCase(),
      facultyId: sessionPatch.facultyId,
      facultyName: sessionPatch.facultyName,
      updatedAt: now,
      updatedBy: sessionPatch.updatedBy,
      updatedByRole: String((actor && actor.role) || ''),
    };
    var adopted = adoptedByReg[reg];
    if (adopted) {
      // Legacy rows predate the markedAt column; backfill it once.
      if (!adopted.markedAt) patch.markedAt = now;
      return updateRow_('Attendance', adopted.attendanceId, patch);
    }
    patch.markedAt = now;
    return createRows_('Attendance', [patch])[0];
  });

  var totals = sessionTotals_(sessionId);
  session = updateRow_('AttendanceSessions', sessionId, totals) || session;
  Object.keys(totals).forEach(function (key) { session[key] = totals[key]; });
  session.attendanceSessionId = sessionId;
  notifyAttendanceStudents_(saved);
  return { session: session, records: saved, reopened: Boolean(existingSession) };
}

/** HTML entity escape so a student name can never break the PDF layout. */
function escapeHtml_(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

var PDF_ROWS_PER_PAGE = 26;

/**
 * A4 attendance register. Rows are chunked into fixed-size pages so the table
 * header, the page number ("Page x of y") and the signature block are exact —
 * the Apps Script HTML->PDF converter ignores CSS paged media, so a single long
 * table would lose both.
 */
function buildAttendancePdfHtml_(session, records, generatedAt) {
  var totals = sessionTotals_(session.sessionId);
  var pages = [];
  for (var i = 0; i < records.length; i += PDF_ROWS_PER_PAGE) {
    pages.push(records.slice(i, i + PDF_ROWS_PER_PAGE));
  }
  if (!pages.length) pages.push([]);

  // Latest marking time across the register rows, shown so the printed PDF
  // proves when the attendance was actually taken.
  var markedAt = '';
  (records || []).forEach(function (r) {
    var value = String(r.markedAt || '');
    if (value > markedAt) markedAt = value;
  });
  var markedAtLabel = markedAt ? markedAt.replace('T', ' ').replace(/\.\d+Z?$/, '').replace('Z', '') + ' IST' : '-';

  var statusLabel = { present: 'Present', absent: 'Absent', on_duty: 'On Duty' };
  var meta = '' +
    '<table class="meta">' +
    '<tr>' +
    '<td><span class="label">Date</span><span class="value">' + escapeHtml_(session.date) + '</span></td>' +
    '<td><span class="label">Semester</span><span class="value">' + escapeHtml_(session.semester) + '</span></td>' +
    '<td><span class="label">Section</span><span class="value">' + escapeHtml_(sectionOf_(session.section)) + '</span></td>' +
    '<td><span class="label">Period</span><span class="value">' + escapeHtml_(session.periodNumber) +
    (session.startTime && session.endTime
      ? ' (' + escapeHtml_(session.startTime) + ' - ' + escapeHtml_(session.endTime) + ')'
      : '') +
    '</span></td>' +
    '<td><span class="label">Marked At</span><span class="value">' + escapeHtml_(markedAtLabel) + '</span></td>' +
    '</tr>' +
    '<tr>' +
    '<td colspan="2"><span class="label">Subject</span><span class="value">' +
    escapeHtml_(session.subjectCode) + ' - ' + escapeHtml_(session.subjectName) + '</span></td>' +
    '<td colspan="3"><span class="label">Faculty</span><span class="value">' +
    escapeHtml_(session.facultyName || '-') + '</span></td>' +
    '</tr>' +
    '</table>';

  var body = pages.map(function (rows, pageIndex) {
    var isLast = pageIndex === pages.length - 1;
    var rowsHtml = rows.map(function (r, idx) {
      return '<tr>' +
        '<td class="num">' + (pageIndex * PDF_ROWS_PER_PAGE + idx + 1) + '</td>' +
        '<td class="mono">' + escapeHtml_(r.registerNumber) + '</td>' +
        '<td>' + escapeHtml_(r.studentName) + '</td>' +
        '<td class="status ' + escapeHtml_(String(r.status || '').toLowerCase()) + '">' +
        escapeHtml_(statusLabel[String(r.status || '').toLowerCase()] || r.status || '-') +
        '</td>' +
        '</tr>';
    }).join('');

    var summaryHtml = isLast
      ? '<table class="summary">' +
        '<tr>' +
        '<td><span class="label">Total students</span><span class="value">' + totals.totalStudents + '</span></td>' +
        '<td><span class="label">Present</span><span class="value">' + totals.presentCount + '</span></td>' +
        '<td><span class="label">Absent</span><span class="value">' + totals.absentCount + '</span></td>' +
        '<td><span class="label">On Duty</span><span class="value">' + totals.odCount + '</span></td>' +
        '<td><span class="label">Attendance %</span><span class="value">' + totals.percentage + '%</span></td>' +
        '</tr>' +
        '</table>' +
        '<table class="signatures"><tr>' +
        '<td><div class="sign-line"></div>Faculty Signature</td>' +
        '<td><div class="sign-line"></div>HOD Verification &amp; Signature</td>' +
        '</tr></table>'
      : '';

    return '<div class="page">' +
      '<div class="page-header">' +
      '<div class="college">HINDUSTHAN</div>' +
      '<div class="department">Department of ' + escapeHtml_(session.departmentName || 'Computer Science and Engineering') +
      ' (' + escapeHtml_(session.departmentId || 'CS01') + ')</div>' +
      '<div class="title">Daily Attendance Register</div>' +
      '</div>' +
      meta +
      '<table class="register">' +
      '<thead><tr><th>#</th><th>Register Number</th><th>Student Name</th><th>Status</th></tr></thead>' +
      '<tbody>' + rowsHtml + '</tbody>' +
      '</table>' +
      summaryHtml +
      '<div class="page-footer">' +
      '<span>Generated: ' + escapeHtml_(generatedAt) + '</span>' +
      '<span>Page ' + (pageIndex + 1) + ' of ' + pages.length + '</span>' +
      '</div>' +
      '</div>';
  }).join('');

  return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
    '@page { size: A4; margin: 14mm 12mm; }' +
    'body { font-family: Helvetica, Arial, sans-serif; color: #111; margin: 0; }' +
    '.page { page-break-after: always; }' +
    '.page:last-child { page-break-after: avoid; }' +
    '.page-header { text-align: center; border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 10px; }' +
    '.college { font-size: 20px; font-weight: bold; letter-spacing: 2px; }' +
    '.department { font-size: 12px; margin-top: 2px; }' +
    '.title { font-size: 14px; font-weight: bold; margin-top: 6px; }' +
    'table.meta, table.summary, table.register, table.signatures { width: 100%; border-collapse: collapse; }' +
    'table.meta td { padding: 3px 6px; vertical-align: top; }' +
    '.label { display: inline-block; font-size: 9px; text-transform: uppercase; color: #555; margin-right: 6px; }' +
    '.value { font-size: 11px; font-weight: bold; }' +
    'table.register { margin-top: 8px; }' +
    'table.register th, table.register td { border: 1px solid #444; padding: 5px 8px; font-size: 11px; text-align: left; }' +
    'table.register thead th { background: #eee; font-weight: bold; }' +
    '.mono { font-family: Courier, monospace; }' +
    '.num { width: 34px; text-align: center; }' +
    '.status { text-align: center; }' +
    '.status.absent { font-weight: bold; }' +
    'table.summary { margin-top: 12px; }' +
    'table.summary td { border: 1px solid #444; padding: 5px 8px; text-align: center; }' +
    'table.signatures { margin-top: 34px; }' +
    'table.signatures td { width: 50%; font-size: 10px; text-align: center; padding-top: 26px; }' +
    '.sign-line { border-top: 1px solid #111; margin: 0 28px 4px; }' +
    '.page-footer { display: flex; justify-content: space-between; font-size: 9px; color: #555; margin-top: 10px; border-top: 1px solid #ccc; padding-top: 4px; }' +
    '</style></head><body>' + body + '</body></html>';
}

/** Private Drive folder for generated PDFs; created once and cached. */
function getPdfFolder_() {
  var configured = setting_('ATTENDANCE_PDF_FOLDER_ID');
  if (configured) return DriveApp.getFolderById(configured);

  var cached = props_().getProperty('ATTENDANCE_PDF_FOLDER_ID');
  if (cached) {
    try {
      return DriveApp.getFolderById(cached);
    } catch (error) {
      // The folder was deleted; fall through and recreate it.
    }
  }

  var folder;
  var matches = DriveApp.getFoldersByName('ERP Attendance PDFs');
  if (matches.hasNext()) {
    folder = matches.next();
  } else {
    folder = DriveApp.createFolder('ERP Attendance PDFs');
  }
  // The folder stays private: only the script owner (and the backend that calls
  // this bridge after its own role checks) can ever reach the files.
  props_().setProperty('ATTENDANCE_PDF_FOLDER_ID', folder.getId());
  return folder;
}

function getMaterialsFolder_() {
  var configured = setting_('MATERIALS_FOLDER_ID');
  if (configured) return DriveApp.getFolderById(configured);
  var cached = props_().getProperty('MATERIALS_FOLDER_ID');
  if (cached) {
    try { return DriveApp.getFolderById(cached); } catch (error) { /* recreate */ }
  }
  var folder;
  var matches = DriveApp.getFoldersByName('ERP Study Materials');
  folder = matches.hasNext() ? matches.next() : DriveApp.createFolder('ERP Study Materials');
  props_().setProperty('MATERIALS_FOLDER_ID', folder.getId());
  return folder;
}

function materialExtension_(name) {
  var n = String(name || '').trim().toLowerCase();
  var m = n.match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
}

function materialMimeMeta_(fileName, mimeType) {
  var ext = materialExtension_(fileName);
  var allowed = {
    pdf:{mime:'application/pdf'}, doc:{mime:'application/msword'},
    docx:{mime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
    ppt:{mime:'application/vnd.ms-powerpoint'},
    pptx:{mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation'},
    jpg:{mime:'image/jpeg'}, jpeg:{mime:'image/jpeg'}, png:{mime:'image/png'}, gif:{mime:'image/gif'}, webp:{mime:'image/webp'}
  };
  var meta = allowed[ext];
  if (!meta) return null;
  var mime = String(mimeType || '').trim().toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') meta.mime = (mime === 'image/jpg' ? 'image/jpeg' : (mime || meta.mime));
  return { ext: ext, mime: meta.mime };
}

function sanitizeFileName_(name, fallback) {
  var base = String(name || '').trim().replace(/[\\\/\?\%\*\:\|\"\<\>\r\n\t]+/g, '_').replace(/\s+/g, ' ').trim();
  if (!base) base = fallback || ('file_' + Date.now());
  return base.slice(0, 160);
}

function uploadMaterialFile_(body, actor) {
  assertActor_(actor, ['admin', 'hod', 'faculty']);
  var fileName = sanitizeFileName_(body.fileName, 'study-material');
  var mimeType = String(body.mimeType || '').trim().toLowerCase();
  var dataBase64 = String(body.dataBase64 || '');
  if (!dataBase64) throw new Error('Choose a file to upload.');
  var meta = materialMimeMeta_(fileName, mimeType);
  if (!meta) throw new Error('Only PDF, DOC, DOCX, PPT, PPTX, and image files are allowed.');
  var bytes;
  try { bytes = Utilities.base64Decode(dataBase64); }
  catch (error) { throw new Error('The selected file could not be read.'); }
  if (!bytes || !bytes.length) throw new Error('The selected file is empty.');
  if (bytes.length > 15 * 1024 * 1024) throw new Error('File exceeds the 15 MB limit.');
  var folder = getMaterialsFolder_();
  var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyyMMdd-HHmmss');
  var safeName = stamp + '_' + fileName;
  var file = folder.createFile(Utilities.newBlob(bytes, meta.mime, safeName));
  return { fileId: file.getId(), fileName: fileName, storedName: safeName, mimeType: meta.mime, size: bytes.length };
}

function findMaterialById_(materialId) {
  var id = String(materialId || '').trim();
  if (!id) return null;
  var rows = readSheet_('Materials');
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].materialId || '') === id) return rows[i];
  }
  return null;
}

function canReadMaterial_(material, actor) {
  if (!actor) return false;
  var role = String(actor.role || '').toLowerCase();
  if (role === 'admin') return true;
  var actorDept = String(actor.departmentId || '');
  var rowDept = String((material && material.departmentId) || '');
  if (actorDept && rowDept && actorDept !== rowDept) return false;
  var visibility = String((material && material.visibility) || 'all').toLowerCase();
  if (role === 'hod') return true;
  if (role === 'faculty') return visibility !== 'students';
  if (role === 'student') return !(visibility === 'faculty' || visibility === 'hod');
  return false;
}

function downloadMaterialFile_(body, actor) {
  assertActor_(actor, ['admin', 'hod', 'faculty', 'student']);
  var materialId = String(body.materialId || body.id || '').trim();
  var material = findMaterialById_(materialId);
  if (!material) throw new Error('No study material found with id ' + materialId + '.');
  if (!canReadMaterial_(material, actor)) throw new Error('You do not have permission to access this file.');
  var fileId = String(material.fileId || '').trim();
  if (!fileId) throw new Error('No uploaded file is attached to this material.');
  var file;
  try { file = DriveApp.getFileById(fileId); }
  catch (error) { throw new Error('The stored file is no longer reachable in Drive. Ask faculty to upload it again.'); }
  var blob = file.getBlob();
  var bytes = blob.getBytes();
  return {
    materialId: materialId,
    fileId: fileId,
    fileName: String(material.fileName || file.getName() || 'material'),
    mimeType: String(blob.getContentType() || material.mimeType || 'application/octet-stream'),
    size: bytes.length,
    base64: Utilities.base64Encode(bytes)
  };
}

function attendancePdfFileName_(session) {
  var dept = String(session.departmentId || 'CS01').trim().toUpperCase();
  var sem = 'SEM-' + String(session.semester).padStart(2, '0');
  var sub = 'SUB-' + String(session.subjectCode || '').trim().toUpperCase();
  var period = 'PERIOD-' + String(session.periodNumber).padStart(2, '0');
  return dept + '_' + String(session.date) + '_' + sem + '_' + sub + '_' + period + '.pdf';
}

/**
 * generate_attendance_pdf — render, store, and record one session's register.
 *
 * Reuses the existing Drive file when the session has not changed since the
 * last generation; otherwise regenerates and bumps the version. A Drive failure
 * throws a readable error and never touches the saved attendance rows.
 */
function generateAttendancePdf_(body, actor) {
  var sessionId = String(body.attendanceSessionId || '').trim();
  if (!sessionId) throw new Error('attendanceSessionId is required.');

  var session = findSessionById_(sessionId);
  if (!session) throw new Error('No attendance session with id ' + sessionId + '.');
  assertDepartment_('AttendanceSessions', session, sessionId, actor);

  var records = readSheet_('Attendance').filter(function (r) {
    return String(r.attendanceSessionId || '').trim() === sessionId;
  }).sort(function (a, b) {
    return String(a.registerNumber || '').localeCompare(String(b.registerNumber || ''));
  });
  if (!records.length) throw new Error('This attendance session has no student rows to print.');

  var existingPdf = findPdfForSession_(sessionId);
  var sessionUpdated = String(session.updatedAt || session.createdAt || '');
  if (existingPdf && String(existingPdf.sourceUpdatedAt || '') === sessionUpdated) {
    existingPdf.reused = true;
    return existingPdf;
  }

  var generatedAt = nowIso_();
  var html = buildAttendancePdfHtml_(session, records, generatedAt);
  var blob;
  try {
    blob = Utilities.newBlob(html, 'text/html', 'attendance.html').getAs(MimeType.PDF);
  } catch (error) {
    throw new Error('The attendance PDF could not be rendered: ' + error.message);
  }

  var fileName = attendancePdfFileName_(session);
  var folder;
  try {
    folder = getPdfFolder_();
  } catch (error) {
    throw new Error('The attendance PDF folder is not available: ' + error.message);
  }

  var file;
  try {
    file = folder.createFile(blob.setName(fileName));
  } catch (error) {
    throw new Error('The attendance PDF could not be stored in Drive: ' + error.message);
  }
  // The previous version is trashed, not left behind: one live file per session.
  if (existingPdf && existingPdf.fileId) {
    try {
      DriveApp.getFileById(existingPdf.fileId).setTrashed(true);
    } catch (missing) {
      // The old file was already removed manually; nothing to clean up.
    }
  }

  var patch = {
    attendanceSessionId: sessionId,
    fileName: fileName,
    fileId: file.getId(),
    version: Number(existingPdf ? Number(existingPdf.version || 0) + 1 : 1),
    sourceUpdatedAt: sessionUpdated,
    subjectCode: session.subjectCode,
    date: session.date,
    periodNumber: session.periodNumber,
    semester: session.semester,
    section: sectionOf_(session.section),
    generatedBy: String((actor && actor.userId) || ''),
    generatedByName: String(body.generatedByName || (actor && actor.name) || ''),
    generatedAt: generatedAt,
  };

  var saved;
  if (existingPdf) {
    saved = updateRow_('AttendancePdfs', existingPdf.pdfId, patch) || patch;
    saved.pdfId = existingPdf.pdfId;
  } else {
    saved = createRows_('AttendancePdfs', [patch])[0];
  }
  saved.reused = false;
  return saved;
}

/**
 * download_attendance_pdf — stream the stored file as base64 so the backend can
 * serve it as application/pdf. The Drive file itself is never shared publicly.
 */
function downloadAttendancePdf_(body, actor) {
  var sessionId = String(body.attendanceSessionId || '').trim();
  var session = findSessionById_(sessionId);
  if (!session) throw new Error('No attendance session with id ' + sessionId + '.');
  assertDepartment_('AttendanceSessions', session, sessionId, actor);

  var pdf = findPdfForSession_(sessionId);
  if (!pdf || !pdf.fileId) throw new Error('No PDF has been generated for this session yet.');

  var file;
  try {
    file = DriveApp.getFileById(pdf.fileId);
  } catch (error) {
    throw new Error('The stored PDF is no longer reachable in Drive. Generate it again.');
  }
  var bytes = file.getBlob().getBytes();
  return {
    fileName: pdf.fileName,
    fileId: pdf.fileId,
    version: pdf.version,
    mimeType: 'application/pdf',
    base64: Utilities.base64Encode(bytes),
  };
}

function verifyAttendanceSession_(body, actor) {
  var sessionId = String(body.attendanceSessionId || '').trim();
  var session = findSessionById_(sessionId);
  if (!session) throw new Error('No attendance session with id ' + sessionId + '.');
  assertDepartment_('AttendanceSessions', session, sessionId, actor);
  var patch = {
    verifiedAt: nowIso_(),
    verifiedBy: String((actor && actor.userId) || ''),
    verifiedByName: String(body.verifiedByName || (actor && actor.name) || ''),
  };
  var updated = updateRow_('AttendanceSessions', sessionId, patch) || session;
  updated.sessionId = sessionId;
  return updated;
}

// ------------------------------------------------------ timetable conflicts

function overlapsTime_(aStart, aEnd, bStart, bEnd) {
  var as = timeToMinutes_(aStart);
  var ae = timeToMinutes_(aEnd);
  var bs = timeToMinutes_(bStart);
  var be = timeToMinutes_(bEnd);
  if ([as, ae, bs, be].some(function (n) { return Number.isNaN(n); })) return false;
  return as < be && bs < ae;
}

/**
 * Server-side timetable validation. Every rule the spec requires is enforced
 * here (the backend re-checks the same rules before calling the bridge, so a
 * bridge bug alone still cannot create a clash).
 */
function timetableConflicts_(entry, excludeId) {
  var errors = [];
  var start = String(entry.startTime || '').trim();
  var end = String(entry.endTime || '').trim();
  var as = timeToMinutes_(start);
  var ae = timeToMinutes_(end);
  if (Number.isNaN(as) || Number.isNaN(ae)) errors.push('Use 24-hour HH:MM for the period times.');
  else if (ae <= as) errors.push('Period end time must be later than the start time.');

  if (periodNumber_(entry.periodNumber) === '') errors.push('A valid period number (1-20) is required.');

  var day = String(entry.day || '').trim();
  var dayKey = day.toLowerCase();
  var departmentId = String(entry.departmentId || '').trim();
  var semester = Number(entry.semester);
  var section = sectionOf_(entry.section);
  var subjectCode = String(entry.subjectCode || '').trim().toUpperCase();
  var facultyId = String(entry.facultyId || '').trim();
  var facultyName = String(entry.facultyName || '').trim().toLowerCase();
  var exclude = String(excludeId || '').trim();

  if (subjectCode) {
    var subject = readSheet_('Subjects').filter(function (s) {
      return String(s.subjectCode || '').trim().toUpperCase() === subjectCode &&
        Number(s.semester) === semester &&
        (!departmentId || String(s.departmentId || '').trim() === departmentId) &&
        String(s.status || 'active').toLowerCase() === 'active';
    })[0];
    if (!subject) errors.push('Subject ' + subjectCode + ' is not offered in semester ' + semester + ' of this department.');
  }

  if (facultyId) {
    var facultyRow = readSheet_('Faculty').filter(function (f) {
      return String(f.facultyId || '').trim() === facultyId;
    })[0];
    if (!facultyRow) errors.push('The selected faculty member does not exist.');
    else if (departmentId && String(facultyRow.departmentId || '').trim() !== departmentId) {
      errors.push('The selected faculty member belongs to another department.');
    } else if (String(facultyRow.status || 'active').toLowerCase() !== 'active') {
      errors.push('The selected faculty member is not active.');
    }

    if (subjectCode) {
      var allocated = readSheet_('SubjectAllocations').some(function (a) {
        return String(a.facultyId || '').trim() === facultyId &&
          String(a.subjectCode || '').trim().toUpperCase() === subjectCode &&
          Number(a.semester) === semester &&
          String(a.status || 'active').toLowerCase() === 'active';
      });
      if (!allocated) errors.push('The selected faculty member is not allocated to ' + subjectCode + ' for this semester.');
    }
  }

  readSheet_('Timetable').forEach(function (row) {
    var id = String(row.timetableId || '').trim();
    if (exclude && id === exclude) return;
    if (String(row.departmentId || '').trim() !== departmentId) return;
    if (String(row.day || '').trim().toLowerCase() !== dayKey) return;

    var sameSectionSlot = sectionOf_(row.section) === section &&
      Number(row.semester) === semester &&
      String(periodNumber_(row.periodNumber)) === String(periodNumber_(entry.periodNumber));
    var timeOverlap = overlapsTime_(start, end, row.startTime, row.endTime);
    if (!timeOverlap && !sameSectionSlot) return;

    var rowFacultyId = String(row.facultyId || '').trim();
    var rowFacultyName = String(row.facultyName || '').trim();
    var sameFaculty = (facultyId && rowFacultyId && facultyId === rowFacultyId) ||
      (!facultyId && !rowFacultyId && facultyName && facultyName === String(rowFacultyName || '').trim().toLowerCase());
    if (sameFaculty && timeOverlap) {
      errors.push((rowFacultyName || facultyName || 'This faculty member') + ' is already assigned to ' + String(row.subjectCode || 'another class') +
        ' on ' + day + ' ' + String(row.startTime || start) + '-' + String(row.endTime || end) + '. Choose a different period/time.');
    }

    var sameExact = sameSectionSlot && timeOverlap
      && String(row.subjectCode || '').trim().toUpperCase() === subjectCode
      && String(row.facultyId || '').trim() === facultyId;
    if (sameExact) {
      errors.push('This exact timetable entry already exists for Semester ' + semester + ' Section ' + section + ' on ' + day + ' Period ' + periodNumber_(entry.periodNumber) + '.');
    }
  });

  // Preserve order but never repeat the same message.
  var seen = {};
  return errors.filter(function (message) {
    if (seen[message]) return false;
    seen[message] = true;
    return true;
  });
}

function saveTimetableEntry_(body, actor) {
  var entry = body.record || {};
  assertDepartment_('Timetable', entry, null, actor);
  var errors = timetableConflicts_(entry, null);
  if (errors.length) throw new Error(errors.join(' '));

  var now = nowIso_();
  var record = {
    timetableId: newId_('Timetable'),
    day: String(entry.day || '').trim(),
    startTime: String(entry.startTime || '').trim(),
    endTime: String(entry.endTime || '').trim(),
    subjectCode: String(entry.subjectCode || '').trim().toUpperCase(),
    subjectName: String(entry.subjectName || '').trim(),
    semester: Number(entry.semester),
    section: sectionOf_(entry.section),
    periodNumber: periodNumber_(entry.periodNumber),
    facultyId: String(entry.facultyId || '').trim(),
    facultyName: String(entry.facultyName || '').trim(),
    departmentId: String(entry.departmentId || '').trim(),
    departmentName: String(entry.departmentName || '').trim(),
    updatedBy: String((actor && actor.userId) || ''),
    createdAt: now,
    updatedAt: now,
  };
  return createRows_('Timetable', [record])[0];
}

function updateTimetableEntry_(body, actor) {
  var id = String(body.id || '').trim();
  if (!id) throw new Error('timetableId is required.');
  var existing = readSheet_('Timetable').filter(function (r) {
    return String(r.timetableId || '').trim() === id;
  })[0];
  if (!existing) throw new Error('No timetable entry with id ' + id + '.');

  var entry = {
    day: body.record.day !== undefined ? body.record.day : existing.day,
    startTime: body.record.startTime !== undefined ? body.record.startTime : existing.startTime,
    endTime: body.record.endTime !== undefined ? body.record.endTime : existing.endTime,
    subjectCode: body.record.subjectCode !== undefined ? body.record.subjectCode : existing.subjectCode,
    subjectName: body.record.subjectName !== undefined ? body.record.subjectName : existing.subjectName,
    semester: body.record.semester !== undefined ? body.record.semester : existing.semester,
    section: body.record.section !== undefined ? body.record.section : existing.section,
    periodNumber: body.record.periodNumber !== undefined ? body.record.periodNumber : existing.periodNumber,
    facultyId: body.record.facultyId !== undefined ? body.record.facultyId : existing.facultyId,
    facultyName: body.record.facultyName !== undefined ? body.record.facultyName : existing.facultyName,
    departmentId: body.record.departmentId !== undefined ? body.record.departmentId : existing.departmentId,
  };
  assertDepartment_('Timetable', entry, id, actor);

  var errors = timetableConflicts_(entry, id);
  if (errors.length) throw new Error(errors.join(' '));

  var patch = {
    day: String(entry.day || '').trim(),
    startTime: String(entry.startTime || '').trim(),
    endTime: String(entry.endTime || '').trim(),
    subjectCode: String(entry.subjectCode || '').trim().toUpperCase(),
    subjectName: String(entry.subjectName || '').trim(),
    semester: Number(entry.semester),
    section: sectionOf_(entry.section),
    periodNumber: periodNumber_(entry.periodNumber),
    facultyId: String(entry.facultyId || '').trim(),
    facultyName: String(entry.facultyName || '').trim(),
    updatedBy: String((actor && actor.userId) || ''),
    updatedAt: nowIso_(),
  };
  var updated = updateRow_('Timetable', id, patch) || {};
  updated.timetableId = id;
  return updated;
}

function deleteTimetableEntry_(body, actor) {
  var id = String(body.id || '').trim();
  if (!id) throw new Error('timetableId is required.');
  assertDepartment_('Timetable', {}, id, actor);
  var removed = deleteRow_('Timetable', id);
  if (!removed) throw new Error('No timetable entry with id ' + id + '.');
  return removed;
}

function getFacultySubjectAllocations_(body) {
  var filters = body || {};
  return readSheet_('SubjectAllocations').filter(function (a) {
    if (String(a.status || 'active').toLowerCase() !== 'active') return false;
    if (filters.facultyId && String(a.facultyId || '').trim() !== String(filters.facultyId).trim()) return false;
    if (filters.semester && Number(a.semester) !== Number(filters.semester)) return false;
    if (filters.subjectCode && String(a.subjectCode || '').trim().toUpperCase() !== String(filters.subjectCode).trim().toUpperCase()) return false;
    if (filters.departmentId && String(a.departmentId || '').trim() !== String(filters.departmentId).trim()) return false;
    return true;
  });
}

// ----------------------------------------------------------------- routing

function tableForAction_(action) {
  var name = String(action || '');
  var match = /^(?:create|update|delete)_(.+)$/.exec(name);
  var resource = match ? match[1] : name;
  return TABLE_BY_RESOURCE[resource.toLowerCase()] || null;
}

function json_(payload) {
  return ContentService.createTextOutput()
    .setMimeType(ContentService.MimeType.JSON)
    .setContent(JSON.stringify(payload));
}

/** Every entry point answers 200 with a success flag, so the backend can read
 *  a real reason out of the body instead of guessing from an HTTP status. */
function ok_(message, data) {
  return json_({ success: true, message: message, data: data === undefined ? null : data });
}

function fail_(error) {
  var message = String((error && error.message) || error || 'Unknown error');
  return json_({ success: false, message: message, error: message });
}

/**
 * Idempotent save for tracked timetable periods.
 *
 * One row exists per (timetableId, attendanceDate, section, periodNumber), so a
 * retry from the backend or the reconciliation job can never duplicate a period.
 * When the timetable slot changes subject or faculty the same row is updated.
 */
function saveFacultyPeriodAttendance_(body, actor) {
  var records = Array.isArray(body.records) ? body.records : [body.record || {}];
  var saved = [];

  records.forEach(function (record) {
    if (!record || typeof record !== 'object') return;
    assertDepartment_('FacultyPeriodAttendance', record, null, actor);
    saved.push(upsertBy_('FacultyPeriodAttendance', [
      'timetableId', 'attendanceDate', 'section', 'periodNumber',
    ], record));
  });

  return saved;
}

/** Locked single-row update used for status changes from reconciliation. */
function updateFacultyPeriodAttendance_(body, actor) {
  var id = String(body.id || '').trim();
  if (!id) throw new Error('A period attendance recordId is required.');
  assertDepartment_('FacultyPeriodAttendance', body.record || {}, id, actor);
  var updated = updateRow_('FacultyPeriodAttendance', id, body.record || {});
  if (!updated) throw new Error('No FacultyPeriodAttendance row with id ' + id + '.');
  return updated;
}

/** Batch status updates for one reconciliation pass, under a single lock. */
function bulkUpdateFacultyPeriodAttendance_(body, actor) {
  var items = Array.isArray(body.records) ? body.records : [];
  var saved = [];
  items.forEach(function (item) {
    if (!item || !String(item.id || '').trim()) return;
    assertDepartment_('FacultyPeriodAttendance', item.record || {}, item.id, actor);
    var updated = updateRow_('FacultyPeriodAttendance', item.id, item.record || {});
    if (updated) saved.push(updated);
  });
  return saved;
}

/** One settings row per department; a later save updates instead of appending. */
function saveAttendanceSettings_(body, actor) {
  var record = body.record || {};
  if (!String(record.departmentId || '').trim()) {
    throw new Error('Attendance settings require a departmentId.');
  }
  assertDepartment_('AttendanceSettings', record, null, actor);
  return upsertBy_('AttendanceSettings', ['departmentId'], record);
}

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var action = String(params.action || '').trim();

    if (action === 'setup_sheets' || action === 'setupSheets') {
      assertAuthorized_(params.key);
      var report = setupSheets();
      // `data` must stay an array of sheet names: check-bridge.js prints it.
      return json_({
        success: true,
        message: 'Sheets are ready. Created: ' + (report.created.length || 'nothing') +
          '. Appended: ' + (report.appended.length || 'nothing') + '.',
        data: listSheets_(),
        created: report.created,
        appended: report.appended,
        outOfOrder: report.outOfOrder,
      });
    }

    assertAuthorized_(params.key);

    if (!action) {
      return ok_('ERP bridge ready. Pass ?action=<table>.');
    }

    var table = tableForAction_(action);
    if (!table) throw new Error('Unknown GET action: ' + action);
    return ok_(table + ' read.', readSheet_(table));
  } catch (error) {
    return fail_(error);
  }
}

function doPost(e) {
  try {
    var body = {};
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (error) {
      throw new Error('Request body was not valid JSON.');
    }

    var action = String(body.action || '').trim();
    assertAuthorized_(body.key);
    if (!action) throw new Error('No action was supplied.');

    var actor = body.actor || null;
    var table = tableForAction_(action);

    if (action === 'audit_log') {
      // Append-only: an audit row is never updated or deleted.
      return ok_('Audit entry recorded.', createRows_('AuditLog', [body.record || {}])[0]);
    }

    if (action === 'create_notifications') {
      return ok_('Notifications created.', createRows_('Notifications', body.records || []));
    }

    if (action === 'create_user_session') {
      return ok_('User session created.', createRows_('UserSessions', [body.record || {}])[0]);
    }

    if (action === 'update_user_session') {
      var sessionId = String(body.id || (body.record || {}).sessionId || '').trim();
      if (!sessionId) throw new Error('A sessionId is required.');
      var updatedSession = updateRow_('UserSessions', sessionId, body.record || {});
      if (!updatedSession) throw new Error('No UserSessions row with id ' + sessionId + '.');
      return ok_('User session updated.', updatedSession);
    }

    if (action === 'migrate_single_department') {
      // Deployment-level migration, not a row write: no actor is required.
      return ok_('Single-department migration complete.', ensureSingleDepartment_());
    }

    if (action === 'save_attendance') {
      // One row per student per subject per day.
      var saved = (body.records || []).map(function (record) {
        assertDepartment_('Attendance', record, null, actor);
        return upsertBy_('Attendance', ['registerNumber', 'subjectCode', 'date'], record);
      });
      notifyAttendanceStudents_(saved);
      return ok_('Attendance saved for ' + saved.length + ' row(s).', saved);
    }

    if (action === 'save_faculty_period_attendance') {
      return ok_('Period attendance records saved.', withLock_(function () {
        return saveFacultyPeriodAttendance_(body, actor);
      }));
    }

    if (action === 'update_faculty_period_attendance') {
      return ok_('Period attendance record updated.', withLock_(function () {
        return updateFacultyPeriodAttendance_(body, actor);
      }));
    }

    if (action === 'bulk_update_faculty_period_attendance') {
      return ok_('Period attendance records updated.', withLock_(function () {
        return bulkUpdateFacultyPeriodAttendance_(body, actor);
      }));
    }

    if (action === 'save_attendance_settings') {
      return ok_('Attendance settings saved.', withLock_(function () {
        return saveAttendanceSettings_(body, actor);
      }));
    }

    if (action === 'save_attendance_session') {
      var sessionResult = withLock_(function () {
        return saveAttendanceSession_(body, actor);
      });
      return ok_(sessionResult.reopened
        ? 'Attendance session reopened and updated for ' + sessionResult.records.length + ' student(s).'
        : 'Attendance session saved for ' + sessionResult.records.length + ' student(s).',
        sessionResult);
    }

    if (action === 'generate_attendance_pdf') {
      var pdf = withLock_(function () {
        return generateAttendancePdf_(body, actor);
      });
      return ok_(pdf.reused
        ? 'Existing PDF reused: attendance has not changed since version ' + pdf.version + '.'
        : 'Attendance PDF generated (version ' + pdf.version + ').', pdf);
    }

    if (action === 'upload_material_file') {
      var actor = actorOf_(body, ['admin', 'hod', 'faculty']);
      var uploadedMaterial = uploadMaterialFile_(body, actor);
      return ok_('Material file uploaded.', uploadedMaterial);
    }

    if (action === 'download_material_file') {
      var actor = actorOf_(body, ['admin', 'hod', 'faculty', 'student']);
      var materialFile = downloadMaterialFile_(body, actor);
      return ok_('Material file ready.', materialFile);
    }

    if (action === 'download_attendance_pdf') {
      return ok_('Attendance PDF loaded.', downloadAttendancePdf_(body, actor));
    }

    if (action === 'verify_attendance_session') {
      return ok_('Attendance session verified.', verifyAttendanceSession_(body, actor));
    }

    if (action === 'validate_timetable') {
      var conflicts = timetableConflicts_(body.record || {}, body.excludeId);
      return ok_(conflicts.length ? 'Conflicts found.' : 'No timetable conflicts.', {
        valid: conflicts.length === 0,
        conflicts: conflicts,
      });
    }

    if (action === 'save_timetable_entry') {
      return ok_('Timetable entry saved.', withLock_(function () {
        return saveTimetableEntry_(body, actor);
      }));
    }

    if (action === 'update_timetable_entry') {
      return ok_('Timetable entry updated.', withLock_(function () {
        return updateTimetableEntry_(body, actor);
      }));
    }

    if (action === 'delete_timetable_entry') {
      return ok_('Timetable entry deleted.', deleteTimetableEntry_(body, actor));
    }

    if (action === 'get_faculty_subject_allocations') {
      return ok_('Subject allocations read.', getFacultySubjectAllocations_(body));
    }

    if (action === 'save_assignment_submission') {
      return ok_('Submission saved.', upsertBy_('AssignmentSubmissions', ['assignmentId', 'studentId'], body.record || {}));
    }

    if (action === 'update_letter_request_guarded') {
      return ok_('Letter request updated.', withLock_(function () {
        var id = body.id;
        var expected = String(body.expectedStatus || '').trim();
        var rows = readSheet_('StudentLetterRequests');
        var existing = null;
        for (var i = 0; i < rows.length; i += 1) {
          if (String(rows[i].letterRequestId || '').trim() === String(id || '').trim()) {
            existing = rows[i];
            break;
          }
        }
        if (!existing) throw new Error('No StudentLetterRequests row with id ' + id + '.');
        if (String(existing.requestStatus || '').trim() !== expected) {
          throw new Error('This letter request has already been processed.');
        }
        assertDepartment_('StudentLetterRequests', body.record || {}, id, actor);
        var updated = updateRow_('StudentLetterRequests', id, body.record || {});
        if (!updated) throw new Error('No StudentLetterRequests row with id ' + id + '.');
        return updated;
      }));
    }

    if (action === 'submit_letter_request') {
      // Composite, single round trip: the letter row, its first history entry
      // and the notifications are written together under the lock, so a
      // notification can never point at a request that failed to save.
      return ok_('Letter request submitted.', withLock_(function () {
        var record = body.record || {};
        assertDepartment_('StudentLetterRequests', record, null, actor);
        var created = createRows_('StudentLetterRequests', [record])[0];
        var id = created.letterRequestId;

        var history = (body.history || []).map(function (row) {
          var copy = {};
          Object.keys(row || {}).forEach(function (key) { copy[key] = row[key]; });
          copy.letterRequestId = id;
          return copy;
        });
        if (history.length) createRows_('LetterApprovalHistory', history);

        var notes = (body.notifications || []).map(function (row) {
          var copy = {};
          Object.keys(row || {}).forEach(function (key) { copy[key] = row[key]; });
          if (!copy.entityId) copy.entityId = id;
          if (!copy.relatedRecordId) copy.relatedRecordId = id;
          return copy;
        });
        if (notes.length) createRows_('Notifications', notes);

        var letterNotes = (body.letterNotifications || []).map(function (row) {
          var copy = {};
          Object.keys(row || {}).forEach(function (key) { copy[key] = row[key]; });
          copy.letterRequestId = id;
          return copy;
        });
        if (letterNotes.length) createRows_('LetterNotifications', letterNotes);

        return { request: created, history: history, notifications: notes, letterNotifications: letterNotes };
      }));
    }

    if (action === 'submit_letter_decision') {
      // Decision writes are guarded by the status the caller read, so two
      // approvers acting on the same stale screen cannot both win.
      return ok_('Letter decision recorded.', withLock_(function () {
        var id = body.id;
        var expected = String(body.expectedStatus || '').trim();
        var rows = readSheet_('StudentLetterRequests');
        var existing = null;
        for (var i = 0; i < rows.length; i += 1) {
          if (String(rows[i].letterRequestId || '').trim() === String(id || '').trim()) {
            existing = rows[i];
            break;
          }
        }
        if (!existing) throw new Error('No StudentLetterRequests row with id ' + id + '.');
        if (String(existing.requestStatus || '').trim() !== expected) {
          throw new Error('This letter request has already been processed.');
        }
        var patch = body.patch || {};
        assertDepartment_('StudentLetterRequests', patch, id, actor);
        var updated = updateRow_('StudentLetterRequests', id, patch);
        if (!updated) throw new Error('No StudentLetterRequests row with id ' + id + '.');

        var history = (body.history || []).map(function (row) {
          var copy = {};
          Object.keys(row || {}).forEach(function (key) { copy[key] = row[key]; });
          copy.letterRequestId = id;
          return copy;
        });
        if (history.length) createRows_('LetterApprovalHistory', history);

        var notes = (body.notifications || []).map(function (row) {
          var copy = {};
          Object.keys(row || {}).forEach(function (key) { copy[key] = row[key]; });
          if (!copy.entityId) copy.entityId = id;
          if (!copy.relatedRecordId) copy.relatedRecordId = id;
          return copy;
        });
        if (notes.length) createRows_('Notifications', notes);

        var letterNotes = (body.letterNotifications || []).map(function (row) {
          var copy = {};
          Object.keys(row || {}).forEach(function (key) { copy[key] = row[key]; });
          copy.letterRequestId = id;
          return copy;
        });
        if (letterNotes.length) createRows_('LetterNotifications', letterNotes);

        return { request: updated, history: history, notifications: notes, letterNotifications: letterNotes };
      }));
    }

    if (/^create_/.test(action)) {
      if (!table) throw new Error('Unknown POST action: ' + action);
      var records = Array.isArray(body.records) ? body.records : [body.record || {}];
      records.forEach(function (record) {
        assertDepartment_(table, record, null, actor);
      });
      // create_user carries the bcrypt hash beside the record, not inside it.
      if (body.passwordHash) {
        records = records.map(function (record) {
          var copy = {};
          Object.keys(record).forEach(function (key) {
            copy[key] = record[key];
          });
          copy.passwordHash = body.passwordHash;
          return copy;
        });
      }
      var created = createRows_(table, records);

      // Notify active users in this department after a successful write.
      // Notifications are per-user and never cross department boundaries.
      if (table === 'Materials') {
        created.forEach(function (item) {
          notifyDepartment_(item.departmentId, 'New study material',
            String(item.title || item.fileName || 'A new material') + ' is available for ' +
              String(item.subjectName || item.subjectCode || 'your subject') + '.',
            'material', ['student', 'faculty', 'hod'],
            { link: '/student/materials', entityType: 'material', entityId: item.materialId });
        });
      } else if (table === 'Assignments') {
        created.forEach(function (item) {
          notifyDepartment_(item.departmentId, 'New assignment',
            String(item.title || 'An assignment') + ' has been posted for ' +
              String(item.subjectName || item.subjectCode || 'your subject') + '.',
            'assignment', ['student', 'faculty', 'hod'],
            { link: '/student/assignments', entityType: 'assignment', entityId: item.assignmentId });
        });
      } else if (table === 'Announcements') {
        created.forEach(function (item) {
          notifyDepartment_(item.departmentId, item.title || 'Department announcement',
            item.description || 'A new department announcement is available.',
            'announcement', ['student', 'faculty', 'hod'],
            { link: '/student/announcements', entityType: 'announcement', entityId: item.announcementId });
        });
      }

      return ok_(table + ' created.', created.length === 1 ? created[0] : created);
    }

    if (/^update_/.test(action)) {
      if (!table) throw new Error('Unknown POST action: ' + action);
      var id = body.id;
      assertDepartment_(table, body.record || {}, id, actor);
      var updated = updateRow_(table, id, body.record || {});
      if (!updated) throw new Error('No ' + table + ' row with id ' + id + '.');

      // Notify the same department when a material/assignment/announcement changes.
      if (table === 'Materials') {
        notifyDepartment_(updated.departmentId, 'Study material updated',
          String(updated.title || updated.fileName || 'A study material') + ' has been updated.',
          'material', ['student', 'faculty', 'hod'],
          { link: '/student/materials', entityType: 'material', entityId: updated.materialId });
      } else if (table === 'Assignments') {
        notifyDepartment_(updated.departmentId, 'Assignment updated',
          String(updated.title || 'An assignment') + ' has been updated.',
          'assignment', ['student', 'faculty', 'hod'],
          { link: '/student/assignments', entityType: 'assignment', entityId: updated.assignmentId });
      } else if (table === 'Announcements') {
        notifyDepartment_(updated.departmentId, updated.title || 'Announcement updated',
          updated.description || 'A department announcement has been updated.',
          'announcement', ['student', 'faculty', 'hod'],
          { link: '/student/announcements', entityType: 'announcement', entityId: updated.announcementId });
      }
      return ok_(table + ' updated.', updated);
    }

    if (/^delete_/.test(action)) {
      if (!table) throw new Error('Unknown POST action: ' + action);
      assertDepartment_(table, {}, body.id, actor);
      var removed = deleteRow_(table, body.id);
      if (!removed) throw new Error('No ' + table + ' row with id ' + body.id + '.');
      return ok_(table + ' deleted.', removed);
    }

    throw new Error('Unknown POST action: ' + action);
  } catch (error) {
    return fail_(error);
  }
}

/** Run once after deploying a new Code.gs: Deploy > New deployment, then this. */
function runSetup() {
  var report = setupSheets();
  return JSON.stringify(report);
}
