const fs = require('fs');
const path = require('path');
const { decodeUpload, runOcr, cleanup } = require('./ocr');
const { parseTimetableText } = require('./parser');

const normalizeRows = (rows = [], defaults = {}) => rows.map((r, index) => ({
  rowNumber: index + 1,
  day: String(r.day || defaults.day || '').trim(),
  periodNumber: r.periodNumber === '' || r.periodNumber === null || r.periodNumber === undefined ? '' : Number(r.periodNumber),
  startTime: String(r.startTime || '').trim(),
  endTime: String(r.endTime || '').trim(),
  subjectName: String(r.subjectName || '').trim(),
  subjectCode: String(r.subjectCode || '').trim().toUpperCase(),
  facultyName: String(r.facultyName || '').trim(),
  facultyId: String(r.facultyId || '').trim(),
  section: String(r.section || defaults.section || '').trim().toUpperCase(),
  semester: r.semester === '' || r.semester === null || r.semester === undefined ? (defaults.semester || '') : Number(r.semester),
  sourceLine: String(r.sourceLine || '').trim(),
}));

const parseTimetableUpload = async ({ fileName, mimeType, dataBase64, defaults = {} }) => {
  const upload = decodeUpload({ fileName, mimeType, dataBase64 });
  try {
    const rawText = runOcr(upload.filePath);
    const parsed = parseTimetableText(rawText, defaults);
    return {
      file: { fileName: upload.fileName, mimeType: upload.mimeType, size: upload.size },
      rawText: parsed.rawText,
      rows: normalizeRows(parsed.rows, defaults),
      warnings: parsed.warnings || [],
    };
  } finally {
    cleanup(upload.dir);
  }
};

module.exports = { parseTimetableUpload, normalizeRows };
