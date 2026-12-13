import type { Schedule } from './types.ts';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A schedule (an access time zone) holds up to this many time bands (a start and an end time) for each day of the week. */
export const MAX_BANDS = 5;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function validateSchedule(s: { name?: unknown; windows?: unknown; holidays?: unknown; onHoliday?: unknown; holidayWindows?: unknown }): string | undefined {
  if (typeof s.name !== 'string' || !s.name.trim()) return 'name required';
  if (!Array.isArray(s.windows)) return 'windows must be a list';
  if (s.windows.length > MAX_BANDS * 7) return `a schedule has at most ${MAX_BANDS} time bands (start and end times) for each day of the week`;
  for (const w of s.windows as any[]) {
    if (!Array.isArray(w?.days) || !w.days.length || !w.days.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) return 'window days must be 0 (Sunday) to 6';
    if (!HHMM.test(w.start) || !HHMM.test(w.end)) return 'window times must be HH:MM';
    if (w.start === w.end) return 'a time band needs a start time and a different end time';
  }
  for (let d = 0; d < 7; d++) if ((s.windows as any[]).filter(w => w.days.includes(d)).length > MAX_BANDS) return `${DAY_NAMES[d]} has more than ${MAX_BANDS} time bands: a day takes at most ${MAX_BANDS}`;
  if (s.onHoliday !== undefined && !['normal', 'closed', 'bands'].includes(s.onHoliday as string)) return 'onHoliday must be normal, closed or bands';
  if (s.holidayWindows !== undefined) {
    if (!Array.isArray(s.holidayWindows) || s.holidayWindows.length > MAX_BANDS) return `public holidays take at most ${MAX_BANDS} time bands`;
    for (const w of s.holidayWindows as any[]) { if (!HHMM.test(w?.start) || !HHMM.test(w?.end)) return 'holiday times must be HH:MM'; if (w.start === w.end) return 'a time band needs a start time and a different end time'; }
  }
  if (s.holidays !== undefined && (!Array.isArray(s.holidays) || !(s.holidays as unknown[]).every(h => typeof h === 'string' && DATE.test(h)))) return 'holidays must be YYYY-MM-DD dates';
  return undefined;
}

const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/** Says whether a date is a public holiday of the account's calendar. */
export type Calendar = (date: string) => boolean;
/**
 * The time bands a schedule has on one date. Its own closed dates give none. On a public holiday of the calendar the schedule's own
 * choice counts: as a normal day, closed, or its holiday times.
 */
export function bandsOn(s: Schedule, date: string, day: number, cal?: Calendar): { start: string; end: string }[] {
  if (s.holidays?.includes(date)) return [];
  if ((cal ?? ((d: string) => !!s.calendar?.includes(d)))(date)) { if (s.onHoliday === 'closed') return []; if (s.onHoliday === 'bands') return s.holidayWindows ?? []; }
  return s.windows.filter(w => w.days.includes(day));
}
/**
 * Is the schedule open at `at`? `tzOffsetMinutes` is the site's offset from UTC (SAST = 120).
 * A window whose end is before its start runs past midnight (e.g. 22:00-06:00 belongs to the day it starts on).
 */
export function isOpen(s: Schedule | undefined, at: Date, tzOffsetMinutes = 0, cal?: Calendar): boolean {
  if (!s) return true; // no schedule = always open
  const local = new Date(at.getTime() + tzOffsetMinutes * 60_000);
  const date = local.toISOString().slice(0, 10), prevDate = new Date(local.getTime() - 86_400_000).toISOString().slice(0, 10);
  const day = local.getUTCDay(), now = local.getUTCHours() * 60 + local.getUTCMinutes();
  for (const w of bandsOn(s, date, day, cal)) { const a = mins(w.start), b = mins(w.end); if (a < b ? now >= a && now < b : now >= a) return true; }
  for (const w of bandsOn(s, prevDate, (day + 6) % 7, cal)) { const a = mins(w.start), b = mins(w.end); if (a > b && now < b) return true; }   // the tail of a band that began yesterday
  return false;
}

/** One day: the stretches, in minutes from midnight, when access is allowed. */
export type DayBands = [number, number][];
/** The week a schedule allows, day by day. A band past midnight is split: the part after midnight falls on the next day. */
export function weekOf(s: Schedule | undefined): DayBands[] {
  const days: DayBands[] = Array.from({ length: 7 }, () => []);
  if (!s) return days.map(() => [[0, 1440]] as DayBands);            // no schedule: always
  for (const w of s.windows) for (const d of w.days) {
    const a = mins(w.start), b = mins(w.end);
    if (a < b) days[d].push([a, b]); else if (a > b) { days[d].push([a, 1440]); if (b > 0) days[(d + 1) % 7].push([0, b]); }
  }
  return days.map(mergeBands);
}
export function mergeBands(list: DayBands): DayBands {
  const out: DayBands = [];
  for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) { const last = out[out.length - 1]; if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]); }
  return out;
}


/**
 * What a person may do today at a terminal that only knows "these times, every day": the bands of today, from every schedule of
 * the groups that give them this terminal. `null` means no restriction (a group without a schedule). A holiday closes that schedule for the day.
 */
export function todaysBands(schedules: (Schedule | undefined)[], at: Date, tzOffsetMinutes: number, cal?: Calendar): DayBands | null {
  const local = new Date(at.getTime() + tzOffsetMinutes * 60_000), day = local.getUTCDay(), date = local.toISOString().slice(0, 10), yesterday = new Date(local.getTime() - 86_400_000).toISOString().slice(0, 10);
  let out: DayBands = [];
  for (const s of schedules) {
    if (!s) return null;
    // today's own bands (a public holiday may close them or swap them), and the early-morning tail of a band that began yesterday
    const own: DayBands = bandsOn(s, date, day, cal).map(w => { const a = mins(w.start), b = mins(w.end); return (a < b ? [a, b] : [a, 1440]) as [number, number]; });
    const tail: DayBands = bandsOn(s, yesterday, (day + 6) % 7, cal).filter(w => mins(w.end) < mins(w.start) && mins(w.end) > 0).map(w => [0, mins(w.end)] as [number, number]);
    out = mergeBands([...out, ...own, ...tail]);
  }
  return out;
}
/** Fit a day's bands into the few a terminal can hold, by joining the ones closest together. Never takes access away; may give a little more. */
export function fitBands(bands: DayBands, max: number): { bands: DayBands; widened: boolean } {
  const b = mergeBands(bands.map(x => [...x] as [number, number])); let widened = false;
  while (b.length > max) { let at = 0; for (let i = 1; i < b.length - 1; i++) if (b[i + 1][0] - b[i][1] < b[at + 1][0] - b[at][1]) at = i; b.splice(at, 2, [b[at][0], b[at + 1][1]]); widened = true; }
  return { bands: b, widened };
}
