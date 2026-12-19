import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import type { AccessEvent } from './types.ts';
import { HttpError } from './service.ts';
import type { TnaService, DayRow } from './tna.ts';
import type { PayPeriodService, PayGroup } from './payperiods.ts';
import { periodOvertime } from './payperiods.ts';

/**
 * Hour categories (Time Register).
 *
 * The client's own list of the kinds of hours it pays or records: Normal, Overtime 1.5, Overtime 2, Night allowance, Sick, Annual
 * leave, Standby, Travel and so on. There is no limit on how many there are. The time each day works out (normal, overtime,
 * Sunday, public holiday, night allowance) is allocated to categories, and hours can be added by hand to any category for a
 * person on a day (leave, bulk hours, allowances). Totals per person and category feed the payroll file.
 *
 * With no categories set up, nothing here changes anything.
 */
export interface HourCategory {
  id: string;
  /** Short code, unique in the account, as it goes to payroll: letters, digits, dot, dash, underscore. */
  code: string; name: string;
  /** Pay rate as a multiple of the hourly rate (1.5 = time and a half). Passed to payroll; nothing here is paid on it. */
  rate: number;
  /** The code or transaction number the payroll package knows this category by. */
  payrollCode?: string;
  /** No longer used for new hours. Kept so that earlier periods still show it. */
  retired?: boolean;
  /** Hours added by hand in this category (leave, say) take that much off the limit on normal time in the pay period. */
  reducesPeriodLimit?: boolean;
}
/** Which category each kind of worked time goes to. Unset: it stays under its built-in name. */
export interface Allocation {
  normal?: string; overtime?: string; sunday?: string; holiday?: string; night?: string;
  /** Overtime by the day of the week it was worked on (0 = Sunday … 6 = Saturday), where that differs from `overtime`. */
  overtimeByDay?: Record<string, string>;
}
export interface HourSettings { categories: HourCategory[]; allocation: Allocation; /** A pay group's own allocation, key by key, over the general one. */ groupAllocation: Record<string, Allocation> }
/** Hours added by hand for one person on one day. */
export interface HourEntry { id: string; personId: string; date: string; categoryId: string; minutes: number; note?: string; by: string; at: string }

const DATE = /^\d{4}-\d{2}-\d{2}$/, DAY = 86_400_000, CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const dow = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay();
const BUCKETS = ['normal', 'overtime', 'sunday', 'holiday', 'night'] as const;
type Bucket = typeof BUCKETS[number];
/** What unallocated time is listed under, so nothing is lost when a kind of time has no category yet. */
const BUILT_IN: Record<Bucket, { code: string; name: string }> = { normal: { code: 'NORMAL', name: 'Normal time' }, overtime: { code: 'OVERTIME', name: 'Overtime' }, sunday: { code: 'SUNDAY', name: 'Sunday time' }, holiday: { code: 'HOLIDAY', name: 'Public holiday time' }, night: { code: 'NIGHT', name: 'Night allowance' } };

export interface CategoryTotal { personId: string; employeeNo: string; name: string; categoryId: string; code: string; category: string; payrollCode: string; rate: number; workedMin: number; addedMin: number; totalMin: number }

export class HourCategoryService {
  private svc: AccessService; private tna: TnaService; private pay?: PayPeriodService;
  /** Rules for one person where they differ: their own categories, what normal time on a day counts as, and their limit on normal time in a pay period. */
  personRules?: { all(tenant: string): Map<string, { allocation?: Allocation; normalByDay?: Record<string, string> }>; limitFor(tenant: string, personId: string, group: Pick<PayGroup, 'normalLimitMin'>, from: string, to: string): number | undefined };
  /** The client's own pay rate rules: formulas that move a day's hours to a category, or add hours on top. */
  scripts?: { applier(tenant: string, from: string, to: string, now: number, rows: DayRow[]): ((r: DayRow, b: Record<Bucket, number>) => Record<string, number>) | undefined };
  constructor(svc: AccessService, tna: TnaService, pay?: PayPeriodService) { this.svc = svc; this.tna = tna; this.pay = pay; }
  private get store() { return this.svc.store; }

