import { useCallback, useEffect, useMemo, useState } from 'react';
import { lettersApi } from '../../services/api';
import {
  Alert, Card, CardBody, CardHeader, DataTable, EmptyState, ErrorState, Grid, LoadingState,
  Modal, PageHeader, SearchBar, SelectInput, StatCard, TextArea, TextInput, useToast,
} from '../../components/ui';
import { IconClipboard, IconDownload, IconEye, IconRefresh } from '../../components/Icons';
import {
  LETTER_TYPE_LABEL, LETTER_TYPE_OPTIONS, LetterPaper, HistoryTimeline, STATUS_META, StatusPill,
  fmtDateTime, requestRange,
} from '../letters/shared';

const emptyForm = {
  letterType: 'permission',
  requestedFromDate: '',
  requestedToDate: '',
  requestedFromTime: '',
  requestedToTime: '',
  reason: '',
  purpose: '',
  additionalInfo: '',
  eventName: '',
  eventOrganizer: '',
  eventLocation: '',
  participationDetails: '',
  supportingDocumentUrl: '',
};

const STATUS_OPTIONS = Object.entries(STATUS_META).map(([value, meta]) => ({ value, label: meta.label }));

const FILTER_TYPE_OPTIONS = LETTER_TYPE_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }));

const daysBetween = (from, to) => {
  if (!from || !to) return 0;
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return 0;
  const diff = Math.round((end - start) / 86400000);
  return diff >= 0 ? diff + 1 : 0;
};

const LetterFormFields = ({ form, setForm, errors }) => {
  const set = (key) => (event) => setForm((current) => ({ ...current, [key]: event.target.value }));
  const type = form.letterType;
  const leaveDays = daysBetween(form.requestedFromDate, form.requestedToDate);

  return (
    <>
      <div className="field">
        <label>Letter type <span className="req" aria-hidden="true">*</span></label>
        <div className="letter-type-grid" role="radiogroup" aria-label="Letter type">
          {LETTER_TYPE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={form.letterType === opt.value}
              className={`letter-type-card ${form.letterType === opt.value ? 'active' : ''}`}
              onClick={() => setForm((current) => ({ ...current, letterType: opt.value }))}
            >
              <strong>{opt.label}</strong>
              <span>{opt.hint}</span>
            </button>
          ))}
        </div>
        {errors.letterType ? <span className="field-error" role="alert">{errors.letterType}</span> : null}
      </div>

      {type === 'leave' ? (
        <>
          <div className="grid grid-2">
            <TextInput
              label="Leave start date"
              type="date"
              required
              value={form.requestedFromDate}
              onChange={set('requestedFromDate')}
              error={errors.requestedFromDate}
            />
            <TextInput
              label="Leave end date"
              type="date"
              required
              value={form.requestedToDate}
              onChange={set('requestedToDate')}
              error={errors.requestedToDate}
            />
          </div>
          {leaveDays ? <p className="field-hint mt-2">Total leave: <strong>{leaveDays}</strong> {leaveDays === 1 ? 'day' : 'days'} (both dates included).</p> : null}
          <TextArea
            label="Reason for leave"
            required
            rows={4}
            value={form.reason}
            onChange={set('reason')}
            error={errors.reason}
            placeholder="Explain why you need leave."
          />
          <TextArea
            label="Additional information"
            rows={3}
            value={form.additionalInfo}
            onChange={set('additionalInfo')}
            error={errors.additionalInfo}
            hint="Optional. Anything else the approver should know."
          />
        </>
      ) : null}

      {type === 'permission' ? (
        <>
          <TextInput
            label="Permission date"
            type="date"
            required
            value={form.requestedFromDate}
            onChange={set('requestedFromDate')}
            error={errors.requestedFromDate}
          />
          <div className="grid grid-2">
            <TextInput
              label="Permission time - from"
              type="time"
              required
              value={form.requestedFromTime}
              onChange={set('requestedFromTime')}
              error={errors.requestedFromTime}
            />
            <TextInput
              label="Permission time - to"
              type="time"
              required
              value={form.requestedToTime}
              onChange={set('requestedToTime')}
              error={errors.requestedToTime}
            />
          </div>
          <TextArea
            label="Reason for permission"
            required
            rows={3}
            value={form.reason}
            onChange={set('reason')}
            error={errors.reason}
            placeholder="Explain why you need permission."
          />
          <TextArea
            label="Purpose of permission"
            required
            rows={3}
            value={form.purpose}
            onChange={set('purpose')}
            error={errors.purpose}
            placeholder="What will you attend to during this time?"
          />
          <TextArea
            label="Additional remarks"
            rows={3}
            value={form.additionalInfo}
            onChange={set('additionalInfo')}
            error={errors.additionalInfo}
            hint="Optional."
          />
        </>
      ) : null}

      {type === 'od' ? (
        <>
          <div className="grid grid-2">
            <TextInput
              label="Event / activity name"
              required
              value={form.eventName}
              onChange={set('eventName')}
              error={errors.eventName}
            />
            <TextInput
              label="Event organizer"
              required
              value={form.eventOrganizer}
              onChange={set('eventOrganizer')}
              error={errors.eventOrganizer}
            />
          </div>
          <TextInput
            label="Event location"
            required
            value={form.eventLocation}
            onChange={set('eventLocation')}
            error={errors.eventLocation}
          />
          <div className="grid grid-2">
            <TextInput
              label="Event start date"
              type="date"
              required
              value={form.requestedFromDate}
              onChange={set('requestedFromDate')}
              error={errors.requestedFromDate}
            />
            <TextInput
              label="Event end date"
              type="date"
              required
              value={form.requestedToDate}
              onChange={set('requestedToDate')}
              error={errors.requestedToDate}
            />
          </div>
          <TextArea
            label="Purpose of participation"
            required
            rows={3}
            value={form.purpose}
            onChange={set('purpose')}
            error={errors.purpose}
            placeholder="Why are you participating in this event?"
          />
          <TextArea
            label="Participation details"
            required
            rows={3}
            value={form.participationDetails}
            onChange={set('participationDetails')}
            error={errors.participationDetails}
            placeholder="Paper presentation, team role, competition, etc."
          />
        </>
      ) : null}

      <TextInput
        label="Supporting document URL"
        type="url"
        value={form.supportingDocumentUrl}
        onChange={set('supportingDocumentUrl')}
        error={errors.supportingDocumentUrl}
        hint="Optional link to a medical certificate, invitation or event proof."
      />
    </>
  );
};

