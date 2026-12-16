// Shift Register: the roster. Who works which shift on which date, drafted by a planner and published by a named manager.
//  - The shifts are the ones Time Register already has (start, end, break, grace); a roster puts them on dates, per person.
//  - A roster is kept per week (Monday to Sunday). Changes are drafts until the week is published; Time Register only ever
//    uses what was last published, so a draft or a pending change never alters anyone's hours.
//  - A published shift is never overwritten: a change or a cancellation is held beside it until the next publication, and
//    every publication is kept as a numbered version with what changed, so the plan people were told can be shown later.
//  - Checks: one person cannot be on two shifts at once (this stops publication); too little rest between shifts and too many
//    hours in the week are warnings with limits the customer sets. The limits are a starting point, not legal advice.
// A person can have more than one shift in a day (a split shift): they may not overlap, and the gap between them is not counted as rest or as paid time.
import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { Shift, TnaService } from './tna.ts';
import { siteOffset } from './reports.ts';

/** The categories of employment. Each has the weekly hours its people are rostered for, and the list is kept in the order they are given work: the first category is filled first. */
export const EMP_CATEGORIES: Record<string, string> = { permanent: 'Permanent', permanent_pt: 'Permanent Part Time', part_time: 'Part Time', casual: 'Casual', seasonal: 'Seasonal' };
export interface CategoryRule { id: string; name: string; weeklyHours: number }
export interface RosterSettings { /** Fewer hours than this between two shifts is flagged. */ minRestHours: number; /** More rostered hours than this in a week is flagged. */ maxWeekHours: number; /** More working days in a row than this is flagged. */ maxDaysInRow: number; /** More night shifts in a row than this is flagged. */ maxNightsInRow: number; /** In the order they are given work. */ categories: CategoryRule[] }
/** What an hour costs, for the forecast on the roster: a rate per employment category, a rate of their own for some people, and the week's budget. Only administrators see any of it. */
export interface PaySettings { rates: Record<string, number>; people: Record<string, number>; budget: number; currency: string }
// Starting values only: each employer sets its own hours and order.
export const DEFAULT_ROSTER_SETTINGS: RosterSettings = { minRestHours: 12, maxWeekHours: 45, maxDaysInRow: 6, maxNightsInRow: 4, categories: [['permanent', 40], ['permanent_pt', 30], ['part_time', 24], ['casual', 16], ['seasonal', 16]].map(([id, h]) => ({ id: id as string, name: EMP_CATEGORIES[id as string], weeklyHours: h as number })) };
type Slot = { personId: string | null; shiftId: string; places?: number; note?: string };
export interface Assignment extends Slot {
  id: string; date: string;
  /** draft: never published. published: in force. changed: in force as `was`, to become this at the next publication. cancelled: in force until the next publication, then gone. */
  state: 'draft' | 'published' | 'changed' | 'cancelled';
  /** What is in force while a change waits. */ was?: Slot;
}
/** Access from the roster. Each shift can stand for an access profile; a person rostered on that shift is moved to that profile for the day. `off` is what a day without a shift means: 'last' (stay as they are), 'none' (their own access groups only) or a profile. */
/** `shiftProfiles` is keyed by shift, or by "shift|branch" for a branch with its own profile. `mode` 'day' changes the profile for the whole day; 'window' changes it from `leadMinutes` before the shift to `afterMinutes` after it, and back outside. */
export interface AccessLink { enabled: boolean; shiftProfiles: Record<string, string>; off: string; mode: 'day' | 'window'; leadMinutes: number; afterMinutes: number }
/** One change of access asked for by the roster, and what became of it. */
export interface Grant { id: string; personId: string; from: string; time?: string; profileId: string | null; shiftId?: string; version: number; state: 'pending' | 'accepted' | 'rejected' | 'expired' | 'withdrawn'; at: string; decidedAt?: string; reason?: string; problem?: string; delivered?: boolean; notified?: boolean }
export interface Publication { version: number; at: string; by: string; access?: { people: number; changes: number }; changes: { kind: 'added' | 'changed' | 'cancelled'; date: string; person: string; shift: string; before?: string }[] }
/** When a person can work, by day of the week (0 = Sunday): any time, not at all, or between two times. */
export type DayRule = { kind: 'any' | 'none' | 'window'; from?: string; to?: string };
/** Days a person is away. Leave stops a shift being published on those dates; "unavailable" is a warning the planner can overrule. */
export interface TimeOff { id: string; personId: string; from: string; to: string; kind: 'leave' | 'unavailable'; type?: string; note?: string; by: string; at: string }
export const LEAVE_TYPES: Record<string, string> = { annual: 'Annual leave', sick: 'Sick leave', family: 'Family responsibility leave', unpaid: 'Unpaid leave', study: 'Study leave', other: 'Other leave' };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/, DOWN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** A rotation: the shift for each day of a repeating cycle; an empty entry is a day off. "Two days, two nights, four off" is a cycle of eight. */
export interface Pattern { id: string; name: string; cycle: string[] }
interface WeekDoc { assignments: Assignment[]; history: Publication[]; /** Approved overtime: a shift's access window runs to this time (HH:MM) instead of the shift's end. By assignment id. */ extend?: Record<string, string>; /** Who has said they have seen their roster: person id to the version they saw and when. */ acks?: Record<string, { version: number; at: string }> }
export interface Issue { level: 'block' | 'warn'; personId: string | null; date: string; ids: string[]; text: string }

