import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { TnaService } from './tna.ts';
import { showTime } from './tna.ts';

/**
 * Pay groups and pay periods (Time Register).
 *
 * A pay group is the people paid on the same cycle (weekly, fortnightly, monthly). Its pay periods are the dated runs that
 * payroll is exported for. A group may also carry the legacy "period overtime" rule: normal time above a limit for the
 * period is paid as overtime, and, optionally, overtime is used to fill normal time that is short of the limit.
 */
export type PayCycle = 'week' | 'fortnight' | 'month';
export const PAY_CYCLES: Record<PayCycle, string> = { week: 'Weekly', fortnight: 'Fortnightly', month: 'Monthly' };
export interface PayGroup {
  id: string; name: string; cycle: PayCycle;
  /** Normal time allowed in one pay period, in minutes (2700 = 45 hours). Normal time above it becomes overtime. Unset: no period overtime. */
  normalLimitMin?: number;
  /** Normal time up to this many minutes over the limit stays normal time. Past it, everything above the limit becomes overtime. */
  graceMin: number;
  /** When normal time is short of the limit, overtime worked in the period is moved into normal time to make it up. */
  backfill: boolean;
  /** Who is in the group: these departments, these branches, and these people by id. A person belongs to the first group that names them. */
  departments: string[]; branches: string[]; people: string[];
  /** Everyone not named by any group belongs to this one. At most one group can say so. */
  everyoneElse?: boolean;
}
export interface PayPeriod { id: string; groupId: string; name: string; from: string; to: string }
export interface PaySettings { groups: PayGroup[]; periods: PayPeriod[] }

const DATE = /^\d{4}-\d{2}-\d{2}$/, DAY = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const strings = (v: unknown, what: string) => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > 500 || !v.every(x => typeof x === 'string' && x.length <= 200)) throw new HttpError(400, `${what} must be a list of names`); return [...new Set(v.map(x => x.trim()).filter(Boolean))]; };

/** What the period rule does to one person's totals. Pure, so it can be checked by itself. */
export function periodOvertime(normalMin: number, overtimeMin: number, g: Pick<PayGroup, 'normalLimitMin' | 'graceMin' | 'backfill'>) {
  const limit = g.normalLimitMin;
  if (limit === undefined) return { normalMin, overtimeMin, movedToOvertimeMin: 0, backfilledMin: 0 };
  if (normalMin > limit + (g.graceMin || 0)) { const moved = normalMin - limit; return { normalMin: limit, overtimeMin: overtimeMin + moved, movedToOvertimeMin: moved, backfilledMin: 0 }; }
  if (g.backfill && normalMin < limit && overtimeMin > 0) { const back = Math.min(overtimeMin, limit - normalMin); return { normalMin: normalMin + back, overtimeMin: overtimeMin - back, movedToOvertimeMin: 0, backfilledMin: back }; }
  return { normalMin, overtimeMin, movedToOvertimeMin: 0, backfilledMin: 0 };
}

export class PayPeriodService {
  private svc: AccessService; private tna: TnaService;
  /** A person's own limit on normal time in a period, where they have one or where leave reduces it. Unset: the pay group's limit. */
  limitFor?: (tenant: string, personId: string, group: Pick<PayGroup, 'normalLimitMin'>, from: string, to: string) => number | undefined;
  constructor(svc: AccessService, tna: TnaService) { this.svc = svc; this.tna = tna; }
  private get store() { return this.svc.store; }

  settings(tenant: string): PaySettings {
    try { const v = JSON.parse(this.store.getSetting(tenant, 'tna.pay') ?? '{}'); return { groups: Array.isArray(v.groups) ? v.groups : [], periods: Array.isArray(v.periods) ? v.periods : [] }; } catch { return { groups: [], periods: [] }; }
  }
  private save(tenant: string, s: PaySettings) { s.periods.sort((a, b) => a.from < b.from ? -1 : a.from > b.from ? 1 : a.name.localeCompare(b.name)); this.store.setSetting(tenant, 'tna.pay', JSON.stringify(s)); }

