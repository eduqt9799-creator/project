import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import {
  Alert, Badge, Card, CardBody, CardHeader, DataTable, EmptyState, ErrorState, Grid, LoadingState,
  PageHeader, Pagination, SelectInput, StatCard, TextArea, TextInput, useToast,
} from '../../components/ui';
import { staffPeriodAlterationsApi } from '../../services/api';
import { IconClock, IconRefresh, IconUsers } from '../../components/Icons';

const today = () => new Date().toISOString().slice(0, 10);

const TYPE_OPTIONS = [
  { value: 'TEMPORARY', label: 'Temporary substitution' },
  { value: 'PERMANENT', label: 'Permanent timetable change' },
  { value: 'EXCHANGE', label: 'Faculty period exchange' },
];

const STATUS_OPTIONS = [
  { value: 'APPROVED', label: 'Approved' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'REJECTED', label: 'Rejected' },
];

const emptyForm = () => ({
  alterationType: 'TEMPORARY',
  originalDate: today(),
  originalTimetableId: '',
  replacementFacultyId: '',
  exchangeWithTimetableId: '',
  newSubjectCode: '',
  newSemester: '',
  newSection: '',
  newPeriodNumber: '',
  newStartTime: '',
  newEndTime: '',
  reason: '',
});

const slotLabel = (row) =>
  row ? `Period ${row.periodNumber || '-'} · ${row.startTime || '--:--'}-${row.endTime || '--:--'} · ${row.subjectCode || ''}` : '—';

const nameOf = (row) => row?.facultyName || row?.name || row?.replacementFacultyName || '—';

const alterationTypeLabel = (value) => ({
  TEMPORARY: 'Temporary',
  SUBSTITUTION: 'Temporary',
  PERMANENT: 'Permanent',
  EXCHANGE: 'Exchange',
}[String(value || '').toUpperCase()] || value || '—');

const statusTone = (value) => ({
  APPROVED: 'success',
  ACTIVE: 'success',
  CONFIRMED: 'success',
  PENDING: 'warning',
  REJECTED: 'danger',
}[String(value || '').toUpperCase()] || 'neutral');

