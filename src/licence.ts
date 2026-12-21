// Licensing: what each client (tenant) has bought, for how long, and how much of it they may use.
//
// Switched on by naming the platform tenant (ACCESSCTL_PLATFORM): the supplier's own tenant, whose full admins are
// "super admins". They set each client's level, limits, term and expiry. With no platform tenant named, licensing is off
// and everything is allowed (a single-company installation).
//
// What a level contains is a table the super admins can change. "Global Flexible" has no fixed content: its modules are
// ticked client by client.
import { randomBytes, type KeyObject } from 'node:crypto';
import { verifyLicence, readPublicKey, KeyError, type KeyLicence } from './licence-key.ts';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

export const FEATURES: Record<string, string> = {
  access: 'Access Register (access control): access groups and schedules',
  visitors: 'Visitors and contractors', tna: 'Time Register (time and attendance)', alerts: 'Email alerts', pdf: 'PDF reports', schedules: 'Reports emailed on a schedule',
  branding: 'Company name and logo', roles: 'User types with rights', apb: 'Anti-passback',
  agents: 'Site agents (terminals on remote networks)', ai: 'AI connection (MCP)', whatsapp: 'WhatsApp notices to hosts', emap: 'E-map and alarm panel',
  import: 'Import people from a CSV file', dooropen: 'Open a door from the screen', messaging: 'Social media and messaging contacts per person',
  occupancy: 'Occupancy limits per area', apbreports: 'Anti-passback reports', lifecycle: 'Automatic suspension for no activity, and its notices',
  keeprecords: 'Deleted people stay on record, with biometric data kept for a set time', blocklist: 'Block list, with an alarm and a notice when a block-listed person tries', telegram: 'Telegram notices to hosts', sso: 'Single sign-on for users (Microsoft, Google or another OpenID Connect provider)', compliance: 'Certificates, medicals, inductions and permits with expiry dates', regions: 'Regions: users limited to departments and branches',
  rollcall: 'Emergency roll call on a phone', webhooks: 'Webhooks: tell other systems what happens, as it happens', api: 'API keys for other systems', selfenrol: 'Face enrolment from the person\'s own phone, with a changing QR code at reception', idcards: 'ID card printing, with a choice of designs and optional photo retouch', shiftreg: 'Shift Register (rostering)', board: 'IN/OUT Board: who is in and out, personal views, and alerts when someone arrives', meetings: 'Meetings: room schedule and access for delegates from Microsoft 365 (Teams and Outlook) room bookings',
  // v0.115: parts that were in every level, or inside a larger module, and can now be left out of a level
  accessplus: 'Access profiles, locations, the access chart, profile roster, cloning groups and the Access dashboard', leave: 'Planned suspension periods (leave)', timeformat: 'Time format: minutes, hours and minutes, or decimals',
  rolelimits: 'A user type limited to sites or areas', masterfile: 'People details (masterfile) report', audit: 'Audit trail', ownaccess: 'Option: users cannot change their own access rights', filenames: 'File naming for reports and exports',
  extension: 'Extension number on a person', eventsdash: 'Events dashboard', structure: 'Reporting structure and Print by', repwriter: 'Report writer',
  tnaplus: 'Time Register Standard: authorisation in levels, pay groups and periods, hour categories, rules for one person, notes and rating, shift recognition, virtual clockings, payroll file formats, job costing and pay rate rules',
};

/**
 * The licence structure from v0.116 (JK, 21 Dec 2026): a Platform every client has, and add-on products, each bought at its own level.
 * Any mix is allowed. A level includes the levels below it in the same product. Each list is what that level ADDS.
 */
