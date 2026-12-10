/** Shared letter-request labels, formatting and read-only display pieces. */
import { Badge } from '../../components/ui';

export const LETTER_TYPE_OPTIONS = [
  { value: 'permission', label: 'Permission Letter', hint: 'Short absence from class for a reason.' },
  { value: 'leave', label: 'Leave Letter', hint: 'Planned leave from college.' },
  { value: 'od', label: 'On-Duty (OD) Letter', hint: 'Representing the college or an event.' },
];

export const LETTER_TYPE_LABEL = LETTER_TYPE_OPTIONS.reduce((acc, opt) => {
  acc[opt.value] = opt.label;
  return acc;
}, {});

export const STATUS_META = {
  PENDING_FACULTY: { label: 'Pending faculty', tone: 'warning' },
  FACULTY_APPROVED_PENDING_HOD: { label: 'Pending HOD', tone: 'info' },
  REJECTED_BY_FACULTY: { label: 'Rejected by faculty', tone: 'danger' },
  APPROVED: { label: 'Approved', tone: 'success' },
  REJECTED_BY_HOD: { label: 'Rejected by HOD', tone: 'danger' },
};

export const StatusPill = ({ status }) => {
  const meta = STATUS_META[status] || { label: status || 'Unknown', tone: 'neutral' };
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const fmtDate = (value) => {
  const text = String(value || '').slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return text || '—';
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1] || ''} ${match[1]}`.replace(/\s+/g, ' ').trim();
};

export const fmtDateTime = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

export const requestRange = (row) => {
  if (!row) return '—';
  const from = fmtDate(row.requestedFromDate);
  const to = row.requestedToDate ? fmtDate(row.requestedToDate) : '';
  return to && to !== from ? `${from} – ${to}` : from;
};

export const ACTION_LABEL = {
  SUBMITTED: 'Submitted for faculty approval',
  RESUBMITTED: 'Resubmitted after rejection',
  FACULTY_APPROVED: 'Approved by faculty',
  FACULTY_REJECTED: 'Rejected by faculty',
  HOD_APPROVED: 'Approved by HOD',
  HOD_REJECTED: 'Rejected by HOD',
};

export const LetterPaper = ({ content }) => {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  // The official letterhead image already contains college/department header.
  // Skip duplicated top heading lines for on-screen preview only (stored content unchanged).
  const body = lines.length >= 3 ? lines.slice(2).join('\n').replace(/^\n+/, '') : (content || 'Letter content will appear here.');
  return (
    <div className="letter-paper" tabIndex={0} aria-label="Letter preview">
      <div className="letter-paper-letterhead-wrap">
        <img src="/Education_Ethics_Excellence.png" alt="Hindusthan College of Engineering official letterhead" className="letter-paper-letterhead" />
      </div>
      <div className="letter-paper-body">{body}</div>
    </div>
  );
};

export const HistoryTimeline = ({ history }) => {
  const items = Array.isArray(history) ? history : [];
  if (!items.length) return <p className="muted">No approval history yet.</p>;
  return (
    <ol className="letter-timeline">
      {items.map((entry, index) => (
        <li key={entry.historyId || `${entry.action}-${index}`}>
          <span className={`letter-timeline-dot ${String(entry.action || '').includes('REJECT') ? 'reject' : String(entry.action || '').includes('APPROV') ? 'approve' : ''}`} />
          <div>
            <div className="strong">{ACTION_LABEL[entry.action] || entry.action || 'Updated'}</div>
            {entry.remarks ? <div className="muted">{entry.remarks}</div> : null}
            <div className="field-hint">
              {entry.actorName ? `${entry.actorName} · ` : ''}
              {fmtDateTime(entry.createdAt)}
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
};
