const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'application/pdf': '.pdf',
};

const decodeUpload = ({ fileName, mimeType, dataBase64 }) => {
  const name = String(fileName || 'upload').trim();
  const mime = String(mimeType || '').trim().toLowerCase();
  const ext = ALLOWED[mime] || path.extname(name).toLowerCase();
  const allowedExt = ['.jpg', '.jpeg', '.png', '.pdf'];
  if (!allowedExt.includes(ext)) {
    const err = new Error('Only JPG, JPEG, PNG, and PDF files are allowed.');
    err.status = 400;
    throw err;
  }
  const raw = String(dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(raw, 'base64');
  if (!buffer.length) {
    const err = new Error('The uploaded file is empty or unreadable.');
    err.status = 400;
    throw err;
  }
  if (buffer.length > MAX_BYTES) {
    const err = new Error('File exceeds the 10 MB limit.');
    err.status = 400;
    throw err;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-import-'));
  const filePath = path.join(dir, `timetable${ext === '.jpeg' ? '.jpg' : ext}`);
  fs.writeFileSync(filePath, buffer);
  return { filePath, dir, fileName: name, mimeType: mime || (ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : 'image/jpeg'), size: buffer.length };
};

const runOcr = (filePath) => {
  const ext = path.extname(filePath).toLowerCase();
  const script = path.join(__dirname, ext === '.pdf' ? 'ocr_pdf.ps1' : 'ocr_image.ps1');
  const res = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', filePath], {
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const msg = String(res.stderr || res.stdout || '').trim() || 'OCR failed.';
    const err = new Error(msg);
    err.status = 422;
    throw err;
  }
  return String(res.stdout || '').replace(/\r/g, '');
};

const cleanup = (dir) => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
};

module.exports = { MAX_BYTES, decodeUpload, runOcr, cleanup };
