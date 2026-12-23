/**
 * Centralised API service.
 * Every component talks to the backend through this module — no raw fetch elsewhere.
 */
import axios from 'axios';

const TOKEN_KEY = 'hde.token';

export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (token) => localStorage.setItem(TOKEN_KEY, token),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || 'https://erp-backend-7guo.onrender.com/api',
  headers: { 'Content-Type': 'application/json' },
  // Must exceed the backend's APPS_SCRIPT_TIMEOUT_MS, otherwise the browser
  // aborts first and reports a generic network error instead of the real cause.
  timeout: 70000,
});

api.interceptors.request.use((config) => {
  const token = tokenStore.get();
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

let onUnauthorized = null;
export const setUnauthorizedHandler = (handler) => {
  onUnauthorized = handler;
};

export class ApiError extends Error {
  constructor(message, status, fieldErrors) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.fieldErrors = fieldErrors || null;
  }
}

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;
    const body = error.response?.data;
    const message =
      body?.message ||
      (error.code === 'ECONNABORTED'
        ? 'The request timed out. Please try again.'
        : error.response
          ? 'The request could not be completed.'
          : 'Unable to reach the server. Check that the API is running and try again.');

    if (status === 401 && onUnauthorized) onUnauthorized();
    return Promise.reject(new ApiError(message, status || 0, body?.errors || null));
  }
);

const unwrap = (response) => ({
  data: response.data?.data ?? response.data?.rows ?? [],
  pagination: response.data?.pagination || null,
  unreadCount: response.data?.unreadCount,
  message: response.data?.message || '',
  raw: response.data,
});

/**
 * Streams any authenticated GET endpoint straight to a browser download.
 *
 * Uses fetch + a Blob instead of axios so the browser's own download UI is used.
 * A blob is also required because the response carries a Content-Disposition
 * header (CSV reports also add a UTF-8 BOM for Excel), which axios would treat
 * as a normal payload.
 */
const saveBlobResponse = async (response, fallbackFileName) => {
  if (!response.ok) {
    let message = 'The file could not be downloaded.';
    try {
      const body = await response.json();
      message = body.message || message;
    } catch {
      // Non-JSON error body (e.g. a gateway page); keep the default message.
    }
    throw new ApiError(message, response.status, null);
  }

  const blob = await response.blob();
  const disposition = response.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const fileName = match ? match[1] : fallbackFileName;
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
  return { fileName };
};

const downloadFromUrl = async (endpoint, fallbackFileName) => {
  const token = tokenStore.get();
  const response = await fetch(endpoint, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return saveBlobResponse(response, fallbackFileName);
};

/** POST a JSON body (letter content, filters) and download the returned file. */
const downloadFromPost = async (endpoint, body, fallbackFileName) => {
  const token = tokenStore.get();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body || {}),
  });
  return saveBlobResponse(response, fallbackFileName);
};

export const http = {
  get: (url, params) => api.get(url, { params }).then(unwrap),
  post: (url, body) => api.post(url, body).then(unwrap),
  put: (url, body) => api.put(url, body).then(unwrap),
  del: (url, body) => api.delete(url, { data: body }).then(unwrap),
};



/* ----------------------------------------------------------------- modules */

export const authApi = {
  login: (email, password) => api.post('/auth/login', { email, password }).then((r) => r.data),
  logout: () => api.post('/auth/logout').then((r) => r.data),
  heartbeat: () => api.post('/auth/heartbeat').then((r) => r.data),
  me: () => api.get('/auth/me').then((r) => r.data),
  updateProfile: (body) => api.put('/auth/me', body).then((r) => r.data),
  changePassword: (currentPassword, newPassword) => api.put('/auth/password', { currentPassword, newPassword }).then((r) => r.data),
};

export const dashboardApi = {
  get: () => http.get('/dashboard'),
  /** HOD Department Control Center: allocation coverage, workload, at-risk students. */
  controlCenter: (params) => http.get('/dashboard/control-center', params),
};

export const presenceApi = {
  list: (params) => http.get('/presence', params),
};

const resource = (path) => ({
  list: (params) => http.get(path, params),
  lookup: (params) => http.get(`${path}/lookup`, params),
  get: (id) => http.get(`${path}/${id}`),
  create: (body) => http.post(path, body),
  update: (id, body) => http.put(`${path}/${id}`, body),
  remove: (id, body) => http.del(`${path}/${id}`, body),
});

/** Faculty: only the subjects allocated to them. */
export const studentsApi = {
  ...resource('/students'),
  lookup: (params) => http.get('/students/lookup', params),
  mine: (params) => http.get('/students/mine', params),
};

/**
 * Subject allocation. `mine` is the faculty dashboard's own subjects and
 * `teachers` is the student's resolved HOD + subject teachers.
 */
export const subjectAllocationsApi = {
  ...resource('/subject-allocations'),
  mine: (params) => http.get('/subject-allocations/mine', params),
  teachers: () => http.get('/subject-allocations/teachers'),
};

export const facultyApi = resource('/faculty');
export const hodsApi = resource('/hods');
export const subjectsApi = { ...resource('/subjects'), lookup: (params) => http.get('/subjects/lookup', params) };