export const PRODUCTS: Record<string, { name: string; levels: Record<string, { name: string; adds: string[] }> }> = {
  platform: { name: 'Platform', levels: {
    basic: { name: 'Basic', adds: ['pdf', 'import', 'roles', 'sso'] },
    standard: { name: 'Standard', adds: ['audit', 'ownaccess', 'branding', 'alerts', 'schedules', 'filenames', 'structure', 'masterfile', 'extension', 'eventsdash', 'leave'] },
    enterprise: { name: 'Enterprise', adds: ['repwriter', 'agents', 'api', 'webhooks', 'ai', 'regions', 'rolelimits', 'messaging', 'keeprecords', 'lifecycle'] },
    global: { name: 'Global Enterprise', adds: [] } } },                                             // the dedicated server is planned; in the app it holds what Enterprise holds
  access: { name: 'Access Register', levels: {
    basic: { name: 'Basic', adds: ['access'] },
    standard: { name: 'Standard', adds: ['accessplus', 'apb', 'apbreports', 'selfenrol', 'rollcall', 'board'] },
    enterprise: { name: 'Enterprise', adds: ['dooropen', 'idcards', 'visitors', 'whatsapp', 'telegram', 'meetings', 'emap', 'occupancy', 'compliance', 'blocklist'] } } },
  time: { name: 'Time Register', levels: { basic: { name: 'Basic', adds: ['tna'] }, standard: { name: 'Standard', adds: ['timeformat', 'tnaplus'] } } },
  shift: { name: 'Shift Register', levels: { standard: { name: 'Standard', adds: ['shiftreg'] } } },
};
export type ProductLevels = Record<string, string>;
/** Checks a choice of products: the Platform is always there, the others are optional, and each names one of its own levels. */
export function checkProducts(input: any): ProductLevels {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'choose a level for the Platform, and for each add-on product the client has');
  const out: ProductLevels = {};
  for (const [p, def] of Object.entries(PRODUCTS)) { const v = input[p]; if (v === undefined || v === null || v === '') continue; if (typeof v !== 'string' || !(v in def.levels)) throw new HttpError(400, `${def.name} has no level "${v}": choose ${Object.values(def.levels).map(l => l.name).join(', ')}`); out[p] = v; }
  for (const k of Object.keys(input)) if (!(k in PRODUCTS)) throw new HttpError(400, `unknown product "${k}"`);
  if (!out.platform) throw new HttpError(400, 'every client has the Platform: choose Basic, Standard, Enterprise or Global Enterprise for it');
  return out;
}
/** The modules a choice of products gives: for each product, everything up to and including its level. */
export function productFeatures(products: ProductLevels): string[] {
  const got = new Set<string>();
  for (const [p, lv] of Object.entries(products)) { const def = PRODUCTS[p]; if (!def) continue; for (const [k, l] of Object.entries(def.levels)) { l.adds.forEach(f => got.add(f)); if (k === lv) break; } }
  return Object.keys(FEATURES).filter(f => got.has(f));
}
export const productNames = (products: ProductLevels) => Object.entries(PRODUCTS).filter(([p]) => products[p]).map(([p, d]) => `${d.name} ${d.levels[products[p]]?.name ?? products[p]}`).join(', ');
export const LEVELS: Record<string, string> = { basic: 'Basic', standard: 'Standard', enterprise: 'Enterprise', tr_business: 'Time Register Business', tr_plus: 'Time Register Business Plus', flexible: 'Global Flexible' };
/** The levels for time and attendance alone: terminals, enrolment and hours, with no access control. On these, every active person is on every terminal, at all hours. */
export const TIME_ONLY_LEVELS = ['tr_business', 'tr_plus'];
/** Starting point for the level table. Everything not listed here (people, terminals, events, access groups, dashboard, on-screen and CSV reports) is in every level. */
const WIDER = ['masterfile', 'audit', 'ownaccess', 'filenames', 'extension', 'eventsdash', 'structure', 'timeformat', 'tnaplus'];   // what Basic goes without, and every other level has
export const DEFAULT_LEVELS: Record<string, string[]> = { basic: ['access', 'tna', 'tnaplus', 'pdf', 'import', 'sso', 'roles'],
  standard: ['access', 'accessplus', 'tna', 'alerts', 'pdf', 'schedules', 'branding', 'apb', 'import', 'apbreports', 'rollcall', 'shiftreg', 'board', 'sso', 'selfenrol', 'roles', 'leave', ...WIDER], enterprise: Object.keys(FEATURES),
  tr_business: ['tna', 'alerts', 'pdf', 'schedules', 'branding', 'import', 'idcards', 'board', 'repwriter', ...WIDER], tr_plus: ['tna', 'alerts', 'pdf', 'schedules', 'branding', 'import', 'idcards', 'shiftreg', 'board', 'repwriter', ...WIDER] };
