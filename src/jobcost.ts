import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { TnaService } from './tna.ts';
import type { PayPeriodService, PayGroup } from './payperiods.ts';
import type { HourCategoryService } from './hourcats.ts';

/**
 * Job costing, from the legacy Time Register's "activity mode".
 *
 * An activity is a kind of work that hours are costed to (Cleaner, Driver, Packer), with the job reference the payroll or
 * costing system knows it by. A terminal can carry a project code (the site or contract it stands at) and can stand for an
 * activity. Each day a person worked is costed to one activity and one project, found in this order:
 *
 *   1. what was set by hand for that person and day (which may share the day between more than one activity);
 *   2. the terminal of the day's first clocking: its activity and its project;
 *   3. the person's usual activity.
 *
 * Nothing here changes a person's hours: it only says what the hours were for. It is off until switched on.
 */
export interface Activity { id: string; /** The number or short code the legacy system and the payroll files know it by. */ code: string; name: string; /** Job, contract or cost code in the payroll or costing system. */ jobReference?: string; retired?: boolean }
export interface JobCostSettings {
  enabled: boolean; activities: Activity[];
  /** Per terminal: the project code of the place it stands at, and the activity it stands for. */
  terminals: Record<string, { project?: string; activityId?: string }>;
  /** VIP job costing: one transaction code for each of Normal, OT1, OT2, OT3 and Other. A column with no code is left out. */
  vipCodes: string[];
  /** Buildsmart: the payroll (PRL) and the activity written on every line. */
  buildsmart: { prl: string; activity: string };
}
/** One share of a day. A part with no minutes takes whatever the other parts leave. */
export interface DayPart { activityId: string; project?: string; minutes?: number }
export interface DayCosting { personId: string; date: string; parts: DayPart[]; note?: string; by: string; at: string }
export const COST_COLUMNS = ['normal', 'ot1', 'ot2', 'ot3', 'other', 'a', 'b', 'c', 'd', 'e'] as const;
export type CostColumn = typeof COST_COLUMNS[number];
export interface CostRow { personId: string; employeeNo: string; name: string; activityId: string; activityCode: string; activity: string; jobReference: string; project: string; col: Record<CostColumn, number>; leftMin: number; totalMin: number; days: number }

const DATE = /^\d{4}-\d{2}-\d{2}$/, CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$/, REF = /^[A-Za-z0-9 ._\/-]{0,30}$/;
const zero = () => Object.fromEntries(COST_COLUMNS.map(c => [c, 0])) as Record<CostColumn, number>;

export class JobCostService {
  private svc: AccessService; private tna: TnaService; private hours: HourCategoryService; private pay?: PayPeriodService;
  /** Which of the ten payroll columns a category (by id, or built-in code such as NORMAL) is written in. Set by the payroll formats. */
  columns: (tenant: string) => Record<string, string> = () => ({ NORMAL: 'normal', OVERTIME: 'ot1', SUNDAY: 'ot2', HOLIDAY: 'ot2', NIGHT: 'other' });
  constructor(svc: AccessService, tna: TnaService, hours: HourCategoryService, pay?: PayPeriodService) { this.svc = svc; this.tna = tna; this.hours = hours; this.pay = pay; }
  private get store() { return this.svc.store; }
  private json<T>(tenant: string, key: string, dflt: T): T { try { return JSON.parse(this.store.getSetting(tenant, key) ?? 'null') ?? dflt; } catch { return dflt; } }