const DAY = 86_400_000, DATE = /^\d{4}-\d{2}-\d{2}$/;
const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
const addDays = (date: string, n: number) => new Date(Date.parse(date + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
/** The Monday of the week a date is in. */
export const weekOf = (date: string) => { const d = new Date(date + 'T00:00:00Z').getUTCDay(); return addDays(date, -((d + 6) % 7)); };
const paidMin = (s: Shift) => ((hm(s.end) - hm(s.start) + 1440) % 1440) - s.breakMinutes;
/** A shift on a date as minutes from the start of the week's Monday. */
const span = (start: string, date: string, s: Shift) => { const base = Math.round((Date.parse(date) - Date.parse(start)) / DAY) * 1440, a = base + hm(s.start), len = (hm(s.end) - hm(s.start) + 1440) % 1440; return [a, a + len] as const; };

export class ShiftRegisterService {
  private svc: AccessService; private tna: TnaService;
  /** Tells the people who should know when an access change is refused or has not reached a terminal. Set at start-up. */ notify?: (tenant: string, subject: string, text: string) => void;
  constructor(svc: AccessService, tna: TnaService) { this.svc = svc; this.tna = tna; }
  private get store() { return this.svc.store; }

  settings(tenant: string): RosterSettings { let s: any = {}; try { s = JSON.parse(this.store.getSetting(tenant, 'shiftreg.settings') ?? '{}'); } catch { /* defaults */ }
    const saved: { id: string; weeklyHours: number }[] = Array.isArray(s.categories) ? s.categories.filter((c: any) => EMP_CATEGORIES[c?.id]) : [], def = DEFAULT_ROSTER_SETTINGS.categories;
    const categories = [...saved, ...def.filter(c => !saved.some(x => x.id === c.id))].map(c => ({ id: c.id, name: EMP_CATEGORIES[c.id], weeklyHours: Number(c.weeklyHours) }));
    return { minRestHours: s.minRestHours ?? DEFAULT_ROSTER_SETTINGS.minRestHours, maxWeekHours: s.maxWeekHours ?? DEFAULT_ROSTER_SETTINGS.maxWeekHours, maxDaysInRow: s.maxDaysInRow ?? DEFAULT_ROSTER_SETTINGS.maxDaysInRow, maxNightsInRow: s.maxNightsInRow ?? DEFAULT_ROSTER_SETTINGS.maxNightsInRow, categories }; }
  setSettings(tenant: string, input: any, actor = 'system'): RosterSettings {
    const cur = this.settings(tenant), rest = input?.minRestHours === undefined ? cur.minRestHours : Number(input.minRestHours), week = input?.maxWeekHours === undefined ? cur.maxWeekHours : Number(input.maxWeekHours);
    if (!Number.isFinite(rest) || rest < 0 || rest > 24) throw new HttpError(400, 'rest between shifts: 0 to 24 hours');
    if (!Number.isFinite(week) || week < 1 || week > 112) throw new HttpError(400, 'hours in a week: 1 to 112');
    let categories = cur.categories;
    if (input?.categories !== undefined) { const list = input.categories; if (!Array.isArray(list) || list.length !== cur.categories.length || new Set(list.map((c: any) => c?.id)).size !== list.length || !list.every((c: any) => EMP_CATEGORIES[c?.id])) throw new HttpError(400, 'send every category once, in the order they are given work');
      categories = list.map((c: any) => { const h = Number(c.weeklyHours); if (!Number.isFinite(h) || h < 0 || h > 112) throw new HttpError(400, `${EMP_CATEGORIES[c.id]}: 0 to 112 hours a week`); return { id: c.id, name: EMP_CATEGORIES[c.id], weeklyHours: Math.round(h * 2) / 2 }; }); }
    const inRow = (k: 'maxDaysInRow' | 'maxNightsInRow', label: string) => { const v = input?.[k] === undefined ? cur[k] : Math.round(Number(input[k])); if (!Number.isInteger(v) || v < 1 || v > 31) throw new HttpError(400, `${label}: 1 to 31`); return v; };
    const s = { minRestHours: Math.round(rest * 2) / 2, maxWeekHours: Math.round(week * 2) / 2, maxDaysInRow: inRow('maxDaysInRow', 'working days in a row'), maxNightsInRow: inRow('maxNightsInRow', 'night shifts in a row'), categories: categories.map(c => ({ id: c.id, weeklyHours: c.weeklyHours })) };
    this.store.setSetting(tenant, 'shiftreg.settings', JSON.stringify(s)); this.store.audit(tenant, actor, 'shiftreg.settings', s); return this.settings(tenant);
  }

  private start(input: unknown) { const d = String(input ?? ''); if (!DATE.test(d) || Number.isNaN(Date.parse(d))) throw new HttpError(400, 'the week must be a date, YYYY-MM-DD'); return weekOf(d); }
  private load(tenant: string, start: string): WeekDoc { try { const d = JSON.parse(this.store.getSetting(tenant, 'shiftreg.week.' + start) ?? '{}'); return { assignments: d.assignments ?? [], history: d.history ?? [], ...(d.extend ? { extend: d.extend } : {}), ...(d.acks ? { acks: d.acks } : {}) }; } catch { return { assignments: [], history: [] }; } }
  private save(tenant: string, start: string, doc: WeekDoc) { this.store.setSetting(tenant, 'shiftreg.week.' + start, JSON.stringify(doc)); }
  /** The people a roster is made for: those linked to time and attendance. */
  private people(tenant: string) { return this.store.listPeople(tenant).filter(p => p.tna && p.status !== 'deleted' && p.status !== 'blacklist'); }
  /** What an assignment will be once published (the planner's view), or nothing if it is being cancelled. */
  private planned(a: Assignment): (Slot & { id: string; date: string }) | undefined { return a.state === 'cancelled' ? undefined : a; }
  /** What is in force now (the published view), or nothing if it has never been published. */
  private live(a: Assignment): (Slot & { id: string; date: string }) | undefined { return a.state === 'draft' ? undefined : a.state === 'published' ? a : { id: a.id, date: a.date, ...(a.was ?? a) }; }

  // ---- availability and leave
  private avail(tenant: string): Record<string, Record<string, DayRule>> { try { return JSON.parse(this.store.getSetting(tenant, 'shiftreg.avail') ?? '{}'); } catch { return {}; } }
  private offs(tenant: string): TimeOff[] { try { return JSON.parse(this.store.getSetting(tenant, 'shiftreg.timeoff') ?? '[]'); } catch { return []; } }
  private known(tenant: string, id: unknown, keep?: (personId: string) => boolean) { const p = this.store.getPerson(tenant, String(id ?? '')); if (!p || p.status === 'deleted' || (keep && !keep(p.id))) throw new HttpError(404, 'person not found'); return p; }
  /** One person's weekly availability and their time off, newest first. */
  person(tenant: string, id: string, keep?: (personId: string) => boolean) { const p = this.known(tenant, id, keep), days = this.avail(tenant)[p.id] ?? {};
    return { id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, days[d] ?? { kind: 'any' }])), timeOff: this.offs(tenant).filter(o => o.personId === p.id).sort((a, b) => a.from < b.from ? 1 : -1), leaveTypes: LEAVE_TYPES }; }
  setAvailability(tenant: string, input: any, actor = 'system', keep?: (personId: string) => boolean) {
    const p = this.known(tenant, input?.personId, keep), all = this.avail(tenant), days: Record<string, DayRule> = {};
    for (let d = 0; d < 7; d++) { const v = input?.days?.[d]; if (!v || v.kind === 'any') continue;
      if (v.kind === 'none') days[d] = { kind: 'none' };
      else if (v.kind === 'window') { if (!HHMM.test(String(v.from)) || !HHMM.test(String(v.to)) || v.from >= v.to) throw new HttpError(400, `${DOWN[d]}: give a start and a later end, as HH:MM`); days[d] = { kind: 'window', from: v.from, to: v.to }; }
      else throw new HttpError(400, `${DOWN[d]}: choose any time, not available, or between two times`); }
    if (Object.keys(days).length) all[p.id] = days; else delete all[p.id];
    this.store.setSetting(tenant, 'shiftreg.avail', JSON.stringify(all)); this.store.audit(tenant, actor, 'shiftreg.availability', { personId: p.id, days: Object.keys(days).length }); return this.person(tenant, p.id);
  }
  addTimeOff(tenant: string, input: any, actor = 'system', keep?: (personId: string) => boolean, now = Date.now()) {
    const p = this.known(tenant, input?.personId, keep), from = String(input?.from ?? ''), to = String(input?.to ?? input?.from ?? ''), kind = input?.kind === 'unavailable' ? 'unavailable' as const : 'leave' as const;
    if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw new HttpError(400, 'the dates must be YYYY-MM-DD'); if (to < from) throw new HttpError(400, 'the last day is before the first');
    if ((Date.parse(to) - Date.parse(from)) / DAY > 366) throw new HttpError(400, 'time off is limited to a year at a time');
    const type = kind === 'leave' ? String(input?.type ?? 'annual') : undefined; if (type && !LEAVE_TYPES[type]) throw new HttpError(400, 'that kind of leave does not exist');
    const note = input?.note ? String(input.note).trim().slice(0, 200) : undefined, list = this.offs(tenant), o: TimeOff = { id: randomUUID(), personId: p.id, from, to, kind, ...(type ? { type } : {}), ...(note ? { note } : {}), by: actor, at: new Date(now).toISOString() };
    list.push(o); this.store.setSetting(tenant, 'shiftreg.timeoff', JSON.stringify(list)); this.store.audit(tenant, actor, 'shiftreg.timeoff.add', { personId: p.id, from, to, kind }); return o;
  }
  removeTimeOff(tenant: string, id: unknown, actor = 'system', keep?: (personId: string) => boolean) {
    const list = this.offs(tenant), o = list.find(x => x.id === String(id ?? '')); if (!o || (keep && !keep(o.personId))) throw new HttpError(404, 'that time off is no longer on file');
    this.store.setSetting(tenant, 'shiftreg.timeoff', JSON.stringify(list.filter(x => x !== o))); this.store.audit(tenant, actor, 'shiftreg.timeoff.remove', { personId: o.personId, from: o.from, to: o.to }); return { ok: true };
  }
  /** Why a person should not work on a date (and, given a shift, at its times): leave blocks, the rest warns. */
  private away(tenant: string) {
    const avail = this.avail(tenant), by = new Map<string, TimeOff[]>(); for (const o of this.offs(tenant)) { const l = by.get(o.personId) ?? []; l.push(o); by.set(o.personId, l); }
    return (pid: string, date: string, s?: Shift): { level: 'block' | 'warn'; kind: 'leave' | 'unavailable' | 'window'; text: string } | undefined => {
      const offs = (by.get(pid) ?? []).filter(o => o.from <= date && date <= o.to), leave = offs.find(o => o.kind === 'leave');
      if (leave) return { level: 'block', kind: 'leave', text: LEAVE_TYPES[leave.type ?? 'other'] ?? 'Leave' }; if (offs.length) return { level: 'warn', kind: 'unavailable', text: 'Not available' + (offs[0].note ? `: ${offs[0].note}` : '') };
      const r = avail[pid]?.[new Date(date + 'T00:00:00Z').getUTCDay()]; if (!r || r.kind === 'any') return undefined; if (r.kind === 'none') return { level: 'warn', kind: 'unavailable', text: 'Not available on this day of the week' };
      return !s || s.start < r.from! || s.end > r.to! || s.end <= s.start ? { level: 'warn', kind: 'window', text: `Available ${r.from} to ${r.to}` } : undefined; };
  }
  /** For Time Register: the days people are on recorded leave in a period ("personId|date" to the kind of leave). */
  leaveBetween(tenant: string, from: string, to: string) { const out = new Map<string, string>();
    for (const o of this.offs(tenant)) if (o.kind === 'leave' && o.to >= from && o.from <= to) for (let d = o.from < from ? from : o.from; d <= o.to && d <= to; d = addDays(d, 1)) out.set(o.personId + '|' + d, LEAVE_TYPES[o.type ?? 'other'] ?? 'Leave');
    return out; }

  /** Problems in the planned roster of one week, looking one week either side for overnight shifts and rest. */
  private issues(tenant: string, start: string, shifts: Map<string, Shift>, names: Map<string, string>): Issue[] {
    const away = this.away(tenant), set = this.settings(tenant), catOf = new Map(this.people(tenant).map(p => [p.id, set.categories.find(c => c.id === (p as any).empCategory)])), out: Issue[] = [], per = new Map<string, { id: string; date: string; a: number; b: number; s: Shift; here: boolean }[]>();
    for (const [wk, here] of [[addDays(start, -7), false], [start, true], [addDays(start, 7), false]] as const)
      for (const x of this.load(tenant, wk).assignments) { const p = this.planned(x), s = p && shifts.get(p.shiftId); if (!p || !s || !p.personId) continue; const [a, b] = span(start, p.date, s); const l = per.get(p.personId) ?? []; l.push({ id: p.id, date: p.date, a, b, s, here }); per.set(p.personId, l); }
    for (const [pid, list] of per) { list.sort((x, y) => x.a - y.a); const who = names.get(pid) ?? 'Someone';
      if (!names.has(pid)) { for (const x of list.filter(v => v.here)) out.push({ level: 'block', personId: pid, date: x.date, ids: [x.id], text: `${x.date}: this person is no longer on file or no longer linked to time and attendance.` }); continue; }
      for (let i = 1; i < list.length; i++) { const p = list[i - 1], n = list[i]; if (!p.here && !n.here) continue; const gap = n.a - p.b;
        if (gap < 0) out.push({ level: 'block', personId: pid, date: n.date, ids: [p.id, n.id], text: `${who} is on two shifts at once: ${p.s.name} (${p.date}, ${p.s.start} to ${p.s.end}) and ${n.s.name} (${n.date}, ${n.s.start} to ${n.s.end}).` });
        else if (gap < set.minRestHours * 60 && p.date !== n.date) out.push({ level: 'warn', personId: pid, date: n.date, ids: [p.id, n.id], text: `${who} has ${Math.round(gap / 6) / 10} hours of rest between ${p.s.name} (${p.date}) and ${n.s.name} (${n.date}); your limit is ${set.minRestHours}.` }); }
      for (const x of list.filter(v => v.here)) { const w = away(pid, x.date, x.s); if (w) out.push({ level: w.level, personId: pid, date: x.date, ids: [x.id], text: w.kind === 'leave' ? `${who} is on leave on ${x.date} (${w.text}) and is rostered for ${x.s.name}.` : `${who} is rostered for ${x.s.name} on ${x.date} outside their availability (${w.text.toLowerCase()}).` }); }
      const onDay = new Map(list.map(v => [v.date, hm(v.s.end) <= hm(v.s.start)])), run = (d: string, nights: boolean) => { let n = 0; for (let x = d; onDay.has(x) && (!nights || onDay.get(x)); x = addDays(x, -1)) n++; return n; };
      for (const x of list.filter(v => v.here)) { if (run(x.date, false) === set.maxDaysInRow + 1) out.push({ level: 'warn', personId: pid, date: x.date, ids: [x.id], text: `${who} works more than ${set.maxDaysInRow} days in a row, up to ${x.date}.` });
        if (onDay.get(x.date) && run(x.date, true) === set.maxNightsInRow + 1) out.push({ level: 'warn', personId: pid, date: x.date, ids: [x.id], text: `${who} works more than ${set.maxNightsInRow} night shifts in a row, up to ${x.date}.` }); }
      const mine = list.filter(v => v.here), total = mine.reduce((t, v) => t + paidMin(v.s), 0);
      const cat = catOf.get(pid); if (cat && total > cat.weeklyHours * 60 && total <= set.maxWeekHours * 60) out.push({ level: 'warn', personId: pid, date: mine[0].date, ids: mine.map(v => v.id), text: `${who} is rostered for ${Math.round(total / 6) / 10} hours this week; ${cat.name} is set to ${cat.weeklyHours}.` });
      if (total > set.maxWeekHours * 60) out.push({ level: 'warn', personId: pid, date: mine[0].date, ids: mine.map(v => v.id), text: `${who} is rostered for ${Math.round(total / 6) / 10} hours this week; your limit is ${set.maxWeekHours}.` }); }
    return out.sort((x, y) => (x.level === y.level ? 0 : x.level === 'block' ? -1 : 1) || (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  }

  /** One week for the planning screen. `keep` limits it to the people a user may see. */
  week(tenant: string, startIn: unknown, keep?: (personId: string) => boolean, showCost = false) {
    const start = this.start(startIn), doc = this.load(tenant, start), shifts = this.tna.shifts(tenant), byId = new Map(shifts.map(s => [s.id, s]));
    const all = this.people(tenant), names = new Map(all.map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()])), people = all.filter(p => !keep || keep(p.id));
    const seen = new Set(people.map(p => p.id)), mine = (pid: string | null) => pid === null ? !keep : seen.has(pid);
    const assignments = doc.assignments.filter(a => mine(a.personId) || (a.was && mine(a.was.personId)));
    const days = Array.from({ length: 7 }, (_, i) => addDays(start, i)), plan = assignments.map(a => this.planned(a)).filter(Boolean) as (Slot & { date: string })[];
    const totals = days.map(d => { const l = plan.filter(p => p.date === d && p.personId); return { date: d, people: l.length, hours: Math.round(l.reduce((t, p) => t + (byId.get(p.shiftId) ? paidMin(byId.get(p.shiftId)!) : 0), 0) / 6) / 10, open: plan.filter(p => p.date === d && !p.personId).reduce((t, p) => t + (p.places ?? 1), 0) }; });
    const issues = this.issues(tenant, start, byId, names).filter(i => mine(i.personId)), set = this.settings(tenant), order = new Map(set.categories.map((c, i) => [c.id, i]));
    const mins = new Map<string, number>(); for (const p of plan) if (p.personId && byId.get(p.shiftId)) mins.set(p.personId, (mins.get(p.personId) ?? 0) + paidMin(byId.get(p.shiftId)!));
    const rank = (p: any) => order.get(p.empCategory) ?? 99, hrs = (m: number) => Math.round(m / 6) / 10;
    const categories = [...set.categories.map(c => ({ ...c, list: people.filter(p => (p as any).empCategory === c.id) })), { id: '', name: 'No category', weeklyHours: 0, list: people.filter(p => !order.has((p as any).empCategory)) }]
      .map(c => ({ id: c.id, name: c.name, weeklyHours: c.weeklyHours, people: c.list.length, rosteredHours: hrs(c.list.reduce((t, p) => t + (mins.get(p.id) ?? 0), 0)), targetHours: c.weeklyHours * c.list.length, below: c.id ? c.list.filter(p => (mins.get(p.id) ?? 0) < c.weeklyHours * 60).length : 0 }));
    return { start, days, holidays: days.filter(d => this.svc.holidays.is(tenant, d, 'tna')), shifts: shifts.map(s => ({ id: s.id, name: s.name, start: s.start, end: s.end, breakMinutes: s.breakMinutes, breaks: s.breaks ?? [], hours: Math.round(paidMin(s) / 6) / 10 })),
      people: people.map(p => ({ id: p.id, name: names.get(p.id)!, employeeNo: p.employeeNo ?? '', department: p.department ?? '', shiftId: p.shiftId ?? null, category: order.has((p as any).empCategory) ? (p as any).empCategory as string : '', hours: hrs(mins.get(p.id) ?? 0), rank: rank(p) })).sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name)),
      away: (() => { const f = this.away(tenant), o: Record<string, Record<string, { kind: string; text: string }>> = {}; for (const p of people) for (const d of days) { const w = f(p.id, d); if (w) (o[p.id] ??= {})[d] = { kind: w.kind, text: w.text }; } return o; })(),
      short: (() => { const dem = this.demand(tenant); return days.map((d, i) => shifts.reduce((t, sh) => { const need = dem[sh.id]?.[i] ?? 0; return t + Math.max(0, need - plan.filter(p => p.date === d && p.shiftId === sh.id).reduce((n, p) => n + (p.personId ? 1 : p.places ?? 1), 0)); }, 0)); })(),
      ...(showCost && !keep ? { cost: (() => { const pay = this.pay(tenant), rules = this.tna.rules(tenant), catOfP = new Map(people.map(p => [p.id, (p as any).empCategory as string | undefined])), byDay = days.map(() => 0), byCat: Record<string, number> = {}, unpriced = new Set<string>();
        for (const a of plan) { const sh = a.personId ? byId.get(a.shiftId) : undefined; if (!sh || !a.personId) continue; const cat = catOfP.get(a.personId) ?? '', rate = pay.people[a.personId] ?? pay.rates[cat]; if (!rate) { unpriced.add(a.personId); continue; }
          const mult = this.svc.holidays.is(tenant, a.date, 'tna') ? rules.holidayRate : new Date(a.date + 'T00:00:00Z').getUTCDay() === 0 ? rules.sundayRate : 1, c = paidMin(sh) / 60 * rate * mult; byDay[days.indexOf(a.date)] += c; byCat[cat] = (byCat[cat] ?? 0) + c; }
        const r2 = (n: number) => Math.round(n * 100) / 100, total = r2(byDay.reduce((t, n) => t + n, 0)); return { currency: pay.currency, total, budget: pay.budget, over: pay.budget ? r2(total - pay.budget) : null, byDay: byDay.map(r2), byCategory: Object.fromEntries(Object.entries(byCat).map(([k, v]) => [k, r2(v)])), unpriced: unpriced.size }; })() } : {}),
      access: (() => { const l = this.accessLink(tenant); return { enabled: l.enabled, mode: l.mode }; })(), extend: doc.extend ?? {},
      acks: (() => { const on = new Set<string>(); for (const a of doc.assignments) { const l = this.live(a); if (l?.personId && seen.has(l.personId)) on.add(l.personId); } const done = [...on].filter(id => doc.acks?.[id]?.version === doc.history.length); return { rostered: on.size, acknowledged: done.length, people: done }; })(),
      categories, assignments, issues, totals, pending: assignments.filter(a => a.state !== 'published').length, version: doc.history.length, published: doc.history.length ? doc.history[doc.history.length - 1] : null, settings: set };
  }
  history(tenant: string, startIn: unknown) { return [...this.load(tenant, this.start(startIn)).history].reverse(); }

  /** Put a shift on a date for a person (or leave it open: no person, with a number of places), or change one already there. Always a draft or a pending change. */
  assign(tenant: string, input: any, actor = 'system', keep?: (personId: string) => boolean): Assignment {
    const date = String(input?.date ?? ''); if (!DATE.test(date) || Number.isNaN(Date.parse(date))) throw new HttpError(400, 'the date must be YYYY-MM-DD');
    const start = weekOf(date), doc = this.load(tenant, start), shift = this.tna.shifts(tenant).find(s => s.id === input?.shiftId); if (!shift) throw new HttpError(400, 'choose a shift');
    const personId = input?.personId ? String(input.personId) : null, places = personId ? undefined : Math.round(Number(input?.places ?? 1)), note = input?.note ? String(input.note).trim().slice(0, 200) : undefined;
    if (personId) { const p = this.people(tenant).find(x => x.id === personId); if (!p || (keep && !keep(personId))) throw new HttpError(404, 'that person is not on file, or is not linked to time and attendance'); }
    else if (keep) throw new HttpError(403, 'open shifts are for users who see every person');
    else if (!Number.isInteger(places) || places! < 1 || places! > 99) throw new HttpError(400, 'an open shift needs 1 to 99 places');
    const slot: Slot = { personId, shiftId: shift.id, ...(places ? { places } : {}), ...(note ? { note } : {}) };
    // Without an id, the person's shift on that date is replaced; with `add`, this is a further shift on the same day (a split shift).
    const sameDay = personId ? doc.assignments.filter(a => a.date === date && a.personId === personId && a.state !== 'cancelled') : [];
    const cur = input?.id ? doc.assignments.find(a => a.id === String(input.id)) : input?.add === true ? undefined : sameDay.length === 1 ? sameDay[0] : undefined;
    if (!input?.id && input?.add !== true && sameDay.length > 1) throw new HttpError(409, 'this person has more than one shift on that date: change or remove the one you mean');
    if (input?.id && !cur) throw new HttpError(404, 'that shift is no longer on the roster');
    if (sameDay.some(a => a !== cur && a.shiftId === shift.id)) throw new HttpError(409, 'this person already has that shift on that date'); if (!cur && sameDay.length >= 3) throw new HttpError(409, 'at most three shifts for a person in a day');
    let out: Assignment;
    if (!cur) { out = { id: randomUUID(), date, state: 'draft', ...slot }; doc.assignments.push(out); }
    else { if (keep && cur.personId && !keep(cur.personId)) throw new HttpError(403, 'that shift belongs to someone you do not manage');
      if (cur.date !== date) throw new HttpError(400, 'to move a shift to another date, remove it and add it there');
      const was = cur.state === 'draft' ? undefined : cur.was ?? { personId: cur.personId, shiftId: cur.shiftId, ...(cur.places ? { places: cur.places } : {}), ...(cur.note ? { note: cur.note } : {}) };
      const same = was && was.personId === slot.personId && was.shiftId === slot.shiftId && (was.places ?? 0) === (slot.places ?? 0) && (was.note ?? '') === (slot.note ?? '');   // put back as published: nothing is pending any more
      out = { id: cur.id, date, ...slot, state: !was ? 'draft' : same ? 'published' : 'changed', ...(was && !same ? { was } : {}) }; doc.assignments[doc.assignments.indexOf(cur)] = out; }
    this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.assign', { date, personId, shift: shift.name, state: out.state }); return out;
  }
  /** Take a shift off the roster. A draft goes at once; a published one stays in force until the week is next published. `undo` brings a pending change or cancellation back to what was published. */
  remove(tenant: string, input: any, actor = 'system', keep?: (personId: string) => boolean) {
    const start = this.start(input?.start), doc = this.load(tenant, start), i = doc.assignments.findIndex(a => a.id === String(input?.id ?? '')); if (i < 0) throw new HttpError(404, 'that shift is no longer on the roster');
    const a = doc.assignments[i]; if (keep && ((a.personId && !keep(a.personId)) || !a.personId)) throw new HttpError(403, 'that shift belongs to someone you do not manage');
    if (input?.undo === true) { if (a.state === 'draft' || a.state === 'published') throw new HttpError(409, 'there is nothing to undo on that shift');
      const back = { id: a.id, date: a.date, state: 'published' as const, ...(a.was ?? { personId: a.personId, shiftId: a.shiftId, ...(a.places ? { places: a.places } : {}), ...(a.note ? { note: a.note } : {}) }) };
      if (back.personId && doc.assignments.some(o => o !== a && o.date === a.date && o.personId === back.personId && o.state !== 'cancelled')) throw new HttpError(409, 'that person has since been given another shift on that date: remove it first');
      doc.assignments[i] = back; }
    else if (a.state === 'draft') doc.assignments.splice(i, 1);
    else doc.assignments[i] = { id: a.id, date: a.date, state: 'cancelled', ...(a.was ?? { personId: a.personId, shiftId: a.shiftId, ...(a.places ? { places: a.places } : {}), ...(a.note ? { note: a.note } : {}) }) };
    this.save(tenant, start, doc); this.store.audit(tenant, actor, input?.undo === true ? 'shiftreg.undo' : 'shiftreg.remove', { date: a.date, personId: a.personId }); return { ok: true };
  }
  /** Copy the week before into this one as drafts. What is already there is skipped, so copying twice adds nothing. */
  copy(tenant: string, startIn: unknown, actor = 'system', keep?: (personId: string) => boolean) {
    const start = this.start(startIn), from = this.load(tenant, addDays(start, -7)), doc = this.load(tenant, start), ok = new Set(this.people(tenant).map(p => p.id)), shifts = new Set(this.tna.shifts(tenant).map(s => s.id));
    let copied = 0; const skipped: { date: string; reason: string }[] = [];
    for (const src of from.assignments) { const p = this.planned(src); if (!p || (keep && (!p.personId || !keep(p.personId)))) continue; const date = addDays(p.date, 7);
      if (!shifts.has(p.shiftId)) { skipped.push({ date, reason: 'its shift no longer exists' }); continue; }
      if (p.personId && !ok.has(p.personId)) { skipped.push({ date, reason: 'the person is no longer on file or linked to time and attendance' }); continue; }
      if (doc.assignments.some(a => a.date === date && a.personId === p.personId && a.shiftId === p.shiftId)) { skipped.push({ date, reason: 'already on this week' }); continue; }
      doc.assignments.push({ id: randomUUID(), date, state: 'draft', personId: p.personId, shiftId: p.shiftId, ...(p.places ? { places: p.places } : {}), ...(p.note ? { note: p.note } : {}) }); copied++; }
    if (copied) this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.copy', { start, copied, skipped: skipped.length }); return { copied, skipped };
  }
  // ---- access from the roster
  accessLink(tenant: string): AccessLink { let s: any = {}; try { s = JSON.parse(this.store.getSetting(tenant, 'shiftreg.access') ?? '{}'); } catch { /* defaults */ } return { enabled: s.enabled === true, shiftProfiles: s.shiftProfiles ?? {}, off: s.off ?? 'last', mode: s.mode === 'window' ? 'window' : 'day', leadMinutes: s.leadMinutes ?? 30, afterMinutes: s.afterMinutes ?? 30 }; }
  setAccessLink(tenant: string, input: any, actor = 'system'): AccessLink {
    const cur = this.accessLink(tenant), profiles = new Set(this.svc.listProfiles(tenant).map(p => p.id)), shifts = new Set(this.tna.shifts(tenant).map(s => s.id)), map: Record<string, string> = {};
    for (const [sid, pid] of Object.entries(input?.shiftProfiles ?? cur.shiftProfiles)) { if (!pid) continue; if (!shifts.has(sid.split('|')[0])) continue; if (!profiles.has(String(pid))) throw new HttpError(400, 'choose an access profile from the list'); map[sid] = String(pid); }
    const off = String(input?.off ?? cur.off); if (off !== 'last' && off !== 'none' && !profiles.has(off)) throw new HttpError(400, 'choose what a day without a shift means');
    const enabled = input?.enabled === undefined ? cur.enabled : input.enabled === true; if (enabled && !Object.keys(map).length) throw new HttpError(400, 'link at least one shift to an access profile first');
    const mode = input?.mode === undefined ? cur.mode : input.mode === 'window' ? 'window' as const : 'day' as const, lead = input?.leadMinutes === undefined ? cur.leadMinutes : Math.round(Number(input.leadMinutes)), aft = input?.afterMinutes === undefined ? cur.afterMinutes : Math.round(Number(input.afterMinutes));
    for (const [v, label] of [[lead, 'before the shift'], [aft, 'after the shift']] as const) if (!Number.isInteger(v) || v < 0 || v > 240) throw new HttpError(400, `minutes ${label}: 0 to 240`);
    const s: AccessLink = { enabled, shiftProfiles: map, off, mode, leadMinutes: lead, afterMinutes: aft }; this.store.setSetting(tenant, 'shiftreg.access', JSON.stringify(s)); this.store.audit(tenant, actor, 'shiftreg.access', { enabled, mode, shifts: Object.keys(map).length, off }); return s;
  }
  /** Turn the published roster of a week into dated changes of access profile, on each person's own profile roster (the one under Access). Only today and later; what the roster wrote for this week before is replaced.
   *  The profile changes at the start of the day. After a night shift the person stays on that shift's profile for the following day, so the morning is covered. After the last rostered week they go back to the profile they had before the roster took over. */
  private syncAccess(tenant: string, start: string, now: number) {
    const link = this.accessLink(tenant); if (!link.enabled) return undefined;
    const today = new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString().slice(0, 10); if (addDays(start, 8) < today) return { people: 0, changes: 0 };   // a week that is over: nothing to change now
    const shifts = new Map(this.tna.shifts(tenant).map(s => [s.id, s])), profiles = new Set(this.svc.listProfiles(tenant).map(p => p.id));
    const liveOf = (wk: string) => { const m = new Map<string, Map<string, string>>(); for (const a of this.load(tenant, wk).assignments) { const l = this.live(a); if (!l || !l.personId) continue; const d = m.get(l.personId) ?? new Map(); const had = d.get(l.date), sh = shifts.get(l.shiftId); if (!had || (sh && shifts.get(had) && hm(sh.start) < hm(shifts.get(had)!.start))) d.set(l.date, l.shiftId); m.set(l.personId, d); } return m; };   // a split shift: the day goes by its first part
    const here = liveOf(start), before = liveOf(addDays(start, -7)), after = liveOf(addDays(start, 7));
    let bases: Record<string, string | null> = {}; try { bases = JSON.parse(this.store.getSetting(tenant, 'shiftreg.accessbase') ?? '{}'); } catch { /* none */ }
    const night = (sid?: string) => { const s = sid ? shifts.get(sid) : undefined; return !!s && hm(s.end) <= hm(s.start); }, pick = (sid: string | undefined, branch?: string) => { const id = sid ? (branch && link.shiftProfiles[sid + '|' + branch]) || link.shiftProfiles[sid] : undefined; return id && profiles.has(id) ? id : undefined; };
    let people = 0, changes = 0; const doc = this.load(tenant, start), version = doc.history.length, grants = this.grants(tenant, start), clock = new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString().slice(11, 16), parts = new Map<string, { date: string; sid: string; id: string }[]>(); for (const a of doc.assignments) { const l = this.live(a); if (l?.personId) parts.set(l.personId, [...(parts.get(l.personId) ?? []), { date: l.date, sid: l.shiftId, id: a.id }]); }
    for (const g of grants) if (g.state === 'pending') { g.state = 'withdrawn'; g.decidedAt = new Date(now).toISOString(); }
    for (const p of this.store.listPeople(tenant)) { const mine = here.get(p.id), old = (p.profileRoster ?? []) as any[], had = old.some(r => r.src === 'shiftreg' && r.wk === start); if ((!mine && !had) || p.status === 'deleted' || p.kind === 'visitor') continue;
      if (!(p.id in bases)) bases[p.id] = p.profileId ?? null; const base = bases[p.id], add: { from: string; time?: string; profileId: string | null; shiftId?: string }[] = [], prof = (sid?: string) => pick(sid, p.branch);
      if (mine && link.mode === 'window') {   // on the shift's profile from a little before it to a little after it, and on the outside profile the rest of the time
        const outside = link.off === 'last' ? base : link.off === 'none' ? null : profiles.has(link.off) ? link.off : base, wins: { a: number; b: number; profileId: string; shiftId: string }[] = [];
        for (const { date, sid, id } of (parts.get(p.id) ?? []).filter(x => shifts.has(x.sid)).sort((x, y) => span(start, x.date, shifts.get(x.sid)!)[0] - span(start, y.date, shifts.get(y.sid)!)[0])) { const sh = shifts.get(sid), pr = prof(sid); if (!sh || !pr) continue; let [a, b] = span(start, date, sh); const ext = doc.extend?.[id];
          if (ext) { const dayStart = a - hm(sh.start); let e = dayStart + hm(ext); if (e <= a) e += 1440; if (e > b) b = e; } wins.push({ a: a - link.leadMinutes, b: b + link.afterMinutes, profileId: pr, shiftId: sid }); }
        const steps: { t: number; profileId: string | null; shiftId?: string }[] = []; if (wins.length && !before.has(p.id)) steps.push({ t: 0, profileId: outside });
        wins.forEach((w, i) => { steps.push({ t: w.a, profileId: w.profileId, shiftId: w.shiftId }); const nx = wins[i + 1]; if (!nx || nx.a > w.b) steps.push({ t: w.b, profileId: outside }); });
        if (wins.length && !after.has(p.id)) steps.push({ t: Math.max(7 * 1440, wins[wins.length - 1].b), profileId: base });                // no roster the week after: back to how they were
        const nowT = Math.round((Date.parse(today + 'T' + clock + ':00Z') - Date.parse(start + 'T00:00:00Z')) / 60_000), stamp = (t: number) => ({ from: addDays(start, Math.floor(t / 1440)), time: `${String(Math.floor((t % 1440) / 60)).padStart(2, '0')}:${String(t % 1440 % 60).padStart(2, '0')}` });
        const past = steps.filter(x => x.t <= nowT).pop(); if (past && nowT >= 0) add.push({ ...stamp(Math.max(nowT, 0)), profileId: past.profileId, shiftId: past.shiftId });   // what should be in force right now
        for (const x of steps.filter(v => v.t > nowT)) { const last = add[add.length - 1]; if (last && last.profileId === x.profileId && !x.shiftId) continue; add.push({ ...stamp(x.t), profileId: x.profileId, shiftId: x.shiftId }); }
      } else if (mine) { let cur: string | null | undefined, sent: string | null | undefined, any = false, touched = false, prevShift = before.get(p.id)?.get(addDays(start, -1));
        const emit = (from: string, shiftId?: string) => { if (cur === undefined || (any && cur === sent)) return; add.push({ from, profileId: cur, shiftId }); sent = cur; any = true; };
        for (let i = 0; i < 7; i++) { const d = addDays(start, i), sid = mine.get(d), carried = night(prevShift) ? prof(prevShift) : undefined;   // the morning after a night shift
          const want = sid ? prof(sid) : carried ?? (link.off === 'last' ? undefined : link.off === 'none' ? null : profiles.has(link.off) ? link.off : undefined);
          prevShift = sid; if (want !== undefined) { cur = want; touched = true; } if (d >= today) emit(d, sid); }
        if (touched && !after.has(p.id)) { const d = addDays(start, night(prevShift) && prof(prevShift) ? 8 : 7); cur = base; emit(d < today ? today : d); } }   // no roster the week after: back to how they were
      else add.push({ from: start < today ? today : start, profileId: base });                                     // no longer on this week's roster at all
      const dates = new Set(add.map(a => a.from)), kept = old.filter(r => !(r.src === 'shiftreg' && r.wk === start) && !(dates.has(r.from) && !r.src)), k = (r: any) => r.from + ' ' + (r.time ?? '');
      const made = add.map(a => ({ id: randomUUID(), from: a.from, ...(a.time ? { time: a.time } : {}), profileId: a.profileId, src: 'shiftreg', wk: start, shiftId: a.shiftId })), next = [...kept, ...made.map(({ shiftId: _s, ...r }) => r)].sort((a, b) => k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0).slice(0, 60), inPlan = new Set(next.map(r => r.id));
      this.store.savePerson({ ...p, profileRoster: next } as any); people++; changes += add.length;
      for (const m of made) grants.push({ id: m.id, personId: p.id, from: m.from, ...(m.time ? { time: m.time } : {}), profileId: m.profileId, ...(m.shiftId ? { shiftId: m.shiftId } : {}), version, at: new Date(now).toISOString(), ...(inPlan.has(m.id) ? { state: 'pending' as const } : { state: 'rejected' as const, decidedAt: new Date(now).toISOString(), reason: 'this person already has 60 dated profile changes waiting' }) }); }
    this.store.setSetting(tenant, 'shiftreg.grants.' + start, JSON.stringify(grants.slice(-4000)));
    this.store.setSetting(tenant, 'shiftreg.accessbase', JSON.stringify(bases)); this.store.audit(tenant, 'shiftreg', 'shiftreg.access.sync', { start, people, changes });
    return { people, changes };
  }

  private grants(tenant: string, start: string): Grant[] { try { return JSON.parse(this.store.getSetting(tenant, 'shiftreg.grants.' + start) ?? '[]'); } catch { return []; } }
  /** The access changes the roster asked for in a week, newest first, with what became of each. */
  grantList(tenant: string, startIn: unknown, keep?: (personId: string) => boolean) {
    const start = this.start(startIn), names = new Map(this.store.listPeople(tenant).map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()])), profs = new Map(this.svc.listProfiles(tenant).map(p => [p.id, p.name])), shifts = new Map(this.tna.shifts(tenant).map(s => [s.id, s.name]));
    return this.grants(tenant, start).filter(g => !keep || keep(g.personId)).map(g => ({ ...g, person: names.get(g.personId) ?? 'No longer on file', profile: g.profileId ? profs.get(g.profileId) ?? 'A profile since removed' : 'Own access groups only', shift: g.shiftId ? shifts.get(g.shiftId) ?? '' : '' })).sort((a, b) => (a.from + (a.time ?? '')) < (b.from + (b.time ?? '')) ? 1 : -1);
  }
  /** Follow up the access changes that have come due: accepted once in force, rejected with the reason when they cannot be, and a notice when one is refused or has not reached a terminal. Run every minute. */
  accessTick(tenant: string, now = Date.now()) {
    if (!this.accessLink(tenant).enabled) return 0; const local = new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString(), today = local.slice(0, 10), clock = local.slice(11, 16), profs = new Set(this.svc.listProfiles(tenant).map(p => p.id)); let moved = 0;
    const failing = new Map<string, string>(); for (const f of this.store.failing(tenant, 500)) if (!failing.has(f.personId)) failing.set(f.personId, `${this.store.listDevices(tenant).find(d => d.id === f.deviceId)?.name ?? f.deviceId}: ${f.lastError ?? 'no answer'}`);
    for (const wk of [addDays(weekOf(today), -7), weekOf(today), addDays(weekOf(today), 7)]) { const list = this.grants(tenant, wk); if (!list.length) continue; let dirty = false; const stamp = new Date(now).toISOString();
      for (const g of list) { const p = this.store.getPerson(tenant, g.personId), name = p ? `${p.firstName} ${p.lastName}`.trim() : 'Someone', due = g.from < today || (g.from === today && (g.time ?? '00:00') <= clock);
        if (g.state === 'pending' && due) { const set = (state: Grant['state'], reason?: string) => { (g as Grant).state = state; g.decidedAt = stamp; if (reason) g.reason = reason; dirty = true; moved++; };
          if (!p || p.status === 'deleted') set('rejected', 'the person is no longer on file'); else if (g.profileId && !profs.has(g.profileId)) set('rejected', 'its access profile was removed');
          else if (p.rosterApplied === g.id) { set('accepted'); for (const o of list) if (o !== g && o.personId === g.personId && o.state === 'accepted') { o.state = 'expired'; o.decidedAt = stamp; } }
          else if (!(p.profileRoster ?? []).some(r => r.id === g.id)) set('expired', 'a later change took its place before it came into force');
          if ((g.state as string) === 'rejected' && !g.notified) { g.notified = true; this.notify?.(tenant, `Roster access change refused: ${name}`, `The roster asked for ${name}'s access to change on ${g.from}${g.time ? ' at ' + g.time : ''}, and it could not be done: ${g.reason}. Their access has not changed. The roster itself is unchanged.`); } }
        if (g.state === 'accepted' && !g.delivered) { const bad = failing.get(g.personId), age = now - Date.parse(g.decidedAt ?? stamp);
          if (bad && g.problem !== bad) { g.problem = bad; dirty = true; if (!g.notified && age > 120_000) { g.notified = true; this.notify?.(tenant, `Roster access change has not reached a terminal: ${name}`, `${name}'s access changed on ${g.from}${g.time ? ' at ' + g.time : ''} as the roster asked, but a terminal has not taken the change yet (${bad}). Until it does, that terminal works on what it had before. It is tried again automatically; see Sync.`); } }
          else if (!bad && age > 120_000) { g.delivered = true; delete g.problem; dirty = true; } } }
      if (dirty) this.store.setSetting(tenant, 'shiftreg.grants.' + wk, JSON.stringify(list)); }
    return moved;
  }
  accessTickAll(now = Date.now()) { for (const t of this.store.tenants()) { try { this.accessTick(t, now); } catch (e) { console.error('roster access error', t, e); } } }
  /** Approved overtime: let a published shift's access window run to a later time (or back to the shift's end, with no time). Takes effect at once. Only where access follows the shift to the minute. */
  extend(tenant: string, input: any, actor: string, now = Date.now()) {
    const link = this.accessLink(tenant); if (!link.enabled || link.mode !== 'window') throw new HttpError(409, 'access windows are not switched on: under "Access from the roster", choose access around each shift');
    const start = this.start(input?.start), doc = this.load(tenant, start), a = doc.assignments.find(x => x.id === String(input?.id ?? '')), l = a && this.live(a); if (!a || !l || !l.personId) throw new HttpError(404, 'that shift is not published, or is no longer on the roster');
    const until = input?.until ? String(input.until) : ''; if (until && !HHMM.test(until)) throw new HttpError(400, 'the time must be HH:MM');
    const ext = { ...(doc.extend ?? {}) }; if (until) ext[a.id] = until; else delete ext[a.id]; doc.extend = ext; this.save(tenant, start, doc);
    this.store.audit(tenant, actor, 'shiftreg.extend', { date: l.date, personId: l.personId, until: until || null }); return { until, access: this.syncAccess(tenant, start, now) };
  }

  // ---- pay rates and the cost of a roster (administrators only)
  pay(tenant: string): PaySettings { let s: any = {}; try { s = JSON.parse(this.store.getSecretSetting(tenant, 'shiftreg.pay') ?? '{}'); } catch { /* none */ } return { rates: s.rates ?? {}, people: s.people ?? {}, budget: s.budget ?? 0, currency: s.currency ?? 'R' }; }
  setPay(tenant: string, input: any, actor = 'system'): PaySettings {
    const cur = this.pay(tenant), money = (v: unknown, label: string, max: number) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > max) throw new HttpError(400, `${label}: 0 to ${max}`); return Math.round(n * 100) / 100; };
    const rates = { ...cur.rates }; for (const [k, v] of Object.entries(input?.rates ?? {})) { if (!EMP_CATEGORIES[k]) continue; const n = money(v, EMP_CATEGORIES[k] + ' rate', 100000); if (n) rates[k] = n; else delete rates[k]; }
    const people = { ...cur.people }; for (const [k, v] of Object.entries(input?.people ?? {})) { if (!this.store.getPerson(tenant, k)) continue; const n = v === null || v === '' ? 0 : money(v, 'the person\'s rate', 100000); if (n) people[k] = n; else delete people[k]; }
    const s: PaySettings = { rates, people, budget: input?.budget === undefined ? cur.budget : money(input.budget, 'the weekly budget', 1e9), currency: input?.currency === undefined ? cur.currency : String(input.currency).trim().slice(0, 4) || 'R' };
    this.store.setSecretSetting(tenant, 'shiftreg.pay', JSON.stringify(s)); this.store.audit(tenant, actor, 'shiftreg.pay', { categories: Object.keys(rates).length, people: Object.keys(people).length }); return s;   // the audit log says that rates changed, never what they are
  }
  // ---- demand: how many people each shift needs on each day of the week (Monday first)
  demand(tenant: string): Record<string, number[]> { try { return JSON.parse(this.store.getSetting(tenant, 'shiftreg.demand') ?? '{}'); } catch { return {}; } }
  setDemand(tenant: string, input: any, actor = 'system') { const shifts = new Set(this.tna.shifts(tenant).map(s => s.id)), out: Record<string, number[]> = {};
    for (const [sid, list] of Object.entries(input?.demand ?? {})) { if (!shifts.has(sid) || !Array.isArray(list)) continue; const row = Array.from({ length: 7 }, (_, i) => { const n = Math.round(Number(list[i] ?? 0)); if (!Number.isInteger(n) || n < 0 || n > 999) throw new HttpError(400, 'people needed: 0 to 999'); return n; }); if (row.some(Boolean)) out[sid] = row; }
    this.store.setSetting(tenant, 'shiftreg.demand', JSON.stringify(out)); this.store.audit(tenant, actor, 'shiftreg.demand', { shifts: Object.keys(out).length }); return out; }
  /** Add open shifts to a week for what the demand asks beyond the people already rostered and the places already open. Drafts; running it twice adds nothing. */
  openFromDemand(tenant: string, startIn: unknown, actor = 'system') {
    const start = this.start(startIn), doc = this.load(tenant, start), dem = this.demand(tenant), shifts = new Set(this.tna.shifts(tenant).map(s => s.id)); let places = 0, shiftsAdded = 0;
    for (const [sid, row] of Object.entries(dem)) { if (!shifts.has(sid)) continue; row.forEach((need, i) => { const date = addDays(start, i), have = doc.assignments.reduce((n, a) => { const p = this.planned(a); return p && p.date === date && p.shiftId === sid ? n + (p.personId ? 1 : p.places ?? 1) : n; }, 0), more = need - have; if (more <= 0) return;
      const open = doc.assignments.find(a => a.date === date && !a.personId && a.shiftId === sid && a.state === 'draft'); if (open) open.places = (open.places ?? 1) + more; else { doc.assignments.push({ id: randomUUID(), date, state: 'draft', personId: null, shiftId: sid, places: more }); shiftsAdded++; } places += more; }); }
    if (places) this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.demand.open', { start, places }); return { places, shifts: shiftsAdded };
  }
  /** How the work has been shared over the last weeks (the planned roster, this week included): hours, shifts, nights and weekend days for each person, with the average of their category beside it. */
  fairness(tenant: string, startIn: unknown, weeksIn: unknown = 4, keep?: (personId: string) => boolean) {
    const start = this.start(startIn), weeks = Math.min(12, Math.max(1, Math.round(Number(weeksIn) || 4))), shifts = new Map(this.tna.shifts(tenant).map(s => [s.id, s])), set = this.settings(tenant), tally = new Map<string, { min: number; shifts: number; nights: number; weekend: number }>();
    for (let w = 0; w < weeks; w++) for (const a of this.load(tenant, addDays(start, -7 * w)).assignments) { const p = this.planned(a), s = p && shifts.get(p.shiftId); if (!p || !s || !p.personId) continue; const t = tally.get(p.personId) ?? { min: 0, shifts: 0, nights: 0, weekend: 0 }, dow = new Date(p.date + 'T00:00:00Z').getUTCDay();
      t.min += paidMin(s); t.shifts++; if (hm(s.end) <= hm(s.start)) t.nights++; if (dow === 0 || dow === 6) t.weekend++; tally.set(p.personId, t); }
    const rows = this.people(tenant).filter(p => !keep || keep(p.id)).map(p => { const t = tally.get(p.id) ?? { min: 0, shifts: 0, nights: 0, weekend: 0 }, cat = set.categories.find(c => c.id === (p as any).empCategory); return { id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), category: cat?.id ?? '', categoryName: cat?.name ?? 'No category', rank: cat ? set.categories.indexOf(cat) : 99, hours: Math.round(t.min / 6) / 10, shifts: t.shifts, nights: t.nights, weekend: t.weekend }; });
    const avg = new Map<string, number>(); for (const c of new Set(rows.map(r => r.category))) { const l = rows.filter(r => r.category === c); avg.set(c, Math.round(l.reduce((t, r) => t + r.hours, 0) / l.length * 10) / 10); }
    return { from: addDays(start, -7 * (weeks - 1)), to: addDays(start, 6), weeks, rows: rows.map(r => ({ ...r, categoryAverage: avg.get(r.category) ?? 0 })).sort((a, b) => a.rank - b.rank || b.hours - a.hours || a.name.localeCompare(b.name)) };
  }

  // ---- rotating patterns
  patterns(tenant: string): Pattern[] { try { return JSON.parse(this.store.getSetting(tenant, 'shiftreg.patterns') ?? '[]'); } catch { return []; } }
  savePattern(tenant: string, input: any, actor = 'system'): Pattern {
    const name = String(input?.name ?? '').trim().slice(0, 60); if (!name) throw new HttpError(400, 'give the pattern a name');
    const shifts = new Set(this.tna.shifts(tenant).map(s => s.id)), cycle: string[] = Array.isArray(input?.cycle) ? input.cycle.map((x: unknown) => x ? String(x) : '') : [];
    if (cycle.length < 2 || cycle.length > 56) throw new HttpError(400, 'a pattern is 2 to 56 days long'); if (!cycle.some(Boolean)) throw new HttpError(400, 'a pattern needs at least one shift'); if (cycle.some(x => x && !shifts.has(x))) throw new HttpError(400, 'the pattern uses a shift that does not exist');
    const list = this.patterns(tenant), cur = input?.id ? list.find(p => p.id === String(input.id)) : undefined; if (input?.id && !cur) throw new HttpError(404, 'that pattern no longer exists');
    if (list.some(p => p !== cur && p.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'another pattern already has that name');
    const p: Pattern = { id: cur?.id ?? randomUUID(), name, cycle }; if (cur) list[list.indexOf(cur)] = p; else list.push(p);
    this.store.setSetting(tenant, 'shiftreg.patterns', JSON.stringify(list)); this.store.audit(tenant, actor, 'shiftreg.pattern.save', { name, days: cycle.length }); return p;
  }
  removePattern(tenant: string, id: unknown, actor = 'system') { const list = this.patterns(tenant), p = list.find(x => x.id === String(id ?? '')); if (!p) throw new HttpError(404, 'that pattern no longer exists');
    this.store.setSetting(tenant, 'shiftreg.patterns', JSON.stringify(list.filter(x => x !== p))); this.store.audit(tenant, actor, 'shiftreg.pattern.remove', { name: p.name }); return { ok: true }; }
  /** Roll a pattern out over whole weeks for some people, as drafts. `startDay` is where in the cycle the first date falls (1 = its first day); `stagger` moves each next person that many days on, for crews that follow one another.
   *  A date a person already has a shift on, or is on leave, is left alone, so applying twice adds nothing. Shifts that have gone are skipped too. */
  applyPattern(tenant: string, input: any, actor = 'system', keep?: (personId: string) => boolean) {
    const pat = this.patterns(tenant).find(p => p.id === String(input?.patternId ?? '')); if (!pat) throw new HttpError(404, 'choose a pattern');
    const from = this.start(input?.from), weeks = Math.round(Number(input?.weeks ?? 1)), startDay = Math.round(Number(input?.startDay ?? 1)), stagger = Math.round(Number(input?.stagger ?? 0));
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 12) throw new HttpError(400, 'roll a pattern out over 1 to 12 weeks at a time'); if (!Number.isInteger(startDay) || startDay < 1 || startDay > pat.cycle.length) throw new HttpError(400, `the starting day is 1 to ${pat.cycle.length}`); if (!Number.isInteger(stagger) || stagger < 0 || stagger > 56) throw new HttpError(400, 'the step between people is 0 to 56 days');
    const ok = new Set(this.people(tenant).filter(p => !keep || keep(p.id)).map(p => p.id)), ids: string[] = (Array.isArray(input?.personIds) ? [...new Set<string>(input.personIds.map(String))] : []).filter(id => ok.has(id)); if (!ids.length || ids.length > 1000) throw new HttpError(400, 'choose 1 to 1000 people who are linked to time and attendance');
    const shifts = new Set(this.tna.shifts(tenant).map(s => s.id)), away = this.away(tenant); let added = 0, existing = 0, leave = 0;
    for (let w = 0; w < weeks; w++) { const wk = addDays(from, w * 7), doc = this.load(tenant, wk); let touched = false;
      for (let d = 0; d < 7; d++) { const date = addDays(wk, d); ids.forEach((pid, i) => { const shiftId = pat.cycle[(startDay - 1 + i * stagger + w * 7 + d) % pat.cycle.length]; if (!shiftId || !shifts.has(shiftId)) return;
        if (doc.assignments.some(a => a.date === date && (a.personId === pid || a.was?.personId === pid))) { existing++; return; } if (away(pid, date)?.kind === 'leave') { leave++; return; }
        doc.assignments.push({ id: randomUUID(), date, state: 'draft', personId: pid, shiftId }); added++; touched = true; }); }
      if (touched) this.save(tenant, wk, doc); }
    this.store.audit(tenant, actor, 'shiftreg.pattern.apply', { pattern: pat.name, from, weeks, people: ids.length, added }); return { added, existing, leave, people: ids.length, from, to: addDays(from, weeks * 7 - 1) };
  }
  /** Put people in an employment category (or none). */
  setCategory(tenant: string, input: any, actor = 'system', keep?: (personId: string) => boolean) {
    const cat = input?.category ? String(input.category) : ''; if (cat && !EMP_CATEGORIES[cat]) throw new HttpError(400, 'that category does not exist');
    const ids: string[] = Array.isArray(input?.personIds) ? [...new Set<string>(input.personIds.map(String))] : []; if (!ids.length || ids.length > 1000) throw new HttpError(400, 'choose 1 to 1000 people');
    let changed = 0; for (const id of ids) { const p = this.store.getPerson(tenant, id); if (!p || p.status === 'deleted' || (keep && !keep(id))) continue; if (((p as any).empCategory ?? '') === cat) continue; this.store.savePerson({ ...p, empCategory: cat || undefined } as any); changed++; }
    this.store.audit(tenant, actor, 'shiftreg.category', { category: cat || null, people: changed }); return { changed };
  }
  /** Give the week's open shifts to people, as drafts, by employment category: the first category in the list is filled first, each person up to that category's weekly hours, then the next category.
   *  Within a category the person with the fewest hours so far goes next, so the work is spread. Nobody is given two shifts on a day, a shift that overlaps another, or one that leaves less than the set rest. */
  fill(tenant: string, startIn: unknown, actor = 'system') {
    const start = this.start(startIn), doc = this.load(tenant, start), set = this.settings(tenant), shifts = new Map(this.tna.shifts(tenant).map(s => [s.id, s])), people = this.people(tenant), rest = set.minRestHours * 60;
    const spans = new Map<string, (readonly [number, number])[]>(), mins = new Map<string, number>(), taken = new Set<string>();
    for (const wk of [addDays(start, -7), start, addDays(start, 7)]) for (const x of (wk === start ? doc : this.load(tenant, wk)).assignments) { const p = this.planned(x), s = p && shifts.get(p.shiftId); if (!p || !s || !p.personId) continue;
      const l = spans.get(p.personId) ?? []; l.push(span(start, p.date, s)); spans.set(p.personId, l); if (wk === start) { mins.set(p.personId, (mins.get(p.personId) ?? 0) + paidMin(s)); taken.add(p.personId + '|' + p.date); } }
    const opens = doc.assignments.filter(a => a.state !== 'cancelled' && !a.personId && shifts.has(a.shiftId)).map(a => ({ a, s: shifts.get(a.shiftId)!, left: a.places ?? 1, sp: span(start, a.date, shifts.get(a.shiftId)!) })).sort((x, y) => x.sp[0] - y.sp[0]);
    const places = opens.reduce((t, o) => t + o.left, 0); if (!places) throw new HttpError(409, 'there are no open shifts in this week to give out: add them in the Open shifts row first');
    const away = this.away(tenant), fits = (pid: string, o: typeof opens[number]) => !taken.has(pid + '|' + o.a.date) && !away(pid, o.a.date, o.s) && !(spans.get(pid) ?? []).some(sp => o.sp[0] < sp[1] + rest && sp[0] < o.sp[1] + rest);
    const by: { id: string; name: string; shifts: number; hours: number; people: number; stillBelow: number }[] = [];
    for (const c of set.categories) { const members = people.filter(p => (p as any).empCategory === c.id), cap = Math.min(c.weeklyHours, set.maxWeekHours) * 60; let given = 0, m = 0;
      for (let again = true; again;) { again = false;
        for (const p of [...members].sort((x, y) => (mins.get(x.id) ?? 0) - (mins.get(y.id) ?? 0) || `${x.firstName} ${x.lastName}`.localeCompare(`${y.firstName} ${y.lastName}`))) { const have = mins.get(p.id) ?? 0; if (have >= cap) continue;
          const o = opens.find(v => v.left > 0 && have + paidMin(v.s) <= cap && fits(p.id, v)); if (!o) continue;
          doc.assignments.push({ id: randomUUID(), date: o.a.date, state: 'draft', personId: p.id, shiftId: o.a.shiftId, ...(o.a.note ? { note: o.a.note } : {}) }); o.left--; given++; m += paidMin(o.s); again = true;
          mins.set(p.id, have + paidMin(o.s)); taken.add(p.id + '|' + o.a.date); const l = spans.get(p.id) ?? []; l.push(o.sp); spans.set(p.id, l); } }
      by.push({ id: c.id, name: c.name, shifts: given, hours: Math.round(m / 6) / 10, people: members.length, stillBelow: members.filter(p => (mins.get(p.id) ?? 0) < c.weeklyHours * 60).length }); }
    // the open shifts that were given out: fewer places, or gone. One that was published stays in force until the week is published again.
    for (const o of opens) { const a = o.a, had = a.places ?? 1; if (o.left === had) continue; const i = doc.assignments.indexOf(a), was = a.state === 'draft' ? undefined : a.was ?? { personId: null, shiftId: a.shiftId, places: had, ...(a.note ? { note: a.note } : {}) };
      if (!o.left) { if (!was) doc.assignments.splice(i, 1); else doc.assignments[i] = { id: a.id, date: a.date, state: 'cancelled', ...was }; }
      else doc.assignments[i] = { ...a, places: o.left, state: was ? 'changed' : 'draft', ...(was ? { was } : {}) }; }
    const assigned = by.reduce((t, c) => t + c.shifts, 0), left = opens.reduce((t, o) => t + o.left, 0);
    if (assigned) this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.fill', { start, assigned, left });
    return { assigned, left, places, byCategory: by, awaySkipped: new Set(people.filter(p => EMP_CATEGORIES[(p as any).empCategory]).flatMap(p => opens.filter(o => o.left > 0 && away(p.id, o.a.date, o.s)).map(() => p.id))).size, uncategorised: people.filter(p => !EMP_CATEGORIES[(p as any).empCategory]).length };
  }
  /** Make the planned roster of a week the one in force. Refused while one person is on two shifts at once. */
  publish(tenant: string, startIn: unknown, actor: string, now = Date.now()): Publication {
    const start = this.start(startIn), doc = this.load(tenant, start), shifts = new Map(this.tna.shifts(tenant).map(s => [s.id, s])), names = new Map(this.people(tenant).map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
    const blocks = this.issues(tenant, start, shifts, names).filter(i => i.level === 'block'); if (blocks.length) throw new HttpError(409, `This week cannot be published yet: ${blocks[0].text}` + (blocks.length > 1 ? ` (and ${blocks.length - 1} more)` : ''));
    const pending = doc.assignments.filter(a => a.state !== 'published'); if (!pending.length) throw new HttpError(409, 'there is nothing new to publish for this week');
    const say = (s: Slot) => `${s.personId ? names.get(s.personId) ?? 'someone no longer on file' : `open (${s.places ?? 1})`}: ${shifts.get(s.shiftId)?.name ?? 'a shift since deleted'}`, who = (s: Slot) => s.personId ? names.get(s.personId) ?? 'someone no longer on file' : `Open shift (${s.places ?? 1})`;
    const changes = pending.map(a => ({ kind: a.state === 'draft' ? 'added' as const : a.state === 'cancelled' ? 'cancelled' as const : 'changed' as const, date: a.date, person: who(a), shift: shifts.get(a.shiftId)?.name ?? 'a shift since deleted', ...(a.state === 'changed' && a.was ? { before: say(a.was) } : {}) }));
    doc.assignments = doc.assignments.filter(a => a.state !== 'cancelled').map(a => ({ id: a.id, date: a.date, state: 'published' as const, personId: a.personId, shiftId: a.shiftId, ...(a.places ? { places: a.places } : {}), ...(a.note ? { note: a.note } : {}) }));
    const pub: Publication = { version: doc.history.length + 1, at: new Date(now).toISOString(), by: actor, changes }; doc.history.push(pub);
    this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.publish', { start, version: pub.version, changes: changes.length });
    const access = this.syncAccess(tenant, start, now); if (access) { pub.access = access; this.save(tenant, start, doc); }
    return pub;
  }

  // ---- what an employee sees and does for themselves (used by the self-service page; always one person, always the published roster)
  /** One person's published shifts in a week, whether they have acknowledged this version, and the published open shifts they could ask for. */
  mine(tenant: string, personId: string, startIn: unknown) {
    const start = this.start(startIn), doc = this.load(tenant, start), shifts = new Map(this.tna.shifts(tenant).map(s => [s.id, s])), away = this.away(tenant), version = doc.history.length;
    const say = <E extends object>(id: string, date: string, sid: string, extra: E) => { const s = shifts.get(sid); return { id, date, shift: s?.name ?? 'Shift', start: s?.start ?? '', end: s?.end ?? '', nextDay: !!s && hm(s.end) <= hm(s.start), breaks: (s?.breaks ?? []).map(b => `${b.name} ${b.minutes} min${b.paid ? ' (paid)' : ''}`), ...extra }; };
    const live = doc.assignments.map(a => ({ a, l: this.live(a) })).filter(x => x.l) as { a: Assignment; l: Slot & { id: string; date: string } }[];
    const shiftsMine = live.filter(x => x.l.personId === personId).map(x => say(x.a.id, x.l.date, x.l.shiftId, { note: x.l.note ?? '' })).sort((x, y) => (x.date + x.start) < (y.date + y.start) ? -1 : 1), busy = new Set(shiftsMine.map(x => x.date));
    const open = live.filter(x => !x.l.personId && x.a.state === 'published' && !busy.has(x.l.date) && away(personId, x.l.date, shifts.get(x.l.shiftId))?.kind !== 'leave').map(x => say(x.a.id, x.l.date, x.l.shiftId, { places: x.l.places ?? 1, note: x.l.note ?? '' })).sort((x, y) => (x.date + x.start) < (y.date + y.start) ? -1 : 1);
    return { start, days: Array.from({ length: 7 }, (_, i) => addDays(start, i)), version, published: version ? doc.history[version - 1].at : null, shifts: shiftsMine, acknowledged: !!version && doc.acks?.[personId]?.version === version, open };
  }
  /** The person says they have seen the roster as it is published now. */
  ack(tenant: string, personId: string, startIn: unknown, now = Date.now()) { const start = this.start(startIn), doc = this.load(tenant, start); if (!doc.history.length) throw new HttpError(409, 'this week has not been published yet');
    doc.acks = { ...(doc.acks ?? {}), [personId]: { version: doc.history.length, at: new Date(now).toISOString() } }; this.save(tenant, start, doc); return { version: doc.history.length }; }
  /** Give one place of a published open shift to a person, as a pending change for the planner to publish. Refused when the person is on leave, already works that day, or it would overlap. */
  claimOpen(tenant: string, startIn: unknown, openId: string, personId: string, actor: string) {
    const start = this.start(startIn), doc = this.load(tenant, start), a = doc.assignments.find(x => x.id === openId), p = this.people(tenant).find(x => x.id === personId); if (!p) throw new HttpError(404, 'that person is not on file, or is not linked to time and attendance');
    if (!a || a.personId || a.state === 'cancelled') throw new HttpError(409, 'that open shift has been taken or removed'); const sh = this.tna.shifts(tenant).find(s => s.id === a.shiftId); if (!sh) throw new HttpError(409, 'that shift no longer exists');
    if (doc.assignments.some(x => x.date === a.date && x.personId === personId && x.state !== 'cancelled')) throw new HttpError(409, 'they already have a shift on that date'); if (this.away(tenant)(personId, a.date, sh)?.kind === 'leave') throw new HttpError(409, 'they are on leave on that date');
    const had = a.places ?? 1, i = doc.assignments.indexOf(a), was = a.state === 'draft' ? undefined : a.was ?? { personId: null, shiftId: a.shiftId, places: had, ...(a.note ? { note: a.note } : {}) };
    if (had <= 1) { if (!was) doc.assignments.splice(i, 1); else doc.assignments[i] = { id: a.id, date: a.date, state: 'cancelled', ...was }; } else doc.assignments[i] = { ...a, places: had - 1, state: was ? 'changed' : 'draft', ...(was ? { was } : {}) };
    const mine: Assignment = { id: randomUUID(), date: a.date, state: 'draft', personId, shiftId: a.shiftId, ...(a.note ? { note: a.note } : {}) }; doc.assignments.push(mine); this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.claim', { date: a.date, personId, shift: sh.name }); return mine;
  }
  /** A published shift of a person, or nothing. */
  liveShift(tenant: string, startIn: unknown, id: string) { const start = this.start(startIn), a = this.load(tenant, start).assignments.find(x => x.id === id), l = a && this.live(a); return a && l && a.state === 'published' ? { start, id: a.id, date: l.date, personId: l.personId, shiftId: l.shiftId, shift: this.tna.shifts(tenant).find(s => s.id === l.shiftId)?.name ?? 'Shift' } : undefined; }

  /** For Time Register: the published shifts of each person on each date in a period ("personId|date" to shift ids; more than one is a split shift), and the weeks the roster governs for a person ("personId|monday"). In a governed week, a day with no shift is a day off. */
  liveBetween(tenant: string, from: string, to: string) {
    const shift = new Map<string, string[]>(), governed = new Set<string>();
    for (let wk = weekOf(addDays(from, -1)); wk <= to; wk = addDays(wk, 7)) for (const a of this.load(tenant, wk).assignments) { const l = this.live(a); if (!l || !l.personId) continue; const k = l.personId + '|' + l.date; shift.set(k, [...(shift.get(k) ?? []), l.shiftId]); governed.add(l.personId + '|' + wk); }
    return { shift, governed };
  }
}
