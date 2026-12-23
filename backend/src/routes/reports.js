const router = require('express').Router();
const dataService = require('../services/dataService');
const appsScript = require('../services/appsScriptClient');
const { requireRole, actorOf } = require('../middleware/auth');
const { asyncHandler, badRequest, forbidden } = require('../middleware/error');
const { bySemesterThenCode } = require('../utils/subjectOrder');
const { byRegisterNumber } = require('../utils/naturalSort');
const { resolveFacultyRow, allocationsFor } = require('../utils/facultyScope');
const { reportDocx, reportPdf, reportXlsx, safeFilePart } = require('../services/letterDocuments');

/**
 * Department reports.
 *
 * Filtering and department scoping happen here on the server, so an HOD can only
 * ever download their own department's rows, and a faculty member can only
 * download rows for subjects allocated to them. The export is CSV with a UTF-8
 * BOM so it opens correctly in Excel.
 */

/** Reports the UI may offer, with the columns shown for each. */
const REPORTS = {
  attendance: {
    label: 'Attendance Reports',
    idField: 'attendanceRecordId',
    timestampField: 'submissionTime',
    columns: ['attendanceRecordId','date','day','periodNumber','facultyName','subjectName','subjectCode','semester','section','startTime','endTime','submissionTime','totalStudents','presentCount','absentCount','odCount','correctionStatus'],
    sort: (a,b)=>String(b.submissionTime||b.date||'').localeCompare(String(a.submissionTime||a.date||'')) || String(b.attendanceRecordId||'').localeCompare(String(a.attendanceRecordId||'')),
  },
  letters: {
    label: 'Student Leave, Permission & OD Letters',
    idField: 'letterId',
    timestampField: 'submittedAt',
    columns: ['letterId','studentName','registerNumber','semester','section','letterType','submittedAt','facultyApprovalStatus','facultyApprovalDateTime','hodFinalApprovalStatus','hodDecisionDateTime','rejectionReason'],
    sort: (a,b)=>String(b.submittedAt||b.createdAt||'').localeCompare(String(a.submittedAt||a.createdAt||'')) || String(b.letterId||'').localeCompare(String(a.letterId||'')),
  },
  timetable: {
    label: 'Timetable Reports',
    idField: 'timetableId',
    timestampField: 'lastUpdatedAt',
    columns: ['timetableId','facultyName','subjectName','subjectCode','day','periodNumber','startTime','endTime','semester','section','classroom','allocationDate','lastUpdatedAt','allocationStatus'],
    sort: (a,b)=>String(b.lastUpdatedAt||b.allocationDate||'').localeCompare(String(a.lastUpdatedAt||a.allocationDate||'')) || String(b.timetableId||'').localeCompare(String(a.timetableId||'')),
  },
  students: {
    label: 'Student Details',
    idField: 'registerNumber',
    timestampField: 'updatedAt',
    columns: ['studentName','registerNumber','email','department','semester','section','recordCreationDate','accountStatus','lastUpdatedAt'],
    sort: (a,b)=>String(b.updatedAt||b.recordCreationDate||'').localeCompare(String(a.updatedAt||a.recordCreationDate||'')) || byRegisterNumber(a,b),
  },
  faculty: {
    label: 'Faculty Details',
    idField: 'facultyId',
    timestampField: 'updatedAt',
    columns: ['facultyName','facultyId','officialEmail','department','designation','assignedSubjects','assignedSemesterSection','accountStatus','accountCreationDate','lastUpdatedAt'],
    sort: (a,b)=>String(b.updatedAt||b.accountCreationDate||'').localeCompare(String(a.updatedAt||a.accountCreationDate||'')) || String(a.facultyName||'').localeCompare(String(b.facultyName||'')),
  },
  assignments: {
    label: 'Assignment Reports',
    idField: 'assignmentId',
    timestampField: 'createdAt',
    columns: ['assignmentId','assignmentTitle','subjectName','subjectCode','facultyName','semester','section','createdAt','submissionDeadline','assignmentStatus','studentSubmissionCount','pendingSubmissionCount'],
    sort: (a,b)=>String(b.createdAt||b.assignedDate||'').localeCompare(String(a.createdAt||a.assignedDate||'')) || String(b.assignmentId||'').localeCompare(String(a.assignmentId||'')),
  },
  materials: {
    label: 'Study Materials Shared Reports',
    idField: 'materialId',
    timestampField: 'uploadedAt',
    columns: ['materialId','materialTitle','subjectName','subjectCode','uploadedBy','facultyName','semester','section','fileName','fileType','uploadedAt','lastUpdatedAt','publicationStatus','fileUrl'],
    sort: (a,b)=>String(b.uploadedAt||b.uploadedDate||'').localeCompare(String(a.uploadedAt||a.uploadedDate||'')) || String(b.materialId||'').localeCompare(String(a.materialId||'')),
  },
  exams: {
    label: 'Exam Reports',
    idField: 'examId',
    timestampField: 'updatedAt',
    columns: ['examId','examName','examType','examNumber','subjectName','subjectCode','semester','date','startTime','endTime','duration','room','publishStatus','examDetails','updatedAt'],
    sort: (a,b)=>String(b.date||'').localeCompare(String(a.date||'')) || String(a.startTime||'').localeCompare(String(b.startTime||'')) || String(b.examId||'').localeCompare(String(a.examId||'')),
  },
};

