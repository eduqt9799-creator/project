# Sheet schema

One Google Sheets spreadsheet holds every table. `setupSheets()` in
`apps-script/Code.gs` is the single source of truth for headers (`SCHEMA`),
primary keys (`PK`) and id prefixes (`ID_PREFIX`); running it creates any
missing sheet and **appends** any missing column.

**Re-run `setupSheets()` after deploying a new `Code.gs`** - it is safe to run
repeatedly and does not delete data or touch existing columns. It only ever adds
columns to the right of the existing ones, so a column added in the middle of
`SCHEMA` (like `Students.batch`) still lands after the current last column rather
than shifting the data below it. Existing rows keep their values and read as
empty in the new column until you fill it in.

## Conventions

| Convention | Rule |
| --- | --- |
| Primary key | First id column, e.g. `studentId`. Prefixed + timestamp, e.g. `STU-6F2K9QX4`. |
| Status | `active` / `inactive`. Inactive rows are kept, never deleted, when referenced. |
| Timestamps | ISO-8601 UTC (`createdAt`, `updatedAt`). Sheet timezone is `Asia/Kolkata`. |
| Booleans | Written as the text `TRUE` / `FALSE`. The backend normalises on read. |
| Department | `departmentId` + denormalised `departmentName` for readable exports. |

## Single-department deployment

This deployment serves exactly one department. The canonical values live in
`backend/src/config/department.js` (mirrored by `frontend/src/config/department.js`
and `SINGLE_DEPARTMENT` in `apps-script/Code.gs`):

| Field | Value |
| --- | --- |
| `departmentId` | `CS01` |
| `departmentCode` | `CS01` |
| `departmentName` | `Computer Science and Engineering` |
| `status` | `active` |

`departmentId` is the permanent relationship key across the frontend, backend,
Apps Script and Google Sheets; it equals `departmentCode` so the two can never
drift apart in a record or a dropdown.

The backend returns only this row from `GET /api/departments`, forces
`departmentId` to `CS01` on every write, and refuses department
create/update/delete. Non-admin accounts are always scoped to CS01.

`ensureSingleDepartment_()` in `Code.gs` (or the backend's
`POST /api/departments/migrate` / `npm run department:migrate -- --yes`) is the
one-time migration: it collapses the Departments sheet to a single CS01 row and
reassigns every department-scoped row (`Students`, `Users` except admins,
`Faculty`, `HODs`, `Subjects`, ...) to CS01. It is idempotent.
| Deletion | Referenced rows deactivate; only unreferenced rows are removed. |

## New sheets and columns on an existing spreadsheet

`setupSheets()` only appends. A deployment that predates the allocation work
gains the new sheets and the new columns appended to the right of the existing
ones; existing rows keep their values and get empty values in the new columns.

It never renames, reorders or rewrites a column that is already there. Rewriting
the header row in place would relabel every value below it without moving the
data, which is how `Students.batch` and `Students.semester` came back blank or
shifted on spreadsheets created before those columns existed.

Reads and writes resolve columns by header **name**, never by position in
`SCHEMA`, so a column that has been dragged to a different position still reads
and updates the right cells. `setupSheets()` reports any column it appended, plus
a warning if a sheet's columns are not in schema order.

Verify the migration logic locally with `npm run check`; it runs
`backend/scripts/check-schema-migration.js` against a fake spreadsheet.

Re-run `setupSheets()` once per deployment that changes `SCHEMA`, then check the
header row before entering data.

## Students

`studentId`, `registerNumber`, `name`, `email`, `phone`, `semester`,
`departmentId`, `departmentName`, `batch`, `status`, `createdAt`, `updatedAt`

Unique: `registerNumber` (per department), `email`.

- `batch` is optional. On a spreadsheet created before this column existed it is
  appended last, so it is the **last** column on that sheet rather than the ninth.
  Reads and writes find it by name, so the position does not matter.
- `semester` is required, and every read/write resolves it by name. Do not move
  it by hand.

## Users

`userId`, `name`, `email`, `role`, `departmentId`, `departmentName`,
`passwordHash`, `status`, `studentId`, `facultyId`, `hodId`, `createdAt`,
`updatedAt`, `lastLoginAt`