const detailsToForm = (row) => {
  let stored = {};
  try {
    stored = JSON.parse((row && row.detailsJson) || '{}');
  } catch {
    stored = {};
  }
  const pick = (key, fallback) => (stored[key] !== undefined && stored[key] !== '' ? stored[key] : fallback);
  return {
    letterType: stored.letterType || row.letterType || 'permission',
    requestedFromDate: pick('requestedFromDate', row.requestedFromDate || ''),
    requestedToDate: pick('requestedToDate', row.requestedToDate || ''),
    requestedFromTime: pick('requestedFromTime', row.requestedFromTime || ''),
    requestedToTime: pick('requestedToTime', row.requestedToTime || ''),
    reason: pick('reason', row.reason || ''),
    purpose: pick('purpose', ''),
    additionalInfo: pick('additionalInfo', ''),
    eventName: pick('eventName', ''),
    eventOrganizer: pick('eventOrganizer', ''),
    eventLocation: pick('eventLocation', ''),
    participationDetails: pick('participationDetails', ''),
    supportingDocumentUrl: pick('supportingDocumentUrl', row.supportingDocumentUrl || ''),
  };
};

const formPayload = (form) => ({
  letterType: form.letterType,
  requestedFromDate: form.requestedFromDate,
  requestedToDate: form.requestedToDate,
  requestedFromTime: form.requestedFromTime,
  requestedToTime: form.requestedToTime,
  reason: form.reason,
  purpose: form.purpose,
  additionalInfo: form.additionalInfo,
  eventName: form.eventName,
  eventOrganizer: form.eventOrganizer,
  eventLocation: form.eventLocation,
  participationDetails: form.participationDetails,
  supportingDocumentUrl: form.supportingDocumentUrl,
});

