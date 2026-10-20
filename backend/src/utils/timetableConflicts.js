/**
 * Server-side timetable conflict rules.
 *
 * This mirrors apps-script/Code.gs `timetableConflicts_` exactly: the backend
 * rejects a clashing entry before it ever reaches the bridge, and the bridge
 * re-checks under a script lock, so neither side alone can create a double
 * booking. If a rule changes here it must change there too (and vice versa).
 */

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const timeToMinutes = (value) => {
  const match = TIME_RE.exec(String(value || '').trim());
  if (!match) return NaN;
  return Number(match[1]) * 60 + Number(match[2]);
};

const sectionOf = (value) => String(value ?? '').trim().toUpperCase() || 'A';

const overlapsTime = (aStart, aEnd, bStart, bEnd) => {
  const as = timeToMinutes(aStart);
  const ae = timeToMinutes(aEnd);
  const bs = timeToMinutes(bStart);
  const be = timeToMinutes(bEnd);
  if ([as, ae, bs, be].some((n) => Number.isNaN(n))) return false;
  return as < be && bs < ae;
};

const isActive = (row) => String(row.status || 'active').toLowerCase() === 'active';

/**
 * @param {object} args
 * @param {object} args.entry        the incoming timetable record (validated against SPECS.timetableEntry)
 * @param {string} [args.excludeId]  timetableId being updated (its own row never clashes with itself)
 * @param {string[]} args.rows       all Timetable rows
 * @param {string[]} args.subjects   all Subject rows
 * @param {string[]} args.faculties  all Faculty rows
 * @param {string[]} args.allocations all SubjectAllocation rows
 * @returns {string[]} human-readable conflict messages, in rule order, de-duplicated
 */
const timetableConflicts = ({ entry = {}, excludeId = '', rows = [], subjects = [], faculties = [], allocations = [] }) => {
  const errors = [];
  const start = String(entry.startTime || '').trim();
  const end = String(entry.endTime || '').trim();
  const as = timeToMinutes(start);
  const ae = timeToMinutes(end);
  if (Number.isNaN(as) || Number.isNaN(ae)) errors.push('Use 24-hour HH:MM for the period times.');
  else if (ae <= as) errors.push('Period end time must be later than the start time.');

  const period = Number(entry.periodNumber);
  if (!Number.isInteger(period) || period < 1 || period > 20) errors.push('A valid period number (1-20) is required.');

  const day = String(entry.day || '').trim();
  const departmentId = String(entry.departmentId || '').trim();
  const semester = Number(entry.semester);
  const section = sectionOf(entry.section);
  const subjectCode = String(entry.subjectCode || '').trim().toUpperCase();
  const facultyId = String(entry.facultyId || '').trim();
  const facultyName = String(entry.facultyName || '').trim();
  const exclude = String(excludeId || '').trim();

  if (subjectCode) {
    const subject = subjects.find(
      (s) =>
        String(s.subjectCode || '').trim().toUpperCase() === subjectCode &&
        Number(s.semester) === semester &&
        (!departmentId || String(s.departmentId || '').trim() === departmentId) &&
        isActive(s)
    );
    if (!subject) errors.push(`Subject ${subjectCode} is not offered in semester ${semester} of this department.`);
  }

  if (facultyId) {
    const faculty = faculties.find((f) => String(f.facultyId || '').trim() === facultyId);
    if (!faculty) errors.push('The selected faculty member does not exist.');
    else if (departmentId && String(faculty.departmentId || '').trim() !== departmentId) {
      errors.push('The selected faculty member belongs to another department.');
    } else if (!isActive(faculty)) {
      errors.push('The selected faculty member is not active.');
    }

    if (subjectCode) {
      const allocated = allocations.some(
        (a) =>
          String(a.facultyId || '').trim() === facultyId &&
          String(a.subjectCode || '').trim().toUpperCase() === subjectCode &&
          Number(a.semester) === semester &&
          isActive(a)
      );
      if (!allocated) errors.push(`The selected faculty member is not allocated to ${subjectCode} for this semester.`);
    }
  }

  rows.forEach((row) => {
    const id = String(row.timetableId || '').trim();
    if (exclude && id === exclude) return;
    if (departmentId && String(row.departmentId || '').trim() !== departmentId) return;
    if (String(row.day || '').trim() !== day) return;
    if (!overlapsTime(start, end, row.startTime, row.endTime)) return;

    const rowFacultyId = String(row.facultyId || '').trim();
    const rowFacultyName = String(row.facultyName || '').trim();
    if (facultyId && rowFacultyId && facultyId === rowFacultyId) {
      errors.push(`${rowFacultyName || facultyName} is already assigned to ${row.subjectCode || ''} on ${day} at ${row.startTime}.`);
    } else if (!facultyId && !rowFacultyId && facultyName && facultyName === rowFacultyName) {
      errors.push(`${facultyName} is already assigned on ${day} at ${row.startTime}.`);
    }

    if (sectionOf(row.section) === section && Number(row.semester) === semester && Number(row.periodNumber) === period) {
      errors.push(
        `Period ${period} on ${day} already has an entry for semester ${semester} section ${section} (${row.subjectCode || ''}). Clear it first.`
      );
    }
  });

  return errors.filter((message, index) => errors.indexOf(message) === index);
};

module.exports = { timetableConflicts, timeToMinutes, sectionOf };
