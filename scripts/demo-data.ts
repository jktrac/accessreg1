// Builds a demonstration database: a made-up logistics company with three campuses, 100 terminals, 500 employees,
// contractors, visitors, and 90 days of transactions up to this moment, so that every screen and report has something to show.
//
//   node scripts/demo-data.ts [file]          (default: demo-data.db; an existing file is replaced)
//
// Then start the app on it:
//   ACCESSCTL_DEMO=1 ACCESSCTL_PLATFORM=supplier ACCESSCTL_SECRET_KEY=demo-data-key-not-a-secret ACCESSCTL_DB=demo-data.db ACCESSCTL_BACKUP=off node src/main.ts
//
// Everything here is invented: the people, ID numbers, phone numbers and companies are not real. The data is the same on every run
// except that it always ends "now", so run it again on the day of a demonstration to have people on site.
// The password of every user account is printed at the end. It is for demonstrations on your own computer only.
import { rmSync, existsSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { TnaService } from '../src/tna.ts';
import { ReportService } from '../src/reports.ts';
import { AreaMonitor } from '../src/areas.ts';
import { AlarmService, DEFAULT_ISSUES } from '../src/alarms.ts';
import { VisitService } from '../src/visits.ts';
import { LifecycleService } from '../src/lifecycle.ts';
import { ProfileService } from '../src/profiles.ts';
import { RoleService } from '../src/roles.ts';
import { EmapService } from '../src/emap.ts';
import { LicenceService } from '../src/licence.ts';
import { ShiftRegisterService } from '../src/shiftreg.ts';
import { SelfService } from '../src/me.ts';
import { InOutService } from '../src/inout.ts';
import { IdCardService } from '../src/idcards.ts';
import { StaffInviteService } from '../src/invites.ts';
import { PreRegService } from '../src/prereg.ts';

const FILE = process.argv[2] ?? 'demo-data.db', KEY = process.env.ACCESSCTL_SECRET_KEY || 'demo-data-key-not-a-secret', PW = process.env.DEMO_PASSWORD || 'Demo-Access-2026!';
const T = 'demo', SUP = 'supplier', DAYS = 90, OFF = 120, MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
for (const f of [FILE, FILE + '-wal', FILE + '-shm', FILE + '-journal']) if (existsSync(f)) rmSync(f);
const started = Date.now(), NOW = Date.now();

// ---- repeatable "random"
let seed = 20261213; const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1)), pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)], chance = (p: number) => rnd() < p;
const bell = (mean: number, spread: number) => mean + (rnd() + rnd() + rnd() - 1.5) * spread * 1.6;   // roughly normal
const some = <X>(xs: X[], n: number): X[] => { const c = [...xs]; for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; } return c.slice(0, n); };