/** Levels that are sold as a hosted service only: no licence key is made or accepted for them. */
export const HOSTED_ONLY_LEVELS = ['basic'];
/** The module that marks the level table of v0.115. A table saved before it is replaced by the table above, once: the levels were redefined then. */
const TABLE_MARK = 'accessplus';
/** The modules that existed before v0.36. A level table or a flexible licence saved back then knows only these. */
const OLD_FEATURES = ['visitors', 'tna', 'alerts', 'pdf', 'schedules', 'branding', 'roles', 'apb', 'agents', 'ai', 'whatsapp', 'emap'];
/** What a record saved with an older list of modules is taken to mean for a module it could not know: things that used to be in every level stay,
 *  and what was split off anti-passback goes with anti-passback. Nobody loses something by an upgrade. */
const SPLIT: Record<string, string> = { occupancy: 'apb', apbreports: 'apb', accessplus: 'access', leave: 'lifecycle', timeformat: 'tna', rolelimits: 'roles', tnaplus: 'tna' };
const carriedOver = (had: string[], known: string[]) => ['access', 'import', 'dooropen', 'messaging', 'masterfile', 'audit', 'ownaccess', 'filenames', 'extension', 'eventsdash', 'structure', 'repwriter'].filter(f => !known.includes(f))
  .concat(Object.keys(SPLIT).filter(f => !known.includes(f) && (had.includes(SPLIT[f]) || (SPLIT[f] === 'access' && !known.includes('access')))));
const PLATFORM_KEY = '*platform';                                       // where settings that belong to no client are kept
const DAY = 86_400_000, GRACE_DAYS = 7, WARN_DAYS = 14, TRIAL_DAYS = 14;

export interface Licence {
  level: string; /** From v0.116: the level of the Platform and of each add-on product the client has. `level` is then 'products'. */ products?: ProductLevels; /** Global Flexible only: the modules ticked for this client. */ features?: string[]; /** The modules that existed when `features` was saved. */ known?: string[];
  /** Active employees and contractors allowed (visitors are not counted). null: no limit. */ maxPeople: number | null;
  maxDevices: number | null;
  term: 'monthly' | 'annual'; /** Last day the licence is valid, YYYY-MM-DD. Empty: no end date. */ validTo?: string;
  /** The supplier's half of the AI double knock. The client's admin still has to switch it on and create a key. */ ai: boolean;
  suspended?: boolean; note?: string;
}
export type LicenceStatus = 'off' | 'platform' | 'unlicensed' | 'trial' | 'nokey' | 'active' | 'expiring' | 'grace' | 'expired' | 'suspended';
export interface LicenceState {
  status: LicenceStatus; level: string; levelName: string; features: string[]; ai: boolean;
  maxPeople: number | null; people: number; maxDevices: number | null; devices: number;
  term?: string; validTo?: string; daysLeft?: number; /** A sentence for the client's admins when something needs attention. */ message?: string; readOnly: boolean;
}

