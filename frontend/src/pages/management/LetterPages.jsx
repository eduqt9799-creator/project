import { useCallback, useEffect, useMemo, useState } from 'react';
import { lettersApi } from '../../services/api';
import { SEMESTERS } from '../../config/constants';
import {
  Alert, Card, CardBody, CardHeader, DataTable, ErrorState, Grid, LoadingState,
  Modal, PageHeader, SearchBar, SelectInput, StatCard, TextArea, useToast,
} from '../../components/ui';
import { IconCheck, IconClipboard, IconDownload, IconEye, IconRefresh, IconX } from '../../components/Icons';
import {
  LETTER_TYPE_LABEL, LETTER_TYPE_OPTIONS, LetterPaper, HistoryTimeline, STATUS_META, StatusPill,
  fmtDateTime, requestRange,
} from '../letters/shared';

const STATUS_OPTIONS = Object.entries(STATUS_META).map(([value, meta]) => ({ value, label: meta.label }));

const TYPE_OPTIONS = LETTER_TYPE_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }));

const MODES = {
  faculty: {
    title: 'Student Letter Approval',
    subtitle: 'Review letters assigned to you. Approve to send to the HOD, or reject with remarks.',
    actionLabel: 'Review',
    defaultStatus: 'PENDING_FACULTY',
    decideStatus: 'PENDING_FACULTY',
    decide: 'facultyDecision',
    showSemester: false,
    exportable: false,
  },
  hod: {
    title: 'HOD Letter Approval',
    subtitle: 'Give the final approval to letters already approved by faculty.',
    actionLabel: 'Review',
    defaultStatus: 'FACULTY_APPROVED_PENDING_HOD',
    decideStatus: 'FACULTY_APPROVED_PENDING_HOD',
    decide: 'hodDecision',
    showSemester: true,
    exportable: true,
  },
  admin: {
    title: 'Student Letter Management',
    subtitle: 'Monitor every letter request, its approvals and downloads.',
    actionLabel: 'View',
    defaultStatus: '',
    decideStatus: '',
    decide: '',
    showSemester: true,
    exportable: true,
  },
};

const DetailRow = ({ label, value }) => (
  <div className="letter-detail-row">
    <span className="muted">{label}</span>
    <span className="strong">{value || '—'}</span>
  </div>
);

const DecisionPanel = ({ mode, comments, setComments, onApprove, onReject, busy }) => {
  const rejecting = comments.tone === 'reject';
  return (
    <Card>
      <CardHeader title="Your decision" subtitle="Add a remark when rejecting so the student knows what to fix." />
      <CardBody>
        <TextArea
          label={rejecting ? 'Rejection remarks' : 'Remarks (optional)'}
          rows={3}
          value={comments.value}
          onChange={(event) => setComments((current) => ({ ...current, value: event.target.value }))}
          error={comments.error}
          placeholder={mode === 'faculty' ? 'Notes for the student or HOD.' : 'Notes for the student.'}
        />
        <div className="row mt-2">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => { setComments((current) => ({ ...current, tone: 'approve', error: '' })); onApprove(); }}
            disabled={busy}
          >
            {busy ? <span className="spinner" /> : <IconCheck size={16} />} {mode === 'faculty' ? 'Approve & send to HOD' : 'Approve'}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => { setComments((current) => ({ ...current, tone: 'reject' })); onReject(); }}
            disabled={busy}
          >
            <IconX size={16} /> Reject
          </button>
        </div>
      </CardBody>
    </Card>
  );
};

