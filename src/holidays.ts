// The public (bank) holiday calendar of an account: recorded once, used in two places.
//  - Access control: each schedule says what happens on a public holiday (as a normal day, closed, or its own holiday times).
//  - Time and attendance: hours worked on a public holiday are paid at the holiday rate.
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

export interface Holiday {
  id: string; /** YYYY-MM-DD. With `yearly`, the day and month count in that year and every year after it. */ date: string; name: string; yearly?: boolean;
  /** Counts for access control (schedules react to it). */ access: boolean; /** Counts for time and attendance (holiday pay). */ tna: boolean;
}
const DATE = /^\d{4}-\d{2}-\d{2}$/, valid = (d: string) => DATE.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const addDays = (date: string, n: number) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const weekday = (date: string) => new Date(date + 'T00:00:00Z').getUTCDay();

/** Easter Sunday of a year (Gregorian calendar). */
export function easter(year: number): string {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(year, month, day);
}
/** Ready-made lists a client can load for a year, then correct by hand. */
export const PRESETS: Record<string, { name: string; note: string; of: (year: number) => { date: string; name: string }[] }> = {
  ZA: { name: 'South Africa', note: 'The twelve public holidays of the Public Holidays Act, with the Monday after any that falls on a Sunday. Days declared for one year only, such as an election day, must be added by hand.',
    of: year => {
      const e = easter(year), list = [[iso(year, 1, 1), 'New Year\'s Day'], [iso(year, 3, 21), 'Human Rights Day'], [addDays(e, -2), 'Good Friday'], [addDays(e, 1), 'Family Day'], [iso(year, 4, 27), 'Freedom Day'], [iso(year, 5, 1), 'Workers\' Day'],
        [iso(year, 6, 16), 'Youth Day'], [iso(year, 8, 9), 'National Women\'s Day'], [iso(year, 9, 24), 'Heritage Day'], [iso(year, 12, 16), 'Day of Reconciliation'], [iso(year, 12, 25), 'Christmas Day'], [iso(year, 12, 26), 'Day of Goodwill']].map(([date, name]) => ({ date, name }));
      // a public holiday on a Sunday: the Monday after it is one too (unless that Monday already is)
      for (const h of [...list]) if (weekday(h.date) === 0 && !list.some(x => x.date === addDays(h.date, 1))) list.push({ date: addDays(h.date, 1), name: `${h.name} (observed)` });
      return list.sort((a, b) => a.date.localeCompare(b.date));
    } },
};

export class HolidayService {
  private store: Store; private cache = new Map<string, Holiday[]>();
  /** Told when the calendar changes, so terminals get the new days. */ onChange?: (tenant: string) => void;
  constructor(store: Store) { this.store = store; }

  list(tenant: string): Holiday[] {
    let all = this.cache.get(tenant);
    if (!all) { const raw = this.store.getSetting(tenant, 'holidays'); all = raw ? JSON.parse(raw) as Holiday[] : []; this.cache.set(tenant, all); }
    return all;
  }
  private put(tenant: string, all: Holiday[]) { all.sort((a, b) => a.date.localeCompare(b.date)); this.store.setSetting(tenant, 'holidays', JSON.stringify(all)); this.cache.set(tenant, all); this.onChange?.(tenant); }

  /** Does this entry fall on that date? */
  private static hits(h: Holiday, date: string) { return h.date === date || (!!h.yearly && date > h.date && h.date.slice(5) === date.slice(5)); }
  /** Is this date a public holiday, for access control or for time and attendance? */
  is(tenant: string, date: string, use: 'access' | 'tna'): boolean { return this.list(tenant).some(h => h[use] && HolidayService.hits(h, date)); }
  nameOf(tenant: string, date: string): string | undefined { return this.list(tenant).find(h => HolidayService.hits(h, date))?.name; }
  /** Every holiday date in these years, yearly ones worked out. For terminals that are sent a list. */
  dates(tenant: string, use: 'access' | 'tna', years: number[]): string[] {
    const out = new Set<string>();
    for (const h of this.list(tenant)) { if (!h[use]) continue; if (!h.yearly) { if (years.includes(Number(h.date.slice(0, 4)))) out.add(h.date); continue; }
      for (const y of years) { const d = `${y}-${h.date.slice(5)}`; if (d >= h.date && valid(d)) out.add(d); } }
    return [...out].sort();
  }

  save(tenant: string, input: any, actor = 'system'): Holiday {
    const date = String(input?.date ?? '').trim(), name = String(input?.name ?? '').trim();
    if (!valid(date)) throw new HttpError(400, 'the date must be a real date, as YYYY-MM-DD');
    if (!name || name.length > 80) throw new HttpError(400, 'the holiday needs a name (up to 80 characters)');
    const all = [...this.list(tenant)], cur = input.id ? all.find(h => h.id === input.id) : undefined; if (input.id && !cur) throw new HttpError(404, 'holiday not found');
    const h: Holiday = { id: cur?.id ?? randomUUID(), date, name, yearly: input.yearly === true || undefined, access: input.access !== false, tna: input.tna !== false };
    if (!h.access && !h.tna) throw new HttpError(400, 'tick at least one of access control and time and attendance, or delete the holiday');
    const clash = all.find(o => o.id !== h.id && (HolidayService.hits(o, date) || HolidayService.hits(h, o.date))); if (clash) throw new HttpError(409, `${clash.date} is already recorded as "${clash.name}"`);
    this.put(tenant, [...all.filter(o => o.id !== h.id), h]); this.store.audit(tenant, actor, 'holiday.save', { date, name, yearly: !!h.yearly, access: h.access, tna: h.tna });
    return h;
  }
  remove(tenant: string, id: string, actor = 'system') {
    const all = this.list(tenant), h = all.find(x => x.id === id); if (!h) throw new HttpError(404, 'holiday not found');
    this.put(tenant, all.filter(x => x.id !== id)); this.store.audit(tenant, actor, 'holiday.delete', { date: h.date, name: h.name });
  }
  /** Load a country's public holidays for a year. Dates already recorded are left as they are. */
  loadPreset(tenant: string, country: unknown, yearInput: unknown, actor = 'system'): { added: number; skipped: number } {
    const p = PRESETS[String(country)], year = Number(yearInput); if (!p) throw new HttpError(400, 'no ready-made list for that country');
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new HttpError(400, 'the year must be between 2000 and 2100');
    const all = [...this.list(tenant)]; let added = 0, skipped = 0;
    for (const h of p.of(year)) { if (all.some(o => HolidayService.hits(o, h.date))) { skipped++; continue; } all.push({ id: randomUUID(), date: h.date, name: h.name, access: true, tna: true }); added++; }
    if (added) { this.put(tenant, all); this.store.audit(tenant, actor, 'holiday.preset', { country: String(country), year, added }); }
    return { added, skipped };
  }
}
