import type { AccessEvent, Person } from './types.ts';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

export interface TxFilter { from?: string; to?: string; userId?: string; deviceId?: string; areaId?: string; groupId?: string; type?: string; limit?: number }
export interface Column<T> { key: keyof T & string; label: string }

const MAX_ROWS = 50_000;
const DAY = 86_400_000;
const isoOk = (s: unknown) => typeof s === 'string' && !Number.isNaN(Date.parse(s));

/** Spreadsheet programs run cells that start with = + - @ (or tab/CR) as formulas. Names are user-supplied, so neutralise them. */
export function csvCell(v: unknown): string {
  let s = v === undefined || v === null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function toCsv<T extends Record<string, unknown>>(rows: T[], cols: Column<T>[]): string {
  return [cols.map(c => csvCell(c.label)).join(','), ...rows.map(r => cols.map(c => csvCell(r[c.key])).join(','))].join('\r\n') + '\r\n';
}

export class ReportService {
  private store: Store;
  constructor(store: Store) { this.store = store; }

  private names(tenant: string) {
    const people = new Map(this.store.listPeople(tenant).map(p => [p.id, p]));
    const devices = new Map(this.store.listDevices(tenant).map(d => [d.id, d]));
    return { people, devices };
  }
  private personName = (p?: Person) => (p ? `${p.firstName} ${p.lastName}`.trim() : 'removed user');

  /** Access history, filterable. Newest first. */
  transactions(tenant: string, f: TxFilter = {}, now = Date.now()) {
    const from = f.from ?? new Date(now - 7 * DAY).toISOString(), to = f.to ?? new Date(now).toISOString();
    if (!isoOk(from) || !isoOk(to)) throw new HttpError(400, 'from and to must be ISO dates');
    if (Date.parse(to) - Date.parse(from) > 366 * DAY) throw new HttpError(400, 'report period is limited to one year');
    const { people, devices } = this.names(tenant);
    const inGroup = f.groupId ? new Set([...people.values()].filter(p => p.accessGroupIds.includes(f.groupId!)).map(p => p.id)) : undefined;
    const rows = this.store.eventsBetween(tenant, from, to)
      .filter(e => (!f.userId || e.userId === f.userId) && (!f.deviceId || e.deviceId === f.deviceId) && (!f.areaId || e.areaId === f.areaId)
        && (!f.type || e.type === f.type) && (!inGroup || (e.userId && inGroup.has(e.userId))))
      .map(e => ({ time: e.time, device: devices.get(e.deviceId)?.name ?? e.deviceId, area: e.areaId ?? '', direction: e.direction ?? '', event: e.type,
        person: e.userId ? this.personName(people.get(e.userId)) : '', credential: e.credentialType ?? '', reason: e.reason ?? '' }))
      .reverse();
    const limit = Math.min(f.limit ?? MAX_ROWS, MAX_ROWS);
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }

  /**
   * Who is on site: each person's latest granted event on an 'in' or 'out' reader decides. 'both' readers are ignored
   * because they cannot tell in from out. Anyone "in" for longer than maxHours is flagged stale (probably missed a swipe out).
   */
  onSite(tenant: string, now = Date.now(), maxHours = 16) {
    const { people } = this.names(tenant);
    const last = new Map<string, AccessEvent>();
    for (const e of this.store.eventsBetween(tenant, new Date(now - 3 * DAY).toISOString(), new Date(now).toISOString()))
      if (e.type === 'access_granted' && e.userId && (e.direction === 'in' || e.direction === 'out')) last.set(e.userId, e);
    const out: { personId: string; name: string; kind: string; company: string; area: string; since: string; stale: boolean }[] = [];
    for (const [id, e] of last) {
      if (e.direction !== 'in') continue;
      const p = people.get(id); if (!p) continue;
      out.push({ personId: id, name: this.personName(p), kind: p.kind, company: p.company ?? '', area: e.areaId ?? '', since: e.time, stale: now - Date.parse(e.time) > maxHours * 3_600_000 });
    }
    return out.sort((a, b) => a.area.localeCompare(b.area) || a.name.localeCompare(b.name));
  }

  /** Everyone on file with their details (the Access User Detail report). Contains ID numbers, so the API limits it to admins. */
  masterfile(tenant: string) {
    const groups = new Map(this.store.listGroups(tenant).map(g => [g.id, g.name]));
    return this.store.listPeople(tenant).map(p => ({
      userNo: p.userNo ?? '', employeeNo: p.employeeNo ?? '', title: p.title ?? '', firstName: p.firstName, lastName: p.lastName, knownAs: p.knownAs ?? '', kind: p.kind, status: p.status,
      idNumber: p.idNumber ?? '', passportNumber: p.passportNumber ?? '', nationality: p.nationality ?? '', gender: p.gender ?? '', dateOfBirth: p.dateOfBirth ?? '',
      phone: p.phone ?? '', email: p.email ?? '', address: p.address ?? '', company: p.company ?? '', branch: p.branch ?? '', department: p.department ?? '', costCentre: p.costCentre ?? '',
      position: p.position ?? '', occupation: p.occupation ?? '', skills: (p.skills ?? []).join('; '), groups: p.accessGroupIds.map(g => groups.get(g) ?? g).join('; '),
      expiresAt: p.expiresAt ?? '', tna: p.tna ? 'yes' : '', credentials: [...new Set(this.store.credentialsOf(tenant, p.id).filter(c => !c.revokedAt).map(c => c.type))].join(', '),
    })).sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));
  }

  headcount(tenant: string, now = Date.now()) {
    const m = new Map<string, { area: string; employee: number; contractor: number; visitor: number; total: number }>();
    for (const p of this.onSite(tenant, now).filter(x => !x.stale)) {
      const r = m.get(p.area) ?? { area: p.area || '(no area)', employee: 0, contractor: 0, visitor: 0, total: 0 };
      (r as any)[p.kind]++; r.total++; m.set(p.area, r);
    }
    return [...m.values()].sort((a, b) => a.area.localeCompare(b.area));
  }

  /** Emergency muster list: everyone believed to be on site, including possibly-stale entries, so nobody is left off the list. */
  muster(tenant: string, now = Date.now()) {
    return this.onSite(tenant, now).map(p => ({ ...p, note: p.stale ? 'last swipe was long ago: confirm in person' : '' }));
  }

  /** People and credentials whose access ends within `days`. */
  upcomingExpiry(tenant: string, days: number, now = Date.now()) {
    const limit = now + days * DAY, out: { name: string; kind: string; expiresAt: string; expired: boolean }[] = [];
    for (const p of this.store.listPeople(tenant))
      if (p.expiresAt && p.status === 'active' && Date.parse(p.expiresAt) <= limit)
        out.push({ name: this.personName(p), kind: p.kind, expiresAt: p.expiresAt, expired: Date.parse(p.expiresAt) < now });
    return out.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  }

  /** Active people with no successful access in the last `days` days (looks back at most one year). */
  inactivity(tenant: string, days: number, now = Date.now()) {
    const since = new Date(now - Math.min(days, 365) * DAY).toISOString();
    const seen = new Set(this.store.eventsBetween(tenant, since, new Date(now).toISOString()).filter(e => e.type === 'access_granted' && e.userId).map(e => e.userId!));
    return this.store.listPeople(tenant).filter(p => p.status === 'active' && p.kind !== 'visitor' && !seen.has(p.id))
      .map(p => ({ name: this.personName(p), kind: p.kind, company: p.company ?? '', employeeNo: p.employeeNo ?? '' }));
  }

  deviceSuccess(tenant: string, from?: string, to?: string, now = Date.now()) {
    const t = this.transactions(tenant, { from, to }, now).rows, { devices } = this.names(tenant);
    const m = new Map<string, { device: string; granted: number; denied: number; successRate: string }>();
    for (const r of t) {
      if (r.event !== 'access_granted' && r.event !== 'access_denied') continue;
      const x = m.get(r.device) ?? { device: r.device, granted: 0, denied: 0, successRate: '' };
      r.event === 'access_granted' ? x.granted++ : x.denied++; m.set(r.device, x);
    }
    for (const d of devices.values()) if (!m.has(d.name)) m.set(d.name, { device: d.name, granted: 0, denied: 0, successRate: '' });
    for (const x of m.values()) x.successRate = x.granted + x.denied ? Math.round(100 * x.granted / (x.granted + x.denied)) + '%' : '';
    return [...m.values()].sort((a, b) => a.device.localeCompare(b.device));
  }
}

