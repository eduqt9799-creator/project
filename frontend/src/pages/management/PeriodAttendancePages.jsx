import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { attendanceApi, facultyApi, periodAttendanceApi } from '../../services/api';
import {
  Alert, Badge, Card, CardBody, CardHeader, DataTable, EmptyState, ErrorState, Grid,
  LoadingState, Modal, PageHeader, Pagination, SearchBar, SelectInput, StatCard,
  StatusBadge, TextArea, TextInput, useToast,
} from '../../components/ui';
import { IconAlert, IconCheck, IconClock, IconDownload, IconFilter, IconRefresh, IconSettings, IconShield } from '../../components/Icons';
import { SEMESTERS, SECTIONS } from '../../config/constants';

const STATUS_OPTIONS = [
  { value: 'UPCOMING', label: 'Upcoming' },
  { value: 'OPEN', label: 'Open' },
  { value: 'SUBMITTED', label: 'Submitted' },
  { value: 'MISSED', label: 'Missed' },
  { value: 'CORRECTION_PENDING', label: 'Correction pending' },
  { value: 'CORRECTED', label: 'Corrected' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (days) => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString().slice(0, 10);
};

const dateText = (value) => {
  if (!value) return '-';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  return match ? `${match[3]}-${match[2]}-${match[1]}` : String(value);
};
const timeText = (value) => (value ? String(value) : '-');
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayText = (row) => {
  if (row.day) return row.day;
  const text = String(row.attendanceDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '-';
  const date = new Date(`${text}T12:00:00+05:30`);
  return Number.isNaN(date.getTime()) ? '-' : DAYS[date.getDay()] || '-';
};
const summaryText = (summary) => {
  if (!summary || !summary.totalStudents) return '-';
  return `${summary.present || 0}P / ${summary.absent || 0}A${summary.onDuty ? ` / ${summary.onDuty}OD` : ''} of ${summary.totalStudents} (${summary.percentage || 0}%)`;
};
const stampText = (value) => {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
};
const slotText = (record) =>
  `P${record.periodNumber || '-'} | ${timeText(record.scheduledStartTime)} - ${timeText(record.scheduledEndTime)}`;
const deadlineText = (record) => record.deadlineLabel || stampText(record.submissionDeadline);

const studentsFrom = (record) => {
  try {
    const parsed = JSON.parse(record.pendingAttendanceJson || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const StatRow = ({ summary }) => (
  <Grid variant="stats">
    <StatCard label="Total periods" value={summary?.total || 0} icon={<IconClock size={18} />} tone="info" />
    <StatCard label="Open now" value={summary?.OPEN || 0} icon={<IconClock size={18} />} />
    <StatCard label="Submitted" value={summary?.SUBMITTED || 0} icon={<IconCheck size={18} />} tone="success" />
    <StatCard label="Missed" value={summary?.MISSED || 0} icon={<IconAlert size={18} />} tone="danger" />
    <StatCard label="Correction pending" value={summary?.CORRECTION_PENDING || 0} icon={<IconShield size={18} />} tone="warning" />
  </Grid>
);

const RosterModal = ({ open, mode, record, onClose, onDone }) => {
  const toast = useToast();
  const [roster, setRoster] = useState(null);
  const [marks, setMarks] = useState({});
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const authorizedSet = useMemo(() => {
    if (mode !== 'applyCorrection') return null;
    try {
      const parsed = JSON.parse(record?.correctionAuthorizedRegisterNumbers || '[]');
      const list = Array.isArray(parsed) ? parsed : [];
      return new Set(list.map((v) => String(v || '').trim().toUpperCase()).filter(Boolean));
    } catch {
      return new Set();
    }
  }, [mode, record]);
  const isApply = mode === 'applyCorrection';

  useEffect(() => {
    if (!open || !record) return undefined;
    let cancelled = false;
    setLoading(true);
    setError('');
    setReason('');
    setRoster(null);
    setMarks({});
    attendanceApi
      .roster({
        semester: record.semester,
        subjectCode: record.subjectCode,
        date: record.attendanceDate,
        section: record.section,
        periodNumber: record.periodNumber,
        departmentId: record.departmentId,
      })
      .then((res) => {
        if (cancelled) return;
        setRoster(res.data);
        const next = {};
        (res.data?.students || []).forEach((student) => {
          next[student.registerNumber] = student.status || '';
        });
        if (mode === 'applyCorrection') {
          try {
            const proposed = JSON.parse(record.pendingAttendanceJson || '[]');
            (Array.isArray(proposed) ? proposed : []).forEach((entry) => {
              const reg = String(entry?.registerNumber || '').trim();
              if (!reg) return;
              if (authorizedSet && !authorizedSet.has(reg.toUpperCase())) return;
              next[reg] = String(entry?.status || '').trim().toLowerCase();
            });
          } catch {}
        }
        setMarks(next);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [open, record, mode]);

  const students = useMemo(() => roster?.students || [], [roster]);
  const visibleStudents = useMemo(() => {
    if (!isApply || !authorizedSet) return students;
    return students.filter((s) => authorizedSet.has(String(s.registerNumber || '').trim().toUpperCase()));
  }, [students, isApply, authorizedSet]);
  const counts = useMemo(() => {
    const values = Object.values(marks);
    return {
      present: values.filter((value) => value === 'present').length,
      absent: values.filter((value) => value === 'absent').length,
      onDuty: values.filter((value) => value === 'on_duty').length,
      pending: visibleStudents.filter((student) => !marks[student.registerNumber]).length,
    };
  }, [marks, visibleStudents]);

  const setAll = (status) => {
    const next = { ...marks };
    visibleStudents.forEach((student) => { next[student.registerNumber] = status; });
    setMarks(next);
  };

  const submit = async () => {
    setError('');
    const target = isApply ? visibleStudents : students;
    if (!target.length) {
      setError(isApply ? 'No authorized students were found for this approved correction.' : 'No students are available for this section.');
      return;
    }
    const pending = target.filter((student) => !marks[student.registerNumber]).length;
    if (pending > 0) {
      setError('Mark every student as Present, Absent or On Duty before submitting.');
      return;
    }
    if (mode === 'correction' && reason.trim().length < 3) {
      setError('Explain why the correction is needed (at least 3 characters).');
      return;
    }
    const payload = target.map((student) => ({
      registerNumber: student.registerNumber,
      status: marks[student.registerNumber],
    }));
    setSaving(true);
    try {
      if (mode === 'correction') {
        await periodAttendanceApi.requestCorrection(record.recordId, { reason: reason.trim(), students: payload });
        toast.success('Correction requested', 'Your request was sent to the HOD for approval.');
      } else if (isApply) {
        await periodAttendanceApi.applyCorrection(record.recordId, { students: payload });
        toast.success('Correction applied', 'Attendance corrected. Temporary edit access was revoked automatically.');
      } else {
        await periodAttendanceApi.submit({ recordId: record.recordId, students: payload });
        toast.success('Attendance submitted', 'The period attendance was saved successfully.');
      }
      onDone();
      onClose();
    } catch (err) {
      setError(err.message);
      toast.error(isApply ? 'Could not apply correction' : 'Could not save attendance', err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={mode === 'correction' ? 'Request attendance correction' : isApply ? 'Apply approved attendance correction' : 'Mark period attendance'}
      size="wide"
      onClose={saving ? () => {} : onClose}
      footer={(
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={submit} disabled={saving || loading || !visibleStudents.length}>
            {saving ? <span className="spinner" /> : null}
            {mode === 'correction' ? 'Send correction request' : isApply ? 'Save correction' : 'Submit attendance'}
          </button>
        </>
      )}
    >
      {record ? (
        <div className="mb-2">
          <Alert tone={isApply ? 'warning' : 'info'} title={`${record.subjectCode} - ${record.subjectName || 'Subject'}`}>
            Semester {record.semester}, section {record.section}, period {record.periodNumber} on {dateText(record.attendanceDate)}.
            {isApply
              ? ' HOD approved this correction. You can edit only the authorized students for this specific record. After saving, temporary edit access is revoked automatically.'
              : ` Deadline: ${deadlineText(record)}.`}
          </Alert>
        </div>
      ) : null}
      {error ? <div className="mb-2"><Alert tone="error" title={isApply ? 'Correction not saved' : 'Attendance not saved'}>{error}</Alert></div> : null}
      {loading ? <LoadingState label="Loading student roster..." /> : null}
      {!loading && !visibleStudents.length && !error ? <EmptyState title="No students found" description={isApply ? 'No authorized students were found for this approved correction.' : 'No active students match this semester and section.'} /> : null}
      {!loading && visibleStudents.length ? (
        <>
          {mode === 'correction' ? (
            <TextArea
              label="Correction reason"
              required
              rows={3}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Explain why the attendance was not submitted on time"
            />
          ) : null}
          {isApply && record?.correctionDecisionReason ? (
            <div className="mt-2 mb-2"><div className="card-subtitle">HOD remarks</div><p>{record.correctionDecisionReason}</p></div>
          ) : null}
          <div className="mark-all-row mt-2">
            {!isApply ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAll('present')}>Mark all present</button> : null}
            {!isApply ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAll('absent')}>Mark all absent</button> : null}
            {!isApply ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAll('')}>Clear</button> : null}
            <span className="summary">
              {isApply
                ? `Authorized students: ${visibleStudents.length}. Only these students can be edited.`
                : `${counts.present} present, ${counts.absent} absent, ${counts.onDuty} on duty, ${counts.pending} unmarked`}
            </span>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Register number</th>
                  <th scope="col">Student</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {visibleStudents.map((student) => (
                  <tr key={student.registerNumber}>
                    <td className="mono">{student.registerNumber}</td>
                    <td>{student.name}</td>
                    <td>
                      <select
                        className="select"
                        style={{ minWidth: 130 }}
                        value={marks[student.registerNumber] || ''}
                        onChange={(event) => setMarks((current) => ({ ...current, [student.registerNumber]: event.target.value }))}
                        aria-label={`Attendance for ${student.name}`}
                      >
                        <option value="">Select</option>
                        <option value="present">Present</option>
                        <option value="absent">Absent</option>
                        <option value="on_duty">On Duty</option>
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </Modal>
  );
};

const SettingsModal = ({ open, settings, onClose, onSaved }) => {
  const toast = useToast();
  const [form, setForm] = useState({ submissionWindowMinutes: 0, graceMinutes: 0, reminderMinutes: 10, lookbackDays: 14, notificationLeadTimes: '15,5,0', notificationsEnabled: 'true' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    setForm({
      submissionWindowMinutes: Number(settings?.submissionWindowMinutes || 0),
      graceMinutes: Number(settings?.graceMinutes || 0),
      reminderMinutes: Number(settings?.reminderMinutes || 10),
      lookbackDays: Number(settings?.lookbackDays || 14),
      notificationLeadTimes: (settings?.notificationLeadTimes || [15, 5, 0]).join(','),
      notificationsEnabled: settings?.notificationsEnabled === false ? 'false' : 'true',
    });
  }, [open, settings]);

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await periodAttendanceApi.saveSettings({
        ...form,
        submissionWindowMinutes: Number(form.submissionWindowMinutes),
        graceMinutes: Number(form.graceMinutes),
        reminderMinutes: Number(form.reminderMinutes),
        lookbackDays: Number(form.lookbackDays),
        notificationLeadTimes: String(form.notificationLeadTimes)
          .split(',')
          .map((item) => Number(String(item).trim()))
          .filter((item) => Number.isFinite(item)),
        notificationsEnabled: form.notificationsEnabled === 'true',
      });
      toast.success('Deadline and reminder settings saved', 'New periods will use the updated rules.');
      onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Attendance deadline settings"
      onClose={saving ? () => {} : onClose}
      footer={(
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={saving}>
            {saving ? <span className="spinner" /> : null}Save settings
          </button>
        </>
      )}
    >
      {error ? <div className="mb-2"><Alert tone="error" title="Settings not saved">{error}</Alert></div> : null}
      <div className="form-grid">
        <TextInput
          label="Submission window (minutes after class)"
          type="number" min="0" max="180" value={form.submissionWindowMinutes}
          onChange={(event) => setForm((current) => ({ ...current, submissionWindowMinutes: event.target.value }))}
          hint="0 closes the window when the period ends."
        />
        <TextInput
          label="Grace period (minutes)"
          type="number" min="0" max="180" value={form.graceMinutes}
          onChange={(event) => setForm((current) => ({ ...current, graceMinutes: event.target.value }))}
          hint="Extra time granted after the submission window."
        />
        <TextInput
          label="Reminder lead time (minutes)"
          type="number" min="1" max="180" value={form.reminderMinutes}
          onChange={(event) => setForm((current) => ({ ...current, reminderMinutes: event.target.value }))}
          hint="When the deadline reminder is sent."
        />
        <TextInput
          label="Class reminder stages (minutes before start)"
          value={form.notificationLeadTimes}
          onChange={(event) => setForm((current) => ({ ...current, notificationLeadTimes: event.target.value }))}
          hint="Comma-separated, e.g. 15,5,0. Use 0 for the class-start reminder."
        />
        <SelectInput
          label="Automatic period notifications"
          value={form.notificationsEnabled}
          onChange={(event) => setForm((current) => ({ ...current, notificationsEnabled: event.target.value }))}
          options={[{ value: 'true', label: 'Enabled' }, { value: 'false', label: 'Disabled' }]}
          hint="Runs on the server even when no browser is open."
        />
        <TextInput
          label="Reconciliation lookback (days)"
          type="number" min="1" max="60" value={form.lookbackDays}
          onChange={(event) => setForm((current) => ({ ...current, lookbackDays: event.target.value }))}
          hint="How many past days the automatic checker reviews."
        />
      </div>
      <div className="mt-2">
        <Alert tone="info" title="Effective deadline">
          A period closes {Number(form.submissionWindowMinutes) + Number(form.graceMinutes)} minute(s) after its scheduled end time.
          Class notifications are sent {form.notificationLeadTimes || '15,5,0'} minute(s) before class start; the deadline reminder is sent {form.reminderMinutes} minute(s) before the deadline.
        </Alert>
      </div>
    </Modal>
  );
};

const DecisionModal = ({ open, record, onClose, onDone }) => {
  const toast = useToast();
  const [decision, setDecision] = useState('approve');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const entries = record ? studentsFrom(record) : [];

  useEffect(() => {
    if (!open) return;
    setDecision('approve');
    setReason('');
    setError('');
  }, [open, record]);

  const submit = async () => {

    setSaving(true);
    setError('');
    try {
      await periodAttendanceApi.decideCorrection(record.recordId, { decision, reason: reason.trim() });
      toast.success(
        decision === 'approve' ? 'Correction approved' : 'Correction rejected',
        decision === 'approve' ? 'Request approved. Only the requesting faculty can apply this correction once.' : 'The correction request was rejected and the faculty member was notified.'
      );
      onDone();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Review correction request"
      onClose={saving ? () => {} : onClose}
      footer={(
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" className={`btn ${decision === 'approve' ? 'btn-primary' : 'btn-danger'}`} onClick={submit} disabled={saving}>
            {saving ? <span className="spinner" /> : null}
            {decision === 'approve' ? 'Approve correction' : 'Reject correction'}
          </button>
        </>
      )}
    >
      {error ? <div className="mb-2"><Alert tone="error" title="Decision not saved">{error}</Alert></div> : null}
      {record ? (
        <>
          <Alert tone="info" title={`${record.subjectCode} - ${record.facultyName || 'Faculty'}`}>
            Semester {record.semester}, section {record.section}, period {record.periodNumber} on {record.attendanceDate}.
            Requested on {stampText(record.updatedAt)}.
          </Alert>
          <div className="mt-2">
            <div className="card-subtitle">Faculty reason</div>
            <p>{record.correctionReason || 'No reason supplied.'}</p>
          </div>
          <div className="mt-2">
            <div className="card-subtitle">Proposed attendance ({entries.length} students)</div>
            <div className="table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}>
              <table className="data-table">
                <thead>
                  <tr><th scope="col">Register number</th><th scope="col">Status</th></tr>
                </thead>
                <tbody>
                  {entries.map((entry) => (
                    <tr key={entry.registerNumber}>
                      <td className="mono">{entry.registerNumber}</td>
                      <td><StatusBadge status={entry.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : null}
      <div className="mt-2">
        <SelectInput
          label="Decision"
          value={decision}
          onChange={(event) => setDecision(event.target.value)}
          options={[{ value: 'approve', label: 'Approve (grant one-time edit access to requesting faculty)' }, { value: 'reject', label: 'Reject request' }]}
        />
        <TextArea
          label="Remarks (optional)"
          rows={3}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Optional remarks for the audit trail"
        />
      </div>
    </Modal>
  );
};

const DetailModal = ({ open, record, onClose }) => {
  const toast = useToast();
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !record) return undefined;
    let cancelled = false;
    setDetail(null);
    setError('');
    setLoading(true);
    periodAttendanceApi
      .get(record.recordId)
      .then((res) => { if (!cancelled) setDetail(res.data); })
      .catch((err) => { if (!cancelled) setError(err.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, record]);

  const canPrint = detail && ['SUBMITTED', 'CORRECTED'].includes(detail.submissionStatus);

  const generatePdf = async () => {
    setWorking('generate');
    setError('');
    try {
      await periodAttendanceApi.generatePdf(record.recordId);
      toast.success('PDF generated', 'The attendance register PDF is ready to download.');
    } catch (err) {
      setError(err.message);
      toast.error('PDF generation failed', err.message);
    } finally {
      setWorking('');
    }
  };

  const downloadPdf = async () => {
    setWorking('download');
    setError('');
    try {
      const { fileName } = await periodAttendanceApi.downloadPdf(record.recordId);
      toast.success('Download started', `${fileName} was downloaded.`);
    } catch (err) {
      setError(err.message);
      toast.error('Download failed', err.message);
    } finally {
      setWorking('');
    }
  };

  const summary = detail?.attendanceSummary || {};
  const students = detail?.students || [];

  return (
    <Modal
      open={open}
      title="Period attendance details"
      size="wide"
      onClose={working ? () => {} : onClose}
      footer={(
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={Boolean(working)}>Close</button>
          {canPrint ? (
            <>
              <button type="button" className="btn btn-secondary" onClick={generatePdf} disabled={Boolean(working)}>
                {working === 'generate' ? <span className="spinner" /> : null}Generate PDF
              </button>
              <button type="button" className="btn btn-primary" onClick={downloadPdf} disabled={Boolean(working)}>
                {working === 'download' ? <span className="spinner" /> : <IconDownload size={15} />}Download PDF
              </button>
            </>
          ) : null}
        </>
      )}
    >
      {error ? <div className="mb-2"><Alert tone="error" title="Could not load details">{error}</Alert></div> : null}
      {loading ? <LoadingState label="Loading period details..." /> : null}
      {detail ? (
        <>
          <div className="form-grid">
            <div><div className="card-subtitle">Attendance Record ID</div><div className="mono">{detail.attendanceRecordId || detail.recordId}</div></div>
            <div><div className="card-subtitle">Day</div><div>{dayText(detail)}</div></div>
            <div><div className="card-subtitle">Date</div><div>{dateText(detail.attendanceDate)}</div></div>
            <div><div className="card-subtitle">Period Number</div><div>{detail.periodNumber || '-'}</div></div>
            <div><div className="card-subtitle">Staff Name</div><div>{detail.facultyName || '-'}</div></div>
            <div><div className="card-subtitle">Subject</div><div>{detail.subjectCode} - {detail.subjectName || '-'}</div></div>
            <div><div className="card-subtitle">Semester / Section</div><div>Sem {detail.semester} / Sec {detail.section}</div></div>
            <div><div className="card-subtitle">Submission Time</div><div>{stampText(detail.actualSubmissionTime)}</div></div>
            <div><div className="card-subtitle">Status</div><div><StatusBadge status={detail.submissionStatus} /></div></div>
            <div><div className="card-subtitle">Correction Status</div><div>{detail.correctionStatus || 'None'}</div></div>
          </div>

          <div className="mt-2">
            <Alert tone="info" title="Attendance summary">
              Total {summary.totalStudents || 0} | Present {summary.present || 0} | Absent {summary.absent || 0} | On Duty {summary.onDuty || 0} | {summary.percentage || 0}%
            </Alert>
          </div>

          <div className="table-wrap mt-2" style={{ maxHeight: 300, overflowY: 'auto' }}>
            <table className="data-table">
              <thead>
                <tr><th scope="col">S.No</th><th scope="col">Register Number</th><th scope="col">Student Name</th><th scope="col">Attendance Status</th></tr>
              </thead>
              <tbody>
                {students.length ? students.map((student, index) => (
                  <tr key={student.registerNumber}>
                    <td className="num">{index + 1}</td>
                    <td className="mono">{student.registerNumber}</td>
                    <td>{student.studentName}</td>
                    <td><StatusBadge status={student.status || 'unmarked'} /></td>
                  </tr>
                )) : (
                  <tr><td colSpan={4} className="card-subtitle">No student rows were saved for this period.</td></tr>
                )}
              </tbody>
            </table>
          </div>

          {(detail.audits || []).length ? (
            <div className="mt-2">
              <div className="card-subtitle">Audit / correction history</div>
              <ul>
                {detail.audits.map((audit, index) => (
                  <li key={`${audit.timestamp}-${index}`}>
                    {stampText(audit.timestamp)} - {audit.action} by {audit.actorName || audit.userName || audit.userId || '-'}
                    {audit.reason ? `: ${audit.reason}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
    </Modal>
  );
};

const ActionButton = ({ record, onMark, onCorrect, onApply }) => {
  if (record.submissionStatus === 'OPEN') {
    return <button type="button" className="btn btn-primary btn-sm" onClick={() => onMark(record)}>Mark attendance</button>;
  }
  if (record.submissionStatus === 'MISSED') {
    return <button type="button" className="btn btn-secondary btn-sm" onClick={() => onCorrect(record)}>Request correction</button>;
  }
  if (record.submissionStatus === 'CORRECTION_PENDING') {
    return <Badge tone="warning">Awaiting HOD</Badge>;
  }
  if (record.submissionStatus === 'CORRECTION_APPROVED') {
    return <button type="button" className="btn btn-primary btn-sm" onClick={() => onApply(record)}>Apply approved correction</button>;
  }
  if (record.submissionStatus === 'SUBMITTED' || record.submissionStatus === 'CORRECTED') {
    return (
      <div className="row-actions">
        <span className="card-subtitle">{stampText(record.actualSubmissionTime)}</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onCorrect(record)}>Request correction</button>
      </div>
    );
  }
  return <span className="card-subtitle">{record.submissionStatus === 'UPCOMING' ? 'Not started' : '-'}</span>;
};

export const StaffPeriodAttendancePage = () => {
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const deepOpened = useRef('');
  const [todayData, setTodayData] = useState(null);
  const [history, setHistory] = useState([]);
  const [reportRows, setReportRows] = useState([]);
  const [reportFilters, setReportFilters] = useState({ from: daysAgo(30), to: today(), status: '', subjectCode: '', semester: '', section: '', periodNumber: '' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modal, setModal] = useState(null);
  const [detailRecord, setDetailRecord] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [todayRes, historyRes, reportRes] = await Promise.all([
        periodAttendanceApi.today(),
        periodAttendanceApi.list({ limit: 40 }),
        periodAttendanceApi.list({ ...reportFilters, limit: 200 }),
      ]);
      setTodayData(todayRes.data);
      setHistory(historyRes.data || []);
      setReportRows(reportRes.data || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [reportFilters]);

  useEffect(() => { load(); }, [load]);

  const settings = todayData?.settings;
  const rows = todayData?.rows || [];
  const summary = todayData?.summary || {};
  const deepRecordId = searchParams.get('recordId');

  useEffect(() => {
    if (!deepRecordId || loading || deepOpened.current === deepRecordId) return;
    const record = [...rows, ...history].find((item) => String(item.recordId) === String(deepRecordId));
    if (!record) return;
    deepOpened.current = deepRecordId;
    setModal({ mode: record.submissionStatus === 'MISSED' ? 'correction' : 'submit', record });
    const next = new URLSearchParams(searchParams);
    next.delete('recordId');
    setSearchParams(next, { replace: true });
  }, [deepRecordId, history, loading, rows, searchParams, setSearchParams]);

  const openModal = (mode, record) => setModal({ mode, record });
  const closeModal = () => setModal(null);

  const exportMyReport = async (format) => {
    try {
      const { fileName } = await periodAttendanceApi.exportCsv(reportFilters, format);
      toast.success('Export ready', `${fileName} was downloaded.`);
    } catch (err) {
      toast.error('Export failed', err.message);
    }
  };

  const historyColumns = [
    { key: 'attendanceRecordId', header: 'Record ID', render: (row) => <span className="mono">{row.attendanceRecordId || row.recordId}</span> },
    { key: 'attendanceDate', header: 'Date', render: (row) => dateText(row.attendanceDate) },
    { key: 'day', header: 'Day', render: dayText },
    { key: 'subject', header: 'Subject', render: (row) => `${row.subjectCode} - ${row.subjectName || ''} | Sem ${row.semester} | Sec ${row.section}` },
    { key: 'period', header: 'Period', render: (row) => slotText(row) },
    { key: 'summary', header: 'Summary', render: (row) => summaryText(row.attendanceSummary) },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.submissionStatus} /> },
    { key: 'deadline', header: 'Submission time', render: (row) => row.actualSubmissionTime ? stampText(row.actualSubmissionTime) : deadlineText(row) },
    { key: 'action', header: 'Action', render: (row) => (
      <div className="row-actions">
        <ActionButton record={row} onMark={(item) => openModal('submit', item)} onCorrect={(item) => openModal('correction', item)} onApply={(item) => openModal('applyCorrection', item)} />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetailRecord(row)}>View</button>
      </div>
    ) },
  ];

  return (
    <>
      <PageHeader
        title="STAFF PERIOD ATTENDANCE"
        subtitle="Every scheduled period is tracked server-side. Mark attendance inside the window; missed periods need an HOD-approved correction."
        actions={(
          <>
            <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
              <IconRefresh size={16} />Refresh
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => exportMyReport('pdf')}><IconDownload size={16} />PDF</button>
            <button type="button" className="btn btn-secondary" onClick={() => exportMyReport('xlsx')}><IconDownload size={16} />Excel</button>
          </>
        )}
      />

      {error ? <div className="mb-2"><ErrorState title="Could not load period attendance" message={error} onRetry={load} /></div> : null}

      {loading ? <LoadingState label="Loading today's periods..." /> : (
        <>
          <div className="mb-2">
            <StatRow summary={summary} />
          </div>

          {settings ? (
            <div className="mb-2">
              <Alert tone="info" title={`Deadline rule for ${todayData?.date || today()}`}>
                The attendance window closes {Number(settings.submissionWindowMinutes) + Number(settings.graceMinutes)} minute(s) after each period ends.
                Reminders are sent {settings.reminderMinutes} minute(s) before class start and before the deadline.
                Server time: {stampText(todayData?.serverTime)} ({todayData?.timezone || 'Asia/Kolkata'}).
              </Alert>
            </div>
          ) : null}

          <Card>
            <CardHeader
              title="Today's periods"
              subtitle="Only periods that fall on the current day are listed. Cancelled classes are excluded."
              actions={<Badge tone="info">{rows.length} period(s)</Badge>}
            />
            <CardBody tight>
              <DataTable
                columns={[
                  { key: 'date', header: 'Date', render: (row) => dateText(row.attendanceDate) },
                  { key: 'day', header: 'Day', render: dayText },
                  { key: 'subject', header: 'Subject', render: (row) => `${row.subjectCode} | ${row.subjectName || ''}` },
                  { key: 'class', header: 'Class', render: (row) => `Sem ${row.semester} | Sec ${row.section} | P${row.periodNumber}` },
                  { key: 'time', header: 'Class time', render: (row) => `${timeText(row.scheduledStartTime)} - ${timeText(row.scheduledEndTime)}` },
                  { key: 'deadline', header: 'Deadline', render: (row) => deadlineText(row) },
                  { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.submissionStatus} /> },
                  { key: 'action', header: 'Action', render: (row) => (
                    <div className="row-actions">
                      <ActionButton record={row} onMark={(item) => openModal('submit', item)} onCorrect={(item) => openModal('correction', item)} onApply={(item) => openModal('applyCorrection', item)} />
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetailRecord(row)}>View</button>
                    </div>
                  ) },
                ]}
                rows={rows}
                keyField="recordId"
                emptyTitle="No periods scheduled today"
                emptyDescription="Your timetable has no active periods for today, or today's records have not been generated yet."
              />
            </CardBody>
          </Card>

          <div className="mt-2">
            <Card>
              <CardHeader
                title="My Attendance Reports"
                subtitle="View and download only your own submitted attendance records."
                actions={<Badge tone="info">{reportRows.length} record(s)</Badge>}
              />
              <CardBody>
                <div className="form-grid">
                  <TextInput label="From" type="date" value={reportFilters.from} onChange={(e) => setReportFilters((c) => ({ ...c, from: e.target.value }))} />
                  <TextInput label="To" type="date" value={reportFilters.to} onChange={(e) => setReportFilters((c) => ({ ...c, to: e.target.value }))} />
                  <SelectInput label="Status" value={reportFilters.status} onChange={(e) => setReportFilters((c) => ({ ...c, status: e.target.value }))} placeholder="All statuses" options={STATUS_OPTIONS} />
                  <SelectInput label="Semester" value={reportFilters.semester} onChange={(e) => setReportFilters((c) => ({ ...c, semester: e.target.value }))} placeholder="All semesters" options={SEMESTERS} />
                  <SelectInput label="Section" value={reportFilters.section} onChange={(e) => setReportFilters((c) => ({ ...c, section: e.target.value }))} placeholder="All sections" options={SECTIONS} />
                  <TextInput label="Subject code" value={reportFilters.subjectCode} onChange={(e) => setReportFilters((c) => ({ ...c, subjectCode: e.target.value }))} placeholder="e.g. CS301" />
                  <SelectInput label="Period" value={reportFilters.periodNumber} onChange={(e) => setReportFilters((c) => ({ ...c, periodNumber: e.target.value }))} placeholder="All periods" options={[1,2,3,4,5,6,7,8].map((p)=>({value:String(p),label:`Period ${p}`}))} />
                </div>
              </CardBody>
              <CardBody tight>
                <DataTable
                  columns={historyColumns}
                  rows={reportRows}
                  keyField="recordId"
                  emptyTitle="No attendance reports found"
                  emptyDescription="Submitted attendance records matching your filters will appear here."
                />
              </CardBody>
            </Card>
          </div>

          <div className="mt-2">
            <Card>
              <CardHeader
                title="Recent attendance history"
                subtitle="Your latest tracked periods across all statuses."
                actions={(
                  <button type="button" className="btn btn-ghost btn-sm" onClick={load} disabled={loading}>
                    <IconRefresh size={15} />Reload
                  </button>
                )}
              />
              <CardBody tight>
                <DataTable
                  columns={historyColumns}
                  rows={history}
                  keyField="recordId"
                  emptyTitle="No attendance records yet"
                  emptyDescription="Period records appear here once the timetable is saved and the day begins."
                />
              </CardBody>
            </Card>
          </div>
        </>
      )}

      <RosterModal
        open={Boolean(modal)}
        mode={modal?.mode || 'submit'}
        record={modal?.record || null}
        onClose={closeModal}
        onDone={load}
      />
      <DetailModal
        open={Boolean(detailRecord)}
        record={detailRecord}
        onClose={() => setDetailRecord(null)}
      />
    </>
  );
};

const MonitoringView = ({ title, subtitle, canConfigure, canReconcile }) => {
  const toast = useToast();
  const [filters, setFilters] = useState(() => ({
    from: daysAgo(14),
    to: today(),
    status: '',
    semester: '',
    section: '',
    subjectCode: '',
    subjectName: '',
    periodNumber: '',
    day: '',
    facultyId: '',
    notificationStatus: '',
    notificationStage: '',
    search: '',
    page: 1,
    limit: 25,
  }));
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [summary, setSummary] = useState({});
  const [notificationRows, setNotificationRows] = useState([]);
  const [notificationPagination, setNotificationPagination] = useState(null);
  const [notificationSummary, setNotificationSummary] = useState({});
  const [notificationPage, setNotificationPage] = useState(1);
  const [settings, setSettings] = useState(null);
  const [facultyOptions, setFacultyOptions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [decisionRecord, setDecisionRecord] = useState(null);
  const [detailRecord, setDetailRecord] = useState(null);
  const [working, setWorking] = useState(false);

  const updateFilter = (patch) => {
    setNotificationPage(1);
    setFilters((current) => ({ ...current, ...patch, page: 1 }));
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [res, notificationRes] = await Promise.all([
        periodAttendanceApi.list(filters),
        periodAttendanceApi.notifications({ ...filters, page: notificationPage }),
      ]);
      setRows(res.data || []);
      setPagination(res.pagination);
      setSettings(res.raw?.settings || null);
      setSummary(res.raw?.summary || {});
      setNotificationRows(notificationRes.data || []);
      setNotificationPagination(notificationRes.pagination || null);
      setNotificationSummary(notificationRes.raw?.summary || notificationRes.summary || {});
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [filters, notificationPage]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    let cancelled = false;
    facultyApi.list({ limit: 500 })
      .then((res) => { if (!cancelled) setFacultyOptions(res.data || []); })
      .catch(() => { if (!cancelled) setFacultyOptions([]); });
    return () => { cancelled = true; };
  }, []);

  const exportReport = async (format) => {
    try {
      const { fileName } = await periodAttendanceApi.exportCsv(filters, format);
      toast.success('Export ready', `${fileName} was downloaded.`);
    } catch (err) {
      toast.error('Export failed', err.message);
    }
  };

  const reconcile = async () => {
    setWorking(true);
    try {
      const res = await periodAttendanceApi.reconcile({ lookbackDays: settings?.lookbackDays });
      const data = res.data || {};
      toast.success(
        'Reconciliation complete',
        `${data.created || 0} new period(s), ${data.updated || 0} status update(s), ${data.missed || 0} missed.`
      );
      await load();
    } catch (err) {
      toast.error('Reconciliation failed', err.message);
    } finally {
      setWorking(false);
    }
  };

  const facultyLabel = (row) => row.facultyName || row.facultyId || '-';
  const actions = (
    <>
      <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
        <IconRefresh size={16} />Refresh
      </button>
      <button type="button" className="btn btn-secondary" onClick={() => exportReport('pdf')}><IconDownload size={16} />PDF</button>
      <button type="button" className="btn btn-secondary" onClick={() => exportReport('xlsx')}><IconDownload size={16} />Excel</button>
      <button type="button" className="btn btn-secondary" onClick={() => exportReport('csv')}><IconDownload size={16} />CSV</button>
      {canConfigure ? (
        <button type="button" className="btn btn-secondary" onClick={() => setSettingsOpen(true)}>
          <IconSettings size={16} />Deadline settings
        </button>
      ) : null}
      {canReconcile ? (
        <button type="button" className="btn btn-primary" onClick={reconcile} disabled={working}>
          {working ? <span className="spinner" /> : <IconShield size={16} />}Run reconciliation
        </button>
      ) : null}
    </>
  );

  return (
    <>
      <PageHeader title={title} subtitle={subtitle} actions={actions} />

      <Grid variant="stats">
        <StatCard label="Filtered periods" value={summary.total || 0} icon={<IconFilter size={18} />} tone="info" />
        <StatCard label="Open" value={summary.OPEN || 0} icon={<IconClock size={18} />} />
        <StatCard label="Submitted" value={summary.SUBMITTED || 0} icon={<IconCheck size={18} />} tone="success" />
        <StatCard label="Missed" value={summary.MISSED || 0} icon={<IconAlert size={18} />} tone="danger" />
        <StatCard label="Correction pending" value={summary.CORRECTION_PENDING || 0} icon={<IconShield size={18} />} tone="warning" />
      </Grid>

      <Card className="mt-2">
        <CardHeader title="Filters" subtitle="All filters run on the server and stay inside your department." actions={<button type="button" className="btn btn-ghost btn-sm" onClick={() => { setNotificationPage(1); setFilters({ from: daysAgo(14), to: today(), status: '', semester: '', section: '', subjectCode: '', subjectName: '', periodNumber: '', day: '', facultyId: '', notificationStatus: '', notificationStage: '', search: '', page: 1, limit: 25 }); }}>Reset</button>} />
        <CardBody>
          <div className="form-grid">
            <TextInput label="From" type="date" value={filters.from} onChange={(event) => updateFilter({ from: event.target.value })} />
            <TextInput label="To" type="date" value={filters.to} onChange={(event) => updateFilter({ to: event.target.value })} />
            <SelectInput label="Status" value={filters.status} onChange={(event) => updateFilter({ status: event.target.value })} placeholder="All statuses" options={STATUS_OPTIONS} />
            <SelectInput label="Faculty" value={filters.facultyId} onChange={(event) => updateFilter({ facultyId: event.target.value })} placeholder="All faculty"
              options={facultyOptions.map((item) => ({ value: item.facultyId, label: item.name || item.employeeId || item.facultyId }))} />
            <SelectInput label="Semester" value={filters.semester} onChange={(event) => updateFilter({ semester: event.target.value })} placeholder="All semesters" options={SEMESTERS} />
            <SelectInput label="Section" value={filters.section} onChange={(event) => updateFilter({ section: event.target.value })} placeholder="All sections" options={SECTIONS} />
            <SelectInput label="Day" value={filters.day} onChange={(event) => updateFilter({ day: event.target.value })} placeholder="All days" options={DAYS.map((day) => ({ value: day, label: day }))} />
            <SelectInput label="Period number" value={filters.periodNumber} onChange={(event) => updateFilter({ periodNumber: event.target.value })} placeholder="All periods" options={[1, 2, 3, 4, 5, 6, 7, 8].map((period) => ({ value: String(period), label: `Period ${period}` }))} />
            <SelectInput label="Notification" value={filters.notificationStatus} onChange={(event) => updateFilter({ notificationStatus: event.target.value })} placeholder="All notifications"
              options={[{ value: 'unread', label: 'Unread' }, { value: 'read', label: 'Read' }]} />
            <SelectInput label="Reminder stage" value={filters.notificationStage} onChange={(event) => updateFilter({ notificationStage: event.target.value })} placeholder="All stages"
              options={(settings?.notificationLeadTimes || [15, 5, 0]).map((stage) => ({ value: String(stage), label: stage === 0 ? 'Class start' : `${stage} min before` }))} />
            <TextInput label="Subject code" value={filters.subjectCode} onChange={(event) => updateFilter({ subjectCode: event.target.value })} placeholder="e.g. CS301" />
            <TextInput label="Subject name" value={filters.subjectName} onChange={(event) => updateFilter({ subjectName: event.target.value })} placeholder="e.g. Data Structures" />
            <div className="span-2">
              <SearchBar value={filters.search} onChange={(value) => updateFilter({ search: value })} placeholder="Search faculty, subject, day, record ID or status..." />
            </div>
          </div>
          {settings ? (
            <div className="mt-2">
              <Alert tone="info" title="Notification and deadline policy">
                Window: {settings.submissionWindowMinutes} min + {settings.graceMinutes} min grace after each period.
                Class reminders: {(settings.notificationLeadTimes || [15, 5, 0]).join(', ')} min before start
                ({settings.notificationsEnabled === false ? 'disabled' : 'enabled'}). Deadline reminder: {settings.reminderMinutes} min.
                Automatic reconciliation covers {settings.lookbackDays} day(s).
              </Alert>
            </div>
          ) : null}
        </CardBody>
      </Card>

      {error ? <div className="mt-2"><ErrorState title="Could not load faculty attendance" message={error} onRetry={load} /></div> : null}

      <div className="mt-2">
        <Card>
          <CardHeader
            title="Automatic period notifications"
            subtitle="Delivery history for scheduled 15/5/0-minute reminders and missed-deadline alerts."
            actions={<Badge tone="info">{notificationSummary.reminders || 0} reminder(s)</Badge>}
          />
          <CardBody tight>
            <DataTable
              columns={[
                { key: 'date', header: 'Date', render: (row) => dateText(row.notificationDate) },
                { key: 'faculty', header: 'Faculty', render: (row) => row.facultyName || row.facultyId || '-' },
                { key: 'subject', header: 'Subject', render: (row) => `${row.subjectCode || '-'} - ${row.subjectName || ''}` },
                { key: 'class', header: 'Sem / Sec', render: (row) => `Sem ${row.semester || '-'} | Sec ${row.section || '-'}` },
                { key: 'period', header: 'Period', render: (row) => `P${row.periodNumber || '-'}` },
                {
                  key: 'stage',
                  header: 'Reminder',
                  render: (row) => row.notificationStage === '0' || row.notificationStage === 0
                    ? 'Class start'
                    : row.notificationStage ? `${row.notificationStage} min before` : row.eventType || '-',
                },
                { key: 'sent', header: 'Sent at', render: (row) => stampText(row.sentAt || row.createdAt) },
                { key: 'delivery', header: 'Delivery', render: (row) => <Badge tone={row.notificationStatus === 'UNREAD' ? 'warning' : 'success'}>{row.notificationStatus}</Badge> },
                { key: 'attendance', header: 'Attendance', render: (row) => row.attendanceStatus ? <StatusBadge status={row.attendanceStatus} /> : '-' },
                {
                  key: 'action',
                  header: 'Action',
                  render: (row) => (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetailRecord({ recordId: row.recordId })}>
                      View period
                    </button>
                  ),
                },
              ]}
              rows={notificationRows}
              keyField="notificationId"
              emptyTitle="No automatic notifications yet"
              emptyDescription="Reminders appear here after the scheduler reaches a configured stage."
            />
            {notificationPagination?.totalPages > 1 ? (
              <div className="mt-2">
                <Pagination pagination={notificationPagination} onPageChange={setNotificationPage} />
              </div>
            ) : null}
          </CardBody>
        </Card>
      </div>

      <div className="mt-2">
        <Card>
          <CardHeader
            title="Period attendance records"
            subtitle="Submitted, open and missed periods across the filtered range."
            actions={<Badge tone="info">{pagination?.total || 0} record(s)</Badge>}
          />
          <CardBody tight>
            {loading ? <LoadingState label="Loading period attendance..." /> : (
              <>
                <DataTable
                  columns={[
                    { key: 'recordId', header: 'Record ID', render: (row) => <span className="mono">{row.attendanceRecordId || row.recordId}</span> },
                    { key: 'date', header: 'Date', render: (row) => dateText(row.attendanceDate) },
                    { key: 'day', header: 'Day', render: dayText },
                    { key: 'period', header: 'Period', render: (row) => `P${row.periodNumber || '-'}` },
                    { key: 'faculty', header: 'Staff Name', render: facultyLabel },
                    { key: 'subject', header: 'Subject', render: (row) => `${row.subjectCode} - ${row.subjectName || ''}` },
                    { key: 'class', header: 'Sem / Sec', render: (row) => `Sem ${row.semester} | Sec ${row.section}` },
                    { key: 'summary', header: 'Summary', render: (row) => summaryText(row.attendanceSummary) },
                    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.submissionStatus} /> },
                    { key: 'correction', header: 'Correction', render: (row) => row.correctionStatus || (row.correctionReason ? 'Requested' : 'None') },
                    {
                      key: 'evidence',
                      header: 'Submission time',
                      render: (row) => row.actualSubmissionTime
                        ? stampText(row.actualSubmissionTime)
                        : row.missedTimestamp ? `Missed ${stampText(row.missedTimestamp)}` : '-',
                    },
                    {
                      key: 'action',
                      header: 'Action',
                      render: (row) => (
                        <div className="row-actions">
                          {row.submissionStatus === 'CORRECTION_PENDING' ? (
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDecisionRecord(row)}>Review</button>
                          ) : null}
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetailRecord(row)}>View</button>
                        </div>
                      ),
                    },
                  ]}
                  rows={rows}
                  keyField="recordId"
                  emptyTitle="No period attendance found"
                  emptyDescription="Try widening the date range or clearing the filters."
                />
                <div style={{ padding: '0 16px 16px' }}>
                  <Pagination pagination={pagination} onPageChange={(page) => setFilters((current) => ({ ...current, page }))} />
                </div>
              </>
            )}
          </CardBody>
        </Card>
      </div>

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSaved={load}
      />
      <DecisionModal
        open={Boolean(decisionRecord)}
        record={decisionRecord}
        onClose={() => setDecisionRecord(null)}
        onDone={load}
      />
      <DetailModal
        open={Boolean(detailRecord)}
        record={detailRecord}
        onClose={() => setDetailRecord(null)}
      />
    </>
  );
};

export const HodPeriodAttendancePage = () => (
  <MonitoringView
    title="FACULTY ATTENDANCE MONITORING"
    subtitle="Track every faculty period, spot missed deadlines and approve or reject correction requests."
    canConfigure
    canReconcile={false}
  />
);

export const AdminPeriodAttendancePage = () => (
  <MonitoringView
    title="STAFF ATTENDANCE DEADLINE MANAGEMENT"
    subtitle="Configure deadline rules, reconcile missed periods and export department-wide attendance evidence."
    canConfigure
    canReconcile
  />
);
