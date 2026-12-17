import { useCallback, useEffect, useState } from 'react';
import { presenceApi } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert, Badge, Card, CardBody, CardHeader, DataTable, ErrorState, LoadingState, PageHeader, SearchBar, SelectInput, StatCard, StatusBadge } from '../../components/ui';
import { IconRefresh, IconUsers } from '../../components/Icons';

const fmt = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
};

export default function UserPresencePage() {
  const { role, departmentName } = useAuth();
  const [params, setParams] = useState({ search: '', role: 'all', status: 'all' });
  const [state, setState] = useState({ loading: true, error: '', rows: [], summary: null, unsupported: false });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const res = await presenceApi.list();
      const rows = Array.isArray(res.data) ? res.data : [];
      setState({ loading: false, error: '', rows, summary: res.summary || null, unsupported: false });
    } catch (error) {
      const msg = error?.message || 'Could not load user status.';
      const unsupported = /not supported|unknown action|user_sessions/i.test(msg);
      setState({ loading: false, error: unsupported ? '' : msg, rows: [], summary: null, unsupported });
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  const filtered = state.rows.filter((r) => {
    if (params.role !== 'all' && r.role !== params.role) return false;
    if (params.status !== 'all' && r.status !== params.status) return false;
    const q = params.search.trim().toLowerCase();
    if (!q) return true;
    return [r.name, r.registerNumber, r.employeeId, r.email, r.role, r.departmentName].some((v) => String(v || '').toLowerCase().includes(q));
  });

  return (
    <>
      <PageHeader
        title={role === 'admin' ? 'User Login Status' : 'Student & Faculty Login Status'}
        subtitle={role === 'admin'
          ? 'Real-time active/inactive status based on actual login sessions across all users.'
          : `Real-time active/inactive status for ${departmentName || 'your department'} students and faculty.`}
        actions={<button type="button" className="btn btn-secondary" onClick={load}><IconRefresh size={16} /> Refresh</button>}
      />

      {state.unsupported ? (
        <Alert tone="warning" title="Session tracking setup required">
          The UserSessions sheet/action is not deployed in Google Apps Script yet. Deploy the updated <code>apps-script/Code.gs</code> and run <code>setupSheets()</code> once. Login still works; real-time presence will appear after deployment.
        </Alert>
      ) : null}

      {state.error ? <ErrorState message={state.error} onRetry={load} /> : null}

      <div className="grid grid-4" style={{ marginBottom: 16 }}>
        <StatCard label="Total Users" value={state.summary?.total ?? filtered.length} icon={<IconUsers size={18} />} />
        <StatCard label="Active Now" value={state.summary?.active ?? filtered.filter((r) => r.status === 'active').length} tone="success" />
        <StatCard label="Inactive" value={state.summary?.inactive ?? filtered.filter((r) => r.status !== 'active').length} tone="neutral" />
        <StatCard label="Session Timeout" value={state.summary ? `${Math.round(state.summary.timeoutMs / 60000)} min` : '2 min'} tone="warning" />
      </div>

      <Card>
        <CardHeader
          title="Live Presence"
          subtitle="ACTIVE means at least one valid login session is active. INACTIVE means all sessions logged out or expired."
          actions={<Badge tone="neutral">Auto-refresh 30s</Badge>}
        />
        <CardBody>
          <div className="filters" style={{ marginBottom: 12 }}>
            <SearchBar value={params.search} onChange={(search) => setParams((p) => ({ ...p, search }))} placeholder="Search name, register/staff ID, email..." />
            <SelectInput label="Role" value={params.role} onChange={(e) => setParams((p) => ({ ...p, role: e.target.value }))}>
              <option value="all">All roles</option>
              <option value="student">Student</option>
              <option value="faculty">Faculty</option>
            </SelectInput>
            <SelectInput label="Status" value={params.status} onChange={(e) => setParams((p) => ({ ...p, status: e.target.value }))}>
              <option value="all">All statuses</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </SelectInput>
          </div>

          {state.loading ? <LoadingState label="Loading live user status..." /> : (
            <DataTable
              columns={[
                { key: 'name', header: 'Name', render: (r) => <div><div style={{ fontWeight: 600 }}>{r.name || '—'}</div><div className="muted" style={{ fontSize: 12 }}>{r.email || ''}</div></div> },
                { key: 'id', header: 'Register / Staff ID', render: (r) => r.role === 'student' ? (r.registerNumber || '—') : (r.employeeId || '—') },
                { key: 'role', header: 'Role', render: (r) => <Badge tone={r.role === 'faculty' ? 'info' : 'neutral'}>{r.role === 'faculty' ? 'Faculty' : 'Student'}</Badge> },
                { key: 'department', header: 'Department', render: (r) => r.departmentName || r.departmentId || '—' },
                { key: 'status', header: 'Current Status', render: (r) => <StatusBadge status={r.status === 'active' ? 'active' : 'inactive'} /> },
                { key: 'sessions', header: 'Active Sessions', render: (r) => r.activeSessionCount || 0 },
                { key: 'lastSeen', header: 'Last Seen', render: (r) => fmt(r.lastSeenAt || r.lastLoginAt) },
              ]}
              rows={filtered}
              emptyTitle="No users found"
              emptyDescription={role === 'admin' ? 'No student/faculty users match the selected filters.' : 'No student/faculty users found for your department.'}
            />
          )}
        </CardBody>
      </Card>
    </>
  );
}