/** Faculty: `mine` (own uploads) and `teachable` (allocated subject dropdown). */
export const materialsApi = {
  ...resource('/materials'),
  mine: (params) => http.get('/materials/mine', params),
  teachable: () => http.get('/materials/teachable'),
  upload: (file, onProgress) => {
    const readAsBase64 = (f) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        resolve(result.includes(',') ? result.split(',').pop() : result);
      };
      reader.onerror = () => reject(new Error('Could not read the selected file.'));
      reader.readAsDataURL(f);
    });
    return readAsBase64(file).then((dataBase64) => api.post('/materials/upload', {
      fileName: file.name,
      mimeType: file.type || '',
      dataBase64,
    }, {
      onUploadProgress: (evt) => {
        if (!onProgress) return;
        const total = evt.total || file.size || 0;
        const loaded = evt.loaded || 0;
        onProgress(total ? Math.min(100, Math.round((loaded / total) * 100)) : 0);
      },
      timeout: 120000,
    }).then((r) => r.data));
  },
  download: (id, fallbackName = 'material') => downloadFromUrl(`${api.defaults.baseURL}/materials/${id}/download`, fallbackName),
};
export const timetableApi = {
  ...resource('/timetable'),
  /** Sheet-shaped week: `{ rows, periods, days }` (unpaged; scoped server-side). */
  grid: (params) => http.get('/timetable/grid', params),
  /** Conflict dry run; returns `{ valid, conflicts }`. */
  validate: (body) => http.post('/timetable/validate', body),
  createEntry: (body) => http.post('/timetable/entry', body),
  updateEntry: (id, body) => http.put(`/timetable/entry/${id}`, body),
  removeEntry: (id) => http.del(`/timetable/entry/${id}`),
  /** Active subject allocations for the grid's subject/faculty pickers. */
  allocations: (params) => http.get('/timetable/allocations', params),
  importParse: (body) => http.post('/timetable/import/parse', body),
  importPublish: (body) => http.post('/timetable/import/publish', body),
  importHistory: (params) => http.get('/timetable/import/history', params),
};
export const staffPeriodAlterationsApi = {
  list: (params) => http.get('/staff-period-alterations', params),
  options: (params) => http.get('/staff-period-alterations/options', params),
  create: (body) => http.post('/staff-period-alterations', body),
};
export const examsApi = {
  ...resource('/exams'),
  numberOptions: resource('/exams/number-options'),
};
export const departmentsApi = resource('/departments');

export const assignmentsApi = {
  ...resource('/assignments'),
  mine: (params) => http.get('/assignments/mine', params),
  submit: (id, body) => http.post(`/assignments/${id}/submit`, body),
  withdraw: (id) => http.del(`/assignments/${id}/submit`),
  submissions: (id) => http.get(`/assignments/${id}/submissions`),
};

export const marksApi = { ...resource('/marks'), mine: (params) => http.get('/marks/mine', params) };

export const attendanceApi = {
  history: (params) => http.get('/attendance', params),
  summary: () => http.get('/attendance/summary'),
  myAttendance: (params) => http.get('/attendance/me', params),
  roster: (params) => http.get('/attendance/roster', params),
  submit: (body) => http.post('/attendance', body),
  update: (id, body) => http.put(`/attendance/${id}`, body),
  remove: (id, body) => http.del(`/attendance/${id}`, body),
  /* Period sessions: register + class time + auto-generated Drive PDF. */
  sessions: (params) => http.get('/attendance/sessions', params),
  session: (id) => http.get(`/attendance/sessions/${id}`),
  createSession: (body) => http.post('/attendance/sessions', body),
  generatePdf: (id) => http.post(`/attendance/sessions/${id}/pdf`),
  verifySession: (id) => http.post(`/attendance/sessions/${id}/verify`),
  pdfs: (params) => http.get('/attendance/pdfs', params),
  downloadPdf: (id) => downloadFromUrl(`${api.defaults.baseURL}/attendance/sessions/${id}/pdf`, 'attendance-register.pdf'),
};

export const announcementsApi = resource('/announcements');

export const periodAttendanceApi = {
  today: () => http.get('/faculty-period-attendance/today'),
  list: (params) => http.get('/faculty-period-attendance', params),
  missed: (params) => http.get('/faculty-period-attendance/missed', params),
  notifications: (params) => http.get('/faculty-period-attendance/notification-monitoring', params),
  get: (id) => http.get(`/faculty-period-attendance/${id}`),
  detail: (id) => http.get(`/faculty-period-attendance/${id}`),
  generatePdf: (id) => http.post(`/faculty-period-attendance/${id}/pdf`),
  downloadPdf: (id) => downloadFromUrl(`${api.defaults.baseURL}/faculty-period-attendance/${id}/pdf`, 'period-attendance.pdf'),
  submit: (body) => http.post('/faculty-period-attendance/submit', body),
  requestCorrection: (id, body) => http.post(`/faculty-period-attendance/${id}/correction-request`, body),
  decideCorrection: (id, body) => http.post(`/faculty-period-attendance/${id}/correction-decision`, body),
  applyCorrection: (id, body) => http.post(`/faculty-period-attendance/${id}/apply-correction`, body),
  settings: (params) => http.get('/faculty-period-attendance/settings', params),
  saveSettings: (body) => http.put('/faculty-period-attendance/settings', body),
  reconcile: (body) => http.post('/faculty-period-attendance/reconcile', body || {}),
  exportCsv: (params, format = 'csv') => {
    const ext = ['pdf','docx','csv'].includes(format) ? format : 'csv';
    const query = new URLSearchParams({
      ...Object.fromEntries(Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'all')),
      format: ext,
    }).toString();
    return downloadFromUrl(
      `${api.defaults.baseURL}/faculty-period-attendance/export${query ? `?${query}` : ''}`,
      `faculty-period-attendance.${ext}`
    );
  },
};

