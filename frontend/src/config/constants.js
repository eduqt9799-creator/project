/**
 * Shared calendar constants. Kept out of page components so pages can import
 * them without creating circular module graphs.
 */
export const SEMESTERS = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ value: n, label: `Semester ${n}` }));

export const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Six-day teaching week; Sunday only appears when a row actually uses it. */
export const WEEKDAY_COLUMNS = DAYS.slice(0, 6);

export const SECTIONS = ['A', 'B', 'C', 'D'].map((s) => ({ value: s, label: `Section ${s}` }));
