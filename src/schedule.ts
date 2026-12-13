import type { Schedule } from './types.ts';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A schedule (an access time zone) holds up to this many time bands (a start and an end time) for each day of the week. */
export const MAX_BANDS = 5;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function validateSchedule(s: { name?: unknown; windows?: unknown; holidays?: unknown }): string | undefined {
  if (typeof s.name !== 'string' || !s.name.trim()) return 'name required';
  if (!Array.isArray(s.windows)) return 'windows must be a list';
  if (s.windows.length > MAX_BANDS * 7) return `a schedule has at most ${MAX_BANDS} time bands (start and end times) for each day of the week`;
  for (const w of s.windows as any[]) {
    if (!Array.isArray(w?.days) || !w.days.length || !w.days.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) return 'window days must be 0 (Sunday) to 6';
    if (!HHMM.test(w.start) || !HHMM.test(w.end)) return 'window times must be HH:MM';
    if (w.start === w.end) return 'a time band needs a start time and a different end time';
  }
  for (let d = 0; d < 7; d++) if ((s.windows as any[]).filter(w => w.days.includes(d)).length > MAX_BANDS) return `${DAY_NAMES[d]} has more than ${MAX_BANDS} time bands: a day takes at most ${MAX_BANDS}`;
  if (s.holidays !== undefined && (!Array.isArray(s.holidays) || !(s.holidays as unknown[]).every(h => typeof h === 'string' && DATE.test(h)))) return 'holidays must be YYYY-MM-DD dates';
  return undefined;
}

const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/**
 * Is the schedule open at `at`? `tzOffsetMinutes` is the site's offset from UTC (SAST = 120).
 * A window whose end is before its start runs past midnight (e.g. 22:00-06:00 belongs to the day it starts on).
 * Holidays close the schedule for the whole local day.
 */
export function isOpen(s: Schedule | undefined, at: Date, tzOffsetMinutes = 0): boolean {
  if (!s) return true; // no schedule = always open
  const local = new Date(at.getTime() + tzOffsetMinutes * 60_000);
  const date = local.toISOString().slice(0, 10);
  const prevDate = new Date(local.getTime() - 86_400_000).toISOString().slice(0, 10);
  const day = local.getUTCDay(), prevDay = (day + 6) % 7;
  const now = local.getUTCHours() * 60 + local.getUTCMinutes();
  const holiday = (d: string) => !!s.holidays?.includes(d);
  for (const w of s.windows) {
    const a = mins(w.start), b = mins(w.end);
    if (a < b) { if (w.days.includes(day) && !holiday(date) && now >= a && now < b) return true; }
    else if (a > b) { // crosses midnight
      if (w.days.includes(day) && !holiday(date) && now >= a) return true;
      if (w.days.includes(prevDay) && !holiday(prevDate) && now < b) return true;
    } // a === b: empty window
  }
  return false;
}