export const LetterReview = ({ mode = 'faculty' }) => {
  const config = MODES[mode] || MODES.faculty;
  const toast = useToast();
  const [params, setParams] = useState({ search: '', status: config.defaultStatus, letterType: '', semester: '' });
  const [state, setState] = useState({ loading: true, error: '', rows: [], summary: null });
  const [detail, setDetail] = useState({ open: false, loading: false, row: null });
  const [comments, setComments] = useState({ tone: 'approve', value: '', error: '' });
  const [busy, setBusy] = useState(false);
  const [quickBusy, setQuickBusy] = useState('');
  const [downloading, setDownloading] = useState('');

  const load = useCallback(async () => {
    setState((current) => ({ ...current, loading: true, error: '' }));
    try {
      const res = await lettersApi.list(params);
      setState({ loading: false, error: '', rows: res.data || [], summary: (res.raw && res.raw.summary) || null });
    } catch (error) {
      setState({ loading: false, error: error.message, rows: [], summary: null });
    }
  }, [params]);

  useEffect(() => { load(); }, [load]);

  const openDetail = async (row, tone = 'approve') => {
    setComments({ tone, value: '', error: '' });
    setDetail({ open: true, loading: true, row: null });
    try {
      const res = await lettersApi.get(row.letterRequestId);
      setDetail({ open: true, loading: false, row: res.data });
    } catch (error) {
      setDetail({ open: false, loading: false, row: null });
      toast.error('Could not load request', error.message);
    }
  };

  const closeDetail = () => setDetail({ open: false, loading: false, row: null });

  const actionable = Boolean(
    detail.row && config.decide && detail.row.requestStatus === config.decide
  );

  const decide = async (decision) => {
    if (!detail.row) return;
    if (decision === 'reject' && !comments.value.trim()) {
      setComments((current) => ({ ...current, error: 'Add a remark explaining the rejection.' }));
      return;
    }
    setBusy(true);
    setComments((current) => ({ ...current, error: '' }));
    try {
      const call = config.decide === 'facultyDecision' ? lettersApi.facultyDecision : lettersApi.hodDecision;
      await call(detail.row.letterRequestId, { decision, remarks: comments.value.trim() });
      toast.success(decision === 'approve' ? 'Letter approved' : 'Letter rejected');
      closeDetail();
      load();
    } catch (error) {
      toast.error('Decision could not be saved', error.message);
      if (error.status === 409) load();
    } finally {
      setBusy(false);
    }
  };

  const download = async (format) => {
    if (!detail.row) return;
    setDownloading(format);
    try {
      await lettersApi.download(detail.row.letterRequestId, format);
    } catch (error) {
      toast.error('Download failed', error.message);
    } finally {
      setDownloading('');
    }
  };

  const exportLetters = async (format) => {
    try {
      await lettersApi.exportReport(params, format);
    } catch (error) {
      toast.error('Export failed', error.message);
    }
  };

  const quickApprove = async (row) => {
    setQuickBusy(row.letterRequestId);
    try {
      const call = config.decide === 'hodDecision' ? lettersApi.hodDecision : lettersApi.facultyDecision;
      await call(row.letterRequestId, { decision: 'approve', remarks: '' });
      toast.success(config.decide === 'hodDecision' ? 'Letter approved' : 'Letter approved and sent to the HOD');
      load();
    } catch (error) {
      toast.error('Approval could not be saved', error.message);
      if (error.status === 409) load();
    } finally {
      setQuickBusy('');
    }
  };

  const summary = state.summary || {};
  const canDownload = detail.row && detail.row.requestStatus === 'APPROVED';

  const columns = useMemo(() => [
    { key: 'letterRequestId', header: 'Request', render: (row) => <span className="mono">{row.letterRequestId}</span> },
    {
      key: 'student',
      header: 'Student',
      render: (row) => (
        <div>
          <div className="strong">{row.studentName || '—'}</div>
          <div className="muted mono">{row.registerNumber || ''}</div>
        </div>
      ),
    },
    { key: 'letterType', header: 'Type', render: (row) => LETTER_TYPE_LABEL[row.letterType] || row.letterType || '—' },
    { key: 'dates', header: 'Dates', render: (row) => requestRange(row) },
    {
      key: 'facultyName',
      header: 'Faculty reviewer',
      render: (row) => (
        <div>
          <div className="strong">{row.facultyName || 'Not assigned'}</div>
          <div className="muted">{row.facultyDecision ? `Decision: ${row.facultyDecision}` : 'Decision pending'}</div>
        </div>
      ),
    },
    {
      key: 'hodName',
      header: 'HOD',
      render: (row) => (
        <div>
          <div className="strong">{row.hodName || 'HOD not assigned'}</div>
          <div className="muted">{row.hodDecision ? `Decision: ${row.hodDecision}` : 'Decision pending'}</div>
        </div>
      ),
    },
    { key: 'status', header: 'Status', render: (row) => <StatusPill status={row.requestStatus} /> },
    { key: 'submittedAt', header: 'Submitted', render: (row) => fmtDateTime(row.submittedAt || row.createdAt) },
    {
      key: 'actions',
      header: '',
      className: 'actions',
      render: (row) => {
        const canQuickDecide = (mode === 'faculty' && row.requestStatus === 'PENDING_FACULTY')
          || (mode === 'hod' && row.requestStatus === 'FACULTY_APPROVED_PENDING_HOD');
        return (
          <div className="row">
            {canQuickDecide ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => quickApprove(row)}
                  disabled={quickBusy === row.letterRequestId}
                  title={mode === 'hod' ? 'Approve letter' : 'Approve and send to HOD'}
                >
                  {quickBusy === row.letterRequestId ? <span className="spinner" /> : <IconCheck size={15} />} Approve
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => openDetail(row, 'reject')}
                >
                  <IconX size={15} /> Reject
                </button>
              </>
            ) : null}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => openDetail(row)}>
              <IconEye size={15} /> {config.actionLabel}
            </button>
          </div>
        );
      },
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [config.actionLabel, mode, quickBusy]);

  return (
    <>
      <PageHeader
        title={config.title}
        subtitle={config.subtitle}
        actions={(
          <div className="row">
             {config.exportable ? (<><button type="button" className="btn btn-secondary" onClick={() => exportLetters('pdf')}><IconDownload size={16} /> PDF</button><button type="button" className="btn btn-secondary" onClick={() => exportLetters('xlsx')}><IconDownload size={16} /> Excel</button><button type="button" className="btn btn-secondary" onClick={() => exportLetters('csv')}><IconDownload size={16} /> CSV</button></>) : null}
            <button type="button" className="btn btn-secondary" onClick={load}><IconRefresh size={16} /> Refresh</button>
          </div>
        )}
      />

      <Grid>
        <StatCard label="Pending faculty" value={summary.pendingFaculty || 0} icon={<IconClipboard size={20} />} tone="warning" />
        <StatCard label="Pending HOD" value={summary.pendingHod || 0} icon={<IconClipboard size={20} />} tone="warning" />
        <StatCard label="Approved" value={summary.approved || 0} icon={<IconCheck size={20} />} tone="success" />
        <StatCard label="Rejected" value={summary.rejected || 0} icon={<IconX size={20} />} tone="danger" />
      </Grid>

      <Card className="mt-2">
        <CardBody>
          <div className="row">
            <SearchBar
              value={params.search}
              onChange={(value) => setParams((current) => ({ ...current, search: value }))}
              placeholder="Search student, request or reason..."
            />
            <SelectInput
              label=""
              value={params.status}
              onChange={(event) => setParams((current) => ({ ...current, status: event.target.value }))}
              placeholder="All statuses"
              options={STATUS_OPTIONS}
            />
            <SelectInput
              label=""
              value={params.letterType}
              onChange={(event) => setParams((current) => ({ ...current, letterType: event.target.value }))}
              placeholder="All letter types"
              options={TYPE_OPTIONS}
            />
            {config.showSemester ? (
              <SelectInput
                label=""
                value={params.semester}
                onChange={(event) => setParams((current) => ({ ...current, semester: event.target.value }))}
                placeholder="All semesters"
                options={SEMESTERS}
              />
            ) : null}
          </div>
        </CardBody>
      </Card>

      <Card className="mt-2">
        {state.loading ? <LoadingState label="Loading letter requests..." /> : state.error ? (
          <ErrorState message={state.error} onRetry={load} />
        ) : (
          <DataTable
            columns={columns}
            rows={state.rows}
            keyField="letterRequestId"
            emptyTitle="No letter requests found."
            emptyDescription={mode === 'faculty' ? 'Requests assigned to you will appear here.' : 'Try a different filter.'}
          />
        )}
      </Card>

      <Modal
        open={detail.open}
        title={detail.row ? `Letter ${detail.row.letterRequestId}` : 'Letter request'}
        size="wide"
        onClose={closeDetail}
        footer={(
          <>
            {canDownload ? (
              <>
                <button type="button" className="btn btn-secondary" onClick={() => download('pdf')} disabled={downloading !== ''}>
                  <IconDownload size={15} /> {downloading === 'pdf' ? 'Preparing...' : 'PDF'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => download('docx')} disabled={downloading !== ''}>
                  <IconDownload size={15} /> {downloading === 'docx' ? 'Preparing...' : 'Word'}
                </button>
              </>
            ) : null}
            <button type="button" className="btn btn-secondary" onClick={closeDetail}>Close</button>
          </>
        )}
      >
        {detail.loading ? <LoadingState label="Loading request..." /> : detail.row ? (
          <div className="stack">
            <div className="row">
              <StatusPill status={detail.row.requestStatus} />
              <span className="muted">{LETTER_TYPE_LABEL[detail.row.letterType] || detail.row.letterType}</span>
              {detail.row.resubmissionOf ? <span className="muted">Resubmission of {detail.row.resubmissionOf}</span> : null}
            </div>

            <div className="letter-meta-grid">
              <DetailRow label="Student" value={detail.row.studentName} />
              <DetailRow label="Register number" value={detail.row.registerNumber} />
              <DetailRow label="Semester / section" value={`${detail.row.semester || '—'}${detail.row.section ? ` / ${detail.row.section}` : ''}`} />
              <DetailRow label="Dates" value={requestRange(detail.row)} />
              <DetailRow label="Concerned faculty" value={detail.row.facultyName} />
              <DetailRow label="Assigned HOD" value={detail.row.hodName} />
              <DetailRow label="Submitted" value={fmtDateTime(detail.row.submittedAt || detail.row.createdAt)} />
              <DetailRow label="Supporting document" value={detail.row.supportingDocumentUrl ? <a href={detail.row.supportingDocumentUrl} target="_blank" rel="noreferrer">Open link</a> : '—'} />
              <DetailRow label="Final decision" value={detail.row.finalDecisionAt ? fmtDateTime(detail.row.finalDecisionAt) : '—'} />
            </div>

            {detail.row.facultyRemarks ? (
              <Alert tone={detail.row.facultyDecision === 'rejected' ? 'error' : 'info'} title="Faculty remarks">{detail.row.facultyRemarks}</Alert>
            ) : null}
            {detail.row.hodRemarks ? (
              <Alert tone={detail.row.hodDecision === 'rejected' ? 'error' : 'success'} title="HOD remarks">{detail.row.hodRemarks}</Alert>
            ) : null}

            <Card>
              <CardHeader title="Letter" subtitle={detail.row.letterSubject} />
              <CardBody><LetterPaper content={detail.row.letterContent} /></CardBody>
            </Card>

            <Card>
              <CardHeader title="Approval history" />
              <CardBody><HistoryTimeline history={detail.row.history} /></CardBody>
            </Card>

            {actionable ? (
              <DecisionPanel
                mode={mode}
                comments={comments}
                setComments={setComments}
                busy={busy}
                onApprove={() => decide('approve')}
                onReject={() => decide('reject')}
              />
            ) : config.decide ? (
              <Alert tone="info" title="No action needed">
                {detail.row.requestStatus === 'PENDING_FACULTY' && mode === 'hod'
                  ? 'This request is still waiting for faculty approval.'
                  : 'This request is not at your approval stage.'}
              </Alert>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </>
  );
};

export const FacultyLetterApproval = () => <LetterReview mode="faculty" />;
export const HodLetterApproval = () => <LetterReview mode="hod" />;
export const AdminLetterManagement = () => <LetterReview mode="admin" />;

export default LetterReview;
