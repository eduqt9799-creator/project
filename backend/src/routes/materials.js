const router = require('express').Router();
const appsScript = require('../services/appsScriptClient');
const dataService = require('../services/dataService');
const { crudFactory } = require('../services/crudFactory');
const { asyncHandler, badRequest, forbidden, notFound } = require('../middleware/error');
const { SPECS } = require('../utils/validate');
const { bySemesterThenCode } = require('../utils/subjectOrder');
const {
  assertCanWriteForSubject,
  resolveFacultyRow,
  allocationsFor,
  teachableSubjects,
} = require('../utils/facultyScope');
const { loadStudentProfile } = require('../utils/studentScope');
const { actorOf } = require('../middleware/auth');

/**
 * Study materials.
 *
 * A faculty member can publish material only for a subject currently allocated to
 * them (`assertCanWriteForSubject`), and the uploader is stamped from the
 * authenticated account rather than the submitted form, so ownership cannot be
 * forged by editing the request body.
 */

const code = (value) => String(value || '').trim().toUpperCase();

/**
 * Who may see a given material row.
 *
 * admin / hod -> everything inside their department scope (handled by the factory)
 * faculty     -> own uploads, plus anything for a subject allocated to them.
 *                `visibility: hod` means staff-only, so other faculty see it too.
 * student     -> same semester only, and never staff-only visibility.
 */
const visibleTo = (row, user, context = {}) => {
  if (user.role === 'admin' || user.role === 'hod') return true;

  if (user.role === 'faculty') {
    if (String(row.visibility || 'all').toLowerCase() === 'hod') return true;
    if (context.facultyId && String(row.facultyId || '') === String(context.facultyId)) return true;
    return Boolean(context.allocatedCodes && context.allocatedCodes.has(code(row.subjectCode)));
  }

  // student
  const visibility = String(row.visibility || 'all').toLowerCase();
  if (visibility === 'faculty' || visibility === 'hod') return false;
  if (row.semester === undefined || row.semester === '' || !context.semester) return true;
  return Number(row.semester) === Number(context.semester);
};

/**
 * GET /api/materials/mine
 * Faculty: only material the caller uploaded — never the whole department.
 */
router.get(
  '/mine',
  asyncHandler(async (req, res) => {
    const me = await resolveFacultyRow(req.user);
    if (!me) {
      return res.json({ success: true, message: 'Operation successful', data: [], pagination: { total: 0 } });
    }
    const rows = (await dataService.materials()).filter(
      (m) => String(m.facultyId || '') === String(me.facultyId || '')
    );
    return res.json({
      success: true,
      message: 'Operation successful',
      data: rows.sort(bySemesterThenCode),
      pagination: { total: rows.length },
    });
  })
);

/**
 * GET /api/materials/teachable
 * The subject dropdown a faculty member may publish against: allocated subjects only.
 */
router.get(
  '/teachable',
  asyncHandler(async (req, res) => {
    const subjects = await teachableSubjects(req.user);
    return res.json({ success: true, message: 'Operation successful', data: subjects });
  })
);

const ALLOWED_EXT = new Set(['pdf','doc','docx','ppt','pptx','jpg','jpeg','png','gif','webp']);
const extOf = (name) => { const m = String(name||'').trim().toLowerCase().match(/\.([a-z0-9]+)$/); return m?m[1]:''; };

router.post(
  '/upload',
  asyncHandler(async (req, res) => {
    if (!['admin', 'hod', 'faculty'].includes(req.user.role)) throw forbidden('You do not have permission to upload materials.');
    const { fileName, mimeType, dataBase64 } = req.body || {};
    const safeName = String(fileName || '').trim();
    if (!safeName) throw badRequest('Choose a file to upload.', { file: 'Choose a file to upload.' });
    const ext = extOf(safeName);
    if (!ALLOWED_EXT.has(ext)) throw badRequest('Only PDF, DOC, DOCX, PPT, PPTX, and image files are allowed.', { file: 'Only PDF, DOC, DOCX, PPT, PPTX, and image files are allowed.' });
    if (!dataBase64 || typeof dataBase64 !== 'string') throw badRequest('Choose a file to upload.', { file: 'Choose a file to upload.' });
    // Rough size guard (base64 expands ~33%).
    const approxBytes = Math.floor((dataBase64.length * 3) / 4);
    if (approxBytes > 15 * 1024 * 1024) throw badRequest('File exceeds the 15 MB limit.', { file: 'File exceeds the 15 MB limit.' });

    const result = await appsScript.post('upload_material_file', { fileName: safeName, mimeType: mimeType || '', dataBase64 }, actorOf(req.user));
    const data = result?.data || result || {};
    return res.status(201).json({ success: true, message: 'File uploaded.', data: {
      fileId: data.fileId || '',
      fileName: data.fileName || safeName,
      mimeType: data.mimeType || mimeType || '',
      fileSize: data.size || approxBytes,
      storedName: data.storedName || '',
    }});
  })
);