const PeriodAlterationPage = () => {
  const toast = useToast();
  const { role } = useAuth();
  const isManager = role === 'hod' || role === 'admin';
  const [options, setOptions] = useState(null);
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsError, setOptionsError] = useState('');
  const [form, setForm] = useState(emptyForm);
  const [submitting, setSubmitting] = useState(false);
  const [history, setHistory] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({ from: '', to: '', facultyId: '', status: '', subjectCode: '', periodNumber: '' });

  useEffect(() => {
    document.title = 'Staff Period Alterations · Hindusthan Department ERP';
  }, []);

  const loadOptions = useCallback(async (date = form.originalDate) => {
    if (!isManager) {
      setOptions(null);
      setOptionsError('');
      setOptionsLoading(false);
      return;
    }
    setOptionsLoading(true);
    setOptionsError('');
    try {
      const res = await staffPeriodAlterationsApi.options({ date });
      setOptions(res.data || null);
    } catch (error) {
      setOptionsError(error.message);
      setOptions(null);
    } finally {
      setOptionsLoading(false);
    }
  }, [form.originalDate, isManager]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const res = await staffPeriodAlterationsApi.list({ ...filters, page, limit: 25 });
      setHistory(res.data || null);
    } catch (error) {
      setHistoryError(error.message);
      setHistory(null);
    } finally {
      setHistoryLoading(false);
    }
  }, [filters, page]);

  useEffect(() => { loadOptions(form.originalDate); }, [form.originalDate, loadOptions]);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  const rows = options?.rows || [];
  const facultyOptions = useMemo(
    () => (options?.faculty || []).map((row) => ({ value: row.facultyId, label: `${row.name}${row.designation ? ` · ${row.designation}` : ''}` })),
    [options]
  );
  const originalRow = rows.find((row) => String(row.timetableId) === String(form.originalTimetableId)) || null;
  const replacementOptions = facultyOptions.filter((row) => row.value !== originalRow?.facultyId);
  const exchangeOptions = rows
    .filter((row) => String(row.timetableId) !== String(form.originalTimetableId))
    .map((row) => ({
      value: row.timetableId,
      label: `${slotLabel(row)} · Sem ${row.semester || '-'} ${row.section || ''} · ${nameOf(row)}`,
    }));
  const subjectOptions = useMemo(
    () => (options?.subjects || [])
      .filter((row) => !form.newSemester || Number(row.semester) === Number(form.newSemester))
      .map((row) => ({ value: row.subjectCode, label: `${row.subjectCode} · ${row.subjectName || ''}` })),
    [options, form.newSemester]
  );

  const update = (patch) => setForm((current) => ({ ...current, ...patch }));

  const selectOriginal = (id) => {
    const row = rows.find((item) => String(item.timetableId) === String(id));
    update({
      originalTimetableId: id,
      exchangeWithTimetableId: '',
      newSubjectCode: row?.subjectCode || '',
      newSemester: row?.semester || '',
      newSection: row?.section || '',
      newPeriodNumber: row?.periodNumber || '',
      newStartTime: row?.startTime || '',
      newEndTime: row?.endTime || '',
    });
  };

  const changeType = (alterationType) => {
    update({ alterationType, replacementFacultyId: '', exchangeWithTimetableId: '' });
  };

  const submit = async (event) => {
    event.preventDefault();
    setSubmitting(true);
    try {
      const payload = { ...form };
      if (payload.alterationType !== 'EXCHANGE') delete payload.exchangeWithTimetableId;
      if (payload.alterationType !== 'EXCHANGE' && !payload.replacementFacultyId) {
        toast.error('Replacement required', 'Select the faculty member who will take the altered period.');
        return;
      }
      const res = await staffPeriodAlterationsApi.create(payload);
      const data = res.data || {};
      const sent = data.notificationsSent || 0;
      const patched = data.attendanceRecordsUpdated || 0;
      toast.success(
        'Alteration saved',
        `${alterationTypeLabel(form.alterationType)} period confirmed. ${patched} attendance record${patched === 1 ? '' : 's'} updated, ${sent} notification${sent === 1 ? '' : 's'} sent.`
      );
      setForm((current) => ({ ...emptyForm(), alterationType: current.alterationType, originalDate: current.originalDate }));
      setPage(1);
      await Promise.all([loadOptions(form.originalDate), loadHistory()]);
    } catch (error) {
      toast.error('Could not save alteration', error.message);
    } finally {
      setSubmitting(false);
    }
  };

  const columns = useMemo(() => [
    {
      key: 'originalDate',
      header: 'Date',
      render: (row) => (
        <div>
          <div className="strong">{row.originalDate || '—'}</div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>{row.originalDay || ''}</div>
        </div>
      ),
    },
    {
      key: 'alterationType',
      header: 'Type',
      render: (row) => <Badge tone={row.alterationType === 'PERMANENT' ? 'purple' : row.alterationType === 'EXCHANGE' ? 'info' : 'warning'}>{alterationTypeLabel(row.alterationType)}</Badge>,
    },
    {
      key: 'original',
      header: 'Original assignment',
      render: (row) => (
        <div>
          <div className="strong">{row.originalFacultyName || row.originalFacultyId || '—'}</div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>
            {row.subjectCode} · Sem {row.semester || '-'} {row.section || ''} · Period {row.originalPeriodNumber || '-'}
          </div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>{row.originalStartTime || '--:--'}-{row.originalEndTime || '--:--'}</div>
        </div>
      ),
    },
    {
      key: 'replacement',
      header: 'Altered assignment',
      render: (row) => (
        <div>
          <div className="strong">
            {row.alterationType === 'EXCHANGE'
              ? `Exchanged with ${row.exchangeWithTimetableId || 'another period'}`
              : (row.replacementFacultyName || row.replacementFacultyId || '—')}
          </div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>
            {row.newSubjectCode || row.subjectCode} · Sem {row.newSemester || row.semester || '-'} {row.newSection || row.section || ''} · Period {row.newPeriodNumber || '-'}
          </div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>{row.newStartTime || '--:--'}-{row.newEndTime || '--:--'}</div>
        </div>
      ),
    },
    { key: 'reason', header: 'Reason', render: (row) => <span className="muted">{row.reason || '—'}</span> },
    {
      key: 'alterationStatus',
      header: 'Status',
      render: (row) => <Badge tone={statusTone(row.alterationStatus)}>{row.alterationStatus || '—'}</Badge>,
    },
    {
      key: 'alteredByName',
      header: 'Recorded',
      render: (row) => (
        <div>
          <div>{row.alteredByName || row.alteredBy || '—'}</div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>{String(row.createdAt || '').slice(0, 16).replace('T', ' ')}</div>
        </div>
      ),
    },
  ], []);

  return (
    <>
      <PageHeader
        title={isManager ? 'Staff Period Alterations' : 'My Period Alterations'}
        subtitle={isManager
          ? 'Substitute a period, move a class permanently, or exchange two faculty periods. Submitted attendance is never changed.'
          : 'Review substitute, permanent and exchange changes that affect your assigned periods.'}
        actions={(
          <button type="button" className="btn btn-secondary" onClick={() => { loadOptions(form.originalDate); loadHistory(); }}>
            <IconRefresh size={16} />Refresh
          </button>
        )}
      />

      <Grid>
        <StatCard label="Alterations" value={history?.summary?.total ?? 0} hint="Matching current filters" icon={<IconClock size={20} />} />
        <StatCard label="Temporary" value={history?.summary?.temporary ?? 0} hint="Single-date substitutions" icon={<IconUsers size={20} />} tone="warning" />
        <StatCard label="Permanent" value={history?.summary?.permanent ?? 0} hint="Future timetable changes" icon={<IconClock size={20} />} tone="purple" />
        <StatCard label="Exchanges" value={history?.summary?.exchange ?? 0} hint="Two periods swapped" icon={<IconRefresh size={20} />} />
      </Grid>

      {isManager ? (
        <div className="grid grid-2 mt-2">
          <Card>
            <CardHeader title="Create alteration" subtitle="Approved HOD or admin actions take effect immediately" />
          <CardBody>
            {optionsError ? <Alert tone="error" title="Could not load timetable options">{optionsError}</Alert> : null}
            {optionsLoading ? <LoadingState label="Loading timetable options..." /> : null}
            {!optionsLoading && !optionsError ? (
              <form onSubmit={submit} className="form-grid">
                <SelectInput
                  label="Alteration type"
                  required
                  value={form.alterationType}
                  onChange={(e) => changeType(e.target.value)}
                  options={TYPE_OPTIONS}
                />
                <TextInput
                  label="Date"
                  type="date"
                  required
                  value={form.originalDate}
                  onChange={(e) => update({ originalDate: e.target.value, originalTimetableId: '', exchangeWithTimetableId: '' })}
                  hint={options?.day ? `Timetable day: ${options.day}` : undefined}
                />
                <SelectInput
                  label="Original period"
                  required
                  placeholder="Select a period"
                  value={form.originalTimetableId}
                  onChange={(e) => selectOriginal(e.target.value)}
                  options={rows.map((row) => ({
                    value: row.timetableId,
                    label: `${slotLabel(row)} · Sem ${row.semester || '-'} ${row.section || ''} · ${nameOf(row)}${row.isAltered ? ' (altered)' : ''}`,
                  }))}
                  hint={rows.length ? undefined : 'No timetable periods on this date. Choose another date.'}
                />

                {form.alterationType === 'EXCHANGE' ? (
                  <SelectInput
                    label="Exchange with"
                    required
                    placeholder="Select the second period"
                    value={form.exchangeWithTimetableId}
                    onChange={(e) => update({ exchangeWithTimetableId: e.target.value })}
                    options={exchangeOptions}
                    hint="Both periods must be on the same day."
                  />
                ) : (
                  <>
                    <SelectInput
                      label="Replacement faculty"
                      required
                      placeholder="Select replacement"
                      value={form.replacementFacultyId}
                      onChange={(e) => update({ replacementFacultyId: e.target.value })}
                      options={replacementOptions}
                    />
                    <SelectInput
                      label="Subject"
                      value={form.newSubjectCode}
                      onChange={(e) => update({ newSubjectCode: e.target.value })}
                      options={subjectOptions}
                      placeholder="Keep original subject"
                    />
                    <div className="form-grid">
                      <TextInput
                        label="Semester"
                        type="number"
                        min="1"
                        max="8"
                        value={form.newSemester}
                        onChange={(e) => update({ newSemester: e.target.value })}
                      />
                      <TextInput
                        label="Section"
                        value={form.newSection}
                        onChange={(e) => update({ newSection: e.target.value.toUpperCase() })}
                        maxLength={3}
                      />
                    </div>
                    <div className="form-grid">
                      <TextInput
                        label="Period number"
                        type="number"
                        min="1"
                        value={form.newPeriodNumber}
                        onChange={(e) => update({ newPeriodNumber: e.target.value })}
                      />
                      <TextInput
                        label="Start time"
                        type="time"
                        value={form.newStartTime}
                        onChange={(e) => update({ newStartTime: e.target.value })}
                      />
                    </div>
                    <TextInput
                      label="End time"
                      type="time"
                      value={form.newEndTime}
                      onChange={(e) => update({ newEndTime: e.target.value })}
                    />
                  </>
                )}

                <TextArea
                  label="Reason"
                  required
                  rows={3}
                  value={form.reason}
                  onChange={(e) => update({ reason: e.target.value })}
                  placeholder="Example: Original faculty is on approved medical leave."
                  hint="Required. Both faculty members receive a notification after saving."
                />
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary" disabled={submitting || !rows.length}>
                    {submitting ? <span className="spinner" /> : null}
                    Save alteration
                  </button>
                </div>
              </form>
            ) : null}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Live context" subtitle="What the generator will use for the selected date" />
          <CardBody>
            {!originalRow ? <EmptyState title="Select a period" description="Choose a date and original period to see the affected assignment." /> : (
              <div className="stack">
                <div className="detail-item"><span>Date</span><strong>{form.originalDate} · {options?.day}</strong></div>
                <div className="detail-item"><span>Original faculty</span><strong>{nameOf(originalRow)}</strong></div>
                <div className="detail-item"><span>Subject</span><strong>{originalRow.subjectCode} · {originalRow.subjectName || '—'}</strong></div>
                <div className="detail-item"><span>Class</span><strong>Sem {originalRow.semester} · Section {originalRow.section}</strong></div>
                <div className="detail-item"><span>Slot</span><strong>{slotLabel(originalRow)}</strong></div>
                {originalRow.isAltered ? (
                  <Alert tone="warning" title="Period already altered">
                    Another approved alteration exists for this date. Create carefully to avoid duplicate changes.
                  </Alert>
                ) : null}
                <Alert tone="info" title="Attendance protection">
                  Approved alterations only update <strong>UPCOMING</strong> or <strong>OPEN</strong> period records. Submitted, corrected, missed, cancelled and correction-pending records stay untouched.
                </Alert>
                <Alert tone="info" title="Notifications">
                  The original faculty receives “Your period was altered”; the replacement receives “New period assigned”. Exchange alters both faculty members.
                </Alert>
              </div>
            )}
          </CardBody>
        </Card>
      </div>
      ) : null}

      <div className="mt-2">
        <Card>
          <CardHeader
            title={isManager ? 'Alteration history' : 'My alteration history'}
            subtitle={isManager ? 'Filter by faculty, date, subject, period or status' : 'Changes where you are the original or replacement faculty'}
            actions={<Badge tone="info">{history?.summary?.total ?? 0} records</Badge>}
          />
          <CardBody>
            <div className="filterbar">
              <TextInput label="From" type="date" value={filters.from} onChange={(e) => { setPage(1); setFilters((f) => ({ ...f, from: e.target.value })); }} />
              <TextInput label="To" type="date" value={filters.to} onChange={(e) => { setPage(1); setFilters((f) => ({ ...f, to: e.target.value })); }} />
              {isManager ? (
                <SelectInput
                  label="Faculty"
                  placeholder="All faculty"
                  value={filters.facultyId}
                  onChange={(e) => { setPage(1); setFilters((f) => ({ ...f, facultyId: e.target.value })); }}
                  options={facultyOptions}
                />
              ) : null}
              <TextInput label="Subject code" value={filters.subjectCode} onChange={(e) => { setPage(1); setFilters((f) => ({ ...f, subjectCode: e.target.value.toUpperCase() })); }} />
              <TextInput label="Period" type="number" min="1" value={filters.periodNumber} onChange={(e) => { setPage(1); setFilters((f) => ({ ...f, periodNumber: e.target.value })); }} />
              <SelectInput
                label="Status"
                placeholder="All statuses"
                value={filters.status}
                onChange={(e) => { setPage(1); setFilters((f) => ({ ...f, status: e.target.value })); }}
                options={STATUS_OPTIONS}
              />
            </div>
            {historyLoading ? <LoadingState label="Loading alteration history..." /> : null}
            {historyError ? <ErrorState message={historyError} onRetry={loadHistory} /> : null}
            {!historyLoading && !historyError ? (
              <>
                <DataTable
                  columns={columns}
                  rows={history?.rows || []}
                  keyField="alterationId"
                  emptyTitle="No alterations found."
                  emptyDescription={isManager ? 'Create an alteration or adjust the history filters.' : 'No approved period changes affect your timetable yet.'}
                />
                <Pagination pagination={history?.pagination} onPageChange={setPage} />
              </>
            ) : null}
          </CardBody>
        </Card>
      </div>
    </>
  );
};

export default PeriodAlterationPage;