/* ------------------------------------------------------------- submit page */

export const StudentLetterRequest = () => {
  const toast = useToast();
  const [meta, setMeta] = useState({ loading: true, error: '', data: null });
  const [form, setForm] = useState(emptyForm);
  const [errors, setErrors] = useState({});
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [downloading, setDownloading] = useState('');

  const loadMeta = useCallback(async () => {
    setMeta((state) => ({ ...state, loading: true, error: '' }));
    try {
      const res = await lettersApi.meta();
      setMeta({ loading: false, error: '', data: res.data });
    } catch (error) {
      setMeta({ loading: false, error: error.message, data: null });
    }
  }, []);

  useEffect(() => { loadMeta(); }, [loadMeta]);

  const payload = useMemo(() => formPayload(form), [form]);

  const handlePreview = async () => {
    setPreviewing(true);
    setErrors({});
    try {
      const res = await lettersApi.preview(payload);
      setPreview(res.data);
    } catch (error) {
      setErrors(error.fieldErrors || {});
      toast.error('Preview failed', error.message);
    } finally {
      setPreviewing(false);
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSubmitting(true);
    setErrors({});
    try {
      await lettersApi.create(payload);
      toast.success('Request submitted', 'Your letter has been sent to faculty for approval.');
      setForm(emptyForm);
      setPreview(null);
    } catch (error) {
      setErrors(error.fieldErrors || {});
      toast.error('Could not submit request', error.message);
    } finally {
      setSubmitting(false);
    }
  };

  const downloadPreview = async (format) => {
    if (!preview) return;
    setDownloading(format);
    try {
      await lettersApi.renderDocument(preview.content, format);
    } catch (error) {
      toast.error('Download failed', error.message);
    } finally {
      setDownloading('');
    }
  };

  if (meta.loading) return <LoadingState label="Loading letter details..." />;
  if (meta.error) return <ErrorState message={meta.error} onRetry={loadMeta} />;

  const data = meta.data || {};
  const student = data.student || {};
  const faculty = data.concernedFaculty || {};
  const hods = data.hods || [];

  return (
    <>
      <PageHeader
        title="Letter Request"
        subtitle="Submit a permission, leave or on-duty letter for faculty and HOD approval."
        actions={<button type="button" className="btn btn-secondary" onClick={loadMeta}><IconRefresh size={16} /> Refresh</button>}
      />

      <div className="grid grid-2 letter-layout">
        <Card>
          <CardHeader title="Request details" subtitle={`${student.name || 'Student'} · ${student.registerNumber || ''}`} />
          <CardBody>
            <Alert tone="info" title="Approval flow">
              Your letter goes first to <strong>{faculty.facultyName || 'your faculty member'}</strong>
              {hods.length ? <> and then to <strong>{hods.map((h) => h.name).filter(Boolean).join(', ')}</strong></> : null}.
              The submitted letter is locked once sent; a rejected letter can be resubmitted as a new request.
            </Alert>

            <form onSubmit={handleSubmit} className="mt-2">
              <LetterFormFields form={form} setForm={setForm} errors={errors} />
              <div className="row mt-2">
                <button type="button" className="btn btn-secondary" onClick={handlePreview} disabled={previewing || submitting}>
                  {previewing ? <span className="spinner" /> : <IconEye size={16} />} Preview letter
                </button>
                <button type="submit" className="btn btn-primary" disabled={submitting || previewing}>
                  {submitting ? <span className="spinner" /> : <IconClipboard size={16} />} Submit request
                </button>
              </div>
            </form>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Letter preview"
            subtitle={preview ? preview.subject : 'Click “Preview letter” to generate the text.'}
            actions={preview ? (
              <div className="row">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadPreview('pdf')} disabled={downloading !== ''}>
                  <IconDownload size={15} /> {downloading === 'pdf' ? 'Preparing...' : 'PDF'}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadPreview('docx')} disabled={downloading !== ''}>
                  <IconDownload size={15} /> {downloading === 'docx' ? 'Preparing...' : 'Word'}
                </button>
              </div>
            ) : null}
          />
          <CardBody>
            {preview ? <LetterPaper content={preview.content} /> : (
              <EmptyState title="No preview yet." description="Fill the form and generate a preview before submitting." />
            )}
          </CardBody>
        </Card>
      </div>
    </>
  );
};