const DATE_BEARING = new Set(['attendance', 'assignments', 'exams', 'letters', 'timetable', 'students', 'faculty', 'materials']);

/**
 * Cell escaping + a BOM, so the download is valid for Excel and Google Sheets.
 * Cells that begin with a spreadsheet formula character are neutralised with a
 * leading apostrophe to prevent CSV formula / injection attacks (the exported
 * value is untouched when the file is opened only as text).
 */
const toCsv = (columns, rows) => {
  const escape = (value) => {
    let text = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.join(',')];
  rows.forEach((row) => lines.push(columns.map((column) => escape(row[column])).join(',')));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
};

const IST_ZONE = 'Asia/Kolkata';
const fmtDate = (value) => {
  const s = String(value || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s.slice(0,10))) {
    const [y,m,d] = s.slice(0,10).split('-');
    return `${d}-${m}-${y}`;
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: IST_ZONE, day:'2-digit', month:'2-digit', year:'numeric' }).formatToParts(d);
  const g = (t) => parts.find((p) => p.type===t)?.value || '';
  return `${g('day')}-${g('month')}-${g('year')}`;
};
const fmtTime = (value) => {
  const s = String(value || '').trim();
  if (!s) return '';
  if (/^\d{2}:\d{2}/.test(s) && s.length <= 8) {
    const [hh,mm] = s.split(':'); const h=Number(hh); const ampm=h>=12?'PM':'AM'; const h12=((h+11)%12)+1;
    return `${String(h12).padStart(2,'0')}:${mm} ${ampm}`;
  }
  const d = new Date(s); if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: IST_ZONE, hour:'2-digit', minute:'2-digit', hour12:true }).format(d);
};
const fmtDateTime = (value) => {
  const d = fmtDate(value); const t = fmtTime(value);
  if (d && t) return `${d} ${t}`;
  return d || t || String(value || '');
};
const tsOf = (value) => {
  const s = String(value || '').trim(); if (!s) return 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s.slice(0,10)) && s.length <= 10) return new Date(`${s.slice(0,10)}T00:00:00+05:30`).getTime();
  const d = new Date(s); return Number.isNaN(d.getTime()) ? 0 : d.getTime();
};
const dayName = (dateValue) => {
  const s = String(dateValue || '').slice(0,10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  const d = new Date(`${s}T12:00:00+05:30`); if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: IST_ZONE, weekday: 'long' }).format(d);
};