/* Google Sheets has no boolean type: booleans arrive as "TRUE"/"FALSE" strings. */
const toBool = (value) => {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return false;
  const text = String(value).trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === 'y';
};

const withReadFlag = (rows) => (rows || []).map((n) => ({ ...n, isRead: toBool(n.isRead) }));

export const notificationsApi = {
  list: async (params) => {
    const res = await http.get('/notifications', params);
    return { ...res, data: withReadFlag(res.data), unreadCount: res.unreadCount ?? withReadFlag(res.data).filter((n) => !n.isRead).length };
  },
  markRead: (id) => http.put(`/notifications/${id}/read`),
  markAllRead: () => http.put('/notifications/read-all'),
  recipients: (params) => http.get('/notifications/recipients', params),
  send: (body) => http.post('/notifications', body),
};

export const usersApi = {
  list: (params) => http.get('/users', params),
  create: (body) => http.post('/users', body),
  update: (id, body) => http.put(`/users/${id}`, body),
  remove: (id, body) => http.del(`/users/${id}`, body),
  globalSearch: (q) => http.get('/users/search/global', { q }),
};

/**
 * Student letter requests.
 *
 * `renderDocument` downloads a preview PDF/Word that has not been saved yet;
 * `download` downloads the frozen letter of an approved request.
 */
export const lettersApi = {
  meta: () => http.get('/letters/meta'),
  list: (params) => http.get('/letters', params),
  get: (id) => http.get(`/letters/${id}`),
  create: (body) => http.post('/letters', body),
  preview: (body) => http.post('/letters/preview', body),
  resubmit: (id, body) => http.post(`/letters/${id}/resubmit`, body),
  facultyDecision: (id, body) => http.post(`/letters/${id}/faculty-decision`, body),
  hodDecision: (id, body) => http.post(`/letters/${id}/hod-decision`, body),
  renderDocument: (content, format) =>
    downloadFromPost(`${api.defaults.baseURL}/letters/render-document`, { content, format }, `letter.${format === 'docx' ? 'docx' : 'pdf'}`),
  download: (id, format = 'pdf') =>
    downloadFromUrl(`${api.defaults.baseURL}/letters/${id}/download?format=${format}`, `letter.${format === 'docx' ? 'docx' : 'pdf'}`),
  exportReport: (params, format = 'csv') => {
    const ext = ['pdf', 'docx', 'csv'].includes(format) ? format : 'csv';
    const query = new URLSearchParams({
      ...Object.fromEntries(Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'all')),
      format: ext,
    }).toString();
    return downloadFromUrl(`${api.defaults.baseURL}/letters/export${query ? `?${query}` : ''}`, `student-letter-requests.${ext}`);
  },
  exportCsv: (params) => {
    const ext = 'csv';
    const query = new URLSearchParams({
      ...Object.fromEntries(Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'all')),
      format: ext,
    }).toString();
    return downloadFromUrl(`${api.defaults.baseURL}/letters/export${query ? `?${query}` : ''}`, `student-letter-requests.${ext}`);
  },
};

/* ------------------------------------------------------------------ reports */

/** Human-readable header for a report column key. */
export const reportColumnLabel = (column) =>
  String(column)
    .replace(/([A-Z])/g, ' $1')
    .replace(/Id$/, '')
    .replace(/^\w/, (c) => c.toUpperCase())
    .trim();

/**
 * Downloads a report in the selected format (pdf, docx, csv).
 * All matching records are exported server-side (not just the visible page).
 */
const downloadReport = (report, params, format = 'csv') => {
  const ext = ['pdf', 'xlsx', 'csv', 'docx'].includes(format) ? format : 'csv';
  const query = new URLSearchParams({
    ...Object.fromEntries(Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'all')),
    format: ext,
  }).toString();
  return downloadFromUrl(
    `${api.defaults.baseURL}/reports/${report}/download${query ? `?${query}` : ''}`,
    `${report}.${ext}`
  );
};

export const reportsApi = {
  /** Catalogue of reports the current role may run. */
  catalogue: () => http.get('/reports'),
  /** Preview rows (already department scoped + filtered server-side). */
  preview: (report, params) => http.get(`/reports/${report}`, params),
  download: (report, params, format = 'csv') => downloadReport(report, params, format),
};

export default api;