  settings(tenant: string): HourSettings {
    try { const v = JSON.parse(this.store.getSetting(tenant, 'tna.hourcats') ?? '{}'); return { categories: Array.isArray(v.categories) ? v.categories : [], allocation: v.allocation ?? {}, groupAllocation: v.groupAllocation ?? {} }; } catch { return { categories: [], allocation: {}, groupAllocation: {} }; }
  }
  private save(tenant: string, s: HourSettings) { this.store.setSetting(tenant, 'tna.hourcats', JSON.stringify(s)); }

  /**
   * Replaces the list of categories. There is no limit on how many. A category that has hours added by hand, or that time is
   * allocated to, cannot be left out: retire it instead.
   */
  setCategories(tenant: string, input: any, actor: string): HourSettings {
    if (!Array.isArray(input?.categories)) throw new HttpError(400, 'categories must be a list');
    const cur = this.settings(tenant), known = new Map(cur.categories.map(c => [c.id, c])), seen = new Set<string>(), codes = new Set<string>();
    const categories: HourCategory[] = input.categories.map((c: any, i: number) => {
      const code = String(c?.code ?? '').trim(), name = String(c?.name ?? '').trim().slice(0, 60), at = `line ${i + 1}${code ? ` (${code})` : ''}`;
      if (!CODE.test(code)) throw new HttpError(400, `${at}: a code is 1 to 20 letters, digits, dots, dashes or underscores`);
      if (codes.has(code.toLowerCase())) throw new HttpError(400, `${at}: the code ${code} is used twice`); codes.add(code.toLowerCase());
      if (!name) throw new HttpError(400, `${at}: a name is needed`);
      const rate = c?.rate === undefined || c?.rate === null || c?.rate === '' ? 1 : Number(c.rate); if (!Number.isFinite(rate) || rate < 0 || rate > 10) throw new HttpError(400, `${at}: the rate is 0 to 10 (1.5 is time and a half)`);
      const id = typeof c.id === 'string' && known.has(c.id) && !seen.has(c.id) ? c.id : randomUUID(); seen.add(id);
      const payrollCode = String(c?.payrollCode ?? '').trim().slice(0, 40);
      return { id, code, name, rate, ...(payrollCode ? { payrollCode } : {}), ...(c?.retired === true ? { retired: true } : {}), ...(c?.reducesPeriodLimit === true ? { reducesPeriodLimit: true } : {}) };
    });
    const gone = cur.categories.filter(c => !seen.has(c.id));
    if (gone.length) {
      const used = new Set<string>(); for (const a of [cur.allocation, ...Object.values(cur.groupAllocation)]) { for (const b of BUCKETS) if (a[b]) used.add(a[b]!); for (const v of Object.values(a.overtimeByDay ?? {})) used.add(v); }
      const alloc = gone.find(c => used.has(c.id)); if (alloc) throw new HttpError(409, `${alloc.code} has time allocated to it: change the allocation first, or retire the category`);
      const withHours = new Set(this.allEntries(tenant).map(e => e.categoryId)), hrs = gone.find(c => withHours.has(c.id)); if (hrs) throw new HttpError(409, `${hrs.code} has hours added by hand: retire the category instead of removing it`);
    }
    const s = { ...cur, categories }; this.save(tenant, s); this.store.audit(tenant, actor, 'tna.hours.categories', { count: categories.length, removed: gone.map(c => c.code) });
    return s;
  }

  private cleanAllocation(a: any, ids: Set<string>, what: string): Allocation {
    const out: Allocation = {}, pick = (v: any, k: string) => { if (v === undefined || v === null || v === '') return undefined; if (typeof v !== 'string' || !ids.has(v)) throw new HttpError(400, `${what}: ${k} names a category that is not in the list`); return v; };
    for (const b of BUCKETS) { const v = pick(a?.[b], b); if (v) out[b] = v; }
    const by: Record<string, string> = {}; for (const [d, v] of Object.entries(a?.overtimeByDay ?? {})) { if (!/^[0-6]$/.test(d)) throw new HttpError(400, `${what}: overtime by day is keyed 0 (Sunday) to 6 (Saturday)`); const id = pick(v, `overtime on day ${d}`); if (id) by[d] = id; }
    if (Object.keys(by).length) out.overtimeByDay = by;
    return out;
  }
  setAllocation(tenant: string, input: any, actor: string): HourSettings {
    const cur = this.settings(tenant), ids = new Set(cur.categories.map(c => c.id)), groups = new Set((this.pay?.settings(tenant).groups ?? []).map(g => g.id));
    const allocation = this.cleanAllocation(input?.allocation ?? {}, ids, 'the general allocation'), groupAllocation: Record<string, Allocation> = {};
    for (const [g, a] of Object.entries(input?.groupAllocation ?? {})) { if (!groups.has(g)) continue; const c = this.cleanAllocation(a, ids, 'a pay group'); if (Object.keys(c).length) groupAllocation[g] = c; }
    const s = { ...cur, allocation, groupAllocation }; this.save(tenant, s); this.store.audit(tenant, actor, 'tna.hours.allocation', { allocation, groups: Object.keys(groupAllocation).length });
    return s;
  }