export class LicenceService {
  private store: Store; readonly platformTenant?: string;
  /** The supplier's public keys, where this installation is licensed by signed keys (no platform tenant). */ private publicKeys: KeyObject[] = [];
  constructor(store: Store, platformTenant?: string, opts: { publicKeys?: string[] } = {}) { this.store = store; this.platformTenant = platformTenant?.trim() || undefined; this.publicKeys = (opts.publicKeys ?? []).filter(k => k && k.trim()).map(readPublicKey); }
  /** Licensed by signed keys: an installation the supplier does not run, with the supplier's public key in place. */
  get keyMode() { return !this.platformTenant && this.publicKeys.length > 0; }
  get enabled() { return !!this.platformTenant || this.keyMode; }
  /** This installation's own ID, shown on its licence screen. A key can be made for one installation only. */
  installId(): string { let id = this.store.getSetting(PLATFORM_KEY, 'installId'); if (!id) { id = randomBytes(6).toString('hex').toUpperCase().replace(/(.{4})(?=.)/g, '$1-'); this.store.setSetting(PLATFORM_KEY, 'installId', id); } return id; }
  /** The key an account holds, checked: the licence in it, or why it is not good. */
  keyOf(tenant: string): { key?: KeyLicence; problem?: string } {
    const raw = this.store.getSetting(tenant, 'licence.key'); if (!raw) return {};
    try { return { key: this.fits(tenant, verifyLicence(raw, this.publicKeys)) }; } catch (e: any) { return { problem: e.message }; }
  }
  private fits(tenant: string, k: KeyLicence): KeyLicence {
    if (k.installId && k.installId.replace(/-/g, '').toUpperCase() !== this.installId().replace(/-/g, '')) throw new KeyError(`This key was issued for another installation (${k.installId}). This one is ${this.installId()}.`);
    if (k.tenant && k.tenant !== tenant) throw new KeyError(`This key was issued for the account "${k.tenant}", not "${tenant}".`);
    for (const f of k.features ?? []) if (!(f in FEATURES)) throw new KeyError('This key names a module this version does not have. Update TracRegisterOne, then enter the key again.');
    return k;
  }
  /** Enter a licence key. It is checked before it is kept; a key that is not good changes nothing. */
  applyKey(tenant: string, key: unknown, actor = 'system'): KeyLicence {
    if (!this.keyMode) throw new HttpError(400, 'this installation is not licensed by keys');
    let k: KeyLicence; try { k = this.fits(tenant, verifyLicence(String(key ?? ''), this.publicKeys)); } catch (e: any) { throw new HttpError(400, e.message); }
    if (k.products ? k.products.platform === 'basic' : HOSTED_ONLY_LEVELS.includes(k.level)) throw new HttpError(400, `${k.products ? 'Platform Basic' : LEVELS[k.level]} is a hosted level: it is not licensed by key on a client's own server.`);
    this.store.setSetting(tenant, 'licence.key', String(key).replace(/\s+/g, ''));
    this.store.audit(tenant, actor, 'licence.key', { id: k.id, customer: k.customer, level: k.level, maxPeople: k.maxPeople, maxDevices: k.maxDevices, validTo: k.validTo ?? null });
    return k;
  }
  isPlatform(tenant: string) { return this.enabled && tenant === this.platformTenant; }

