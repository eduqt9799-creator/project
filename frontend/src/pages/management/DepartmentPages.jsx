/** HOD Department Control Center and department reports. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { dashboardApi, departmentsApi, reportsApi, reportColumnLabel } from '../../services/api';
import {
  Alert, Badge, Card, CardBody, CardHeader, DataTable, EmptyState, ErrorState, Grid,
  LoadingState, Modal, PageHeader, ProgressBar, SearchBar, SelectInput, StatCard, StatusBadge,
  TextInput, useToast,
} from '../../components/ui';
import { IconDownload, IconRefresh, IconUsers } from '../../components/Icons';
import { SEMESTERS } from '../student/index';

const ATTENDANCE_THRESHOLD = 75;

/** One row per subject, so the HOD sees at a glance which subjects need a teacher. */
const CoverageTable = ({ rows, onAllocate }) => (
  <DataTable
    rows={rows}
    keyField="subjectCode"
    rowClassName={(r) => (r.allocated ? '' : 'row-warning')}
    emptyTitle="No subjects found."
    emptyDescription="Add subjects to this department before allocating them to faculty."
    columns={[
      { key: 'semester', header: 'Semester', className: 'num' },
      { key: 'subjectCode', header: 'Code', render: (r) => <span className="mono strong">{r.subjectCode}</span> },
      { key: 'subjectName', header: 'Subject' },
      { key: 'credits', header: 'Credits', className: 'num' },
      {
        key: 'facultyName',
        header: 'Assigned Faculty',
        render: (r) => (r.allocated
          ? (
            <span>
              <span className="strong">{r.facultyName}</span>
              {r.facultyDesignation ? <span className="muted"> · {r.facultyDesignation}</span> : null}
            </span>
          )
          : <span className="muted">Not allocated</span>),
      },
      { key: 'studentCount', header: 'Students', className: 'num' },
      {
        key: '__status',
        header: 'Status',
        render: (r) => (r.allocated
          ? <StatusBadge status={r.status === 'inactive' ? 'inactive' : 'active'} label={r.status === 'inactive' ? 'Inactive' : 'Allocated'} />
          : <Badge tone="warning">Needs allocation</Badge>),
      },
      ...(onAllocate
        ? [{
          key: '__action',
          header: '',
          className: 'actions',
          render: (r) => (r.allocated ? null : (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onAllocate(r)}>Allocate</button>
          )),
        }]
        : []),
    ]}
  />
);

/* ------------------------------------------------------ control center */

/**
 * HOD Department Control Center.
 *
 * Surfaces allocation coverage, teaching load and at-risk students for the HOD's
 * own department. All figures come from `/dashboard/control-center`, which scopes
 * and aggregates server-side, so the page never receives another department's rows.
 */
