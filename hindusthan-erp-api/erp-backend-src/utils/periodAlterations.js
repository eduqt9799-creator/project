/**
 * Pure helpers shared by the period-attendance generator and the staff period
 * alteration service. Keeping them here avoids a circular dependency between
 * the two services.
 */

const trim = (value) => String(value === null || value === undefined ? '' : value).trim();
const upper = (value) => trim(value).toUpperCase();
const numeric = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const sectionOf = (value) => upper(value) || 'A';

const APPROVED = new Set(['APPROVED', 'ACTIVE', 'CONFIRMED']);
const TEMPORARY_TYPES = new Set(['TEMPORARY', 'SUBSTITUTION', 'EXCHANGE']);

const normalizeAlteration = (row) => {
  if (!row || typeof row !== 'object') return row;
  const originalDate = trim(row.originalDate || row.date).slice(0, 10);
  const newDate = trim(row.newDate || row.replacementDate).slice(0, 10);
  return {
    ...row,
    alterationId: trim(row.alterationId),
    alterationType: upper(row.alterationType || row.type),
    alterationStatus: upper(row.alterationStatus || row.status),
    originalTimetableId: trim(row.originalTimetableId),
    exchangeWithTimetableId: trim(row.exchangeWithTimetableId),
    exchangeGroupId: trim(row.exchangeGroupId),
    originalAllocationId: trim(row.originalAllocationId),
    replacementAllocationId: trim(row.replacementAllocationId),
    originalFacultyId: trim(row.originalFacultyId),
    originalFacultyName: trim(row.originalFacultyName),
    replacementFacultyId: trim(row.replacementFacultyId),
    replacementFacultyName: trim(row.replacementFacultyName),
    subjectId: trim(row.subjectId),
    subjectCode: upper(row.subjectCode),
    subjectName: trim(row.subjectName),
    newSubjectCode: upper(row.newSubjectCode),
    newSubjectName: trim(row.newSubjectName),
    semester: numeric(row.semester),
    section: sectionOf(row.section),
    newSemester: numeric(row.newSemester),
    newSection: sectionOf(row.newSection),
    originalDay: trim(row.originalDay),
    originalPeriodNumber: numeric(row.originalPeriodNumber),
    originalDate,
    originalStartTime: trim(row.originalStartTime),
    originalEndTime: trim(row.originalEndTime),
    newDay: trim(row.newDay),
    newPeriodNumber: numeric(row.newPeriodNumber),
    newDate: newDate || originalDate,
    newStartTime: trim(row.newStartTime),
    newEndTime: trim(row.newEndTime),
    reason: trim(row.reason),
    alteredBy: trim(row.alteredBy),
    alteredByName: trim(row.alteredByName),
    alteredByRole: trim(row.alteredByRole),
    approvedBy: trim(row.approvedBy),
    approvedByName: trim(row.approvedByName),
    approvedAt: trim(row.approvedAt),
    departmentId: trim(row.departmentId),
    departmentName: trim(row.departmentName),
    createdAt: trim(row.createdAt),
    updatedAt: trim(row.updatedAt),
  };
};

const isApproved = (row) => APPROVED.has(upper(row && row.alterationStatus));

const isPermanent = (row) => upper(row && row.alterationType) === 'PERMANENT';

const coversDate = (row, date) => {
  const alteration = normalizeAlteration(row);
  const target = trim(date).slice(0, 10);
  if (!isApproved(alteration) || !target) return false;
  if (isPermanent(alteration)) {
    return Boolean(alteration.originalDate) && target >= alteration.originalDate;
  }
  if (!TEMPORARY_TYPES.has(alteration.alterationType)) return false;
  return alteration.originalDate === target || alteration.newDate === target;
};

/**
 * Overlay temporary alterations on the generated candidates for one date.
 * Permanent alterations never reach here: their base timetable row is updated,
 * so the normal generator sees the new assignment directly.
 */
const applyPeriodAlterations = (candidates, alterations, date) => {
  const active = (alterations || [])
    .map(normalizeAlteration)
    .filter((row) => !isPermanent(row) && coversDate(row, date) && row.originalTimetableId);
  if (!active.length) return candidates;
  const byTimetableId = new Map(active.map((row) => [row.originalTimetableId, row]));

  return (candidates || []).map((candidate) => {
    const alteration = byTimetableId.get(trim(candidate.timetableId));
    if (!alteration) return candidate;
    const next = { ...candidate };
    if (alteration.replacementFacultyId) {
      next.facultyId = alteration.replacementFacultyId;
      next.facultyName = alteration.replacementFacultyName;
    }
    if (alteration.newSubjectCode) {
      next.subjectCode = alteration.newSubjectCode;
      next.subjectName = alteration.newSubjectName || next.subjectName;
    }
    if (alteration.newSemester) next.semester = alteration.newSemester;
    if (alteration.newSection) next.section = alteration.newSection;
    if (alteration.newPeriodNumber) next.periodNumber = alteration.newPeriodNumber;
    if (alteration.newStartTime) next.scheduledStartTime = alteration.newStartTime;
    if (alteration.newEndTime) next.scheduledEndTime = alteration.newEndTime;
    next.isAltered = true;
    next.alterationId = alteration.alterationId;
    return next;
  });
};

const alterationForRecord = (alterations, record) => {
  if (!record) return null;
  const date = trim(record.attendanceDate).slice(0, 10);
  return (
    (alterations || [])
      .map(normalizeAlteration)
      .find(
        (row) =>
          coversDate(row, date) &&
          row.originalTimetableId &&
          row.originalTimetableId === trim(record.timetableId)
      ) || null
  );
};

module.exports = {
  APPROVED,
  normalizeAlteration,
  isApproved,
  isPermanent,
  coversDate,
  applyPeriodAlterations,
  alterationForRecord,
};
