/* Maps a notification to the portal page that shows its actual content.
 *
 * Notifications broadcast by the bridge only carry a `type` ("material",
 * "assignment", "announcement", "attendance", ...). The content lives in its
 * own module, so clicking a notification opens the matching page instead of a
 * dead-end text line. Images a `link`/`entityId` fall out of an Apps Script
 * redeploy, the module page is still the correct destination.
 */
const periodRecordTarget = (route, notification) => {
  const recordId = notification?.recordId || notification?.relatedRecordId;
  if (!recordId || !String(route).includes('period-attendance')) return route;
  const separator = String(route).includes('?') ? '&' : '?';
  return `${route}${separator}recordId=${encodeURIComponent(recordId)}`;
};

export const notificationRoute = (role, notification) => {
  const area = ['admin', 'hod', 'faculty', 'student'].includes(String(role)) ? role : 'student';
  const type = String((notification && notification.type) || '').toLowerCase();
  const eventType = String((notification && notification.eventType) || '').toUpperCase();
  if (notification?.link && String(notification.link).startsWith('/')) {
    return periodRecordTarget(notification.link, notification);
  }
  if (type === 'period' || type === 'period_attendance' || eventType.startsWith('PERIOD_REMINDER_')) {
    return periodRecordTarget(`/${area}/period-attendance`, notification);
  }
  switch (type) {
    case 'material':
      return `/${area}/materials`;
    case 'assignment':
      return `/${area}/assignments`;
    case 'announcement':
      return `/${area}/announcements`;
    case 'attendance':
      return area === 'faculty' ? '/faculty/attendance' : `/${area}/attendance`;
    case 'marks':
    case 'result':
      return `/${area}/marks`;
    case 'exam':
      return `/${area}/exams`;
    case 'timetable':
      return `/${area}/timetable`;
    case 'letter':
      if (area === 'faculty') return '/faculty/letter-approvals';
      if (area === 'hod') return '/hod/letter-approvals';
      if (area === 'admin') return '/admin/letters';
      return '/student/letter-history';
    default:
      return null;
  }
};