router.get(
  '/:id/download',
  asyncHandler(async (req, res) => {
    const materialId = String(req.params.id || '').trim();
    if (!materialId) throw badRequest('Material id is required.');
    // Load material and enforce the same visibility/scope rules as list.
    const rows = await dataService.materials();
    const row = rows.find((m) => String(m.materialId || '') === materialId);
    if (!row) throw notFound('Study material not found.');
    // Department/scope check
    if (req.user.role !== 'admin') {
      const rowDept = String(row.departmentId || '');
      const userDept = String(req.user.departmentId || '');
      if (rowDept && userDept && rowDept !== userDept) throw forbidden('You do not have access to this material.');
    }
    // Visibility/semester checks
    if (req.user.role === 'student') {
      const profile = (await loadStudentProfile(req, dataService)) || {};
      const context = { semester: Number(profile.semester) || 0, departmentId: String(profile.departmentId || req.user.departmentId || '') };
      const subjects = await dataService.subjects();
      const dept = context.departmentId; const sem = context.semester;
      const subjectCodes = new Set(subjects.filter(s => (!dept || String(s.departmentId||'')===dept) && Number(s.semester)===sem).map(s => String(s.subjectCode||'').trim().toUpperCase()));
      const rowCode = String(row.subjectCode||'').trim().toUpperCase();
      const rowSem = Number(row.semester);
      if (context.departmentId && rowDept && String(rowDept) !== context.departmentId) throw forbidden('You do not have access to this material.');
      if (!isNaN(rowSem) && rowSem !== context.semester) throw forbidden('You do not have access to this material.');
      if (subjectCodes.size > 0 && !subjectCodes.has(rowCode)) throw forbidden('You do not have access to this material.');
      if (!visibleTo(row, req.user, context)) throw forbidden('You do not have access to this material.');
    } else if (req.user.role === 'faculty') {
      const me = await resolveFacultyRow(req.user);
      if (!me) throw forbidden('You do not have access to this material.');
      const allocated = await allocationsFor(me.facultyId);
      const context = { facultyId: me.facultyId, allocatedCodes: new Set(allocated.map((a) => code(a.subjectCode))) };
      if (!visibleTo(row, req.user, context)) throw forbidden('You do not have access to this material.');
    } // hod/admin in-scope already ok

    const result = await appsScript.post('download_material_file', { materialId }, actorOf(req.user));
    const data = result?.data || {};
    if (!data.base64) throw notFound('No uploaded file is attached to this material.');
    const buf = Buffer.from(String(data.base64), 'base64');
    const fileName = String(data.fileName || row.fileName || 'material').replace(/[^a-zA-Z0-9._-]+/g, '_');
    res.setHeader('Content-Type', data.mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.send(buf);
  })
);

const isOwnUpload = async (row, req) => {
  const me = await resolveFacultyRow(req.user);
  return Boolean(me) && String(row.facultyId || '') === String(me.facultyId || '');
};

router.use(
  crudFactory({
    resource: 'Material',
    table: 'materials',
    idField: 'materialId',
    createAction: 'create_material',
    updateAction: 'update_material',
    deleteAction: 'delete_material',
    createSpec: { ...SPECS.material },
    updateSpec: { ...SPECS.material },
    listSpec: { semester: {}, subjectCode: {}, departmentId: {}, visibility: {} },
    searchFields: ['title', 'description', 'subjectCode', 'subjectName', 'uploadedBy', 'facultyName', 'fileName'],
    uniqueKeys: [],
    roles: {
      read: ['admin', 'hod', 'faculty', 'student'],
      create: ['admin', 'hod', 'faculty'],
      update: ['admin', 'hod', 'faculty'],
      delete: ['admin', 'hod', 'faculty'],
    },
    /** Resolves the caller's faculty id / allocated subjects once per read. */
    extraFilter: async (row, req) => {
      if (req.user.role === 'admin' || req.user.role === 'hod') return true;
      const context = {};
      if (req.user.role === 'student') {
        const profile = (await loadStudentProfile(req, dataService)) || {};
        context.semester = Number(profile.semester) || 0;
        context.departmentId = String(profile.departmentId || req.user.departmentId || '');
        if (!req._studentSubjectCodes) {
          const subjects = await dataService.subjects();
          const dept = context.departmentId;
          const sem = context.semester;
          req._studentSubjectCodes = new Set(
            subjects
              .filter(s => (!dept || String(s.departmentId || '') === dept) && Number(s.semester) === sem)
              .map(s => String(s.subjectCode || '').trim().toUpperCase())
          );
        }
        const rowCode = String(row.subjectCode || '').trim().toUpperCase();
        const rowDept = String(row.departmentId || '');
        const rowSem = Number(row.semester);
        if (context.departmentId && rowDept && rowDept !== context.departmentId) return false;
        if (!isNaN(rowSem) && rowSem !== context.semester) return false;
        if (req._studentSubjectCodes.size > 0 && !req._studentSubjectCodes.has(rowCode)) return false;
        return visibleTo(row, req.user, context);
      }
      const me = await resolveFacultyRow(req.user);
      if (!me) return false;
      context.facultyId = me.facultyId;
      const allocated = await allocationsFor(me.facultyId);
      context.allocatedCodes = new Set(allocated.map((a) => code(a.subjectCode)));
      return visibleTo(row, req.user, context);
    },
    beforeCreate: async (data, req) => {
      const scoped = await assertCanWriteForSubject(req.user, data.subjectCode, data.semester, data.departmentId);
      data.departmentId = scoped.departmentId;
      if (!String(data.fileId || '').trim() || !String(data.fileName || '').trim()) {
        throw badRequest('Upload a study material file before saving.', { file: 'Upload a study material file before saving.' });
      }
      // Never accept external URLs as the storage reference.
      data.fileUrl = '';
      if (scoped.faculty) {
        // Faculty upload: ownership comes from the authenticated account.
        data.facultyId = scoped.faculty.facultyId;
        data.facultyName = scoped.faculty.name;
        data.uploadedBy = scoped.faculty.name;
        data.uploadedById = scoped.faculty.facultyId;
      } else {
        // HOD / admin upload on behalf of the department.
        data.facultyId = '';
        data.facultyName = '';
        data.uploadedBy = req.user.name;
        data.uploadedById = req.user.userId;
      }
      data.visibility = data.visibility || 'all';
      data.uploadedDate = data.uploadedDate || new Date().toISOString().slice(0, 10);
      data.uploadDate = data.uploadDate || data.uploadedDate;
      data.status = data.status || 'active';
    },
    beforeUpdate: async (data, req, existing) => {
      if (req.user.role === 'faculty' && !(await isOwnUpload(existing, req))) {
        throw forbidden('You can only edit material that you uploaded.');
      }
      // Re-check allocation when the upload is moved to a different subject.
      if (data.subjectCode !== undefined && code(data.subjectCode) !== code(existing.subjectCode)) {
        await assertCanWriteForSubject(
          req.user,
          data.subjectCode,
          data.semester !== undefined ? data.semester : existing.semester,
          data.departmentId !== undefined ? data.departmentId : existing.departmentId
        );
      }
      // Never let the client rewrite who uploaded the material.
      delete data.facultyId;
      delete data.facultyName;
      delete data.uploadedBy;
      delete data.uploadedById;
      // File is replaced only via upload endpoint; block external URLs.
      if (data.fileUrl !== undefined) data.fileUrl = '';
      if (data.fileId !== undefined && !String(data.fileId).trim()) delete data.fileId;
      if (data.fileName !== undefined && !String(data.fileName).trim()) delete data.fileName;
    },
    beforeDelete: async (row, req) => {
      if (req.user.role === 'faculty' && !(await isOwnUpload(row, req))) {
        throw forbidden('You can only remove material that you uploaded.');
      }
    },
    sort: (a, b) =>
      bySemesterThenCode(a, b) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  })
);

module.exports = router;
module.exports.visibleTo = visibleTo;