export const COLUMNS = {
  transactions: [['time', 'Time'], ['device', 'Device'], ['area', 'Area'], ['direction', 'Direction'], ['event', 'Event'], ['person', 'Person'], ['credential', 'Credential'], ['reason', 'Reason']],
  onsite: [['name', 'Name'], ['kind', 'Type'], ['company', 'Company'], ['area', 'Area'], ['since', 'Since'], ['stale', 'Stale']],
  headcount: [['area', 'Area'], ['employee', 'Employees'], ['contractor', 'Contractors'], ['visitor', 'Visitors'], ['total', 'Total']],
  muster: [['name', 'Name'], ['kind', 'Type'], ['company', 'Company'], ['area', 'Area'], ['since', 'Since'], ['note', 'Note']],
  expiry: [['name', 'Name'], ['kind', 'Type'], ['expiresAt', 'Expires'], ['expired', 'Expired']],
  inactivity: [['name', 'Name'], ['kind', 'Type'], ['company', 'Company'], ['employeeNo', 'Employee no.']],
  masterfile: [['userNo', 'User no.'], ['employeeNo', 'Employee no.'], ['title', 'Title'], ['firstName', 'First name'], ['lastName', 'Last name'], ['knownAs', 'Known as'], ['kind', 'Type'], ['status', 'Status'],
    ['idNumber', 'ID number'], ['passportNumber', 'Passport no.'], ['nationality', 'Nationality'], ['gender', 'Gender'], ['dateOfBirth', 'Date of birth'], ['phone', 'Contact number'], ['email', 'Email'], ['address', 'Address'],
    ['company', 'Company'], ['branch', 'Branch'], ['department', 'Department'], ['costCentre', 'Cost centre'], ['position', 'Position'], ['occupation', 'Occupation'], ['skills', 'Skills'], ['groups', 'Access groups'],
    ['expiresAt', 'Expires'], ['tna', 'T&A'], ['credentials', 'Credentials']],
  devices: [['device', 'Device'], ['granted', 'Granted'], ['denied', 'Denied'], ['successRate', 'Success rate']],
} as const;