  // ---- hours added by hand, kept by month
  private months(tenant: string): string[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.hours.index') ?? '[]'); } catch { return []; } }
  private month(tenant: string, m: string): HourEntry[] { try { return JSON.parse(this.store.getSetting(tenant, 'tna.hours.' + m) ?? '[]'); } catch { return []; } }
  private putMonth(tenant: string, m: string, list: HourEntry[]) { this.store.setSetting(tenant, 'tna.hours.' + m, JSON.stringify(list)); const idx = this.months(tenant); if (!idx.includes(m)) { idx.push(m); idx.sort(); this.store.setSetting(tenant, 'tna.hours.index', JSON.stringify(idx)); } }
  private allEntries(tenant: string): HourEntry[] { return this.months(tenant).flatMap(m => this.month(tenant, m)); }
  entries(tenant: string, from: string, to: string, personId?: string, only?: Set<string>): HourEntry[] {
    if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be dates, YYYY-MM-DD, in order');
    return this.months(tenant).filter(m => m >= from.slice(0, 7) && m <= to.slice(0, 7)).flatMap(m => this.month(tenant, m)).filter(e => e.date >= from && e.date <= to && (!personId || e.personId === personId) && (!only || only.has(e.personId))).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.at < b.at ? -1 : 1);
  }

  /**
   * Adds hours in one category for each person on each chosen day from `from` to `to`: leave, bulk hours, an allowance.
   * `days` are the days of the week to fill (0 = Sunday); left out, Monday to Friday. A day that is sealed or approved is left out and counted.
   */
  addEntries(tenant: string, input: any, actor: string, now = Date.now(), only?: Set<string>) {
    const s = this.settings(tenant), cat = s.categories.find(c => c.id === input?.categoryId); if (!cat) throw new HttpError(400, 'choose a category'); if (cat.retired) throw new HttpError(400, `${cat.code} is retired: choose another category`);
    const from = String(input?.from ?? ''), to = String(input?.to ?? from); if (!DATE.test(from) || !DATE.test(to) || to < from) throw new HttpError(400, 'from and to must be dates, YYYY-MM-DD, in order'); if ((Date.parse(to) - Date.parse(from)) / DAY > 62) throw new HttpError(400, 'add hours for at most 63 days at a time');
    const minutes = Number(input?.minutes); if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new HttpError(400, 'hours for a day are more than 0 and at most 24');
    const days: number[] = input?.days === undefined ? [1, 2, 3, 4, 5] : input.days; if (!Array.isArray(days) || !days.length || !days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) throw new HttpError(400, 'days are 0 (Sunday) to 6 (Saturday)');
    const ids: string[] = Array.isArray(input?.personIds) ? [...new Set<string>(input.personIds.map(String))] : []; if (!ids.length) throw new HttpError(400, 'choose at least one person');
    const people = new Map(this.store.listPeople(tenant).map(p => [p.id, p])); for (const id of ids) { if (!people.has(id) || (only && !only.has(id))) throw new HttpError(404, 'no such person'); }
    const note = String(input?.note ?? '').trim().slice(0, 200), at = new Date(now).toISOString(), made: HourEntry[] = []; let locked = 0;
    const kept = new Set(this.tna.timesheet(tenant, from, to, ids.length === 1 ? ids[0] : undefined, now).filter(r => r.approvedAt || r.sealedAt || (r.signs && r.signs.length)).map(r => r.personId + '|' + r.date));
    for (const pid of ids) for (let d = from; d <= to; d = addDays(d, 1)) { if (!days.includes(dow(d))) continue; if (kept.has(pid + '|' + d)) { locked++; continue; } made.push({ id: randomUUID(), personId: pid, date: d, categoryId: cat.id, minutes, ...(note ? { note } : {}), by: actor, at }); }
    const byMonth = new Map<string, HourEntry[]>(); for (const e of made) { const m = e.date.slice(0, 7); byMonth.set(m, [...(byMonth.get(m) ?? []), e]); }
    for (const [m, list] of byMonth) this.putMonth(tenant, m, [...this.month(tenant, m), ...list]);
    if (made.length) this.store.audit(tenant, actor, 'tna.hours.add', { category: cat.code, people: ids.length, from, to, minutes, entries: made.length, note });
    return { added: made.length, locked };
  }
  removeEntries(tenant: string, input: any, actor: string, only?: Set<string>) {
    const want = new Set<string>(Array.isArray(input?.ids) ? input.ids.map(String) : []); if (!want.size) throw new HttpError(400, 'choose the hours to remove'); let removed = 0;
    for (const m of this.months(tenant)) { const list = this.month(tenant, m), keep = list.filter(e => !(want.has(e.id) && (!only || only.has(e.personId)))); if (keep.length !== list.length) { removed += list.length - keep.length; this.putMonth(tenant, m, keep); } }
    if (removed) this.store.audit(tenant, actor, 'tna.hours.remove', { entries: removed });
    return { removed };
  }