// ---- site time
const localDay = (ms: number) => new Date(ms + OFF * MIN).toISOString().slice(0, 10), today = localDay(NOW);
const dayMs = (date: string) => Date.parse(date + 'T00:00:00Z') - OFF * MIN;                           // local midnight of a date, as a moment
const addDays = (date: string, n: number) => new Date(Date.parse(date + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const dow = (date: string) => new Date(date + 'T00:00:00Z').getUTCDay(), at = (date: string, minutes: number) => dayMs(date) + Math.round(minutes * MIN);
const dates = Array.from({ length: DAYS }, (_, i) => addDays(today, i - (DAYS - 1))), FIRST = dates[0];

// ---- the services, as the app wires them
const store = new Store(FILE, KEY); (store.db as any).exec('pragma synchronous=off; pragma journal_mode=memory');
const svc = new AccessService(store, { async driverFor() { throw new Error('no terminals while the demo data is built'); } } as any);
const auth = new AuthService(store); auth.isPlatform = t => t === SUP;
const tna = new TnaService(svc), reports = new ReportService(store), areas = new AreaMonitor(svc, reports), alarms = new AlarmService(svc), visits = new VisitService(svc, KEY);
const lifecycle = new LifecycleService(svc), profiles = new ProfileService(svc), roles = new RoleService(store), emaps = new EmapService(store), licence = new LicenceService(store, SUP);
const step = (what: string) => console.log(`${String(((Date.now() - started) / 1000).toFixed(1)).padStart(6)}s  ${what}`);

// =====================================================================================================================
// 1. Places and terminals: Corporate > 3 campuses > buildings > floors > areas, and exactly 100 terminals
// =====================================================================================================================
interface Campus { key: string; name: string; id: string; buildings: { name: string; floors: { name: string; areas: [string, string][] }[] }[] }
const CAMPUSES: Campus[] = [
  { key: 'CPT', name: 'Cape Town Distribution Centre', id: '', buildings: [
    { name: 'Administration Block', floors: [{ name: 'Ground Floor', areas: [['Reception', 'office'], ['Canteen', 'canteen']] }, { name: 'First Floor', areas: [['Offices', 'office'], ['Finance', 'office'], ['Server Room', 'server']] }] },
    { name: 'Warehouse A', floors: [{ name: 'Warehouse Floor', areas: [['Receiving', 'warehouse'], ['Picking', 'warehouse'], ['Dispatch', 'warehouse'], ['Cold Store', 'warehouse']] }] },
    { name: 'Warehouse B', floors: [{ name: 'Warehouse Floor', areas: [['Bulk Storage', 'warehouse'], ['Returns', 'warehouse']] }] },
    { name: 'Workshop', floors: [{ name: 'Ground Floor', areas: [['Contractor Yard', 'yard']] }] }] },
  { key: 'JHB', name: 'Johannesburg Plant', id: '', buildings: [
    { name: 'Head Office', floors: [{ name: 'Ground Floor', areas: [['Reception', 'office'], ['Canteen', 'canteen']] }, { name: 'First Floor', areas: [['Offices', 'office'], ['HR', 'office']] }, { name: 'Second Floor', areas: [['Executive Suite', 'office'], ['Server Room', 'server']] }] },
    { name: 'Production Hall', floors: [{ name: 'Factory Floor', areas: [['Assembly', 'warehouse'], ['Packing', 'warehouse'], ['Quality Lab', 'warehouse']] }] },
    { name: 'Stores', floors: [{ name: 'Ground Floor', areas: [['Raw Materials', 'warehouse'], ['Finished Goods', 'warehouse']] }] },
    { name: 'Maintenance Depot', floors: [{ name: 'Ground Floor', areas: [['Contractor Yard', 'yard']] }] }] },
  { key: 'DBN', name: 'Durban Port Depot', id: '', buildings: [
    { name: 'Depot Office', floors: [{ name: 'Ground Floor', areas: [['Reception', 'office'], ['Canteen', 'canteen'], ['Offices', 'office']] }, { name: 'First Floor', areas: [['Customs Desk', 'office'], ['Server Room', 'server']] }] },
    { name: 'Container Shed', floors: [{ name: 'Shed Floor', areas: [['Inbound Bay', 'warehouse'], ['Outbound Bay', 'warehouse'], ['Bonded Store', 'warehouse']] }] },
    { name: 'Cross Dock', floors: [{ name: 'Dock Floor', areas: [['Sorting', 'warehouse'], ['Loading', 'warehouse'], ['Hazmat Store', 'warehouse']] }] },
    { name: 'Gatehouse Annex', floors: [{ name: 'Ground Floor', areas: [['Contractor Yard', 'yard']] }] }] },
];
interface Dev { id: string; area: string; dir?: 'in' | 'out'; kind: string }
const devs: Dev[] = [], areaKind = new Map<string, string>(), areasOf = new Map<string, string[]>(), floorOf = new Map<string, string>(); let ip = 10;
const addDev = (id: string, name: string, area: string, dir: 'in' | 'out' | undefined, kind: string, extra: object = {}) => {
  svc.addDevice(T, { id, name, vendor: 'simulator', model: kind === 'clock' ? 'Time clock (simulated)' : 'Face terminal (simulated)', host: `10.${20 + Math.floor(ip / 250)}.0.${ip++ % 250 + 2}`, areaId: area, direction: dir, ...extra } as any, 'demo-data');
  devs.push({ id, area, dir, kind });
};
for (const c of CAMPUSES) {
  c.id = svc.savePlace(T, { type: 'campus', name: c.name }, 'demo-data').id; const site = `${c.key} Site`; areaKind.set(site, 'site'); areasOf.set(c.key, [site]);
  for (const [n, dir, label] of [[1, 'in', 'Main gate turnstile 1 (in)'], [2, 'in', 'Main gate turnstile 2 (in)'], [3, 'out', 'Main gate turnstile 3 (out)'], [4, 'out', 'Main gate turnstile 4 (out)'], [5, 'in', 'Vehicle gate (in)'], [6, 'out', 'Vehicle gate (out)']] as const)
    addDev(`${c.key.toLowerCase()}-gate-${n}`, `${c.key} ${label}`, site, dir, n > 4 ? 'gate' : 'turnstile');
  svc.placeArea(T, site, c.id, 'demo-data');
  for (const b of c.buildings) {
    const bid = svc.savePlace(T, { type: 'building', name: b.name, parentId: c.id }, 'demo-data').id;
    for (const f of b.floors) {
      const fid = svc.savePlace(T, { type: 'floor', name: f.name, parentId: bid }, 'demo-data').id;
      for (const [short, kind] of f.areas) {
        const area = `${c.key} ${short}`, slug = `${c.key}-${short}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'); areaKind.set(area, kind); areasOf.get(c.key)!.push(area); floorOf.set(area, fid);
        // doors inside a building do not count as clocking in or out
        addDev(`${slug}-in`, `${area} door (in)`, area, 'in', 'door', { excludeFromTna: true }); addDev(`${slug}-out`, `${area} door (out)`, area, 'out', 'door', { excludeFromTna: true });
        svc.placeArea(T, area, fid, 'demo-data');
      }
    }
  }
}
// time clocks: readers with no direction, which is what makes a reader a time and attendance clock
for (const [key, n] of [['CPT', 4], ['JHB', 3], ['DBN', 3]] as const) for (let i = 1; i <= n; i++) addDev(`${key.toLowerCase()}-clock-${i}`, `${key} Time clock ${i}`, `${key} Site`, undefined, 'clock');
if (devs.length !== 100) throw new Error(`expected 100 terminals, made ${devs.length}`);
const devOf = (area: string, dir: 'in' | 'out') => pick(devs.filter(d => d.area === area && d.dir === dir)), clockOf = (key: string) => pick(devs.filter(d => d.kind === 'clock' && d.area === `${key} Site`));
step(`3 campuses, ${[...areaKind.keys()].length} areas, ${devs.length} terminals`);

// =====================================================================================================================
// 2. Public holidays, schedules (access time zones), access groups and access profiles
// =====================================================================================================================
for (const y of new Set([Number(FIRST.slice(0, 4)), Number(today.slice(0, 4)), Number(today.slice(0, 4)) + 1])) svc.holidays.loadPreset(T, 'ZA', y, 'demo-data');
svc.holidays.save(T, { date: `${FIRST.slice(0, 4)}-07-18`, name: 'Company Founders\' Day', yearly: true, access: false }, 'demo-data');
const isHoliday = (d: string) => svc.holidays.is(T, d, 'tna');
const W = (days: number[], start: string, end: string) => ({ days, start, end }), MF = [1, 2, 3, 4, 5], MS = [1, 2, 3, 4, 5, 6], ALL = [0, 1, 2, 3, 4, 5, 6];
const SCH = {
  office: svc.saveSchedule(T, { name: 'Office hours', windows: [W(MF, '06:30', '18:30')], onHoliday: 'closed' }, 'demo-data'),
  officeLate: svc.saveSchedule(T, { name: 'Office hours, extended', windows: [W(MF, '06:00', '21:00'), W([6], '07:00', '14:00')], onHoliday: 'bands', holidayWindows: [{ start: '08:00', end: '13:00' }] }, 'demo-data'),
  day: svc.saveSchedule(T, { name: 'Day shift', windows: [W(MS, '05:30', '14:45')] }, 'demo-data'),
  afternoon: svc.saveSchedule(T, { name: 'Afternoon shift', windows: [W(MS, '13:30', '22:45')] }, 'demo-data'),
  night: svc.saveSchedule(T, { name: 'Night shift (past midnight)', windows: [W([0, 1, 2, 3, 4], '21:30', '06:45')] }, 'demo-data'),
  canteen: svc.saveSchedule(T, { name: 'Canteen meal times', windows: [W(ALL, '05:30', '07:30'), W(ALL, '09:45', '10:30'), W(ALL, '11:30', '14:30'), W(ALL, '17:30', '19:30'), W(ALL, '23:30', '01:30')] }, 'demo-data'),
  cleaners: svc.saveSchedule(T, { name: 'Cleaners (split shift)', windows: [W(MS, '04:30', '08:30'), W(MS, '16:30', '20:30')], onHoliday: 'closed' }, 'demo-data'),
  contractors: svc.saveSchedule(T, { name: 'Contractors', windows: [W(MF, '06:30', '17:30'), W([6], '07:30', '13:30')], onHoliday: 'closed', holidays: [addDays(today, 12), addDays(today, 13)] }, 'demo-data'),
  visitors: svc.saveSchedule(T, { name: 'Visitor hours', windows: [W(MF, '07:30', '17:30')], onHoliday: 'closed' }, 'demo-data'),
};
const G: Record<string, string> = {}, PR: Record<string, string> = {};
const grp = (key: string, name: string, input: object) => { G[key] = svc.saveGroup(T, { name, ...input } as any, 'demo-data').id; };
for (const c of CAMPUSES) {
  const k = c.key, list = areasOf.get(k)!, of = (kind: string) => list.filter(a => areaKind.get(a) === kind);
  grp(`${k}.perimeter`, `${k} Perimeter`, { areaIds: of('site') });                                       // no schedule: the gate is open to staff at any hour
  grp(`${k}.offices`, `${k} Offices`, { areaIds: of('office'), scheduleId: SCH.office.id });
  grp(`${k}.officesLate`, `${k} Offices, extended hours`, { areaIds: of('office'), scheduleId: SCH.officeLate.id });
  grp(`${k}.whDay`, `${k} Operations, day shift`, { areaIds: of('warehouse'), scheduleId: SCH.day.id });
  grp(`${k}.whAfternoon`, `${k} Operations, afternoon shift`, { areaIds: of('warehouse'), scheduleId: SCH.afternoon.id });
  grp(`${k}.whNight`, `${k} Operations, night shift`, { areaIds: of('warehouse'), scheduleId: SCH.night.id });
  grp(`${k}.canteen`, `${k} Canteen`, { areaIds: of('canteen'), scheduleId: SCH.canteen.id });
  grp(`${k}.server`, `${k} Server room`, { areaIds: of('server') });
  grp(`${k}.yard`, `${k} Contractors`, { areaIds: of('yard'), scheduleId: SCH.contractors.id });
  grp(`${k}.all`, `${k} Whole campus`, { placeIds: [c.id] });                                             // picked at campus level: every area under it, also ones added later
  grp(`${k}.cleaning`, `${k} Cleaning`, { placeIds: [c.id], scheduleId: SCH.cleaners.id });
  const prof = (key: string, name: string, groups: string[]) => { PR[`${k}.${key}`] = svc.saveProfile(T, { name: `${k} ${name}`, groupIds: groups.map(g => G[`${k}.${g}`]) }, 'demo-data').id; };
  prof('office', 'Office staff', ['perimeter', 'offices', 'canteen']); prof('officeLate', 'Office staff, extended hours', ['perimeter', 'officesLate', 'canteen']);
  prof('day', 'Operations, day shift', ['perimeter', 'whDay', 'canteen']); prof('afternoon', 'Operations, afternoon shift', ['perimeter', 'whAfternoon', 'canteen']); prof('night', 'Operations, night shift', ['perimeter', 'whNight', 'canteen']);
  prof('it', 'IT', ['perimeter', 'officesLate', 'canteen', 'server']); prof('security', 'Security', ['all']); prof('cleaner', 'Cleaners', ['perimeter', 'cleaning']); prof('contractor', 'Contractors', ['perimeter', 'yard', 'canteen']);
}
G.visitors = svc.saveGroup(T, { name: 'Visitors', areaIds: CAMPUSES.flatMap(c => [`${c.key} Site`, `${c.key} Reception`]), scheduleId: SCH.visitors.id }, 'demo-data').id; visits.setVisitorGroup(T, G.visitors, 'demo-data');
PR.management = svc.saveProfile(T, { name: 'Management (all campuses)', groupIds: CAMPUSES.map(c => G[`${c.key}.all`]) }, 'demo-data').id;
svc.cloneProfile(T, PR['CPT.office'], 'CPT Office staff (copy for interns)', 'demo-data');
step(`${svc.holidays.list(T).length} public holidays, ${Object.keys(SCH).length} schedules, ${Object.keys(G).length} access groups, ${svc.listProfiles(T).length} access profiles`);

// =====================================================================================================================
// 3. Time and attendance shifts and pay rules; area rules
// =====================================================================================================================
tna.setRules(T, { ...tna.rules(T), payHolidayNotWorked: true, nightFrom: '22:00', nightTo: '06:00', nightRate: 0.15 }, 'demo-data');   // a night shift allowance with its own hours
const shift = (name: string, start: string, end: string, days: number[], breakMinutes = 60) => tna.saveShift(T, { name, start, end, days, breakMinutes, graceLateMinutes: 5, graceEarlyMinutes: 5,
  breaks: breakMinutes >= 60 ? [{ name: 'Morning tea', minutes: 15, paid: true }, { name: 'Lunch', minutes: breakMinutes, paid: false }, { name: 'Afternoon tea', minutes: 15, paid: true }] : breakMinutes ? [{ name: 'Tea', minutes: 15, paid: true }, { name: 'Meal', minutes: breakMinutes, paid: false }] : [] } as any, 'demo-data').id;   // paid tea breaks stay in the hours, the unpaid meal comes off
const SH = { office: shift('Office 08:00-17:00', '08:00', '17:00', MF), day: shift('Day 06:00-14:00', '06:00', '14:00', MS, 30), afternoon: shift('Afternoon 14:00-22:00', '14:00', '22:00', MS, 30), night: shift('Night 22:00-06:00', '22:00', '06:00', [0, 1, 2, 3, 4], 30),
  security: shift('Security 06:00-18:00', '06:00', '18:00', ALL, 60), cleaner: shift('Cleaners 05:00-08:00', '05:00', '08:00', MS, 0), contractor: shift('Contractors 07:00-16:30', '07:00', '16:30', MF, 30) };
for (const c of CAMPUSES) { areas.setRule(T, `${c.key} Site`, { antiPassback: true, forgetHours: 16 }, 'demo-data'); areas.setRule(T, `${c.key} Server Room`, { antiPassback: false, maxOccupancy: 4 }, 'demo-data'); areas.setRule(T, `${c.key} Canteen`, { antiPassback: false, maxOccupancy: 120 }, 'demo-data'); }
svc.setDeletedPolicy(T, { keepRecords: true, bioDays: 30 }, 'demo-data');

// =====================================================================================================================
// 4. People: 500 employees and 60 contractors, with full details
// =====================================================================================================================
const FIRST_M = ['Sipho', 'Thabo', 'Johan', 'Pieter', 'Mandla', 'Bongani', 'Kagiso', 'Lwazi', 'Ahmed', 'Rajesh', 'David', 'Michael', 'Andile', 'Sibusiso', 'Tshepo', 'Willem', 'Riaan', 'Yusuf', 'Kyle', 'Jason', 'Themba', 'Vusi', 'Neo', 'Lerato', 'Craig', 'Ruan', 'Dumisani', 'Xolani', 'Imran', 'Marco', 'Gift', 'Blessing', 'Sizwe', 'Francois', 'Hendrik', 'Mpho', 'Tebogo', 'Zolani', 'Ashwin', 'Brandon'];
const FIRST_F = ['Thandi', 'Nomsa', 'Lindiwe', 'Zanele', 'Ayanda', 'Palesa', 'Naledi', 'Fatima', 'Priya', 'Anele', 'Sarah', 'Michelle', 'Busisiwe', 'Nokuthula', 'Refilwe', 'Annelie', 'Marlene', 'Aisha', 'Megan', 'Chantal', 'Khanyisile', 'Nomvula', 'Dineo', 'Karabo', 'Nicole', 'Elmarie', 'Thandeka', 'Zinhle', 'Shanaaz', 'Bianca', 'Precious', 'Nosipho', 'Mbali', 'Carla', 'Liezel', 'Boitumelo', 'Kelebogile', 'Nandi', 'Verushka', 'Tracey'];
const LAST = ['Nkosi', 'Dlamini', 'Mokoena', 'Khumalo', 'Ndlovu', 'Botha', 'van der Merwe', 'Naidoo', 'Pillay', 'Mahlangu', 'Zulu', 'Sithole', 'Mthembu', 'Molefe', 'Jacobs', 'Williams', 'Adams', 'Petersen', 'du Plessis', 'Venter', 'Coetzee', 'Smith', 'Govender', 'Moodley', 'Mabaso', 'Ngcobo', 'Cele', 'Mkhize', 'Radebe', 'Tshabalala', 'Maseko', 'Baloyi', 'Chauke', 'Mathebula', 'Hendricks', 'Davids', 'Fourie', 'Pretorius', 'Steyn', 'Nel', 'Meyer', 'Khoza', 'Shabalala', 'Buthelezi', 'Gumede', 'Ntuli', 'Majola', 'Sibiya', 'Isaacs', 'Abrahams', 'Singh', 'Reddy', 'Patel', 'Mofokeng', 'Motaung', 'Sebego', 'Phiri', 'Banda', 'Swanepoel', 'Erasmus'];
const CONTRACTORS = ['Bidvest Facilities (demo)', 'Khanya Electrical CC', 'Cape Forklift Services', 'Umoya Air Conditioning', 'SafeGuard Fire Systems', 'Rand Racking & Shelving'];
type Pattern = 'office' | 'day' | 'afternoon' | 'night' | 'security' | 'cleaner' | 'contractor' | 'rotating';
interface Emp { id: string; no: string; name: string; campus: string; area: string; pattern: Pattern; card: string; pin: boolean; from: string; until: string; leave: [string, string][]; rotate?: number; /** Clocks in and out at a time clock, both ways, every day. */ clocks: boolean; dept: string; lastUse: number; quirk: number; kind: 'employee' | 'contractor' }
const emps: Emp[] = []; const usedNames = new Set<string>();
const ROLES: [string, Pattern, string, string[], number][] = [   // department, pattern, area kind, positions, share of 500
  ['Warehouse', 'day', 'warehouse', ['Picker', 'Packer', 'Forklift Driver', 'Team Leader', 'Stock Controller'], 120], ['Warehouse', 'afternoon', 'warehouse', ['Picker', 'Packer', 'Forklift Driver', 'Team Leader'], 80], ['Warehouse', 'night', 'warehouse', ['Picker', 'Reach Truck Driver', 'Shift Supervisor'], 50],
  ['Operations', 'rotating', 'warehouse', ['Machine Operator', 'Line Supervisor', 'Dispatcher'], 40], ['Operations', 'office', 'office', ['Planner', 'Operations Manager', 'Scheduler', 'Customer Liaison'], 45],
  ['Finance', 'office', 'office', ['Accountant', 'Creditors Clerk', 'Debtors Clerk', 'Financial Manager'], 30], ['Human Resources', 'office', 'office', ['HR Officer', 'Payroll Administrator', 'Recruiter', 'HR Manager'], 20],
  ['Sales', 'office', 'office', ['Account Manager', 'Sales Administrator', 'Key Account Executive'], 30], ['Information Technology', 'office', 'office', ['Systems Administrator', 'Support Technician', 'Developer', 'IT Manager'], 15],
  ['Management', 'office', 'office', ['General Manager', 'Regional Manager', 'Director'], 10], ['Security', 'security', 'site', ['Security Officer', 'Control Room Operator', 'Security Supervisor'], 30],
  ['Cleaning', 'cleaner', 'office', ['Cleaner', 'Cleaning Supervisor'], 20], ['Quality', 'day', 'warehouse', ['Quality Inspector', 'Lab Technician'], 10],
];
const share = [0.42, 0.34, 0.24]; let seq = 0;
const DIVISION: Record<string, string> = { Warehouse: 'Supply Chain', Operations: 'Supply Chain', Quality: 'Supply Chain', Finance: 'Corporate Services', 'Human Resources': 'Corporate Services', 'Information Technology': 'Corporate Services', Management: 'Corporate Services', Sales: 'Commercial' };
const makePerson = (dept: string, pattern: Pattern, kind: string, position: string, isContractor = false) => {
  seq++; const female = chance(0.42); let first = '', last = ''; do { first = pick(female ? FIRST_F : FIRST_M); last = pick(LAST); } while (usedNames.has(first + last)); usedNames.add(first + last);
  const r = rnd(), ci = r < share[0] ? 0 : r < share[0] + share[1] ? 1 : 2, c = CAMPUSES[ci], list = areasOf.get(c.key)!.filter(a => areaKind.get(a) === (isContractor ? 'yard' : kind)), area = kind === 'site' ? `${c.key} Site` : pick(list);
  const dob = `${int(1964, 2003)}-${String(int(1, 12)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`, no = isContractor ? `C${String(seq - 500).padStart(4, '0')}` : `E${String(seq).padStart(4, '0')}`, card = String(4_000_000 + seq * 37);
  const dig = dept === 'Information Technology', profile = isContractor ? `${c.key}.contractor` : dept === 'Management' ? 'management' : pattern === 'office' ? (dig ? `${c.key}.it` : chance(0.2) ? `${c.key}.officeLate` : `${c.key}.office`) : pattern === 'security' ? `${c.key}.security` : pattern === 'cleaner' ? `${c.key}.cleaner` : `${c.key}.${pattern === 'rotating' ? 'day' : pattern}`;
  const company = isContractor ? pick(CONTRACTORS) : 'Demo Logistics (Pty) Ltd', email = `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, '') + (isContractor ? '@contractor.example' : '@demo-logistics.example'), phone = `+27 ${pick(['82', '83', '72', '76', '61'])} 555 ${String(1000 + seq).slice(-4)}`;
  const p = svc.savePerson(T, { kind: isContractor ? 'contractor' : 'employee', firstName: first, lastName: last, employeeNo: no, title: female ? pick(['Ms', 'Mrs', 'Dr']) : pick(['Mr', 'Mr', 'Dr']), gender: female ? 'F' : 'M', dateOfBirth: dob,
    idNumber: dob.slice(2).replace(/-/g, '') + String(int(1000, 9999)) + '08' + int(0, 9), nationality: chance(0.93) ? 'South African' : pick(['Zimbabwean', 'Mozambican', 'Malawian', 'Basotho']), email, phone, company, branch: c.name, department: dept, division: DIVISION[dept] ?? 'Facilities', workGroup: ['day', 'afternoon', 'night', 'rotating'].includes(pattern) ? `${pattern[0].toUpperCase()}${pattern.slice(1)} shift team ${'AB'[seq % 2]}` : undefined, position, occupation: position,
    costCentre: `${c.key}-${dept.slice(0, 3).toUpperCase()}`, address: `${int(1, 240)} ${pick(['Main', 'Voortrekker', 'Church', 'Station', 'Long', 'Jan Smuts', 'Nelson Mandela', 'Oak', 'Protea'])} ${pick(['Road', 'Street', 'Avenue'])}, ${['Cape Town', 'Johannesburg', 'Durban'][ci]}`,
    skills: pattern === 'office' ? undefined : some(['Forklift licence', 'First aid level 1', 'Fire marshal', 'Hazmat handling', 'Reach truck licence', 'PSIRA grade C'], int(0, 2)), payRate: isContractor ? undefined : int(45, 320), mealCode: chance(0.5) ? pick(['STD', 'HAL', 'VEG']) : undefined,
    tna: pattern !== 'rotating', shiftId: SH[pattern === 'rotating' ? 'day' : pattern], whatsappOptIn: chance(0.3), messaging: chance(0.35) ? [{ app: 'whatsapp', handle: phone }, ...(chance(0.3) ? [{ app: 'telegram', handle: '@' + first.toLowerCase() + seq }] : [])] : undefined,
    notes: chance(0.05) ? 'Demo record. All details are invented.' : undefined } as any, 'demo-data');
  svc.setPersonProfile(T, p.id, PR[profile], 'demo-data'); svc.addCredential(T, p.id, { type: 'card', value: card }, 'demo-data');
  const pin = chance(0.3); if (pin) svc.addCredential(T, p.id, { type: 'pin', value: String(int(100000, 999999)) }, 'demo-data');
  const e: Emp = { id: p.id, no, name: `${first} ${last}`, campus: c.key, area, pattern, card, pin, clocks: chance(0.4), dept, from: FIRST, until: '9999-12-31', leave: [], lastUse: 0, quirk: rnd(), kind: isContractor ? 'contractor' : 'employee' }; emps.push(e); return e;
};
store.tx(() => { for (const [dept, pattern, kind, positions, n] of ROLES) for (let i = 0; i < n; i++) makePerson(dept, pattern, kind, positions[i === 0 ? positions.length - 1 : i % positions.length]); });
if (emps.length !== 500) throw new Error(`expected 500 employees, made ${emps.length}`);
store.tx(() => { for (let i = 0; i < 60; i++) makePerson('Contractors', 'contractor', 'yard', pick(['Electrician', 'Forklift Technician', 'Air Conditioning Technician', 'Fire Systems Technician', 'Racking Installer', 'Site Supervisor']), true); });
const staff = emps.filter(e => e.kind === 'employee'), contractors = emps.filter(e => e.kind === 'contractor');
const patch = (id: string, change: object) => { const p = store.getPerson(T, id)!; store.savePerson({ ...p, ...change } as any); };
store.tx(() => { for (const e of emps) patch(e.id, { activeBase: new Date(dayMs(FIRST)).toISOString() }); });   // they have been here since before the 90 days began
step(`${staff.length} employees and ${contractors.length} contractors`);

// ---- the special cases, so every status and every report has examples
const pool = some(staff.filter(e => e.pattern !== 'security' && e.pattern !== 'rotating'), 150); let pi = 0; const take = (n: number) => pool.slice(pi, pi += n);
const joiners = take(15), leavers = take(12), stoppedLong = take(12), handSuspended = take(8), blocked = take(5), onLeaveNow = take(10), leavePast = take(18), leaveNext = take(8), spareCard = take(15), exempt = take(6), quiet = take(10), rotating = staff.filter(e => e.pattern === 'rotating');
for (const e of joiners) e.from = dates[int(20, 80)];                                                  // joined during the period
for (const e of leavers) e.until = dates[int(15, 75)];                                                 // left: deleted, record kept
for (const e of stoppedLong) e.until = dates[int(5, 22)];                                              // just stopped coming: suspended automatically for no activity
for (const e of handSuspended) e.until = dates[int(40, 85)];
for (const e of quiet) e.until = dates[DAYS - 1 - int(32, 55)];                                      // no activity for a month or more, not yet long enough to be suspended: the inactive users report
for (const e of blocked) e.until = dates[int(30, 70)];
for (const e of onLeaveNow) e.leave.push([addDays(today, -int(1, 8)), addDays(today, int(1, 9))]);
for (const e of leavePast) { const s = int(8, 70); e.leave.push([dates[s], dates[Math.min(DAYS - 3, s + int(2, 12))]]); }
for (const e of leaveNext) e.leave.push([addDays(today, int(3, 20)), addDays(today, int(21, 35))]);
rotating.forEach((e, i) => { e.rotate = i % 3; });
// contractors: some whose access has ended, some ending soon, the rest later; with permits
contractors.forEach((e, i) => { const days = i < 8 ? -int(3, 40) : i < 24 ? int(2, 28) : int(40, 300); if (days < 0) e.until = addDays(today, days);
  patch(e.id, { expiresAt: new Date(at(addDays(today, days), 17 * 60)).toISOString(), activeFrom: new Date(dayMs(FIRST)).toISOString(),
    permits: [{ type: 'Site induction', expiresAt: addDays(today, int(-20, 200)) }, ...(chance(0.6) ? [{ type: pick(['Working at heights', 'Hot work permit', 'Electrical wireman\'s licence', 'Medical fitness']), expiresAt: addDays(today, int(-10, 150)) }] : [])] }); });
// hosts: people who may receive visitors
const hosts = some(staff.filter(e => e.pattern === 'office' && !pool.includes(e)), 30); store.tx(() => { for (const h of hosts) svc.savePerson(T, { ...store.getPerson(T, h.id)!, canHost: true } as any, 'demo-data'); });
for (const e of exempt) patch(e.id, { apbExempt: true }); for (const e of some(staff, 4)) patch(e.id, { neverAutoSuspend: true });

// =====================================================================================================================
// 5. Ninety days of transactions
// =====================================================================================================================
const counters = new Map<string, number>(); let nEvents = 0; const rows: any[] = [];
const emit = (ms: number, dev: Dev, type: string, e: Emp | undefined, extra: object = {}) => {
  if (ms > NOW) return false; const n = (counters.get(dev.id) ?? 0) + 1; counters.set(dev.id, n);
  rows.push({ deviceId: dev.id, deviceEventId: String(n), time: new Date(ms).toISOString(), type, userId: e?.id, areaId: dev.area, direction: dev.dir, credentialType: e ? (e.pin && chance(0.15) ? 'pin' : 'card') : 'card', ...extra });
  if (e && type === 'access_granted' && rows[rows.length - 1].credentialType === 'card') e.lastUse = Math.max(e.lastUse, ms); nEvents++; return true;
};
let saved = 0;
const flush = () => { rows.sort((a, b) => a.time < b.time ? -1 : 1); store.tx(() => { for (const r of rows) store.saveEvent(T, r, new Date(Math.min(Date.now(), Date.parse(r.time) + (++saved % 400 === 0 ? 47 * 60_000 : 2000)))); }); /* arrives two seconds after it happened; now and then 47 minutes late, as after a site was offline */ rows.length = 0; };
const present = (e: Emp, d: string) => d >= e.from && d <= e.until && !e.leave.some(([a, b]) => d >= a && d <= b);
/** One working day: through the gate, the time clock, the work area, perhaps the canteen, and out again. Times are minutes from local midnight; out may be past 1440. */
const workDay = (e: Emp, d: string, inMin: number, outMin: number, o: { noOut?: boolean; noIn?: boolean; lunch?: boolean } = {}) => {
  const site = `${e.campus} Site`, inside = e.area !== site;
  if (!o.noIn) { emit(at(d, inMin), devOf(site, 'in'), 'access_granted', e); if (e.clocks) emit(at(d, inMin + int(1, 3)), clockOf(e.campus), 'access_granted', e); }
  if (inside) emit(at(d, inMin + int(3, 9)), devOf(e.area, 'in'), 'access_granted', e);
  if (o.lunch && outMin - inMin > 300) { const l = inMin + (outMin - inMin) / 2 + int(-25, 25), can = `${e.campus} Canteen`, eat = int(18, 40);
    if (inside) emit(at(d, l), devOf(e.area, 'out'), 'access_granted', e); emit(at(d, l + 3), devOf(can, 'in'), 'access_granted', e); emit(at(d, l + 3 + eat), devOf(can, 'out'), 'access_granted', e); if (inside) emit(at(d, l + 7 + eat), devOf(e.area, 'in'), 'access_granted', e); }
  if (o.noOut || at(d, outMin) > NOW) return;                                                             // still inside: this is who the on-site and muster lists show
  if (inside) emit(at(d, outMin - int(3, 8)), devOf(e.area, 'out'), 'access_granted', e);
  if (e.clocks && !o.noIn) emit(at(d, outMin - 1), clockOf(e.campus), 'access_granted', e);
  emit(at(d, outMin), devOf(site, 'out'), 'access_granted', e);
};
const SHIFT_TIMES: Record<string, [number, number]> = { office: [8 * 60, 17 * 60], day: [6 * 60, 14 * 60], afternoon: [14 * 60, 22 * 60], night: [22 * 60, 30 * 60], contractor: [7 * 60, 16.5 * 60] };
const todayIndex = DAYS - 1, nowMin = (NOW - dayMs(today)) / MIN;
for (let di = 0; di < DAYS; di++) {
  const d = dates[di], w = dow(d), hol = isHoliday(d), week = Math.floor(di / 7);
  for (const e of emps) {
    if (!present(e, d)) continue;
    let pat: string = e.pattern; if (pat === 'rotating') pat = ['day', 'afternoon', 'night'][(e.rotate! + week) % 3];
    if (pat === 'security') {                                                                              // four days on, four off, day or night, weekends and holidays included
      const cyc = (di + Math.floor(e.quirk * 8)) % 8; if (cyc >= 4) continue; const nightGuard = e.quirk > 0.5;
      workDay(e, d, bell(nightGuard ? 17 * 60 + 50 : 5 * 60 + 50, 6), bell(nightGuard ? 30 * 60 + 5 : 18 * 60 + 5, 8), { lunch: chance(0.5) }); continue;
    }
    if (pat === 'cleaner') { if (w === 0 || hol) continue; if (chance(0.04)) continue; workDay(e, d, bell(4 * 60 + 55, 6), bell(8 * 60 + 3, 6)); if (chance(0.8)) workDay(e, d, bell(16 * 60 + 58, 6), bell(20 * 60 + 2, 6)); continue; }
    const works = pat === 'office' || pat === 'contractor' ? w >= 1 && w <= 5 : pat === 'night' ? w <= 4 : w >= 1 && w <= 6;
    const [s, f] = SHIFT_TIMES[pat];
    if (!works || hol) {                                                                                    // rest days and public holidays: a few come in anyway, which is Sunday and holiday pay
      if (pat === 'contractor' || !chance(hol ? (pat === 'office' ? 0.04 : 0.3) : w === 0 ? 0.03 : 0.06)) continue;
      workDay(e, d, bell(s + 30, 20), bell(s + int(240, 420), 20), { lunch: chance(0.3) }); continue;
    }
    if (pat === 'contractor' && chance(0.3)) continue;                                                      // contractors are not on site every day
    const habit = e.quirk, r = rnd();
    if (r < 0.035 + (habit > 0.93 ? 0.08 : 0)) continue;                                                    // absent
    let inMin = bell(s - 9, 9), outMin = bell(f + 6, 9); const o: { noOut?: boolean; noIn?: boolean; lunch?: boolean } = { lunch: chance(0.45) };
    if (r < 0.12 + (habit < 0.08 ? 0.25 : 0)) inMin = s + int(7, 55);                                       // late (a few people are habitually late)
    else if (r < 0.17) outMin = f - int(12, 95);                                                            // early departure
    else if (r < 0.28) outMin = f + int(35, 190);                                                           // overtime
    else if (r < 0.30) o.noOut = true;                                                                      // forgot to clock out
    else if (r < 0.31) o.noIn = true;                                                                       // no clock-in at the gate
    workDay(e, d, inMin, outMin, o);
  }
  // ---- today, around now: enough people on site for the live lists, whatever day and hour this is run
  if (di === todayIndex) for (const e of some(emps.filter(x => present(x, d)), 90)) { const mins = Math.max(1, nowMin - int(15, 300)); if (!rows.some(r => r.userId === e.id && r.time >= new Date(dayMs(d)).toISOString())) workDay(e, d, mins, nowMin + 600, { lunch: false }); }
  // ---- things that go wrong at the doors
  const gates = devs.filter(x => x.kind === 'turnstile' || x.kind === 'gate'), doorsIn = devs.filter(x => x.kind === 'door' && x.dir === 'in'), around = emps.filter(x => present(x, d));
  for (let i = int(1, 4); i > 0; i--) emit(at(d, int(300, 1300)), pick(gates), 'access_denied', undefined, { reason: 'unknown card', cardNumber: String(int(7_000_000, 7_999_999)) });
  for (let i = int(1, 3); i > 0; i--) { const e = pick(around.filter(x => x.pattern === 'office')); emit(at(d, int(19 * 60 + 10, 23 * 60)), devOf(e.area, 'in'), 'access_denied', e, { reason: 'outside schedule or group' }); }
  for (let i = int(0, 2); i > 0; i--) { const e = pick(around.filter(x => x.pattern !== 'security')); emit(at(d, int(8 * 60, 16 * 60)), devOf(`${e.campus} Server Room`, 'in'), 'access_denied', e, { reason: 'outside schedule or group' }); }
  for (const e of contractors.filter(x => x.until < d && chance(0.12))) emit(at(d, int(6 * 60 + 30, 9 * 60)), devOf(`${e.campus} Site`, 'in'), 'access_denied', e, { reason: 'blocked or expired' });
  for (const e of [...handSuspended, ...stoppedLong.slice(0, 2)].filter(x => x.until < d && chance(0.07))) emit(at(d, int(6 * 60, 9 * 60)), devOf(`${e.campus} Site`, 'in'), 'access_denied', e, { reason: 'blocked or expired' });
  for (const e of [...onLeaveNow, ...leavePast].filter(x => x.leave.some(([a, b]) => d >= a && d <= b) && chance(0.05))) emit(at(d, int(7 * 60, 15 * 60)), devOf(`${e.campus} Site`, 'in'), 'access_denied', e, { reason: 'blocked or expired' });
  // IT staff go into the server room now and then
  for (const e of around.filter(x => x.dept === 'Information Technology' && w >= 1 && w <= 5 && !hol && chance(0.4))) { const sr = `${e.campus} Server Room`, t = at(d, int(9 * 60 + 30, 15 * 60)); if (emit(t, devOf(sr, 'in'), 'access_granted', e)) emit(t + int(12, 50) * MIN, devOf(sr, 'out'), 'access_granted', e); }
  // anti-passback: someone goes in twice without leaving (their card was passed back, or they followed someone out)
  for (let i = int(1, 3); i > 0; i--) { const e = pick(around.filter(x => x.pattern === 'office' || x.pattern === 'day')), site = `${e.campus} Site`, t = at(d, int(9 * 60, 12 * 60)), dev = devOf(site, 'in'), before = rows.filter(r => r.userId === e.id && r.areaId === site && r.direction === 'in' && r.time < new Date(t).toISOString()).pop();
    if (!before || exempt.includes(e) || !emit(t, dev, 'access_granted', e)) continue; const again = rows[rows.length - 1], prevName = devs.find(x => x.id === before.deviceId)!.id, when = new Date(Date.parse(before.time) + OFF * MIN).toISOString().slice(11, 16);
    rows.push({ deviceId: dev.id, deviceEventId: `apb:${again.deviceEventId}`, time: again.time, type: 'antipassback', userId: e.id, areaId: site, direction: 'in', credentialType: again.credentialType, reason: `Entered ${site} again without leaving. Previous entry: ${store.listDevices(T).find(x => x.id === prevName)!.name} at ${when}.` }); nEvents++; }
  for (let i = chance(0.5) ? 1 : 0; i > 0; i--) { const e = pick(around.filter(x => x.pattern === 'afternoon' || x.pattern === 'office')), site = `${e.campus} Site`, mine = rows.filter(r => r.userId === e.id && r.areaId === site && r.direction === 'out').pop(); if (!mine) continue;
    const dev = devOf(site, 'out'), t = Date.parse(mine.time) + int(2, 9) * MIN; if (!emit(t, dev, 'access_granted', e)) continue; const again = rows[rows.length - 1];
    rows.push({ deviceId: dev.id, deviceEventId: `apb:${again.deviceEventId}`, time: again.time, type: 'antipassback', userId: e.id, areaId: site, direction: 'out', credentialType: again.credentialType, reason: `Left ${site} twice without entering in between. Previous exit: ${store.listDevices(T).find(x => x.id === mine.deviceId)!.name} at ${new Date(Date.parse(mine.time) + OFF * MIN).toISOString().slice(11, 16)}.` }); nEvents++; }
  if (di % 10 === 9) flush();
}
flush(); step(`${nEvents.toLocaleString('en-ZA')} transactions over ${DAYS} days`);

// =====================================================================================================================
// 6. Statuses: leave, suspended, block list, deleted but kept, cards not used
// =====================================================================================================================
const noon = (d: string) => at(d, 12 * 60);
for (const e of [...leavePast, ...onLeaveNow, ...leaveNext]) for (const [a, b] of e.leave) lifecycle.addPeriod(T, e.id, { from: a, to: b, reason: pick(['Annual leave', 'Annual leave', 'Sick leave', 'Maternity leave', 'Study leave', 'Family responsibility leave']) }, 'thandi.admin', Math.min(NOW, dayMs(a) - DAY));
for (const e of handSuspended) { svc.savePerson(T, { ...store.getPerson(T, e.id)!, status: 'suspended', notes: pick(['Suspended pending disciplinary hearing', 'Suspended: medical boarding in progress', 'Suspended at manager\'s request']) } as any, 'sipho.admin'); }
for (const e of leavers) svc.archivePerson(T, e.id, 30, 'thandi.admin', noon(addDays(e.until, 1)));
for (const e of blocked) { svc.blockPerson(T, e.id, pick(['Dismissed for theft: not to be allowed on site', 'Threatened a colleague', 'Trespass notice issued', 'Fraudulent use of an access card']), 'sipho.admin'); patch(e.id, { blockedAt: new Date(noon(addDays(e.until, 1))).toISOString() }); }
// a spare card that was never used, and each person's real last use of their card
store.tx(() => {
  for (const e of emps) { const c = store.credentialsOf(T, e.id).find(x => x.type === 'card'); if (c) store.saveCredential({ ...c, usedBase: new Date(dayMs(FIRST)).toISOString(), lastUsedAt: e.lastUse ? new Date(e.lastUse).toISOString() : undefined }); }
  for (const e of spareCard) { const c = svc.addCredential(T, e.id, { type: 'card', value: String(5_000_000 + int(1, 900_000)) }, 'demo-data'); store.saveCredential({ ...c, usedBase: new Date(dayMs(FIRST)).toISOString() }); }
});
lifecycle.setSettings(T, { inactiveDays: 60, methodDays: 45, methods: ['card'], notices: {} }, 'demo-data');
const swept = lifecycle.sweep(NOW, { full: true, tenant: T }); svc.sweepExpiries(T, NOW);
step(`leave for ${leavePast.length + onLeaveNow.length + leaveNext.length} people; ${swept.peopleSuspended} suspended automatically for no activity; ${swept.methodsSuspended} unused cards suspended; ${leavers.length} deleted but kept; ${blocked.length} on the block list`);

// ---- alarms: raised by door and terminal events, then dealt with by the guards as a real control room would
alarms.setSettings(T, { triggers: ['door_forced', 'door_held_open', 'tamper', 'duress', 'power_fail', 'device_offline', 'antipassback'].filter(x => x !== 'antipassback'), issues: [...DEFAULT_ISSUES, 'Delivery in progress', 'Wind blew the door open'] }, 'demo-data');
const ISSUE: Record<string, string[]> = { door_forced: ['Door forced: checked, area secure', 'False alarm', 'Wind blew the door open', 'Unauthorised person'], door_held_open: ['Door left open, now closed', 'Delivery in progress', 'Tailgating'], tamper: ['Equipment fault: reported to support', 'Test or maintenance'],
  device_offline: ['Power or network failure', 'Equipment fault: reported to support', 'Test or maintenance'], power_fail: ['Power or network failure'], duress: ['False alarm', 'Other (see notes)'], blocklist: ['Unauthorised person'] };
let evSeq = 0; const raise = (ms: number, dev: Dev, type: string, extra: object = {}) => svc.ingestEvent(T, { deviceId: dev.id, deviceEventId: `x${++evSeq}`, time: new Date(ms).toISOString(), type, areaId: dev.area, direction: dev.dir, ...extra } as any);
const guards = ['guard.mandla', 'guard.zanele'];
for (let i = 0; i < 70; i++) {
  const di = i < 6 ? DAYS - 1 - (i % 2) : int(0, DAYS - 2), d = dates[di], type = pick(['door_forced', 'door_held_open', 'door_held_open', 'door_held_open', 'tamper', 'device_offline', 'device_offline', 'power_fail', 'duress'].slice(0, i % 9 === 8 ? 9 : 8));
  const dev = pick(devs.filter(x => type.startsWith('door') ? x.kind === 'door' : true)), t = Math.min(NOW - (i < 6 ? int(3, 170) * MIN : 0), at(d, int(0, 1439)));
  raise(t, dev, type); if (type === 'door_held_open' && chance(0.4)) raise(t + 2 * MIN, dev, type);
  if (type === 'device_offline' && chance(0.8) && t + 40 * MIN < NOW) raise(t + int(4, 90) * MIN, dev, 'device_online');
}
// people on the block list who came back and tried
for (const e of blocked) for (let n = int(1, 3); n > 0; n--) { const d = dates[Math.min(DAYS - 1, dates.indexOf(e.until) + int(2, 18))], dev = devOf(`${e.campus} Site`, 'in'); raise(Math.min(NOW - int(10, 600) * MIN, at(d, int(6 * 60, 18 * 60))), dev, 'blocklist', { userId: e.id, reason: 'On the block list', credentialType: 'card' }); }
const allAlarms = alarms.list(T, {}, 5000).sort((a, b) => a.at < b.at ? -1 : 1);
allAlarms.forEach((a, i) => { const age = NOW - Date.parse(a.at), g = guards[i % 2], t0 = Date.parse(a.at) + int(1, 14) * MIN;
  if (age < 3 * HOUR && i % 3 !== 0) return;                                                               // the newest are still waiting
  alarms.acknowledge(T, a.id, g, undefined, Math.min(NOW, t0)); if (age < 30 * HOUR && i % 4 === 0) return;   // some are acknowledged, not yet closed
  const issue = pick(ISSUE[a.type] ?? ['False alarm']); alarms.resolve(T, a.id, { issue, notes: /^Other/.test(issue) ? 'Panic button pressed by accident during cleaning. Spoke to the staff member.' : chance(0.5) ? pick(['Checked on camera and in person.', 'Supervisor informed.', 'Technician booked for tomorrow.', 'Reported to the client\'s facilities desk.']) : '' }, g, undefined, Math.min(NOW, t0 + int(3, 55) * MIN)); });
step(`${allAlarms.length} alarms, most of them acknowledged and closed by the guards`);

// =====================================================================================================================
// 7. Visitors: hosts, visits in every state, the visitor blacklist
// =====================================================================================================================
const VCO = ['Shoprite Supply Chain', 'Pick n Pay Logistics', 'DHL Supply Chain SA', 'Transnet Port Terminals', 'Imperial Fleet', 'Unitrans', 'SARS Customs', 'Department of Labour', 'Makro', 'Woolworths Foods', 'Standard Bank', 'Private'], PURPOSE = ['Supplier meeting', 'Customer audit', 'Job interview', 'Delivery sign-off', 'Site inspection', 'Sales presentation', 'Maintenance quotation', 'Training session', 'Customs inspection'];
const hostRec = hosts.map(h => store.getPerson(T, h.id)!), visitor = () => { const f = chance(0.45); return { firstName: pick(f ? FIRST_F : FIRST_M), lastName: pick(LAST), company: pick(VCO), phone: `+27 ${pick(['82', '83', '84'])} 555 ${int(1000, 9999)}`, idNumber: `${int(60, 99)}0${int(1, 9)}${int(10, 28)}${int(1000, 9999)}08${int(0, 9)}` }; };
let vIn = 0, vOut = 0, vNo = 0, vCancel = 0, vFuture = 0;
const reception = (k: string, dir: 'in' | 'out') => devOf(`${k} Reception`, dir);
for (let i = 0; i < 190; i++) {
  const host = hostRec[i % hostRec.length], hEmp = hosts[i % hosts.length], future = i >= 170, liveNow = i >= 160 && i < 170;
  let di = future ? 0 : liveNow ? DAYS - 1 : int(0, DAYS - 2); while (!future && !liveNow && (dow(dates[di]) === 0 || dow(dates[di]) === 6)) di = int(0, DAYS - 2);
  const d = future ? addDays(today, int(1, 12)) : dates[di], arrive = liveNow ? NOW - int(10, 150) * MIN : at(d, int(8 * 60, 15 * 60)), stay = int(30, 240) * MIN, contractorVisit = i % 9 === 0;
  let r: any; try { r = visits.invite(T, { ...visitor(), kind: contractorVisit ? 'contractor' : 'visitor', hostPersonId: host.id, purpose: contractorVisit ? pick(['Air conditioning service', 'Forklift repair', 'Fire equipment inspection']) : pick(PURPOSE),
    expectedFrom: new Date(arrive - 15 * MIN).toISOString(), expectedTo: new Date(arrive + stay + HOUR).toISOString(), permits: contractorVisit ? [{ type: 'Site induction', expiresAt: addDays(today, int(5, 200)) }] : undefined } as any, pick(['reception.naledi', 'reception.megan', 'host.' + hEmp.no.toLowerCase()]), Math.min(NOW, arrive - int(1, 72) * HOUR)); } catch (err: any) { if (i < 3) console.log('   (a visit was not made: ' + err.message + ')'); continue; }
  if (future) { vFuture++; continue; }
  if (i % 19 === 5) { visits.cancel(T, r.visit.id, 'reception.naledi'); vCancel++; continue; }
  if (i % 17 === 3) { vNo++; continue; }                                                                    // never arrived
  try { const v = visits.checkIn(T, r.visit.id, {}, 'reception.megan', arrive);
    if (v.personId) { const k = hEmp.campus; rows.push({ deviceId: reception(k, 'in').id, deviceEventId: `v${i}a`, time: new Date(arrive + 2 * MIN).toISOString(), type: 'access_granted', userId: v.personId, areaId: `${k} Reception`, direction: 'in', credentialType: 'qr' });
      if (!liveNow) rows.push({ deviceId: reception(k, 'out').id, deviceEventId: `v${i}b`, time: new Date(arrive + stay - 2 * MIN).toISOString(), type: 'access_granted', userId: v.personId, areaId: `${k} Reception`, direction: 'out', credentialType: 'qr' }); }
    if (liveNow) { vIn++; continue; } visits.checkOut(T, r.visit.id, 'reception.megan', arrive + stay); vOut++;
  } catch (err: any) { if (vOut + vIn < 2) console.log('   (a check-in was not made: ' + err.message + ')'); }
}
flush(); visits.expire(T, NOW);
for (const [id, why] of [['7503125800086', 'Abusive towards reception staff'], ['8811190234081', 'Attempted to remove stock'], ['9002145111089', 'Banned by client instruction']]) visits.addBlacklist(T, id, why, 'sipho.admin');
step(`visits: ${vOut} completed, ${vIn} on site now, ${vFuture} expected, ${vNo} did not arrive, ${vCancel} cancelled; 3 people on the visitor blacklist`);

// =====================================================================================================================
// 8. Time and attendance corrections; roster for the rotating crew; anti-passback as it stands
// =====================================================================================================================
let fixes = 0; const lastMonth = dates.slice(DAYS - 45, DAYS - 2);
for (const dch of [lastMonth.slice(0, 22), lastMonth.slice(22)]) for (const row of tna.timesheet(T, dch[0], dch[dch.length - 1], undefined, NOW).filter(r => r.status === 'incomplete' || r.status === 'missing_out' || r.status === 'missing_in' || r.status === 'absent')) {
  if (fixes >= 60 || !chance(0.25)) continue;
  try { if (row.status === 'absent') tna.adjust(T, { personId: row.personId, date: row.date, absent: true, note: pick(['Sick leave: certificate received', 'Unpaid leave agreed with supervisor', 'Family responsibility leave', 'Absent without leave: warning issued']) }, 'thandi.admin', NOW);
    else tna.adjust(T, { personId: row.personId, date: row.date, lastOut: '17:00', note: 'Forgot to clock out. Confirmed by team leader.' } as any, 'oper.lindiwe', NOW); fixes++; } catch { /* a day that cannot be corrected is left as it is */ }
}
const weekStart = (n: number) => addDays(today, n * 7 - ((dow(today) + 6) % 7));                           // the Monday of this week, plus n weeks
for (const e of rotating) { const key = (n: number) => PR[`${e.campus}.${['day', 'afternoon', 'night'][(e.rotate! + Math.floor((DAYS - 1) / 7) + n) % 3]}`];
  svc.setPersonProfile(T, e.id, key(0), 'demo-data'); for (const n of [1, 2, 3]) { try { profiles.addRoster(T, e.id, { from: weekStart(n), profileId: key(n) }, 'thandi.admin', NOW); } catch { /* a date that clashes is skipped */ } } }
store.setSetting(T, 'area.cursor', String(store.eventCursor(T)));                                          // history is not judged again when the app starts
step(`${fixes} timesheet corrections; a three-week profile roster for ${rotating.length} rotating shift workers`);

// =====================================================================================================================
// 9. Site maps
// =====================================================================================================================
function png(w: number, h: number, draw: (set: (x: number, y: number, c: [number, number, number]) => void) => void): string {
  const px = Buffer.alloc(w * h * 3, 247); draw((x, y, c) => { if (x >= 0 && y >= 0 && x < w && y < h) { const i = (y * w + x) * 3; px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; } });
  const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) px.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0); return Buffer.concat([len, body, crc]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return 'data:image/png;base64,' + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
const rect = (set: any, x0: number, y0: number, x1: number, y1: number, fill: [number, number, number], line: [number, number, number] = [70, 80, 100]) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) set(x, y, x - x0 < 3 || x1 - x < 3 || y - y0 < 3 || y1 - y < 3 ? line : fill); };
const MW = 1200, MH = 760, COLORS: [number, number, number][] = [[214, 228, 245], [222, 240, 222], [245, 234, 210], [236, 222, 240]];
const overview = emaps.save(T, { name: 'Demo Logistics: all campuses', image: png(MW, MH, set => { rect(set, 20, 20, MW - 20, MH - 20, [232, 240, 247]); CAMPUSES.forEach((_, i) => rect(set, 80 + i * 370, 240, 370 + i * 370, 520, COLORS[i])); }), items: [] }, 'demo-data');
const links: any[] = [];
CAMPUSES.forEach((c, ci) => {
  const boxes = new Map<string, [number, number, number, number]>(), img = png(MW, MH, set => {
    rect(set, 20, 20, MW - 20, MH - 20, [238, 242, 236]); rect(set, 20, MH - 110, 330, MH - 20, [225, 225, 225]); boxes.set(`${c.key} Site`, [20, MH - 110, 330, MH - 20]);
    c.buildings.forEach((b, bi) => { const bw = 270, x0 = 40 + bi * (bw + 18), list = b.floors.flatMap(f => f.areas.map(a => `${c.key} ${a[0]}`)), y0 = 60, bh = 520; rect(set, x0, y0, x0 + bw, y0 + bh, [255, 255, 255], [40, 50, 70]);
      list.forEach((a, ai) => { const h = Math.floor((bh - 20) / list.length), box: [number, number, number, number] = [x0 + 10, y0 + 10 + ai * h, x0 + bw - 10, y0 + 4 + (ai + 1) * h]; rect(set, ...box, COLORS[(bi + ai) % 4], [150, 160, 175]); boxes.set(a, box); }); });
  });
  const items = devs.filter(d => d.area.startsWith(c.key + ' ')).map(d => { const b = boxes.get(d.area)!, same = devs.filter(x => x.area === d.area), i = same.indexOf(d);
    return { kind: 'device', ref: d.id, x: (b[0] + (b[2] - b[0]) * (i + 1) / (same.length + 1)) / MW, y: (b[1] + (b[3] - b[1]) * (d.kind === 'door' ? 0.5 : 0.55)) / MH, icon: d.kind === 'clock' ? 'clock' : d.kind === 'gate' ? 'gate' : d.kind === 'turnstile' ? 'turnstile' : d.dir === 'out' ? 'exit' : 'door', label: d.kind === 'door' ? d.area.slice(4) + (d.dir === 'in' ? ' in' : ' out') : undefined }; });
  const m = emaps.save(T, { name: `${c.name}: site plan`, parentId: overview.id, image: img, items }, 'demo-data'); links.push({ kind: 'map', ref: m.id, x: (225 + ci * 370) / MW, y: 0.5, icon: 'building', label: c.name });
});
emaps.save(T, { id: overview.id, items: links }, 'demo-data');
step('4 site maps with every terminal placed on them');

// =====================================================================================================================
// 10. User accounts: at least two of every user type
// =====================================================================================================================
const mail = (u: string) => `${u}@demo-logistics.example`, users: [string, string, string][] = [];
const mk = async (tenant: string, username: string, role: string, label: string, opts: object = {}) => { await auth.createAdmin(tenant, username, PW, role, 'demo-data', { email: tenant === T ? mail(username) : `${username}@supplier.example`, ...opts } as any); users.push([tenant, username, label]); };
await mk(T, 'admin', 'admin', 'Account owner (there can be only one)', { owner: true });
await mk(T, 'sipho.admin', 'admin', 'System admin'); await mk(T, 'thandi.admin', 'admin', 'System admin');
await mk(T, 'oper.lindiwe', 'operator', 'System operator'); await mk(T, 'oper.johan', 'operator', 'System operator');
await mk(T, 'reception.naledi', 'receptionist', 'Receptionist'); await mk(T, 'reception.megan', 'receptionist', 'Receptionist');
await mk(T, 'user.priya', 'viewer', 'System user'); await mk(T, 'user.kagiso', 'viewer', 'System user');
await mk(T, 'support.riaan', 'support', 'System support'); await mk(T, 'support.ayanda', 'support', 'System support');
await mk(T, 'guard.mandla', 'guard', 'Security guard'); await mk(T, 'guard.zanele', 'guard', 'Security guard');
for (const h of hosts.slice(0, 3)) await mk(T, 'host.' + h.no.toLowerCase(), 'host', `Host (${h.name})`, { personId: h.id });
const hr = roles.save(T, { name: 'HR officer', access: { dashboard: 'v', people: 'vaed', reports: 'v', tna: 'vae' }, extras: ['apbStatus'] }, 'demo-data');
const dbn = roles.save(T, { name: 'Durban site manager', access: { dashboard: 'v', devices: 'v', people: 'vae', events: 'v', access: 'v', reports: 'v', visitors: 'vae', tna: 'v', emap: 'v', alarms: 'vae' }, areas: areasOf.get('DBN')!.filter(a => devs.some(d => d.area === a)) }, 'demo-data');
const audit = roles.save(T, { name: 'Auditor (view only)', base: 'viewer', access: { dashboard: 'v', people: 'v', events: 'v', access: 'v', reports: 'v', tna: 'v', alarms: 'v' } }, 'demo-data');
await mk(T, 'hr.nomsa', hr.id, 'Custom user type: HR officer'); await mk(T, 'hr.pieter', hr.id, 'Custom user type: HR officer');
await mk(T, 'dbn.rajesh', dbn.id, 'Custom user type: Durban site manager (Durban areas only)'); await mk(T, 'dbn.busisiwe', dbn.id, 'Custom user type: Durban site manager (Durban areas only)');
await mk(T, 'audit.michelle', audit.id, 'Custom user type: Auditor (view only)'); await mk(T, 'audit.david', audit.id, 'Custom user type: Auditor (view only)');
// the supplier's own account, for the platform user types (used when the app is started with ACCESSCTL_PLATFORM=supplier)
await mk(SUP, 'platform.owner', 'admin', 'Platform owner'); await mk(SUP, 'platform.owner2', 'platform-owner', 'Platform owner');
await mk(SUP, 'platform.admin1', 'platform-admin', 'Platform administrator'); await mk(SUP, 'platform.admin2', 'platform-admin', 'Platform administrator');
await mk(SUP, 'platform.tech1', 'platform-tech', 'Platform technician'); await mk(SUP, 'platform.tech2', 'platform-tech', 'Platform technician');
licence.set(T, { products: { platform: 'global', access: 'enterprise', time: 'standard', shift: 'standard' }, maxPeople: 1000, maxDevices: 150, term: 'annual', validTo: addDays(today, 330), ai: true, note: 'Demonstration account' }, 'platform.owner');
store.setSetting(T, 'self-access.locked', '1');

// ---- certificates and medicals with notice periods, managers and supervisors per department, regions, assembly points, privacy requests
for (const [name, category, noticeDays, onExpiry] of [['Medical fitness', 'medical', 60, 'refuse'], ['Site induction', 'induction', 14, 'refuse'], ['First aid level 1', 'certification', 45, 'warn'], ['Forklift licence', 'licence', 30, 'warn'], ['Working at heights', 'certification', 30, 'warn'], ['Hot work permit', 'permit', 7, 'warn']] as const)
  svc.compliance.saveType(T, { name, category, noticeDays, onExpiry }, 'demo-data');
{ let i = 0; for (const e of staff) { const p = store.getPerson(T, e.id); if (!p || p.status === 'deleted') continue; i++;   // most employees hold a medical; some a first aid or forklift ticket; a few are due or have run out
    const spread = i % 23 === 0 ? int(-20, -1) : i % 9 === 0 ? int(1, 40) : int(70, 700), items = [{ type: 'Medical fitness', expiresAt: addDays(today, spread) + 'T00:00:00.000Z', ref: 'MF-' + (1000 + i), issuedAt: addDays(today, spread - 365) }];
    if (i % 6 === 0) items.push({ type: 'First aid level 1', expiresAt: addDays(today, i % 30 === 0 ? int(-30, 30) : int(60, 900)) + 'T00:00:00.000Z', ref: 'FA-' + (2000 + i), issuedAt: addDays(today, -200) });
    if (i % 11 === 0) items.push({ type: 'Forklift licence', expiresAt: addDays(today, int(5, 500)) + 'T00:00:00.000Z', ref: 'FL-' + (3000 + i), issuedAt: addDays(today, -300) });
    store.savePerson({ ...p, permits: [...(p.permits ?? []), ...items] }); } }
const orgNow = svc.org.overview(T), activeIn = (kind: 'department' | 'branch', name: string) => store.listPeople(T).filter(p => p.kind === 'employee' && p.status === 'active' && p[kind] === name && p.email);
for (const u of [...orgNow.departments, ...orgNow.branches]) { const c = activeIn(u.kind as any, u.name); if (c.length >= 3) svc.org.setLeads(T, u.kind, u.name, { managerId: c[0].id, supervisorIds: [c[1].id, c[2].id] }, 'demo-data'); }
const branchNames = orgNow.branches.map(b => b.name), coastal = svc.org.saveRegion(T, { name: 'Coastal', departments: [], branches: branchNames.filter(b => /cape|durban|cpt|dbn/i.test(b)) }, 'demo-data'), inland = svc.org.saveRegion(T, { name: 'Inland', departments: [], branches: branchNames.filter(b => !/cape|durban|cpt|dbn/i.test(b)) }, 'demo-data');
await mk(T, 'region.coastal', 'operator', 'Operator limited to the Coastal region'); auth.setRegions({ tenant: T, username: 'admin', role: 'admin', owner: true } as any, 'region.coastal', [coastal.id], [coastal.id, inland.id]);
await mk(T, 'region.inland', 'operator', 'Operator limited to the Inland region'); auth.setRegions({ tenant: T, username: 'admin', role: 'admin', owner: true } as any, 'region.inland', [inland.id], [coastal.id, inland.id]);
store.setSetting(T, 'rollcall.points', JSON.stringify(store.listDevices(T).filter(d => /gate|entrance|main/i.test(d.name)).slice(0, 4).map(d => d.id)));
store.setSetting(T, 'compliance.day', svc.compliance.today(T)); svc.compliance.sweep(T);                         // what is due today counts as already told: nothing is mailed about history when the app starts
step(`${svc.compliance.types(T).length} kinds of certificate, ${svc.org.get(T).regions.length} regions, managers and supervisors for ${Object.keys(svc.org.get(T).units).length} departments and branches`);
step(`${users.length} user accounts`);

// =====================================================================================================================
// 11. The newer modules: extensions and employment categories, approved timesheets, Shift Register, self-service,
//     ID card formats and the IN/OUT Board
// =====================================================================================================================
{ const quietly = (what: string, f: () => void) => { try { f(); } catch (err: any) { console.log(`   (${what} was not made: ${err.message})`); } };
  // ---- every employee and contractor has an extension and an employment category
  const CAT: Record<string, string> = { office: 'permanent', day: 'permanent', afternoon: 'permanent', night: 'permanent', security: 'permanent', rotating: 'permanent', cleaner: 'part_time', contractor: 'casual' };
  let nExt = 0; store.tx(() => { emps.forEach((e, i) => { const p = store.getPerson(T, e.id); if (!p || p.status === 'deleted') return;
    const cat = e.kind === 'contractor' ? (i % 3 === 0 ? 'seasonal' : 'casual') : i % 17 === 0 ? 'permanent_pt' : i % 29 === 0 ? 'seasonal' : i % 23 === 0 ? 'casual' : CAT[e.pattern] ?? 'permanent';
    store.savePerson({ ...p, extension: String(2000 + i), empCategory: cat }); nExt++; }); });
  // ---- timesheets: the first half of last month is approved and locked; the rest still waits
  const half = lastMonth.slice(0, 22); let appr: any = { people: 0, days: 0, skipped: [] };
  quietly('the timesheet approval', () => { appr = tna.approve(T, { from: half[0], to: half[half.length - 1] }, 'thandi.admin', NOW); });
  // ---- Shift Register: rates and a budget, demand, patterns, availability and leave, a published week and a draft of the next
  const sr = new ShiftRegisterService(svc, tna); tna.roster = sr;
  const monday = weekStart(0), nextMonday = weekStart(1), crew = staff.filter(e => e.pattern === 'day' && e.campus === CAMPUSES[0].key && e.until === '9999-12-31' && store.getPerson(T, e.id)?.status === 'active').slice(0, 30);
  const late = staff.filter(e => e.pattern === 'afternoon' && e.campus === CAMPUSES[0].key && e.until === '9999-12-31' && store.getPerson(T, e.id)?.status === 'active').slice(0, 12);
  quietly('the pay rates', () => sr.setPay(T, { rates: { permanent: 68, permanent_pt: 62, part_time: 55, casual: 48, seasonal: 45 }, people: Object.fromEntries(crew.slice(0, 3).map((e, i) => [e.id, 85 + i * 5])), budget: 120000, currency: 'R' }, 'demo-data'));
  quietly('the demand', () => sr.setDemand(T, { demand: { [SH.day]: [34, 34, 34, 34, 34, 20, 8], [SH.afternoon]: [14, 14, 14, 14, 14, 8, 4], [SH.night]: [6, 6, 6, 6, 6, 0, 0] } }, 'demo-data'));
  let fourTwo: any, threeWeek: any;
  quietly('the patterns', () => { fourTwo = sr.savePattern(T, { name: 'Four days on, two off', cycle: [SH.day, SH.day, SH.day, SH.day, '', ''] }, 'demo-data');
    threeWeek = sr.savePattern(T, { name: 'Day, afternoon, night by the week', cycle: [...Array(5).fill(SH.day), '', '', ...Array(5).fill(SH.afternoon), '', '', ...Array(5).fill(SH.night), '', ''] }, 'demo-data'); });
  const spare = staff.filter(e => e.campus === CAMPUSES[0].key && !crew.includes(e) && !late.includes(e) && e.until === '9999-12-31' && store.getPerson(T, e.id)?.status === 'active');
  spare.slice(0, 6).forEach((e, i) => quietly('an availability', () => sr.setAvailability(T, { personId: e.id, days: i % 2 ? { 5: { kind: 'none' }, 6: { kind: 'none' } } : { 0: { kind: 'none' }, 1: { kind: 'window', from: '06:00', to: '14:00' }, 3: { kind: 'window', from: '06:00', to: '14:00' } } }, 'thandi.admin')));
  spare.slice(6, 12).forEach((e, i) => quietly('time off', () => sr.addTimeOff(T, i < 4 ? { personId: e.id, from: addDays(monday, i), to: addDays(monday, i + int(1, 6)), kind: 'leave', type: pick(['annual', 'annual', 'sick', 'family']), note: 'Approved by supervisor' } : { personId: e.id, from: addDays(nextMonday, 1), to: addDays(nextMonday, 2), kind: 'unavailable', note: 'Training course' }, 'thandi.admin', undefined, NOW)));
  // this week: the day crew and the afternoon crew on their usual shifts, Monday to Saturday, with the open places the demand still asks for; published
  let placed = 0; for (const [group, sid] of [[crew, SH.day], [late, SH.afternoon]] as const) for (const e of group) for (let d = 0; d < 6; d++) quietly('a shift', () => { sr.assign(T, { date: addDays(monday, d), personId: e.id, shiftId: sid }, 'oper.lindiwe'); placed++; });
  let opened: any = {}, pub: any; quietly('the open shifts', () => { opened = sr.openFromDemand(T, monday, 'oper.lindiwe'); });
  quietly('publishing the roster', () => { pub = sr.publish(T, monday, 'thandi.admin', NOW); });
  // a change after publishing, so the roster shows a changed and a cancelled shift and a second version
  quietly('a change after publishing', () => { sr.assign(T, { date: addDays(monday, 5), personId: crew[0].id, shiftId: SH.afternoon, note: 'Swapped to cover the afternoon' }, 'oper.lindiwe'); const w: any = sr.week(T, monday), gone = w.assignments?.find((a: any) => a.personId === crew[1].id && a.date === addDays(monday, 5)); if (gone) sr.remove(T, { id: gone.id, start: monday }, 'oper.lindiwe'); sr.publish(T, monday, 'thandi.admin', NOW); });
  // next week: a draft rolled out from the pattern, staggered, with open shifts from the demand and filled by category
  quietly('next week from the pattern', () => { if (fourTwo) sr.applyPattern(T, { patternId: fourTwo.id, from: nextMonday, weeks: 1, personIds: crew.map(e => e.id), startDay: 1, stagger: 1 }, 'oper.lindiwe'); });
  // the week after next: published with open shifts only, so that self-service always has a shift to ask for, whatever day the demo is opened on
  quietly('open shifts further ahead', () => { sr.openFromDemand(T, weekStart(2), 'oper.lindiwe'); sr.publish(T, weekStart(2), 'thandi.admin', NOW); });
  quietly('next week\'s open shifts', () => { sr.openFromDemand(T, nextMonday, 'oper.lindiwe'); sr.fill(T, nextMonday, 'oper.lindiwe'); });
  // next week is published too, so an employee has shifts to see and open shifts to ask for; a late change leaves a draft on it for the planner
  quietly('extra open shifts next week', () => { for (let d = 0; d < 7; d++) { sr.assign(T, { date: addDays(nextMonday, d), shiftId: SH.day, places: d < 6 ? 3 : 2, note: 'Extra cover' }, 'oper.lindiwe'); if (d < 6) sr.assign(T, { date: addDays(nextMonday, d), shiftId: SH.afternoon, places: 2, note: 'Extra cover' }, 'oper.lindiwe'); } });
  quietly('publishing next week', () => { sr.publish(T, nextMonday, 'thandi.admin', NOW); });
  // ---- employee self-service: switched on, with requests waiting for a planner and one already answered
  const me = new SelfService(svc, sr, async () => undefined); let asks = 0;
  quietly('self-service', () => { me.setSettings(T, { enabled: true }, 'demo-data');
    for (const [i, e] of crew.slice(4, 8).entries()) { const person = store.getPerson(T, e.id)!; const r = me.ask(T, person, { kind: 'leave', from: addDays(nextMonday, 7 + i), to: addDays(nextMonday, 8 + i), type: i % 2 ? 'family' : 'annual', note: i % 2 ? 'School event' : 'Long weekend' }, NOW - int(1, 20) * HOUR); asks++;
      if (i === 0) void me.decide(T, { id: r.id, approve: true }, 'thandi.admin', undefined, NOW - HOUR).catch(() => undefined); } });
  quietly('a roster acknowledgement', () => { for (const e of crew.slice(8, 20)) sr.ack(T, e.id, monday, NOW - int(1, 30) * HOUR); });
  // ---- ID cards: a format of its own for employees, contractors and visitors
  quietly('the ID card formats', () => new IdCardService(svc).setSettings(T, { heading: 'Demo Logistics', byKind: true, kinds: { employee: { accent: '#1c63d5' }, contractor: { accent: '#d97706' }, visitor: { accent: '#0f8a5f' } } }, 'demo-data'));
  // ---- IN/OUT Board: the site gates are the edge of the site and the turnstiles confirm passage; views and alerts for the people at reception
  const io = new InOutService(svc), edge = devs.filter(d => d.area.endsWith(' Site') && d.dir).map(d => d.id), turn = devs.filter(d => d.kind === 'turnstile' || d.kind === 'gate').map(d => d.id);
  quietly('the board settings', () => io.setSettings(T, { siteName: 'Demo Logistics', tz: 'Africa/Johannesburg', perimeter: edge, passage: turn, grantAlerts: true, alertRole: 'all', areaAlertRole: 'operator' }, 'demo-data'));
  const depts = [...new Set(staff.map(e => e.dept))].sort(), managers = hosts.slice(0, 8).map(h => h.id);
  for (const user of ['admin', 'reception.naledi', 'reception.megan', 'oper.lindiwe']) quietly('the board views', () => {
    io.saveView(T, user, { name: 'Main reception', all: true, layout: 'table', phoneLayout: 'list', nameFmt: 'last', photos: true, emails: true, columns: ['extension', 'email', 'department', 'since'], pins: managers.slice(0, 2), makeDefault: user.startsWith('reception') });
    io.saveView(T, user, { name: 'Managers on site', people: managers, status: 'in', layout: 'list', group: false });
    io.saveView(T, user, { name: `${depts[0]} and ${depts[1]}`, departments: depts.slice(0, 2), people: [crew[0].id, late[0]?.id].filter(Boolean), layout: 'columns', makeDefault: user === 'admin' }); });
  // one alert still running, and one that was raised this morning, so My alerts and the bell have something to show
  quietly('the board alerts', () => { const waitFor = store.getPerson(T, managers[2])!, came = store.getPerson(T, managers[3])!, at = new Date(NOW - 95 * MIN).toISOString(), made = new Date(NOW - 4 * HOUR).toISOString(), end = new Date(dayMs(today) + DAY).toISOString();
    for (const user of ['admin', 'reception.naledi']) {
      const rules = JSON.parse(store.getSetting(T, 'inout.alerts') ?? '[]'), done = { id: `demo-${user}-done`, owner: user, personId: came.id, loc: 'site', kind: 'granted', freq: 'next', expiresAt: end, email: false, state: 'completed', createdAt: made, activatedAt: made, completedBy: 'demo', fired: 1, missed: 0 };
      store.setSetting(T, 'inout.alerts', JSON.stringify([...rules, done]));
      store.setSetting(T, 'inout.inbox.' + user, JSON.stringify([{ id: `demo-${user}-n1`, key: 'demo|n1', ruleIds: [done.id], personId: came.id, name: `${came.firstName} ${came.lastName}`, where: ['Demo Logistics'], kind: 'granted', at, createdAt: at }]));
      io.addAlert(T, user, 'admin', { personId: waitFor.id, kind: 'granted' }, () => true, NOW); } });
  // ---- how time is shown on timesheets and reports: hours and minutes
  quietly('the time format', () => tna.setRules(T, { ...tna.rules(T), timeFormat: 'hm' }, 'demo-data'));
  // ---- timesheet authorisation in levels: three levels and two groups, set up but left switched off, so the one-step Approve in the demonstration still works; tick the box under Settings, Time Register to try it
  quietly('timesheet authorisation', () => { const made = tna.setAuthSettings(T, { enabled: false, levels: [{ name: 'Supervisor' }, { name: 'Manager' }, { name: 'HR' }], groups: [] }, 'demo-data'), [l1, l2, l3] = made.levels.map(l => l.id), deps = [...new Set(store.listPeople(T).map(p => p.department).filter(Boolean))].sort() as string[], half = Math.ceil(deps.length / 2);
    tna.setAuthSettings(T, { groups: [{ name: 'Operations', departments: deps.slice(0, half), signers: { [l1]: ['oper.johan', 'oper.lindiwe'], [l2]: ['sipho.admin'], [l3]: ['hr.nomsa', 'hr.pieter'] } }, { name: 'Office and support', departments: deps.slice(half), signers: { [l1]: ['support.ayanda', 'support.riaan'], [l2]: ['thandi.admin'], [l3]: ['hr.nomsa', 'hr.pieter'] } }] }, 'demo-data'); });
  // ---- overtime: limits for the two groups, a supervisor and one employee, and planned overtime authorised for tomorrow. The shifts keep counting overtime automatically, so the reports in the demonstration stay as they were
  quietly('overtime limits', () => { const gs = tna.authSettings(T).groups, ten = crew.slice(20, 30), tomorrow = new Date(NOW + 24 * HOUR).toISOString().slice(0, 10);
    tna.setOtSettings(T, { approachPercent: 80, weeklyHours: 45, limits: [...gs.map(g => ({ scope: 'group', key: g.id, period: 'month', plannedMin: 400 * 60, unplannedMin: 900 * 60 })), { scope: 'user', key: 'oper.johan', period: 'week', plannedMin: 60 * 60, unplannedMin: 300 * 60 }, { scope: 'person', key: ten[0].id, period: 'week', plannedMin: 10 * 60, unplannedMin: 5 * 60 }] }, 'demo-data');
    tna.authoriseOvertime(T, { personIds: ten.map(e => e.id), from: tomorrow, minutes: 120, note: 'Stock take' }, 'sipho.admin', true, NOW); });
  // ---- staff invitations: hosts invite colleagues into their own visitor areas (one in force, one planned, one used up, one cancelled)
  const inv = new StaffInviteService(svc); inv.standardGroup = t => visits.getVisitorGroup(t); let nInv = 0;
  const pairs: [number, number, number, number, number | undefined, string][] = [[0, 0, -1, 3, undefined, 'Budget planning meeting'], [1, 1, 20, 22, 2, 'Supplier review'], [2, 2, -2, 2, 1, 'Sign-off of the new racking'], [3, 3, 26, 28, undefined, 'Training on the new scanners']];
  pairs.forEach(([h, g, from, to, uses, purpose], i) => quietly('a staff invitation', () => { const guest = crew[10 + g] ?? crew[g]; const made = inv.invite(T, { hostPersonId: hosts[h].id, guestPersonId: guest.id, from: new Date(NOW + from * HOUR).toISOString(), to: new Date(NOW + to * HOUR).toISOString(), maxUses: uses, purpose }, 'host.' + hosts[h].no.toLowerCase(), NOW); nInv++;
    if (i === 3) inv.cancel(T, made.id, 'thandi.admin', undefined, NOW); }));
  // ---- visitor pre-registration: asked for, with terms, an induction with questions, the address and parking, and a QR code for the entrance
  const pr = new PreRegService(svc, KEY); let nPre = 0;
  quietly('the pre-registration settings', () => pr.setSettings(T, { enabled: true, emailLink: true, required: false, phone: 'required', company: 'optional', vehicle: 'required', qr: 'reception',
    arrival: { address: 'Demo Logistics, 12 Dock Road, Paarden Eiland, Cape Town. Use the north gate.', parking: 'Visitor bays 1 to 6 are on the left inside the gate. Give your vehicle registration to the guard.', mapUrl: 'https://www.openstreetmap.org/#map=16/-33.9100/18.4700' },
    terms: { enabled: true, title: 'Conditions of entry', text: 'You enter these premises at your own risk.\nWear your visitor badge where it can be seen and stay with your host.\nNo photographs may be taken without permission.\nVehicles and bags may be searched on leaving.\nCameras record on this site.' },
    induction: { enabled: true, title: 'Visitor induction: warehouse and yard', text: 'Please read this before you arrive. It takes about three minutes.', validDays: 180, passMark: 2,
      sections: [{ heading: 'Before you go in', text: 'Wear closed shoes and a high-visibility vest at all times. Stay with your host.' }, { heading: 'Forklifts and vehicles', text: 'Forklifts and trucks have right of way. Keep to the marked walkways and never walk behind a reversing vehicle.' }, { heading: 'In an emergency', text: 'If the alarm sounds, leave by the nearest exit and go to the assembly point at the main gate. Report every injury to your host.' }],
      questions: [{ q: 'Who has right of way in the warehouse?', options: ['People on foot', 'Forklifts and trucks'], correct: 1 }, { q: 'Where is the assembly point?', options: ['The canteen', 'The main gate', 'The car park'], correct: 1 }, { q: 'You get a small cut. What do you do?', options: ['Nothing, it is small', 'Report it to my host'], correct: 1 }] } }, 'demo-data'));
  const expected = (visits.list(T, 'invited') as any[]).filter(v => Date.parse(v.expectedTo) > NOW);
  expected.slice(0, Math.ceil(expected.length / 2)).forEach((v, i) => quietly('a pre-registration', () => { pr.submit(pr.token(T, v.id), { phone: `+27 8${int(2, 4)} 555 ${int(1000, 9999)}`, company: v.company, vehicle: `C${pick(['A', 'Y', 'F', 'J'])} ${int(100, 999)}-${int(100, 999)}`, acceptTerms: true, acceptInduction: true, answers: [1, 1, i % 3 === 0 ? 0 : 1] }, NOW - int(1, 40) * HOUR); nPre++; }));
  // ---- Meetings: three rooms matched to terminals, with sample bookings. Microsoft 365 is not connected in the demonstration, so it is switched off and the bookings do not change
  quietly('the meeting rooms', () => { const door = (k: string, dir: 'in' | 'out') => devs.filter(d => d.area.startsWith(CAMPUSES[0].key + ' ') && d.dir === dir && /board|meeting|office|admin|reception/i.test(d.area + d.id)).map(d => d.id), ins = door('', 'in'), outs = door('', 'out');
    const anyIn = devs.filter(d => d.dir === 'in').map(d => d.id), anyOut = devs.filter(d => d.dir === 'out').map(d => d.id), pickIn = (i: number) => [(ins.length ? ins : anyIn)[i % (ins.length || anyIn.length)]], pickOut = (i: number) => [(outs.length ? outs : anyOut)[i % (outs.length || anyOut.length)]];
    const rooms = [{ id: 'room-board', name: 'Cape Town Boardroom', email: 'boardroom@demo-logistics.example', entryDeviceIds: pickIn(0), exitDeviceIds: pickOut(0), building: 'Head Office', floor: '1', capacity: 12 }, { id: 'room-train', name: 'Training Room', email: 'training@demo-logistics.example', entryDeviceIds: pickIn(1), exitDeviceIds: pickOut(1).filter(x => !pickIn(1).includes(x)), building: 'Head Office', floor: '2', capacity: 20 }, { id: 'room-huddle', name: 'Huddle Room', email: 'huddle@demo-logistics.example', entryDeviceIds: pickIn(2), exitDeviceIds: [], building: 'Head Office', floor: '1', capacity: 4 }];
    const mail = (e: Emp) => store.getPerson(T, e.id)?.email?.toLowerCase() ?? '', who = hosts.map(mail).filter(Boolean), iso = (h: number) => new Date(NOW + h * HOUR).toISOString(), names = Object.fromEntries(hosts.map(e => [mail(e), e.name]));
    store.setSetting(T, 'meetings.settings', JSON.stringify({ enabled: false, directoryId: '', clientId: '', leadMinutes: 15, exitHours: 4, showSubjects: true, inviteGuests: true, guestMode: 'confirm', autoHost: false, ownDomains: ['demo-logistics.example'], rooms }));
    store.setSetting(T, 'meetings.list', JSON.stringify([
      { key: 'room-board|demo1', roomId: 'room-board', subject: 'Project implementation meeting', organizer: who[0], start: iso(-0.5), end: iso(1), attendees: [...who.slice(0, 4), 'peter.jones@client.example', 'mary.williams@client.example'], names: { ...names, 'peter.jones@client.example': 'Peter Jones', 'mary.williams@client.example': 'Mary Williams' } },
      { key: 'room-board|demo2', roomId: 'room-board', subject: 'Budget review', organizer: who[1], start: iso(2), end: iso(3), attendees: who.slice(1, 4), names },
      { key: 'room-train|demo3', roomId: 'room-train', subject: 'Scanner training', organizer: who[2], start: iso(3), end: iso(5), attendees: who.slice(2, 8), names, pending: true },
      { key: 'room-train|demo4', roomId: 'room-train', subject: 'Safety refresher', organizer: who[3], start: iso(20), end: iso(22), attendees: who.slice(0, 6), names },
      { key: 'room-huddle|demo5', roomId: 'room-huddle', subject: 'Private meeting', organizer: who[4], start: iso(22), end: iso(23), attendees: who.slice(4, 6), names }]));
    store.setSetting(T, 'meetings.status', JSON.stringify({ at: new Date(NOW).toISOString(), ok: true, meetings: 5 })); });
  step(`${nInv} staff invitations; ${nPre} of ${expected.length} expected visitors pre-registered; 3 meeting rooms with 5 sample bookings`);
  // ---- Job costing: activities with job references, a project code on every terminal (its campus), and a usual activity for most people by department.
  quietly('job costing', () => { const acts = [['1', 'Warehousing', 'WH-100'], ['2', 'Driving', 'TR-200'], ['3', 'Maintenance', 'MN-300'], ['4', 'Administration', 'AD-400'], ['5', 'Loading', 'LD-500'], ['6', 'Stock count', '']].map(([code, name, jobReference]) => ({ id: 'act-' + code, code, name, ...(jobReference ? { jobReference } : {}) }));
    const terminals: Record<string, { project: string; activityId?: string }> = {}; for (const d of devs) { const key = CAMPUSES.find(c => d.area.startsWith(c.key + ' '))?.key ?? 'HO'; terminals[d.id] = { project: key + '-2026', ...(d.kind === 'gate' ? { activityId: 'act-2' } : {}) }; }
    store.setSetting(T, 'tna.jobcost', JSON.stringify({ enabled: true, activities: acts, terminals, vipCodes: ['5001', '5002', '5003', '5004', '5005'], buildsmart: { prl: '001', activity: 'LAB' } }));
    const usual: Record<string, string> = {}, by = (dept: string) => /transport|fleet|driver|dispatch/i.test(dept) ? 'act-2' : /maint|engineer|technical/i.test(dept) ? 'act-3' : /warehouse|stores|picking|operations|production/i.test(dept) ? 'act-1' : /loading|yard|receiving|dock/i.test(dept) ? 'act-5' : /admin|finance|hr|human|it\b|sales|office/i.test(dept) ? 'act-4' : '';
    for (const p of store.listPeople(T)) { if (!p.tna) continue; const a = by(p.department ?? ''); if (a && chance(0.9)) usual[p.id] = a; }
    store.setSetting(T, 'tna.jobcost.usual', JSON.stringify(usual)); step(`job costing: ${acts.length} activities, a project on ${Object.keys(terminals).length} terminals, a usual activity for ${Object.keys(usual).length} people`); });
  // ---- Hour categories, note types (two count as permission to be away) and one pay rate rule, so the rule editor and the assistant have something to show.
  quietly('pay rate rules', () => { const cats = [['N', 'Normal time', 1, '1000'], ['OT15', 'Overtime 1.5', 1.5, '1100'], ['OT20', 'Overtime 2.0', 2, '1200'], ['R5', 'Rate 5', 2.5, '1500'], ['LEAVE', 'Annual leave', 1, '2000'], ['SICK', 'Sick leave', 1, '2100']].map(([code, name, rate, payrollCode]) => ({ id: 'cat-' + String(code).toLowerCase(), code, name, rate, payrollCode }));
    store.setSetting(T, 'tna.hourcats', JSON.stringify({ categories: cats, allocation: { normal: 'cat-n', overtime: 'cat-ot15', sunday: 'cat-ot20', holiday: 'cat-ot20' }, groupAllocation: {} }));
    store.setSetting(T, 'tna.notetypes', JSON.stringify([['LEAVE', 'Annual leave', 0, { permission: true, categoryId: 'cat-leave' }], ['SICK', 'Sick leave', -1, { wantsDocument: true, permission: true, categoryId: 'cat-sick' }], ['PERM', 'Permission to be away', 0, { permission: true }], ['AWOL', 'Absent without leave', -3, {}], ['LATE', 'Late arrival', -1, {}], ['GOOD', 'Commendation', 2, {}]].map(([code, name, points, extra]) => ({ id: 'nt-' + String(code).toLowerCase(), code, name, points, ...(extra as object) }))));
    store.setSetting(T, 'tna.payscripts', JSON.stringify({ enabled: true, rules: [{ id: 'rule-rate5', name: 'Rate 5', enabled: true, categoryId: 'cat-r5', quantity: 'max(0, worked - standard)', when: 'not prev.absentNoPermission', mode: 'move', from: 'any', validFrom: new Date(NOW - 45 * DAY).toISOString().slice(0, 10), note: 'All the hours worked in the day over the standard hours, unless the employee was absent without permission on their previous working day.' }] }));
    step('6 hour categories, 6 note types and the pay rate rule "Rate 5"'); });
  // ---- Banner messages: one from the supplier to every client, one from the administrator to the operators about a changed rule.
  quietly('messages', () => { const at = (d: number) => new Date(NOW + d * DAY).toISOString(), base = { mustConfirm: false, version: 1, createdAt: at(-1) };
    store.setSetting(SUP, 'messages.list', JSON.stringify([{ ...base, id: 'msg-maint', from: 'supplier', kind: 'maintenance', title: 'Planned maintenance on Sunday 02:00 to 04:00', body: 'The system will be offline for up to two hours.\nTerminals keep working and upload their transactions afterwards.', startsAt: at(-1), endsAt: at(6), audience: { clients: 'all', users: 'all' }, createdBy: 'platform.owner' }]));
    store.setSetting(T, 'messages.list', JSON.stringify([{ ...base, id: 'msg-rate5', from: 'client', kind: 'change', title: 'New pay rate rule: Rate 5', body: 'Hours worked over the standard hours of the day now go to Rate 5, unless the employee was absent without permission on their previous working day.', about: 'Pay rate rules', startsAt: at(-1), audience: { users: { types: ['owner', 'admin', 'operator'] } }, mustConfirm: true, createdBy: 'admin' }]));
    step('2 banner messages: planned maintenance from the supplier, and a rule change from the administrator'); });
  // ---- Which reports are used, so the Reports dashboard has its "most popular reports" from the first day.
  quietly('report use', () => { const mix: [string, number, number][] = [['onsite', 9, 2], ['tna.timesheet', 7, 5], ['tna.late', 5, 2], ['transactions', 5, 1], ['tna.absent', 4, 2], ['tna.overtime', 3, 3], ['compliance', 3, 1], ['muster', 2, 0], ['headcount', 2, 0], ['tna.incomplete', 2, 1], ['apb', 1, 0]];
    const days: Record<string, Record<string, { run: number; pdf: number; xlsx: number; csv: number }>> = {}, mine: Record<string, { n: number; last: string }> = {};
    for (let d = 0; d < 30; d++) { const date = new Date(NOW - d * DAY), key = date.toISOString().slice(0, 10), wd = date.getUTCDay(), busy = wd === 0 || wd === 6 ? 0.15 : wd === 1 ? 1.3 : 1;
      for (const [k, runs, dl] of mix) { const r = Math.round(runs * busy * (0.5 + rnd()) / 3), x = Math.round(dl * busy * rnd() / 2); if (!r && !x) continue; (days[key] ??= {})[k] = { run: r, pdf: Math.ceil(x / 2), xlsx: Math.floor(x / 2), csv: 0 }; if (d < 9 && r && ['onsite', 'tna.timesheet', 'tna.late', 'compliance'].includes(k)) mine[k] = { n: (mine[k]?.n ?? 0) + 1, last: mine[k]?.last ?? new Date(NOW - d * DAY - 3 * HOUR).toISOString() }; } }
    store.setSetting(T, 'reports.use', JSON.stringify({ since: new Date(NOW - 29 * DAY).toISOString(), days })); store.setSetting(T, 'reports.use.admin', JSON.stringify(mine));
    // Reports made with the report writer: one the organisation made standard, one shared with operators, one that is its maker's alone.
    const at = new Date(NOW - 5 * DAY).toISOString(), own = (id: string, owner: string, r: any) => ({ id, owner, params: {}, columns: [], where: [], having: [], sort: [], share: {}, createdAt: at, updatedAt: at, updatedBy: owner, ...r });
    // The reporting structure: all seven levels in use, and four views of the business.
    store.setSetting(T, 'reports.structure', JSON.stringify({ levels: Object.fromEntries(['company', 'region', 'branch', 'division', 'department', 'workgroup', 'supervisor'].map(l => [l, { on: true, label: l === 'workgroup' ? 'Work group' : l === 'branch' ? 'Campus' : l[0].toUpperCase() + l.slice(1) }])),
      views: [{ id: 'ops', name: 'Region, campus, department', levels: ['region', 'branch', 'department'] }, { id: 'line', name: 'Department and supervisor', levels: ['department', 'supervisor'] },
        { id: 'div', name: 'Division, department, work group', levels: ['division', 'department', 'workgroup'] }, { id: 'co', name: 'Company (employer)', levels: ['company'] }], defaultView: 'ops' }));
    store.setSetting(T, 'reports.custom', JSON.stringify([
      own('cr-late', 'admin', { name: 'Repeat latecomers, last 30 days', about: 'Everyone who was late more than twice, the most time lost first.', base: 'tna.late', period: 'last30', columns: ['date', 'name', 'employeeNo', 'shift', 'firstIn', 'lateMin'], group: { by: 'name', totals: [{ col: 'lateMin', fn: 'sum' }] }, having: [{ col: 'count', op: 'gt', value: '2' }], sort: [{ col: 'sum_lateMin', dir: 'desc' }], standard: true }),
      own('cr-refused', 'admin', { name: 'Refused at the door, by terminal, last 7 days', about: 'Where people are being turned away.', base: 'transactions', period: 'last7', columns: ['time', 'device', 'area', 'event', 'person', 'reason'], where: [{ col: 'event', op: 'contains', value: 'denied' }], group: { by: 'device', totals: [] }, sort: [{ col: 'count', dir: 'desc' }], share: { types: ['operator', 'guard'] } }),
      own('cr-contractors', 'oper.lindiwe', { name: 'Contractors on site now', base: 'onsite', params: { personKind: 'contractor' }, columns: ['name', 'company', 'area', 'since'], sort: [{ col: 'company', dir: 'asc' }] }),
    ]));
    step('30 days of report use for the Reports dashboard'); });
  step(`${nExt} extensions and employment categories; ${appr.days} timesheet days approved; a published roster of ${placed} shifts (version ${pub?.version ?? '?'}), ${opened.places ?? 0} open places, next week published too; ${asks} self-service requests; IN/OUT Board views and alerts`);
}

// ---- the terminals are simulated and empty at every start: the app sends everyone to them again when it starts in demo mode
(store.db as any).exec('delete from outbox'); (store.db as any).exec('pragma journal_mode=delete');
const count = (sql: string) => Number(((store.db as any).prepare(sql).get() as any).n);
console.log(`\nDone in ${((Date.now() - started) / 1000).toFixed(0)} seconds: ${FILE}`);
console.log(`  people ${count("select count(*) as n from person where tenant='demo'")}, terminals ${count("select count(*) as n from device where tenant='demo'")}, transactions ${count("select count(*) as n from event where tenant='demo'").toLocaleString('en-ZA')}, alarms ${count("select count(*) as n from alarm")}, visits ${count("select count(*) as n from visit")}`);
console.log(`\nSign in with any of these. The password of every account is:  ${PW}\n`);
let lastT = ''; for (const [t, u, label] of users) { if (t !== lastT) { console.log(`  Account "${t}"${t === SUP ? '  (the supplier side: clients and licences)' : ''}`); lastT = t; } console.log(`    ${u.padEnd(20)} ${label}`); }
console.log(`\nStart the app on this data:\n  ACCESSCTL_DEMO=1 ACCESSCTL_PLATFORM=supplier ACCESSCTL_SECRET_KEY=${KEY} ACCESSCTL_DB=${FILE} ACCESSCTL_BACKUP=off node --no-warnings src/main.ts\n`);
console.log('For demonstrations on your own computer only: the password is the same for every account and is printed above.');
process.exit(0);