  settings(tenant: string): JobCostSettings {
    const v: any = this.json(tenant, 'tna.jobcost', {});
    return { enabled: !!v.enabled, activities: Array.isArray(v.activities) ? v.activities : [], terminals: v.terminals ?? {}, vipCodes: [0, 1, 2, 3, 4].map(i => v.vipCodes?.[i] ?? ''), buildsmart: { prl: v.buildsmart?.prl ?? '', activity: v.buildsmart?.activity ?? '' } };
  }
  set(tenant: string, input: any, actor: string): JobCostSettings {
    const old = this.settings(tenant), seen = new Set<string>(), activities: Activity[] = [];
    if (input?.activities !== undefined && !Array.isArray(input.activities)) throw new HttpError(400, 'activities must be a list');
    for (const a of (input?.activities ?? old.activities) as any[]) {
      const code = String(a?.code ?? '').trim(), name = String(a?.name ?? '').trim(), jobReference = String(a?.jobReference ?? '').trim();
      if (!CODE.test(code)) throw new HttpError(400, `"${code || '(blank)'}" is not a usable activity code: up to 12 letters, digits, dots, dashes or underscores`);
      if (!name || name.length > 60) throw new HttpError(400, `activity ${code} needs a name of up to 60 characters`);
      if (!REF.test(jobReference)) throw new HttpError(400, `the job reference of ${code} is up to 30 letters, digits, spaces, dots, dashes or slashes`);
      if (seen.has(code.toUpperCase())) throw new HttpError(400, `activity code ${code} is there twice`); seen.add(code.toUpperCase());
      const id = old.activities.find(x => x.id === a?.id)?.id ?? randomUUID();
      activities.push({ id, code, name, ...(jobReference ? { jobReference } : {}), ...(a?.retired ? { retired: true } : {}) });
    }
    const gone = old.activities.filter(x => !activities.some(a => a.id === x.id));
    if (gone.length) { const used = this.usedActivities(tenant), stuck = gone.filter(x => used.has(x.id)); if (stuck.length) throw new HttpError(409, `${stuck.map(x => x.code).join(', ')} ${stuck.length === 1 ? 'has' : 'have'} days costed to ${stuck.length === 1 ? 'it' : 'them'}: mark ${stuck.length === 1 ? 'it' : 'them'} retired instead of removing ${stuck.length === 1 ? 'it' : 'them'}`); }
    const ids = new Set(activities.map(a => a.id)), devices = new Set(this.store.listDevices(tenant).map(d => d.id)), terminals: JobCostSettings['terminals'] = {};
    for (const [id, t] of Object.entries<any>(input?.terminals ?? old.terminals)) { if (!devices.has(id)) continue; const project = String(t?.project ?? '').trim(), activityId = String(t?.activityId ?? '');
      if (!/^[A-Za-z0-9 ._\/-]{0,12}$/.test(project)) throw new HttpError(400, 'a project code is up to 12 letters, digits, spaces, dots, dashes or slashes');
      if (activityId && !ids.has(activityId)) throw new HttpError(400, 'a terminal points at an activity that is not in the list');
      if (project || activityId) terminals[id] = { ...(project ? { project } : {}), ...(activityId ? { activityId } : {}) }; }
    const vipCodes = [0, 1, 2, 3, 4].map(i => { const c = String((input?.vipCodes ?? old.vipCodes)?.[i] ?? '').trim(); if (!/^[A-Za-z0-9]{0,6}$/.test(c)) throw new HttpError(400, 'a VIP transaction code is up to 6 letters or digits'); return c; });
    const prl = String(input?.buildsmart?.prl ?? old.buildsmart.prl).trim(), activity = String(input?.buildsmart?.activity ?? old.buildsmart.activity).trim();
    if (!/^[A-Za-z0-9 ._-]{0,12}$/.test(prl) || !/^[A-Za-z0-9 ._-]{0,12}$/.test(activity)) throw new HttpError(400, 'the Buildsmart payroll and activity are up to 12 letters or digits each');
    const s: JobCostSettings = { enabled: input?.enabled === undefined ? old.enabled : !!input.enabled, activities, terminals, vipCodes, buildsmart: { prl, activity } };
    for (const [pid, aid] of Object.entries(this.usual(tenant))) if (!ids.has(aid)) this.setUsual(tenant, pid, '', actor);     // cannot happen for an activity in use, kept for safety
    this.store.setSetting(tenant, 'tna.jobcost', JSON.stringify(s));
    this.store.audit(tenant, actor, 'tna.jobcost', { enabled: s.enabled, activities: activities.length, terminals: Object.keys(terminals).length });
    return this.settings(tenant);
  }