  /** Replaces the list of pay groups. Periods of a group that is no longer listed go with it. */
  setGroups(tenant: string, input: any, actor: string): PaySettings {
    if (!Array.isArray(input?.groups) || input.groups.length > 50) throw new HttpError(400, 'groups must be a list of at most 50 pay groups');
    const cur = this.settings(tenant), seen = new Set<string>(), names = new Set<string>();
    const groups: PayGroup[] = input.groups.map((g: any) => {
      const name = String(g?.name ?? '').trim().slice(0, 60); if (!name) throw new HttpError(400, 'every pay group needs a name');
      if (names.has(name.toLowerCase())) throw new HttpError(400, `two pay groups are called ${name}`); names.add(name.toLowerCase());
      if (!(g?.cycle in PAY_CYCLES)) throw new HttpError(400, `${name}: paid weekly, fortnightly or monthly`);
      const id = typeof g.id === 'string' && cur.groups.some(x => x.id === g.id) && !seen.has(g.id) ? g.id : randomUUID(); seen.add(id);
      const out: PayGroup = { id, name, cycle: g.cycle, graceMin: 0, backfill: g.backfill === true, departments: strings(g.departments, 'departments'), branches: strings(g.branches, 'branches'), people: strings(g.people, 'people'), ...(g.everyoneElse === true ? { everyoneElse: true } : {}) };
      if (g.normalLimitMin !== undefined && g.normalLimitMin !== null && g.normalLimitMin !== '') { const n = Number(g.normalLimitMin); if (!Number.isInteger(n) || n < 60 || n > 400 * 60) throw new HttpError(400, `${name}: the normal time for a pay period is 1 to 400 hours`); out.normalLimitMin = n; }
      const gr = Number(g.graceMin ?? 0); if (!Number.isInteger(gr) || gr < 0 || gr > 600) throw new HttpError(400, `${name}: the grace is 0 to 600 minutes`); out.graceMin = gr;
      if (out.normalLimitMin === undefined && (out.graceMin || out.backfill)) throw new HttpError(400, `${name}: grace and back-fill need the normal time for a pay period`);
      return out;
    });
    if (groups.filter(g => g.everyoneElse).length > 1) throw new HttpError(400, 'only one pay group can take everyone who is in no other group');
    const s = { groups, periods: cur.periods.filter(p => groups.some(g => g.id === p.groupId)) };
    this.save(tenant, s); this.store.audit(tenant, actor, 'tna.pay.groups', { groups: groups.map(g => ({ id: g.id, name: g.name, cycle: g.cycle, normalLimitMin: g.normalLimitMin, graceMin: g.graceMin, backfill: g.backfill })) });
    return s;
  }

  /** The pay group of a person: the first that names them, their department or their branch; else the group for everyone else. */
  groupOf(p: { id: string; department?: string; branch?: string }, groups: PayGroup[]): PayGroup | undefined {
    return groups.find(g => g.people.includes(p.id) || (!!p.department && g.departments.includes(p.department)) || (!!p.branch && g.branches.includes(p.branch))) ?? groups.find(g => g.everyoneElse);
  }