- `role` is one of `admin`, `hod`, `faculty`, `student`.
- `studentId` / `facultyId` / `hodId` link the login to its profile row, so the
  account keeps working after an email change. Exactly one is set.
- `passwordHash` is bcrypt (`$2a$...`) for every account the backend creates.
  The bootstrap admin uses `hmac-sha256$<iterations>$<salt>$<digest>`.
- Never returned by the API.

## Departments

`departmentId`, `departmentCode`, `departmentName`, `status`, `createdAt`, `updatedAt`

## Faculty / HODs

`facultyId` / `hodId`, `employeeId`, `name`, `email`, `phone`, `designation`,
`departmentId`, `departmentName`, `status`, `createdAt`, `updatedAt`

Unique: `employeeId`, `email`.

## Subjects

`subjectId`, `subjectCode`, `subjectName`, `semester`, `credits`,
`departmentId`, `departmentName`, `status`, `createdAt`, `updatedAt`

Unique: `subjectCode` + `semester` + `departmentId` (the same code may exist in
two departments, or be repeated across semesters).

## Attendance

`attendanceId`, `date`, `registerNumber`, `studentName`, `studentId`,
`subjectCode`, `subjectName`, `semester`, `departmentId`, `departmentName`,
`status`, `facultyId`, `facultyName`, `createdAt`, `updatedAt`, `updatedBy`,
`updatedByRole`

- `status` is `present` or `absent`.
- One row per student per subject per day: `registerNumber` + `subjectCode` +
  `date`. `save_attendance` upserts on that key.
- `facultyId` is the **Faculty sheet row id** of the teacher who marked the
  session (not the login `userId`); a sheet edited by hand may leave it blank,
  which the backend treats as "unknown marker" rather than failing.
- Faculty submission closes at **17:00 IST**. Only HOD/Admin can reopen, and a
  reason (min. 3 characters) is required and audited.

## FacultyPeriodAttendance

`recordId`, `facultyId`, `facultyName`, `timetableId`, `subjectId`,
`subjectCode`, `subjectName`, `semester`, `section`, `periodNumber`,
`classroom`, `attendanceDate`, `scheduledStartTime`, `scheduledEndTime`, `submissionDeadline`,
`actualSubmissionTime`, `missedTimestamp`, `submissionStatus`, `departmentId`,
`departmentCode`, `departmentName`, `createdAt`, `updatedAt`, `originalStatus`,
`correctionReason`, `pendingAttendanceJson`, `correctionDecisionReason`,
`correctedBy`, `correctedByName`, `correctedAt`

- Generated from the approved `Timetable` and any approved
  `StaffPeriodAlterations`; one row per timetable/date/section/period.
- `submissionStatus` is `UPCOMING`, `OPEN`, `SUBMITTED`, `MISSED`,
  `CORRECTION_PENDING`, `CORRECTED` or `CANCELLED`.
- A substituted period stores the replacement faculty on the generated row.
  The original faculty and replacement faculty both retain alteration history.

## AttendanceAuditLogs

`logId`, `recordId`, `action`, `previousStatus`, `newStatus`, `performedBy`,
`performedByName`, `performedByRole`, `reason`, `departmentId`,
`departmentCode`, `timestamp`

Append-only. One row per generation, status transition, submission, correction,
cancellation and reconciliation change.

## AttendanceSettings

`settingsId`, `departmentId`, `departmentCode`, `departmentName`,
`submissionWindowMinutes`, `graceMinutes`, `reminderMinutes`, `lookbackDays`,
`notificationLeadTimes`, `notificationsEnabled`, `updatedBy`, `createdAt`,
`updatedAt`

- One row per department; saving again upserts instead of appending.
- `notificationLeadTimes` is a comma-separated list such as `15,5,0`
  (maximum 6 values, each `0..180`). `0` means "when the attendance window
  opens"; values above `0` mean minutes before the period starts.
- `notificationsEnabled` is `TRUE` by default. When `FALSE`, automatic class
  reminders are skipped; missed/deadline and correction notifications are
  unaffected.

## StaffPeriodAlterations

