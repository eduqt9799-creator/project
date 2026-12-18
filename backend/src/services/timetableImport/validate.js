const fs = require('fs');
const { parseTimetableUpload } = require('../services/timetableImport');
const { timetableConflicts } = require('../utils/timetableConflicts');
const { SINGLE_DEPARTMENT } = require('../config/department');

const DAY_SET = new Set(['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday']);
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const sectionOf = (value) => String(value ?? '').trim().toUpperCase() || 'A';

const normalizeEntry = (row, defaults = {}) => {
  const dayRaw = String(row.day || defaults.day || '').trim();
  const day = DAY_SET.has(dayRaw) ? dayRaw : (DAY_SET.has(dayRaw[0]?.toUpperCase() + dayRaw.slice(1).toLowerCase()) ? dayRaw[0].toUpperCase() + dayRaw.slice(1).toLowerCase() : dayRaw);
  return {
    day,
    periodNumber: row.periodNumber === '' || row.periodNumber === undefined || row.periodNumber === null ? '' : Number(row.periodNumber),
    startTime: String(row.startTime || '').trim(),
    endTime: String(row.endTime || '').trim(),
    subjectName: String(row.subjectName || '').trim(),
    subjectCode: String(row.subjectCode || '').trim().toUpperCase(),
    facultyName: String(row.facultyName || '').trim(),
    facultyId: String(row.facultyId || '').trim(),
    section: sectionOf(row.section || defaults.section),
    semester: row.semester === '' || row.semester === undefined || row.semester === null ? Number(defaults.semester) : Number(row.semester),
    departmentId: SINGLE_DEPARTMENT.departmentId,
    departmentName: SINGLE_DEPARTMENT.departmentName,
    sourceLine: String(row.sourceLine || '').trim(),
  };
};

const validateShape = (entry) => {
  const errors = [];
  if (!DAY_SET.has(entry.day)) errors.push('Day is invalid.');
  if (!Number.isInteger(entry.periodNumber) || entry.periodNumber < 1 || entry.periodNumber > 20) errors.push('Period number must be 1-20.');
  if (!HHMM_RE.test(entry.startTime) || !HHMM_RE.test(entry.endTime)) errors.push('Start/end time must be HH:MM.');
  if (!entry.subjectCode) errors.push('Subject code is required.');
  if (!entry.subjectName) errors.push('Subject name is required.');
  if (!entry.facultyName && !entry.facultyId) errors.push('Faculty name is required.');
  if (!Number.isInteger(entry.semester) || entry.semester < 1 || entry.semester > 10) errors.push('Semester must be 1-10.');
  if (!entry.section) errors.push('Section is required.');
  return errors;
};

const enrichEntries = (entries, { faculties = [], subjects = [], allocations = [] } = {}) => {
  const facById = new Map(faculties.map((f) => [String(f.facultyId || '').trim(), f]));
  const facByName = new Map();
  faculties.forEach((f) => {
    const name = String(f.name || f.facultyName || '').trim().toLowerCase();
    if (name && !facByName.has(name)) facByName.set(name, f);
  });
  const subjByCodeSem = new Map();
  subjects.forEach((s) => {
    const key = `${String(s.subjectCode || '').trim().toUpperCase()}|${Number(s.semester)}`;
    if (!subjByCodeSem.has(key)) subjByCodeSem.set(key, s);
  });

  return entries.map((raw) => {
    const entry = { ...raw };
    const warnings = [];
    if (!entry.facultyId && entry.facultyName) {
      const match = facByName.get(String(entry.facultyName).trim().toLowerCase());
      if (match) { entry.facultyId = String(match.facultyId || ''); entry.facultyName = match.name || entry.facultyName; }
      else warnings.push('Faculty name not matched to a faculty record; select faculty before publishing.');
    } else if (entry.facultyId && facById.has(entry.facultyId)) {
      const f = facById.get(entry.facultyId); entry.facultyName = f.name || entry.facultyName;
    }
    const subj = subjByCodeSem.get(`${entry.subjectCode}|${Number(entry.semester)}`);
    if (subj) {
      if (!entry.subjectName) entry.subjectName = subj.subjectName || '';
      if (entry.subjectName && subj.subjectName && entry.subjectName.toLowerCase() !== String(subj.subjectName).toLowerCase()) {
        // keep extracted but note
      }
    } else {
      warnings.push('Subject code not found for selected semester/department.');
    }
    // if faculty still missing but allocation uniquely identifies faculty for subject+semester
    if (!entry.facultyId && entry.subjectCode && entry.semester) {
      const matches = allocations.filter((a) => String(a.subjectCode || '').toUpperCase() === entry.subjectCode && Number(a.semester) === Number(entry.semester) && String(a.status||'active').toLowerCase()==='active');
      if (matches.length === 1) {
        entry.facultyId = String(matches[0].facultyId || '');
        entry.facultyName = matches[0].facultyName || entry.facultyName;
        warnings.push('Faculty auto-selected from subject allocation; verify.');
      }
    }
    return { ...entry, warnings };
  });
};

const evaluateEntries = (entries, context) => {
  const { rows = [], subjects = [], faculties = [], allocations = [] } = context;
  const normalized = entries.map((r) => normalizeEntry(r, r));
  const enriched = enrichEntries(normalized, { faculties, subjects, allocations });
  return enriched.map((entry, index) => {
    const shapeErrors = validateShape(entry);
    // conflict check against existing rows and against other entries in same payload
    const otherPayload = enriched.filter((_, i) => i !== index).map((e) => ({ ...e, timetableId: `__new_${i}` }));
    const conflicts = shapeErrors.length ? [] : timetableConflicts({
      entry,
      excludeId: '',
      rows: rows.concat(otherPayload),
      subjects,
      faculties,
      allocations,
    });
    // duplicate inside payload (same day/period/section/semester)
    const dup = enriched.findIndex((e, i) => i !== index && e.day === entry.day && Number(e.periodNumber) === Number(entry.periodNumber) && sectionOf(e.section) === sectionOf(entry.section) && Number(e.semester) === Number(entry.semester));
    const payloadConflicts = dup >= 0 ? [`Duplicate period in uploaded file: ${entry.day} period ${entry.periodNumber} section ${entry.section}.`] : [];
    const allConflicts = [...shapeErrors, ...payloadConflicts, ...conflicts];
    return {
      ...entry,
      rowNumber: index + 1,
      errors: allConflicts,
      warnings: entry.warnings || [],
      status: allConflicts.length ? 'error' : (entry.warnings && entry.warnings.length ? 'warning' : 'ready'),
    };
  });
};

module.exports = { normalizeEntry, evaluateEntries, sectionOf, parseTimetableUpload };
