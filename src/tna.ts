import { randomUUID } from 'node:crypto';
import type { AccessEvent, Person } from './types.ts';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { recogniseDays } from './recognise.ts';

/** A break in a shift. A paid break (a tea break) stays in the paid hours; an unpaid one (lunch) is taken off them. */
export interface ShiftBreak { name: string; minutes: number; paid: boolean }
/** `breakMinutes` is the unpaid break time in total: the sum of the unpaid `breaks` when the shift lists its breaks. */
export interface Shift { id: string; tenantId: string; name: string; start: string; end: string; breakMinutes: number; graceLateMinutes: number; graceEarlyMinutes: number; days: number[]; breaks?: ShiftBreak[];
  /** What happens to time beyond the shift, and to work on a rest day, a Sunday or a public holiday. `auto` (or unset): counted as the pay rules say. `none`: not allowed, so ignored. `pre`: counted only as far as it was authorised no later than the day itself. `post`: counted as far as it is authorised, before or afterwards. */
  overtime?: OvertimeMode;
  /** Overtime starts after this many paid minutes worked in the day (480 = after 8 hours). Unset: after the shift's own paid time. */
  overtimeAfterMinutes?: number;
  /** Time clocked before the shift starts is not counted: the day runs from the shift's start, however early the person clocks in. */
  countFromStart?: boolean;
  /** Paid time up to the shift's end is at most the shift's own paid time, so a short lunch or an early start adds nothing: only time worked after the shift's end is added on top. */
  extraAfterEndOnly?: boolean;
  /** Time lost by coming late cannot be made up inside the shift: paid time up to the shift's end is at most the shift's paid time less the time late. */
  lateNoMakeUp?: boolean;
  /** Break times of day. A clock-out inside one counts as made at its start, and a clock-in inside one as made at its end, so nobody gains or loses by clocking a few minutes into a break. */
  breakBands?: BreakBand[] }
export interface BreakBand { from: string; to: string }
/** A clocking added by hand for a person: at a time, as a clock-in, a clock-out, or a plain clocking that alternates with the others. */
export interface ManualPunch { id: string; personId: string; time: string; kind: 'in' | 'out' | 'clock'; note: string; by: string; at: string }
/** A clocking from a terminal that is left out of the hours. The clocking itself stays in the door history. */
export interface IgnoredPunch { key: string; personId: string; time: string; note: string; by: string; at: string }
/** Rounding of a clocking, or of the time worked, to a multiple of `period` minutes: a remainder of `point` minutes or more rounds up, less rounds down. */
export interface Rounding { period: number; point: number }
/** `t` (ms) rounded as `r` says, on the site's clock. No rule: unchanged. */
export function roundClock(t: number, r: Rounding | undefined, off: number): number {
  if (!r || !r.period) return t;
  const local = Math.floor((t + off * MIN) / MIN), rem = ((local % r.period) + r.period) % r.period;
  return (local - rem + (rem >= r.point ? r.period : 0)) * MIN - off * MIN;
}
/** A length of time in minutes rounded as `r` says. */
export const roundMinutes = (m: number, r?: Rounding) => !r || !r.period ? m : m - (m % r.period) + (m % r.period >= r.point ? r.period : 0);
export type OvertimeMode = 'auto' | 'none' | 'pre' | 'post';
export const OVERTIME_MODES: Record<OvertimeMode, string> = { auto: 'Counted automatically', none: 'Not allowed: ignored', pre: 'Must be authorised beforehand', post: 'Authorised afterwards' };
/** Overtime authorised for one person on one day: so many minutes, by whom and when. Given by the end of that day it is planned overtime; given later, unplanned. */
export interface OtAuth { minutes: number; by: string; at: string; note?: string }
/** A limit on overtime in a week or a month, for one person, the people on a shift, an authorisation group, the people a user looks after, or everyone. */
export interface OtLimit { id: string; scope: 'person' | 'shift' | 'group' | 'user' | 'all'; key: string; period: 'week' | 'month'; plannedMin?: number; unplannedMin?: number }
export interface OtSettings { limits: OtLimit[]; /** From this share of a limit, or of the normal week, a person is listed as approaching. */ approachPercent: number; /** The normal working week in hours, for the approaching report only. */ weeklyHours: number }
/** The paid break time of a shift, in minutes. */
export const paidBreakMinutes = (s?: Shift) => (s?.breaks ?? []).filter(b => b.paid).reduce((t, b) => t + b.minutes, 0);
export interface TnaRules {
  /** Site clock as a fixed offset from UTC in minutes (SAST = 120). Daylight-saving regions are not supported. */
  tzOffsetMinutes: number;
  /** Overtime shorter than this is ignored. */
  minOvertimeMinutes: number;
  /** Overtime is rounded DOWN to a multiple of this (0 = no rounding). */
  overtimeRoundMinutes: number;
  overtimeRate: number; sundayRate: number; holidayRate: number;
  holidays: string[]; // YYYY-MM-DD
  /** A second punch by the same person at the same reader within this many seconds is ignored (double taps). 0 = keep all. */
  duplicatePunchSeconds: number;
  /** When on, time between clocking out and back in during the day is not paid (the larger of that time and the shift's break is deducted). */
  deductTimeOffSite: boolean;
  /** When on, someone rostered on a public holiday who does not work it is credited their normal shift hours. */
  payHolidayNotWorked: boolean;
  /** Night shift allowance: time worked between these two site times (HH:MM; the window may run past midnight) is counted as night allowance time. Both empty: no allowance.
   *  A night shift can start before the allowance does: a shift from 18:00 with an allowance from 22:00 earns it from 22:00 only. */
  nightFrom?: string; nightTo?: string;
  /** When on, the payroll export refuses while any day in the period that has passed is not approved. */
  payrollNeedsApproval?: boolean;
  /** How the payroll export writes time. Unset: hours and decimals, as before. */
  payrollTimeFormat?: TimeFormat;
  /** Hotlist: paid time this many minutes or more below the shift is short time. Unset: 15. */
  hotlistShortMinutes?: number;
  /** How lengths of time are shown on timesheets and reports. Absent: as before the choice existed (hours as decimals on reports, late and early and the timesheet in minutes). The payroll export is always in hours and decimals. */
  timeFormat?: TimeFormat;
  /** What the allowance adds for each of those hours, as a fraction of the hourly rate (0.1 = 10% more). Passed to payroll; nothing here is paid on it. */
  nightRate?: number;
  /** Rounding of the first clock-in, of the last clock-out and of the time worked, before anything is worked out from them. Unset: no rounding. The clockings themselves are kept and shown as they were made. */
  roundIn?: Rounding; roundOut?: Rounding; roundWorked?: Rounding;
}
// Typical South African practice (overtime 1.5x; Sunday and public holiday 2x for people who do not ordinarily work them).
// These are defaults only: confirm against your policies, agreements and the BCEA before paying anyone on them.
export const DEFAULT_RULES: TnaRules = { tzOffsetMinutes: 120, minOvertimeMinutes: 15, overtimeRoundMinutes: 0, overtimeRate: 1.5, sundayRate: 2, holidayRate: 2, holidays: [], duplicatePunchSeconds: 60, deductTimeOffSite: false, payHolidayNotWorked: false };

export type DayStatus = 'present' | 'absent' | 'rest' | 'worked_rest' | 'incomplete' | 'future';
export interface DayRow {
  personId: string; name: string; employeeNo: string; date: string; dayType: 'weekday' | 'sunday' | 'holiday' | 'rest'; shift: string;
  scheduledMin: number; firstIn?: string; lastOut?: string; workedMin: number;
  /** Minutes between clocking out and back in during the day (only known where readers tell in from out, or alternate). */
  awayMin: number;
  normalMin: number; overtimeMin: number; sundayMin: number; holidayMin: number; lateMin: number; earlyMin: number;
  status: DayStatus; edited: boolean; note?: string;
  /** The shift was chosen from where the clockings fell, by automatic shift recognition. */ recognised?: boolean;
  /** The day's clockings were generated: the person is on the list of people who do not clock. */ virtual?: boolean;
  /** How many times the person clocked out and back in during the day, and the break the shift allows (paid and unpaid together). */ breaks?: number; breakAllowedMin?: number;
  /** Minutes inside the night allowance window. Present only when the allowance is set. */ nightMin?: number;
  /** Set when the day has been approved: who by and when. An approved day is kept exactly as it was approved, whatever arrives or changes afterwards. */ approvedBy?: string; approvedAt?: string;
  /** Authorisation in levels: who signed which level, in order. The first signature keeps the day as it stood; the last one seals it. */ signs?: Sign[];
  /** Set when the day is sealed: its hours can no longer change, only notes be added. With one step of approval, an approved day is sealed. */ sealedAt?: string;
  /** Overtime, Sunday and public holiday time that counts, split by when it was authorised: by the end of the day itself (planned) or not (unplanned). */ otPlannedMin?: number; otUnplannedMin?: number;
  /** Worked beyond the shift but not counted: waiting for authorisation, or more than was authorised. */ otPendingMin?: number;
  /** Worked beyond a shift that allows no overtime: ignored. */ otIgnoredMin?: number;
  /** What was authorised for the day. */ otAuthorisedMin?: number;
  /** Notes added to an authorised day. They never change the hours. */ notes?: { by: string; at: string; text: string }[];
}
export interface Sign { levelId: string; level: string; by: string; at: string }
export interface AuthLevel { id: string; name: string }
/** People whose timesheets are authorised together, and who may sign each level for them. A person belongs to the first group that names them, else the first that has their department or branch. */
export interface AuthGroup { id: string; name: string; departments: string[]; branches: string[]; people: string[]; signers: Record<string, string[]> }
export interface AuthSettings { enabled: boolean; levels: AuthLevel[]; groups: AuthGroup[]; /** A full administrator may reopen a sealed timesheet, with a reason. */ reopen: boolean }
export interface Adjustment { personId: string; date: string; firstIn?: string; lastOut?: string; absent?: boolean; note: string; by: string; at: string }