  /** Which modules each fixed level contains. */
  levels(): Record<string, string[]> {
    const raw = this.keyMode ? null : this.store.getSetting(PLATFORM_KEY, 'levels'), parsed = raw ? JSON.parse(raw) : {}, saved = raw && !(parsed.known ?? []).includes(TABLE_MARK) ? {} : parsed, known: string[] = saved.known ?? OLD_FEATURES;   // with keys, what a level holds is the product's own table: it cannot be changed on the installation
    return Object.fromEntries(Object.keys(DEFAULT_LEVELS).map(k => { const had: string[] = saved[k] ?? DEFAULT_LEVELS[k], all = saved[k] ? [...had, ...carriedOver(had, known)] : had; return [k, Object.keys(FEATURES).filter(f => all.includes(f))]; }));
  }
  setLevels(input: any, actor = 'system') {
    const next: Record<string, string[]> = {};
    for (const k of Object.keys(DEFAULT_LEVELS)) {
      const v = input?.[k] === undefined && TIME_ONLY_LEVELS.includes(k) ? this.levels()[k] : input?.[k]; if (!Array.isArray(v) || !v.every(f => typeof f === 'string' && f in FEATURES)) throw new HttpError(400, `the modules for ${LEVELS[k]} are not valid`);
      if (TIME_ONLY_LEVELS.includes(k) && v.includes('access')) throw new HttpError(400, `${LEVELS[k]} is the level without access control: choose Basic, Standard or Enterprise for that`);
      next[k] = Object.keys(FEATURES).filter(f => v.includes(f) || (f === 'access' && !TIME_ONLY_LEVELS.includes(k)));   // access control is what Basic, Standard and Enterprise are: it cannot be unticked there
    }
    this.store.setSetting(PLATFORM_KEY, 'levels', JSON.stringify({ ...next, known: Object.keys(FEATURES) }));
    this.store.audit(this.platformTenant ?? PLATFORM_KEY, actor, 'licence.levels', next);
    return next;
  }

