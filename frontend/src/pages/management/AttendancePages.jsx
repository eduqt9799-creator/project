import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { announcementsApi, attendanceApi, departmentsApi, subjectsApi, timetableApi } from '../../services/api';
import {
  Alert, Badge, Card, CardBody, CardHeader, ConfirmDialog, DataTable, EmptyState, ErrorState,
  Grid, LoadingState, Modal, PageHeader, Pagination, SearchBar, SelectInput, StatCard, StatusBadge,
  TextArea, TextInput, useToast,
} from '../../components/ui';
import { IconCheck, IconClock, IconFilter, IconRefresh, IconX } from '../../components/Icons';
import { SEMESTERS } from '../student/index';

const today = () => new Date().toISOString().slice(0, 10);
const DAY_OPTIONS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const dmyDate = (value) => {
  if (!value) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  return match ? `${match[3]}-${match[2]}-${match[1]}` : String(value);
};
const dayOf = (row) => {
  if (row.day) return row.day;
  const text = String(row.date || row.attendanceDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '—';
  const date = new Date(`${text}T12:00:00+05:30`);
  return Number.isNaN(date.getTime()) ? '—' : DAY_OPTIONS[date.getDay() === 0 ? 6 : date.getDay() - 1] || '—';
};
const stampOf = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
};

/** Every status a register may carry — Present / Absent / On Duty. */
const STATUS_OPTIONS = [
  { value: 'present', label: 'Present' },
  { value: 'absent', label: 'Absent' },
  { value: 'on_duty', label: 'On Duty' },
];

/* ---------------------------------------------------------- marking screen */

/**
 * Faculty attendance marking screen.
 * Semester -> Subject -> Date -> Section/Period/Time are chosen here; the
 * department always comes from the authenticated faculty account. Students are
 * listed in register-number order and marked Present / Absent / On Duty.
 * Choosing a period saves a timed session whose PDF is generated in Drive and
 * pushed to the HOD & admin portals.
 */
