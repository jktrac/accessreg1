import type { AccessEvent, Person } from './types.ts';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';
import { showTime, TIME_UNIT, type TnaService } from './tna.ts';
import { tablePdf } from './pdf.ts';
import { messagingText } from './messaging.ts';
import { tableXlsx } from './xlsx.ts';
import type { AreaMonitor } from './areas.ts';
import { getBranding, pdfLogo, productPdfLogo, PRODUCT } from './branding.ts';
import { TENANT_TYPES, fixedType } from './usertypes.ts';
import { sections, withLevelColumns } from './structure.ts';

export interface TxFilter { from?: string; to?: string; userId?: string; deviceId?: string; areaId?: string; groupId?: string; type?: string; limit?: number; only?: Set<string>; devices?: Set<string> }
type Keep = (p: Person) => boolean;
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
        && (!f.type || e.type === f.type) && (!inGroup || (e.userId && inGroup.has(e.userId))) && (!f.only || (!!e.userId && f.only.has(e.userId))) && (!f.devices || f.devices.has(e.deviceId)))
      .map(e => ({ time: e.time, device: devices.get(e.deviceId)?.name ?? e.deviceId, area: e.areaId ?? '', direction: e.direction ?? '', event: e.type,
        person: e.userId ? this.personName(people.get(e.userId)) : '', credential: e.credentialType ?? '', reason: e.reason ?? '', personId: e.userId }))
      .reverse();
    const limit = Math.min(f.limit ?? MAX_ROWS, MAX_ROWS);
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }

  /**
   * Who is on site: each person's latest granted event on an 'in' or 'out' reader decides. 'both' readers are ignored
   * because they cannot tell in from out. Anyone "in" for longer than maxHours is flagged stale (probably missed a swipe out).
   */
  onSite(tenant: string, now = Date.now(), maxHours = 16, keep?: Keep, devices?: Set<string>) {
    const { people } = this.names(tenant);
    const last = new Map<string, AccessEvent>();
    for (const e of this.store.eventsBetween(tenant, new Date(now - 3 * DAY).toISOString(), new Date(now).toISOString()))
      if (e.type === 'access_granted' && e.userId && (e.direction === 'in' || e.direction === 'out') && (!devices || devices.has(e.deviceId))) last.set(e.userId, e);
    const out: { personId: string; name: string; kind: string; company: string; area: string; since: string; stale: boolean }[] = [];
    for (const [id, e] of last) {
      if (e.direction !== 'in') continue;
      const p = people.get(id); if (!p || (keep && !keep(p))) continue;
      out.push({ personId: id, name: this.personName(p), kind: p.kind, company: p.company ?? '', area: e.areaId ?? '', since: e.time, stale: now - Date.parse(e.time) > maxHours * 3_600_000 });
    }
    return out.sort((a, b) => a.area.localeCompare(b.area) || a.name.localeCompare(b.name));
  }

  /** Everyone on file with their details (the Access User Detail report). Contains ID numbers, so the API limits it to admins. */
  masterfile(tenant: string, keep?: Keep) {
    const groups = new Map(this.store.listGroups(tenant).map(g => [g.id, g.name]));
    return this.store.listPeople(tenant).filter(p => !keep || keep(p)).map(p => ({
      userNo: p.userNo ?? '', employeeNo: p.employeeNo ?? '', title: p.title ?? '', firstName: p.firstName, lastName: p.lastName, knownAs: p.knownAs ?? '', kind: p.kind, status: p.status,
      idNumber: p.idNumber ?? '', passportNumber: p.passportNumber ?? '', nationality: p.nationality ?? '', gender: p.gender ?? '', dateOfBirth: p.dateOfBirth ?? '',
      phone: p.phone ?? '', email: p.email ?? '', messaging: messagingText(p.messaging), address: p.address ?? '', personId: p.id, region: (p as any).region ?? '', division: (p as any).division ?? '', workGroup: (p as any).workGroup ?? '', supervisor: (p as any).supervisor ?? '', company: p.company ?? '', branch: p.branch ?? '', department: p.department ?? '', costCentre: p.costCentre ?? '', extension: p.extension ?? '',
      apbExempt: p.apbExempt ? 'yes' : '', canHost: p.canHost ? 'yes' : '', hostPin: p.canHost ? p.hostPin ?? '' : '', position: p.position ?? '', occupation: p.occupation ?? '', skills: (p.skills ?? []).join('; '), groups: p.accessGroupIds.map(g => groups.get(g) ?? g).join('; '),
      expiresAt: p.expiresAt ?? '', tna: p.tna ? 'yes' : '', credentials: [...new Set(this.store.credentialsOf(tenant, p.id).filter(c => !c.revokedAt).map(c => c.type))].join(', '),
    })).sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));
  }

  headcount(tenant: string, now = Date.now(), keep?: Keep, devices?: Set<string>) {
    const m = new Map<string, { area: string; employee: number; contractor: number; visitor: number; total: number }>();
    for (const p of this.onSite(tenant, now, 16, keep, devices).filter(x => !x.stale)) {
      const r = m.get(p.area) ?? { area: p.area || '(no area)', employee: 0, contractor: 0, visitor: 0, total: 0 };
      (r as any)[p.kind]++; r.total++; m.set(p.area, r);
    }
    return [...m.values()].sort((a, b) => a.area.localeCompare(b.area));
  }

  /** Emergency muster list: everyone believed to be on site, including possibly-stale entries, so nobody is left off the list. */
  muster(tenant: string, now = Date.now(), keep?: Keep, devices?: Set<string>) {
    return this.onSite(tenant, now, 16, keep, devices).map(p => ({ ...p, note: p.stale ? 'last swipe was long ago: confirm in person' : '' }));
  }

  /** People and credentials whose access ends within `days`. */
  upcomingExpiry(tenant: string, days: number, now = Date.now(), keep?: Keep) {
    const limit = now + days * DAY, out: { name: string; kind: string; expiresAt: string; expired: boolean }[] = [];
    for (const p of this.store.listPeople(tenant))
      if (p.expiresAt && p.status === 'active' && Date.parse(p.expiresAt) <= limit && (!keep || keep(p)))
        out.push({ name: this.personName(p), kind: p.kind, expiresAt: p.expiresAt, expired: Date.parse(p.expiresAt) < now });
    return out.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  }

  /** Active people with no successful access in the last `days` days (looks back at most one year). */
  inactivity(tenant: string, days: number, now = Date.now(), keep?: Keep) {
    const since = new Date(now - Math.min(days, 365) * DAY).toISOString();
    const seen = new Set(this.store.eventsBetween(tenant, since, new Date(now).toISOString()).filter(e => e.type === 'access_granted' && e.userId).map(e => e.userId!));
    return this.store.listPeople(tenant).filter(p => p.status === 'active' && p.kind !== 'visitor' && !seen.has(p.id) && (!keep || keep(p)))
      .map(p => ({ name: this.personName(p), kind: p.kind, company: p.company ?? '', employeeNo: p.employeeNo ?? '', personId: p.id }));
  }

  deviceSuccess(tenant: string, from?: string, to?: string, now = Date.now(), only?: Set<string>) {
    const t = this.transactions(tenant, { from, to, devices: only }, now).rows, { devices } = this.names(tenant);
    if (only) for (const id of [...devices.keys()]) if (!only.has(id)) devices.delete(id);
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
  compliance: [['name', 'Name'], ['employeeNo', 'Employee no.'], ['kind', 'Type'], ['company', 'Company'], ['branch', 'Branch'], ['department', 'Department'], ['item', 'Item'], ['category', 'Kind'], ['ref', 'Reference'], ['issued', 'Issued'], ['expires', 'Expires'], ['daysLeft', 'Days left'], ['status', 'Status'], ['onExpiry', 'When expired']],
  compliancesummary: [['department', 'Department'], ['people', 'People with items'], ['items', 'Items'], ['valid', 'Valid'], ['due', 'Due to expire'], ['expired', 'Expired'], ['refused', 'People refused access']],
  alarms: [['time', 'Raised'], ['what', 'Alarm'], ['device', 'Terminal'], ['area', 'Area'], ['name', 'Person'], ['count', 'Events'], ['status', 'Status'], ['acknowledgedBy', 'Acknowledged by'], ['acknowledgedAt', 'Acknowledged'], ['resolvedBy', 'Closed by'], ['resolvedAt', 'Closed'], ['issue', 'Issue recorded'], ['notes', 'Notes']],
  apb: [['time', 'Time'], ['name', 'Name'], ['employeeNo', 'Employee no.'], ['department', 'Department'], ['area', 'Area'], ['device', 'Reader'], ['breach', 'Breach'], ['reason', 'Detail']],
  apbcount: [['name', 'Name'], ['employeeNo', 'Employee no.'], ['department', 'Department'], ['violations', 'Violations'], ['entries', 'Double entries'], ['exits', 'Double exits'], ['last', 'Last violation']],
  apbstatus: [['name', 'Name'], ['employeeNo', 'Employee no.'], ['department', 'Department'], ['area', 'Area'], ['status', 'Anti-passback status'], ['since', 'Since'], ['reader', 'Last reader'], ['exempt', 'Left out of the rule']],
  inactivity: [['name', 'Name'], ['kind', 'Type'], ['company', 'Company'], ['employeeNo', 'Employee no.']],
  masterfile: [['userNo', 'User no.'], ['employeeNo', 'Employee no.'], ['title', 'Title'], ['firstName', 'First name'], ['lastName', 'Last name'], ['knownAs', 'Known as'], ['kind', 'Type'], ['status', 'Status'],
    ['idNumber', 'ID number'], ['passportNumber', 'Passport no.'], ['nationality', 'Nationality'], ['gender', 'Gender'], ['dateOfBirth', 'Date of birth'], ['phone', 'Mobile number'], ['email', 'Email'], ['messaging', 'Messaging and social media'], ['address', 'Address'],
    ['company', 'Company'], ['region', 'Region'], ['branch', 'Branch'], ['division', 'Division'], ['department', 'Department'], ['workGroup', 'Work group'], ['supervisor', 'Supervisor'], ['costCentre', 'Cost centre'], ['extension', 'Extension'], ['apbExempt', 'Left out of anti-passback'], ['canHost', 'May host visitors'], ['hostPin', 'Host ID'], ['position', 'Position'], ['occupation', 'Occupation'], ['skills', 'Skills'], ['groups', 'Access groups'],
    ['expiresAt', 'Expires'], ['tna', 'T&A'], ['credentials', 'Credentials']],
  devices: [['device', 'Device'], ['granted', 'Granted'], ['denied', 'Denied'], ['successRate', 'Success rate']],
  'admin.audit': [['time', 'Time'], ['user', 'User'], ['action', 'Action'], ['detail', 'Detail']],
  'admin.users': [['username', 'User name'], ['userType', 'User type'], ['rank', 'Counts as'], ['regions', 'Limited to regions'], ['twoFactor', 'Two-factor sign-in'], ['email', 'Email'], ['locked', 'Locked out'], ['createdAt', 'Created'], ['lastSignIn', 'Last sign-in']],
  'admin.rights': [['userType', 'User type'], ['kind', 'Kind'], ['users', 'Users'], ['screen', 'Screen'], ['rights', 'Rights']],
  'admin.activity': [['user', 'User'], ['userType', 'User type'], ['signIns', 'Sign-ins'], ['failedSignIns', 'Failed sign-ins'], ['changes', 'Changes made'], ['exports', 'Reports downloaded'], ['activeDays', 'Days active'], ['last', 'Last activity']],
  'sys.devices': [['device', 'Terminal'], ['vendor', 'Make'], ['model', 'Model'], ['host', 'Address'], ['port', 'Port'], ['site', 'Site'], ['area', 'Area'], ['direction', 'Direction'], ['schedules', 'Applies schedules'], ['tna', 'Counts for time and attendance'], ['apb', 'Takes part in anti-passback'], ['timeZone', 'Clock zone'], ['clockSetAt', 'Clock last set'], ['lastEvent', 'Last event']],
  'sys.settings': [['area', 'Area'], ['setting', 'Setting'], ['value', 'Value']],
  'sys.alerts': [['time', 'Queued'], ['subject', 'Subject'], ['to', 'To'], ['rule', 'Alert or schedule'], ['status', 'Status'], ['sentAt', 'Sent'], ['attempts', 'Attempts'], ['error', 'Problem']],
  'shift.roster': [['date', 'Date'], ['day', 'Day'], ['name', 'Name'], ['employeeNo', 'Employee no.'], ['department', 'Department'], ['branch', 'Branch'], ['shift', 'Shift'], ['start', 'Start'], ['end', 'End'], ['hours', 'Paid hours']],
  'shift.hours': [['name', 'Name'], ['employeeNo', 'Employee no.'], ['department', 'Department'], ['branch', 'Branch'], ['shifts', 'Shifts'], ['days', 'Days rostered'], ['hours', 'Paid hours'], ['leaveDays', 'Days of leave']],
  'shift.leave': [['date', 'Date'], ['day', 'Day'], ['name', 'Name'], ['employeeNo', 'Employee no.'], ['department', 'Department'], ['leave', 'Leave']],
} as const;