  // ---- privacy: what is held about a person, and its removal
  copyOf(tenant: string, personId: string) { const cats = new Map(this.settings(tenant).categories.map(c => [c.id, c])); return this.allEntries(tenant).filter(e => e.personId === personId).map(e => ({ date: e.date, category: cats.get(e.categoryId)?.name ?? '', minutes: e.minutes, note: e.note, by: e.by, at: e.at })); }
  eraseOf(tenant: string, personId: string) { let n = 0; for (const m of this.months(tenant)) { const list = this.month(tenant, m), keep = list.filter(e => e.personId !== personId); if (keep.length !== list.length) { n += list.length - keep.length; this.putMonth(tenant, m, keep); } } return n; }

  /** The allocation in force for a pay group: its own choices over the general ones. */
  allocationFor(s: HourSettings, groupId?: string): Allocation { const g = groupId ? s.groupAllocation[groupId] : undefined; return g ? { ...s.allocation, ...g, overtimeByDay: { ...(s.allocation.overtimeByDay ?? {}), ...(g.overtimeByDay ?? {}) } } : s.allocation; }

  /**
   * Hours per person and category from `from` to `to`: the time worked, allocated as the settings say, plus the hours added by hand.
   * With a pay group, that group's own allocation and its period overtime rule (limit, grace, back-fill) are applied.
   */
  totals(tenant: string, from: string, to: string, opts: { group?: PayGroup; groups?: PayGroup[]; only?: Set<string>; now?: number } = {}): CategoryTotal[] {
    const s = this.settings(tenant), rules = this.tna.rules(tenant), cats = new Map(s.categories.map(c => [c.id, c])), a0 = this.allocationFor(s, opts.group?.id), own = this.personRules?.all(tenant), live = (id?: string) => id && cats.has(id) ? id : undefined;
    const aOf = (pid: string): Allocation => { const o = own?.get(pid)?.allocation; return o ? { ...a0, ...o, overtimeByDay: { ...(a0.overtimeByDay ?? {}), ...(o.overtimeByDay ?? {}) } } : a0; };
    const people = new Map(this.store.listPeople(tenant).map(p => [p.id, p]));
    const inGroup = (pid: string) => { if (!opts.group) return true; const p = people.get(pid); return !!p && this.pay?.groupOf(p, opts.groups ?? [])?.id === opts.group.id; };
    const builtRate: Record<Bucket, number> = { normal: 1, overtime: rules.overtimeRate, sunday: rules.sundayRate, holiday: rules.holidayRate, night: rules.nightRate ?? 0 };
    // key: a category id, or "=bucket" for time that has no category
    const acc = new Map<string, { who: DayRow; worked: Map<string, number>; added: Map<string, number> }>();
    const of = (r: DayRow) => { let x = acc.get(r.personId); if (!x) { x = { who: r, worked: new Map(), added: new Map() }; acc.set(r.personId, x); } return x; };
    const put = (m: Map<string, number>, k: string, n: number) => { if (n) m.set(k, (m.get(k) ?? 0) + n); };
    const key = (pid: string, b: Bucket, date?: string) => { const a = aOf(pid); return live(b === 'overtime' && date !== undefined ? a.overtimeByDay?.[String(dow(date))] : undefined) ?? live(a[b]) ?? '=' + b; };
    const normalKey = (r: DayRow) => { const n = own?.get(r.personId)?.normalByDay; return live(n?.[r.dayType === 'holiday' ? 'pub' : String(dow(r.date))]) ?? key(r.personId, 'normal'); };
    const rows = this.tna.timesheet(tenant, from, to, undefined, opts.now ?? Date.now()).filter(r => (!opts.only || opts.only.has(r.personId)) && inGroup(r.personId));
    const script = this.scripts?.applier(tenant, from, to, opts.now ?? Date.now(), rows);          // the client's own pay rate rules, day by day, before any period overtime
    for (const r of rows) { const x = of(r), k = (b: Bucket, d?: string) => key(r.personId, b, d), m = { normal: r.normalMin, overtime: r.overtimeMin, sunday: r.sundayMin, holiday: r.holidayMin, night: r.nightMin ?? 0 }, extra = script?.(r, m);
      put(x.worked, normalKey(r), m.normal); put(x.worked, k('overtime', r.date), m.overtime); put(x.worked, k('sunday'), m.sunday); put(x.worked, k('holiday'), m.holiday); put(x.worked, k('night'), m.night);
      if (extra) for (const [cid, n] of Object.entries(extra)) if (cats.has(cid)) put(x.worked, cid, n); }
    if (opts.group) {           // period overtime on the totals, then moved between the categories
      const rateOf = (k: string) => cats.get(k)?.rate ?? builtRate.overtime;
      for (const x of acc.values()) { const pid = x.who.personId, a = aOf(pid), limit = this.personRules ? this.personRules.limitFor(tenant, pid, opts.group, from, to) : opts.group.normalLimitMin; if (limit === undefined) continue;
        const nK = key(pid, 'normal'), oK = key(pid, 'overtime'), otKeys = [...new Set([oK, ...Object.values(a.overtimeByDay ?? {}).filter(k => cats.has(k))])];
        const normal = x.worked.get(nK) ?? 0, ot = otKeys.reduce((t, k) => t + (nK === k ? 0 : x.worked.get(k) ?? 0), 0), p = periodOvertime(normal, ot, { ...opts.group, normalLimitMin: limit });
        if (p.movedToOvertimeMin) { x.worked.set(nK, normal - p.movedToOvertimeMin); put(x.worked, oK, p.movedToOvertimeMin); }
        if (p.backfilledMin) { let left = p.backfilledMin; for (const k of otKeys.filter(k => k !== nK).sort((p1, p2) => rateOf(p1) - rateOf(p2))) { const take = Math.min(left, x.worked.get(k) ?? 0); if (take) { x.worked.set(k, (x.worked.get(k) ?? 0) - take); left -= take; } } put(x.worked, nK, p.backfilledMin - left); }
      }
    }
    for (const e of this.entries(tenant, from, to, undefined, opts.only)) { if (!inGroup(e.personId)) continue; const p = people.get(e.personId); if (!p) continue; let x = acc.get(e.personId); if (!x) { x = { who: { personId: p.id, name: `${p.firstName} ${p.lastName}`.trim(), employeeNo: p.employeeNo ?? '' } as DayRow, worked: new Map(), added: new Map() }; acc.set(p.id, x); } put(x.added, e.categoryId, e.minutes); }
    const order = new Map(s.categories.map((c, i) => [c.id, i])), out: CategoryTotal[] = [];
    for (const x of [...acc.values()].sort((p, q) => p.who.name.localeCompare(q.who.name))) {
      const keys = [...new Set([...x.worked.keys(), ...x.added.keys()])].sort((p, q) => (order.get(p) ?? 1e9 + BUCKETS.indexOf(p.slice(1) as Bucket)) - (order.get(q) ?? 1e9 + BUCKETS.indexOf(q.slice(1) as Bucket)));
      for (const k of keys) { const c = cats.get(k), b = k.startsWith('=') ? k.slice(1) as Bucket : undefined, workedMin = x.worked.get(k) ?? 0, addedMin = x.added.get(k) ?? 0; if (!workedMin && !addedMin) continue; if (!c && !b) continue;
        out.push({ personId: x.who.personId, employeeNo: x.who.employeeNo, name: x.who.name, categoryId: c?.id ?? '', code: c?.code ?? BUILT_IN[b!].code, category: c?.name ?? BUILT_IN[b!].name, payrollCode: c?.payrollCode ?? '', rate: c?.rate ?? builtRate[b!], workedMin, addedMin, totalMin: workedMin + addedMin }); }
    }
    return out;
  }

