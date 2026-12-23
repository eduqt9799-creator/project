/**
 * Timetable grid: Monday-Saturday rows, period/break columns (with timings).
 * Layout matches the department reference timetable; cell data is DB-driven.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { timetableApi } from '../../services/api';
import {
  Alert, Badge, Card, CardBody, CardHeader, ConfirmDialog, ErrorState, LoadingState,
  Modal, PageHeader, SelectInput, TextInput, useToast,
} from '../../components/ui';
import { IconRefresh, IconTrash, IconUpload } from '../../components/Icons';
import { SEMESTERS, WEEKDAY_COLUMNS, SECTIONS } from '../../config/constants';

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const timeValue = (t) => (HHMM_RE.test(String(t || '').trim()) ? String(t).trim() : '');

const timeGt = (a, b) => {
  const av = timeValue(a);
  const bv = timeValue(b);
  if (!av || !bv) return false;
  const [ah, am] = av.split(':').map(Number);
  const [bh, bm] = bv.split(':').map(Number);
  return (ah * 60 + am) > (bh * 60 + bm);
};

const toDisplayTime = (value) => {
  const t = timeValue(value);
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
};

const displayRange = (start, end) => {
  const a = toDisplayTime(start);
  const b = toDisplayTime(end);
  return a && b ? `${a} to ${b}` : (a || b || 'Time not set');
};

const REFERENCE_COLUMNS = [
  { kind: 'period', periodNumber: 1, label: 'Period 1', startTime: '09:30', endTime: '10:15' },
  { kind: 'period', periodNumber: 2, label: 'Period 2', startTime: '10:15', endTime: '11:00' },
  { kind: 'break', key: 'short-1', label: 'Short Break', startTime: '11:00', endTime: '11:15' },
  { kind: 'period', periodNumber: 3, label: 'Period 3', startTime: '11:15', endTime: '12:00' },
  { kind: 'break', key: 'lunch', label: 'Lunch Break', startTime: '12:00', endTime: '12:45' },
  { kind: 'period', periodNumber: 4, label: 'Period 4', startTime: '12:45', endTime: '13:30' },
  { kind: 'period', periodNumber: 5, label: 'Period 5', startTime: '13:30', endTime: '14:15' },
  { kind: 'break', key: 'short-2', label: 'Short Break', startTime: '14:15', endTime: '14:30' },
  { kind: 'period', periodNumber: 6, label: 'Period 6', startTime: '14:30', endTime: '15:15' },
  { kind: 'period', periodNumber: 7, label: 'Period 7', startTime: '15:15', endTime: '16:00' },
];

const DAY_ROWS = WEEKDAY_COLUMNS; // Monday-Saturday

export const TimetableGrid = ({ rows = [], periods = [], canEdit = false, onCellClick, onEntryClick }) => {
  const periodByNumber = useMemo(() => {
    const map = new Map();
    (periods || []).forEach((p) => {
      const n = Number(p.periodNumber) || 0;
      if (!n) return;
      const current = map.get(n) || { periodNumber: n, startTime: '', endTime: '' };
      if (timeValue(p.startTime) && (!current.startTime || p.startTime < current.startTime)) current.startTime = timeValue(p.startTime);
      if (timeValue(p.endTime) && (!current.endTime || p.endTime > current.endTime)) current.endTime = timeValue(p.endTime);
      map.set(n, current);
    });
    (rows || []).forEach((r) => {
      const n = Number(r.periodNumber) || 0;
      if (!n) return;
      const current = map.get(n) || { periodNumber: n, startTime: '', endTime: '' };
      if (timeValue(r.startTime) && !current.startTime) current.startTime = timeValue(r.startTime);
      if (timeValue(r.endTime) && !current.endTime) current.endTime = timeValue(r.endTime);
      map.set(n, current);
    });
    return map;
  }, [periods, rows]);

  const columns = useMemo(() => {
    // Use reference structure for layout/order; period timings are DB-driven when present.
    // Fallback times are only for empty slots so layout renders; existing DB times win.
    const base = REFERENCE_COLUMNS.map((col) => {
      if (col.kind !== 'period') return col;
      const db = periodByNumber.get(col.periodNumber);
      return {
        ...col,
        startTime: db?.startTime || col.startTime,
        endTime: db?.endTime || col.endTime,
      };
    });
    const extra = [...periodByNumber.values()]
      .filter((p) => !REFERENCE_COLUMNS.some((c) => c.kind === 'period' && c.periodNumber === p.periodNumber))
      .sort((a, b) => a.periodNumber - b.periodNumber)
      .map((p) => ({ kind: 'period', periodNumber: p.periodNumber, label: `Period ${p.periodNumber}`, startTime: p.startTime || '', endTime: p.endTime || '' }));
    return base.concat(extra);
  }, [periodByNumber]);

  const byCell = useMemo(() => {
    const map = new Map();
    (rows || []).forEach((r) => {
      const day = String(r.day || '').trim().toLowerCase();
      const n = Number(r.periodNumber) || 0;
      if (!day || !n) return;
      const key = `${day}|${n}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(r);
    });
    return map;
  }, [rows]);

  const unscheduled = useMemo(() => (rows || []).filter((r) => {
    const day = String(r.day || '').trim().toLowerCase();
    const n = Number(r.periodNumber) || 0;
    return !day || !n;
  }), [rows]);

  const renderPeriodCell = (day, col) => {
    const normDay = String(day || '').trim().toLowerCase();
    let entries = byCell.get(`${normDay}|${col.periodNumber}`) || [];
    // fallback: match by start time if periodNumber missing on row was already handled above; keep safe
    if (entries.length === 0 && col.startTime) {
      entries = (rows || []).filter((r) => String(r.day || '').trim().toLowerCase() === normDay && timeValue(r.startTime) === timeValue(col.startTime) && (!Number(r.periodNumber) || Number(r.periodNumber) === col.periodNumber));
    }
    return (
      <td key={`${day}-${col.periodNumber}`} className={canEdit ? 'tt-cell tt-cell-editable' : 'tt-cell'} onClick={canEdit && onCellClick ? () => onCellClick(day, col.periodNumber, col.startTime, col.endTime) : undefined}>
        {entries.map((entry) => (
          onEntryClick ? (
            <button type="button" key={entry.timetableId || `${day}-${col.periodNumber}-${entry.subjectCode}-${entry.facultyId || entry.facultyName || ''}`} className="tt-entry" onClick={(event) => { event.stopPropagation(); onEntryClick(entry); }}>
              <span className="tt-subject-code">{entry.subjectCode || entry.subjectName || '?'}</span>
              {entry.subjectName && entry.subjectCode ? <span className="tt-subject-name">{entry.subjectName}</span> : null}
              {entry.facultyName ? <span className="tt-faculty">{entry.facultyName}</span> : null}
            </button>
          ) : (
            <div key={entry.timetableId || `${day}-${col.periodNumber}-${entry.subjectCode}-${entry.facultyId || entry.facultyName || ''}`} className="tt-entry tt-entry-static">
              <span className="tt-subject-code">{entry.subjectCode || entry.subjectName || '?'}</span>
              {entry.subjectName && entry.subjectCode ? <span className="tt-subject-name">{entry.subjectName}</span> : null}
              {entry.facultyName ? <span className="tt-faculty">{entry.facultyName}</span> : null}
            </div>
          )
        ))}
        {canEdit && entries.length === 0 ? <span className="tt-add" title="Add class">+</span> : null}
      </td>
    );
  };

  return (
    <div className="stack">
      <div className="tt-wrap">
        <table className="tt-table tt-ref-table">
          <thead>
            <tr>
              <th className="tt-day-col tt-corner">Time / Day</th>
              {columns.map((col) => (
                <th key={col.kind === 'break' ? col.key : `p-${col.periodNumber}`} className={col.kind === 'break' ? `tt-break-head ${col.key === 'lunch' ? 'tt-lunch-head' : 'tt-short-head'}` : 'tt-period-head'}>
                  <div className="tt-period-num">{col.label}</div>
                  <div className="tt-period-time">{displayRange(col.startTime, col.endTime)}</div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {DAY_ROWS.map((day, dayIndex) => (
              <tr key={day}>
                <td className="tt-day-col"><div className="tt-day-name">{day}</div></td>
                {columns.map((col) => {
                  if (col.kind === 'break') {
                    if (dayIndex !== 0) return null;
                    return (
                      <td key={col.key} rowSpan={DAY_ROWS.length} className={`tt-break-cell ${col.key === 'lunch' ? 'tt-lunch-cell' : 'tt-short-cell'}`}>
                        <div className="tt-break-inner">
                          <div className="tt-break-label">{col.label}</div>
                          <div className="tt-break-time">{displayRange(col.startTime, col.endTime)}</div>
                        </div>
                      </td>
                    );
                  }
                  return renderPeriodCell(day, col);
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {unscheduled.length > 0 ? (
        <div className="tt-unscheduled">
          <div className="tt-unscheduled-title">Entries without a day or period number</div>
          <div className="tt-unscheduled-list">
            {unscheduled.map((entry) => (
              onEntryClick ? (
                <button type="button" key={entry.timetableId || `${entry.day}-${entry.startTime}-${entry.subjectCode}-${entry.section || ''}`} className="tt-unscheduled-item" onClick={() => onEntryClick(entry)}>
                  {entry.day || 'No day'} - {entry.startTime || '?'}-{entry.endTime || '?'} - {entry.subjectCode || entry.subjectName || 'Untitled'}{entry.facultyName ? ` - ${entry.facultyName}` : ''}
                </button>
              ) : (
                <div key={entry.timetableId || `${entry.day}-${entry.startTime}-${entry.subjectCode}-${entry.section || ''}`} className="tt-unscheduled-item tt-unscheduled-static">
                  {entry.day || 'No day'} - {entry.startTime || '?'}-{entry.endTime || '?'} - {entry.subjectCode || entry.subjectName || 'Untitled'}{entry.facultyName ? ` - ${entry.facultyName}` : ''}
                </div>
              )
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
};

/* ------------------------------------------------------------- cell editor */

