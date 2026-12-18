const DAYS = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const DAY_ALIASES = {
  mon: 'Monday', monday: 'Monday',
  tue: 'Tuesday', tues: 'Tuesday', tuesday: 'Tuesday',
  wed: 'Wednesday', wednesday: 'Wednesday',
  thu: 'Thursday', thur: 'Thursday', thurs: 'Thursday', thursday: 'Thursday',
  fri: 'Friday', friday: 'Friday',
  sat: 'Saturday', saturday: 'Saturday',
  sun: 'Sunday', sunday: 'Sunday',
};

const normalizeDay = (value) => {
  const key = String(value || '').trim().toLowerCase().replace(/[^a-z]/g, '');
  return DAY_ALIASES[key] || null;
};

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const upper = (v) => clean(v).toUpperCase();

const parseTime = (value) => {
  const s = clean(value).replace(/\./g, ':').replace(/\s+/g, '');
  const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?(am|pm)?$/i) || s.match(/^(\d{1,2})(am|pm)$/i);
  if (!m) return '';
  let h = Number(m[1]);
  let min = m[2] && !/am|pm/i.test(m[2]) ? Number(m[2]) : 0;
  const mer = (m[3] || m[2] && /am|pm/i.test(m[2]) ? (m[3] || m[2]) : '').toLowerCase();
  if (mer === 'pm' && h < 12) h += 12;
  if (mer === 'am' && h === 12) h = 0;
  if (h < 0 || h > 23 || min < 0 || min > 59) return '';
  return `${String(h).padStart(2,'0')}:${String(min).padStart(2,'0')}`;
};

const parseTimeRange = (text) => {
  const s = clean(text);
  const m = s.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|–|—)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  if (!m) return null;
  const startTime = parseTime(m[1]);
  const endTime = parseTime(m[2]);
  if (!startTime || !endTime) return null;
  return { startTime, endTime };
};

