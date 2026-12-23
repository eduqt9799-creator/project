const router = require('express').Router();
const { crudFactory } = require('../services/crudFactory');
const { SPECS } = require('../utils/validate');
const { badRequest } = require('../middleware/error');
const { timeToMinutes } = require('./timetableInternal');

const EXAM_TYPES = ['internal', 'internal_examination', 'model', 'model_examination', 'class_test'];

router.use(
  crudFactory({
    resource: 'Exam',
    table: 'exams',
    idField: 'examId',
    createSpec: { ...SPECS.exam },
    updateSpec: { ...SPECS.exam },
    listSpec: {
      examType: {},
      examNumber: {},
      publishStatus: {},
      semester: {},
      subjectCode: {},
      departmentId: {},
      date: {},
    },
    searchFields: ['examName', 'examType', 'examNumber', 'subjectCode', 'subjectName', 'examDetails', 'room'],
    extraFilter: (row, req) => ['student', 'faculty'].includes(req.user.role)
      ? String(row.publishStatus || 'draft').toLowerCase() === 'published'
      : true,
    uniqueKeys: [['examType', 'examNumber', 'semester', 'subjectCode', 'date', 'departmentId']],
    roles: {
      read: ['admin', 'hod', 'faculty', 'student'],
      create: ['admin', 'hod'],
      update: ['admin', 'hod'],
      delete: ['admin', 'hod'],
    },
    sort: (a, b) => String(a.date || '').localeCompare(String(b.date || '')) || timeToMinutes(a.startTime) - timeToMinutes(b.startTime),
    beforeCreate: (data) => {
      if (!EXAM_TYPES.includes(String(data.examType || '').toLowerCase().trim().replace(/[\s-]+/g, '_'))) {
        throw badRequest('Choose Internal, Model or Class Test.', { examType: 'Invalid exam type' });
      }
      if (timeToMinutes(data.endTime) <= timeToMinutes(data.startTime)) {
        throw badRequest('End time must be later than start time.', { endTime: 'Invalid time range' });
      }
    },
    beforeUpdate: (data) => {
      if (data.examType && !EXAM_TYPES.includes(String(data.examType).toLowerCase().trim().replace(/[\s-]+/g, '_'))) {
        throw badRequest('Choose Internal, Model or Class Test.', { examType: 'Invalid exam type' });
      }
      if (data.startTime && data.endTime && timeToMinutes(data.endTime) <= timeToMinutes(data.startTime)) {
        throw badRequest('End time must be later than start time.', { endTime: 'Invalid time range' });
      }
    },
  })
);

router.use(
  '/number-options',
  crudFactory({
    resource: 'ExamNumberOption',
    table: 'exam_number_options',
    idField: 'optionId',
    createSpec: { ...SPECS.examNumberOption },
    updateSpec: { ...SPECS.examNumberOption },
    listSpec: { examType: {}, status: {}, departmentId: {} },
    searchFields: ['examType', 'examNumber'],
    uniqueKeys: [['examType', 'examNumber', 'departmentId']],
    transformCreate: (data) => ({ ...data, examType: 'class_test', status: data.status || 'active' }),
    transformUpdate: (data) => ({ ...data, examType: 'class_test' }),
    roles: {
      read: ['admin', 'hod', 'faculty', 'student'],
      create: ['admin', 'hod'],
      update: ['admin', 'hod'],
      delete: ['admin', 'hod'],
    },
    sort: (a, b) => String(a.examNumber || '').localeCompare(String(b.examNumber || ''), undefined, { numeric: true }),
  })
);

module.exports = router;