const emptyValues = (defaults) => ({
  day: defaults?.day || 'Monday',
  periodNumber: String(defaults?.periodNumber || 1),
  subjectCode: '',
  subjectName: '',
  facultyId: '',
  facultyName: '',
  startTime: defaults?.startTime || '',
  endTime: defaults?.endTime || '',
});


const readFileAsBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    const result = String(reader.result || '');
    resolve(result.includes(',') ? result.split(',')[1] : result);
  };
  reader.onerror = () => reject(new Error('Could not read the selected file.'));
  reader.readAsDataURL(file);
});

const emptyImportRow = (defaults = {}) => ({
  day: defaults.day || 'Monday',
  periodNumber: defaults.periodNumber || 1,
  startTime: defaults.startTime || '',
  endTime: defaults.endTime || '',
  subjectCode: '',
  subjectName: '',
  facultyName: '',
  facultyId: '',
  section: defaults.section || 'A',
  semester: defaults.semester || 1,
  errors: [],
  warnings: [],
});

const TimetableImportModal = ({ open, semester, section, onClose, onPublished }) => {
  const toast = useToast();
  const fileRef = useRef(null);
  const [file, setFile] = useState(null);
  const [parsing, setParsing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [rows, setRows] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const [replaceExisting, setReplaceExisting] = useState(true);
  const [rawText, setRawText] = useState('');

  useEffect(() => {
    if (!open) return;
    setFile(null); setRows([]); setWarnings([]); setError(''); setProgress(''); setRawText('');
    if (fileRef.current) fileRef.current.value = '';
  }, [open]);

  const onFile = (e) => {
    const f = e.target.files?.[0];
    setFile(f || null);
    setError('');
    setRows([]);
    setWarnings([]);
    setRawText('');
  };

  const parse = async () => {
    if (!file) { setError('Choose a JPG, JPEG, PNG, or PDF timetable file.'); return; }
    const allowed = ['image/jpeg', 'image/png', 'application/pdf'];
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!allowed.includes(file.type) && !['jpg','jpeg','png','pdf'].includes(ext)) {
      setError('Only JPG, JPEG, PNG, and PDF files are allowed.'); return;
    }
    if (file.size > 10 * 1024 * 1024) { setError('File exceeds the 10 MB limit.'); return; }
    setParsing(true); setError(''); setProgress('Reading file...');
    try {
      const dataBase64 = await readFileAsBase64(file);
      setProgress('Uploading and running OCR/AI extraction...');
      const res = await timetableApi.importParse({ fileName: file.name, mimeType: file.type || '', dataBase64, semester, section });
      const data = res.data || {};
      setRows((data.rows || []).map((r) => ({ ...emptyImportRow({ semester, section }), ...r, errors: r.errors || [], warnings: r.warnings || [] })));
      setWarnings(data.warnings || []);
      setRawText(data.rawText || '');
      setProgress('');
      if (!(data.rows || []).length) setError('No timetable rows were detected. Add rows manually, then publish.');
      else toast.success('Timetable extracted', (data.rows || []).length + ' row(s) ready for review.');
    } catch (err) {
      setError(err.message || 'Could not process the timetable file.');
      setProgress('');
    } finally {
      setParsing(false);
    }
  };

  const setRow = (index, key, value) => {
    setRows((prev) => prev.map((r, i) => i === index ? { ...r, [key]: value, errors: [], warnings: [] } : r));
  };
  const addRow = () => setRows((prev) => [...prev, emptyImportRow({ semester, section, periodNumber: prev.length + 1 })]);
  const removeRow = (index) => setRows((prev) => prev.filter((_, i) => i !== index));

  const publish = async () => {
    if (!rows.length) { setError('Add at least one timetable row before publishing.'); return; }
    setPublishing(true); setError(''); setProgress('Validating and publishing timetable...');
    try {
      const payload = {
        semester, section, replaceExisting, fileName: file?.name || '',
        rows: rows.map((r) => ({
          day: r.day, periodNumber: Number(r.periodNumber), startTime: r.startTime, endTime: r.endTime,
          subjectCode: String(r.subjectCode || '').trim().toUpperCase(),
          subjectName: String(r.subjectName || '').trim(),
          facultyId: r.facultyId || '', facultyName: String(r.facultyName || '').trim(),
          section, semester,
        })),
      };
      const res = await timetableApi.importPublish(payload);
      toast.success('Timetable published', res.message || 'Timetable updated.');
      onPublished();
    } catch (err) {
      setError(err.message || 'Could not publish timetable.');
      if (err.fieldErrors?.rows) setWarnings(['Server validation found issues in ' + err.fieldErrors.rows.length + ' row(s).']);
      // if server returned evaluated rows, merge
      setProgress('');
    } finally {
      setPublishing(false);
      setProgress('');
    }
  };

  const hasBlocking = rows.some((r) => (r.errors || []).length > 0);

  return (
    <Modal open={open} title="Upload Timetable" onClose={onClose} footer={(
      <>
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={parsing || publishing}>Cancel</button>
        <button type="button" className="btn btn-secondary" onClick={parse} disabled={!file || parsing || publishing}>
          {parsing ? <span className="spinner" /> : 'Extract timetable'}
        </button>
        <button type="button" className="btn btn-primary" onClick={publish} disabled={publishing || parsing || rows.length === 0}>
          {publishing ? <span className="spinner" /> : 'Confirm & Publish'}
        </button>
      </>
    )}>
      <div className="stack">
        {error ? <Alert tone="error">{error}</Alert> : null}
        {progress ? <Alert tone="info">{progress}</Alert> : null}
        <div className="tt-form-row">
          <label className="field">
            <span className="field-label">Timetable file (JPG, JPEG, PNG, PDF, max 10 MB)</span>
            <input ref={fileRef} className="input" type="file" accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf" onChange={onFile} />
          </label>
        </div>
        <label className="field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="checkbox" checked={replaceExisting} onChange={(e) => setReplaceExisting(e.target.checked)} />
          <span>Replace existing timetable for Semester {semester} Section {section} (keeps history record)</span>
        </label>
        {warnings.length ? <Alert tone="warning">{warnings.slice(0, 5).join(' ')}</Alert> : null}
        {rows.length > 0 ? (
          <div className="tt-wrap">
            <table className="tt-table">
              <thead><tr>
                <th>Day</th><th>Period</th><th>Start</th><th>End</th><th>Subject Code</th><th>Subject Name</th><th>Faculty</th><th>Status</th><th></th>
              </tr></thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={index}>
                    <td><input className="input" value={row.day} onChange={(e) => setRow(index,'day',e.target.value)} /></td>
                    <td><input className="input" style={{width:72}} value={row.periodNumber} onChange={(e) => setRow(index,'periodNumber',e.target.value)} /></td>
                    <td><input className="input" style={{width:90}} value={row.startTime} onChange={(e) => setRow(index,'startTime',e.target.value)} placeholder="09:00" /></td>
                    <td><input className="input" style={{width:90}} value={row.endTime} onChange={(e) => setRow(index,'endTime',e.target.value)} placeholder="09:50" /></td>
                    <td><input className="input" value={row.subjectCode} onChange={(e) => setRow(index,'subjectCode',e.target.value)} /></td>
                    <td><input className="input" value={row.subjectName} onChange={(e) => setRow(index,'subjectName',e.target.value)} /></td>
                    <td><input className="input" value={row.facultyName} onChange={(e) => setRow(index,'facultyName',e.target.value)} /></td>
                    <td style={{minWidth:180}}>
                      {(row.errors || []).length ? <Badge tone="danger">Fix</Badge> : (row.warnings || []).length ? <Badge tone="warning">Check</Badge> : <Badge tone="success">Ready</Badge>}
                      {(row.errors || []).slice(0,2).map((m,i)=><div key={i} className="muted" style={{fontSize:12}}>{m}</div>)}
                      {!(row.errors||[]).length && (row.warnings||[]).slice(0,2).map((m,i)=><div key={i} className="muted" style={{fontSize:12}}>{m}</div>)}
                    </td>
                    <td><button type="button" className="btn btn-ghost btn-sm" onClick={() => removeRow(index)}>Remove</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <div>
          <button type="button" className="btn btn-secondary" onClick={addRow}>Add row</button>
        </div>
        {hasBlocking ? <Alert tone="warning">Some rows have issues. You can still edit them before publishing; publishing will re-validate.</Alert> : null}
        {rawText ? <details><summary className="muted">Extracted OCR text</summary><pre style={{whiteSpace:'pre-wrap', fontSize:12}}>{rawText.slice(0,6000)}</pre></details> : null}
      </div>
    </Modal>
  );
};
const TimetableCellModal = ({ open, entry, defaults, semester, section, periods, allocations, onClose, onSaved }) => {
  const toast = useToast();
  const [values, setValues] = useState(() => emptyValues(defaults));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError('');
    if (entry) {
      setValues({
        day: entry.day || 'Monday',
        periodNumber: String(Number(entry.periodNumber) || 1),
        subjectCode: entry.subjectCode || '',
        subjectName: entry.subjectName || '',
        facultyId: entry.facultyId || '',
        facultyName: entry.facultyName || '',
        startTime: entry.startTime || '',
        endTime: entry.endTime || '',
      });
    } else {
      const periodNumber = Number(defaults?.periodNumber) || 1;
      const periodTimes = periods.find((p) => Number(p.periodNumber) === periodNumber);
      const previous = periods.find((p) => Number(p.periodNumber) === periodNumber - 1);
      setValues({
        ...emptyValues(defaults),
        startTime: defaults?.startTime || periodTimes?.startTime || previous?.endTime || '',
        endTime: defaults?.endTime || periodTimes?.endTime || '',
      });
    }
  }, [open, entry, defaults, periods]);

  const subjectOptions = useMemo(() => {
    const seen = new Map();
    allocations.forEach((a) => {
      const code = String(a.subjectCode || '').trim().toUpperCase();
      if (!code || seen.has(code)) return;
      seen.set(code, { value: code, label: `${code} - ${a.subjectName || code}` });
    });
    const current = String(values.subjectCode || '').trim().toUpperCase();
    if (current && !seen.has(current)) {
      seen.set(current, { value: current, label: values.subjectName ? `${current} - ${values.subjectName}` : current });
    }
    return [...seen.values()].sort((a, b) => a.value.localeCompare(b.value));
  }, [allocations, values.subjectCode, values.subjectName]);

  const facultyOptions = useMemo(() => {
    const matching = values.subjectCode
      ? allocations.filter((a) => String(a.subjectCode || '').trim().toUpperCase() === values.subjectCode)
      : allocations;
    const source = matching.length ? matching : allocations;
    const seen = new Map();
    source.forEach((a) => {
      const id = String(a.facultyId || '').trim();
      if (!id || seen.has(id)) return;
      seen.set(id, { value: id, label: a.facultyName || id });
    });
    const currentId = String(values.facultyId || '').trim();
    if (currentId && !seen.has(currentId)) {
      seen.set(currentId, { value: currentId, label: values.facultyName || currentId });
    }
    return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [allocations, values.subjectCode, values.facultyId, values.facultyName]);

  const set = (key) => (event) => setValues((v) => ({ ...v, [key]: event.target.value }));

  const onSubjectChange = (event) => {
    const code = event.target.value;
    const matching = allocations.filter((a) => String(a.subjectCode || '').trim().toUpperCase() === code);
    setValues((v) => ({
      ...v,
      subjectCode: code,
      subjectName: matching[0]?.subjectName || '',
      facultyId: matching.length === 1 ? String(matching[0].facultyId || '') : v.facultyId,
      facultyName: matching.length === 1 ? String(matching[0].facultyName || '') : v.facultyName,
    }));
  };

  const onPeriodChange = (event) => {
    const periodNumber = event.target.value;
    const periodTimes = periods.find((p) => String(p.periodNumber) === periodNumber);
    const previous = periods.find((p) => Number(p.periodNumber) === Number(periodNumber) - 1);
    setValues((v) => ({
      ...v,
      periodNumber,
      startTime: periodTimes?.startTime || previous?.endTime || v.startTime,
      endTime: periodTimes?.endTime || v.endTime,
    }));
  };

  const submit = async (event) => {
    event.preventDefault();
    if (!values.subjectCode) { setError('Choose a subject.'); return; }
    if (!values.facultyId) { setError('Choose the faculty member teaching this class.'); return; }
    if (!HHMM_RE.test(values.startTime) || !HHMM_RE.test(values.endTime)) { setError('Enter start and end times as HH:MM (24-hour).'); return; }
    if (!timeGt(values.endTime, values.startTime)) { setError('End time must be later than start time.'); return; }

    const payload = {
      day: values.day,
      startTime: values.startTime,
      endTime: values.endTime,
      subjectCode: values.subjectCode,
      subjectName: values.subjectName,
      semester,
      section,
      periodNumber: Number(values.periodNumber),
      facultyId: values.facultyId,
      facultyName: facultyOptions.find((f) => f.value === values.facultyId)?.label || values.facultyName,
    };

    setSaving(true);
    setError('');
    try {
      if (entry?.timetableId) await timetableApi.updateEntry(entry.timetableId, payload);
      else await timetableApi.createEntry(payload);
      toast.success('Timetable updated', `${payload.subjectCode} · ${payload.day} period ${payload.periodNumber}.`);
      onSaved();
    } catch (err) {
      setError(err.message || 'Could not save this entry.');
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setDeleting(true);
    try {
      await timetableApi.removeEntry(entry.timetableId);
      toast.success('Entry removed', `${entry.subjectCode} was removed from the timetable.`);
      setConfirmDelete(false);
      onSaved();
    } catch (err) {
      setError(err.message || 'Could not remove this entry.');
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  const periodOptions = Array.from({ length: 20 }, (_, i) => ({ value: String(i + 1), label: `Period ${i + 1}` }));

  return (
    <>
      <Modal
        open={open}
        title={entry?.timetableId ? 'Edit class' : 'Add class'}
        onClose={onClose}
        footer={(
          <>
            {entry?.timetableId ? (
              <button type="button" className="btn btn-danger" onClick={() => setConfirmDelete(true)} disabled={saving}>
                <IconTrash size={15} />Remove
              </button>
            ) : null}
            <span style={{ flex: 1 }} />
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
            <button type="submit" form="tt-entry-form" className="btn btn-primary" disabled={saving}>
              {saving ? <span className="spinner" /> : 'Save'}
            </button>
          </>
        )}
      >
        <form id="tt-entry-form" className="stack" onSubmit={submit}>
          {error ? <Alert tone="error">{error}</Alert> : null}
          {allocations.length === 0 ? (
            <Alert tone="warning">No subject allocations exist for this semester yet. Allocate subjects to faculty first, otherwise saving will be rejected.</Alert>
          ) : null}
          <div className="tt-form-row">
            <SelectInput label="Day" required value={values.day} onChange={set('day')}
              options={WEEKDAY_COLUMNS.map((d) => ({ value: d, label: d }))} />
            <SelectInput label="Period" required value={values.periodNumber} onChange={onPeriodChange} options={periodOptions} />
          </div>
          <SelectInput label="Subject" required value={values.subjectCode} onChange={onSubjectChange} options={subjectOptions} placeholder="Choose a subject" />
          <SelectInput label="Faculty member" required value={values.facultyId} onChange={(event) => setValues((v) => ({
            ...v,
            facultyId: event.target.value,
            facultyName: facultyOptions.find((f) => f.value === event.target.value)?.label || '',
          }))} options={facultyOptions} placeholder={facultyOptions.length ? 'Choose a faculty member' : 'No allocations for this semester'} />
          <div className="tt-form-row">
            <TextInput label="Start time" required value={values.startTime} onChange={set('startTime')} placeholder="09:00" />
            <TextInput label="End time" required value={values.endTime} onChange={set('endTime')} placeholder="09:50" />
          </div>
          <div className="tt-form-meta">
            Semester {semester} · Section {section}
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={confirmDelete}
        title="Remove this class?"
        message={`${entry?.subjectCode || 'This entry'} will be removed from ${entry?.day || 'the timetable'} period ${entry?.periodNumber || '?'}.`}
        confirmLabel="Remove"
        loading={deleting}
        onConfirm={remove}
        onCancel={() => setConfirmDelete(false)}
      />
    </>
  );
};

/* ------------------------------------------------------------------ page */

/** Admin / HOD / faculty grid with the cell editor; students get the same sheet read-only. */
export const TimetablePage = () => {
  const { role, isAdmin, isHod, departmentName, user } = useAuth();
  const canManage = role === 'hod' || role === 'admin' || role === 'faculty';
  const canUpload = role === 'hod' || role === 'admin';
  const [semester, setSemester] = useState(1);
  const [section, setSection] = useState('A');
  const [grid, setGrid] = useState({ loading: true, error: '', rows: [], periods: [] });
  const [allocations, setAllocations] = useState([]);
  const [modal, setModal] = useState({ open: false, entry: null, defaults: null });
  const [importOpen, setImportOpen] = useState(false);
  const [history, setHistory] = useState({ loading: false, rows: [] });
  const [showMineOnly, setShowMineOnly] = useState(role === 'faculty');

  const load = useCallback(async () => {
    setGrid((s) => ({ ...s, loading: true, error: '' }));
    try {
      const res = await timetableApi.grid({ semester, section });
      const data = res.data || {};
      setGrid({ loading: false, error: '', rows: data.rows || [], periods: data.periods || [] });
    } catch (error) {
      setGrid((s) => ({ ...s, loading: false, error: error.message, rows: [], periods: [] }));
    }
  }, [semester, section]);

  const loadHistory = useCallback(async () => {
    if (!canUpload) return;
    setHistory((s) => ({ ...s, loading: true }));
    try {
      const res = await timetableApi.importHistory({ semester, section });
      setHistory({ loading: false, rows: res.data || [] });
    } catch {
      setHistory({ loading: false, rows: [] });
    }
  }, [canUpload, semester, section]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  useEffect(() => {
    if (!canManage) return undefined;
    let cancelled = false;
    timetableApi.allocations({ semester })
      .then((res) => { if (!cancelled) setAllocations(res.data || []); })
      .catch(() => { if (!cancelled) setAllocations([]); });
    return () => { cancelled = true; };
  }, [canManage, semester]);

  const closeAndReload = useCallback(() => {
    setModal({ open: false, entry: null, defaults: null });
    load();
    loadHistory();
  }, [load, loadHistory]);

  const displayRows = useMemo(() => {
    if (!showMineOnly || role !== 'faculty') return grid.rows;
    const myId = String(user?.profile?.facultyId || user?.facultyId || '').trim();
    const myName = String(user?.name || '').trim().toLowerCase();
    return (grid.rows || []).filter((r) => (myId && String(r.facultyId || '').trim() === myId) || (!myId && myName && String(r.facultyName || '').trim().toLowerCase() === myName));
  }, [grid.rows, showMineOnly, role, user]);

  return (
    <>
      <PageHeader
        title="Timetable"
        subtitle={isAdmin ? 'Weekly schedule for all departments.' : `Weekly schedule for ${departmentName || 'your department'}.`}
        actions={(
          <div className="tt-toolbar">
            <SelectInput label="" value={String(semester)} onChange={(e) => setSemester(Number(e.target.value))} options={SEMESTERS} />
            <SelectInput label="" value={section} onChange={(e) => setSection(e.target.value)} options={SECTIONS} />
            {role === 'faculty' ? (
              <label className="field" style={{ display: 'flex', gap: 8, alignItems: 'center', margin: 0 }}>
                <input type="checkbox" checked={showMineOnly} onChange={(e) => setShowMineOnly(e.target.checked)} />
                <span>My periods</span>
              </label>
            ) : null}
            {canUpload ? <button type="button" className="btn btn-primary" onClick={() => setImportOpen(true)}><IconUpload size={16} />Upload Timetable</button> : null}
            <button type="button" className="btn btn-secondary" onClick={() => { load(); loadHistory(); }}><IconRefresh size={16} />Refresh</button>
          </div>
        )}
      />
      <Card>
        <CardHeader title={`Week view · Semester ${semester} · Section ${section}`} />
        <CardBody tight>
          {grid.loading ? <LoadingState label="Loading timetable..." />
            : grid.error ? <ErrorState message={grid.error} onRetry={load} />
            : (
              <TimetableGrid
                rows={displayRows}
                periods={grid.periods}
                canEdit={canManage}
                onCellClick={canManage ? (day, periodNumber, startTime, endTime) => setModal({ open: true, entry: null, defaults: { day, periodNumber, startTime, endTime } }) : undefined}
                onEntryClick={canManage ? (entry) => setModal({ open: true, entry, defaults: null }) : undefined}
              />
            )}
        </CardBody>
      </Card>

      {canManage ? (
        <TimetableCellModal
          open={modal.open}
          entry={modal.entry}
          defaults={modal.defaults}
          semester={semester}
          section={section}
          periods={grid.periods}
          allocations={allocations}
          onClose={closeAndReload}
          onSaved={closeAndReload}
        />
      ) : null}

      {canUpload ? (
        <TimetableImportModal
          open={importOpen}
          semester={semester}
          section={section}
          onClose={() => setImportOpen(false)}
          onPublished={() => { setImportOpen(false); load(); loadHistory(); }}
        />
      ) : null}
    </>
  );
};
