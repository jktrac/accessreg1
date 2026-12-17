import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { TnaService } from './tna.ts';

/**
 * Automatic shift recognition (Time Register).
 *
 * For people who do not work one fixed shift and are not on a roster: the shift for a day is chosen from where their clockings
 * fall. A profile is an ordered list of rules. A rule names a shift, the days it may apply on, and one or more time bands; it
 * matches a day when every band has a clocking in it. The first rule that matches gives the day its shift.
 *
 * A published roster still wins over recognition, and a day on which no rule matches falls back to the shift on the person's record.
 */
export interface RecogBand { from: string; to: string }
export interface RecogRule { id: string; shiftId: string; /** Days of the week it may apply on, 0 = Sunday. */ days: number[]; /** Whether it may apply on a public holiday. On a holiday the days of the week are not looked at. */ holidays: boolean; bands: RecogBand[] }
export interface RecogProfile { id: string; name: string; departments: string[]; branches: string[]; people: string[]; everyoneElse?: boolean; rules: RecogRule[] }
export interface RecogSettings { enabled: boolean; profiles: RecogProfile[] }

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/, DAY = 86_400_000, MIN = 60_000;
const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const dow = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay();
const strings = (v: unknown, what: string) => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > 2000 || !v.every(x => typeof x === 'string' && x.length <= 200)) throw new HttpError(400, `${what} must be a list of names`); return [...new Set(v.map(x => x.trim()).filter(Boolean))]; };

/**
 * The windows of a rule on a date, in ms. A band that starts earlier in the day than the one before it is on the next day
 * (18:00-19:00 then 05:00-07:00 is that evening and the morning after), and a band whose end is not after its start runs past midnight.
 */
export function bandWindows(rule: Pick<RecogRule, 'bands'>, date: string, off: number): { a: number; b: number }[] {
  const base = Date.parse(date + 'T00:00:00Z') - off * MIN; let plus = 0, prev = -1;
  return rule.bands.map(band => { const f = hm(band.from), t = hm(band.to); if (f < prev) plus = 1; prev = f; const a = base + (plus * 1440 + f) * MIN; return { a, b: a + (((t - f + 1440) % 1440) || 1440) * MIN }; });
}

/**
 * The shift recognised for each date from `from` to `to`, from a person's clocking times (ms, in order). A clocking that a
 * matched rule used on the day after its date is not offered to the rules of that next day, so the clock-out of a night shift
 * is not also read as the clock-in of a day shift.
 */
export function recogniseDays(rules: RecogRule[], times: number[], from: string, to: string, off: number, isHoliday: (date: string) => boolean): Map<string, string> {
  const out = new Map<string, string>(), used = new Set<number>();
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const hol = isHoliday(d), nextStart = Date.parse(addDays(d, 1) + 'T00:00:00Z') - off * MIN, free = times.filter(t => !used.has(t));
    for (const r of rules) {
      if (hol ? !r.holidays : !r.days.includes(dow(d))) continue;
      const wins = bandWindows(r, d, off), hits = wins.map(w => free.filter(t => t >= w.a && t <= w.b));
      if (!hits.length || hits.some(h => !h.length)) continue;
      out.set(d, r.shiftId); for (const h of hits) for (const t of h) if (t >= nextStart) used.add(t);
      break;
    }
  }
  return out;
}

export class RecognitionService {
  private svc: AccessService; private tna: TnaService;
  constructor(svc: AccessService, tna: TnaService) { this.svc = svc; this.tna = tna; }
  private get store() { return this.svc.store; }

  settings(tenant: string): RecogSettings { try { const v = JSON.parse(this.store.getSetting(tenant, 'tna.recognise') ?? '{}'); return { enabled: v.enabled === true, profiles: Array.isArray(v.profiles) ? v.profiles : [] }; } catch { return { enabled: false, profiles: [] }; } }