  /** Adds `count` pay periods to a group, one after the other, starting on `from`. A period that would overlap one the group already has is refused. */
  generate(tenant: string, input: any, actor: string): PaySettings {
    const s = this.settings(tenant), g = s.groups.find(x => x.id === input?.groupId); if (!g) throw new HttpError(404, 'no such pay group');
    const from = String(input?.from ?? ''), count = Number(input?.count); if (!DATE.test(from) || Number.isNaN(Date.parse(from))) throw new HttpError(400, 'the first day must be a date, YYYY-MM-DD');
    if (!Number.isInteger(count) || count < 1 || count > 60) throw new HttpError(400, 'add 1 to 60 pay periods at a time');
    const mine = s.periods.filter(p => p.groupId === g.id), made: PayPeriod[] = []; let start = from;
    for (let i = 0; i < count; i++) {
      let to: string, name: string;
      if (g.cycle === 'month') {                                        // a month from the start day: from the 1st it is the calendar month, from the 26th it runs to the 25th
        const y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7)), d = Number(start.slice(8)); if (d > 28) throw new HttpError(400, 'a monthly pay period starts on the 1st to the 28th of the month');
        const next = new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10); to = addDays(next, -1);
        name = d === 1 ? `${MONTHS[m - 1]} ${y}` : `Month ending ${to}`;
      } else { to = addDays(start, g.cycle === 'week' ? 6 : 13); name = `${g.cycle === 'week' ? 'Week' : 'Fortnight'} ending ${to}`; }
      const clash = [...mine, ...made].find(p => p.from <= to && p.to >= start); if (clash) throw new HttpError(409, `${g.name} already has a pay period over ${start} to ${to}: ${clash.name}`);
      made.push({ id: randomUUID(), groupId: g.id, name, from: start, to }); start = addDays(to, 1);
    }
    s.periods.push(...made); this.save(tenant, s); this.store.audit(tenant, actor, 'tna.pay.periods.add', { group: g.name, from, to: made[made.length - 1].to, count });
    return s;
  }
  removePeriod(tenant: string, id: string, actor: string): PaySettings {
    const s = this.settings(tenant), p = s.periods.find(x => x.id === id); if (!p) throw new HttpError(404, 'no such pay period');
    s.periods = s.periods.filter(x => x.id !== id); this.save(tenant, s); this.store.audit(tenant, actor, 'tna.pay.periods.remove', { name: p.name, from: p.from, to: p.to });
    return s;
  }
  private find(tenant: string, id: string) { const s = this.settings(tenant), period = s.periods.find(x => x.id === id), group = period && s.groups.find(g => g.id === period.groupId); if (!period || !group) throw new HttpError(404, 'no such pay period'); return { s, period, group }; }

  /** One line per person of the period's pay group, with the period overtime rule applied to the totals. */
  summary(tenant: string, periodId: string, now = Date.now(), only?: Set<string>) {
    const { s, period, group } = this.find(tenant, periodId), people = new Map(this.store.listPeople(tenant).map(p => [p.id, p]));
    const rows = this.tna.summary(tenant, period.from, period.to, undefined, now).filter((r: any) => { const p = people.get(r.personId); return !!p && this.groupOf(p, s.groups)?.id === group.id && (!only || only.has(r.personId)); });
    return { period, group, rows: rows.map((r: any) => { const limit = this.limitFor ? this.limitFor(tenant, r.personId, group, period.from, period.to) : group.normalLimitMin, a = periodOvertime(r.normalMin, r.overtimeMin, { ...group, normalLimitMin: limit }); return { ...r, workedNormalMin: r.normalMin, workedOvertimeMin: r.overtimeMin, ...a, ...(limit !== group.normalLimitMin ? { normalLimitMin: limit } : {}) }; }) };
  }

  /** Payroll rows for a pay period, refused on the same grounds as the ordinary payroll export: a missing clocking, or days not approved or sealed where that is required. */
  payroll(tenant: string, periodId: string, now = Date.now()) {
    const { period, group, rows } = this.summary(tenant, periodId, now), r = this.tna.rules(tenant), names = (l: any[]) => `${l.slice(0, 3).map(b => b.name).join(', ')}${l.length > 3 ? ', …' : ''}`;
    const bad = rows.filter(x => x.incompleteDays > 0); if (bad.length) throw new HttpError(409, `${bad.length} person(s) have days with a missing clock-in or clock-out (${names(bad)}). Fix them on the timesheet first.`);
    if (this.tna.authSettings(tenant).enabled) { const open = rows.filter(x => x.toApprove > 0 || x.sealedDays < x.approvedDays); if (open.length) throw new HttpError(409, `${open.length} person(s) have timesheets in this period that are not sealed yet (${names(open)}). Every level must authorise them first.`); }
    else if (r.payrollNeedsApproval) { const open = rows.filter(x => x.toApprove > 0); if (open.length) throw new HttpError(409, `${open.length} person(s) have days in this period that are not approved yet (${names(open)}). Approve the period first.`); }
    const pf = r.payrollTimeFormat ?? 'decimal', hours = (min: number) => showTime(min, pf);
    return rows.map(x => ({ payGroup: group.name, payPeriod: period.name, from: period.from, to: period.to, employeeNo: x.employeeNo, name: x.name, normalHours: hours(x.normalMin), overtimeHours: hours(x.overtimeMin), sundayHours: hours(x.sundayMin), holidayHours: hours(x.holidayMin),
      daysWorked: x.daysWorked, daysAbsent: x.daysAbsent, lateCount: x.lateCount, overtimeRate: r.overtimeRate, sundayRate: r.sundayRate, holidayRate: r.holidayRate, ...(r.nightFrom && r.nightTo ? { nightAllowanceHours: hours(x.nightMin ?? 0), nightAllowanceRate: r.nightRate ?? 0 } : {}) }));
  }

  /** Privacy: an erased person is taken out of the pay groups that name them. */
  forget(tenant: string, personId: string) { const s = this.settings(tenant); let n = 0; for (const g of s.groups) if (g.people.includes(personId)) { g.people = g.people.filter(x => x !== personId); n++; } if (n) this.save(tenant, s); return n; }

  /** Who is in which pay group, for the set-up screen: a count per group, and the people in none. */
  membership(tenant: string) {
    const s = this.settings(tenant), counts: Record<string, number> = {}; let none = 0;
    for (const p of this.store.listPeople(tenant)) { if (!p.tna || p.status === 'deleted' || p.status === 'blacklist') continue; const g = this.groupOf(p, s.groups); if (g) counts[g.id] = (counts[g.id] ?? 0) + 1; else none++; }
    return { counts, none };
  }
}
