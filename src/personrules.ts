import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { HourCategoryService, Allocation } from './hourcats.ts';
import type { PayGroup } from './payperiods.ts';

/**
 * Rules for one person where they differ from everyone else's, from the legacy Time Register's employee record.
 *
 * Every part is optional, and a person with no rule is treated exactly as before:
 *  - how the day is counted: from first clocking to last, or only the time between clocking in and out;
 *  - bonus break time: so many minutes of the unpaid break are paid to this person;
 *  - normal time up to so many hours on a day of the week, with the rest going to overtime (legacy "pay overtime after");
 *  - what normal time on a day of the week, or on a public holiday, counts as (legacy "normal as");
 *  - this person's own categories for overtime, Sunday, holiday and night time;
 *  - a personal limit on normal time in a pay period, in place of the pay group's.
 */
export interface PersonRule {
  /** 'firstLast': first clocking to last, time off site is paid. 'pairs': only the time between clocking in and out. Unset: as the site is set. */
  count?: 'firstLast' | 'pairs';
  bonusBreakMin?: number;
  /** Per day of the week (0 = Sunday … 6 = Saturday): normal time up to this many minutes, the rest is overtime. */
  normalUpToByDay?: Record<string, number>;
  /** Per day of the week (0…6) or 'pub' for a public holiday: the hour category normal time on that day goes to. */
  normalByDay?: Record<string, string>;
  /** This person's own categories, where they differ from the site's or the pay group's. */
  allocation?: Allocation;
  /** Normal time in a pay period up to this many minutes; above it is overtime. Takes the place of the pay group's limit. */
  periodLimitMin?: number;
  note?: string;
}
const DAYS = ['0', '1', '2', '3', '4', '5', '6'];

export class PersonRuleService {
  private svc: AccessService; private hours: HourCategoryService;
  constructor(svc: AccessService, hours: HourCategoryService) { this.svc = svc; this.hours = hours; }
  private get store() { return this.svc.store; }
  private cache = new Map<string, { raw: string; map: Map<string, PersonRule> }>();