export const MarkAttendancePage = () => {
  const { user, departmentName } = useAuth();
  const toast = useToast();

  const [semester, setSemester] = useState('');
  const [subjectCode, setSubjectCode] = useState('');
  const [date, setDate] = useState(today());
  const [section, setSection] = useState('A');
  const [periodNumber, setPeriodNumber] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [periodOptions, setPeriodOptions] = useState([]);
  const [subjects, setSubjects] = useState([]);
  const [roster, setRoster] = useState(null);
  const [marks, setMarks] = useState({});
  const [loadingSubjects, setLoadingSubjects] = useState(false);
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);

  useEffect(() => {
    if (!semester) { setSubjects([]); return; }
    setLoadingSubjects(true);
    setError('');
    subjectsApi.lookup({ semester, limit: 200 })
      .then((res) => setSubjects(res.data || []))
      .catch((err) => setError(err.message))
      .finally(() => setLoadingSubjects(false));
  }, [semester]);

  // Periods (with their timetable times) for the chosen semester + section, so
  // selecting a period prefills the class window stored on the record.
  useEffect(() => {
    if (!semester) { setPeriodOptions([]); return; }
    timetableApi.grid({ semester, section: section || 'A' })
      .then((res) => setPeriodOptions(res.data?.periods || []))
      .catch(() => setPeriodOptions([]));
  }, [semester, section]);

  const onPeriodChange = (value) => {
    setPeriodNumber(value);
    const match = periodOptions.find((p) => String(p.periodNumber) === value);
    if (match) {
      if (match.startTime) setStartTime(match.startTime);
      if (match.endTime) setEndTime(match.endTime);
    }
  };

  const loadRoster = useCallback(async () => {
    if (!semester || !subjectCode || !date) { setRoster(null); return; }
    setLoadingRoster(true);
    setError('');
    try {
      const params = { semester, subjectCode, date };
      if (section) params.section = section;
      if (periodNumber) params.periodNumber = periodNumber;
      const res = await attendanceApi.roster(params);
      setRoster(res.data);
      const next = {};
      (res.data.students || []).forEach((s) => { next[s.registerNumber] = s.status || ''; });
      setMarks(next);
    } catch (err) {
      setRoster(null);
      setError(err.message);
    } finally {
      setLoadingRoster(false);
    }
  }, [semester, subjectCode, date, section, periodNumber]);

  useEffect(() => { loadRoster(); }, [loadRoster]);

  const setAll = (status) => {
    const next = {};
    Object.keys(marks).forEach((reg) => { next[reg] = status; });
    setMarks(next);
  };

  const counts = useMemo(() => {
    const values = Object.values(marks).filter(Boolean);
    return {
      present: values.filter((v) => v === 'present').length,
      absent: values.filter((v) => v === 'absent').length,
      onDuty: values.filter((v) => v === 'on_duty').length,
      pending: Object.values(marks).filter((v) => !v).length,
      total: Object.keys(marks).length,
    };
  }, [marks]);

  const noAllocations = user.role === 'faculty' && !loadingSubjects && semester && subjects.length === 0;

  // Called when the faculty presses "Submit attendance" — shows a confirmation
  // dialog first, then calls the actual submit after the faculty confirms.
  const requestSubmit = () => {
    if (counts.pending > 0) return;
    setConfirmOpen(true);
  };

  const submit = async (override = false, reason = '') => {
    setConfirmOpen(false);
    setSubmitting(true);
    setError('');
    try {
      const payload = {
        semester: Number(semester),
        subjectCode,
        date,
        section: section || 'A',
        startTime: startTime || undefined,
        endTime: endTime || undefined,
        overrideCutoff: override,
        reason,
        departmentId: roster?.subject?.departmentId,
        students: Object.entries(marks).map(([registerNumber, status]) => ({ registerNumber, status })),
      };
      // A period saves a timed session (PDF auto-generated, sent to HOD/admin);
      // without one the flat register is kept for backwards compatibility.
      const useSession = Boolean(periodNumber);
      const res = useSession
        ? await attendanceApi.createSession({ ...payload, periodNumber: Number(periodNumber) })
        : await attendanceApi.submit(payload);
      const pdf = res.data?.pdf;
      toast.success(
        'Attendance submitted',
        useSession
          ? `${res.message || 'Session saved'}${pdf ? ` · PDF ${pdf.reused ? 'reused' : 'generated'} (${pdf.fileName || 'register'})` : ''} · HOD & admins notified.`
          : (res.message || 'Attendance saved successfully.')
      );
      setReopenOpen(false);
      setReopenReason('');
      await loadRoster();
    } catch (err) {
      setError(err.message);
      if (err.status === 403) toast.warning('Cannot save attendance', err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const closed = roster?.submissionClosed;
  // Only HOD/admin may reopen after the deadline — faculty edit freely until
  // 5:00 PM IST the day after the class, then the register locks for them.
  const canOverride = user.role === 'hod' || user.role === 'admin';

  return (
    <>
      <PageHeader
        title="Attendance"
        subtitle={`Department: ${roster?.subject?.departmentName || departmentName || 'your department'} (from your account)`}
        actions={<button type="button" className="btn btn-secondary" onClick={loadRoster}><IconRefresh size={16} />Refresh roster</button>}
      />

      <Card>
        <CardHeader title="Session details" subtitle="Select semester, subject, date, section and period — students load in register-number order" />
        <CardBody>
          {error ? <div className="mb-2"><Alert tone="error" title="Could not complete the request">{error}</Alert></div> : null}
          <div className="form-grid">
            <SelectInput label="Semester" required value={semester} onChange={(e) => { setSemester(e.target.value); setSubjectCode(''); setPeriodNumber(''); setStartTime(''); setEndTime(''); }}
              placeholder="Select semester" options={SEMESTERS} />
            <SelectInput label="Subject" required value={subjectCode} onChange={(e) => setSubjectCode(e.target.value)}
              placeholder={semester ? 'Select subject' : 'Select a semester first'}
              options={subjects.map((s) => ({ value: s.subjectCode, label: `${s.subjectCode} · ${s.subjectName}` }))}
              disabled={!semester || loadingSubjects} />
            <TextInput label="Date" type="date" required value={date} onChange={(e) => setDate(e.target.value)} max={today()} />
            <TextInput label="Section" value={section} onChange={(e) => setSection(e.target.value)} hint="Defaults to A" />
            <SelectInput label="Period" value={periodNumber} onChange={(e) => onPeriodChange(e.target.value)}
              placeholder="No period (quick register)"
              options={periodOptions.map((p) => ({
                value: String(p.periodNumber),
                label: p.startTime ? `Period ${p.periodNumber} · ${p.startTime} - ${p.endTime}` : `Period ${p.periodNumber}`,
              }))}
              hint="Choosing a period records the class time and generates a PDF" />
            <TextInput label="Start time" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
            <TextInput label="End time" type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
          </div>
          {roster?.session ? (
            <div className="mt-2">
              <Alert tone="info" title={`Session recorded · Period ${roster.session.periodNumber}`}>
                {roster.session.startTime ? `${roster.session.startTime} - ${roster.session.endTime} · ` : ''}
                {roster.session.presentCount} present · {roster.session.absentCount} absent · {roster.session.odCount} on duty
                {roster.session.verifiedByName ? ` · verified by ${roster.session.verifiedByName}` : ''}
              </Alert>
            </div>
          ) : null}
          {noAllocations ? (
            <div className="mt-2">
              <Alert tone="warning" title={`No subjects allocated for Semester ${semester}`}>
                You have not been allocated any subjects for Semester {semester} yet.
                Please ask your HOD to create a subject allocation for you before you can mark attendance.
              </Alert>
            </div>
          ) : null}
          {roster?.alreadySubmitted && !closed ? (
            <div className="mt-2">
              <Alert tone="warning" title="Attendance already submitted">
                {counts.total} student record(s) already exist for {subjectCode} on {date}. Submitting again will update them and the change is logged.
              </Alert>
            </div>
          ) : null}
          {closed ? (
            <div className="mt-2">
              <Alert tone="error" title={canOverride ? 'Faculty editing closed' : 'Editing closed'}>
                {roster?.cutoffMessage || 'Faculty editing closed at 5:00 PM IST on the day after the class.'}
                {canOverride ? ' As an authorised approver you may reopen the session — every reopen is logged with your name, the time and the reason.' : ''}
              </Alert>
            </div>
          ) : null}
        </CardBody>
      </Card>

      <div className="mt-2">
        <Card>
          <CardHeader title="Student register" subtitle={roster ? `${roster.subject.subjectCode} · ${roster.subject.subjectName} · Sem ${roster.subject.semester} · ordered by register number` : 'Choose a session above'} />
          {roster ? (
            <div className="mark-all-row">
              <button type="button" className="btn btn-success btn-sm" onClick={() => setAll('present')}><IconCheck size={15} />Mark all present</button>
              <button type="button" className="btn btn-danger btn-sm" onClick={() => setAll('absent')}><IconX size={15} />Mark all absent</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAll('on_duty')}>Mark all on duty</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMarks({})}>Reset</button>
              <span className="summary">
                {counts.present} present · {counts.absent} absent · {counts.onDuty} on duty · {counts.pending} unmarked
              </span>
              {closed && canOverride ? (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setReopenOpen(true)} disabled={submitting}>
                  <IconClock size={15} />Reopen &amp; submit
                </button>
              ) : closed ? (
                <button type="button" className="btn btn-secondary btn-sm" disabled>
                  <IconClock size={15} />Editing closed
                </button>
              ) : (
                <button type="button" className="btn btn-primary btn-sm" onClick={requestSubmit} disabled={submitting || counts.pending > 0}>
                  {submitting ? <span className="spinner" /> : null}Save &amp; Submit to HOD
                </button>
              )}
            </div>
          ) : null}
          <CardBody tight>
            {loadingRoster ? <LoadingState label="Loading students..." />
              : !roster ? <EmptyState title="No attendance records available." description="Select a semester, subject and date to load the authorised student list." />
              : roster.students.length === 0 ? <EmptyState title="No student records available." description="No active students are registered for this semester in your department." />
              : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">#</th>
                        <th scope="col">Register Number</th>
                        <th scope="col">Student Name</th>
                        <th scope="col">Attendance Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {roster.students.map((student, index) => (
                        <tr key={student.registerNumber}>
                          <td className="num">{index + 1}</td>
                          <td><span className="mono strong">{student.registerNumber}</span></td>
                          <td>{student.name}</td>
                          <td>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                              {STATUS_OPTIONS.map((option) => (
                                <label key={option.value} className={`checkbox-row ${marks[student.registerNumber] === option.value ? 'checked' : ''}`}>
                                  <input
                                    type="radio"
                                    name={`att-${student.registerNumber}`}
                                    checked={marks[student.registerNumber] === option.value}
                                    onChange={() => setMarks((prev) => ({ ...prev, [student.registerNumber]: option.value }))}
                                  />
                                  <span>{option.label}</span>
                                </label>
                              ))}
                              {!marks[student.registerNumber] ? <span className="badge badge-warning">Unmarked</span> : null}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </CardBody>
        </Card>
      </div>

      <Modal
        open={reopenOpen}
        title="Reopen attendance session"
        size="narrow"
        onClose={() => setReopenOpen(false)}
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setReopenOpen(false)} disabled={submitting}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={() => submit(true, reopenReason)} disabled={submitting || reopenReason.trim().length < 3}>
              {submitting ? <span className="spinner" /> : null}Reopen &amp; submit
            </button>
          </>
        )}
      >
        <Alert tone="warning" title="This action is audited">
          {roster?.cutoffMessage || `The faculty edit window for ${subjectCode} on ${date} has closed.`}
          Your name, role, the timestamp and the reason below will be recorded.
        </Alert>
        <div className="mt-2">
          <TextArea label="Reason for reopening" required value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} placeholder="Explain why this session is being reopened" />
        </div>
      </Modal>

      {/* ── Submission confirmation ───────────────────────────────── */}
      <Modal
        open={confirmOpen}
        title="Confirm attendance submission"
        size="narrow"
        onClose={() => setConfirmOpen(false)}
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setConfirmOpen(false)}>Review again</button>
            <button type="button" className="btn btn-primary" onClick={() => submit(false)}>
              Yes, submit
            </button>
          </>
        )}
      >
        <p>
          You are submitting attendance for <strong>{subjectCode}</strong> on{' '}
          <strong>{date}</strong>, Period {periodNumber}
          {section ? ` · Section ${section}` : ''}.
        </p>
        <p style={{ marginTop: 8 }}>
          <strong>{counts.present}</strong> present · <strong>{counts.absent}</strong> absent
          {counts.late > 0 ? ` · ${counts.late} late` : ''}.
        </p>
        <Alert tone="info" title="This cannot be undone after the 2-day edit window">
          Faculty edits close at 5:00 PM IST on the second calendar day after today.
          After that, only the HOD or an admin can reopen this session.
        </Alert>
      </Modal>
    </>
  );
};