const dataFor = {
  students: async (req) => {
    const rows = await dataService.students();
    const depts = req.user.role === 'admin' ? await dataService.departments().catch(()=>[]) : [];
    const depMap = new Map(depts.map((d) => [String(d.departmentId), d.departmentName || d.name || d.departmentId]));
    return rows.map((r) => ({
      ...r,
      studentName: r.name || '',
      department: r.departmentName || depMap.get(String(r.departmentId||'')) || r.departmentId || '',
      section: r.section || r.batch || '',
      recordCreationDate: fmtDate(r.createdAt),
      accountStatus: String(r.status || 'active'),
      lastUpdatedAt: fmtDateTime(r.updatedAt || r.createdAt),
      _ts: tsOf(r.updatedAt || r.createdAt),
      _id: String(r.registerNumber || r.studentId || r.userId || ''),
    }));
  },
  faculty: async (req) => {
    const [rows, allocations, subjects, depts] = await Promise.all([
      dataService.faculty(),
      dataService.subjectAllocations().catch(()=>[]),
      dataService.subjects().catch(()=>[]),
      req.user.role === 'admin' ? dataService.departments().catch(()=>[]) : Promise.resolve([]),
    ]);
    const depMap = new Map(depts.map((d) => [String(d.departmentId), d.departmentName || d.name || d.departmentId]));
    const subMap = new Map(subjects.map((s) => [String(s.subjectCode||'').toUpperCase(), s]));
    const byFaculty = new Map();
    allocations.forEach((a) => {
      const fid = String(a.facultyId || ''); if (!fid) return;
      const list = byFaculty.get(fid) || []; list.push(a); byFaculty.set(fid, list);
    });
    return rows.map((r) => {
      const mine = byFaculty.get(String(r.facultyId||'')) || [];
      const assignedSubjects = [...new Set(mine.map((a) => {
        const code = String(a.subjectCode||'').toUpperCase(); const s=subMap.get(code);
        return s ? `${s.subjectName || code} (${code})` : code;
      }).filter(Boolean))].join(', ');
      const assignedSemesterSection = [...new Set(mine.map((a) => {
        const code = String(a.subjectCode||'').toUpperCase(); const s=subMap.get(code); const sem=s?.semester||a.semester||''; const sec=a.section||'';
        return sem ? `Sem ${sem}${sec ? `-${sec}` : ''}` : '';
      }).filter(Boolean))].join(', ');
      return {
        ...r,
        facultyName: r.name || '',
        facultyId: r.employeeId || r.facultyId || '',
        officialEmail: r.email || '',
        department: r.departmentName || depMap.get(String(r.departmentId||'')) || r.departmentId || '',
        assignedSubjects,
        assignedSemesterSection,
        accountStatus: String(r.status || 'active'),
        accountCreationDate: fmtDate(r.createdAt),
        lastUpdatedAt: fmtDateTime(r.updatedAt || r.createdAt),
        _ts: tsOf(r.updatedAt || r.createdAt),
        _id: String(r.employeeId || r.facultyId || ''),
      };
    });
  },
  materials: async () => {
    const rows = await dataService.materials();
    return rows.map((r) => ({
      ...r,
      materialId: r.materialId || '',
      materialTitle: r.title || '',
      uploadedBy: r.facultyName || r.uploadedBy || '',
      uploadedAt: fmtDateTime(r.uploadedDate || r.createdAt),
      lastUpdatedAt: fmtDateTime(r.updatedAt || r.uploadedDate || r.createdAt),
      publicationStatus: String(r.status || 'active'),
      fileName: r.fileName || (String(r.fileUrl||'').split('/').pop() || ''),
      fileType: r.fileType || (String(r.fileName||r.fileUrl||'').split('.').pop() || ''),
      _ts: tsOf(r.updatedAt || r.uploadedDate || r.createdAt),
      _id: String(r.materialId || ''),
    }));
  },
  assignments: async () => {
    const [rows, submissions] = await Promise.all([dataService.assignments(), dataService.assignmentSubmissions().catch(()=>[])]);
    const byAssignment = new Map();
    submissions.forEach((s) => {
      const id = String(s.assignmentId || ''); if (!id) return;
      const list = byAssignment.get(id) || []; list.push(s); byAssignment.set(id, list);
    });
    return rows.map((r) => {
      const subs = byAssignment.get(String(r.assignmentId||'')) || [];
      const submitted = subs.filter((s) => String(s.status||'').toLowerCase() === 'submitted').length;
      const total = subs.length;
      return {
        ...r,
        assignmentId: r.assignmentId || '',
        assignmentTitle: r.title || '',
        createdAt: fmtDateTime(r.createdAt || r.assignedDate),
        submissionDeadline: fmtDateTime(r.dueDate),
        assignmentStatus: String(r.status || 'active'),
        studentSubmissionCount: submitted,
        pendingSubmissionCount: Math.max(0, total - submitted),
        section: r.section || '',
        _ts: tsOf(r.createdAt || r.assignedDate),
        _id: String(r.assignmentId || ''),
      };
    });
  },
  attendance: async () => {
    const rows = await dataService.attendance();
    const grouped = new Map();
    rows.forEach((row) => {
      const key = row.attendanceSessionId || `${row.date}|${row.subjectCode}|${row.semester}|${row.section}|${row.periodNumber}|${row.facultyId}`;
      const g = grouped.get(key) || { ...row, _rows: [] };
      g._rows.push(row); grouped.set(key, g);
    });
    return [...grouped.values()].map((g) => {
      const statuses = g._rows.map((r) => String(r.status || '').toLowerCase());
      const presentCount = statuses.filter((s) => s === 'present').length;
      const absentCount = statuses.filter((s) => s === 'absent').length;
      const odCount = statuses.filter((s) => s === 'od' || s === 'on_duty' || s === 'on-duty').length;
      const date = String(g.date || '').slice(0,10);
      return {
        ...g,
        attendanceRecordId: String(g.attendanceSessionId || g.attendanceId || ''),
        day: dayName(date),
        date: fmtDate(date),
        submissionTime: fmtDateTime(g.markedAt || g.updatedAt || g.createdAt),
        totalStudents: g._rows.length,
        presentCount, absentCount, odCount,
        correctionStatus: g.correctionStatus || g.editStatus || (g.isCorrected ? 'Corrected' : 'Original'),
        startTime: fmtTime(g.startTime || g.scheduledStartTime),
        endTime: fmtTime(g.endTime || g.scheduledEndTime),
        section: g.section || '',
        _ts: tsOf(g.markedAt || g.updatedAt || g.createdAt || g.date),
        _id: String(g.attendanceSessionId || g.attendanceId || ''),
      };
    });
  },
  timetable: async () => {
    const [rows, faculty] = await Promise.all([dataService.timetable(), dataService.faculty().catch(()=>[])]);
    const facMap = new Map();
    faculty.forEach((f) => { facMap.set(String(f.facultyId||''), f); facMap.set(String(f.employeeId||''), f); });
    return rows.map((r) => {
      const fac = facMap.get(String(r.facultyId||'')) || facMap.get(String(r.employeeId||'')) || null;
      return {
        ...r,
        timetableId: r.timetableId || r.allocationId || '',
        facultyName: r.facultyName || fac?.name || '',
        subjectName: r.subjectName || '',
        subjectCode: r.subjectCode || '',
        periodNumber: r.periodNumber || r.period || '',
        startTime: fmtTime(r.startTime),
        endTime: fmtTime(r.endTime),
        classroom: r.classroom || r.room || r.classRoom || '',
        allocationDate: fmtDate(r.createdAt || r.assignedDate),
        lastUpdatedAt: fmtDateTime(r.updatedAt || r.createdAt),
        allocationStatus: String(r.status || 'active'),
        section: r.section || '',
        _ts: tsOf(r.updatedAt || r.createdAt),
        _id: String(r.timetableId || r.allocationId || ''),
      };
    });
  },
  letters: async () => {
    const rows = await dataService.studentLetterRequests().catch(() => []);
    return rows.map((r) => ({
      ...r,
      letterId: r.letterRequestId || r.letterId || '',
      submittedAt: fmtDateTime(r.submittedAt || r.createdAt),
      facultyApprovalStatus: r.facultyDecision || r.facultyApprovalStatus || '',
      facultyApprovalDateTime: fmtDateTime(r.facultyDecisionAt || r.facultyApprovedAt),
      hodFinalApprovalStatus: r.hodDecision || r.hodFinalApprovalStatus || r.requestStatus || '',
      hodDecisionDateTime: fmtDateTime(r.finalDecisionAt || r.hodDecisionAt),
      rejectionReason: r.facultyRemarks || r.hodRemarks || r.rejectionReason || '',
      _ts: tsOf(r.submittedAt || r.createdAt),
      _id: String(r.letterRequestId || r.letterId || ''),
    }));
  },
  exams: async () => {
    const rows = await dataService.exams().catch(() => []);
    return rows.map((r) => ({
      ...r,
      examId: r.examId || '',
      examName: r.examName || [r.examType, r.examNumber].filter(Boolean).join(' '),
      examType: r.examType || '',
      examNumber: r.examNumber || '',
      subjectName: r.subjectName || '',
      subjectCode: r.subjectCode || '',
      semester: r.semester || '',
      date: fmtDate(r.date),
      startTime: fmtTime(r.startTime),
      endTime: fmtTime(r.endTime),
      duration: r.duration || '',
      room: r.room || '',
      publishStatus: String(r.publishStatus || r.status || 'draft'),
      examDetails: r.examDetails || '',
      updatedAt: fmtDateTime(r.updatedAt || r.createdAt),
      _ts: tsOf(r.updatedAt || r.createdAt || r.date),
      _id: String(r.examId || ''),
    }));
  },
};

