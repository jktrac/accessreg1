// Shift Register: the roster. Who works which shift on which date, drafted by a planner and published by a named manager.
//  - The shifts are the ones Time Register already has (start, end, break, grace); a roster puts them on dates, per person.
//  - A roster is kept per week (Monday to Sunday). Changes are drafts until the week is published; Time Register only ever
//    uses what was last published, so a draft or a pending change never alters anyone's hours.
//  - A published shift is never overwritten: a change or a cancellation is held beside it until the next publication, and
//    every publication is kept as a numbered version with what changed, so the plan people were told can be shown later.
//  - Checks: one person cannot be on two shifts at once (this stops publication); too little rest between shifts and too many
//    hours in the week are warnings with limits the customer sets. The limits are a starting point, not legal advice.
// First stage of the Shift Register specification (ROS-01 to ROS-04, GRID-01, GRID-02 in part): one shift per person per day.
import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { Shift, TnaService } from './tna.ts';

export interface RosterSettings { /** Fewer hours than this between two shifts is flagged. */ minRestHours: number; /** More rostered hours than this in a week is flagged. */ maxWeekHours: number }
export const DEFAULT_ROSTER_SETTINGS: RosterSettings = { minRestHours: 12, maxWeekHours: 45 };
type Slot = { personId: string | null; shiftId: string; places?: number; note?: string };
export interface Assignment extends Slot {
  id: string; date: string;
  /** draft: never published. published: in force. changed: in force as `was`, to become this at the next publication. cancelled: in force until the next publication, then gone. */
  state: 'draft' | 'published' | 'changed' | 'cancelled';
  /** What is in force while a change waits. */ was?: Slot;
}
export interface Publication { version: number; at: string; by: string; changes: { kind: 'added' | 'changed' | 'cancelled'; date: string; person: string; shift: string; before?: string }[] }
interface WeekDoc { assignments: Assignment[]; history: Publication[] }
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
  constructor(svc: AccessService, tna: TnaService) { this.svc = svc; this.tna = tna; }
  private get store() { return this.svc.store; }

  settings(tenant: string): RosterSettings { let s = {}; try { s = JSON.parse(this.store.getSetting(tenant, 'shiftreg.settings') ?? '{}'); } catch { /* defaults */ } return { ...DEFAULT_ROSTER_SETTINGS, ...s }; }
  setSettings(tenant: string, input: any, actor = 'system'): RosterSettings {
    const cur = this.settings(tenant), rest = input?.minRestHours === undefined ? cur.minRestHours : Number(input.minRestHours), week = input?.maxWeekHours === undefined ? cur.maxWeekHours : Number(input.maxWeekHours);
    if (!Number.isFinite(rest) || rest < 0 || rest > 24) throw new HttpError(400, 'rest between shifts: 0 to 24 hours');
    if (!Number.isFinite(week) || week < 1 || week > 112) throw new HttpError(400, 'hours in a week: 1 to 112');
    const s = { minRestHours: Math.round(rest * 2) / 2, maxWeekHours: Math.round(week * 2) / 2 };
    this.store.setSetting(tenant, 'shiftreg.settings', JSON.stringify(s)); this.store.audit(tenant, actor, 'shiftreg.settings', s); return s;
  }

  private start(input: unknown) { const d = String(input ?? ''); if (!DATE.test(d) || Number.isNaN(Date.parse(d))) throw new HttpError(400, 'the week must be a date, YYYY-MM-DD'); return weekOf(d); }
  private load(tenant: string, start: string): WeekDoc { try { const d = JSON.parse(this.store.getSetting(tenant, 'shiftreg.week.' + start) ?? '{}'); return { assignments: d.assignments ?? [], history: d.history ?? [] }; } catch { return { assignments: [], history: [] }; } }
  private save(tenant: string, start: string, doc: WeekDoc) { this.store.setSetting(tenant, 'shiftreg.week.' + start, JSON.stringify(doc)); }
  /** The people a roster is made for: those linked to time and attendance. */
  private people(tenant: string) { return this.store.listPeople(tenant).filter(p => p.tna && p.status !== 'deleted' && p.status !== 'blacklist'); }
  /** What an assignment will be once published (the planner's view), or nothing if it is being cancelled. */
  private planned(a: Assignment): (Slot & { id: string; date: string }) | undefined { return a.state === 'cancelled' ? undefined : a; }
  /** What is in force now (the published view), or nothing if it has never been published. */
  private live(a: Assignment): (Slot & { id: string; date: string }) | undefined { return a.state === 'draft' ? undefined : a.state === 'published' ? a : { id: a.id, date: a.date, ...(a.was ?? a) }; }

  /** Problems in the planned roster of one week, looking one week either side for overnight shifts and rest. */
  private issues(tenant: string, start: string, shifts: Map<string, Shift>, names: Map<string, string>): Issue[] {
    const set = this.settings(tenant), out: Issue[] = [], per = new Map<string, { id: string; date: string; a: number; b: number; s: Shift; here: boolean }[]>();
    for (const [wk, here] of [[addDays(start, -7), false], [start, true], [addDays(start, 7), false]] as const)
      for (const x of this.load(tenant, wk).assignments) { const p = this.planned(x), s = p && shifts.get(p.shiftId); if (!p || !s || !p.personId) continue; const [a, b] = span(start, p.date, s); const l = per.get(p.personId) ?? []; l.push({ id: p.id, date: p.date, a, b, s, here }); per.set(p.personId, l); }
    for (const [pid, list] of per) { list.sort((x, y) => x.a - y.a); const who = names.get(pid) ?? 'Someone';
      if (!names.has(pid)) { for (const x of list.filter(v => v.here)) out.push({ level: 'block', personId: pid, date: x.date, ids: [x.id], text: `${x.date}: this person is no longer on file or no longer linked to time and attendance.` }); continue; }
      for (let i = 1; i < list.length; i++) { const p = list[i - 1], n = list[i]; if (!p.here && !n.here) continue; const gap = n.a - p.b;
        if (gap < 0) out.push({ level: 'block', personId: pid, date: n.date, ids: [p.id, n.id], text: `${who} is on two shifts at once: ${p.s.name} (${p.date}, ${p.s.start} to ${p.s.end}) and ${n.s.name} (${n.date}, ${n.s.start} to ${n.s.end}).` });
        else if (gap < set.minRestHours * 60) out.push({ level: 'warn', personId: pid, date: n.date, ids: [p.id, n.id], text: `${who} has ${Math.round(gap / 6) / 10} hours of rest between ${p.s.name} (${p.date}) and ${n.s.name} (${n.date}); your limit is ${set.minRestHours}.` }); }
      const mine = list.filter(v => v.here), total = mine.reduce((t, v) => t + paidMin(v.s), 0);
      if (total > set.maxWeekHours * 60) out.push({ level: 'warn', personId: pid, date: mine[0].date, ids: mine.map(v => v.id), text: `${who} is rostered for ${Math.round(total / 6) / 10} hours this week; your limit is ${set.maxWeekHours}.` }); }
    return out.sort((x, y) => (x.level === y.level ? 0 : x.level === 'block' ? -1 : 1) || (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  }

  /** One week for the planning screen. `keep` limits it to the people a user may see. */
  week(tenant: string, startIn: unknown, keep?: (personId: string) => boolean) {
    const start = this.start(startIn), doc = this.load(tenant, start), shifts = this.tna.shifts(tenant), byId = new Map(shifts.map(s => [s.id, s]));
    const all = this.people(tenant), names = new Map(all.map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()])), people = all.filter(p => !keep || keep(p.id));
    const seen = new Set(people.map(p => p.id)), mine = (pid: string | null) => pid === null ? !keep : seen.has(pid);
    const assignments = doc.assignments.filter(a => mine(a.personId) || (a.was && mine(a.was.personId)));
    const days = Array.from({ length: 7 }, (_, i) => addDays(start, i)), plan = assignments.map(a => this.planned(a)).filter(Boolean) as (Slot & { date: string })[];
    const totals = days.map(d => { const l = plan.filter(p => p.date === d && p.personId); return { date: d, people: l.length, hours: Math.round(l.reduce((t, p) => t + (byId.get(p.shiftId) ? paidMin(byId.get(p.shiftId)!) : 0), 0) / 6) / 10, open: plan.filter(p => p.date === d && !p.personId).reduce((t, p) => t + (p.places ?? 1), 0) }; });
    const issues = this.issues(tenant, start, byId, names).filter(i => mine(i.personId));
    return { start, days, holidays: days.filter(d => this.svc.holidays.is(tenant, d, 'tna')), shifts: shifts.map(s => ({ id: s.id, name: s.name, start: s.start, end: s.end, breakMinutes: s.breakMinutes, hours: Math.round(paidMin(s) / 6) / 10 })),
      people: people.map(p => ({ id: p.id, name: names.get(p.id)!, employeeNo: p.employeeNo ?? '', department: p.department ?? '', shiftId: p.shiftId ?? null })).sort((a, b) => a.name.localeCompare(b.name)),
      assignments, issues, totals, pending: assignments.filter(a => a.state !== 'published').length, version: doc.history.length, published: doc.history.length ? doc.history[doc.history.length - 1] : null, settings: this.settings(tenant) };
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
    const cur = input?.id ? doc.assignments.find(a => a.id === String(input.id)) : personId ? doc.assignments.find(a => a.date === date && a.personId === personId && a.state !== 'cancelled') : undefined;
    if (input?.id && !cur) throw new HttpError(404, 'that shift is no longer on the roster');
    if (personId && doc.assignments.some(a => a !== cur && a.date === date && a.personId === personId && a.state !== 'cancelled')) throw new HttpError(409, 'this person already has a shift on that date: one shift per person per day for now');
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
      if (p.personId ? doc.assignments.some(a => a.date === date && a.personId === p.personId) : doc.assignments.some(a => a.date === date && !a.personId && a.shiftId === p.shiftId)) { skipped.push({ date, reason: 'already on this week' }); continue; }
      doc.assignments.push({ id: randomUUID(), date, state: 'draft', personId: p.personId, shiftId: p.shiftId, ...(p.places ? { places: p.places } : {}), ...(p.note ? { note: p.note } : {}) }); copied++; }
    if (copied) this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.copy', { start, copied, skipped: skipped.length }); return { copied, skipped };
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
    this.save(tenant, start, doc); this.store.audit(tenant, actor, 'shiftreg.publish', { start, version: pub.version, changes: changes.length }); return pub;
  }

  /** For Time Register: the published shift of each person on each date in a period ("personId|date" to shift id), and the weeks the roster governs for a person ("personId|monday"). In a governed week, a day with no shift is a day off. */
  liveBetween(tenant: string, from: string, to: string) {
    const shift = new Map<string, string>(), governed = new Set<string>();
    for (let wk = weekOf(addDays(from, -1)); wk <= to; wk = addDays(wk, 7)) for (const a of this.load(tenant, wk).assignments) { const l = this.live(a); if (!l || !l.personId) continue; shift.set(l.personId + '|' + l.date, l.shiftId); governed.add(l.personId + '|' + wk); }
    return { shift, governed };
  }
}