/* --------------------------------------------------------------- history */

export const AttendanceHistoryPage = ({ canReopen = false }) => {
  const { isAdmin } = useAuth();
  const toast = useToast();
  const departments = useDepartmentOptionsLocal(isAdmin);

  const [params, setParams] = useState({ page: 1, limit: 25, date: '', startDate: '', endDate: '', semester: '', subjectCode: '', registerNumber: '', status: '' });
  const [state, setState] = useState({ loading: true, error: '', rows: [], pagination: null });
  const [sessions, setSessions] = useState({ loading: true, error: '', rows: [] });
  const [subjects, setSubjects] = useState([]);
  const [editing, setEditing] = useState(null);
  const [status, setStatus] = useState('present');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const res = await attendanceApi.history(params);
      setState({ loading: false, error: '', rows: res.data || [], pagination: res.pagination || null });
    } catch (error) {
      setState({ loading: false, error: error.message, rows: [], pagination: null });
    }
  }, [params]);

  const loadSessions = useCallback(async () => {
    setSessions((s) => ({ ...s, loading: true, error: '' }));
    try {
      const res = await attendanceApi.sessions({ limit: 20 });
      setSessions({ loading: false, error: '', rows: res.data || [] });
    } catch (error) {
      setSessions({ loading: false, error: error.message, rows: [] });
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadSessions(); }, [loadSessions]);

  useEffect(() => {
    if (!params.semester) { setSubjects([]); return; }
    subjectsApi.lookup({ semester: params.semester }).then((res) => setSubjects(res.data || [])).catch(() => setSubjects([]));
  }, [params.semester]);

  const setParam = (key, value) => setParams((p) => ({ ...p, [key]: value, page: 1 }));

  const saveCorrection = async () => {
    setSaving(true);
    try {
      await attendanceApi.update(editing.attendanceId, { status, reason });
      toast.success('Attendance updated', 'The correction was logged with your name and reason.');
      setEditing(null);
      setReason('');
      load();
    } catch (error) {
      toast.error('Could not update attendance', error.message);
    } finally {
      setSaving(false);
    }
  };

  const counts = useMemo(() => {
    const present = state.rows.filter((r) => String(r.status).toLowerCase() === 'present').length;
    const absent = state.rows.filter((r) => String(r.status).toLowerCase() === 'absent').length;
    const onDuty = state.rows.filter((r) => String(r.status).toLowerCase() === 'on_duty').length;
    return { present, absent, onDuty };
  }, [state.rows]);

  const downloadPdf = async (row) => {
    try {
      if (!row.hasPdf) {
        toast.info('Generating PDF', 'The attendance register is being rendered — this can take a moment.');
        await attendanceApi.generatePdf(row.sessionId);
      }
      const { fileName } = await attendanceApi.downloadPdf(row.sessionId);
      toast.success('PDF downloaded', fileName);
      loadSessions();
    } catch (error) {
      toast.error('Could not download the PDF', error.message);
    }
  };

  const verifySession = async (row) => {
    try {
      await attendanceApi.verifySession(row.sessionId);
      toast.success('Session verified', `${row.subjectCode} · ${row.date}`);
      loadSessions();
    } catch (error) {
      toast.error('Could not verify the session', error.message);
    }
  };

  return (
    <>
      <PageHeader title="Attendance History" subtitle="Filterable history of every authorised attendance record." actions={<button type="button" className="btn btn-secondary" onClick={() => { load(); loadSessions(); }}><IconRefresh size={16} />Refresh</button>} />
      <Grid>
        <StatCard label="Records on this page" value={state.rows.length} icon={<IconFilter size={20} />} />
        <StatCard label="Present" value={counts.present} tone="success" icon={<IconCheck size={20} />} />
        <StatCard label="Absent" value={counts.absent} tone="danger" icon={<IconX size={20} />} />
        <StatCard label="On duty" value={counts.onDuty} tone="warning" icon={<IconClock size={20} />} />
        <StatCard label="Total matching filters" value={state.pagination?.total ?? 0} icon={<IconClock size={20} />} />
      </Grid>
      <div className="mt-2">
        <Card>
          <CardHeader title="Filters" />
          <CardBody>
            <div className="filterbar">
              <div style={{ minWidth: 200 }}><SearchBar value={params.registerNumber || ''} onChange={(v) => setParam('registerNumber', v)} placeholder="Register number or student name" /></div>
              <TextInput label="Date" type="date" value={params.date || ''} onChange={(e) => setParam('date', e.target.value)} />
              <TextInput label="From" type="date" value={params.startDate || ''} onChange={(e) => setParam('startDate', e.target.value)} />
              <TextInput label="To" type="date" value={params.endDate || ''} onChange={(e) => setParam('endDate', e.target.value)} />
              <SelectInput label="Semester" value={params.semester || ''} onChange={(e) => setParam('semester', e.target.value)} placeholder="All semesters" options={SEMESTERS} />
              <SelectInput label="Subject" value={params.subjectCode || ''} onChange={(e) => setParam('subjectCode', e.target.value)} placeholder="All subjects"
                options={subjects.map((s) => ({ value: s.subjectCode, label: `${s.subjectCode} · ${s.subjectName}` }))} />
              <SelectInput label="Status" value={params.status || ''} onChange={(e) => setParam('status', e.target.value)} placeholder="All statuses"
                options={STATUS_OPTIONS} />
              {isAdmin ? (
                <SelectInput label="Department" value={params.departmentId || ''} onChange={(e) => setParam('departmentId', e.target.value)} placeholder="All departments"
                  options={departments.map((d) => ({ value: d.departmentId, label: d.departmentName }))} />
              ) : null}
              <button type="button" className="btn btn-secondary" onClick={() => setParams({ page: 1, limit: 25, date: '', startDate: '', endDate: '', semester: '', subjectCode: '', registerNumber: '', status: '' })}>Clear</button>
            </div>
          </CardBody>
        </Card>
      </div>
      <div className="mt-2">
        <Card>
          <CardHeader title="Attendance records" subtitle="Sorted by date (newest first) then register number" />
          <CardBody tight>
            {state.loading ? <LoadingState label="Loading attendance..." />
              : state.error ? <ErrorState message={state.error} onRetry={load} />
              : (
                <DataTable
                  rows={state.rows}
                  keyField="attendanceId"
                  emptyTitle="No attendance records available."
                  columns={[
                    { key: 'attendanceRecordId', header: 'Record ID', render: (r) => <span className="mono">{r.attendanceRecordId || r.attendanceSessionId || '—'}</span> },
                    { key: 'date', header: 'Date', render: (r) => dmyDate(r.date) },
                    { key: 'day', header: 'Day', render: dayOf },
                    { key: 'registerNumber', header: 'Register Number', render: (r) => <span className="mono strong">{r.registerNumber}</span> },
                    { key: 'studentName', header: 'Student' },
                    { key: 'subjectCode', header: 'Subject', render: (r) => <span className="mono">{r.subjectCode}</span> },
                    { key: 'subjectName', header: 'Subject Name' },
                    { key: 'semester', header: 'Semester', className: 'num' },
                    { key: 'section', header: 'Section' },
                    { key: 'periodNumber', header: 'Period', className: 'num', render: (r) => (r.periodNumber ? `P${r.periodNumber}` : '—') },
                    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
                    { key: 'facultyName', header: 'Staff Name' },
                    { key: 'submissionTime', header: 'Submission Time', render: (r) => stampOf(r.submissionTime || r.updatedAt) },
                    ...(isAdmin ? [{ key: 'departmentName', header: 'Department' }] : []),
                    ...(canReopen ? [{
                      key: '__actions',
                      header: 'Actions',
                      className: 'actions',
                      render: (r) => (
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setEditing(r); setStatus(r.status); setReason(''); }}>
                          Correct
                        </button>
                      ),
                    }] : []),
                  ]}
                />
              )}
          </CardBody>
          <Pagination pagination={state.pagination} onPageChange={(page) => setParams((p) => ({ ...p, page }))} />
        </Card>
      </div>

      <div className="mt-2">
        <Card>
          <CardHeader
            title="Period sessions & PDFs"
            subtitle="Registers saved with class time — each PDF is stored in Google Drive and shared with the HOD & admin"
            actions={<button type="button" className="btn btn-secondary btn-sm" onClick={loadSessions}><IconRefresh size={15} />Refresh</button>}
          />
          <CardBody tight>
            {sessions.loading ? <LoadingState label="Loading sessions..." />
              : sessions.error ? <ErrorState message={sessions.error} onRetry={loadSessions} />
              : (
                <DataTable
                  rows={sessions.rows}
                  keyField="sessionId"
                  emptyTitle="No period sessions yet."
                  emptyDescription="Mark attendance with a period chosen on the Attendance page to create a timed session with a PDF."
                  columns={[
                    { key: 'attendanceRecordId', header: 'Record ID', render: (r) => <span className="mono">{r.attendanceRecordId || r.sessionId}</span> },
                    { key: 'date', header: 'Date', render: (r) => dmyDate(r.date) },
                    { key: 'day', header: 'Day', render: dayOf },
                    { key: 'subjectCode', header: 'Subject', render: (r) => <span className="mono strong">{r.subjectCode}</span> },
                    { key: 'subjectName', header: 'Subject Name' },
                    { key: 'section', header: 'Section' },
                    { key: 'periodNumber', header: 'Period', className: 'num' },
                    { key: 'time', header: 'Class Time', render: (r) => (r.startTime ? `${r.startTime} - ${r.endTime}` : '—') },
                    { key: 'counts', header: 'P / A / OD', render: (r) => `${Number(r.presentCount || 0)} / ${Number(r.absentCount || 0)} / ${Number(r.odCount || 0)}` },
                    { key: 'facultyName', header: 'Staff Name' },
                    { key: 'submissionTime', header: 'Submission Time', render: (r) => stampOf(r.submissionTime || r.updatedAt) },
                    {
                      key: 'verifiedAt',
                      header: 'Verified',
                      render: (r) => (r.verifiedAt ? <Badge tone="success">Verified{r.verifiedByName ? ` · ${r.verifiedByName}` : ''}</Badge> : <Badge tone="warning">Pending</Badge>),
                    },
                    {
                      key: 'hasPdf',
                      header: 'PDF',
                      render: (r) => (r.hasPdf ? <Badge tone="info">v{Number(r.pdfVersion || 1)}</Badge> : <Badge tone="neutral">Not generated</Badge>),
                    },
                    {
                      key: '__actions',
                      header: 'Actions',
                      className: 'actions',
                      render: (r) => (
                        <span className="row" style={{ gap: 6 }}>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadPdf(r)}>
                            {r.hasPdf ? 'Download PDF' : 'Generate & download'}
                          </button>
                          {canReopen && !r.verifiedAt ? (
                            <button type="button" className="btn btn-primary btn-sm" onClick={() => verifySession(r)}>Verify</button>
                          ) : null}
                        </span>
                      ),
                    },
                  ]}
                />
              )}
          </CardBody>
        </Card>
      </div>

      <Modal
        open={Boolean(editing)}
        title="Correct attendance record"
        size="narrow"
        onClose={() => setEditing(null)}
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setEditing(null)} disabled={saving}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={saveCorrection} disabled={saving || reason.trim().length < 3}>
              {saving ? <span className="spinner" /> : null}Save correction
            </button>
          </>
        )}
      >
        {editing ? (
          <>
            <Alert tone="info" title="Audited change">
              {editing.registerNumber} · {editing.subjectCode} · {editing.date} — currently marked <strong>{editing.status}</strong>.
              Your name, role, time and reason are recorded.
            </Alert>
            <div className="mt-2">
              <SelectInput label="Corrected status" required value={status} onChange={(e) => setStatus(e.target.value)}
                options={STATUS_OPTIONS} />
              <TextArea label="Reason" required value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this record being corrected?" />
            </div>
          </>
        ) : null}
      </Modal>
    </>
  );
};