  get(tenant: string): Licence | undefined {
    if (this.keyMode) { const k = this.keyOf(tenant).key; return k ? { level: k.products ? 'products' : k.level, products: k.products, features: k.products ? undefined : k.features && !k.features.includes('access') ? ['access', ...k.features] : k.features, known: k.features ? Object.keys(FEATURES) : undefined, maxPeople: k.maxPeople, maxDevices: k.maxDevices, term: k.term ?? 'annual', validTo: k.validTo, ai: k.ai === true, note: k.customer } : undefined; }
    const raw = this.store.getSetting(tenant, 'licence'); return raw ? JSON.parse(raw) : undefined;
  }
  set(tenant: string, input: any, actor = 'system'): Licence {
    if (this.isPlatform(tenant)) throw new HttpError(400, 'the platform tenant needs no licence');
    if (this.keyMode) throw new HttpError(400, 'this installation is licensed by a key from the supplier: enter the key under Settings');
    const products = input?.products ? checkProducts(input.products) : undefined;
    const level = products ? 'products' : String(input?.level ?? ''); if (!products && !(level in LEVELS)) throw new HttpError(400, 'choose a level for the Platform, and for each add-on product the client has');
    const limit = (v: any, what: string): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw new HttpError(400, `the number of ${what} must be a whole number, or empty for no limit`);
      return n;
    };
    const term = input.term ?? 'monthly'; if (term !== 'monthly' && term !== 'annual') throw new HttpError(400, 'the term is monthly or annual');
    let validTo: string | undefined;
    if (input.validTo) { validTo = String(input.validTo); if (!/^\d{4}-\d\d-\d\d$/.test(validTo) || Number.isNaN(Date.parse(validTo + 'T00:00:00Z'))) throw new HttpError(400, 'the end date must look like 2027-01-31'); }
    let features: string[] | undefined;
    if (level === 'flexible') { const f = input.features ?? []; if (!Array.isArray(f) || !f.every((x: any) => typeof x === 'string' && x in FEATURES)) throw new HttpError(400, 'unknown module'); features = Object.keys(FEATURES).filter(x => f.includes(x)); }
    const lic: Licence = { level, products, features, known: features ? Object.keys(FEATURES) : undefined, maxPeople: limit(input.maxPeople, 'people'), maxDevices: limit(input.maxDevices, 'terminals'), term, validTo, ai: input.ai === true, suspended: input.suspended === true || undefined,
      note: typeof input.note === 'string' ? input.note.trim().slice(0, 200) || undefined : undefined };
    this.store.setSetting(tenant, 'licence', JSON.stringify(lic));
    this.store.audit(this.platformTenant ?? tenant, actor, 'licence.set', { tenant, ...lic });
    this.store.audit(tenant, 'supplier', 'licence.changed', { level: products ? productNames(products) : LEVELS[level], maxPeople: lic.maxPeople, maxDevices: lic.maxDevices, term, validTo, ai: lic.ai, suspended: !!lic.suspended }); // the client sees that it changed, not who at the supplier did it
    return lic;
  }
  /** Move the end date on by one term, from the current end date or from today if that has passed. */
  renew(tenant: string, actor = 'system', now = Date.now()): Licence {
    const lic = this.get(tenant); if (!lic) throw new HttpError(404, 'this client has no licence yet');
    const today = new Date(now).toISOString().slice(0, 10), from = lic.validTo && lic.validTo > today ? lic.validTo : today, d = new Date(from + 'T00:00:00Z');
    const day = d.getUTCDate(); d.setUTCDate(1);
    if (lic.term === 'annual') d.setUTCFullYear(d.getUTCFullYear() + 1); else d.setUTCMonth(d.getUTCMonth() + 1);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));   // 31 January + 1 month = 28 February, not 3 March
    return this.set(tenant, { ...lic, validTo: d.toISOString().slice(0, 10), suspended: false }, actor);
  }

  /** People who count towards the licence: active employees and contractors. Visitors, and suspended or expired people, do not. */
  usage(tenant: string) { return { people: this.store.listPeople(tenant).filter(p => p.status === 'active' && p.kind !== 'visitor').length, devices: this.store.listDevices(tenant).length }; }

  state(tenant: string, now = Date.now()): LicenceState {
    const all = Object.keys(FEATURES), u = this.usage(tenant), open = { features: all, ai: true, maxPeople: null, maxDevices: null, ...u, readOnly: false };
    if (!this.enabled) return { status: 'off', level: '', levelName: '', ...open };
    if (this.isPlatform(tenant)) return { status: 'platform', level: '', levelName: 'Platform', ...open };
    const lic = this.get(tenant);
    if (!lic && this.keyMode) {                                      // no key yet, or one that is not good: a trial with everything, then view only
      const problem = this.keyOf(tenant).problem; let start = Number(this.store.getSetting(tenant, 'licence.trialStart')); if (!start) { start = now; this.store.setSetting(tenant, 'licence.trialStart', String(now)); }
      const left = TRIAL_DAYS - Math.floor((now - start) / DAY), where = ' Enter the licence key from your supplier under Settings > Licence key.';
      if (left > 0) return { status: 'trial', level: '', levelName: 'Trial', ...open, ai: false, daysLeft: left, message: (problem ? problem + ' ' : '') + `Trial: ${left} day(s) left.` + where };
      return { status: 'nokey', level: '', levelName: 'No licence', features: [], ai: false, maxPeople: 0, maxDevices: 0, ...u, readOnly: true, message: (problem ?? 'The trial has ended.') + ' Everything can be viewed, nothing can be changed. Doors and terminals keep working.' + where };
    }
    if (!lic) return { status: 'unlicensed', level: '', levelName: 'No licence set', ...open, ai: false };  // a client from before licensing: keeps working until the supplier sets a licence, but AI needs the explicit knock
    const ticked = lic.features ?? [], features = lic.level === 'flexible' ? Object.keys(FEATURES).filter(f => ticked.includes(f) || carriedOver(ticked, lic.known ?? OLD_FEATURES).includes(f)) : lic.products ? productFeatures(lic.products) : this.levels()[lic.level] ?? [], levelName = lic.products ? productNames(lic.products) : LEVELS[lic.level];
    const base = { level: lic.level, levelName, features, ai: lic.ai && features.includes('ai'), maxPeople: lic.maxPeople, maxDevices: lic.maxDevices, ...u, term: lic.term, validTo: lic.validTo };
    if (lic.suspended) return { ...base, status: 'suspended', ai: false, readOnly: true, message: 'This licence is suspended. Everything can be viewed, nothing can be changed. Please contact your supplier.' };
    const over = [lic.maxPeople !== null && u.people > lic.maxPeople ? `${u.people} active people (licence: ${lic.maxPeople})` : '', lic.maxDevices !== null && u.devices > lic.maxDevices ? `${u.devices} terminals (licence: ${lic.maxDevices})` : ''].filter(Boolean);
    const overMsg = over.length ? `You are over your licence: ${over.join(' and ')}. Nothing stops working, but no more can be added.` : undefined;
    if (!lic.validTo) return { ...base, status: 'active', readOnly: false, message: overMsg };
    const daysLeft = Math.floor((Date.parse(lic.validTo + 'T23:59:59Z') - now) / DAY);
    if (daysLeft < -GRACE_DAYS) return { ...base, status: 'expired', daysLeft, ai: false, readOnly: true, message: `The licence ended on ${lic.validTo}. Everything can be viewed, nothing can be changed. Doors and terminals keep working. Please contact your supplier to renew.` };
    if (daysLeft < 0) return { ...base, status: 'grace', daysLeft, readOnly: false, message: `The licence ended on ${lic.validTo}. It keeps working for ${GRACE_DAYS + daysLeft + 1} more day(s). Please contact your supplier to renew.` };
    if (daysLeft <= WARN_DAYS) return { ...base, status: 'expiring', daysLeft, readOnly: false, message: overMsg ?? `The licence ends on ${lic.validTo} (${daysLeft === 0 ? 'today' : `in ${daysLeft} day(s)`}).` };
    return { ...base, status: 'active', daysLeft, readOnly: false, message: overMsg };
  }
  /** A client on a Time Register level: no access control, so every active person belongs on every terminal. Goes by the level itself, never by a lapsed or missing licence. */
  timeOnly(tenant: string) { if (!this.enabled || this.isPlatform(tenant)) return false; const l = this.get(tenant); if (!l) return false;
    if (l.products) return !l.products.access && !!l.products.time;   // time and attendance without Access Register: everyone is on every terminal
    return l.level === 'flexible' ? !!l.features && !!l.known?.includes('access') && !l.features.includes('access') : TIME_ONLY_LEVELS.includes(l.level); }
  has(tenant: string, feature: string, now = Date.now()) { return this.state(tenant, now).features.includes(feature); }
  /** Refuse something the client's level does not include. */
  require(tenant: string, feature: string, now = Date.now()) {
    const s = this.state(tenant, now);
    if (!s.features.includes(feature)) throw new HttpError(403, `${FEATURES[feature]} is not part of your licence (${s.levelName}). Contact your supplier to add it.`);
  }
  /** Refuse changes while the licence is expired or suspended. Viewing, and the doors themselves, are never stopped. */
  requireWritable(tenant: string, now = Date.now()) { const s = this.state(tenant, now); if (s.readOnly) throw new HttpError(403, s.message ?? 'The licence does not allow changes.'); }
  /** Refuse one more active person or terminal than the licence allows. */
  checkAdd(tenant: string, what: 'person' | 'device', now = Date.now()) {
    const s = this.state(tenant, now), max = what === 'person' ? s.maxPeople : s.maxDevices, have = what === 'person' ? s.people : s.devices;
    if (max !== null && have >= max) throw new HttpError(403, what === 'person'
      ? `Your licence allows ${max} active people and you have ${have}. Suspend or remove someone, or contact your supplier for more.`
      : `Your licence allows ${max} terminal(s) and you have ${have}. Contact your supplier for more.`);
  }

  /** Every client with its licence and usage, for the super admins. */
  overview(now = Date.now()) {
    return this.store.allTenants().filter(t => t !== PLATFORM_KEY && !this.isPlatform(t)).sort().map(t => ({ tenant: t, licence: this.get(t) ?? null, ...this.state(t, now), admins: this.store.countAdmins(t) }));
  }
}