  all(tenant: string): Map<string, PersonRule> {
    const raw = this.store.getSetting(tenant, 'tna.personrules') ?? '{}', hit = this.cache.get(tenant); if (hit && hit.raw === raw) return hit.map;
    let v: Record<string, PersonRule> = {}; try { v = JSON.parse(raw) ?? {}; } catch { /* start afresh */ }
    const map = new Map(Object.entries(v)); this.cache.set(tenant, { raw, map }); return map;
  }
  of(tenant: string, personId: string): PersonRule { return this.all(tenant).get(personId) ?? {}; }
  list(tenant: string, only?: Set<string>) {
    const people = new Map(this.store.listPeople(tenant).map(p => [p.id, p]));
    return [...this.all(tenant)].filter(([id]) => people.has(id) && (!only || only.has(id))).map(([id, rule]) => { const p = people.get(id)!; return { personId: id, employeeNo: p.employeeNo ?? '', name: `${p.firstName} ${p.lastName}`.trim(), rule }; }).sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Sets the rule of each person given (the same rule for all of them). An empty rule takes it off again. */
  set(tenant: string, input: any, actor: string) {
    const ids: string[] = [...new Set((Array.isArray(input?.personIds) ? input.personIds : [input?.personId]).map((x: unknown) => String(x ?? '')).filter(Boolean))] as string[];
    if (!ids.length) throw new HttpError(400, 'choose at least one person'); if (ids.length > 2000) throw new HttpError(400, 'at most 2000 people at a time');
    for (const id of ids) if (!this.store.getPerson(tenant, id)) throw new HttpError(404, 'no such person');
    const cats = new Set(this.hours.settings(tenant).categories.filter(c => !c.retired).map(c => c.id)), r = input?.rule ?? {}, rule: PersonRule = {};
    const cat = (v: unknown, what: string) => { const id = String(v ?? ''); if (!id) return undefined; if (!cats.has(id)) throw new HttpError(400, `${what}: choose an hour category from the list`); return id; };
    if (r.count) { if (r.count !== 'firstLast' && r.count !== 'pairs') throw new HttpError(400, 'the day is counted first clocking to last, or only between clocking in and out'); rule.count = r.count; }
    if (r.bonusBreakMin !== undefined && r.bonusBreakMin !== null && r.bonusBreakMin !== '') { const n = Number(r.bonusBreakMin); if (!Number.isInteger(n) || n < 0 || n > 240) throw new HttpError(400, 'bonus break time is 0 to 240 minutes'); if (n) rule.bonusBreakMin = n; }
    for (const [d, v] of Object.entries(r.normalUpToByDay ?? {})) { if (v === '' || v === null || v === undefined) continue; const n = Number(v); if (!DAYS.includes(d) || !Number.isInteger(n) || n < 0 || n > 1440) throw new HttpError(400, 'normal time up to: 0 to 1440 minutes for a day of the week'); (rule.normalUpToByDay ??= {})[d] = n; }
    for (const [d, v] of Object.entries(r.normalByDay ?? {})) { if (![...DAYS, 'pub'].includes(d)) throw new HttpError(400, 'normal time counts as: a day of the week, or a public holiday'); const id = cat(v, 'normal time counts as'); if (id) (rule.normalByDay ??= {})[d] = id; }
    const a: Allocation = {}; for (const k of ['normal', 'overtime', 'sunday', 'holiday', 'night'] as const) { const id = cat(r.allocation?.[k], `the category for ${k} time`); if (id) a[k] = id; }
    for (const [d, v] of Object.entries(r.allocation?.overtimeByDay ?? {})) { if (!DAYS.includes(d)) throw new HttpError(400, 'overtime by day: a day of the week'); const id = cat(v, 'overtime by day'); if (id) (a.overtimeByDay ??= {})[d] = id; }
    if (Object.keys(a).length) rule.allocation = a;
    if (r.periodLimitMin !== undefined && r.periodLimitMin !== null && r.periodLimitMin !== '') { const n = Number(r.periodLimitMin); if (!Number.isInteger(n) || n < 0 || n > 60000) throw new HttpError(400, 'the personal period limit is 0 to 60000 minutes'); rule.periodLimitMin = n; }
    const note = String(r.note ?? '').trim().slice(0, 200), empty = !Object.keys(rule).length; if (note && !empty) rule.note = note;
    const v: Record<string, PersonRule> = Object.fromEntries(this.all(tenant)); for (const id of ids) { if (empty) delete v[id]; else v[id] = rule; }
    this.store.setSetting(tenant, 'tna.personrules', JSON.stringify(v));
    this.store.audit(tenant, actor, empty ? 'tna.personrule.clear' : 'tna.personrule', { people: ids.length, ...(ids.length === 1 ? { personId: ids[0] } : {}), parts: Object.keys(rule).filter(k => k !== 'note') });
    return { people: ids.length, cleared: empty };
  }

  /**
   * The limit on normal time for one person in a pay period: their own, or else the pay group's; less the hours added by hand in
   * that period in a category marked as reducing the limit (leave, say), so that a week with a day's leave is not short-changed.
   */
  limitFor(tenant: string, personId: string, group: Pick<PayGroup, 'normalLimitMin'>, from: string, to: string): number | undefined {
    const base = this.of(tenant, personId).periodLimitMin ?? group.normalLimitMin; if (base === undefined) return undefined;
    const reduce = new Set(this.hours.settings(tenant).categories.filter(c => c.reducesPeriodLimit).map(c => c.id)); if (!reduce.size) return base;
    return Math.max(0, base - this.hours.entries(tenant, from, to, personId).filter(e => reduce.has(e.categoryId)).reduce((n, e) => n + e.minutes, 0));
  }

  /** Privacy: a person's rule goes with their erasure, and is in their copy. */
  copyOf(tenant: string, personId: string) { const r = this.all(tenant).get(personId); return r ? [r] : []; }
  eraseOf(tenant: string, personId: string) { const v: Record<string, PersonRule> = Object.fromEntries(this.all(tenant)); if (!v[personId]) return 0; delete v[personId]; this.store.setSetting(tenant, 'tna.personrules', JSON.stringify(v)); return 1; }
}
