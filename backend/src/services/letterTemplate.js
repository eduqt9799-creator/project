/**
 * Letter rendering.
 *
 * The uploaded reference document ("leetr format.docx") uses a Times New Roman
 * A4 letter: a centred college/department heading, a right-aligned date, a
 * "From" block with the student's details, a "To" block addressed to the HOD,
 * a bold subject line, and the formal body and closing. All three letter types
 * share that frame; only the title, subject and body paragraphs change.
 *
 * The output is plain text with one logical line per entry so the same frozen
 * text feeds the on-screen preview, the .docx and the .pdf. letterDocuments.js
 * turns these lines into a formatted Word document / PDF.
 */

const COLLEGE_NAME = 'HINDUSTHAN COLLEGE OF ENGINEERING';
const COLLEGE_ADDRESS = 'Ingur, Perundurai';
const COLLEGE_ADDRESS_LINE = 'Hindusthan College of Engineering';
const DEFAULT_DEPARTMENT = 'Computer Science and Engineering';

const LETTER_TYPES = {
  permission: {
    label: 'Permission Letter',
    title: 'PERMISSION LETTER',
  },
  leave: {
    label: 'Leave Letter',
    title: 'LEAVE LETTER',
  },
  od: {
    label: 'On Duty (OD) Letter',
    title: 'ON DUTY LETTER',
  },
};