  set(tenant: string, input: any, actor: string): RecogSettings {
    if (!Array.isArray(input?.profiles) || input.profiles.length > 100) throw new HttpError(400, 'profiles must be a list of at most 100');
    const shifts = new Set(this.tna.shifts(tenant).map(s => s.id)), names = new Set<string>();
    const profiles: RecogProfile[] = input.profiles.map((p: any) => {
      const name = String(p?.name ?? '').trim().slice(0, 60); if (!name) throw new HttpError(400, 'every profile needs a name'); if (names.has(name.toLowerCase())) throw new HttpError(400, `two profiles are called ${name}`); names.add(name.toLowerCase());
      if (!Array.isArray(p?.rules) || p.rules.length > 200) throw new HttpError(400, `${name}: rules must be a list of at most 200`);
      const rules: RecogRule[] = p.rules.map((r: any, i: number) => { const at = `${name}, rule ${i + 1}`;
        if (typeof r?.shiftId !== 'string' || !shifts.has(r.shiftId)) throw new HttpError(400, `${at}: choose a shift`);
        const days: number[] = Array.isArray(r?.days) ? [...new Set<number>(r.days.map(Number))].sort() : []; if (!days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) throw new HttpError(400, `${at}: days are 0 (Sunday) to 6 (Saturday)`);
        const holidays = r?.holidays === true; if (!days.length && !holidays) throw new HttpError(400, `${at}: tick at least one day, or public holidays`);
        if (!Array.isArray(r?.bands) || r.bands.length < 1 || r.bands.length > 8) throw new HttpError(400, `${at}: 1 to 8 time bands`);
        const bands = r.bands.map((b: any) => { const from = String(b?.from ?? ''), to = String(b?.to ?? ''); if (!HHMM.test(from) || !HHMM.test(to) || from === to) throw new HttpError(400, `${at}: a time band needs a start and an end, HH:MM, and they must differ`); if ((hm(to) - hm(from) + 1440) % 1440 > 720) throw new HttpError(400, `${at}: the band from ${from} to ${to} is longer than 12 hours`); return { from, to }; });
        return { id: typeof r.id === 'string' && r.id.length <= 60 ? r.id : randomUUID(), shiftId: r.shiftId, days, holidays, bands }; });
      return { id: typeof p.id === 'string' && p.id.length <= 60 ? p.id : randomUUID(), name, departments: strings(p.departments, 'departments'), branches: strings(p.branches, 'branches'), people: strings(p.people, 'people'), ...(p.everyoneElse === true ? { everyoneElse: true } : {}), rules };
    });
    if (profiles.filter(p => p.everyoneElse).length > 1) throw new HttpError(400, 'only one profile can take everyone who is in no other');
    const s = { enabled: input?.enabled === true, profiles }; this.store.setSetting(tenant, 'tna.recognise', JSON.stringify(s));
    this.store.audit(tenant, actor, 'tna.recognise', { enabled: s.enabled, profiles: profiles.map(p => ({ name: p.name, rules: p.rules.length })) });
    return s;
  }

  /** For the timesheet: a function giving the rules that apply to a person, or nothing when recognition is off or the person is in no profile. */
  rulesFor(tenant: string): ((p: { id: string; department?: string; branch?: string }) => RecogRule[] | undefined) | undefined {
    const s = this.settings(tenant); if (!s.enabled || !s.profiles.length) return undefined;
    return p => (s.profiles.find(x => x.people.includes(p.id) || (!!p.department && x.departments.includes(p.department)) || (!!p.branch && x.branches.includes(p.branch))) ?? s.profiles.find(x => x.everyoneElse))?.rules;
  }
  /** A shift that a rule names cannot be deleted without the rule going quiet: this lists where a shift is used. */
  usesOf(tenant: string, shiftId: string) { return this.settings(tenant).profiles.filter(p => p.rules.some(r => r.shiftId === shiftId)).map(p => p.name); }
  /** Privacy: an erased person is taken out of the profiles that name them. */
  forget(tenant: string, personId: string) { const s = this.settings(tenant); let n = 0; for (const p of s.profiles) if (p.people.includes(personId)) { p.people = p.people.filter(x => x !== personId); n++; } if (n) this.store.setSetting(tenant, 'tna.recognise', JSON.stringify(s)); return n; }
}