/** A human-friendly, sortable filename such as `attendance-cse-2026-10-03.csv`. */
const fileNameFor = (report, req, ext = 'csv') => {
  const parts = [report.replace(/_/g, '-')];
  const department = req.user.role === 'admin' ? req.query.departmentId : req.user.departmentId;
  if (department) parts.push(safeFilePart(department));
  if (req.query.semester) parts.push(`sem-${req.query.semester}`);
  if (req.query.subjectCode) parts.push(safeFilePart(req.query.subjectCode));
  if (DATE_BEARING.has(report) && req.query.from) parts.push(`from-${req.query.from}`);
  if (DATE_BEARING.has(report) && req.query.to) parts.push(`to-${req.query.to}`);
  return `${parts.join('-')}.${ext}`;
};

/** Shared server-side scoping + filtering used by both the preview and the download. */
const parseTimeToMinutes = (value) => {
  const s = String(value || '').trim();
  if (!s) return null;
  const m = s.match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (!m) return null;
  let hh = Number(m[1]); const mm = Number(m[2]); const ap = (m[3]||'').toUpperCase();
  if (mm < 0 || mm > 59) return null;
  if (ap) { if (hh < 1 || hh > 12) return null; hh = hh % 12 + (ap === 'PM' ? 12 : 0); }
  if (hh < 0 || hh > 23) return null;
  return hh * 60 + mm;
};
const minutesOfTs = (ts) => {
  if (!ts) return null;
  const d = new Date(ts); if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: IST_ZONE, hour:'2-digit', minute:'2-digit', hour12:false }).formatToParts(d);
  const hh = Number(parts.find((p)=>p.type==='hour')?.value || '0');
  const mm = Number(parts.find((p)=>p.type==='minute')?.value || '0');
  return hh*60+mm;
};