  // ---- a person's usual activity
  usual(tenant: string): Record<string, string> { return this.json(tenant, 'tna.jobcost.usual', {} as Record<string, string>); }
  setUsual(tenant: string, personId: string, activityId: string, actor: string) {
    if (!this.store.getPerson(tenant, personId)) throw new HttpError(404, 'no such person');
    if (activityId && !this.settings(tenant).activities.some(a => a.id === activityId)) throw new HttpError(400, 'no such activity');
    const u = this.usual(tenant); if (activityId) u[personId] = activityId; else delete u[personId];
    this.store.setSetting(tenant, 'tna.jobcost.usual', JSON.stringify(u)); this.store.audit(tenant, actor, 'tna.jobcost.usual', { personId, activityId: activityId || null });
  }

  // ---- days costed by hand
  private months(tenant: string): string[] { return this.json(tenant, 'tna.jobcost.index', [] as string[]); }
  private month(tenant: string, m: string): DayCosting[] { return this.json(tenant, 'tna.jobcost.' + m, [] as DayCosting[]); }
  private putMonth(tenant: string, m: string, list: DayCosting[]) { this.store.setSetting(tenant, 'tna.jobcost.' + m, JSON.stringify(list)); const idx = this.months(tenant); if (!idx.includes(m)) { idx.push(m); idx.sort(); this.store.setSetting(tenant, 'tna.jobcost.index', JSON.stringify(idx)); } }
  private usedActivities(tenant: string) { const used = new Set<string>(Object.values(this.usual(tenant))); for (const m of this.months(tenant)) for (const d of this.month(tenant, m)) for (const p of d.parts) used.add(p.activityId); return used; }
  byHand(tenant: string, from: string, to: string, personId?: string): DayCosting[] {
    return this.months(tenant).filter(m => m >= from.slice(0, 7) && m <= to.slice(0, 7)).flatMap(m => this.month(tenant, m)).filter(d => d.date >= from && d.date <= to && (!personId || d.personId === personId));
  }
  /** Costs each day from `from` to `to` for a person to the parts given; no parts takes the hand costing off again. Refused on a sealed day, whose hours have gone to payroll. */
  setDays(tenant: string, input: any, actor: string, now = Date.now()) {
    const personId = String(input?.personId ?? ''), from = String(input?.from ?? input?.date ?? ''), to = String(input?.to ?? from), p = this.store.getPerson(tenant, personId);
    if (!p) throw new HttpError(404, 'no such person'); if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be dates, YYYY-MM-DD, in order');
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 61) throw new HttpError(400, 'at most 62 days at a time');
    const acts = new Map(this.settings(tenant).activities.map(a => [a.id, a])), parts: DayPart[] = [];
    if (!Array.isArray(input?.parts)) throw new HttpError(400, 'parts must be a list');
    for (const x of input.parts as any[]) { const a = acts.get(String(x?.activityId ?? '')); if (!a) throw new HttpError(400, 'choose an activity from the list'); if (a.retired) throw new HttpError(400, `${a.code} ${a.name} is retired`);
      const project = String(x?.project ?? '').trim(); if (!/^[A-Za-z0-9 ._\/-]{0,12}$/.test(project)) throw new HttpError(400, 'a project code is up to 12 letters, digits, spaces, dots, dashes or slashes');
      const minutes = x?.minutes === undefined || x?.minutes === null || x?.minutes === '' ? undefined : Number(x.minutes); if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)) throw new HttpError(400, 'the minutes of a part are a whole number from 1 to 1440');
      parts.push({ activityId: a.id, ...(project ? { project } : {}), ...(minutes !== undefined ? { minutes } : {}) }); }
    if (parts.length > 10) throw new HttpError(400, 'at most 10 activities in a day');
    if (parts.length && parts.filter(x => x.minutes === undefined).length !== 1) throw new HttpError(400, 'give minutes for every activity but one: the one without minutes takes the rest of the day');
    const note = String(input?.note ?? '').trim().slice(0, 200), sealed = new Set(this.tna.timesheet(tenant, from, to, personId, now).filter(r => r.sealedAt).map(r => r.date)), done: string[] = [], skipped: string[] = [];
    const per = new Map<string, string[]>(); for (let t = Date.parse(from); t <= Date.parse(to); t += 86_400_000) { const d = new Date(t).toISOString().slice(0, 10); if (sealed.has(d)) { skipped.push(d); continue; } const m = d.slice(0, 7); per.set(m, [...(per.get(m) ?? []), d]); done.push(d); }
    if (!done.length) throw new HttpError(409, from === to ? `${from} is sealed for this person: its hours have gone to payroll and its costing can no longer change` : 'every one of those days is sealed for this person');
    for (const [m, days] of per) { const keep = this.month(tenant, m).filter(d => !(d.personId === personId && days.includes(d.date))); if (parts.length) for (const d of days) keep.push({ personId, date: d, parts, ...(note ? { note } : {}), by: actor, at: new Date(now).toISOString() }); this.putMonth(tenant, m, keep); }
    this.store.audit(tenant, actor, parts.length ? 'tna.jobcost.day' : 'tna.jobcost.day.clear', { personId, from, to, days: done.length, activities: parts.map(x => acts.get(x.activityId)!.code) });
    return { days: done.length, skipped };
  }

  /**
   * What one person's days are costed to: the parts, where they came from, and the minutes. With `from` equal to `to` this is
   * the view of a single day.
   */
  days(tenant: string, from: string, to: string, opts: { group?: PayGroup; groups?: PayGroup[]; only?: Set<string>; now?: number } = {}) {
    if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be dates, YYYY-MM-DD, in order');
    const s = this.settings(tenant), acts = new Map(s.activities.map(a => [a.id, a])), usual = this.usual(tenant), hand = new Map(this.byHand(tenant, from, to).map(d => [d.personId + '|' + d.date, d]));
    const first = new Map<string, string>();                                   // the terminal of the day's first clocking
    const daily = this.hours.daily(tenant, from, to, { ...opts, trace: (pid, date, evs) => { const e = evs.find(x => x.type === 'access_granted'); if (e) first.set(pid + '|' + date, e.deviceId); } });
    const cols = this.columns(tenant), cats = new Map(this.hours.settings(tenant).categories.map(c => [c.id, c.code]));
    return daily.map(d => {
      const col = zero(); let left = 0;
      for (const [k, n] of Object.entries(d.mins)) { const c = cols[k.startsWith('=') ? k.slice(1).toUpperCase() : k]; if (c && (COST_COLUMNS as readonly string[]).includes(c)) col[c as CostColumn] += n; else left += n; }
      const total = COST_COLUMNS.reduce((t, c) => t + col[c], 0), key = d.personId + '|' + d.date, h = hand.get(key), t = s.terminals[first.get(key) ?? ''];
      const source: 'hand' | 'terminal' | 'usual' | 'none' = h ? 'hand' : t?.activityId ? 'terminal' : usual[d.personId] ? 'usual' : 'none';
      const want: DayPart[] = h ? h.parts : [{ activityId: t?.activityId ?? usual[d.personId] ?? '' }];
      // share the day: a part with minutes takes that much of every column in proportion, the part without takes what is left
      const fixed = want.filter(x => x.minutes !== undefined), fixedSum = Math.min(total, fixed.reduce((n, x) => n + x.minutes!, 0)), rest = { ...col }, parts: { activityId: string; project: string; col: Record<CostColumn, number>; totalMin: number }[] = [];
      let budget = fixedSum;
      for (const x of want) { const mine = zero(); let tot = 0;
        if (x.minutes !== undefined) { const take = Math.min(x.minutes, budget); budget -= take; let got = 0;
          if (total > 0 && take > 0) { for (const c of COST_COLUMNS) { const n = Math.min(rest[c], Math.round(col[c] * take / total)); mine[c] = n; got += n; }
            for (const c of COST_COLUMNS) { if (got === take) break; const n = Math.max(-mine[c], Math.min(rest[c] - mine[c], take - got)); mine[c] += n; got += n; } }
          for (const c of COST_COLUMNS) { rest[c] -= mine[c]; tot += mine[c]; } }
        parts.push({ activityId: acts.has(x.activityId) ? x.activityId : '', project: x.project ?? t?.project ?? '', col: mine, totalMin: tot }); }
      const open = parts[want.findIndex(x => x.minutes === undefined)]; if (open) { for (const c of COST_COLUMNS) open.col[c] = rest[c]; open.totalMin = COST_COLUMNS.reduce((n, c) => n + rest[c], 0); }
      return { personId: d.personId, name: d.name, employeeNo: d.employeeNo, date: d.date, source, note: h?.note ?? '', by: h?.by ?? '', totalMin: total, leftMin: left, parts };
    });
  }

  /** Hours per person, activity and project from `from` to `to`, in the ten payroll columns. */
  cost(tenant: string, from: string, to: string, opts: { group?: PayGroup; groups?: PayGroup[]; only?: Set<string>; now?: number } = {}): CostRow[] {
    const acts = new Map(this.settings(tenant).activities.map(a => [a.id, a])), by = new Map<string, CostRow>();
    for (const d of this.days(tenant, from, to, opts)) { if (!d.totalMin && !d.leftMin) continue;
      d.parts.forEach((x, i) => { if (!x.totalMin && !(i === 0 && d.leftMin)) return; const k = d.personId + '|' + x.activityId + '|' + x.project, a = acts.get(x.activityId); let r = by.get(k);
        if (!r) { r = { personId: d.personId, employeeNo: d.employeeNo, name: d.name, activityId: x.activityId, activityCode: a?.code ?? '', activity: a?.name ?? '', jobReference: a?.jobReference ?? '', project: x.project, col: zero(), leftMin: 0, totalMin: 0, days: 0 }; by.set(k, r); }
        for (const c of COST_COLUMNS) r.col[c] += x.col[c]; r.totalMin += x.totalMin; r.days++; if (i === 0) r.leftMin += d.leftMin; }); }
    return [...by.values()].sort((a, b) => a.employeeNo.localeCompare(b.employeeNo, undefined, { numeric: true }) || a.name.localeCompare(b.name) || a.activityCode.localeCompare(b.activityCode, undefined, { numeric: true }) || a.project.localeCompare(b.project));
  }
  /** The costing of a pay period, for the people of its pay group. */
  periodCost(tenant: string, periodId: string, now = Date.now(), only?: Set<string>) {
    if (!this.pay) throw new HttpError(404, 'pay periods are not available');
    const ps = this.pay.settings(tenant), period = ps.periods.find(p => p.id === periodId), group = period && ps.groups.find(g => g.id === period.groupId); if (!period || !group) throw new HttpError(404, 'no such pay period');
    return { period, group, rows: this.cost(tenant, period.from, period.to, { group, groups: ps.groups, only, now }) };
  }

  // ---- privacy: a copy of, and the erasure of, what is held about one person
  copyOf(tenant: string, personId: string) { const acts = new Map(this.settings(tenant).activities.map(a => [a.id, a])), name = (id: string) => { const a = acts.get(id); return a ? `${a.code} ${a.name}` : ''; }, u = this.usual(tenant)[personId];
    return { usualActivity: u ? name(u) : '', days: this.months(tenant).flatMap(m => this.month(tenant, m)).filter(d => d.personId === personId).map(d => ({ date: d.date, parts: d.parts.map(x => ({ activity: name(x.activityId), project: x.project ?? '', minutes: x.minutes ?? null })), note: d.note ?? '', by: d.by, at: d.at })) }; }
  eraseOf(tenant: string, personId: string) { let n = 0; for (const m of this.months(tenant)) { const list = this.month(tenant, m), keep = list.filter(d => d.personId !== personId); if (keep.length !== list.length) { n += list.length - keep.length; this.putMonth(tenant, m, keep); } }
    const u = this.usual(tenant); if (u[personId]) { delete u[personId]; this.store.setSetting(tenant, 'tna.jobcost.usual', JSON.stringify(u)); n++; } return n; }
}