/* ----------------------------------------------------------- history page */

const DetailRow = ({ label, value }) => (
  <div className="letter-detail-row">
    <span className="muted">{label}</span>
    <span className="strong">{value || '—'}</span>
  </div>
);

export const StudentLetterHistory = () => {
  const toast = useToast();
  const [params, setParams] = useState({ search: '', status: '', letterType: '' });
  const [state, setState] = useState({ loading: true, error: '', rows: [], summary: null });
  const [detail, setDetail] = useState({ open: false, loading: false, row: null });
  const [resubmit, setResubmit] = useState({ open: false, form: emptyForm, errors: {}, busy: false });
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

  const openDetail = async (row) => {
    setDetail({ open: true, loading: true, row: null });
    try {
      const res = await lettersApi.get(row.letterRequestId);
      setDetail({ open: true, loading: false, row: res.data });
    } catch (error) {
      setDetail({ open: false, loading: false, row: null });
      toast.error('Could not load request', error.message);
    }
  };

  const openResubmit = () => {
    if (!detail.row) return;
    setResubmit({ open: true, form: detailsToForm(detail.row), errors: {}, busy: false });
  };

  const submitResubmit = async () => {
    if (!detail.row) return;
    setResubmit((current) => ({ ...current, busy: true, errors: {} }));
    try {
      await lettersApi.resubmit(detail.row.letterRequestId, { details: resubmit.form });
      toast.success('Resubmitted', 'A new request has been sent to faculty for approval.');
      setResubmit({ open: false, form: emptyForm, errors: {}, busy: false });
      setDetail({ open: false, loading: false, row: null });
      load();
    } catch (error) {
      setResubmit((current) => ({ ...current, busy: false, errors: error.fieldErrors || {} }));
      toast.error('Could not resubmit', error.message);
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

  const summary = state.summary || {};
  const columns = [
    { key: 'letterRequestId', header: 'Request', render: (row) => <span className="mono">{row.letterRequestId}</span> },
    { key: 'letterType', header: 'Type', render: (row) => LETTER_TYPE_LABEL[row.letterType] || row.letterType || '—' },
    { key: 'dates', header: 'Dates', render: (row) => requestRange(row) },
    { key: 'faculty', header: 'Faculty', render: (row) => row.facultyName || '—' },
    { key: 'status', header: 'Status', render: (row) => <StatusPill status={row.requestStatus} /> },
    { key: 'submittedAt', header: 'Submitted', render: (row) => fmtDateTime(row.submittedAt || row.createdAt) },
    {
      key: 'actions',
      header: '',
      className: 'actions',
      render: (row) => (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => openDetail(row)}>
          <IconEye size={15} /> View
        </button>
      ),
    },
  ];

  const canResubmit = detail.row && ['REJECTED_BY_FACULTY', 'REJECTED_BY_HOD'].includes(detail.row.requestStatus);

  return (
    <>
      <PageHeader
        title="My Letter Requests"
        subtitle="Track the status of your permission, leave and on-duty letters."
        actions={<button type="button" className="btn btn-secondary" onClick={load}><IconRefresh size={16} /> Refresh</button>}
      />

      <Grid>
        <StatCard label="Pending faculty" value={summary.pendingFaculty || 0} icon={<IconClipboard size={20} />} tone="warning" />
        <StatCard label="Pending HOD" value={summary.pendingHod || 0} icon={<IconClipboard size={20} />} tone="warning" />
        <StatCard label="Approved" value={summary.approved || 0} icon={<IconClipboard size={20} />} tone="success" />
        <StatCard label="Rejected" value={summary.rejected || 0} icon={<IconClipboard size={20} />} tone="danger" />
      </Grid>

      <Card className="mt-2">
        <CardBody>
          <div className="row">
            <SearchBar
              value={params.search}
              onChange={(value) => setParams((current) => ({ ...current, search: value }))}
              placeholder="Search request, dates or reason..."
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
              options={FILTER_TYPE_OPTIONS}
            />
          </div>
        </CardBody>
      </Card>

      <Card className="mt-2">
        {state.loading ? <LoadingState label="Loading your requests..." /> : state.error ? (
          <ErrorState message={state.error} onRetry={load} />
        ) : (
          <DataTable
            columns={columns}
            rows={state.rows}
            keyField="letterRequestId"
            emptyTitle="No letter requests yet."
            emptyDescription="Submit a permission, leave or on-duty letter to see it here."
          />
        )}
      </Card>

      <Modal
        open={detail.open}
        title={detail.row ? `Letter ${detail.row.letterRequestId}` : 'Letter request'}
        size="wide"
        onClose={() => setDetail({ open: false, loading: false, row: null })}
        footer={detail.row ? (
          <>
            {canResubmit ? <button type="button" className="btn btn-primary" onClick={openResubmit}>Resubmit</button> : null}
            {detail.row.requestStatus === 'APPROVED' ? (
              <>
                <button type="button" className="btn btn-secondary" onClick={() => download('pdf')} disabled={downloading !== ''}>
                  <IconDownload size={15} /> {downloading === 'pdf' ? 'Preparing...' : 'PDF'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => download('docx')} disabled={downloading !== ''}>
                  <IconDownload size={15} /> {downloading === 'docx' ? 'Preparing...' : 'Word'}
                </button>
              </>
            ) : null}
            <button type="button" className="btn btn-secondary" onClick={() => setDetail({ open: false, loading: false, row: null })}>Close</button>
          </>
        ) : null}
      >
        {detail.loading ? <LoadingState label="Loading request..." /> : detail.row ? (
          <div className="stack">
            <div className="row">
              <StatusPill status={detail.row.requestStatus} />
              <span className="muted">{LETTER_TYPE_LABEL[detail.row.letterType] || detail.row.letterType}</span>
            </div>
            <div className="letter-meta-grid">
              <DetailRow label="Student" value={detail.row.studentName} />
              <DetailRow label="Register number" value={detail.row.registerNumber} />
              <DetailRow label="Semester / section" value={`${detail.row.semester || '—'}${detail.row.section ? ` / ${detail.row.section}` : ''}`} />
              <DetailRow label="Dates" value={requestRange(detail.row)} />
              <DetailRow label="Concerned faculty" value={detail.row.facultyName} />
              <DetailRow label="Submitted" value={fmtDateTime(detail.row.submittedAt || detail.row.createdAt)} />
            </div>
            {detail.row.facultyRemarks ? <Alert tone={detail.row.facultyDecision === 'rejected' ? 'error' : 'info'} title="Faculty remarks">{detail.row.facultyRemarks}</Alert> : null}
            {detail.row.hodRemarks ? <Alert tone={detail.row.hodDecision === 'rejected' ? 'error' : 'success'} title="HOD remarks">{detail.row.hodRemarks}</Alert> : null}
            <Card>
              <CardHeader title="Letter" subtitle={detail.row.letterSubject} />
              <CardBody><LetterPaper content={detail.row.letterContent} /></CardBody>
            </Card>
            <Card>
              <CardHeader title="Approval history" />
              <CardBody><HistoryTimeline history={detail.row.history} /></CardBody>
            </Card>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={resubmit.open}
        title="Resubmit letter request"
        size="wide"
        onClose={() => setResubmit({ open: false, form: emptyForm, errors: {}, busy: false })}
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setResubmit({ open: false, form: emptyForm, errors: {}, busy: false })} disabled={resubmit.busy}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={submitResubmit} disabled={resubmit.busy}>
              {resubmit.busy ? <span className="spinner" /> : null} Resubmit
            </button>
          </>
        )}
      >
        <p className="muted">This creates a new request and keeps the original in your history.</p>
        <LetterFormFields
          form={resubmit.form}
          setForm={(updater) => setResubmit((current) => ({ ...current, form: typeof updater === 'function' ? updater(current.form) : updater }))}
          errors={resubmit.errors}
        />
      </Modal>
    </>
  );
};