const buildReport = async (report, req) => {
  const config = REPORTS[report];
  if (!config) throw badRequest('Unknown report.', { report: 'Not available' });

  const requested = req.user.role === 'admin' ? String(req.query.departmentId || '') : '';
  if (req.user.role !== 'admin' && req.query.departmentId && String(req.query.departmentId) !== String(req.user.departmentId || '')) {
    throw forbidden('You can only access reports for your own department.');
  }
  const departmentId = req.user.role === 'admin' ? requested : String(req.user.departmentId || '');

  let rows = await dataFor[report](req);

  let allocatedCodes = null;
  let me = null;
  const mineAllocationsMatchStudent = (mine, semester, section) => {
    if (!mine || !mine.length) return false;
    return mine.some((a) => {
      const aSem = a.semester === undefined || a.semester === null || a.semester === '' ? null : Number(a.semester);
      const semOk = aSem === null || semester === null || aSem === semester;
      const sec = String(a.section || '').trim().toLowerCase();
      const secOk = !sec || !String(section||'').trim() || sec === String(section).trim().toLowerCase();
      return semOk && secOk;
    });
  };
  if (req.user.role === 'faculty') {
    me = await resolveFacultyRow(req.user);
    const mine = me ? await allocationsFor(me.facultyId) : [];
    allocatedCodes = new Set(mine.map((a) => String(a.subjectCode || '').toUpperCase()));
    const myName = String(me?.name || req.user.name || '').toLowerCase();
    const myEmail = String(me?.email || req.user.email || '').toLowerCase();
    const myId = String(me?.facultyId || me?.employeeId || '');
    if (req.query.subjectCode && !allocatedCodes.has(String(req.query.subjectCode).toUpperCase())) {
      throw forbidden('You are not allocated to that subject.');
    }
    rows = rows.filter((row) => {
      const code = String(row.subjectCode || '').toUpperCase();
      const ownById = myId && (String(row.facultyId || '') === myId || String(row.employeeId || '') === myId);
      const ownByEmail = myEmail && String(row.email || row.officialEmail || '').toLowerCase() === myEmail;
      const ownByName = myName && String(row.facultyName || row.name || row.uploadedBy || '').toLowerCase() === myName;
      if (report === 'students') {
        if (!allocatedCodes.size) return false;
        const rowSem = row.semester === undefined || row.semester === null || row.semester === '' ? null : Number(row.semester);
        return mineAllocationsMatchStudent(mine, rowSem, String(row.section || row.batch || ''));
      }
      if (report === 'faculty') return ownById || ownByEmail || ownByName;
      return (code && allocatedCodes.has(code)) || ownById || ownByEmail || ownByName;
    });
  }

  if (departmentId) {
    rows = rows.filter((row) => !row.departmentId || String(row.departmentId) === departmentId);
  } else if (req.user.role !== 'admin') {
    throw forbidden('No department is assigned to your account.');
  }

  if (req.query.semester) rows = rows.filter((row) => row.semester === undefined || row.semester === '' || Number(row.semester) === Number(req.query.semester));
  if (req.query.section) rows = rows.filter((row) => !row.section || String(row.section).toLowerCase() === String(req.query.section).toLowerCase());
  if (req.query.subjectCode) rows = rows.filter((row) => String(row.subjectCode || '').toUpperCase() === String(req.query.subjectCode).toUpperCase());
  if (req.query.status) rows = rows.filter((row) => String(row.accountStatus || row.allocationStatus || row.assignmentStatus || row.publicationStatus || row.status || 'active').toLowerCase() === String(req.query.status).toLowerCase());
  if (req.query.department && req.user.role === 'admin') rows = rows.filter((row) => String(row.department || row.departmentName || row.departmentId || '').toLowerCase().includes(String(req.query.department).toLowerCase()));

  const from = String(req.query.from || req.query.startDate || '').slice(0,10);
  const to = String(req.query.to || req.query.endDate || '').slice(0,10);
  const startMin = parseTimeToMinutes(req.query.startTime);
  const endMin = parseTimeToMinutes(req.query.endTime);
  rows = rows.filter((row) => {
    const ts = row._ts || tsOf(row[config.timestampField] || row.updatedAt || row.createdAt || row.submittedAt || row.date);
    if (from) { const fromTs = new Date(`${from}T00:00:00+05:30`).getTime(); if (ts < fromTs) return false; }
    if (to) { const toTs = new Date(`${to}T23:59:59+05:30`).getTime(); if (ts > toTs) return false; }
    if (startMin !== null || endMin !== null) {
      const mins = minutesOfTs(ts);
      if (mins === null) return false;
      if (startMin !== null && mins < startMin) return false;
      if (endMin !== null && mins > endMin) return false;
    }
    return true;
  });

  const q = String(req.query.search || req.query.q || '').trim().toLowerCase();
  if (q) rows = rows.filter((row) => {
    const hay = [row._id, row.attendanceRecordId, row.letterId, row.timetableId, row.assignmentId, row.materialId, row.studentName, row.name, row.registerNumber, row.facultyName, row.employeeId, row.facultyId, row.subjectName, row.subjectCode, row.status, row.accountStatus, row.requestStatus, row.allocationStatus, row.assignmentStatus, row.publicationStatus, row.department]
      .map((v) => String(v || '').toLowerCase()).join(' | ');
    return hay.includes(q);
  });
  if (req.query.recordId) rows = rows.filter((row) => String(row._id || row[config.idField] || '').toLowerCase() === String(req.query.recordId).toLowerCase());
  if (req.query.registerNumber) rows = rows.filter((row) => String(row.registerNumber || '').toLowerCase().includes(String(req.query.registerNumber).toLowerCase()));
  if (req.query.studentName) rows = rows.filter((row) => String(row.studentName || row.name || '').toLowerCase().includes(String(req.query.studentName).toLowerCase()));
  if (req.query.facultyName) rows = rows.filter((row) => String(row.facultyName || row.name || '').toLowerCase().includes(String(req.query.facultyName).toLowerCase()));
  if (req.query.subjectName) rows = rows.filter((row) => String(row.subjectName || row.title || row.materialTitle || row.assignmentTitle || '').toLowerCase().includes(String(req.query.subjectName).toLowerCase()));

  const sorted = [...rows].sort(config.sort);
  if (String(req.query.sort || 'desc').toLowerCase() === 'asc') sorted.reverse();
  return { config, departmentId, rows: sorted };
};

