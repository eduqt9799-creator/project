/**
 * Links the authenticated account (Users row) to its profile row
 * (Students / Faculty / HODs sheet).
 *
 * The Users sheet carries the profile primary key in a `studentId` /
 * `facultyId` / `hodId` column (set when the profile is provisioned). Matching
 * on that id — instead of only on email — is what keeps a student's view
 * working after they change their own email, because the profile lookup can no
 * longer assume the two rows share an email.
 *
 * `req.user` must be populated with those link fields by the auth middleware.
 */

const PROFILE_TABLE = { student: 'students', faculty: 'faculty', hod: 'hods' };
const PROFILE_KEY = { student: 'studentId', faculty: 'facultyId', hod: 'hodId' };

const matchProfile = (row, role, user) => {
  if (!row || !user) return false;
  const key = PROFILE_KEY[role];
  if (user[key] && String(row[key] || '') === String(user[key])) return true;
  if (role === 'student' && user.registerNumber && String(row.registerNumber || '').toLowerCase() === String(user.registerNumber).toLowerCase()) {
    return true;
  }
  if (user.email && String(row.email || '').toLowerCase() === String(user.email || '').toLowerCase()) return true;
  return false;
};

/** The profile row tied to a user, plus the primary-key column name on it. */
const resolveLinkedProfile = (role, tables, user) => {
  const table = PROFILE_TABLE[role];
  if (!table) return { row: null, key: '' };
  const rows = tables[table] || [];
  return { row: rows.find((r) => matchProfile(r, role, user)) || null, key: PROFILE_KEY[role] };
};

/** The student profile row for a request, resolved by id / register / email. */
const findStudentProfile = (students, user) => {
  if (!Array.isArray(students)) return null;
  const row = resolveLinkedProfile('student', { students }, user).row;
  return row || null;
};

module.exports = { resolveLinkedProfile, findStudentProfile, PROFILE_TABLE, PROFILE_KEY };