const useDepartmentOptionsLocal = (enabled) => {
  const [departments, setDepartments] = useState([]);
  useEffect(() => {
    if (!enabled) return;
    departmentsApi.list().then((res) => setDepartments(res.data || [])).catch(() => setDepartments([]));
  }, [enabled]);
  return departments;
};

/* --------------------------------------------------------- announcements */

export const AnnouncementsPage = () => {
  const { user, isAdmin, departmentName } = useAuth();
  const toast = useToast();
  const departments = useDepartmentOptionsLocal(isAdmin);

  const [params, setParams] = useState({ search: '', category: '', priority: '' });
  const [state, setState] = useState({ loading: true, error: '', rows: [] });
  const [editing, setEditing] = useState(null);
  const [values, setValues] = useState({});
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(null);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const res = await announcementsApi.list(params);
      setState({ loading: false, error: '', rows: res.data || [] });
    } catch (error) {
      setState({ loading: false, error: error.message, rows: [] });
    }
  }, [params]);

  useEffect(() => { load(); }, [load]);

  const canCreate = ['admin', 'hod', 'faculty'].includes(user.role);

  const submit = async (event) => {
    event.preventDefault();
    const nextErrors = {};
    if (!values.title || values.title.trim().length < 3) nextErrors.title = 'Enter at least 3 characters';
    if (!values.description || values.description.trim().length < 3) nextErrors.description = 'Enter at least 3 characters';
    if (!values.category || values.category.trim().length < 2) nextErrors.category = 'Enter a category';
    if (!['low', 'medium', 'high'].includes(values.priority)) nextErrors.priority = 'Choose a priority';
    if (!values.publishDate || !/^\d{4}-\d{2}-\d{2}$/.test(values.publishDate)) nextErrors.publishDate = 'Use YYYY-MM-DD';
    if (user.role === 'faculty' && !['faculty', 'all'].includes(values.targetRole)) nextErrors.targetRole = 'Faculty may target faculty or all';
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) return;

    setSaving(true);
    try {
      const payload = { ...values };
      if (isAdmin && values.departmentId) payload.departmentId = values.departmentId;
      if (editing === 'new') {
        await announcementsApi.create(payload);
        toast.success('Announcement published');
      } else {
        await announcementsApi.update(editing.announcementId, payload);
        toast.success('Announcement updated');
      }
      setEditing(null);
      load();
    } catch (error) {
      if (error.fieldErrors) setErrors(error.fieldErrors);
      toast.error('Could not save announcement', error.message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setSaving(true);
    try {
      await announcementsApi.remove(deleting.announcementId);
      toast.success('Announcement removed');
      setDeleting(null);
      load();
    } catch (error) {
      toast.error('Could not remove announcement', error.message);
    } finally {
      setSaving(false);
    }
  };

  const setParam = (key, value) => setParams((p) => ({ ...p, [key]: value }));

  return (
    <>
      <PageHeader
        title="Announcements"
        subtitle={isAdmin ? 'Publish global or department notices.' : `Notices for ${departmentName || 'your department'}.`}
        actions={canCreate ? (
          <button type="button" className="btn btn-primary" onClick={() => { setEditing('new'); setValues({ publishDate: today(), priority: 'medium', targetRole: 'all', category: 'General' }); setErrors({}); }}>
            New announcement
          </button>
        ) : null}
      />
      <Card>
        <CardHeader title="Announcements" actions={(
          <div className="filterbar">
            <div style={{ minWidth: 220 }}><SearchBar value={params.search} onChange={(v) => setParam('search', v)} placeholder="Search announcements" /></div>
            <SelectInput label="Priority" value={params.priority} onChange={(e) => setParam('priority', e.target.value)} placeholder="All priorities"
              options={[{ value: 'high', label: 'High' }, { value: 'medium', label: 'Medium' }, { value: 'low', label: 'Low' }]} />
          </div>
        )} />
        <CardBody>
          {state.loading ? <LoadingState label="Loading announcements..." />
            : state.error ? <ErrorState message={state.error} onRetry={load} />
            : state.rows.length === 0 ? <EmptyState title="No announcements available." />
            : state.rows.map((a) => {
              const canManage = isAdmin || (a.departmentId === user.departmentId && (user.role === 'hod' || a.createdBy === user.userId));
              return (
                <article key={a.announcementId} className="announcement-item">
                  <div className="announcement-top">
                    <span className="announcement-title">{a.title}</span>
                    <Badge tone={a.priority === 'high' ? 'danger' : a.priority === 'medium' ? 'warning' : 'info'}>{a.priority}</Badge>
                    <Badge tone="neutral">{a.category}</Badge>
                    <Badge tone="neutral">Target: {a.targetRole}</Badge>
                    {a.departmentName ? <Badge tone="info">{a.departmentName}</Badge> : <Badge tone="info">All departments</Badge>}
                    {canManage ? (
                      <span className="row" style={{ marginLeft: 'auto', gap: 6 }}>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setEditing(a); setValues({ title: a.title, description: a.description, category: a.category, priority: a.priority, targetRole: a.targetRole, publishDate: a.publishDate, departmentId: a.departmentId }); setErrors({}); }}>Edit</button>
                        <button type="button" className="btn btn-danger btn-sm" onClick={() => setDeleting(a)}>Remove</button>
                      </span>
                    ) : null}
                  </div>
                  <div className="announcement-desc">{a.description}</div>
                  <div className="announcement-meta">{a.publishDate} · {a.createdByName || 'Department'}{a.updatedBy ? ` · updated by ${a.updatedBy}` : ''}</div>
                </article>
              );
            })}
        </CardBody>
      </Card>

      <Modal
        open={editing !== null}
        title={editing === 'new' ? 'New announcement' : 'Edit announcement'}
        onClose={() => setEditing(null)}
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setEditing(null)} disabled={saving}>Cancel</button>
            <button type="submit" form="announcement-form" className="btn btn-primary" disabled={saving}>{saving ? <span className="spinner" /> : 'Save'}</button>
          </>
        )}
      >
        <form id="announcement-form" onSubmit={submit} noValidate>
          <TextInput label="Title" required value={values.title || ''} onChange={(e) => setValues((p) => ({ ...p, title: e.target.value }))} error={errors.title} />
          <TextArea label="Description" required value={values.description || ''} onChange={(e) => setValues((p) => ({ ...p, description: e.target.value }))} error={errors.description} />
          <div className="form-grid">
            <TextInput label="Category" required value={values.category || ''} onChange={(e) => setValues((p) => ({ ...p, category: e.target.value }))} error={errors.category} />
            <SelectInput label="Priority" required value={values.priority || ''} onChange={(e) => setValues((p) => ({ ...p, priority: e.target.value }))} error={errors.priority}
              options={[{ value: 'high', label: 'High' }, { value: 'medium', label: 'Medium' }, { value: 'low', label: 'Low' }]} />
            <SelectInput label="Target role" required value={values.targetRole || ''} onChange={(e) => setValues((p) => ({ ...p, targetRole: e.target.value }))} error={errors.targetRole}
              options={[
                { value: 'all', label: 'Everyone' },
                { value: 'student', label: 'Students', disabled: user.role === 'faculty' },
                { value: 'faculty', label: 'Faculty' },
                { value: 'hod', label: 'HOD', disabled: user.role === 'faculty' },
              ].filter((o) => !o.disabled)} />
            <TextInput label="Publish date" type="date" required value={values.publishDate || ''} onChange={(e) => setValues((p) => ({ ...p, publishDate: e.target.value }))} error={errors.publishDate} max={today()} />
            {isAdmin ? (
              <SelectInput label="Department" value={values.departmentId || ''} onChange={(e) => setValues((p) => ({ ...p, departmentId: e.target.value }))}
                placeholder="All departments (global)"
                options={departments.map((d) => ({ value: d.departmentId, label: d.departmentName }))}
                hint="Leave empty to publish globally" />
            ) : null}
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deleting !== null}
        title="Remove announcement"
        message={`Remove "${deleting?.title}"? Notifications already sent are not recalled.`}
        confirmLabel="Remove"
        loading={saving}
        onCancel={() => setDeleting(null)}
        onConfirm={remove}
      />
    </>
  );
};

export { DAY_OPTIONS };