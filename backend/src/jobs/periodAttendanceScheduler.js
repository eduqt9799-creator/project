const service = require('../services/periodAttendanceService');

const enabled = () => String(process.env.PERIOD_ATTENDANCE_SCHEDULER || 'true').toLowerCase() !== 'false';
const intervalMs = () => Math.max(60000, Number(process.env.PERIOD_ATTENDANCE_INTERVAL_MS || 300000));

let timer = null;
let startupTimer = null;
let running = false;
let lastRunAt = null;
let lastResult = null;
let lastError = null;

const run = async (reason = 'interval') => {
  if (running) return lastResult;
  running = true;
  try {
    lastResult = await service.reconcile({ notify: true });
    lastRunAt = new Date().toISOString();
    lastError = null;
    return lastResult;
  } catch (error) {
    lastError = { message: error.message, at: new Date().toISOString(), reason };
    if (String(process.env.NODE_ENV || 'development') !== 'production') {
      // eslint-disable-next-line no-console
      console.error('[period-attendance] reconcile failed:', error.message);
    }
    return null;
  } finally {
    running = false;
  }
};

const start = () => {
  if (!enabled() || timer) return status();
  startupTimer = setTimeout(() => run('startup'), 5000);
  if (startupTimer.unref) startupTimer.unref();
  timer = setInterval(() => run('interval'), intervalMs());
  if (timer.unref) timer.unref();
  return status();
};

const stop = () => {
  if (startupTimer) clearTimeout(startupTimer);
  if (timer) clearInterval(timer);
  startupTimer = null;
  timer = null;
  return status();
};

const status = () => ({
  enabled: enabled(),
  running,
  intervalMs: intervalMs(),
  lastRunAt,
  lastError,
  lastResult: lastResult
    ? {
        checkedAt: lastResult.checkedAt,
        created: lastResult.created,
        updated: lastResult.updated,
        missed: lastResult.missed,
        notifications: lastResult.notifications,
      }
    : null,
});

module.exports = { start, stop, run, status };