// ---------------------------------------------------------------------------------------------------------------------
// One catalogue of every report, so the screen, CSV, PDF and scheduled emails all run a report the same way.

export interface ReportParams {
  from?: string; to?: string; days?: number;
  userId?: string; deviceId?: string; areaId?: string; groupId?: string; type?: string;
  /** Filters on the person the row is about. */
  personKind?: string; department?: string; company?: string; branch?: string;
  /** For the certificates and permits reports: valid, due or expired; and one kind by name. */ itemStatus?: string; itemType?: string;
}
type Need = 'period' | 'days' | 'now' | 'none';
const PERSON = ['personKind', 'department', 'company', 'branch'] as const;
/** The five groups the standard reports are listed under, in this order. */
export const REPORT_GROUPS = ['Admin Reports', 'System Reports', 'Access Reports', 'Time and Attendance Reports', 'Shift/Scheduling Reports'] as const;
export type ReportGroup = typeof REPORT_GROUPS[number];
const ADMIN: ReportGroup = 'Admin Reports', SYSTEM: ReportGroup = 'System Reports', ACCESS: ReportGroup = 'Access Reports', TNA: ReportGroup = 'Time and Attendance Reports', SHIFT: ReportGroup = 'Shift/Scheduling Reports';
export const REPORT_DEFS: Record<string, { label: string; needs: Need; filters: readonly string[]; group: ReportGroup; admin?: boolean }> = {
  // 1. Admin reports: who may use the system, what they may do, and what they did
  'admin.audit': { label: 'System audit trail', needs: 'period', filters: [], group: ADMIN, admin: true },
  'admin.users': { label: 'Users (application user accounts)', needs: 'none', filters: [], group: ADMIN, admin: true },
  'admin.rights': { label: 'User types and their rights', needs: 'none', filters: [], group: ADMIN, admin: true },
  'admin.activity': { label: 'User activity', needs: 'period', filters: [], group: ADMIN, admin: true },
  // 2. System reports: the equipment, how the system is set up, and what it raised or sent
  'sys.devices': { label: 'Device information (terminals)', needs: 'none', filters: ['areaId'], group: SYSTEM },
  devices: { label: 'Device success rates', needs: 'period', filters: [], group: SYSTEM },
  'sys.settings': { label: 'System parameters', needs: 'none', filters: [], group: SYSTEM, admin: true },
  'sys.alerts': { label: 'System alerts sent by email', needs: 'period', filters: [], group: SYSTEM, admin: true },
  alarms: { label: 'System alarms and how they were dealt with', needs: 'period', filters: ['deviceId', 'areaId'], group: SYSTEM },
  // 3. Access reports
  onsite: { label: 'Who is on site', needs: 'now', filters: PERSON, group: ACCESS },
  muster: { label: 'Emergency muster list', needs: 'now', filters: PERSON, group: ACCESS },
  headcount: { label: 'Headcount by area', needs: 'now', filters: PERSON, group: ACCESS },
  transactions: { label: 'Access history', needs: 'period', filters: ['userId', 'deviceId', 'areaId', 'type', ...PERSON], group: ACCESS },
  expiry: { label: 'Upcoming expiry', needs: 'days', filters: PERSON, group: ACCESS },
  inactivity: { label: 'Inactive users', needs: 'days', filters: PERSON, group: ACCESS },
  apb: { label: 'Anti-passback violations', needs: 'period', filters: ['userId', 'deviceId', 'areaId', ...PERSON], group: ACCESS },
  apbcount: { label: 'Anti-passback violations by person', needs: 'period', filters: ['areaId', ...PERSON], group: ACCESS },
  apbstatus: { label: 'Anti-passback status (who is inside, by the rule)', needs: 'now', filters: ['userId', ...PERSON], group: ACCESS },
  compliance: { label: 'Certificates, medicals, inductions and permits', needs: 'none', filters: ['itemStatus', 'itemType', ...PERSON], group: ACCESS },
  compliancesummary: { label: 'Certificates and permits by department', needs: 'none', filters: ['itemType', ...PERSON], group: ACCESS },
  masterfile: { label: 'People details (masterfile)', needs: 'none', filters: PERSON, group: ACCESS, admin: true },
  // 4. Time and attendance reports
  'tna.timesheet': { label: 'Daily timesheet', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.hours': { label: 'Hours worked', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.late': { label: 'Late arrivals', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.early': { label: 'Early departures', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.absent': { label: 'Absent', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.present': { label: 'Present', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.overtime': { label: 'Overtime', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.firstinlastout': { label: 'First in / last out', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.incomplete': { label: 'Missing clock-in/out', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.scheduled': { label: 'Scheduled work', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.unscheduled': { label: 'Unscheduled work', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  'tna.breaks': { label: 'Breaks', needs: 'period', filters: ['userId', ...PERSON], group: TNA },
  // 5. Shift and scheduling reports: from the published roster of Shift Register
  'shift.roster': { label: 'Roster (who is rostered when)', needs: 'period', filters: ['userId', ...PERSON], group: SHIFT },
  'shift.hours': { label: 'Rostered shifts and hours by person', needs: 'period', filters: PERSON, group: SHIFT },
  'shift.leave': { label: 'Leave on the roster', needs: 'period', filters: ['userId', ...PERSON], group: SHIFT },
};
const LABELS: Record<string, string> = { date: 'Date', name: 'Name', employeeNo: 'Employee no.', shift: 'Shift', firstIn: 'First in', lastOut: 'Last out', lateMin: 'Late (min)', earlyMin: 'Early (min)',
  scheduledHours: 'Scheduled (h)', varianceMin: 'Over or short (min)', outcome: 'Outcome', breaksTaken: 'Breaks taken', awayMin: 'Away (min)', allowedMin: 'Allowed (min)', overMin: 'Over (min)', finding: 'Finding',
  workedHours: 'Worked (h)', normalHours: 'Normal (h)', overtimeHours: 'Overtime (h)', sundayHours: 'Sunday (h)', holidayHours: 'Holiday (h)', dayType: 'Day', status: 'Status', problem: 'Problem', note: 'Note', daysWorked: 'Days worked' };
const TNA_COLS: Record<string, string[]> = {
  timesheet: ['date', 'name', 'employeeNo', 'shift', 'firstIn', 'lastOut', 'workedHours', 'normalHours', 'overtimeHours', 'lateMin', 'earlyMin', 'status', 'note'],
  hours: ['name', 'employeeNo', 'daysWorked', 'normalHours', 'overtimeHours', 'sundayHours', 'holidayHours'],
  late: ['date', 'name', 'employeeNo', 'shift', 'firstIn', 'lateMin'], early: ['date', 'name', 'employeeNo', 'shift', 'lastOut', 'earlyMin'], absent: ['date', 'name', 'employeeNo', 'shift'],
  present: ['date', 'name', 'employeeNo', 'firstIn', 'lastOut', 'workedHours'], overtime: ['date', 'name', 'employeeNo', 'dayType', 'overtimeHours', 'sundayHours', 'holidayHours'],
  firstinlastout: ['date', 'name', 'employeeNo', 'firstIn', 'lastOut', 'workedHours', 'status'], incomplete: ['date', 'name', 'employeeNo', 'firstIn', 'lastOut', 'problem'],
  scheduled: ['date', 'name', 'employeeNo', 'shift', 'scheduledHours', 'workedHours', 'varianceMin', 'firstIn', 'lastOut', 'outcome'], unscheduled: ['date', 'name', 'employeeNo', 'dayType', 'firstIn', 'lastOut', 'workedHours', 'status'],
  breaks: ['date', 'name', 'employeeNo', 'shift', 'breaksTaken', 'awayMin', 'allowedMin', 'overMin', 'finding'],
};
/** The masterfile has too many columns for a page; a PDF of it carries these. The CSV has them all. */
const PDF_MASTERFILE = ['userNo', 'employeeNo', 'firstName', 'lastName', 'kind', 'status', 'company', 'department', 'position', 'phone', 'groups', 'expiresAt'];
const PDF_MAX_ROWS = 5000;

export interface ReportResult { key: string; label: string; rows: any[]; columns: (readonly [string, string])[]; truncated: boolean; from?: string; to?: string; filters: string[]; /** A report of the customer's own, made with the report writer: its columns are already chosen. */ custom?: boolean; /** Set when the rows were put in the order of a reporting view: each row then carries `__s`, its place at each level. */ structure?: { view: string; labels: string[] } }
/** The columns a report has, as [key, heading] pairs: what the report writer offers to choose from. */
export function reportColumns(key: string): (readonly [string, string])[] {
  if (key.startsWith('tna.')) return (TNA_COLS[key.slice(4)] ?? []).map(k => [k, LABELS[k] ?? k] as const);
  return [...((COLUMNS as any)[key] ?? [])];
}
export interface ReportContext { store: Store; reports: ReportService; tna?: TnaService; areas?: AreaMonitor; compliance?: import('./compliance.ts').ComplianceService; /** Shift Register, for the roster reports. */ shiftreg?: import('./shiftreg.ts').ShiftRegisterService }

/** The site's clock offset from UTC in minutes (the time & attendance setting; South African time when not set). */
export function siteOffset(store: Store, tenant: string): number {
  try { const r = store.getSetting(tenant, 'tna.rules'); if (r) { const o = Number(JSON.parse(r).tzOffsetMinutes); if (Number.isFinite(o)) return o; } } catch { /* default */ }
  return 120;
}
const zone = (off: number) => `UTC${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`;
const local = (iso: string, off: number, len = 16) => new Date(Date.parse(iso) + off * 60_000).toISOString().slice(0, len).replace('T', ' ');
const same = (a: string | undefined, b: string) => (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/** `limit` narrows a report to the terminals and people a site- or area-limited role may see. */
export function runReport(ctx: ReportContext, tenant: string, key: string, p: ReportParams = {}, now = Date.now(), limit?: { deviceIds: Set<string>; personIds: Set<string> }): ReportResult {
  const def = REPORT_DEFS[key]; if (!def || (def.group === TNA && !ctx.tna) || (def.group === SHIFT && (!ctx.shiftreg || !ctx.tna)) || (key === 'apbstatus' && !ctx.areas) || (key.startsWith('compliance') && !ctx.compliance)) throw new HttpError(404, 'unknown report');
  const { store, reports: rp } = ctx, off = siteOffset(store, tenant), filters: string[] = [];
  const has = (k: string) => def.filters.includes(k) && (p as any)[k] !== undefined && (p as any)[k] !== '';
  // a filter on the person: build one test, and say in words what was applied
  const tests: Keep[] = [];
  if (has('personKind')) { const v = p.personKind!; if (!['employee', 'contractor', 'visitor'].includes(v)) throw new HttpError(400, 'person type must be employee, contractor or visitor'); tests.push(x => x.kind === v); filters.push('Type: ' + v); }
  for (const [k, word] of [['department', 'Department'], ['company', 'Company'], ['branch', 'Branch']] as const)
    if (has(k)) { const v = String(p[k]).slice(0, 100); tests.push(x => same((x as any)[k], v)); filters.push(`${word}: ${v}`); }
  // A limited role: reports about what happened at terminals are cut down by terminal (whoever came through its doors);
  // reports about people on file are cut down to its own people.
  const picked: Keep | undefined = tests.length ? x => tests.every(t => t(x)) : undefined;
  const keep: Keep | undefined = limit ? x => limit.personIds.has(x.id) && (!picked || picked(x)) : picked;
  const devs = limit?.deviceIds;
  const idsOf = (k?: Keep) => k ? new Set(store.listPeople(tenant).filter(k).map(x => x.id)) : undefined, only = () => idsOf(keep);
  if (has('userId')) { const who = store.listPeople(tenant).find(x => x.id === p.userId); filters.push('Person: ' + (who ? `${who.firstName} ${who.lastName}`.trim() : 'removed user')); }
  if (has('deviceId')) filters.push('Terminal: ' + (store.listDevices(tenant).find(d => d.id === p.deviceId)?.name ?? p.deviceId));
  if (has('areaId')) filters.push('Area: ' + p.areaId);
  if (has('type')) filters.push('Event: ' + String(p.type).replace(/_/g, ' '));
  const days = Math.min(Math.max(Math.round(Number(p.days ?? 30)) || 30, 1), 365);
  if (def.needs === 'days') filters.push(key === 'expiry' ? `Ending within ${days} day(s)` : `No access for ${days} day(s)`);
  let from: string | undefined, to: string | undefined;
  if (def.needs === 'period') {
    from = p.from ?? new Date(now - 7 * DAY).toISOString(); to = p.to ?? new Date(now).toISOString();
    if (!isoOk(from) || !isoOk(to)) throw new HttpError(400, 'from and to must be ISO dates');
    if (Date.parse(to) < Date.parse(from)) throw new HttpError(400, 'to is before from');
  }
  let rows: any[], columns: (readonly [string, string])[], truncated = false;
  if (key.startsWith('admin.') || key.startsWith('sys.') || key.startsWith('shift.')) {
    const made = moreReports(ctx, tenant, key, { from, to, off, now, keep, devs, areaId: has('areaId') ? p.areaId : undefined, userId: has('userId') ? p.userId : undefined });
    rows = made.rows; truncated = made.truncated; columns = [...(COLUMNS as any)[key]];
  } else if (key.startsWith('tna.')) {
    const kind = key.slice(4), d1 = local(from!, off, 10), d2 = local(to!, off, 10), ids = only(), tna = ctx.tna!, set = tna.rules(tenant).timeFormat, tf = set ?? 'decimal', short = set ?? 'minutes';
    if (kind === 'timesheet') rows = tna.timesheet(tenant, d1, d2, has('userId') ? p.userId : undefined, now).filter(r => !ids || ids.has(r.personId))
      .map(r => ({ ...r, workedHours: showTime(r.workedMin, tf), normalHours: showTime(r.normalMin, tf), overtimeHours: showTime(r.overtimeMin + r.sundayMin + r.holidayMin, tf), lateMin: showTime(r.lateMin, short), earlyMin: showTime(r.earlyMin, short), status: r.status.replace(/_/g, ' '), note: r.note ?? '' }));
    else rows = tna.report(tenant, kind, d1, d2, now, { personId: has('userId') ? p.userId : undefined, only: ids });
    columns = TNA_COLS[kind].map(k => [k, (LABELS[k] ?? k).replace(/ \((h|min)\)$/, (_m, u) => ` (${TIME_UNIT[u === 'h' ? tf : short]})`)] as const);   // the heading says which way the time is shown
  } else if (key === 'transactions') {
    const r = rp.transactions(tenant, { from, to, userId: has('userId') ? p.userId : undefined, deviceId: has('deviceId') ? p.deviceId : undefined, areaId: has('areaId') ? p.areaId : undefined, groupId: p.groupId, type: has('type') ? p.type : undefined, only: idsOf(picked), devices: devs }, now);
    rows = r.rows; truncated = r.truncated; columns = [...COLUMNS.transactions];
  } else if (key === 'alarms') {
    // every alarm raised in the period, with who dealt with it and what they recorded
    rows = (store.listAlarms(tenant, { from, to }, 5000) as any[]).filter(a => (!devs || devs.has(a.deviceId)) && (!has('deviceId') || a.deviceId === p.deviceId) && (!has('areaId') || a.areaId === p.areaId))
      .map(a => ({ time: a.at, what: a.what, device: a.deviceName, area: a.areaId ?? '', name: a.personName ?? '', count: a.count, status: a.status === 'new' ? 'not yet seen' : a.status, acknowledgedBy: a.acknowledgedBy ?? '', acknowledgedAt: a.acknowledgedAt ?? '',
        resolvedBy: a.resolvedBy ?? '', resolvedAt: a.resolvedAt ?? '', issue: a.issue ?? '', notes: a.notes ?? '' }));
    truncated = rows.length >= 5000; columns = [...COLUMNS.alarms];
  } else if (key === 'apb' || key === 'apbcount') {
    // breaches as recorded at the time, with the person's details as they are now
    const people = new Map(store.listPeople(tenant).map(x => [x.id, x])), dn = new Map(store.listDevices(tenant).map(d => [d.id, d.name])), ids = idsOf(picked);
    const hits = store.eventsBetween(tenant, from!, to!).filter(e => e.type === 'antipassback' && (!devs || devs.has(e.deviceId)) && (!ids || (!!e.userId && ids.has(e.userId)))
      && (!has('userId') || e.userId === p.userId) && (!has('deviceId') || e.deviceId === p.deviceId) && (!has('areaId') || e.areaId === p.areaId));
    const who = (id?: string) => { const x = id ? people.get(id) : undefined; return { name: x ? `${x.firstName} ${x.lastName}`.trim() : '(removed person)', employeeNo: x?.employeeNo ?? '', department: x?.department ?? '' }; };
    if (key === 'apb') rows = hits.sort((a, b) => a.time < b.time ? 1 : -1).map(e => ({ time: e.time, ...who(e.userId), area: e.areaId ?? '', device: dn.get(e.deviceId) ?? e.deviceId, breach: e.direction === 'out' ? 'Double exit' : 'Double entry', reason: e.reason ?? '' }));
    else {
      const by = new Map<string, { violations: number; entries: number; exits: number; last: string }>();
      for (const e of hits) { const x = by.get(e.userId ?? '') ?? { violations: 0, entries: 0, exits: 0, last: '' }; x.violations++; e.direction === 'out' ? x.exits++ : x.entries++; if (e.time > x.last) x.last = e.time; by.set(e.userId ?? '', x); }
      rows = [...by].map(([id, x]) => ({ ...who(id || undefined), ...x })).sort((a, b) => b.violations - a.violations || a.name.localeCompare(b.name));
    }
    columns = [...COLUMNS[key]];
  } else if (key === 'apbstatus') {
    const who = store.listPeople(tenant).filter(x => (!keep || keep(x)) && (!has('userId') || x.id === p.userId) && x.status === 'active'), st = ctx.areas!.statusOfMany(tenant, who.map(x => x.id), now);
    rows = who.flatMap(x => (st.get(x.id) ?? [])
      .filter(s => (s.status !== 'unknown' || has('userId'))).map(s => ({ name: `${x.firstName} ${x.lastName}`.trim(), employeeNo: x.employeeNo ?? '', department: x.department ?? '', area: s.areaId, status: s.status, since: s.since ?? '', reader: s.reader ?? '', exempt: !!x.apbExempt })))
      .sort((a, b) => a.area.localeCompare(b.area) || a.status.localeCompare(b.status) || a.name.localeCompare(b.name));
    columns = [...COLUMNS.apbstatus];
  } else if (key === 'onsite') { rows = rp.onSite(tenant, now, 16, picked, devs); columns = [...COLUMNS.onsite]; }
  else if (key === 'headcount') { rows = rp.headcount(tenant, now, picked, devs); columns = [...COLUMNS.headcount]; }
  else if (key === 'muster') { rows = rp.muster(tenant, now, picked, devs); columns = [...COLUMNS.muster]; }
  else if (key === 'expiry') { rows = rp.upcomingExpiry(tenant, days, now, keep); columns = [...COLUMNS.expiry]; }
  else if (key === 'compliance' || key === 'compliancesummary') {
    const WORD: Record<string, string> = { valid: 'Valid', due: 'Due to expire', expired: 'Expired' }, st = has('itemStatus') ? String(p.itemStatus) : undefined, ty = has('itemType') ? String(p.itemType).toLowerCase() : undefined;
    if (st && !(st in WORD)) throw new HttpError(400, 'status must be valid, due or expired'); if (st) filters.push('Status: ' + WORD[st]); if (ty) filters.push('Item: ' + p.itemType);
    const items = ctx.compliance!.list(tenant, now).filter(i => (!keep || keep(i.person)) && (!ty || i.type.toLowerCase() === ty));
    if (key === 'compliance') rows = items.filter(i => !st || i.status === st).sort((a, b) => a.daysLeft - b.daysLeft).map(i => ({ name: `${i.person.firstName} ${i.person.lastName}`.trim(), employeeNo: i.person.employeeNo ?? '', kind: i.person.kind, company: i.person.company ?? '', branch: i.person.branch ?? '', department: i.person.department ?? '',
      item: i.type, category: i.category, ref: i.ref ?? '', issued: i.issuedAt ?? '', expires: i.expires, daysLeft: i.daysLeft, status: WORD[i.status], onExpiry: i.refuses ? 'Access refused' : 'Warning only' }));
    else { const by = new Map<string, typeof items>(); for (const i of items) { const d = i.person.department || '(no department)'; by.set(d, [...(by.get(d) ?? []), i]); }
      rows = [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([department, l]) => ({ department, people: new Set(l.map(i => i.personId)).size, items: l.length, valid: l.filter(i => i.status === 'valid').length, due: l.filter(i => i.status === 'due').length, expired: l.filter(i => i.status === 'expired').length, refused: new Set(l.filter(i => i.status === 'expired' && i.refuses).map(i => i.personId)).size })); }
    columns = [...COLUMNS[key]];
  }
  else if (key === 'inactivity') { rows = rp.inactivity(tenant, days, now, keep); columns = [...COLUMNS.inactivity]; }
  else if (key === 'devices') { rows = rp.deviceSuccess(tenant, from, to, now, devs); columns = [...COLUMNS.devices]; }
  else { rows = rp.masterfile(tenant, keep); columns = [...COLUMNS.masterfile]; }
  return { key, label: def.label, rows, columns, truncated, from, to, filters };
}


// ---------------------------------------------------------------------------------------------------------------------
// The admin, system and shift reports

const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SCREENS: Record<string, string> = { dashboard: 'Dashboard', devices: 'Devices', people: 'People', events: 'Events', sync: 'Sync', access: 'Access Register', reports: 'Reports', visitors: 'Visitors', tna: 'WFM (Time Register and Shift Register)', emap: 'E-map', alarms: 'Alarm panel' };
const RIGHT: Record<string, string> = { v: 'view', a: 'add', e: 'edit', d: 'delete' };
/** Settings shown in the System parameters report: [setting key, area, { field: label }]. Only fields named here are shown, so nothing secret can appear. */
const PARAMETERS: [string, string, Record<string, string>][] = [
  ['branding', 'General', { name: 'Company name shown' }],
  ['people.settings', 'People', { numbering: 'Employee numbering', nextNumber: 'Next employee number', defaultKind: 'Type a new person starts as', defaultStatus: 'Status a new person starts with' }],
  ['people.deleted', 'People', { keep: 'Keep the record of a deleted person', bioDays: 'Days biometric data is kept after deletion' }],
  ['access.selfLock', 'Access Register', { enabled: 'Users cannot change their own access rights' }],
  ['lifecycle.settings', 'Access Register', { inactiveDays: 'Suspend after days without activity', unusedCredentialDays: 'Suspend a card after days unused', expiredItems: 'Suspend when a certificate expires' }],
  ['alarms.settings', 'Alarms', { types: 'Events that raise an alarm' }],
  ['tna.rules', 'Time Register', { timeFormat: 'How time is shown', tzOffsetMinutes: 'Site time, minutes from UTC', overtimeMultiplier: 'Overtime rate', sundayMultiplier: 'Sunday rate', holidayMultiplier: 'Public holiday rate', overtimeMinMinutes: 'Least overtime counted (min)', overtimeRoundMinutes: 'Overtime rounded to (min)', deductAway: 'Time away during the day is not paid', creditHolidays: 'Normal hours credited on a public holiday not worked', doubleTapSeconds: 'Second tap ignored within (s)', exportApprovedOnly: 'Payroll export waits for approval' }],
  ['tna.auth', 'Time Register', { enabled: 'Timesheet authorisation in levels' }], ['tna.payscripts', 'Time Register', { enabled: 'Pay rate rules in use' }], ['tna.recognise', 'Time Register', { enabled: 'Automatic shift recognition' }], ['tna.virtual', 'Time Register', { enabled: 'Virtual clockings' }],
  ['shiftreg.settings', 'Shift Register', { minRestHours: 'Least rest between shifts (h)', maxWeeklyHours: 'Most hours in a week', maxConsecutiveDays: 'Most days in a row', maxConsecutiveNights: 'Most night shifts in a row' }],
  ['shiftreg.access', 'Shift Register', { enabled: 'Access follows the roster', mode: 'Access from the roster applies' }], ['me.settings', 'Shift Register', { enabled: 'Employee self-service' }],
  ['prereg.settings', 'Visitors', { enabled: 'Visitor pre-registration', sendWithInvite: 'Link sent with the invitation', requireBeforeCheckIn: 'Check-in waits for pre-registration' }], ['visitors.hostNotices', 'Visitors', { checkIn: 'Host told at check-in', doors: 'Host told at doors' }], ['selfenrol.settings', 'People', { enabled: 'Self-enrol' }],
  ['assistant.settings', 'AI', { enabled: 'Assistant' }], ['ai.enabled', 'AI', { enabled: 'AI connection' }], ['privacy.settings', 'Privacy', { answerDays: 'Days to answer a privacy request' }],
  ['email.settings', 'Communication', { host: 'Email server', port: 'Email server port', from: 'Emails are sent from' }], ['whatsapp.settings', 'Communication', { enabled: 'WhatsApp notices' }], ['telegram.settings', 'Communication', { enabled: 'Telegram notices' }], ['sso', 'Integration', { enabled: 'Single sign-on' }],
];

function moreReports(ctx: ReportContext, tenant: string, key: string, o: { from?: string; to?: string; off: number; now: number; keep?: Keep; devs?: Set<string>; areaId?: string; userId?: string }): { rows: any[]; truncated: boolean } {
  const { store } = ctx, admins = () => store.listAdmins(tenant) as any[], roles = (): any[] => { try { return JSON.parse(store.getSetting(tenant, 'roles') ?? '[]'); } catch { return []; } };
  const typeOf = (a: any) => a.roleId ? (roles().find(r => r.id === a.roleId)?.name ?? 'A user type that was removed') : fixedType(a.type ?? '')?.label ?? (a.role === 'admin' ? 'System admin' : a.role === 'operator' ? 'System operator' : 'System user');
  if (key === 'admin.audit') { const r = store.findAudit(tenant, { from: o.from, to: o.to }, 5000); return { truncated: r.total > r.rows.length, rows: r.rows.map(x => ({ time: x.at, user: x.actor, action: x.action, detail: String(x.detail ?? '').slice(0, 400) })) }; }
  if (key === 'admin.users') {
    let regions: any[] = []; try { regions = JSON.parse(store.getSetting(tenant, 'org') ?? '{}').regions ?? []; } catch { regions = []; }
    return { truncated: false, rows: admins().sort((a, b) => a.username.localeCompare(b.username)).map(a => ({ username: a.username, userType: typeOf(a), rank: a.role === 'admin' ? 'Administrator' : a.role === 'operator' ? 'Operator' : 'View only',
      regions: (a.regionIds ?? []).map((id: string) => regions.find(r => r.id === id)?.name ?? 'a region that was removed').join(', '), twoFactor: !!a.totpEnabled, email: a.email ?? '', locked: Number(a.lockedUntil ?? 0) > o.now, createdAt: a.createdAt,
      lastSignIn: store.findAudit(tenant, { actor: a.username, action: 'login.' }, 20).rows.find(x => x.actor === a.username && (x.action === 'login.ok' || x.action === 'login.sso'))?.at ?? '' })) };
  }
  if (key === 'admin.rights') {
    const count = (f: (a: any) => boolean) => admins().filter(f).length, rows: any[] = [], words = (r: string) => [...r].map(c => RIGHT[c]).filter(Boolean).join(', ');
    for (const [id, t] of Object.entries(TENANT_TYPES)) { const n = count(a => !a.roleId && ((a.type ?? (a.role === 'admin' ? 'admin' : a.role === 'operator' ? 'operator' : 'viewer')) === id));
      if (!t.access) rows.push({ userType: t.label, kind: 'Fixed', users: n, screen: 'Every screen', rights: t.rank === 'admin' ? 'Everything, settings and user accounts included' : t.rank === 'operator' ? 'View, add, edit and delete. No settings and no user accounts' : 'View only, and reports' });
      else for (const [k, name] of Object.entries(SCREENS)) if ((t.access as any)[k]) rows.push({ userType: t.label, kind: 'Fixed', users: n, screen: name, rights: words((t.access as any)[k]) }); }
    for (const r of roles()) { const n = count(a => a.roleId === r.id); for (const [k, name] of Object.entries(SCREENS)) if (r.access?.[k]) rows.push({ userType: r.name, kind: 'Your own', users: n, screen: name, rights: words(r.access[k]) });
      if (r.extras?.length) rows.push({ userType: r.name, kind: 'Your own', users: n, screen: 'Special rights', rights: r.extras.join(', ') }); }
    return { truncated: false, rows };
  }
  if (key === 'admin.activity') {
    const r = store.findAudit(tenant, { from: o.from, to: o.to }, 20000), by = new Map<string, any>(), type = new Map(admins().map(a => [a.username, typeOf(a)] as const));
    for (const x of r.rows) { const u = by.get(x.actor) ?? { user: x.actor, userType: type.get(x.actor) ?? (x.actor === 'system' ? 'The system itself' : ''), signIns: 0, failedSignIns: 0, changes: 0, exports: 0, days: new Set<string>(), last: '' }; by.set(x.actor, u);
      if (x.action === 'login.ok' || x.action === 'login.sso') u.signIns++; else if (x.action.startsWith('login.')) u.failedSignIns++; else if (x.action === 'report.export') u.exports++; else u.changes++;
      u.days.add(local(x.at, o.off, 10)); if (x.at > u.last) u.last = x.at; }
    return { truncated: r.total > r.rows.length, rows: [...by.values()].map(({ days, ...u }) => ({ ...u, activeDays: days.size })).sort((a, b) => b.changes + b.signIns - (a.changes + a.signIns) || a.user.localeCompare(b.user)) };
  }
  if (key === 'sys.devices') {
    const last = new Map<string, string>(); for (const e of store.eventsBetween(tenant, new Date(o.now - 30 * DAY).toISOString(), new Date(o.now).toISOString())) if (!last.has(e.deviceId) || e.time > last.get(e.deviceId)!) last.set(e.deviceId, e.time);
    return { truncated: false, rows: store.listDevices(tenant).filter(d => (!o.devs || o.devs.has(d.id)) && (!o.areaId || d.areaId === o.areaId)).sort((a, b) => a.name.localeCompare(b.name)).map(d => ({ device: d.name, vendor: d.vendor, model: d.model ?? '', host: d.host, port: d.port ?? '', site: d.siteId ?? '', area: d.areaId ?? '',
      direction: d.direction === 'in' ? 'In' : d.direction === 'out' ? 'Out' : d.direction === 'both' ? 'In and out' : 'Clock only', schedules: !!d.enforceSchedules, tna: !d.excludeFromTna, apb: !d.excludeFromApb, timeZone: d.timeZone ?? '', clockSetAt: d.clockSetAt ?? '', lastEvent: last.get(d.id) ?? '' })) };
  }
  if (key === 'sys.settings') {
    const rows: any[] = [], say = (v: unknown) => v === true ? 'yes' : v === false ? 'no' : Array.isArray(v) ? v.map(x => String(x).replace(/_/g, ' ')).join(', ') : String(v);
    for (const [k, area, fields] of PARAMETERS) { const raw = store.getSetting(tenant, k); if (raw === undefined || raw === null) continue; let v: any; try { v = JSON.parse(raw); } catch { v = raw; }
      if (v === null || typeof v !== 'object') { const only = Object.values(fields)[0]; rows.push({ area, setting: only, value: say(v === 'true' ? true : v === 'false' ? false : v) }); continue; }
      for (const [f, labelOf] of Object.entries(fields)) if (v[f] !== undefined && v[f] !== null && v[f] !== '' && typeof v[f] !== 'object' || Array.isArray(v[f])) rows.push({ area, setting: labelOf, value: say(v[f]) }); }
    rows.push({ area: 'On file', setting: 'People on file', value: String(store.listPeople(tenant).length) }, { area: 'On file', setting: 'Terminals', value: String(store.listDevices(tenant).length) }, { area: 'On file', setting: 'User accounts', value: String(admins().length) }, { area: 'On file', setting: 'Shifts', value: String(store.listShifts(tenant).length) });
    return { truncated: false, rows };
  }
  if (key === 'sys.alerts') {
    const all = store.emailLog(tenant, 5000) as any[], rows = all.filter(m => m.queuedAt && (!o.from || m.queuedAt >= o.from) && (!o.to || m.queuedAt <= o.to)).map(m => ({ time: m.queuedAt, subject: m.subject ?? '', to: Array.isArray(m.to) ? m.to.join(', ') : String(m.to ?? ''), rule: m.rule ?? '',
      status: m.sentAt ? 'Sent' : m.givenUp ? 'Not sent: given up' : 'Waiting', sentAt: m.sentAt ?? '', attempts: m.attempts ?? 0, error: m.error ?? '' }));
    return { truncated: all.length >= 5000, rows };
  }
  // the shift reports: what the published roster says, day by day
  const sr = ctx.shiftreg!, tna = ctx.tna!, d1 = local(o.from!, o.off, 10), d2 = local(o.to!, o.off, 10), people = new Map(store.listPeople(tenant).filter(x => (!o.keep || o.keep(x)) && (!o.userId || x.id === o.userId)).map(x => [x.id, x] as const));
  const shifts = new Map(tna.shifts(tenant).map(s => [s.id, s] as const)), mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const paid = (s: any) => { const span = (mins(s.end) - mins(s.start) + 1440) % 1440 || 1440, off2 = Array.isArray(s.breaks) && s.breaks.length ? s.breaks.filter((b: any) => !b.paid).reduce((n: number, b: any) => n + (Number(b.minutes) || 0), 0) : Number(s.breakMinutes) || 0; return Math.round((span - off2) / 6) / 10; };
  const dayOf = (d: string) => WEEKDAY[new Date(d + 'T00:00:00Z').getUTCDay()], who = (x: Person) => ({ name: `${x.firstName} ${x.lastName}`.trim(), employeeNo: x.employeeNo ?? '', department: x.department ?? '', branch: x.branch ?? '' });
  const leave = [...sr.leaveBetween(tenant, d1, d2)].map(([k, kind]) => { const [pid, date] = k.split('|'); return { pid, date, kind }; }).filter(l => people.has(l.pid));
  if (key === 'shift.leave') return { truncated: false, rows: leave.map(l => { const w = who(people.get(l.pid)!); return { date: l.date, day: dayOf(l.date), name: w.name, employeeNo: w.employeeNo, department: w.department, leave: l.kind, personId: l.pid }; }).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name)) };
  const lines: any[] = [];
  for (const [k, ids] of sr.liveBetween(tenant, d1, d2).shift) { const [pid, date] = k.split('|'); if (date < d1 || date > d2 || !people.has(pid)) continue;
    for (const id of ids) { const s = shifts.get(id); lines.push({ pid, date, day: dayOf(date), ...who(people.get(pid)!), shift: s?.name ?? 'A shift that was removed', start: s?.start ?? '', end: s?.end ?? '', hours: s ? paid(s) : 0 }); } }
  if (key === 'shift.roster') return { truncated: false, rows: lines.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name) || a.start.localeCompare(b.start)).map(({ pid, ...r }) => ({ ...r, personId: pid })) };
  const by = new Map<string, any>();
  for (const l of lines) { const u = by.get(l.pid) ?? { personId: l.pid, name: l.name, employeeNo: l.employeeNo, department: l.department, branch: l.branch, shifts: 0, dates: new Set<string>(), hours: 0, leaveDays: 0 }; by.set(l.pid, u); u.shifts++; u.dates.add(l.date); u.hours = Math.round((u.hours + l.hours) * 10) / 10; }
  for (const l of leave) { const w = who(people.get(l.pid)!), u = by.get(l.pid) ?? { personId: l.pid, ...w, shifts: 0, dates: new Set<string>(), hours: 0, leaveDays: 0 }; by.set(l.pid, u); u.leaveDays++; }
  return { truncated: false, rows: [...by.values()].map(({ dates, ...u }) => ({ ...u, days: dates.size })).sort((a, b) => a.name.localeCompare(b.name)) };
}

const TIME_KEYS = /^(time|since|expiresAt|firstIn|lastOut|last|acknowledgedAt|resolvedAt|createdAt|lastSignIn|clockSetAt|lastEvent|sentAt)$/;
/** Cell text for paper and email: times in the site's own time, yes/blank for true/false. */
function cells(r: ReportResult, cols: (readonly [string, string])[], off: number): string[][] {
  return r.rows.map(row => cols.map(([k]) => {
    const v = row[k];
    if (v === undefined || v === null || v === false) return '';
    if (v === true) return 'yes';
    if (TIME_KEYS.test(k) && typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v)) return local(v, off);
    return k === 'event' ? String(v).replace(/_/g, ' ') : String(v);
  }));
}
/** A report as plain text cells with times in site time: for an AI assistant or any other reader that is not a screen. */
export function reportTable(store: Store, tenant: string, r: ReportResult): { columns: string[]; rows: string[][]; zone: string } {
  const off = siteOffset(store, tenant), cols = r.columns.filter(([k]) => !['idNumber', 'passportNumber', 'dateOfBirth', 'address', 'phone', 'email', 'messaging'].includes(k));
  return { columns: cols.map(c => c[1]), rows: cells(r, cols, off), zone: zone(off) };
}
/** The lines printed under a report's title: the period, the filters, the time zone. */
export function reportSubtitle(r: ReportResult, off: number): string[] {
  const out: string[] = [];
  if (r.from && r.to) out.push(r.key.startsWith('tna.') ? `${local(r.from, off, 10)} to ${local(r.to, off, 10)}` : `${local(r.from, off)} to ${local(r.to, off)}`);
  if (r.filters.length) out.push(r.filters.join('. ') + '.');
  return out;
}
export function reportPdf(store: Store, tenant: string, r: ReportResult, now = Date.now()): Buffer {
  const off = siteOffset(store, tenant), cols = r.key === 'masterfile' && !r.custom ? r.columns.filter(([k]) => PDF_MASTERFILE.includes(k)) : r.columns;
  const shown = r.rows.length > PDF_MAX_ROWS ? { ...r, rows: r.rows.slice(0, PDF_MAX_ROWS) } : r, sub = reportSubtitle(r, off);
  sub.push(`${r.rows.length} row(s). Times are ${zone(off)}.` + (r.rows.length > PDF_MAX_ROWS || r.truncated ? ` Only the first ${Math.min(r.rows.length, PDF_MAX_ROWS)} rows are shown: use the CSV for the full list.` : '')
    + (r.key === 'masterfile' && !r.custom ? ' The CSV has every column.' : ''));
  const brand = getBranding(store, tenant);                            // the customer's own name and logo, when they have set them
  return tablePdf({ title: r.label, subtitle: sub, columns: cols.map(c => c[1]), rows: cells(shown, cols, off), sections: sections(shown), footer: `${brand.name ? brand.name + '. ' : ''}${PRODUCT}. Printed ${local(new Date(now).toISOString(), off)}`, logo: pdfLogo(brand) ?? productPdfLogo(), org: brand.name });
}
/** The report as an Excel workbook: every column, times in the site's own time, numbers kept as numbers. */
export function reportXlsx(store: Store, tenant: string, r: ReportResult, now = Date.now()): Buffer {
  r = withLevelColumns(r);                                             // printed by a reporting view: the levels are the first columns
  const off = siteOffset(store, tenant), brand = getBranding(store, tenant), text = cells(r, r.columns, off);
  const sub = [...(brand.name ? [brand.name] : []), ...reportSubtitle(r, off), `${r.rows.length} row(s). Times are ${zone(off)}.` + (r.truncated ? ' The list was cut short: narrow the period or the filters.' : ''), `Produced ${local(new Date(now).toISOString(), off)}`];
  return tableXlsx({ sheet: r.label, title: r.label, subtitle: sub, columns: r.columns.map(c => c[1]),
    rows: text.map((row, i) => row.map((v, j) => typeof r.rows[i][r.columns[j][0]] === 'number' ? r.rows[i][r.columns[j][0]] : v)) });
}
/** CSV with times in the site's own time (for emailed reports, which people open straight in a spreadsheet). */
export function reportCsvLocal(store: Store, tenant: string, r: ReportResult): string {
  r = withLevelColumns(r); const off = siteOffset(store, tenant);
  return '﻿' + [r.columns.map(c => csvCell(c[1])).join(','), ...cells(r, r.columns, off).map(row => row.map(csvCell).join(','))].join('\r\n') + '\r\n';
}