const extractPeriod = (text) => {
  const m = clean(text).match(/\b(?:period|p|hr|hour)\s*[-:#]*\s*(\d{1,2})\b/i) || clean(text).match(/^(\d{1,2})$/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 20 ? n : null;
};

const extractSemester = (text) => {
  const m = clean(text).match(/\b(?:sem(?:ester)?|s)\s*[-:#]*\s*(\d{1,2})\b/i);
  if (!m) return null;
  const n = Number(m[1]); return n >= 1 && n <= 10 ? n : null;
};
const extractSection = (text) => {
  const m = clean(text).match(/\b(?:sec(?:tion)?|class)\s*[-:#]*\s*([A-D])\b/i);
  return m ? upper(m[1]) : '';
};

const looksLikeCode = (v) => /^[A-Z]{2,6}\d{2,4}[A-Z0-9-]*$/.test(upper(v)) || /^[A-Z0-9]{2,10}$/.test(upper(v)) && /\d/.test(v);

const splitCells = (line) => {
  if (line.includes('\t')) return line.split('\t').map(clean).filter(Boolean);
  if (line.includes('|')) return line.split('|').map(clean).filter(Boolean);
  if (line.includes(',')) return line.split(',').map(clean);
  // split on 2+ spaces
  const parts = line.split(/\s{2,}/).map(clean).filter(Boolean);
  return parts.length > 1 ? parts : [clean(line)];
};

const scoreRow = (row) => {
  let score = 0;
  if (row.day) score += 2;
  if (row.periodNumber) score += 1;
  if (row.startTime && row.endTime) score += 2;
  if (row.subjectCode) score += 2;
  if (row.subjectName) score += 1;
  if (row.facultyName) score += 1;
  return score;
};

const parseLineBased = (text, defaults = {}) => {
  const lines = String(text || '').split(/\n+/).map((l) => l.replace(/[|]/g, ' ').replace(/\s+/g,' ').trim()).filter(Boolean);
  const rows = [];
  const warnings = [];
  let currentDay = defaults.day || '';
  let currentSection = defaults.section || '';
  let currentSemester = defaults.semester || '';

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const dayFound = normalizeDay(line.split(/\s+/)[0]) || normalizeDay(line);
    if (dayFound && line.split(/\s+/).length <= 3) { currentDay = dayFound; continue; }
    // inline day
    const dayInline = DAYS.find((d) => line.toLowerCase().startsWith(d.toLowerCase()));
    let rest = line;
    let day = currentDay;
    if (dayInline) { day = dayInline; rest = line.slice(dayInline.length).replace(/^[:\-\s]+/, ''); }

    const sem = extractSemester(line); if (sem) currentSemester = sem;
    const sec = extractSection(line); if (sec) currentSection = sec;

    const range = parseTimeRange(rest) || parseTimeRange(line);
    const period = extractPeriod(rest) || extractPeriod(line);

    // try to find subject code
    const tokens = rest.split(/[\s,;/]+/).map(clean).filter(Boolean);
    let subjectCode = '';
    let subjectName = '';
    let facultyName = '';

    // patterns: CODE - Name - Faculty / CODE Name Faculty / Name (CODE) Faculty
    const codeToken = tokens.find((t) => looksLikeCode(t));
    if (codeToken) subjectCode = upper(codeToken);

    // remove day/time/period/code tokens from a working string
    let work = rest;
    if (range) work = work.replace(range.raw || '', ' ');
    work = work.replace(/\b(?:period|p|hr|hour)\s*[-:#]*\s*\d{1,2}\b/ig, ' ');
    work = work.replace(/\b(?:sem(?:ester)?|s)\s*[-:#]*\s*\d{1,2}\b/ig, ' ');
    work = work.replace(/\b(?:sec(?:tion)?|class)\s*[-:#]*\s*[A-D]\b/ig, ' ');
    if (subjectCode) work = work.replace(new RegExp(subjectCode.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'), 'i'), ' ');
    work = work.replace(/[-–—:|,]/g, ' ').replace(/\s+/g, ' ').trim();

    // split remaining into name/faculty heuristically
    const parts = work.split(/\s{2,}|\//).map(clean).filter(Boolean);
    if (parts.length >= 2) {
      // if last part looks like a person name (letters/spaces/dots) treat as faculty
      const last = parts[parts.length - 1];
      const first = parts.slice(0, -1).join(' ');
      if (/^[A-Za-z.\s]{2,40}$/.test(last) && !/\d/.test(last)) {
        subjectName = first;
        facultyName = last;
      } else {
        subjectName = parts[0];
        facultyName = parts.slice(1).join(' ');
      }
    } else if (parts.length === 1) {
      subjectName = parts[0];
    }

    // avoid header/noise lines
    const lower = line.toLowerCase();
    if (/^(time table|timetable|department|semester|section|day|period|lunch|break|recess)\b/.test(lower) && !subjectCode && !range) {
      continue;
    }
    if (!subjectCode && !subjectName && !range && !period) continue;

    const row = {
      day: day || '',
      periodNumber: period || '',
      startTime: range ? range.startTime : '',
      endTime: range ? range.endTime : '',
      subjectName: clean(subjectName),
      subjectCode: subjectCode || '',
      facultyName: clean(facultyName),
      section: currentSection || defaults.section || '',
      semester: currentSemester || defaults.semester || '',
      sourceLine: line,
    };
    // If we detected a range but range.raw not set, store raw match
    if (range && !range.raw) {
      const m = line.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|–|—)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
      if (m) range.raw = m[0];
    }
    if (scoreRow(row) >= 2) rows.push(row);
  }

  return { rows, warnings };
};

const parseTimetableText = (text, defaults = {}) => {
  const { rows, warnings } = parseLineBased(text, defaults);
  // de-dup obvious duplicates
  const seen = new Set();
  const deduped = [];
  for (const r of rows) {
    const key = [r.day,r.periodNumber,r.startTime,r.endTime,r.subjectCode,r.section,r.semester].join('|').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(r);
  }
  if (!deduped.length) warnings.push('No timetable rows could be detected. You can still add rows manually in the preview.');
  return { rows: deduped, warnings, rawText: String(text || '') };
};

module.exports = { parseTimetableText, normalizeDay, parseTimeRange, parseTime };