  /**
   * Minutes per person and day, by category id (or "=normal", "=overtime" and so on for time with no category): the time worked,
   * allocated as the settings say, plus the hours added by hand on that day. Period overtime is not applied: that is worked out on
   * a whole period and belongs to no single day. Job costing shares these out between activities.
   */
  daily(tenant: string, from: string, to: string, opts: { group?: PayGroup; groups?: PayGroup[]; only?: Set<string>; now?: number; trace?: (personId: string, date: string, evs: AccessEvent[]) => void } = {}) {
    const s = this.settings(tenant), a0 = this.allocationFor(s, opts.group?.id), people = new Map(this.store.listPeople(tenant).map(p => [p.id, p])), own = this.personRules?.all(tenant), cats = new Set(s.categories.map(c => c.id)), live = (id?: string) => id && cats.has(id) ? id : undefined;
    const aOf = (pid: string): Allocation => { const o = own?.get(pid)?.allocation; return o ? { ...a0, ...o, overtimeByDay: { ...(a0.overtimeByDay ?? {}), ...(o.overtimeByDay ?? {}) } } : a0; };
    const inGroup = (pid: string) => { if (!opts.group) return true; const p = people.get(pid); return !!p && this.pay?.groupOf(p, opts.groups ?? [])?.id === opts.group.id; };
    const key = (pid: string, b: Bucket, date?: string) => { const a = aOf(pid); return live(b === 'overtime' && date !== undefined ? a.overtimeByDay?.[String(dow(date))] : undefined) ?? live(a[b]) ?? '=' + b; };
    const out = new Map<string, { personId: string; name: string; employeeNo: string; date: string; mins: Record<string, number> }>(), put = (m: Record<string, number>, k: string, n: number) => { if (n) m[k] = (m[k] ?? 0) + n; };
    const rows = this.tna.timesheet(tenant, from, to, undefined, opts.now ?? Date.now(), opts.trace).filter(r => !(opts.only && !opts.only.has(r.personId)) && inGroup(r.personId)), script = this.scripts?.applier(tenant, from, to, opts.now ?? Date.now(), rows);
    for (const r of rows) {
      const mins: Record<string, number> = {}, k = (b: Bucket, d?: string) => key(r.personId, b, d), n = own?.get(r.personId)?.normalByDay, m = { normal: r.normalMin, overtime: r.overtimeMin, sunday: r.sundayMin, holiday: r.holidayMin, night: r.nightMin ?? 0 }, extra = script?.(r, m);
      put(mins, live(n?.[r.dayType === 'holiday' ? 'pub' : String(dow(r.date))]) ?? k('normal'), m.normal); put(mins, k('overtime', r.date), m.overtime); put(mins, k('sunday'), m.sunday); put(mins, k('holiday'), m.holiday); put(mins, k('night'), m.night);
      if (extra) for (const [cid, x] of Object.entries(extra)) if (cats.has(cid)) put(mins, cid, x);
      out.set(r.personId + '|' + r.date, { personId: r.personId, name: r.name, employeeNo: r.employeeNo, date: r.date, mins }); }
    for (const e of this.entries(tenant, from, to, undefined, opts.only)) { if (!inGroup(e.personId)) continue; const p = people.get(e.personId); if (!p) continue; const k = e.personId + '|' + e.date; let x = out.get(k);
      if (!x) { x = { personId: p.id, name: `${p.firstName} ${p.lastName}`.trim(), employeeNo: p.employeeNo ?? '', date: e.date, mins: {} }; out.set(k, x); } put(x.mins, e.categoryId, e.minutes); }
    return [...out.values()];
  }

  /** The totals for a pay period, for the people of its pay group. */
  periodTotals(tenant: string, periodId: string, now = Date.now(), only?: Set<string>) {
    if (!this.pay) throw new HttpError(404, 'pay periods are not available');
    const ps = this.pay.settings(tenant), period = ps.periods.find(p => p.id === periodId), group = period && ps.groups.find(g => g.id === period.groupId); if (!period || !group) throw new HttpError(404, 'no such pay period');
    return { period, group, rows: this.totals(tenant, period.from, period.to, { group, groups: ps.groups, only, now }) };
  }
}