`alterationId`, `alterationType`, `alterationStatus`, `originalTimetableId`,
`exchangeWithTimetableId`, `exchangeGroupId`, `originalAllocationId`,
`replacementAllocationId`, `originalFacultyId`, `originalFacultyName`,
`replacementFacultyId`, `replacementFacultyName`, `subjectId`, `subjectCode`,
`subjectName`, `newSubjectCode`, `newSubjectName`, `semester`, `section`,
`newSemester`, `newSection`, `originalDay`, `originalPeriodNumber`,
`originalDate`, `originalStartTime`, `originalEndTime`, `newDay`,
`newPeriodNumber`, `newDate`, `newStartTime`, `newEndTime`, `reason`,
`alteredBy`, `alteredByName`, `alteredByRole`, `approvedBy`, `approvedByName`,
`approvedAt`, `departmentId`, `departmentName`, `createdAt`, `updatedAt`

Temporary timetable overlays. The base `Timetable` is never rewritten; period
generation applies an approved alteration only to its affected date and slot.

## SubjectAllocations

`allocationId`, `departmentId`, `departmentName`, `semester`, `subjectCode`,
`subjectName`, `facultyId`, `facultyName`, `assignedDate`, `assignedBy`,
`note`, `status`, `createdAt`, `updatedAt`, `section`

- The link between a subject and the teacher who owns it. Faculty-scoped
  screens (materials, attendance, assignments, marks, students) key off this
  table, so an unallocated subject is invisible to faculty.
- `status` is `active` or `inactive`. Reassigning a subject inserts the new row
  and sets the previous holder to `inactive`, so history is kept and a subject
  never has two active teachers.
- `facultyId` / `departmentId` are stored on the row so reads never need a join.
  When a teacher is renamed, the live `Faculty` row wins; `facultyName` is only
  a fallback.

Unique: `departmentId` + `semester` + `subjectCode` + `facultyId`.

## Materials

`materialId`, `title`, `description`, `subjectCode`, `subjectName`, `semester`,
`fileUrl`, `fileId`, `fileName`, `uploadedBy`, `uploadedById`, `departmentId`,
`departmentName`, `createdAt`, `updatedAt`, `facultyId`, `facultyName`,
`visibility`, `status`, `uploadDate`, `uploadedDate`

- `visibility` is `all` (students may see it), `hod` or `faculty` (staff only).
- `uploadedById` is the Faculty row id of the uploader; the department may only
  publish material for a subject one of its faculty is allocated to.
- `uploadDate` mirrors `uploadedDate`, and `status` defaults to `active` on
  create. Both are stamped by `beforeCreate` in `backend/src/routes/materials.js`
  so a row is never written with an empty status (which the list filters drop).
- The last six columns were appended after the sheet already existed, so on an
  older spreadsheet they sit further right than the order shown above.

## Assignments

`assignmentId`, `title`, `description`, `subjectCode`, `subjectName`,
`semester`, `assignedDate`, `dueDate`, `assignedBy`, `assignedById`, `status`,
`departmentId`, `departmentName`, `createdAt`, `updatedAt`

## AssignmentSubmissions

`submissionId`, `assignmentId`, `studentId`, `registerNumber`, `studentName`,
`submittedAt`, `submissionNote`, `fileUrl`, `status`, `departmentId`,
`createdAt`, `updatedAt`

Unique: `assignmentId` + `studentId`. One row per student, so submissions never
overwrite each other or the shared assignment row.

## Marks

`marksId`, `registerNumber`, `studentName`, `studentId`, `subjectCode`,
`subjectName`, `semester`, `internalMark`, `assignmentMark`, `examMark`,
`semesterResult`, `departmentId`, `departmentName`, `createdAt`, `updatedAt`,
`updatedBy`, `updatedByRole`

Unique: `registerNumber` + `subjectCode` + `departmentId`.

## Timetable

`timetableId`, `day`, `startTime`, `endTime`, `subjectCode`, `subjectName`,
`semester`, `facultyName`, `departmentId`, `departmentName`, `createdAt`,
`updatedAt`, `section`, `periodNumber`, `facultyId`, `updatedBy`, `status`