export const DepartmentControlCenterPage = () => {
  const toast = useToast();
  const { isAdmin, departmentName } = useAuth();
  const [state, setState] = useState({ loading: true, error: '', data: null });
  const [params, setParams] = useState({ semester: '', search: '', departmentId: '' });
  const requestId = useRef(0);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    const ticket = ++requestId.current;
    try {
      const res = await dashboardApi.controlCenter({
        semester: params.semester || undefined,
        departmentId: isAdmin ? params.departmentId || undefined : undefined,
      });
      if (ticket !== requestId.current) return;
      setState({ loading: false, error: '', data: res.data || null });
    } catch (error) {
      if (ticket !== requestId.current) return;
      setState({ loading: false, error: error.message, data: null });
    }
  }, [params.semester, params.departmentId, isAdmin]);

  useEffect(() => { load(); }, [load]);

  const data = state.data;
  const term = params.search.trim().toLowerCase();
  const subjects = useMemo(() => {
    const rows = data?.subjects || [];
    if (!term) return rows;
    return rows.filter((r) => `${r.subjectCode} ${r.subjectName} ${r.facultyName}`.toLowerCase().includes(term));
  }, [data, term]);
  const workload = useMemo(() => {
    const rows = data?.workload || [];
    if (!term) return rows;
    return rows.filter((r) => `${r.name} ${r.employeeId} ${r.designation}`.toLowerCase().includes(term));
  }, [data, term]);

  if (state.loading && !data) return <LoadingState label="Loading your department..." />;
  if (state.error && !data) return <ErrorState message={state.error} onRetry={load} />;
  if (!data) return null;

  const { totals } = data;

  return (
    <>
      <PageHeader
        title="Department Control Center"
        subtitle={`${data.department?.departmentName || departmentName || 'Your department'} · allocation coverage, teaching load and student risk.`}
        actions={(
          <>
            <button type="button" className="btn btn-secondary" onClick={load}><IconRefresh size={16} />Refresh</button>
          </>
        )}
      />

      {state.error ? <div className="mb-2"><Alert tone="error">{state.error}</Alert></div> : null}

      {!data.hasAllocationsTable ? (
        <div className="mb-2">
          <Alert tone="warning" title="Subject allocations are not available yet.">
            The connected Google Sheet has no <code>SubjectAllocations</code> tab. Deploy the latest Apps Script
            and run <code>setupSheets()</code> to create it. Every figure below stays accurate without it, but
            nothing can be assigned to a faculty member.
          </Alert>
        </div>
      ) : null}

      {totals.unallocatedSubjects > 0 ? (
        <div className="mb-2">
          <Alert tone="warning" title={`${totals.unallocatedSubjects} subject${totals.unallocatedSubjects === 1 ? '' : 's'} still need a teacher.`}>
            Students cannot see a teacher for these subjects and no faculty member can publish content for them.
            Use Subject Allocation to assign an owner.
          </Alert>
        </div>
      ) : null}

      <Grid variant="stats">
        <StatCard label="Allocation coverage" value={`${totals.allocationCoverage}%`} hint={`${totals.allocatedSubjects} of ${totals.subjects} subjects`} icon={<IconUsers size={20} />} />
        <StatCard label="Unallocated subjects" value={totals.unallocatedSubjects} hint={totals.unallocatedSubjects ? 'Action required' : 'All subjects covered'} tone={totals.unallocatedSubjects ? 'warning' : 'success'} />
        <StatCard label="Faculty" value={totals.faculty} hint={`${totals.students} students`} />
        <StatCard label="Students at risk" value={totals.atRiskStudents} hint={`Below ${ATTENDANCE_THRESHOLD}% attendance`} tone={totals.atRiskStudents ? 'danger' : 'success'} />
      </Grid>

      <div className="grid grid-2 mt-3">
        <Card>
          <CardHeader
            title="Subject allocation coverage"
            subtitle="Every subject in the selected semester and who teaches it."
            actions={(
              <div className="filterbar">
                <div style={{ minWidth: 200 }}>
                  <SearchBar value={params.search} onChange={(v) => setParams((p) => ({ ...p, search: v }))} placeholder="Search subject or faculty" />
                </div>
                <SelectInput
                  label="Semester"
                  value={params.semester}
                  onChange={(e) => setParams((p) => ({ ...p, semester: e.target.value }))}
                  placeholder="All semesters"
                  options={SEMESTERS}
                />
                {isAdmin ? (
                  <AdminDepartmentFilter value={params.departmentId} onChange={(v) => setParams((p) => ({ ...p, departmentId: v }))} />
                ) : null}
              </div>
            )}
          />
          <CardBody tight>
            <CoverageTable rows={subjects} />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Teaching load" subtitle="Subjects, credits and reachable students per faculty member." />
          <CardBody tight>
            <DataTable
              rows={workload}
              keyField="facultyId"
              emptyTitle="No faculty members yet."
              emptyDescription="Add faculty members to see their teaching load here."
              columns={[
                { key: 'employeeId', header: 'Employee ID', render: (r) => <span className="mono">{r.employeeId || '—'}</span> },
                { key: 'name', header: 'Faculty', render: (r) => <span className="strong">{r.name}</span> },
                { key: 'subjects', header: 'Subjects', className: 'num' },
                { key: 'credits', header: 'Credits', className: 'num' },
                { key: 'studentCount', header: 'Students', className: 'num' },
                { key: 'semesters', header: 'Semesters', render: (r) => (r.semesters || []).join(', ') || '—' },
                { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
              ]}
            />
          </CardBody>
        </Card>
      </div>

      <div className="grid grid-2 mt-3">
        <Card>
          <CardHeader
            title="Students needing attention"
            subtitle={`Attendance below ${ATTENDANCE_THRESHOLD}%.`}
            actions={<Badge tone={data.atRiskStudents.length ? 'danger' : 'success'}>{data.atRiskStudents.length} student{data.atRiskStudents.length === 1 ? '' : 's'}</Badge>}
          />
          <CardBody tight>
            <DataTable
              rows={data.atRiskStudents}
              keyField="registerNumber"
              emptyTitle="No student is below the threshold."
              emptyDescription="Attendance records will appear here once classes are marked."
              columns={[
                { key: 'registerNumber', header: 'Register No', render: (r) => <span className="mono">{r.registerNumber}</span> },
                { key: 'name', header: 'Student', render: (r) => <span className="strong">{r.name}</span> },
                { key: 'semester', header: 'Semester', className: 'num' },
                { key: 'totalClasses', header: 'Classes', className: 'num' },
                { key: 'absent', header: 'Absent', className: 'num' },
                {
                  key: 'percentage',
                  header: 'Attendance',
                  render: (r) => (
                    <div style={{ minWidth: 120 }}>
                      <ProgressBar value={r.percentage} />
                      <span className="muted" style={{ fontSize: 12 }}>{r.percentage}%</span>
                    </div>
                  ),
                },
              ]}
            />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Recent allocation changes" subtitle="The latest additions, reassignments and deactivations." />
          <CardBody tight>
            <DataTable
              rows={data.recentAllocations}
              keyField="allocationId"
              emptyTitle="No allocation activity yet."
              emptyDescription="Allocations you create will be listed here."
              columns={[
                { key: 'semester', header: 'Semester', className: 'num' },
                { key: 'subjectCode', header: 'Subject', render: (r) => <span className="mono">{r.subjectCode}</span> },
                { key: 'facultyName', header: 'Faculty', render: (r) => r.facultyName || '—' },
                { key: 'assignedBy', header: 'By', render: (r) => r.assignedBy || '—' },
                { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
              ]}
            />
          </CardBody>
        </Card>
      </div>
    </>
  );
};

/** Admin-only department picker; the HOD has no department choice to make. */
const AdminDepartmentFilter = ({ value, onChange }) => {
  const [departments, setDepartments] = useState([]);
  useEffect(() => {
    let cancelled = false;
    departmentsApi.list().then((res) => { if (!cancelled) setDepartments(res.data || []); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);
  return (
    <SelectInput
      label="Department"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="All departments"
      options={departments.map((d) => ({ value: d.departmentId, label: d.departmentName }))}
    />
  );
};

/* ------------------------------------------------------------------ reports */

/**
 * Department reports.
 *
 * Scoped and filtered on the server; this page only renders the catalogue, the
 * filters and a preview. The download itself goes through `reportsApi.download`,
 * which fetches a CSV blob so the browser saves it (UTF-8 BOM, so Excel opens it).
 */
const REPORT_FILTERS_DEFAULT = { search:'', recordId:'', studentName:'', registerNumber:'', facultyName:'', subjectName:'', subjectCode:'', semester:'', section:'', departmentId:'', status:'', from:'', to:'', startTime:'', endTime:'', sort:'desc' };

export const ReportsPage = () => {
  const toast = useToast();
  const { isAdmin } = useAuth();
  const [catalogue, setCatalogue] = useState([]);
  const [catalogueError, setCatalogueError] = useState('');
  const [report, setReport] = useState('');
  const [filters, setFilters] = useState(REPORT_FILTERS_DEFAULT);
  const [preview, setPreview] = useState({ loading: false, error: '', rows: [], columns: [], total: 0, page: 1, pages: 1, limit: 25, idField: 'id' });
  const [page, setPage] = useState(1);
  const [downloading, setDownloading] = useState('');
  const [selected, setSelected] = useState(null);
  const requestId = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setCatalogueError('');
    reportsApi.catalogue()
      .then((res) => {
        if (cancelled) return;
        const list = res.data || [];
        setCatalogue(list);
        if (list.length) setReport((c) => c || list[0].key);
        if (!list.length) setCatalogueError('No reports are available for this account.');
      })
      .catch((error) => {
        if (cancelled) return;
        const message = error.message || 'Could not load reports.';
        setCatalogueError(message);
        toast.error('Could not load reports', message);
      });
    return () => { cancelled = true; };
  }, [toast]);
  const definition = useMemo(() => catalogue.find((c) => c.key === report) || null, [catalogue, report]);
  const activeParams = useMemo(() => { const out = {}; Object.entries(filters).forEach(([k, v]) => { if (v && v !== 'all') out[k] = v; }); if (!isAdmin) delete out.departmentId; return out; }, [filters, isAdmin]);
  useEffect(() => { setPage(1); }, [report, JSON.stringify(activeParams)]);
  useEffect(() => {
    if (!report) return undefined;
    setPreview((p) => ({ ...p, loading: true, error: '' }));
    const ticket = ++requestId.current;
    reportsApi.preview(report, { ...activeParams, page, limit: 25 })
      .then((res) => { if (ticket !== requestId.current) return; setPreview({ loading: false, error: '', rows: res.data || [], columns: res.raw?.columns || [], total: res.raw?.total || 0, page: res.raw?.page || page, pages: res.raw?.pages || 1, limit: res.raw?.limit || 25, idField: res.raw?.idField || 'id' }); })
      .catch((error) => { if (ticket !== requestId.current) return; setPreview({ loading: false, error: error.message, rows: [], columns: [], total: 0, page: 1, pages: 1, limit: 25, idField: 'id' }); });
    return undefined;
  }, [report, activeParams, page]);

  const download = async (format) => {
    if (!report) return;
    setDownloading(format);
    try { const { fileName } = await reportsApi.download(report, activeParams, format); toast.success('Download started', `${fileName} - ${preview.total} matching record(s) exported.`); }
    catch (error) { toast.error('Download failed', error.message); }
    finally { setDownloading(''); }
  };
  const columns = (preview.columns.length ? preview.columns : definition?.columns || []).map((key) => ({ key, header: reportColumnLabel(key), render: (row) => { const value = row[key]; if (value === undefined || value === null || value === '') return <span className="muted">-</span>; if (key === 'fileUrl') return <a className="btn btn-ghost btn-sm" href={String(value)} target="_blank" rel="noreferrer">Open</a>; return String(value); } }));

  return (
    <>
      <PageHeader title="Download Reports & History" subtitle="Search, filter, preview, and download current and historical ERP records (IST)." actions={(<div className="row">
        <button type="button" className="btn btn-primary" onClick={() => download('pdf')} disabled={!!downloading || !report || preview.total === 0}>{downloading === 'pdf' ? <span className="spinner" /> : <IconDownload size={16} />} PDF</button>
        <button type="button" className="btn btn-secondary" onClick={() => download('xlsx')} disabled={!!downloading || !report || preview.total === 0}>{downloading === 'xlsx' ? <span className="spinner" /> : <IconDownload size={16} />} Excel</button>
        <button type="button" className="btn btn-secondary" onClick={() => download('csv')} disabled={!!downloading || !report || preview.total === 0}>{downloading === 'csv' ? <span className="spinner" /> : <IconDownload size={16} />} CSV</button>
      </div>)} />
      <Alert tone="info">Server-side, role-scoped report history. Downloads include all matching records (not just the current page) and are audit logged.</Alert>
      <div className="grid grid-2 mt-3">
        <Card><CardHeader title="Report categories" subtitle="Select a category." /><CardBody>
          {catalogue.length === 0 ? <LoadingState label="Loading available reports..." /> : <div className="report-list">{catalogue.map((item) => (<button key={item.key} type="button" className={`report-option ${item.key === report ? 'active' : ''}`} onClick={() => setReport(item.key)} aria-pressed={item.key === report}><span className="strong">{item.label}</span><span className="muted">{item.columns.length} fields • date/time filters</span></button>))}</div>}
        </CardBody></Card>
        <Card><CardHeader title="Filters" subtitle="Uses actual record timestamps (IST)." /><CardBody>
          <div className="form-grid">
            <TextInput label="Start date" type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
            <TextInput label="End date" type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
            <TextInput label="Start time" type="time" value={filters.startTime} onChange={(e) => setFilters((f) => ({ ...f, startTime: e.target.value }))} />
            <TextInput label="End time" type="time" value={filters.endTime} onChange={(e) => setFilters((f) => ({ ...f, endTime: e.target.value }))} />
            <TextInput label="Record ID" value={filters.recordId} onChange={(e) => setFilters((f) => ({ ...f, recordId: e.target.value }))} />
            <TextInput label="Student name" value={filters.studentName} onChange={(e) => setFilters((f) => ({ ...f, studentName: e.target.value }))} />
            <TextInput label="Register number" value={filters.registerNumber} onChange={(e) => setFilters((f) => ({ ...f, registerNumber: e.target.value }))} />
            <TextInput label="Faculty name" value={filters.facultyName} onChange={(e) => setFilters((f) => ({ ...f, facultyName: e.target.value }))} />
            <TextInput label="Subject name" value={filters.subjectName} onChange={(e) => setFilters((f) => ({ ...f, subjectName: e.target.value }))} />
            <TextInput label="Subject code" value={filters.subjectCode} onChange={(e) => setFilters((f) => ({ ...f, subjectCode: e.target.value }))} />
            <SelectInput label="Semester" value={filters.semester} onChange={(e) => setFilters((f) => ({ ...f, semester: e.target.value }))} placeholder="All semesters" options={SEMESTERS} />
            <TextInput label="Section" value={filters.section} onChange={(e) => setFilters((f) => ({ ...f, section: e.target.value }))} />
            {isAdmin ? <AdminDepartmentFilter value={filters.departmentId} onChange={(v) => setFilters((f) => ({ ...f, departmentId: v }))} /> : null}
            <SelectInput label="Status" value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))} placeholder="All statuses" options={[{value:'active',label:'Active'},{value:'inactive',label:'Inactive'},{value:'pending',label:'Pending'},{value:'approved',label:'Approved'},{value:'rejected',label:'Rejected'},{value:'submitted',label:'Submitted'}]} />
            <SelectInput label="Sort" value={filters.sort} onChange={(e) => setFilters((f) => ({ ...f, sort: e.target.value }))} options={[{value:'desc',label:'Newest first'},{value:'asc',label:'Oldest first'}]} />
            <TextInput label="Search" value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} placeholder="Any matching detail" className="span-2" />
          </div>
          <button type="button" className="btn btn-secondary btn-block mt-2" onClick={() => { setFilters(REPORT_FILTERS_DEFAULT); setPage(1); }}>Clear filters</button>
        </CardBody></Card>
      </div>
      <div className="mt-3"><Card>
        <CardHeader title={definition ? `${definition.label}` : 'Preview'} subtitle={preview.total ? `${preview.total} matching record(s). Page ${preview.page} of ${preview.pages}.` : 'No records loaded yet.'} />
        <CardBody tight>{preview.loading ? <LoadingState label="Loading preview..." /> : preview.error ? <ErrorState message={preview.error} /> : (<>
          <DataTable columns={[{ key:'_sn', header:'S.No', render:(_r, idx)=> ((preview.page-1)*preview.limit)+idx+1 }, { key:'_id', header:'Record ID', render:(row)=> String(row[preview.idField] || row._id || '-') }, ...columns.slice(0,5), { key:'_status', header:'Status', render:(row)=> <StatusBadge status={row.accountStatus || row.allocationStatus || row.assignmentStatus || row.publicationStatus || row.requestStatus || row.hodFinalApprovalStatus || row.status || 'active'} /> }, { key:'_view', header:'View', render:(row)=> <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelected(row)}>View</button> }]} rows={preview.rows} emptyTitle="No records match these filters." emptyDescription="Adjust or clear filters to see historical records." />
          <div className="row mt-2" style={{justifyContent:'space-between', alignItems:'center'}}><span className="muted">Total matching records: {preview.total}</span><div className="row"><button type="button" className="btn btn-secondary btn-sm" disabled={preview.page <= 1} onClick={() => setPage((p)=>Math.max(1,p-1))}>Previous</button><span className="muted">Page {preview.page} / {preview.pages}</span><button type="button" className="btn btn-secondary btn-sm" disabled={preview.page >= preview.pages} onClick={() => setPage((p)=>Math.min(preview.pages,p+1))}>Next</button></div></div>
        </>)}</CardBody>
      </Card></div>
      <Modal open={!!selected} title="Record details" onClose={() => setSelected(null)}>{selected ? (<div className="detail-grid">{Object.entries(selected).filter(([k]) => !k.startsWith('_')).map(([k,v]) => (<div className="detail-row" key={k}><span className="muted">{reportColumnLabel(k)}</span><strong>{v === undefined || v === null || v === '' ? '-' : String(v)}</strong></div>))}</div>) : null}</Modal>
    </>
  );
};