const DAY = 86_400_000, MIN = 60_000, MANUAL = '(by hand)', VIRTUAL = '(virtual)';
/** The months, YYYY-MM, from one date to another. */
const monthsOf = (from: string, to: string) => { const out: string[] = []; for (let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7)); `${y}-${String(m).padStart(2, '0')}` <= to.slice(0, 7); m === 12 ? (y++, m = 1) : m++) out.push(`${y}-${String(m).padStart(2, '0')}`); return out; };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/, DATE = /^\d{4}-\d{2}-\d{2}$/;
const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
const ymd = (ms: number, off: number) => new Date(ms + off * MIN).toISOString().slice(0, 10);
const dow = (date: string) => new Date(date + 'T00:00:00Z').getUTCDay();
const addDays = (date: string, n: number) => new Date(Date.parse(date + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const localToMs = (date: string, minutes: number, off: number) => Date.parse(date + 'T00:00:00Z') + minutes * MIN - off * MIN;
/** The parts of a split shift as one shift for the day: from the first start to the last end, with the gaps between the parts counted as unpaid time, so the paid hours are the sum of the parts. */
export function joined(parts: Shift[]): Shift {
  const seg = parts.map(s => { const a = hm(s.start); let b = hm(s.end); if (b <= a) b += 1440; return { s, a, b }; }).sort((x, y) => x.a - y.a), first = seg[0].a, last = Math.max(...seg.map(x => x.b));
  const gaps = (last - first) - seg.reduce((t, x) => t + (x.b - x.a), 0), hhmm = (m: number) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { ...seg[0].s, name: seg.map(x => x.s.name).join(' + '), start: hhmm(first), end: hhmm(last), breakMinutes: Math.max(0, gaps) + seg.reduce((t, x) => t + x.s.breakMinutes, 0), breaks: seg.flatMap(x => x.s.breaks ?? []), ...(seg.some(x => x.s.breakBands?.length) ? { breakBands: seg.flatMap(x => x.s.breakBands ?? []) } : {}), graceEarlyMinutes: seg[seg.length - 1].s.graceEarlyMinutes };
}
export const hours = (min: number) => Math.round((min / 60) * 100) / 100;
/** How a length of time is shown: whole minutes (510), hours and minutes (8:30), or hours with decimals (8.5). */
export type TimeFormat = 'minutes' | 'hm' | 'decimal';
/** What puts a day on the hotlist, in the order they are listed. */
export const HOT_TYPES: Record<string, string> = { missing: 'Missing clocking', noshift: 'No shift', absent: 'Absent', short: 'Short time', otpending: 'Overtime not authorised', otignored: 'Past a shift with no overtime', overtime: 'Overtime', restday: 'Rest day, Sunday or holiday', late: 'Late', early: 'Left early', corrected: 'Corrected by hand' };
export const TIME_FORMATS: Record<TimeFormat, string> = { minutes: 'Minutes (510)', hm: 'Hours and minutes (8:30)', decimal: 'Hours and decimals (8.50)' };
export const TIME_UNIT: Record<TimeFormat, string> = { minutes: 'min', hm: 'h:mm', decimal: 'h' };
export function showTime(min: number, f: TimeFormat = 'decimal'): number | string {
  const m = Math.round(Number(min) || 0);
  return f === 'minutes' ? m : f === 'hm' ? `${m < 0 ? '-' : ''}${Math.floor(Math.abs(m) / 60)}:${String(Math.abs(m) % 60).padStart(2, '0')}` : hours(m);
}
/** A copy of the rows with every length of time (a field named ...Min) shown the chosen way. The names of the fields stay. */
export function showTimes<T extends Record<string, any>>(rows: T[], f: TimeFormat = 'decimal'): T[] {
  return rows.map(r => { const o: any = { ...r }; for (const k of Object.keys(o)) if (/Min$/.test(k) && typeof o[k] === 'number') o[k] = showTime(o[k], f); return o; });
}

export class TnaService {
  private svc: AccessService;
  /** Shift Register, when it is in use: the published roster decides a person's shift on a date, ahead of the fixed shift on their record. */
  roster?: { liveBetween(tenant: string, from: string, to: string): { shift: Map<string, string[]>; governed: Set<string> }; leaveBetween?(tenant: string, from: string, to: string): Map<string, string> };
  /** Automatic shift recognition, when it is set up: the rules that apply to a person, and where a shift is used. */
  /** Rules for one person where they differ from everyone else's: how the day is counted, bonus break time, and normal time up to so many minutes on a day of the week. */
  personRules?: { all(tenant: string): Map<string, { count?: 'firstLast' | 'pairs'; bonusBreakMin?: number; normalUpToByDay?: Record<string, number> }> };
  recog?: { rulesFor(tenant: string): ((p: { id: string; department?: string; branch?: string }) => import('./recognise.ts').RecogRule[] | undefined) | undefined; usesOf(tenant: string, shiftId: string): string[] };
  constructor(svc: AccessService) { this.svc = svc; }
  private get store() { return this.svc.store; }

  // ---- configuration
  rules(tenant: string): TnaRules {
    const raw = this.store.getSetting(tenant, 'tna.rules');
    return { ...DEFAULT_RULES, ...(raw ? JSON.parse(raw) : {}) };
  }
  setRules(tenant: string, input: Partial<TnaRules>, actor = 'system'): TnaRules {
    const r = { ...this.rules(tenant), ...input };
    if ((r.timeFormat as any) === '' || r.timeFormat === null) delete r.timeFormat;
    if (r.timeFormat !== undefined && !(r.timeFormat in TIME_FORMATS)) throw new HttpError(400, 'show time as minutes, hours and minutes, or hours and decimals');
    if (r.hotlistShortMinutes !== undefined) { r.hotlistShortMinutes = Number(r.hotlistShortMinutes); if (!Number.isInteger(r.hotlistShortMinutes) || r.hotlistShortMinutes < 1 || r.hotlistShortMinutes > 240) throw new HttpError(400, 'short time on the hotlist starts at 1 to 240 minutes'); }
    if ((r.payrollTimeFormat as any) === '' || r.payrollTimeFormat === null) delete r.payrollTimeFormat;
    if (r.payrollTimeFormat !== undefined && !(r.payrollTimeFormat in TIME_FORMATS)) throw new HttpError(400, 'the payroll export shows time as minutes, hours and minutes, or hours and decimals');
    r.nightFrom = r.nightFrom || ''; r.nightTo = r.nightTo || ''; if (!!r.nightFrom !== !!r.nightTo) throw new HttpError(400, 'the night allowance needs both a start and an end time, or neither');
    if (r.nightFrom && (!HHMM.test(r.nightFrom) || !HHMM.test(r.nightTo) || r.nightFrom === r.nightTo)) throw new HttpError(400, 'the night allowance times must be HH:MM, and different');
    r.nightRate = r.nightRate === undefined || (r.nightRate as any) === '' ? 0 : Number(r.nightRate); if (!Number.isFinite(r.nightRate) || r.nightRate < 0 || r.nightRate > 5) throw new HttpError(400, 'the night allowance rate must be 0 to 5 (0.1 is 10% more)');
    if (!Number.isInteger(r.tzOffsetMinutes) || Math.abs(r.tzOffsetMinutes) > 14 * 60) throw new HttpError(400, 'tzOffsetMinutes must be a whole number of minutes between -840 and 840');
    for (const k of ['minOvertimeMinutes', 'overtimeRoundMinutes'] as const) if (!Number.isInteger(r[k]) || r[k] < 0 || r[k] > 240) throw new HttpError(400, `${k} must be 0-240`);
    for (const k of ['overtimeRate', 'sundayRate', 'holidayRate'] as const) if (typeof r[k] !== 'number' || r[k] < 1 || r[k] > 5) throw new HttpError(400, `${k} must be between 1 and 5`);
    if (!Number.isInteger(r.duplicatePunchSeconds) || r.duplicatePunchSeconds < 0 || r.duplicatePunchSeconds > 600) throw new HttpError(400, 'duplicatePunchSeconds must be 0-600');
    for (const k of ['deductTimeOffSite', 'payHolidayNotWorked'] as const) if (typeof r[k] !== 'boolean') throw new HttpError(400, `${k} must be true or false`);
    if (!Array.isArray(r.holidays) || !r.holidays.every(h => typeof h === 'string' && DATE.test(h))) throw new HttpError(400, 'holidays must be YYYY-MM-DD dates');
    r.holidays = [...new Set(r.holidays)].sort();
    for (const k of ['roundIn', 'roundOut', 'roundWorked'] as const) {     // a period of 0, or nothing, switches that rounding off
      const v: any = r[k]; if (v === undefined || v === null || !Number(v.period)) { delete r[k]; continue; }
      const period = Number(v.period), point = Number(v.point);
      if (!Number.isInteger(period) || period < 2 || period > 60 || 60 % period) throw new HttpError(400, 'round to 2, 3, 4, 5, 6, 10, 12, 15, 20, 30 or 60 minutes');
      if (!Number.isInteger(point) || point < 1 || point > period) throw new HttpError(400, `the rounding point is 1 to ${period} minutes: from that many minutes on, the time rounds up`);
      r[k] = { period, point };
    }
    this.store.setSetting(tenant, 'tna.rules', JSON.stringify(r));
    this.store.audit(tenant, actor, 'tna.rules', r);
    return r;
  }
  saveShift(tenant: string, input: Partial<Shift> & { name: string }, actor = 'system'): Shift {
    if (typeof input.name !== 'string' || !input.name.trim()) throw new HttpError(400, 'name required');
    if (!HHMM.test(String(input.start)) || !HHMM.test(String(input.end))) throw new HttpError(400, 'start and end must be HH:MM');
    if (input.start === input.end) throw new HttpError(400, 'a shift cannot start and end at the same time');
    const s: Shift = { breakMinutes: 0, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5], ...input, id: input.id ?? randomUUID(), tenantId: tenant } as Shift;
    if (input.breaks !== undefined) {                                  // the breaks listed one by one: the unpaid ones add up to the time taken off
      if (!Array.isArray(input.breaks) || input.breaks.length > 8) throw new HttpError(400, 'a shift has at most 8 breaks');
      s.breaks = input.breaks.map((b: any) => { const name = String(b?.name ?? '').trim().slice(0, 40) || 'Break', minutes = Number(b?.minutes); if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw new HttpError(400, `${name}: 1 to 240 minutes`); return { name, minutes, paid: b?.paid === true }; });
      s.breakMinutes = s.breaks.filter(b => !b.paid).reduce((t, b) => t + b.minutes, 0); if (!s.breaks.length) delete s.breaks;
    }
    if ((s.overtime as any) === '' || s.overtime === null || s.overtime === 'auto') delete s.overtime; if (s.overtime !== undefined && !(s.overtime in OVERTIME_MODES)) throw new HttpError(400, 'overtime on a shift is counted automatically, not allowed, authorised beforehand or authorised afterwards');
    if ((s.overtimeAfterMinutes as any) === '' || s.overtimeAfterMinutes === null) delete s.overtimeAfterMinutes; if (s.overtimeAfterMinutes !== undefined) { s.overtimeAfterMinutes = Number(s.overtimeAfterMinutes); if (!Number.isInteger(s.overtimeAfterMinutes) || s.overtimeAfterMinutes < 60 || s.overtimeAfterMinutes > 960) throw new HttpError(400, 'overtime starts after 1 to 16 hours worked'); }
    if (s.breakBands !== undefined) {
      if (!Array.isArray(s.breakBands) || s.breakBands.length > 8) throw new HttpError(400, 'a shift has at most 8 break times');
      s.breakBands = s.breakBands.map((b: any) => { const from = String(b?.from ?? ''), to = String(b?.to ?? ''); if (!HHMM.test(from) || !HHMM.test(to) || from === to) throw new HttpError(400, 'a break time needs a start and an end, HH:MM, and they must differ'); if ((hm(to) - hm(from) + 1440) % 1440 > 240) throw new HttpError(400, `the break from ${from} to ${to} is longer than 4 hours`); return { from, to }; });
      if (!s.breakBands.length) delete s.breakBands;
    }
    for (const k of ['countFromStart', 'extraAfterEndOnly', 'lateNoMakeUp'] as const) { if (s[k] !== undefined && typeof s[k] !== 'boolean') throw new HttpError(400, `${k} must be true or false`); if (!s[k]) delete s[k]; }
    if (!Array.isArray(s.days) || !s.days.length || !s.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) throw new HttpError(400, 'days must be 0 (Sunday) to 6');
    for (const k of ['breakMinutes', 'graceLateMinutes', 'graceEarlyMinutes'] as const) if (!Number.isInteger(s[k]) || s[k] < 0 || s[k] > 240) throw new HttpError(400, `${k} must be 0-240`);
    const len = (hm(s.end) - hm(s.start) + 1440) % 1440;
    if (s.breakMinutes >= len) throw new HttpError(400, 'break is longer than the shift'); if (s.breakMinutes + paidBreakMinutes(s) >= len) throw new HttpError(400, 'the breaks are longer than the shift');
    this.store.saveShift(tenant, s);
    this.store.audit(tenant, actor, 'tna.shift.save', { id: s.id, name: s.name });
    return s;
  }
  deleteShift(tenant: string, id: string, actor = 'system') {
    const user = this.store.listPeople(tenant).find(p => p.shiftId === id);
    if (user) throw new HttpError(409, `shift is assigned to ${user.firstName} ${user.lastName}`);
    const used = this.recog?.usesOf(tenant, id) ?? []; if (used.length) throw new HttpError(409, `shift is used by automatic shift recognition (${used.join(', ')}): take it out of those rules first`);
    this.store.deleteShift(tenant, id); this.store.audit(tenant, actor, 'tna.shift.delete', { id });
  }
  shifts(tenant: string): Shift[] { return this.store.listShifts(tenant); }

  adjust(tenant: string, a: { personId: string; date: string; firstIn?: string; lastOut?: string; absent?: boolean; note: string }, actor: string, now = Date.now()): Adjustment {
    if (DATE.test(String(a?.date)) && this.approved(tenant, a.date, a.date, a.personId).size) throw new HttpError(409, 'This day is approved. Take the approval off before correcting it.');
    const p = this.store.getPerson(tenant, a.personId);
    if (!p) throw new HttpError(404, 'person not found');
    if (!DATE.test(String(a.date))) throw new HttpError(400, 'date must be YYYY-MM-DD');
    if (!a.note || !String(a.note).trim()) throw new HttpError(400, 'a note explaining the change is required');
    for (const k of ['firstIn', 'lastOut'] as const) if (a[k] !== undefined && Number.isNaN(Date.parse(a[k]!))) throw new HttpError(400, `${k} must be an ISO time`);
    if (a.firstIn && a.lastOut && Date.parse(a.lastOut) <= Date.parse(a.firstIn)) throw new HttpError(400, 'lastOut must be after firstIn');
    if (a.firstIn && Date.parse(a.firstIn) > now + DAY) throw new HttpError(400, 'times in the future are not allowed');
    const rec: Adjustment = { personId: a.personId, date: a.date, firstIn: a.firstIn, lastOut: a.lastOut, absent: a.absent, note: String(a.note).slice(0, 300), by: actor, at: new Date(now).toISOString() };
    this.store.saveAdjust(tenant, a.personId, a.date, rec);
    this.store.audit(tenant, actor, 'tna.adjust', { personId: a.personId, date: a.date, note: rec.note });
    return rec;
  }
  removeAdjustment(tenant: string, personId: string, date: string, actor: string) {
    if (DATE.test(date) && this.approved(tenant, date, date, personId).size) throw new HttpError(409, 'This day is approved. Take the approval off before correcting it.');
    this.store.deleteAdjust(tenant, personId, date); this.store.audit(tenant, actor, 'tna.adjust.remove', { personId, date });
  }

  // ---- computation
  /** Daily timesheet rows for everyone linked to T&A (or one person) between two local dates, inclusive. */
  // ---- approval: a day, once approved, is kept as it was and cannot be corrected until the approval is taken off
  apprIndex(tenant: string): Record<string, string[]> { try { return JSON.parse(this.store.getSetting(tenant, 'tna.appr.index') ?? '{}'); } catch { return {}; } }
  apprDoc(tenant: string, month: string, personId: string): Record<string, DayRow> { try { return JSON.parse(this.store.getSetting(tenant, `tna.appr.${month}.${personId}`) ?? '{}'); } catch { return {}; } }
  /** The approved days in a period, as they were approved ("personId|date"). */
  private approved(tenant: string, from: string, to: string, personId?: string): Map<string, DayRow> {
    const out = new Map<string, DayRow>(), idx = this.apprIndex(tenant);
    for (const month of Object.keys(idx)) { if (month < from.slice(0, 7) || month > to.slice(0, 7)) continue; for (const pid of idx[month]) { if (personId && pid !== personId) continue; for (const [d, row] of Object.entries(this.apprDoc(tenant, month, pid))) if (d >= from && d <= to) out.set(pid + '|' + d, row); } }
    return out;
  }
  /** Approve the days of a period that have passed, for some people or for everyone. A person with a missing clock-in or clock-out on any of those days is left out whole, and named, until it is corrected. Days already approved are left as they are. */
  approve(tenant: string, input: { from: string; to: string; personIds?: string[] }, actor: string, now = Date.now(), only?: Set<string>) {
    if (this.authSettings(tenant).enabled) throw new HttpError(409, 'Timesheets are authorised in levels here. Use Authorise on the Time Register screen.');
    const today = ymd(now, this.rules(tenant).tzOffsetMinutes), want = input.personIds?.length ? new Set(input.personIds.map(String)) : undefined;
    const all = this.timesheet(tenant, String(input.from), String(input.to), undefined, now).filter(r => r.date < today && !r.approvedAt && (!want || want.has(r.personId)) && (!only || only.has(r.personId)));
    const bad = new Map(all.filter(r => r.status === 'incomplete').map(r => [r.personId, r.name])), rows = all.filter(r => !bad.has(r.personId));
    const idx = this.apprIndex(tenant), at = new Date(now).toISOString(), docs = new Map<string, Record<string, DayRow>>(), people = new Set<string>();
    for (const r of rows) { const month = r.date.slice(0, 7), key = `${month}.${r.personId}`, doc = docs.get(key) ?? this.apprDoc(tenant, month, r.personId); doc[r.date] = { ...r, approvedBy: actor, approvedAt: at }; docs.set(key, doc); people.add(r.personId); if (!(idx[month] ??= []).includes(r.personId)) idx[month].push(r.personId); }
    for (const [key, doc] of docs) this.store.setSetting(tenant, 'tna.appr.' + key, JSON.stringify(doc)); if (rows.length) this.store.setSetting(tenant, 'tna.appr.index', JSON.stringify(idx));
    this.store.audit(tenant, actor, 'tna.approve', { from: input.from, to: input.to, people: people.size, days: rows.length, skipped: bad.size }); return { people: people.size, days: rows.length, skipped: [...bad.values()].sort() };
  }

  // ---- authorisation in levels: groups of employees, each level signed in order by the users named for it, and a seal after the last
  /** When a kept day counts as sealed: after its last level, or, with one step of approval (or a day approved before levels were switched on), once approved. */
  private sealedAt(r: DayRow, a: AuthSettings): string | undefined { return r.sealedAt ?? (r.approvedAt && (!a.enabled || !r.signs) ? r.approvedAt : undefined); }
  authSettings(tenant: string): AuthSettings {
    try { const v = JSON.parse(this.store.getSetting(tenant, 'tna.auth') ?? '{}'); return { enabled: v.enabled === true, levels: Array.isArray(v.levels) ? v.levels : [], groups: Array.isArray(v.groups) ? v.groups : [], reopen: v.reopen === true }; } catch { return { enabled: false, levels: [], groups: [], reopen: false }; }
  }
  setAuthSettings(tenant: string, input: any, actor: string): AuthSettings {
    const old = this.authSettings(tenant), bad = (m: string) => new HttpError(400, m), text = (v: unknown, what: string, max = 60) => { const t = String(v ?? '').trim(); if (!t || t.length > max) throw bad(`${what} needs a name of at most ${max} characters`); return t; };
    const list = (v: unknown, what: string, max: number) => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > max || !v.every(x => typeof x === 'string' && x.length <= 120)) throw bad(`${what} is not a valid list`); return [...new Set((v as string[]).map(x => x.trim()).filter(Boolean))]; };
    const rawLevels = input?.levels === undefined ? old.levels : input.levels; if (!Array.isArray(rawLevels) || rawLevels.length > 6) throw bad('there can be at most 6 levels of authorisation');
    const levels: AuthLevel[] = rawLevels.map((l: any) => ({ id: typeof l?.id === 'string' && /^[\w-]{1,40}$/.test(l.id) ? l.id : randomUUID().slice(0, 8), name: text(l?.name, 'each level', 40) }));
    if (new Set(levels.map(l => l.name.toLowerCase())).size !== levels.length || new Set(levels.map(l => l.id)).size !== levels.length) throw bad('two levels have the same name');
    const rawGroups = input?.groups === undefined ? old.groups : input.groups; if (!Array.isArray(rawGroups) || rawGroups.length > 200) throw bad('there can be at most 200 groups');
    const groups: AuthGroup[] = rawGroups.map((g: any) => { const signers: Record<string, string[]> = {}; for (const l of levels) signers[l.id] = list(g?.signers?.[l.id], 'the users of a level', 50).map(u => u.toLowerCase());
      return { id: typeof g?.id === 'string' && /^[\w-]{1,40}$/.test(g.id) ? g.id : randomUUID().slice(0, 8), name: text(g?.name, 'each group'), departments: list(g?.departments, 'the departments', 200), branches: list(g?.branches, 'the branches', 200), people: list(g?.people, 'the people', 5000), signers }; });
    if (new Set(groups.map(g => g.name.toLowerCase())).size !== groups.length) throw bad('two groups have the same name');
    const enabled = input?.enabled === undefined ? old.enabled : input.enabled === true; if (enabled && !levels.length) throw bad('add at least one level before switching authorisation in levels on');
    const next: AuthSettings = { enabled, levels, groups, reopen: input?.reopen === undefined ? old.reopen : input.reopen === true };
    this.store.setSetting(tenant, 'tna.auth', JSON.stringify(next)); this.store.audit(tenant, actor, 'tna.auth.settings', { enabled, levels: levels.map(l => l.name), groups: groups.length, reopen: next.reopen }); return next;
  }
  private groupOf(p: { id: string; department?: string; branch?: string }, a: AuthSettings): AuthGroup | undefined { return a.groups.find(g => g.people.includes(p.id)) ?? a.groups.find(g => (!!p.department && g.departments.includes(p.department)) || (!!p.branch && g.branches.includes(p.branch))); }
  /** Whether this user may sign a level for a person: a full administrator may sign any level; otherwise the user must be named for that level in the person's group. */
  private maySign(g: AuthGroup | undefined, levelId: string, actor: string, admin: boolean) { return admin || !!g?.signers[levelId]?.includes(actor.toLowerCase()); }
  private mayTouch(g: AuthGroup | undefined, actor: string, admin: boolean) { return admin || Object.values(g?.signers ?? {}).some(u => u.includes(actor.toLowerCase())); }
  private people(tenant: string) { return new Map(this.store.listPeople(tenant).map(p => [p.id, p])); }
  /** Sign the next level of each day that has passed, for the people asked for, where this user may sign that level. The first signature keeps the day exactly as it stands; the last seals it. A person with a missing clocking in the period is left out whole and named. */
  sign(tenant: string, input: { from: string; to: string; personIds?: string[]; all?: boolean }, actor: string, admin: boolean, now = Date.now(), only?: Set<string>) {
    const a = this.authSettings(tenant); if (!a.enabled) throw new HttpError(409, 'Authorisation in levels is not switched on.');
    const today = ymd(now, this.rules(tenant).tzOffsetMinutes), want = input.personIds?.length ? new Set(input.personIds.map(String)) : undefined, people = this.people(tenant);
    const all = this.timesheet(tenant, String(input.from), String(input.to), undefined, now).filter(r => r.date < today && !r.sealedAt && r.status !== 'future' && r.status !== 'rest' && (!want || want.has(r.personId)) && (!only || only.has(r.personId)));
    const bad = new Map(all.filter(r => r.status === 'incomplete' && !r.approvedAt).map(r => [r.personId, r.name]));
    const idx = this.apprIndex(tenant), at = new Date(now).toISOString(), docs = new Map<string, Record<string, DayRow>>(), done = new Set<string>(); let signed = 0, sealed = 0, notMine = 0;
    for (const r of all) { if (bad.has(r.personId)) continue; const p = people.get(r.personId), g = p ? this.groupOf(p, a) : undefined, signs = [...(r.signs ?? [])]; let did = false;
      while (signs.length < a.levels.length) { const l = a.levels[signs.length]; if (!this.maySign(g, l.id, actor, admin)) break; signs.push({ levelId: l.id, level: l.name, by: actor, at }); did = true; if (!input.all) break; }
      if (!did) { notMine++; continue; }
      const full = signs.length >= a.levels.length, month = r.date.slice(0, 7), key = `${month}.${r.personId}`, doc = docs.get(key) ?? this.apprDoc(tenant, month, r.personId);
      doc[r.date] = { ...r, approvedBy: r.approvedBy ?? actor, approvedAt: r.approvedAt ?? at, signs, ...(full ? { sealedAt: at } : {}) }; docs.set(key, doc); done.add(r.personId); signed++; if (full) sealed++;
      if (!(idx[month] ??= []).includes(r.personId)) idx[month].push(r.personId); }
    for (const [key, doc] of docs) this.store.setSetting(tenant, 'tna.appr.' + key, JSON.stringify(doc)); if (signed) this.store.setSetting(tenant, 'tna.appr.index', JSON.stringify(idx));
    this.store.audit(tenant, actor, 'tna.auth.sign', { from: input.from, to: input.to, people: done.size, days: signed, sealed, skipped: bad.size });
    return { people: done.size, days: signed, sealed, notMine, skipped: [...bad.values()].sort() };
  }
  /** Where each person's timesheet stands in a period: how many days each level has signed, how many are sealed, and what this user may sign next. */
  authStatus(tenant: string, from: string, to: string, actor: string, admin: boolean, now = Date.now(), only?: Set<string>) {
    const a = this.authSettings(tenant), today = ymd(now, this.rules(tenant).tzOffsetMinutes), people = this.people(tenant), m = new Map<string, any>();
    for (const r of this.timesheet(tenant, from, to, undefined, now)) { if (r.date >= today || r.status === 'future' || r.status === 'rest' || (only && !only.has(r.personId))) continue;
      const p = people.get(r.personId), g = p ? this.groupOf(p, a) : undefined, s = m.get(r.personId) ?? { personId: r.personId, name: r.name, employeeNo: r.employeeNo, group: g?.name ?? '', days: 0, levels: a.levels.map(() => 0), sealed: 0, incomplete: 0, mine: 0, canSendBack: this.mayTouch(g, actor, admin) };
      s.days++; if (r.sealedAt) s.sealed++; if (r.status === 'incomplete' && !r.approvedAt) s.incomplete++;
      const n = r.sealedAt && !r.signs ? a.levels.length : r.signs?.length ?? 0; for (let i = 0; i < n && i < s.levels.length; i++) s.levels[i]++;
      if (!r.sealedAt && n < a.levels.length && this.maySign(g, a.levels[n].id, actor, admin)) s.mine++; m.set(r.personId, s); }
    return { enabled: a.enabled, levels: a.levels.map(l => l.name), reopen: a.reopen && admin, rows: [...m.values()].sort((x, y) => (x.group ? 0 : 1) - (y.group ? 0 : 1) || x.group.localeCompare(y.group) || x.name.localeCompare(y.name)) };
  }
  /** Send timesheets back: the signatures come off, so the days can be corrected and are worked out afresh. A reason is required. A sealed day stays sealed, unless reopening is allowed and a full administrator does it. */
  sendBack(tenant: string, input: { from: string; to: string; personIds?: string[]; reason?: string }, actor: string, admin: boolean, only?: Set<string>) {
    const a = this.authSettings(tenant); if (!a.enabled) throw new HttpError(409, 'Authorisation in levels is not switched on.');
    const reason = String(input.reason ?? '').trim(); if (reason.length < 3 || reason.length > 300) throw new HttpError(400, 'give the reason for sending the timesheets back (3 to 300 characters)');
    const from = String(input.from), to = String(input.to); if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be YYYY-MM-DD, in order');
    const want = input.personIds?.length ? new Set(input.personIds.map(String)) : undefined, people = this.people(tenant), idx = this.apprIndex(tenant), who = new Set<string>(); let days = 0, sealedKept = 0, reopened = 0;
    for (const month of Object.keys(idx)) { if (month < from.slice(0, 7) || month > to.slice(0, 7)) continue;
      idx[month] = idx[month].filter(pid => { if ((want && !want.has(pid)) || (only && !only.has(pid))) return true; const p = people.get(pid); if (!this.mayTouch(p ? this.groupOf(p, a) : undefined, actor, admin)) return true;
        const doc = this.apprDoc(tenant, month, pid); let n = 0; for (const d of Object.keys(doc)) { if (d < from || d > to) continue; if (this.sealedAt(doc[d], a)) { if (!(a.reopen && admin)) { sealedKept++; continue; } reopened++; } delete doc[d]; n++; }
        if (n) { days += n; who.add(pid); this.store.setSetting(tenant, `tna.appr.${month}.${pid}`, JSON.stringify(doc)); } return Object.keys(doc).length > 0; }); if (!idx[month].length) delete idx[month]; }
    this.store.setSetting(tenant, 'tna.appr.index', JSON.stringify(idx)); this.store.audit(tenant, actor, 'tna.auth.sendback', { from, to, people: who.size, days, reopened, reason }); return { people: who.size, days, sealedKept, reopened };
  }
  /** Add a note to an authorised day. The hours stay as they are. */
  addNote(tenant: string, input: { personId?: string; date?: string; text?: string }, actor: string, admin: boolean, now = Date.now(), only?: Set<string>) {
    const pid = String(input.personId ?? ''), date = String(input.date ?? ''), text = String(input.text ?? '').trim(); if (!DATE.test(date)) throw new HttpError(400, 'the date must be YYYY-MM-DD'); if (!text || text.length > 500) throw new HttpError(400, 'a note needs 1 to 500 characters');
    const p = this.people(tenant).get(pid); if (!p || (only && !only.has(pid))) throw new HttpError(404, 'person not found'); if (!this.mayTouch(this.groupOf(p, this.authSettings(tenant)), actor, admin)) throw new HttpError(403, 'You are not named to authorise timesheets for this person.');
    const month = date.slice(0, 7), doc = this.apprDoc(tenant, month, pid), day = doc[date]; if (!day) throw new HttpError(409, 'This day has not been authorised yet. Until it is, use a correction; a note is for a day whose hours can no longer change.');
    day.notes = [...(day.notes ?? []), { by: actor, at: new Date(now).toISOString(), text }].slice(-50); this.store.setSetting(tenant, `tna.appr.${month}.${pid}`, JSON.stringify(doc)); this.store.audit(tenant, actor, 'tna.auth.note', { personId: pid, date }); return { notes: day.notes };
  }


  // ---- overtime: what a shift allows, authorisation before or after the work, limits, and who is approaching them
  /** Apply the shift's overtime rule to a day as worked out, and split what counts into planned and unplanned. */
  private otPolicy(row: DayRow, shift: Shift | undefined, a: OtAuth | undefined, off: number) {
    const bucket = row.holidayMin ? 'holidayMin' : row.sundayMin ? 'sundayMin' : 'overtimeMin', extra = row[bucket], mode = shift?.overtime ?? 'auto';
    if (a) row.otAuthorisedMin = a.minutes; if (!extra) return;
    if (mode === 'none') { row.otIgnoredMin = extra; row[bucket] = 0; return; }
    const paid = mode === 'auto' ? extra : Math.min(extra, a?.minutes ?? 0); if (paid < extra) { row.otPendingMin = extra - paid; row[bucket] = paid; }
    const planned = a && Date.parse(a.at) < localToMs(addDays(row.date, 1), 0, off) ? Math.min(paid, a.minutes) : 0;
    if (planned) row.otPlannedMin = planned; if (paid - planned) row.otUnplannedMin = paid - planned;
  }
  private otIndex(tenant: string): Record<string, string[]> { try { return JSON.parse(this.store.getSetting(tenant, 'tna.ot.index') ?? '{}'); } catch { return {}; } }
  private otDoc(tenant: string, month: string, pid: string): Record<string, OtAuth> { try { return JSON.parse(this.store.getSetting(tenant, `tna.ot.${month}.${pid}`) ?? '{}'); } catch { return {}; } }
  otAuths(tenant: string, from: string, to: string, personId?: string): Map<string, OtAuth> {
    const out = new Map<string, OtAuth>(), idx = this.otIndex(tenant);
    for (const month of Object.keys(idx)) { if (month < from.slice(0, 7) || month > to.slice(0, 7)) continue; for (const pid of idx[month]) { if (personId && pid !== personId) continue; for (const [d, x] of Object.entries(this.otDoc(tenant, month, pid))) if (d >= from && d <= to) out.set(pid + '|' + d, x); } }
    return out;
  }
  otSettings(tenant: string): OtSettings { try { const v = JSON.parse(this.store.getSetting(tenant, 'tna.ot.settings') ?? '{}'); return { limits: Array.isArray(v.limits) ? v.limits : [], approachPercent: v.approachPercent ?? 80, weeklyHours: v.weeklyHours ?? 45 }; } catch { return { limits: [], approachPercent: 80, weeklyHours: 45 }; } }
  setOtSettings(tenant: string, input: any, actor: string): OtSettings {
    const old = this.otSettings(tenant), bad = (m: string) => new HttpError(400, m), raw = input?.limits === undefined ? old.limits : input.limits; if (!Array.isArray(raw) || raw.length > 500) throw bad('there can be at most 500 overtime limits');
    const mins = (v: unknown, what: string) => { if (v === undefined || v === null || v === '') return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 60000) throw bad(`${what} must be 0 to 1,000 hours`); return n; };
    const limits: OtLimit[] = raw.map((l: any) => { if (!['person', 'shift', 'group', 'user', 'all'].includes(l?.scope)) throw bad('a limit is for a person, a shift, a group, a user or everyone'); if (!['week', 'month'].includes(l?.period)) throw bad('a limit runs per week or per month');
      const key = l.scope === 'all' ? '' : String(l?.key ?? '').trim(); if (l.scope !== 'all' && (!key || key.length > 120)) throw bad('choose who or what each limit is for'); const plannedMin = mins(l.plannedMin, 'planned overtime'), unplannedMin = mins(l.unplannedMin, 'unplanned overtime');
      if (plannedMin === undefined && unplannedMin === undefined) throw bad('each limit needs hours for planned overtime, unplanned overtime or both');
      return { id: typeof l?.id === 'string' && /^[\w-]{1,40}$/.test(l.id) ? l.id : randomUUID().slice(0, 8), scope: l.scope, key: l.scope === 'user' ? key.toLowerCase() : key, period: l.period, ...(plannedMin !== undefined ? { plannedMin } : {}), ...(unplannedMin !== undefined ? { unplannedMin } : {}) }; });
    const pct = input?.approachPercent === undefined ? old.approachPercent : Number(input.approachPercent), wk = input?.weeklyHours === undefined ? old.weeklyHours : Number(input.weeklyHours);
    if (!Number.isInteger(pct) || pct < 10 || pct > 100) throw bad('approaching starts at 10 to 100 percent'); if (!(wk >= 1 && wk <= 84)) throw bad('the normal week is 1 to 84 hours');
    const next = { limits, approachPercent: pct, weeklyHours: wk }; this.store.setSetting(tenant, 'tna.ot.settings', JSON.stringify(next)); this.store.audit(tenant, actor, 'tna.overtime.settings', { limits: limits.length, approachPercent: pct, weeklyHours: wk }); return next;
  }
  private otPeriod(l: { period: 'week' | 'month' }, date: string): [string, string] { if (l.period === 'week') { const m = addDays(date, -((dow(date) + 6) % 7)); return [m, addDays(m, 6)]; } const first = date.slice(0, 8) + '01', next = addDays(first, 32).slice(0, 8) + '01'; return [first, addDays(next, -1)]; }
  /** The people a limit covers. */
  private otScope(tenant: string, l: OtLimit, a = this.authSettings(tenant)): Set<string> { const all = this.store.listPeople(tenant);
    return l.scope === 'user' ? this.lookedAfter(tenant, l.key) ?? new Set() : new Set(all.filter(p => l.scope === 'all' || (l.scope === 'person' && p.id === l.key) || (l.scope === 'shift' && p.shiftId === l.key) || (l.scope === 'group' && this.groupOf(p, a)?.id === l.key)).map(p => p.id)); }
  private otLabel(tenant: string, l: OtLimit, a = this.authSettings(tenant)) { return l.scope === 'all' ? 'Everyone' : l.scope === 'person' ? (() => { const p = this.store.getPerson(tenant, l.key); return p ? `${p.firstName} ${p.lastName}` : 'A person no longer on file'; })() : l.scope === 'shift' ? `Shift: ${this.store.listShifts(tenant).find(x => x.id === l.key)?.name ?? '(removed)'}` : l.scope === 'group' ? `Group: ${a.groups.find(g => g.id === l.key)?.name ?? '(removed)'}` : `Employees of ${l.key}`; }
  /** Planned and unplanned overtime of some people between two dates: what counted on days that have passed, plus what is authorised for today and the days ahead (planned). */
  private otUsed(tenant: string, who: Set<string>, from: string, to: string, now: number, cache: Map<string, DayRow[]>) {
    const key = from + to, rows = cache.get(key) ?? this.timesheet(tenant, from, to, undefined, now); cache.set(key, rows); const today = ymd(now, this.rules(tenant).tzOffsetMinutes); let planned = 0, unplanned = 0, pending = 0;
    for (const r of rows) { if (!who.has(r.personId)) continue; if (r.date < today) { planned += r.otPlannedMin ?? 0; unplanned += r.otUnplannedMin ?? 0; pending += r.otPendingMin ?? 0; } else planned += r.otAuthorisedMin ?? 0; }
    return { planned, unplanned, pending };
  }
  /** Authorise overtime for people on one day or a run of days: so many minutes a day (0 takes an authorisation away). Given by the end of the day it is planned overtime; later, unplanned. A day already signed or approved is left as it is. A limit that would be passed refuses the whole request, unless a full administrator says to go over it. */
  authoriseOvertime(tenant: string, input: { personIds?: string[]; from?: string; to?: string; minutes?: number; note?: string; override?: boolean }, actor: string, admin: boolean, now = Date.now(), only?: Set<string>) {
    const from = String(input.from ?? ''), to = String(input.to || input.from || ''), minutes = Number(input.minutes), note = String(input.note ?? '').trim().slice(0, 200);
    if (!DATE.test(from) || !DATE.test(to) || to < from || addDays(from, 31) < to) throw new HttpError(400, 'give the day, or a first and last day at most a month apart');
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 960) throw new HttpError(400, 'authorise 0 to 16 hours a day');
    const ids = [...new Set((input.personIds ?? []).map(String))]; if (!ids.length || ids.length > 500) throw new HttpError(400, 'choose the people to authorise overtime for');
    const rules = this.rules(tenant), today = ymd(now, rules.tzOffsetMinutes), a = this.authSettings(tenant), people = this.people(tenant), shifts = new Map(this.store.listShifts(tenant).map(x => [x.id, x])), kept = this.approved(tenant, from, to), idx = this.otIndex(tenant), at = new Date(now).toISOString();
    const before = new Map<string, string | undefined>(), docs = new Map<string, Record<string, OtAuth>>(), done = new Set<string>(); let days = 0, locked = 0, late = 0, notMine = 0;
    for (const pid of ids) { const p = people.get(pid); if (!p || (only && !only.has(pid))) continue; if (!this.mayTouch(this.groupOf(p, a), actor, admin)) { notMine++; continue; }
      const mode = (p.shiftId ? shifts.get(p.shiftId)?.overtime : undefined) ?? 'auto';
      for (let d = from; d <= to; d = addDays(d, 1)) { if (kept.has(pid + '|' + d)) { locked++; continue; } if (mode === 'pre' && d < today && minutes > 0 && !admin) { late++; continue; }
        const month = d.slice(0, 7), key = `${month}.${pid}`; if (!docs.has(key)) { before.set(key, this.store.getSetting(tenant, 'tna.ot.' + key) ?? undefined); docs.set(key, this.otDoc(tenant, month, pid)); }
        const doc = docs.get(key)!; if (minutes) doc[d] = { minutes, by: actor, at, ...(note ? { note } : {}) }; else delete doc[d]; days++; done.add(pid); if (minutes && !(idx[month] ??= []).includes(pid)) idx[month].push(pid); } }
    if (notMine && !done.size) throw new HttpError(403, 'You are not named to authorise for these people.');
    if (late && !done.size) throw new HttpError(409, 'On this shift overtime must be authorised beforehand. Only a full administrator can authorise it after the day.');
    const check = minutes > 0 && !(admin && input.override === true), twoPeriods = to.slice(0, 7) !== from.slice(0, 7) || this.otPeriod({ period: 'week' }, from)[0] !== this.otPeriod({ period: 'week' }, to)[0], limitsNow = () => this.otLimitRows(tenant, from, now).concat(twoPeriods ? this.otLimitRows(tenant, to, now) : []), was = check ? limitsNow() : [];
    const oldIdx = this.store.getSetting(tenant, 'tna.ot.index') ?? undefined, write = (k: string, v: string | undefined) => this.store.setSetting(tenant, k, v ?? '{}');
    for (const [key, doc] of docs) write('tna.ot.' + key, JSON.stringify(doc)); write('tna.ot.index', JSON.stringify(idx));
    if (check) {   /* refused only where this authorisation itself takes a limit further over: overtime that was counted automatically may already be past it */
      const hit = limitsNow().map((r, i) => ({ r, planned: r.plannedLimitMin !== undefined && r.plannedMin > r.plannedLimitMin && r.plannedMin > was[i].plannedMin, unplanned: r.unplannedLimitMin !== undefined && r.unplannedMin > r.unplannedLimitMin && r.unplannedMin > was[i].unplannedMin })).find(x => (x.planned || x.unplanned) && [...done].some(pid => x.r.who.has(pid)));
      if (hit) { for (const key of docs.keys()) write('tna.ot.' + key, before.get(key)); write('tna.ot.index', oldIdx); const over = hit.r, planned = hit.planned;
        throw new HttpError(409, `This would pass an overtime limit: ${over.limit}, ${over.period}. ${planned ? 'Planned' : 'Unplanned'} overtime would be ${showTime(planned ? over.plannedMin : over.unplannedMin, 'hm')} against a limit of ${showTime((planned ? over.plannedLimitMin : over.unplannedLimitMin) ?? 0, 'hm')} (hours:minutes).${admin ? ' As a full administrator you can authorise it over the limit.' : ' Authorise less, or ask an administrator.'}`); } }
    this.store.audit(tenant, actor, 'tna.overtime.authorise', { from, to, people: done.size, days, minutes, ...(input.override ? { overLimit: true } : {}), ...(note ? { note } : {}) });
    return { people: done.size, days, minutes, planned: to >= today, locked, late, notMine };
  }
  /** Every limit against what has been used in the week or month that holds a date. */
  otLimitRows(tenant: string, date: string, now = Date.now(), only?: Set<string>) {
    const s = this.otSettings(tenant), a = this.authSettings(tenant), cache = new Map<string, DayRow[]>();
    return s.limits.map(l => { const [from, to] = this.otPeriod(l, date), who = this.otScope(tenant, l, a), u = this.otUsed(tenant, only ? new Set([...who].filter(x => only.has(x))) : who, from, to, now, cache);
      const share = (used: number, lim?: number) => lim === undefined ? 0 : lim ? used / lim : used ? 9.99 : 0, pct = Math.max(share(u.planned, l.plannedMin), share(u.unplanned, l.unplannedMin)) * 100;
      const kindOver = l.plannedMin !== undefined && u.planned > l.plannedMin ? 'planned' : l.unplannedMin !== undefined && u.unplanned > l.unplannedMin ? 'unplanned' : undefined;
      return { id: l.id, limit: this.otLabel(tenant, l, a), scope: l.scope, period: `${l.period} ${from} to ${to}`, people: who.size, plannedMin: u.planned, plannedLimitMin: l.plannedMin, unplannedMin: u.unplanned, unplannedLimitMin: l.unplannedMin, pendingMin: u.pending, percent: Math.round(Math.min(pct, 999)), status: kindOver ? 'Over the limit' : pct >= 100 ? 'At the limit' : pct >= s.approachPercent ? 'Approaching' : 'Within the limit', over: !!kindOver, kindOver, who }; });
  }
  /** Who is approaching overtime in the week that holds a date: paid time so far against the normal week, overtime so far, and how far along the tightest limit that covers them is. Only people approaching, in overtime or over a limit, unless everyone is asked for. */
  otApproaching(tenant: string, date: string, actor: string, q: { own?: boolean; all?: boolean } = {}, now = Date.now(), only?: Set<string>) {
    if (!DATE.test(date)) throw new HttpError(400, 'the date must be YYYY-MM-DD');
    const s = this.otSettings(tenant), [from, to] = this.otPeriod({ period: 'week' }, date), weekly = Math.round(s.weeklyHours * 60), own = this.lookedAfter(tenant, actor), useOwn = q.own !== false && !!own, limits = this.otLimitRows(tenant, date, now), m = new Map<string, any>(), ORDER = ['Over a limit', 'In overtime', 'Approaching', 'Clear'];
    for (const r of this.timesheet(tenant, from, to, undefined, now)) { if ((only && !only.has(r.personId)) || (useOwn && !own!.has(r.personId))) continue;
      const x = m.get(r.personId) ?? { personId: r.personId, name: r.name, employeeNo: r.employeeNo, paidMin: 0, plannedMin: 0, unplannedMin: 0, pendingMin: 0, authorisedAheadMin: 0 };
      x.paidMin += r.normalMin + r.overtimeMin + r.sundayMin + r.holidayMin; x.plannedMin += r.otPlannedMin ?? 0; x.unplannedMin += r.otUnplannedMin ?? 0; x.pendingMin += r.otPendingMin ?? 0; if (r.status === 'future') x.authorisedAheadMin += r.otAuthorisedMin ?? 0; m.set(r.personId, x); }
    const rows = [...m.values()].map(x => { const mine = limits.filter(l => l.who.has(x.personId)).sort((p, q2) => q2.percent - p.percent)[0], ot = x.plannedMin + x.unplannedMin;
      const status = mine?.over && (mine.scope === 'person' || ot + x.pendingMin + x.authorisedAheadMin > 0) ? ORDER[0] :   /* a limit shared with others counts against a person only when they have overtime in it themselves */ ot > 0 || x.paidMin >= weekly ? ORDER[1] : (mine && mine.percent >= s.approachPercent) || x.paidMin >= weekly * s.approachPercent / 100 || x.pendingMin > 0 ? ORDER[2] : ORDER[3];
      return { ...x, weekFrom: from, weekTo: to, weeklyMin: weekly, toGoMin: Math.max(0, weekly - x.paidMin), tightestLimit: mine ? `${mine.limit} (${mine.period.split(' ')[0]})` : '', limitPercent: mine?.percent ?? 0, status }; })
      .filter(x => q.all || x.status !== 'Clear').sort((x, y) => ORDER.indexOf(x.status) - ORDER.indexOf(y.status) || y.paidMin - x.paidMin);
    return { from, to, weeklyHours: s.weeklyHours, approachPercent: s.approachPercent, own: useOwn, rows };
  }
  // ---- the hotlist: only the days that need someone to look, for the people this user looks after
  /** The people a user looks after: those in the authorisation groups that name the user at any level. A user named nowhere has no list of their own. */
  private lookedAfter(tenant: string, actor: string): Set<string> | undefined {
    const a = this.authSettings(tenant), me = actor.toLowerCase(), mine = a.groups.filter(g => Object.values(g.signers).some(u => u.includes(me))); if (!mine.length) return undefined;
    return new Set(this.store.listPeople(tenant).filter(p => { const g = this.groupOf(p, a); return !!g && mine.includes(g); }).map(p => p.id));
  }
  /** Days that have passed, are not sealed, and where the hours cannot be taken as correct without a look: a missing clocking, an absence, late or early, short time, overtime, work on a rest day, Sunday or public holiday, no shift to measure against, or a correction made by hand. With `own`, only the people this user is named for. */
  hotlist(tenant: string, from: string, to: string, actor: string, q: { own?: boolean; type?: string; personId?: string } = {}, now = Date.now(), only?: Set<string>) {
    if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be YYYY-MM-DD, in order');
    const rules = this.rules(tenant), today = ymd(now, rules.tzOffsetMinutes), short = rules.hotlistShortMinutes ?? 15, a = this.authSettings(tenant), people = this.people(tenant), own = this.lookedAfter(tenant, actor), useOwn = q.own !== false && !!own;
    const counts: Record<string, number> = {}, rows: any[] = [], hot = new Set<string>(), seen = new Set<string>(); let days = 0;
    for (const r of this.timesheet(tenant, from, to, q.personId, now)) { if (r.date >= today || r.status === 'future' || r.sealedAt || (only && !only.has(r.personId)) || (useOwn && !own!.has(r.personId))) continue;
      seen.add(r.personId); if (r.status === 'rest') continue; days++;
      const issues: { type: string; label: string; minutes?: number }[] = [], add = (type: string, label: string, minutes?: number) => issues.push({ type, label, ...(minutes ? { minutes } : {}) });
      if (r.status === 'incomplete') add('missing', r.note || 'A clock-in or clock-out is missing');
      if (r.status === 'absent') add('absent', 'Absent, with no leave on record');
      if (!r.shift && r.status !== 'absent') add('noshift', 'No shift to measure the hours against');
      if (r.lateMin > 0) add('late', 'Late', r.lateMin);
      if (r.earlyMin > 0) add('early', 'Left early', r.earlyMin);
      if (r.status === 'present' && r.scheduledMin > 0 && r.scheduledMin - r.normalMin >= short) add('short', 'Short time', r.scheduledMin - r.normalMin);
      if (r.otPendingMin) add('otpending', 'Overtime not authorised', r.otPendingMin);
      if (r.otIgnoredMin) add('otignored', 'Worked past a shift with no overtime', r.otIgnoredMin);
      if (r.overtimeMin > 0) add('overtime', r.otPlannedMin && !r.otUnplannedMin ? 'Planned overtime' : r.otPlannedMin ? 'Overtime, part unplanned' : 'Unplanned overtime', r.overtimeMin);
      if (r.status === 'worked_rest' || r.sundayMin > 0 || r.holidayMin > 0) add('restday', r.holidayMin > 0 ? 'Worked on a public holiday' : r.sundayMin > 0 ? 'Worked on a Sunday' : 'Worked on a rest day', r.sundayMin + r.holidayMin || r.workedMin);
      if (r.edited) add('corrected', 'Corrected by hand' + (r.note ? `: ${r.note}` : ''));
      if (!issues.length) continue; for (const t of new Set(issues.map(i => i.type))) counts[t] = (counts[t] ?? 0) + 1; hot.add(r.personId);
      if (q.type && !issues.some(i => i.type === q.type)) continue;
      const p = people.get(r.personId), level = a.enabled ? a.levels[r.signs?.length ?? 0]?.name : undefined;
      rows.push({ personId: r.personId, name: r.name, employeeNo: r.employeeNo, department: p?.department ?? '', group: (p && this.groupOf(p, a)?.name) || '', date: r.date, shift: r.shift, firstIn: r.firstIn, lastOut: r.lastOut, scheduledMin: r.scheduledMin, workedMin: r.workedMin, issues, ...(a.enabled ? { waitingFor: level ?? '' } : {}), signed: !!r.approvedAt }); }
    const weight: Record<string, number> = { missing: 0, noshift: 1, absent: 2, otpending: 2.5, short: 3, otignored: 3.5, overtime: 4, restday: 5, late: 6, early: 7, corrected: 8 }, top = (x: any) => Math.min(...x.issues.map((i: any) => weight[i.type] ?? 9));
    rows.sort((x, y) => top(x) - top(y) || x.name.localeCompare(y.name) || x.date.localeCompare(y.date));
    return { from, to, own: useOwn, hasOwn: !!own, shortMinutes: short, people: seen.size, peopleHot: hot.size, peopleClear: seen.size - hot.size, days, counts, types: HOT_TYPES, rows };
  }
  /** Take approval off the days of a period, so they can be corrected and are worked out afresh. */
  unapprove(tenant: string, input: { from: string; to: string; personIds?: string[] }, actor: string, only?: Set<string>, levels = false) {
    if (!levels && this.authSettings(tenant).enabled) throw new HttpError(409, 'Timesheets are authorised in levels here. Use Send back on the Time Register screen.');
    const from = String(input.from), to = String(input.to); if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be YYYY-MM-DD, in order');
    const want = input.personIds?.length ? new Set(input.personIds.map(String)) : undefined, idx = this.apprIndex(tenant); let days = 0; const people = new Set<string>();
    for (const month of Object.keys(idx)) { if (month < from.slice(0, 7) || month > to.slice(0, 7)) continue; idx[month] = idx[month].filter(pid => { if ((want && !want.has(pid)) || (only && !only.has(pid))) return true; const doc = this.apprDoc(tenant, month, pid); let n = 0; for (const d of Object.keys(doc)) if (d >= from && d <= to) { delete doc[d]; n++; }
        if (n) { days += n; people.add(pid); this.store.setSetting(tenant, `tna.appr.${month}.${pid}`, JSON.stringify(doc)); } return Object.keys(doc).length > 0; }); if (!idx[month].length) delete idx[month]; }
    this.store.setSetting(tenant, 'tna.appr.index', JSON.stringify(idx)); this.store.audit(tenant, actor, 'tna.unapprove', { from, to, people: people.size, days }); return { people: people.size, days };
  }

  timesheet(tenant: string, from: string, to: string, personId?: string, now = Date.now(), trace?: (personId: string, date: string, evs: AccessEvent[]) => void): DayRow[] {
    if (!DATE.test(from) || !DATE.test(to)) throw new HttpError(400, 'from and to must be YYYY-MM-DD');
    if (to < from) throw new HttpError(400, 'to is before from');
    if ((Date.parse(to) - Date.parse(from)) / DAY > 62) throw new HttpError(400, 'a timesheet period is limited to 63 days');
    const rules = this.rules(tenant), off = rules.tzOffsetMinutes, own = this.personRules?.all(tenant);
    const shifts = new Map(this.shifts(tenant).map(s => [s.id, s]));
    const people = this.store.listPeople(tenant).filter(p => p.tna && p.status !== 'blacklist' && (p.status !== 'deleted' || (p.deletedAt ?? '').slice(0, 10) >= from) && (!personId || p.id === personId)); // someone deleted but kept on record still has a timesheet for the period they left in
    const adjusts = new Map<string, Adjustment>(this.store.listAdjusts(tenant, from, to).map((a: Adjustment) => [a.personId + '|' + a.date, a]));
    // With shift recognition the days before the period are read too, so that a run of night shifts is recognised the same whatever dates are asked for.
    const recogFor = this.recog?.rulesFor(tenant), back = recogFor ? 4 : 1;
    const events = this.store.eventsBetween(tenant, new Date(localToMs(addDays(from, -back), 0, off)).toISOString(), new Date(localToMs(addDays(to, 2), 0, off)).toISOString())
      .filter(e => e.type === 'access_granted' && e.userId); // every reader counts unless it is excluded: one with no direction (or 'both') is a T&A clock
    // Clockings left out by hand, and clockings added by hand. A day touched this way is marked as edited.
    const months = monthsOf(addDays(from, -back), addDays(to, 2)), ignored = new Set(months.flatMap(m => this.ignoredIn(tenant, m)).map(i => i.key)), touchedAt: { personId: string; t: number }[] = months.flatMap(m => this.ignoredIn(tenant, m)).map(i => ({ personId: i.personId, t: Date.parse(i.time) }));
    const dirs = new Map(months.flatMap(m => this.dirIn(tenant, m)).map(x => { touchedAt.push({ personId: x.personId, t: Date.parse(x.time) }); return [x.key, x.direction] as const; }));   // clockings whose direction was changed by hand
    const virt = this.virtualFor(tenant);
    const manual: AccessEvent[] = months.flatMap(m => this.manualIn(tenant, m)).map(p => { touchedAt.push({ personId: p.personId, t: Date.parse(p.time) }); return { deviceId: MANUAL, deviceEventId: p.id, time: p.time, type: 'access_granted', userId: p.personId, ...(p.kind === 'clock' ? {} : { direction: p.kind }) } as AccessEvent; });
    // Readers an admin has marked as not for attendance (an internal door, say) are left out.
    const excluded = new Set(this.store.listDevices(tenant).filter(d => d.excludeFromTna).map(d => d.id));
    const byPerson = new Map<string, AccessEvent[]>(), lastAt = new Map<string, number>(), gap = rules.duplicatePunchSeconds * 1000;
    for (const e of [...events, ...manual].sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : 0)) {
      if (excluded.has(e.deviceId) || ignored.has(e.deviceId + '|' + e.deviceEventId)) continue;
      const key = e.userId + '|' + e.deviceId, t = Date.parse(e.time), prev = lastAt.get(key);
      if (gap && prev !== undefined && t - prev < gap) continue; // a double tap: the first one counts
      lastAt.set(key, t);
      const turned = dirs.get(e.deviceId + '|' + e.deviceEventId), l = byPerson.get(e.userId!) ?? []; l.push(turned ? { ...e, direction: turned } : e); byPerson.set(e.userId!, l);
    }
    const today = ymd(now, off), rows: DayRow[] = [], kept = this.approved(tenant, from, to, personId), auth = this.authSettings(tenant), otAuth = this.otAuths(tenant, from, to, personId);
    const onLeave = this.roster?.leaveBetween?.(tenant, from, to), live = this.roster?.liveBetween(tenant, addDays(from, -1), to), monday = (d: string) => addDays(d, -((dow(d) + 6) % 7));
    for (const p of people) {
      const fixed = p.shiftId ? shifts.get(p.shiftId) : undefined;
      // The shift for a date: the published roster where the person is rostered that week (a day without a shift is then a day off), else the fixed shift on their record.
      // Recognition: for someone in a recognition profile, the shift of a day comes from where their clockings fall. A roster still wins, and a day no rule matches keeps the shift on record.
      const myRules = recogFor?.(p), rec = myRules && myRules.length ? recogniseDays(myRules, (byPerson.get(p.id) ?? []).map(e => Date.parse(e.time)), addDays(from, -back), to, off, d => rules.holidays.includes(d) || this.svc.holidays.is(tenant, d, 'tna')) : undefined;
      const on = (d: string): { shift?: Shift; rostered: boolean; recognised?: boolean } => { if (!live || !live.governed.has(p.id + '|' + monday(d))) { const r = rec?.get(d), rs = r ? shifts.get(r) : undefined; return rs ? { shift: { ...rs, days: [0, 1, 2, 3, 4, 5, 6] }, rostered: false, recognised: true } : { shift: fixed, rostered: false }; } const list = (live.shift.get(p.id + '|' + d) ?? []).map(id => shifts.get(id)).filter(Boolean) as Shift[], s = list.length > 1 ? joined(list) : list[0]; return { shift: s ? { ...s, days: [0, 1, 2, 3, 4, 5, 6] } : undefined, rostered: true }; };
      const nightOn = (d: string) => { const s = on(d).shift; return !!s && hm(s.end) <= hm(s.start); };
      const perDay = new Map<string, AccessEvent[]>();
      for (const e of byPerson.get(p.id) ?? []) {
        const local = Date.parse(e.time) + off * MIN, minutes = Math.floor((local % DAY + DAY) % DAY / MIN);
        let d = new Date(local).toISOString().slice(0, 10);
        if (minutes < 12 * 60 && nightOn(addDays(d, -1))) d = addDays(d, -1); // early-morning punches belong to the shift that started the evening before
        const l = perDay.get(d) ?? []; l.push(e); perDay.set(d, l);
      }
      const dayOfT = (t: number) => { const local = t + off * MIN, minutes = Math.floor((local % DAY + DAY) % DAY / MIN), d0 = new Date(local).toISOString().slice(0, 10); return minutes < 12 * 60 && nightOn(addDays(d0, -1)) ? addDays(d0, -1) : d0; }, byHand = new Set(touchedAt.filter(x => x.personId === p.id).map(x => dayOfT(x.t)));
      const noClock = virt?.(p);
      for (let d = from; d <= to; d = addDays(d, 1)) { const o = on(d); let evsOfDay = perDay.get(d) ?? [], made = false;
        // Virtual clockings: someone on the list of people who do not clock gets a clock-in at the start and a clock-out at the end of each shift that is over, where they have no clocking, correction or leave that day.
        if (noClock && !evsOfDay.length && o.shift && o.shift.days.includes(dow(d)) && !adjusts.has(p.id + '|' + d) && !onLeave?.get(p.id + '|' + d) && (noClock.holidays || !(rules.holidays.includes(d) || this.svc.holidays.is(tenant, d, 'tna')))) {
          const a = localToMs(d, hm(o.shift.start), off), b = localToMs(d, hm(o.shift.end), off) + (hm(o.shift.end) <= hm(o.shift.start) ? DAY : 0);
          if (b <= now) { evsOfDay = [{ deviceId: VIRTUAL, deviceEventId: d + '-in', time: new Date(a).toISOString(), type: 'access_granted', userId: p.id, direction: 'in' }, { deviceId: VIRTUAL, deviceEventId: d + '-out', time: new Date(b).toISOString(), type: 'access_granted', userId: p.id, direction: 'out' }] as AccessEvent[]; made = true; } }
        const row = this.day(p, o.shift, d, evsOfDay, adjusts.get(p.id + '|' + d), rules, today, own?.get(p.id)); if (o.rostered && !o.shift) row.shift = '(rostered off)'; if (o.recognised) row.recognised = true; if (made) { row.virtual = true; row.note = row.note ?? 'virtual clockings: this person does not clock'; }
        if (byHand.has(d)) { row.edited = true; row.note = row.note ?? 'clockings changed by hand'; } trace?.(p.id, d, evsOfDay);
        const lv = onLeave?.get(p.id + '|' + d); if (lv && (row.status === 'absent' || (row.status === 'future' && !row.firstIn))) { row.status = 'rest'; row.note = row.note ?? `on leave: ${lv}`; }   // recorded leave is not an absence; what it pays is for payroll
        this.otPolicy(row, o.shift, otAuth.get(p.id + '|' + d), off);
        const k = kept.get(p.id + '|' + d); rows.push(k ? { ...k, ...(this.sealedAt(k, auth) ? { sealedAt: this.sealedAt(k, auth) } : {}) } : row); }
    }
    return rows;
  }

  private day(p: Person, shift: Shift | undefined, date: string, evs: AccessEvent[], adj: Adjustment | undefined, rules: TnaRules, today: string, own?: { count?: 'firstLast' | 'pairs'; bonusBreakMin?: number; normalUpToByDay?: Record<string, number> }): DayRow {
    const off = rules.tzOffsetMinutes, w = dow(date), holiday = rules.holidays.includes(date) || this.svc.holidays.is(p.tenantId, date, 'tna');
    const working = !!shift && shift.days.includes(w);
    const dayType: DayRow['dayType'] = holiday ? 'holiday' : working ? 'weekday' : w === 0 ? 'sunday' : 'rest';
    const scheduledMin = working && !holiday && shift ? ((hm(shift.end) - hm(shift.start) + 1440) % 1440) - shift.breakMinutes : 0;
    const row: DayRow = { personId: p.id, name: `${p.firstName} ${p.lastName}`.trim(), employeeNo: p.employeeNo ?? '', date, dayType, shift: shift?.name ?? '(no shift)', scheduledMin,
      workedMin: 0, awayMin: 0, normalMin: 0, overtimeMin: 0, sundayMin: 0, holidayMin: 0, lateMin: 0, earlyMin: 0, status: 'rest', edited: !!adj, note: adj?.note, ...(rules.nightFrom && rules.nightTo ? { nightMin: 0 } : {}) };

    // A reader with no direction set (or set to "both") is a T&A clock: its punches alternate in, out, in, out.
    // When a person used a T&A clock that day, the clock decides their hours; entry and exit readers are the fallback
    // for sites that have no separate clocks.
    const clock = evs.filter(e => e.direction !== 'in' && e.direction !== 'out').map(e => Date.parse(e.time)).sort((a, b) => a - b);
    let ins: number[], outs: number[];
    if (clock.length) { ins = clock.filter((_, i) => i % 2 === 0); outs = clock.filter((_, i) => i % 2 === 1); }
    else {
      ins = evs.filter(e => e.direction === 'in').map(e => Date.parse(e.time)).sort((a, b) => a - b);
      outs = evs.filter(e => e.direction === 'out').map(e => Date.parse(e.time)).sort((a, b) => a - b);
    }
    let first: number | undefined = ins[0], last: number | undefined = outs.length ? outs[outs.length - 1] : undefined;
    if (first !== undefined && last !== undefined && last <= first) last = undefined;
    if (adj?.firstIn) first = Date.parse(adj.firstIn);
    if (adj?.lastOut) last = Date.parse(adj.lastOut);
    if (adj?.absent) { first = undefined; last = undefined; }
    const touched = evs.length > 0 || !!adj?.firstIn || !!adj?.lastOut;
    if (first !== undefined) row.firstIn = new Date(first).toISOString();
    if (last !== undefined) row.lastOut = new Date(last).toISOString();

    if (date > today) { row.status = 'future'; return row; }
    if (adj?.absent) { row.status = working && !holiday ? 'absent' : 'rest'; return row; }
    if (!touched && holiday && rules.payHolidayNotWorked && shift && shift.days.includes(w) && date <= today) {
      row.normalMin = ((hm(shift.end) - hm(shift.start) + 1440) % 1440) - shift.breakMinutes; row.note = row.note ?? 'paid public holiday (not worked)'; return row;
    }
    if (!touched) { row.status = working && !holiday && date < today ? 'absent' : date === today && working && !holiday ? 'future' : 'rest'; return row; }
    if (date === today && first !== undefined && last === undefined) { row.status = 'future'; row.note = 'in progress (still clocked in)'; return row; }
    if (first === undefined || last === undefined) { row.status = 'incomplete'; row.note = row.note ?? (first === undefined ? 'missing clock-in' : 'missing clock-out'); return row; }

    // Rounding and the shift's own rules work on a copy: the clockings shown stay as they were made.
    const sStart = shift && working ? localToMs(date, hm(shift.start), off) : undefined, sEnd = shift && working ? localToMs(date, hm(shift.end), off) + (hm(shift.end) <= hm(shift.start) ? DAY : 0) : undefined;
    // Break times of day: an out inside one counts at its start, an in inside one at its end.
    const bands = (shift?.breakBands ?? []).flatMap(b => [-1, 0, 1].map(k => { const a = localToMs(addDays(date, k), hm(b.from), off); return { a, b: a + ((hm(b.to) - hm(b.from) + 1440) % 1440) * MIN }; }));
    const snap = (t: number, out: boolean) => { for (const x of bands) if (t > x.a && t < x.b) return out ? x.a : x.b; return t; }, bFirst = snap(first, false), bLast = Math.max(bFirst, snap(last, true));
    let cFirst = roundClock(bFirst, rules.roundIn, off); const cLast = roundClock(bLast, rules.roundOut, off);
    if (shift?.countFromStart && sStart !== undefined && cFirst < sStart) cFirst = sStart;   // clocked in early: the day starts with the shift
    const span = Math.max(0, Math.round((cLast - cFirst) / MIN));
    // Time away: each clock-out that is followed by a clock-in before the day's last clock-out.
    let away = 0, nBreaks = 0, outAt: number | undefined;
    for (const m of [...ins.map(t => ({ t: snap(t, false), k: 'in' })), ...outs.map(t => ({ t: snap(t, true), k: 'out' }))].filter(m => m.t > bFirst && m.t < bLast).sort((a, b) => a.t - b.t)) {
      if (m.k === 'out') outAt ??= m.t; else if (outAt !== undefined) { away += m.t - outAt; outAt = undefined; nBreaks++; }
    }
    row.awayMin = Math.round(away / MIN); if (shift) { row.breaks = nBreaks; row.breakAllowedMin = shift.breakMinutes + paidBreakMinutes(shift); }
    const breakMin = Math.max(0, (shift && span >= 300 ? shift.breakMinutes : 0) - (own?.bonusBreakMin ?? 0));   // bonus break time: that much of the unpaid break is paid to this person
    // Unpaid breaks come off the hours; paid breaks do not. Where time off site is deducted, time away up to the paid breaks is allowed first.
    row.workedMin = Math.max(0, span - ((own?.count ? own.count === 'pairs' : rules.deductTimeOffSite) ? Math.max(breakMin, row.awayMin - paidBreakMinutes(shift)) : breakMin));
    if (dayType === 'weekday' && sStart !== undefined && sEnd !== undefined && (shift!.extraAfterEndOnly || shift!.lateNoMakeUp)) {
      // Time up to the shift's end is capped; time after it is added on top.
      const afterEnd = Math.min(row.workedMin, Math.max(0, Math.round((cLast - sEnd) / MIN))), lateBy = Math.max(0, Math.round((cFirst - sStart) / MIN));
      let core = row.workedMin - afterEnd;
      if (shift!.extraAfterEndOnly) core = Math.min(core, scheduledMin);
      if (shift!.lateNoMakeUp && lateBy > shift!.graceLateMinutes) core = Math.min(core, Math.max(0, scheduledMin - lateBy));
      row.workedMin = core + afterEnd;
    }
    row.workedMin = roundMinutes(row.workedMin, rules.roundWorked);
    if (rules.nightFrom && rules.nightTo) {                           // the part of first clock-in to last clock-out that lies in the allowance window, on whichever night it falls
      const len = ((hm(rules.nightTo) - hm(rules.nightFrom) + 1440) % 1440) * MIN; let inside = 0;
      for (const d of [addDays(date, -1), date, addDays(date, 1)]) { const a = localToMs(d, hm(rules.nightFrom), off); inside += Math.max(0, Math.min(cLast, a + len) - Math.max(cFirst, a)); }
      row.nightMin = Math.min(row.workedMin, Math.round(inside / MIN));
    }
    row.status = dayType === 'weekday' ? 'present' : 'worked_rest';
    if (dayType === 'holiday') row.holidayMin = row.workedMin;
    else if (dayType === 'sunday') row.sundayMin = row.workedMin;
    else if (dayType === 'rest') row.overtimeMin = this.ot(row.workedMin, rules);
    else {
      const after = shift!.overtimeAfterMinutes ?? scheduledMin;   /* where overtime starts: after so many hours worked, or after the shift's own paid time */
      row.normalMin = Math.min(row.workedMin, after);
      row.overtimeMin = this.ot(row.workedMin - after, rules);
      const upTo = own?.normalUpToByDay?.[String(w)];              // this person's own: normal time up to so many minutes on this day of the week, the rest is overtime
      if (upTo !== undefined && row.normalMin > upTo) { row.overtimeMin += row.normalMin - upTo; row.normalMin = upTo; }
      const start = localToMs(date, hm(shift!.start), off), end = localToMs(date, hm(shift!.end), off) + (hm(shift!.end) <= hm(shift!.start) ? DAY : 0);
      const late = Math.round((roundClock(bFirst, rules.roundIn, off) - start) / MIN), early = Math.round((end - cLast) / MIN);
      row.lateMin = late > shift!.graceLateMinutes ? late : 0;
      row.earlyMin = early > shift!.graceEarlyMinutes ? early : 0;
    }
    return row;
  }
  private ot(extra: number, r: TnaRules) {
    if (extra < r.minOvertimeMinutes || extra <= 0) return 0;
    return r.overtimeRoundMinutes ? Math.floor(extra / r.overtimeRoundMinutes) * r.overtimeRoundMinutes : extra;
  }

  // ---- single clockings: added by hand, or left out
  private manualIn(tenant: string, m: string): ManualPunch[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.punch.' + m) ?? '[]'); } catch { return []; } }
  private ignoredIn(tenant: string, m: string): IgnoredPunch[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.ignore.' + m) ?? '[]'); } catch { return []; } }
  private dirIn(tenant: string, m: string): { key: string; personId: string; time: string; direction: 'in' | 'out'; note: string; by: string; at: string }[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.dir.' + m) ?? '[]'); } catch { return []; } }
  /** Virtual clockings: the people who do not clock, by name, department or branch. Their days are filled in from their shift. */
  virtualSettings(tenant: string): { enabled: boolean; holidays: boolean; people: string[]; departments: string[]; branches: string[] } {
    let v: any = {}; try { v = JSON.parse(this.store.getSetting(tenant, 'tna.virtual') ?? '{}'); } catch { /* none */ }
    const list = (x: unknown) => Array.isArray(x) ? x.map(String).filter(Boolean) : []; return { enabled: !!v.enabled, holidays: !!v.holidays, people: list(v.people), departments: list(v.departments), branches: list(v.branches) };
  }
  setVirtual(tenant: string, input: any, actor: string) {
    const uniq = (x: unknown) => [...new Set((Array.isArray(x) ? x : []).map(v => String(v ?? '').trim()).filter(Boolean))], people = uniq(input?.people), known = new Set(this.store.listPeople(tenant).map(p => p.id));
    if (people.some(id => !known.has(id))) throw new HttpError(400, 'a person on the list is not known'); if (people.length > 5000) throw new HttpError(400, 'at most 5000 people by name; use departments or branches for more');
    const s = { enabled: !!input?.enabled, holidays: !!input?.holidays, people, departments: uniq(input?.departments).slice(0, 500), branches: uniq(input?.branches).slice(0, 500) };
    this.store.setSetting(tenant, 'tna.virtual', JSON.stringify(s)); this.store.audit(tenant, actor, 'tna.virtual', { enabled: s.enabled, people: people.length, departments: s.departments.length, branches: s.branches.length, holidays: s.holidays });
    return this.virtualSettings(tenant);
  }
  private virtualFor(tenant: string) { const v = this.virtualSettings(tenant); if (!v.enabled || !(v.people.length + v.departments.length + v.branches.length)) return undefined; const ids = new Set(v.people), deps = new Set(v.departments), brs = new Set(v.branches);
    return (p: Person) => ids.has(p.id) || (!!p.department && deps.has(p.department)) || (!!p.branch && brs.has(p.branch)) ? { holidays: v.holidays } : undefined; }
  /** Clocking colours by time of day, and short time in red, for the timesheet on screen. */
  zones(tenant: string): { enabled: boolean; variance: boolean; zones: { from: string; to: string; colour: string; on: 'in' | 'out' | 'both'; label?: string }[] } {
    let v: any = {}; try { v = JSON.parse(this.store.getSetting(tenant, 'tna.zones') ?? '{}'); } catch { /* none */ } return { enabled: !!v.enabled, variance: !!v.variance, zones: Array.isArray(v.zones) ? v.zones : [] };
  }
  setZones(tenant: string, input: any, actor: string) {
    const HM = /^([01]\d|2[0-3]):[0-5]\d$/, zones = (Array.isArray(input?.zones) ? input.zones : []).map((z: any) => { const from = String(z?.from ?? ''), to = String(z?.to ?? ''), colour = String(z?.colour ?? '').toLowerCase(), on = z?.on === 'in' || z?.on === 'out' ? z.on : 'both', label = String(z?.label ?? '').trim().slice(0, 40);
      if (!HM.test(from) || !HM.test(to)) throw new HttpError(400, 'a colour zone runs from one time of day to another, as HH:MM'); if (from === to) throw new HttpError(400, 'a colour zone needs a start and an end that differ'); if (!/^#[0-9a-f]{6}$/.test(colour)) throw new HttpError(400, 'choose a colour for each zone');
      return { from, to, colour, on, ...(label ? { label } : {}) }; });
    if (zones.length > 10) throw new HttpError(400, 'at most 10 colour zones');
    const s = { enabled: !!input?.enabled, variance: !!input?.variance, zones }; this.store.setSetting(tenant, 'tna.zones', JSON.stringify(s)); this.store.audit(tenant, actor, 'tna.zones', { enabled: s.enabled, variance: s.variance, zones: zones.length });
    return this.zones(tenant);
  }
  private handMonths(tenant: string): string[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.hand.index') ?? '[]'); } catch { return []; } }
  private putHand(tenant: string, key: 'punch' | 'ignore' | 'dir', m: string, list: unknown[]) { this.store.setSetting(tenant, `tna.${key}.${m}`, JSON.stringify(list)); const idx = this.handMonths(tenant); if (!idx.includes(m)) { idx.push(m); idx.sort(); this.store.setSetting(tenant, 'tna.hand.index', JSON.stringify(idx)); } }
  private locked(tenant: string, personId: string, date: string, now: number) { const r = this.timesheet(tenant, date, date, personId, now)[0]; if (r && (r.approvedAt || r.sealedAt || (r.signs && r.signs.length))) throw new HttpError(409, `${date} is approved or signed for this person: take the approval off, or send the timesheet back, before changing its clockings`); }

  /** The clockings that count towards a person's day, with those left out by hand, for the screen where they are corrected. */
  clockings(tenant: string, personId: string, date: string, now = Date.now()) {
    if (!DATE.test(date)) throw new HttpError(400, 'the date must be YYYY-MM-DD'); const p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'no such person');
    const names = new Map(this.store.listDevices(tenant).map(d => [d.id, d.name])), off = this.rules(tenant).tzOffsetMinutes; let evs: AccessEvent[] = [];
    const row = this.timesheet(tenant, date, date, personId, now, (_p, d, e) => { if (d === date) evs = e; })[0];
    const list = evs.map(e => ({ key: e.deviceId + '|' + e.deviceEventId, time: e.time, terminal: e.deviceId === MANUAL ? 'Added by hand' : e.deviceId === VIRTUAL ? 'Virtual: this person does not clock' : names.get(e.deviceId) ?? e.deviceId, direction: e.direction === 'in' || e.direction === 'out' ? e.direction : 'clock', manual: e.deviceId === MANUAL, virtual: e.deviceId === VIRTUAL, turned: false, ignored: false, note: '' }));
    const months = monthsOf(addDays(date, -1), addDays(date, 2)), lo = localToMs(date, 0, off), hi = localToMs(addDays(date, 1), 12 * 60, off);
    for (const m of months) for (const mp of this.manualIn(tenant, m)) { const x = list.find(l => l.key === MANUAL + '|' + mp.id); if (x) x.note = `${mp.note} (${mp.by})`; }
    for (const m of months) for (const dc of this.dirIn(tenant, m)) { const x = list.find(l => l.key === dc.key); if (x) { x.turned = true; x.note = `${dc.note} (${dc.by})`; } }
    for (const m of months) for (const i of this.ignoredIn(tenant, m)) { const t = Date.parse(i.time); if (i.personId === personId && t >= lo && t < hi) list.push({ key: i.key, time: i.time, terminal: names.get(i.key.split('|')[0]) ?? i.key.split('|')[0], direction: 'clock', manual: false, virtual: false, turned: false, ignored: true, note: `${i.note} (${i.by})` }); }
    // Where a time clock was used that day, the clock decides the hours and the entry and exit readers are not used for them.
    const byClock = list.some(l => !l.ignored && l.direction === 'clock');
    return { personId, date, row, clockings: list.sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : 0).map(l => ({ ...l, usedForHours: !l.ignored && (!byClock || l.direction === 'clock') })) };
  }
  /** Adds one clocking for a person, with a reason. Refused on a day that is approved or signed. */
  addClocking(tenant: string, input: any, actor: string, now = Date.now()) {
    const personId = String(input?.personId ?? ''), p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'no such person');
    const t = Date.parse(String(input?.time ?? '')); if (Number.isNaN(t)) throw new HttpError(400, 'the time of the clocking is needed'); if (t > now + 5 * MIN) throw new HttpError(400, 'a clocking cannot be added for a time that has not come yet');
    const kind = input?.kind === 'in' || input?.kind === 'out' ? input.kind : 'clock', note = String(input?.note ?? '').trim().slice(0, 200); if (note.length < 3) throw new HttpError(400, 'give the reason for the clocking');
    const time = new Date(t).toISOString(), date = ymd(t, this.rules(tenant).tzOffsetMinutes); this.locked(tenant, personId, date, now); this.locked(tenant, personId, addDays(date, -1), now);
    const m = time.slice(0, 7), punch: ManualPunch = { id: randomUUID(), personId, time, kind, note, by: actor, at: new Date(now).toISOString() };
    this.putHand(tenant, 'punch', m, [...this.manualIn(tenant, m), punch]); this.store.audit(tenant, actor, 'tna.clocking.add', { id: personId, time, kind, note });
    return punch;
  }
  /** Leaves a terminal's clocking out of the hours (`ignore: true`), counts it again (`ignore: false`), or removes a clocking that was added by hand. */
  setClocking(tenant: string, input: any, actor: string, now = Date.now()) {
    const personId = String(input?.personId ?? ''), key = String(input?.key ?? ''), date = String(input?.date ?? ''); if (!DATE.test(date)) throw new HttpError(400, 'the date must be YYYY-MM-DD');
    const cur = this.clockings(tenant, personId, date, now), c = cur.clockings.find(x => x.key === key); if (!c) throw new HttpError(404, 'no such clocking on that day');
    this.locked(tenant, personId, date, now); const m = c.time.slice(0, 7);
    if ((c as any).virtual) throw new HttpError(400, 'a virtual clocking is not a real one: correct the day, or take the person off the list of people who do not clock');
    if (input?.direction !== undefined) {                                   // the clocking counts as a clock-in or a clock-out, whatever the terminal said; 'reset' gives it back to the terminal
      const d = input.direction; if (d !== 'in' && d !== 'out' && d !== 'reset') throw new HttpError(400, 'a clocking counts as a clock-in or a clock-out');
      if (c.ignored) throw new HttpError(400, 'this clocking is left out of the hours: count it again first');
      const note = String(input?.note ?? '').trim().slice(0, 200); if (d !== 'reset' && note.length < 3) throw new HttpError(400, 'give the reason for changing the direction');
      if (c.manual) { const list = this.manualIn(tenant, m), x = list.find(p => MANUAL + '|' + p.id === key); if (x && d !== 'reset') { x.kind = d; x.note = `${x.note}; direction changed: ${note}`.slice(0, 200); this.putHand(tenant, 'punch', m, list); } }
      else { const list = this.dirIn(tenant, m).filter(x => x.key !== key); if (d !== 'reset') list.push({ key, personId, time: c.time, direction: d, note, by: actor, at: new Date(now).toISOString() }); this.putHand(tenant, 'dir', m, list); }
      this.store.audit(tenant, actor, 'tna.clocking.direction', { id: personId, time: c.time, direction: d, ...(note ? { note } : {}) }); return { direction: d };
    }
    if (c.manual) { this.putHand(tenant, 'punch', m, this.manualIn(tenant, m).filter(x => MANUAL + '|' + x.id !== key)); this.store.audit(tenant, actor, 'tna.clocking.remove', { id: personId, time: c.time }); return { removed: true }; }
    const list = this.ignoredIn(tenant, m).filter(x => x.key !== key);
    if (input?.ignore !== false) { const note = String(input?.note ?? '').trim().slice(0, 200); if (note.length < 3) throw new HttpError(400, 'give the reason for leaving the clocking out'); list.push({ key, personId, time: c.time, note, by: actor, at: new Date(now).toISOString() }); }
    this.putHand(tenant, 'ignore', m, list); this.store.audit(tenant, actor, input?.ignore !== false ? 'tna.clocking.ignore' : 'tna.clocking.count', { id: personId, time: c.time });
    return { ignored: input?.ignore !== false };
  }
  /** Privacy: the clockings added or left out by hand for a person, and their removal. */
  handClockingsOf(tenant: string, personId: string) { const out: unknown[] = []; for (const m of this.handMonths(tenant)) out.push(...this.dirIn(tenant, m).filter(x => x.personId === personId).map(x => ({ time: x.time, directionChangedTo: x.direction, note: x.note, by: x.by })), ...this.manualIn(tenant, m).filter(x => x.personId === personId).map(x => ({ time: x.time, kind: x.kind, note: x.note, by: x.by }))); return out; }
  eraseHandClockings(tenant: string, personId: string) { let n = 0; for (const pre of ['tna.punch.', 'tna.ignore.', 'tna.dir.']) for (const k of this.handMonths(tenant).map(m => pre + m)) { const list: any[] = JSON.parse(this.store.getSetting(tenant, k) ?? '[]'), keep = list.filter(x => x.personId !== personId); if (keep.length !== list.length) { n += list.length - keep.length; this.store.setSetting(tenant, k, JSON.stringify(keep)); } } return n; }

  /** One line per person for the period: the basis of the payroll export. */
  summary(tenant: string, from: string, to: string, personId?: string, now = Date.now()) {
    const m = new Map<string, any>();
    for (const r of this.timesheet(tenant, from, to, personId, now)) {
      const s = m.get(r.personId) ?? { personId: r.personId, employeeNo: r.employeeNo, name: r.name, daysWorked: 0, daysAbsent: 0, incompleteDays: 0, lateCount: 0, lateMin: 0, normalMin: 0, overtimeMin: 0, sundayMin: 0, holidayMin: 0, ...(r.nightMin !== undefined ? { nightMin: 0 } : {}), approvedDays: 0, toApprove: 0, sealedDays: 0 };
      if (r.sealedAt) s.sealedDays++;
      if (r.approvedAt) s.approvedDays++; else if (r.status !== 'future' && r.status !== 'rest') s.toApprove++;   // days with something to approve: worked, absent or incomplete
      if (r.status === 'present' || r.status === 'worked_rest') s.daysWorked++;
      if (r.status === 'absent') s.daysAbsent++;
      if (r.status === 'incomplete') s.incompleteDays++;
      if (r.lateMin) { s.lateCount++; s.lateMin += r.lateMin; }
      for (const k of ['otPlannedMin', 'otUnplannedMin', 'otPendingMin', 'otIgnoredMin'] as const) if (r[k]) (s as any)[k] = ((s as any)[k] ?? 0) + r[k]!;
      s.normalMin += r.normalMin; s.overtimeMin += r.overtimeMin; s.sundayMin += r.sundayMin; s.holidayMin += r.holidayMin; if (r.nightMin !== undefined) s.nightMin = (s.nightMin ?? 0) + r.nightMin;
      m.set(r.personId, s);
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Payroll rows in decimal hours. Refuses to export while any day is incomplete, so nobody is silently underpaid. */
  payroll(tenant: string, from: string, to: string, now = Date.now()) {
    const rows = this.summary(tenant, from, to, undefined, now), bad = rows.filter(r => r.incompleteDays > 0);
    if (bad.length) throw new HttpError(409, `${bad.length} person(s) have days with a missing clock-in or clock-out (${bad.slice(0, 3).map(b => b.name).join(', ')}${bad.length > 3 ? ', …' : ''}). Fix them on the timesheet first.`);
    const r = this.rules(tenant);
    if (this.authSettings(tenant).enabled) { const open = rows.filter(x => x.toApprove > 0 || x.sealedDays < x.approvedDays); if (open.length) throw new HttpError(409, `${open.length} person(s) have timesheets in this period that are not sealed yet (${open.slice(0, 3).map(b => b.name).join(', ')}${open.length > 3 ? ', …' : ''}). Every level must authorise them first.`); }
    else if (r.payrollNeedsApproval) { const open = rows.filter(x => x.toApprove > 0); if (open.length) throw new HttpError(409, `${open.length} person(s) have days in this period that are not approved yet (${open.slice(0, 3).map(b => b.name).join(', ')}${open.length > 3 ? ', …' : ''}). Approve the period first.`); }
    const pf = r.payrollTimeFormat ?? 'decimal', hours = (min: number) => showTime(min, pf);   /* the payroll file writes time the way chosen for it; hours and decimals unless changed */
    return rows.map(x => ({ employeeNo: x.employeeNo, name: x.name, normalHours: hours(x.normalMin), overtimeHours: hours(x.overtimeMin), sundayHours: hours(x.sundayMin), holidayHours: hours(x.holidayMin),
      daysWorked: x.daysWorked, daysAbsent: x.daysAbsent, lateCount: x.lateCount, overtimeRate: r.overtimeRate, sundayRate: r.sundayRate, holidayRate: r.holidayRate, ...(r.nightFrom && r.nightTo ? { nightAllowanceHours: hours(x.nightMin ?? 0), nightAllowanceRate: r.nightRate ?? 0 } : {}) }));
  }

  report(tenant: string, kind: string, from: string, to: string, now = Date.now(), f: { personId?: string; only?: Set<string> } = {}) {
    const ts = this.timesheet(tenant, from, to, f.personId, now).filter(r => !f.only || f.only.has(r.personId));
    const pick = (f: (r: DayRow) => boolean) => ts.filter(f), set = this.rules(tenant).timeFormat, hours = (min: number) => showTime(min, set ?? 'decimal'), short = (min: number) => showTime(min, set ?? 'minutes');   // shown the way the client chose; with nothing chosen, hours as decimals and late and early in minutes, as before
    switch (kind) {
      case 'late': return pick(r => r.lateMin > 0).map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, shift: r.shift, firstIn: r.firstIn, lateMin: short(r.lateMin) }));
      case 'early': return pick(r => r.earlyMin > 0).map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, shift: r.shift, lastOut: r.lastOut, earlyMin: short(r.earlyMin) }));
      case 'absent': return pick(r => r.status === 'absent').map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, shift: r.shift }));
      case 'present': return pick(r => r.status === 'present' || r.status === 'worked_rest').map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, firstIn: r.firstIn, lastOut: r.lastOut, workedHours: hours(r.workedMin) }));
      case 'overtime': return pick(r => r.overtimeMin + r.sundayMin + r.holidayMin + (r.otPendingMin ?? 0) + (r.otIgnoredMin ?? 0) > 0).map(r => ({ ...(r.otPlannedMin || r.otUnplannedMin || r.otPendingMin || r.otIgnoredMin || r.otAuthorisedMin ? { plannedMin: short(r.otPlannedMin ?? 0), unplannedMin: short(r.otUnplannedMin ?? 0), notAuthorisedMin: short(r.otPendingMin ?? 0), ignoredMin: short(r.otIgnoredMin ?? 0) } : {}), date: r.date, name: r.name, employeeNo: r.employeeNo, dayType: r.dayType, overtimeHours: hours(r.overtimeMin), sundayHours: hours(r.sundayMin), holidayHours: hours(r.holidayMin) }));
      case 'firstinlastout': return pick(r => !!r.firstIn).map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, firstIn: r.firstIn, lastOut: r.lastOut ?? '', workedHours: hours(r.workedMin), status: r.status }));
      case 'incomplete': return pick(r => r.status === 'incomplete').map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, firstIn: r.firstIn ?? '', lastOut: r.lastOut ?? '', problem: r.note }));
      case 'scheduled': return pick(r => r.scheduledMin > 0 && r.status !== 'future').map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, shift: r.shift, scheduledHours: hours(r.scheduledMin), workedHours: hours(r.workedMin), varianceMin: short(r.workedMin - r.scheduledMin), firstIn: r.firstIn ?? '', lastOut: r.lastOut ?? '', outcome: r.status === 'present' ? (r.workedMin < r.scheduledMin ? 'worked short' : 'worked') : r.status === 'absent' ? 'absent' : r.status === 'incomplete' ? 'missing a clocking' : /^on leave/.test(r.note ?? '') ? r.note : r.status }));
      case 'unscheduled': return pick(r => r.scheduledMin === 0 && (!!r.firstIn || r.workedMin > 0)).map(r => ({ date: r.date, name: r.name, employeeNo: r.employeeNo, dayType: r.dayType === 'holiday' ? 'public holiday' : r.dayType === 'sunday' ? 'Sunday' : r.shift === '(rostered off)' ? 'rostered off' : 'day off', firstIn: r.firstIn ?? '', lastOut: r.lastOut ?? '', workedHours: hours(r.workedMin), status: r.status === 'incomplete' ? 'missing a clocking' : 'worked' }));
      case 'breaks': return pick(r => !!r.firstIn && r.breaks !== undefined && (r.breaks > 0 || (r.breakAllowedMin ?? 0) > 0) && r.status !== 'future').map(r => { const over = r.awayMin - (r.breakAllowedMin ?? 0); return { date: r.date, name: r.name, employeeNo: r.employeeNo, shift: r.shift, breaksTaken: r.breaks, awayMin: short(r.awayMin), allowedMin: short(r.breakAllowedMin ?? 0), overMin: short(Math.max(0, over)), finding: r.breaks === 0 ? 'no break clocked' : over > 0 ? 'over the allowed break' : 'within the allowed break' }; });
      case 'hours': return this.summary(tenant, from, to, f.personId, now).filter(s => !f.only || f.only.has(s.personId)).map(s => ({ name: s.name, employeeNo: s.employeeNo, daysWorked: s.daysWorked, normalHours: hours(s.normalMin), overtimeHours: hours(s.overtimeMin), sundayHours: hours(s.sundayMin), holidayHours: hours(s.holidayMin) }));
      default: throw new HttpError(404, 'unknown report');
    }
  }
}