Unique: `day` + `startTime` + `semester` + `departmentId` + `subjectCode`.
`endTime` must be later than `startTime` (24-hour `HH:MM`). There is no room
column; period records leave `classroom` blank unless a timetable row supplies
`room` or `classroom` through an external import.

## Exams

`examId`, `examName`, `examType`, `subjectCode`, `subjectName`, `semester`,
`date`, `startTime`, `endTime`, `room`, `departmentId`, `departmentName`,
`createdAt`, `updatedAt`

Unique: `subjectCode` + `date` + `departmentId`.

## Announcements

`announcementId`, `title`, `description`, `category`, `priority`,
`publishDate`, `targetRole`, `departmentId`, `departmentName`, `createdBy`,
`createdByName`, `createdAt`, `updatedAt`, `updatedBy`

## Notifications

`notificationId`, `userId`, `title`, `message`, `type`, `isRead`, `readAt`,
`createdAt`, `link`, `entityType`, `entityId`, `recipientRole`, `eventType`,
`relatedRecordId`, `readStatus`, `recordId`, `timetableId`, `allocationId`,
`facultyId`, `facultyName`, `subjectId`, `subjectCode`, `subjectName`,
`semester`, `section`, `periodNumber`, `classroom`, `notificationDate`,
`scheduledPeriodStart`, `notificationStage`, `minutesBefore`, `sentAt`,
`deliveryStatus`, `departmentId`, `departmentCode`

`userId` holds the recipient's `userId`, or the register number / employee id
where no linked login exists. `type` is `info`, `success`, `warning` or `error`.
Period reminders use `eventType = PERIOD_REMINDER_<minutes>` (`15`, `5`, `0`),
`deliveryStatus = IN_APP`, and a deep link to
`/faculty/period-attendance?recordId=<recordId>`. The later columns were appended
after the sheet already existed; run `setupSheets()` after deploying to add them.

## StudentLetterRequests

`letterRequestId`, `studentId`, `studentUserId`, `registerNumber`, `studentName`,
`departmentId`, `departmentCode`, `departmentName`, `semester`, `section`,
`letterType`, `letterSubject`, `letterContent`, `detailsJson`, `requestDate`,
`requestedFromDate`, `requestedToDate`, `requestedFromTime`, `requestedToTime`,
`reason`, `supportingDocumentUrl`, `documentUrl`, `pdfUrl`, `wordUrl`,
`facultyId`, `facultyName`, `facultyUserId`, `facultyDecision`, `facultyRemarks`,
`facultyReviewedAt`, `hodId`, `hodName`, `hodUserId`, `hodDecision`,
`hodRemarks`, `hodReviewedAt`, `requestStatus`, `finalDecisionAt`,
`resubmissionOf`, `submittedAt`, `createdAt`, `updatedAt`

`letterType` is `permission`, `leave` or `od`. `requestStatus` is one of
`PENDING_FACULTY`, `FACULTY_APPROVED_PENDING_HOD`, `REJECTED_BY_FACULTY`,
`APPROVED`, `REJECTED_BY_HOD`. `letterSubject` / `letterContent` are frozen once
submitted; a resubmission creates a new row whose `resubmissionOf` points at the
original `letterRequestId`, so history is never rewritten.

## LetterApprovalHistory

`historyId`, `letterRequestId`, `action`, `previousStatus`, `newStatus`,
`actorId`, `actorName`, `actorRole`, `remarks`, `departmentId`, `createdAt`

Append-only. One row per submit, resubmit, faculty decision and HOD decision.

## LetterNotifications

`letterNotificationId`, `letterRequestId`, `userId`, `recipientRole`, `title`,
`message`, `type`, `departmentId`, `isRead`, `createdAt`

Letter-scoped mirror of `Notifications`, written in the same bridge action so the
student/faculty/HOD portals can deep-link straight to the request.

## AuditLog

`auditId`, `action`, `resource`, `recordId`, `performedBy`, `performedByName`,
`performedByRole`, `departmentId`, `detail`, `createdAt`

Append-only. `action` is one of `create`, `update`, `delete`, `login`,
`login_failed`, `reopen_update`. `detail` carries the reason for destructive
actions.