const LETTER_TYPE_ALIASES = {
  permission: 'permission',
  permission_letter: 'permission',
  leave: 'leave',
  leave_letter: 'leave',
  od: 'od',
  on_duty: 'od',
  on_duty_letter: 'od',
  onduty: 'od',
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const normaliseType = (value) => {
  const key = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return LETTER_TYPE_ALIASES[key] || '';
};

const letterTypeLabel = (value) => {
  const key = normaliseType(value);
  return key ? LETTER_TYPES[key].label : '';
};

/** `2026-03-14` -> `14 March 2026`. Anything unparseable is returned as-is. */
const formatDate = (value) => {
  const text = String(value || '').trim();
  if (!text) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return text;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return text;
  return `${day} ${MONTHS[month - 1]} ${year}`;
};

/** Formats `HH:MM` without seconds as `10:30 AM`. */
const formatTime = (value) => {
  const text = String(value || '').trim();
  const match = /^(\d{1,2}):(\d{2})/.exec(text);
  if (!match) return text;
  let hours = Number(match[1]);
  const minutes = match[2];
  if (hours < 0 || hours > 23) return text;
  const suffix = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 === 0 ? 12 : hours % 12;
  return `${hours}:${minutes} ${suffix}`;
};

const dayCount = (fromDate, toDate) => {
  const from = new Date(`${fromDate}T00:00:00Z`);
  const to = new Date(`${toDate || fromDate}T00:00:00Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return 0;
  const diff = Math.round((to - from) / 86400000);
  return diff >= 0 ? diff + 1 : 0;
};

const dayCountText = (count) => (count === 1 ? 'one day' : `${count} days`);

const todayDateText = () => {
  const today = new Date();
  return `${String(today.getDate()).padStart(2, '0')} ${MONTHS[today.getMonth()]} ${today.getFullYear()}`;
};

const clean = (value) => String(value === undefined || value === null ? '' : value).trim();

const departmentOf = (details) => clean(details.departmentName || details.department) || DEFAULT_DEPARTMENT;

const studentIntro = (details, department) => {
  const name = clean(details.studentName) || 'the undersigned';
  const registerNumber = clean(details.registerNumber);
  const semester = clean(details.semester);
  const section = clean(details.section);
  return (
    `I am ${name}${registerNumber ? ` (Register Number ${registerNumber})` : ''}, ` +
    `a student of ${semester ? `${semester} semester` : 'this semester'}` +
    `${section ? `, section ${section}` : ''}, Department of ${department}.`
  );
};

const leaveRequest = (details) => {
  const from = formatDate(details.requestedFromDate);
  const to = formatDate(details.requestedToDate);
  const days = dayCount(details.requestedFromDate, details.requestedToDate);
  const count = dayCountText(days);
  if (from && to && from !== to) return `I kindly request leave from ${from} to ${to} (${count}).`;
  if (from) return `I kindly request leave on ${from} (${count}).`;
  return 'I kindly request leave.';
};

const permissionRequest = (details) => {
  const date = formatDate(details.requestedFromDate);
  const fromTime = formatTime(details.requestedFromTime);
  const toTime = formatTime(details.requestedToTime);
  if (date && fromTime && toTime) return `I kindly request permission on ${date} from ${fromTime} to ${toTime}.`;
  if (date && fromTime) return `I kindly request permission on ${date} from ${fromTime}.`;
  if (date) return `I kindly request permission on ${date}.`;
  return 'I kindly request permission.';
};

const odRequest = (details) => {
  const eventName = clean(details.eventName) || 'the event';
  const organizer = clean(details.eventOrganizer);
  const location = clean(details.eventLocation);
  const from = formatDate(details.requestedFromDate);
  const to = formatDate(details.requestedToDate);
  const days = dayCount(details.requestedFromDate, details.requestedToDate);
  const count = dayCountText(days);

  const where = [organizer ? `organised by ${organizer}` : '', location ? `at ${location}` : ''].filter(Boolean).join(' ');
  const when = from && to && from !== to ? `from ${from} to ${to}` : from ? `on ${from}` : '';
  const tail = [where, when, count ? `(${count})` : ''].filter(Boolean).join(' ');
  return `I kindly request On Duty (OD) permission for ${eventName}${tail ? `, ${tail}` : ''}.`;
};

const subjectFor = (type, details) => {
  if (type === 'leave') {
    const from = formatDate(details.requestedFromDate);
    const to = formatDate(details.requestedToDate);
    if (from && to && from !== to) return `Leave Request - from ${from} to ${to}`;
    if (from) return `Leave Request - on ${from}`;
    return 'Leave Request';
  }
  if (type === 'permission') {
    const date = formatDate(details.requestedFromDate);
    return date ? `Request for Permission on ${date}` : 'Request for Permission';
  }
  const eventName = clean(details.eventName) || 'Event';
  return `Request for On Duty Permission - ${eventName}`;
};

const bodyParagraphs = (type, details, department) => {
  const intro = studentIntro(details, department);

  if (type === 'leave') {
    const reason = clean(details.reason);
    const extra = clean(details.additionalInfo);
    return [
      intro,
      '',
      leaveRequest(details),
      '',
      `Reason for leave: ${reason || '-'}`,
      ...(extra ? ['', `Additional information: ${extra}`] : []),
      '',
      'I request you to kindly sanction the leave. I will ensure that I catch up on the classes and assessments covered during this period.',
    ];
  }

  if (type === 'permission') {
    const reason = clean(details.reason);
    const purpose = clean(details.purpose);
    const extra = clean(details.additionalInfo);
    return [
      intro,
      '',
      permissionRequest(details),
      '',
      `Reason for permission: ${reason || '-'}`,
      '',
      `Purpose of permission: ${purpose || '-'}`,
      ...(extra ? ['', `Additional remarks: ${extra}`] : []),
      '',
      'I request you to kindly grant me permission for the above period. I will take responsibility for completing any academic work I miss.',
    ];
  }

  const purpose = clean(details.purpose);
  const participation = clean(details.participationDetails);
  return [
    intro,
    '',
    odRequest(details),
    '',
    `Purpose of participation: ${purpose || '-'}`,
    '',
    `Participation details: ${participation || '-'}`,
    '',
    'I request you to kindly grant me On Duty for the above event. I will ensure that I complete any academic work, assignments or assessments missed during this period.',
  ];
};

/**
 * Build the subject and full plain-text letter.
 * Throws on an unknown letter type so a route never stores a half-rendered row.
 */
const buildLetter = (details) => {
  const type = normaliseType(details && details.letterType);
  if (!type) throw new Error('Unknown letter type. Choose Permission, Leave or On Duty (OD).');
  const d = details || {};
  const department = departmentOf(d);
  const subject = subjectFor(type, d);

  const from = [
    'From',
    clean(d.studentName),
    clean(d.registerNumber) ? `Register Number: ${clean(d.registerNumber)}` : '',
    clean(d.semester)
      ? `Semester: ${clean(d.semester)}${clean(d.section) ? `    Section: ${clean(d.section)}` : ''}`
      : '',
    `Department of ${department}`,
    COLLEGE_ADDRESS_LINE,
    COLLEGE_ADDRESS,
  ].filter((line) => line !== '');

  const to = [
    'To',
    'The Head of the Department',
    `Department of ${department}`,
    COLLEGE_ADDRESS_LINE,
    COLLEGE_ADDRESS,
  ];

  const lines = [
    COLLEGE_NAME,
    `Department of ${department}`,
    LETTER_TYPES[type].title,
    `Date: ${todayDateText()}`,
    ...from,
    '',
    ...to,
    '',
    `Subject: ${subject}`,
    '',
    'Respected Sir/Madam,',
    '',
    ...bodyParagraphs(type, d, department),
    '',
    'Thank you.',
    '',
    'Yours faithfully,',
    clean(d.studentName),
    clean(d.registerNumber) ? `Register Number: ${clean(d.registerNumber)}` : '',
  ];

  const content = lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .trimEnd()
    .concat('\n');

  return { subject, content, letterType: type, label: LETTER_TYPES[type].label, title: LETTER_TYPES[type].title };
};

module.exports = {
  COLLEGE_NAME,
  COLLEGE_ADDRESS,
  DEFAULT_DEPARTMENT,
  LETTER_TYPES,
  normaliseType,
  letterTypeLabel,
  formatDate,
  formatTime,
  dayCount,
  buildLetter,
};