/** GET /api/reports — the report catalogue the HOD screen renders. */
router.get(
  '/',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const available = Object.entries(REPORTS)
      .filter(([, config]) => config.columns.length > 0)
      .map(([key, config]) => ({ key, label: config.label, columns: config.columns, dateRange: DATE_BEARING.has(key) }));
    return res.json({ success: true, message: 'Operation successful', data: available });
  })
);

/** GET /api/reports/:report — preview (already department scoped and filtered). */
router.get(
  '/:report',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const { config, rows } = await buildReport(String(req.params.report).toLowerCase(), req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Math.max(1, Number(req.query.limit) || 25), 200);
    const start = (page - 1) * limit;
    const paged = rows.slice(start, start + limit);
    return res.json({
      success: true,
      message: 'Operation successful',
      data: paged,
      total: rows.length,
      page,
      limit,
      pages: Math.max(1, Math.ceil(rows.length / limit)),
      columns: config.columns,
      timestampField: config.timestampField,
      idField: config.idField,
    });
  })
);

const FORMAT_META = {
  csv: { ext: 'csv', contentType: 'text/csv; charset=utf-8' },
  pdf: { ext: 'pdf', contentType: 'application/pdf' },
  docx: { ext: 'docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xlsx: { ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
};

const renderReport = (format, { report, config, rows, filters }) => {
  const title = `${config.label} Report`;
  if (format === 'pdf') return reportPdf({ title, columns: config.columns, rows, filters });
  if (format === 'docx') return reportDocx({ title, columns: config.columns, rows, filters });
  if (format === 'xlsx') return reportXlsx({ title, columns: config.columns, rows, filters });
  return Buffer.from(toCsv(config.columns, rows), 'utf8');
};

/** GET /api/reports/:report/download?format=pdf|xlsx|csv */
router.get(
  '/:report/download',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const report = String(req.params.report).toLowerCase();
    const format = String(req.query.format || 'csv').toLowerCase();
    if (!FORMAT_META[format]) throw badRequest('Unsupported format. Use pdf, xlsx, or csv.', { format: 'Invalid format' });
    const { config, rows } = await buildReport(report, req);
    const filters = {
      departmentId: req.user.role === 'admin' ? (req.query.departmentId || 'All') : (req.user.departmentId || ''),
      semester: req.query.semester || '',
      section: req.query.section || '',
      subjectCode: req.query.subjectCode || '',
      status: req.query.status || '',
      from: req.query.from || req.query.startDate || '',
      to: req.query.to || req.query.endDate || '',
      startTime: req.query.startTime || '',
      endTime: req.query.endTime || '',
      search: req.query.search || '',
      recordId: req.query.recordId || '',
    };
    const body = renderReport(format, { report, config, rows, filters });
    const name = fileNameFor(report, req, FORMAT_META[format].ext);
    res.setHeader('Content-Type', FORMAT_META[format].contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    try {
      await appsScript.post('audit_log', {
        record: {
          action: 'download',
          resource: `Report:${report}`,
          recordId: name,
          performedBy: req.user.userId,
          performedByName: req.user.name,
          performedByRole: req.user.role,
          departmentId: req.user.departmentId || req.query.departmentId || '',
          detail: `${rows.length} row(s), format=${format}, columns: ${config.columns.join(', ')}`,
        },
      }, actorOf(req));
    } catch (error) {
      console.error('[audit] failed to record report download', error.message);
    }
    return res.send(body);
  })
);

module.exports = router;
module.exports.REPORTS = REPORTS;
module.exports.toCsv = toCsv;