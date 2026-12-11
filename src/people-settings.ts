import type { Person, PersonKind } from './types.ts';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

/** Fields an admin may make compulsory for employees, with the wording shown on screen. */
export const REQUIRABLE: Record<string, string> = {
  lastName: 'Last name', employeeNo: 'Employee no.', title: 'Title', idNumber: 'ID number', dateOfBirth: 'Date of birth', gender: 'Gender', nationality: 'Nationality',
  phone: 'Contact number', email: 'Email', address: 'Address', company: 'Company', branch: 'Branch', department: 'Department', costCentre: 'Cost centre', position: 'Position',
};
const DEFAULTABLE = ['company', 'branch', 'department', 'costCentre', 'nationality'] as const;
const KINDS: PersonKind[] = ['employee', 'contractor', 'visitor'];

export interface PeopleSettings {
  /** Numbered user IDs: where each kind starts and how many digits to pad to (e.g. employees 0001, contractors 7001, visitors 9001). */
  userNo: Record<PersonKind, { start: number; width: number }>;
  /** Employee numbers: assign automatically when left empty. */
  employeeNo: { auto: boolean; prefix: string; width: number; start: number };
  /** Compulsory fields for employees (keys of REQUIRABLE). */
  required: string[];
  /** Values filled in for a new person when the field is left empty. */
  defaults: Partial<Record<(typeof DEFAULTABLE)[number], string>>;
  /** Days until a new person of each kind expires when no end date is given (0 = no automatic end date). */
  defaultExpiryDays: Record<PersonKind, number>;
}
export const DEFAULT_PEOPLE_SETTINGS: PeopleSettings = {
  userNo: { employee: { start: 1, width: 4 }, contractor: { start: 7001, width: 4 }, visitor: { start: 9001, width: 4 } },
  employeeNo: { auto: false, prefix: '', width: 4, start: 1 },
  required: [], defaults: {}, defaultExpiryDays: { employee: 0, contractor: 0, visitor: 0 },
};

export function getPeopleSettings(store: Store, tenant: string): PeopleSettings {
  const raw = store.getSetting(tenant, 'people.settings'), s = raw ? JSON.parse(raw) : {};
  return { ...DEFAULT_PEOPLE_SETTINGS, ...s, userNo: { ...DEFAULT_PEOPLE_SETTINGS.userNo, ...s.userNo }, employeeNo: { ...DEFAULT_PEOPLE_SETTINGS.employeeNo, ...s.employeeNo }, defaultExpiryDays: { ...DEFAULT_PEOPLE_SETTINGS.defaultExpiryDays, ...s.defaultExpiryDays } };
}

export function setPeopleSettings(store: Store, tenant: string, input: any, actor = 'system'): PeopleSettings {
  const cur = getPeopleSettings(store, tenant);
  const s: PeopleSettings = { ...cur, ...input, userNo: { ...cur.userNo, ...input?.userNo }, employeeNo: { ...cur.employeeNo, ...input?.employeeNo }, defaultExpiryDays: { ...cur.defaultExpiryDays, ...input?.defaultExpiryDays } };
  const int = (v: unknown, lo: number, hi: number, what: string) => { if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) throw new HttpError(400, `${what} must be a whole number from ${lo} to ${hi}`); };
  for (const k of KINDS) { int(s.userNo[k]?.start, 1, 999_999_999, `${k} user number start`); int(s.userNo[k]?.width, 1, 10, `${k} user number digits`); int(s.defaultExpiryDays[k], 0, 3650, `${k} default expiry days`); }
  const ranges = KINDS.map(k => s.userNo[k].start);
  if (new Set(ranges).size !== ranges.length) throw new HttpError(400, 'employees, contractors and visitors must start at different user numbers');
  if (typeof s.employeeNo.auto !== 'boolean') throw new HttpError(400, 'employeeNo.auto must be true or false');
  if (typeof s.employeeNo.prefix !== 'string' || !/^[A-Za-z0-9-]{0,8}$/.test(s.employeeNo.prefix)) throw new HttpError(400, 'the employee number prefix is up to 8 letters, digits or dashes');
  int(s.employeeNo.width, 1, 10, 'employee number digits'); int(s.employeeNo.start, 1, 999_999_999, 'employee number start');
  if (!Array.isArray(s.required) || !s.required.every(k => typeof k === 'string' && k in REQUIRABLE)) throw new HttpError(400, 'required must be a list of known field names');
  s.required = [...new Set(s.required)];
  const d: PeopleSettings['defaults'] = {};
  for (const k of DEFAULTABLE) { const v = (s.defaults ?? {})[k]; if (v === undefined || v === null || v === '') continue; if (typeof v !== 'string' || v.length > 120) throw new HttpError(400, `default ${k} must be text of at most 120 characters`); d[k] = v.trim(); }
  s.defaults = d;
  const clean: PeopleSettings = { userNo: s.userNo, employeeNo: s.employeeNo, required: s.required, defaults: s.defaults, defaultExpiryDays: s.defaultExpiryDays };
  store.setSetting(tenant, 'people.settings', JSON.stringify(clean));
  store.audit(tenant, actor, 'people.settings', clean);
  return clean;
}

/** The next free number in a sequence. A counter remembers the highest ever issued, so a deleted person's number is not handed out again. */
function next(store: Store, tenant: string, key: string, start: number, taken: (n: number) => boolean): number {
  let n = Math.max(start, Number(store.getSetting(tenant, key) ?? 0) + 1);
  while (taken(n)) n++;
  store.setSetting(tenant, key, String(n));
  return n;
}

/** Fill in what a brand-new person should get automatically: defaults, numbers and an end date. Never overwrites a value that was given. */
export function applyNewPersonSettings(store: Store, tenant: string, p: Person, now = Date.now()): void {
  const s = getPeopleSettings(store, tenant), people = store.listPeople(tenant);
  if (p.kind === 'employee') for (const k of DEFAULTABLE) if (!p[k] && s.defaults[k]) p[k] = s.defaults[k];
  if (!p.userNo) {
    const used = new Set(people.map(x => x.userNo)), cfg = s.userNo[p.kind];
    const fmt = (n: number) => String(n).padStart(cfg.width, '0');
    p.userNo = fmt(next(store, tenant, 'seq:userNo:' + p.kind, cfg.start, n => used.has(fmt(n)) || used.has(String(n))));
  }
  if (p.kind === 'employee' && !p.employeeNo && s.employeeNo.auto) {
    const used = new Set(people.map(x => (x.employeeNo ?? '').toLowerCase())), fmt = (n: number) => s.employeeNo.prefix + String(n).padStart(s.employeeNo.width, '0');
    p.employeeNo = fmt(next(store, tenant, 'seq:employeeNo', s.employeeNo.start, n => used.has(fmt(n).toLowerCase())));
  }
  const days = s.defaultExpiryDays[p.kind];
  if (!p.expiresAt && days > 0) p.expiresAt = new Date(now + days * 86_400_000).toISOString();
}

/** Compulsory fields that are empty, as screen wording. Applies to employees only. */
export function missingRequired(store: Store, tenant: string, p: Partial<Person>): string[] {
  if ((p.kind ?? 'employee') !== 'employee') return [];
  return getPeopleSettings(store, tenant).required.filter(k => { const v = (p as any)[k]; return v === undefined || v === null || v === ''; }).map(k => REQUIRABLE[k]);
}
