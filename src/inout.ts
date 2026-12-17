// IN/OUT Board. Who is in and who is out, for a reception desk or anyone who needs to find a colleague.
//  - Presence is kept per person and per location: the site as a whole, and each area. Someone can be IN on site
//    and OUT of the workshop. It follows the recorded events; nothing is assumed (midnight does not send anyone home).
//  - Each signed-in user keeps their own named views: who appears (departments, individuals, exclusions) and how.
//    A view never widens what the user may see.
//  - "Notify me when": a user asks to be told when one person next enters a site or an area. The server matches
//    the events, so it works with the board closed. An alert is only ever raised by a new arrival, never by a
//    snapshot, a refused swipe, a repeat read or an old event arriving late.
//  - Evidence: a terminal either confirms that the person went through, or it only says that access was granted.
//    The two are never mixed up: a grant is called "Access granted", and can only raise an alert of that name.
import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { AccessEvent, Person } from './types.ts';
import { isTimeZone, zoneOffsetMinutes } from './time.ts';

export type State = 'in' | 'out' | 'unknown';
export type Evidence = 'passage' | 'granted';
interface Mark { s: 'in' | 'out'; at: string; dev: string; ev: Evidence }
interface Presence { site?: Mark; areas: Record<string, Mark> }
export interface BoardSettings {
  /** What the site is called on the board. */ siteName: string; tz: string;
  /** Terminals on the edge of the site. Empty: every terminal counts. */ perimeter: string[];
  /** Terminals that confirm the person went through (a turnstile that reports the turn, say). */ passage: string[];
  /** Allow alerts on "access granted" where passage is not confirmed. They are always named as such. */ grantAlerts: boolean;
  /** Who may ask for alerts on a site entry, and on an area entry. */ alertRole: 'all' | 'operator' | 'admin'; areaAlertRole: 'all' | 'operator' | 'admin';
  /** Longest a repeating alert may run, in days, and how late an event may arrive and still raise an alert, in minutes. */ maxDays: number; delayMinutes: number;
}
export interface View {
  id: string; name: string; /** 'site', or an area. */ loc: string;
  all: boolean; departments: string[]; people: string[]; exclude: string[];
  layout: 'columns' | 'compact' | 'table' | 'list'; phoneLayout: 'columns' | 'compact' | 'table' | 'list'; group: boolean; nameFmt: 'first' | 'last';
  columns: string[]; sort: 'surname' | 'first' | 'department' | 'status' | 'since' | 'manual'; desc: boolean; sortKeys: string[]; pins: string[]; order: string[];
  status: 'all' | State; density: 'standard' | 'compact'; collapsed: string[]; rev: number; editedAt: string;
  /** Show each person's photo, and their email address under the name. */ photos?: boolean; emails?: boolean;
}
export interface AlertRule {
  id: string; owner: string; personId: string; loc: string; kind: 'entry' | 'granted'; freq: 'next' | 'every';
  expiresAt: string; days?: number[]; from?: string; to?: string; email: boolean;
  state: 'active' | 'paused' | 'completed' | 'expired' | 'cancelled'; createdAt: string; activatedAt: string; completedBy?: string; fired: number; missed: number;
}
export interface Notice { id: string; key: string; ruleIds: string[]; personId: string; name: string; where: string[]; kind: 'entry' | 'granted'; at: string; createdAt: string; readAt?: string; email?: 'sent' | 'failed' | 'pending'; emailError?: string }

/** What a view can be sorted by, level after level. `status` puts people who are in first, `statusOut` people who are out; `since` the latest change first. */
export const SORT_KEYS = ['status', 'statusOut', 'surname', 'first', 'department', 'position', 'branch', 'extension', 'since'];
const DAY = 86_400_000, COLUMNS = ['department', 'position', 'extension', 'phone', 'email', 'branch', 'since'], MAX_VIEWS = 30, LOOKBACK = 30;
const tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
/** Lower case, accents taken off: "Zoë" matches "zoe". */
export const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const RANK: Record<string, number> = { all: 0, viewer: 0, operator: 1, admin: 2 };
type Mine = (personId: string) => boolean;

export class InOutService {
  private svc: AccessService;
  private cache = new Map<string, Map<string, Presence>>();
  private cfg = new Map<string, BoardSettings>();
  /** Whether a client's licence has the board. Absent: always. */ licensed?: (tenant: string) => boolean;
  /** Sends an email. Absent: there is no email channel. */ mail?: (tenant: string, to: string, subject: string, text: string) => Promise<void>;
  /** A user's email address, and whether the account still exists. */ account?: (tenant: string, username: string) => { email?: string } | undefined;
  constructor(svc: AccessService) {
    this.svc = svc;
    svc.subscribe((t, e) => { try { this.onEvent(t, e); } catch (err) { console.error('in/out board error', t, err); } });
  }

  private read<T>(tenant: string, key: string, empty: T): T { try { const raw = this.svc.store.getSetting(tenant, key); return raw ? JSON.parse(raw) as T : empty; } catch { return empty; } }
  private write(tenant: string, key: string, v: unknown) { this.svc.store.setSetting(tenant, key, JSON.stringify(v)); }

  // ---- settings
  settings(tenant: string): BoardSettings {
    let s = this.cfg.get(tenant); if (s) return s;
    const v = this.read<Partial<BoardSettings>>(tenant, 'inout.settings', {}), known = new Set(this.svc.store.listDevices(tenant).map(d => d.id));
    const tz = typeof v.tz === 'string' && isTimeZone(v.tz) ? v.tz : this.svc.store.listDevices(tenant).find(d => d.timeZone)?.timeZone ?? 'Africa/Johannesburg';
    const role = (x: unknown, d: 'all' | 'operator' | 'admin') => (x === 'all' || x === 'operator' || x === 'admin' ? x : d);
    s = { siteName: tidy(v.siteName, 60) || 'Site', tz, perimeter: (v.perimeter ?? []).filter(x => known.has(x)), passage: (v.passage ?? []).filter(x => known.has(x)), grantAlerts: v.grantAlerts === true,
      alertRole: role(v.alertRole, 'operator'), areaAlertRole: role(v.areaAlertRole, 'admin'), maxDays: Number.isInteger(v.maxDays) && v.maxDays! >= 1 && v.maxDays! <= 366 ? v.maxDays! : 30,
      delayMinutes: Number.isInteger(v.delayMinutes) && v.delayMinutes! >= 1 && v.delayMinutes! <= 120 ? v.delayMinutes! : 5 };
    this.cfg.set(tenant, s); return s;
  }
  setSettings(tenant: string, input: any, actor = 'system'): BoardSettings {
    const cur = this.settings(tenant), known = new Set(this.svc.store.listDevices(tenant).map(d => d.id));
    const ids = (v: unknown, what: string, d: string[]) => { if (v === undefined) return d; if (!Array.isArray(v) || !v.every(x => typeof x === 'string' && known.has(x))) throw new HttpError(400, `choose the ${what} from the list of terminals`); return [...new Set(v as string[])]; };
    const role = (v: unknown, d: BoardSettings['alertRole']) => { if (v === undefined) return d; if (v !== 'all' && v !== 'operator' && v !== 'admin') throw new HttpError(400, 'who may ask for alerts must be everyone, operators or administrators'); return v; };
    const int = (v: unknown, d: number, min: number, max: number, what: string) => { if (v === undefined) return d; const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${what} must be a whole number from ${min} to ${max}`); return n; };
    if (input?.tz !== undefined && (typeof input.tz !== 'string' || !isTimeZone(input.tz))) throw new HttpError(400, 'time zone must be a name such as Africa/Johannesburg');
    const next: BoardSettings = { siteName: input?.siteName === undefined ? cur.siteName : tidy(input.siteName, 60) || 'Site', tz: input?.tz ?? cur.tz,
      perimeter: ids(input?.perimeter, 'site entrances', cur.perimeter), passage: ids(input?.passage, 'terminals that confirm passage', cur.passage), grantAlerts: input?.grantAlerts === undefined ? cur.grantAlerts : input.grantAlerts === true,
      alertRole: role(input?.alertRole, cur.alertRole), areaAlertRole: role(input?.areaAlertRole, cur.areaAlertRole), maxDays: int(input?.maxDays, cur.maxDays, 1, 366, 'the longest repeating alert'), delayMinutes: int(input?.delayMinutes, cur.delayMinutes, 1, 120, 'the delay limit') };
    this.write(tenant, 'inout.settings', next); this.cfg.set(tenant, next); this.cache.delete(tenant);   // which terminals count has changed: work presence out again
    this.svc.store.audit(tenant, actor, 'inout.settings', { perimeter: next.perimeter.length, passage: next.passage.length, grantAlerts: next.grantAlerts });
    return next;
  }

  // ---- presence
  /** Takes one event into a person's presence. Returns the locations the person has just entered. An older event than the one a state rests on changes nothing. */
  private apply(tenant: string, all: Map<string, Presence>, e: AccessEvent): { loc: string; ev: Evidence }[] {
    if (e.type !== 'access_granted' || !e.userId || (e.direction !== 'in' && e.direction !== 'out')) return [];
    const s = this.settings(tenant), ev: Evidence = s.passage.includes(e.deviceId) ? 'passage' : 'granted', entered: { loc: string; ev: Evidence }[] = [];
    let p = all.get(e.userId); if (!p) { p = { areas: {} }; all.set(e.userId, p); }
    const mark: Mark = { s: e.direction, at: e.time, dev: e.deviceId, ev };
    const late = (cur?: Mark) => !!cur && e.time < cur.at;
    if (!s.perimeter.length || s.perimeter.includes(e.deviceId)) {
      if (!late(p.site)) {
        if (e.direction === 'in') { if (p.site?.s !== 'in') { p.site = mark; entered.push({ loc: 'site', ev }); } }   // already inside: the first time stands
        else { if (p.site?.s !== 'out') p.site = mark; for (const a of Object.keys(p.areas)) if (p.areas[a].s === 'in' && !late(p.areas[a])) p.areas[a] = { ...mark }; }   // leaving the site leaves every area in it
      }
    }
    if (e.areaId && !late(p.areas[e.areaId])) {
      const cur = p.areas[e.areaId];
      if (e.direction === 'in') { if (cur?.s !== 'in') { p.areas[e.areaId] = mark; entered.push({ loc: e.areaId, ev }); } }
      else if (cur?.s !== 'out') p.areas[e.areaId] = mark;
    }
    return entered;
  }
  private presence(tenant: string, now = Date.now()): Map<string, Presence> {
    let all = this.cache.get(tenant); if (all) return all;
    all = new Map();
    for (const e of this.svc.store.eventsBetween(tenant, new Date(now - LOOKBACK * DAY).toISOString(), new Date(now + DAY).toISOString())) this.apply(tenant, all, e);
    this.cache.set(tenant, all); return all;
  }
  private markAt(p: Presence | undefined, loc: string): Mark | undefined { return loc === 'site' ? p?.site : p?.areas[loc]; }

  /** The time now. Tests set it. */ clock: () => number = () => Date.now();
  private onEvent(tenant: string, e: AccessEvent, now = this.clock()) {
    if (this.licensed && !this.licensed(tenant)) return;
    const had = this.cache.has(tenant), all = this.presence(tenant, now);
    // A cache built just now already holds this event, so it cannot tell us whether the person has only now come in. Work that out from the events before it.
    let entered: { loc: string; ev: Evidence }[];
    if (had) entered = this.apply(tenant, all, e);
    else { const before = new Map<string, Presence>(); for (const x of this.svc.store.eventsBetween(tenant, new Date(now - LOOKBACK * DAY).toISOString(), new Date(now + DAY).toISOString())) if (!(x.deviceId === e.deviceId && x.deviceEventId === e.deviceEventId)) this.apply(tenant, before, x);
      entered = this.apply(tenant, before, e); this.cache.set(tenant, before); }
    if (entered.length && e.userId) this.match(tenant, e, entered, now);
  }

  // ---- people and views
  /** Who can be on a board: employees and contractors. Visitors have their own screen. */
  private staff(tenant: string, mine: Mine): Person[] { return this.svc.store.listPeople(tenant).filter(p => (p.kind === 'employee' || p.kind === 'contractor') && p.status === 'active' && mine(p.id)); }
  locations(tenant: string): { id: string; name: string }[] {
    const s = this.settings(tenant);
    return [{ id: 'site', name: s.siteName }, ...this.svc.areaNames(tenant).map(a => ({ id: a, name: `${s.siteName}, ${a}` }))];
  }
  private locName(tenant: string, loc: string) { return this.locations(tenant).find(l => l.id === loc)?.name ?? this.settings(tenant).siteName; }
  private doc(tenant: string, owner: string): { views: View[]; defaultId?: string } { const d = this.read<{ views: View[]; defaultId?: string }>(tenant, 'inout.views.' + owner, { views: [] }); return { views: Array.isArray(d.views) ? d.views : [], defaultId: d.defaultId }; }
  views(tenant: string, owner: string) { const d = this.doc(tenant, owner); return { views: d.views, defaultId: d.views.some(v => v.id === d.defaultId) ? d.defaultId : undefined }; }

  private shape(tenant: string, owner: string, input: any, old?: View): View {
    const d = this.doc(tenant, owner), name = tidy(input?.name, 60);
    if (!name) throw new HttpError(400, 'give the view a name');
    if (d.views.some(v => v.id !== old?.id && v.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, `you already have a view called "${name}"`);
    const loc = input?.loc ?? old?.loc ?? 'site'; if (!this.locations(tenant).some(l => l.id === loc)) throw new HttpError(400, 'choose the site or one of its areas');
    const strs = (v: unknown, d0: string[], max: number, what: string) => { if (v === undefined) return d0; if (!Array.isArray(v) || v.length > max || !v.every(x => typeof x === 'string' && x.length <= 120)) throw new HttpError(400, `${what} is not a valid list`); return [...new Set(v as string[])]; };
    const pick = <T extends string>(v: unknown, options: readonly T[], d0: T, what: string): T => { if (v === undefined) return d0; if (!options.includes(v as T)) throw new HttpError(400, `${what} is not one of the choices`); return v as T; };
    const LAY = ['columns', 'compact', 'table', 'list'] as const;
    /* a list of sort levels replaces the single order; a change that sends only the single order (an older page) clears the list */
    const keys = input?.sortKeys === undefined ? (input?.sort === undefined ? old?.sortKeys ?? [] : []) : strs(input.sortKeys, [], 4, 'the sort order');
    if (keys.some(k => !SORT_KEYS.includes(k))) throw new HttpError(400, 'the sort order is not one of the choices');
    return { id: old?.id ?? randomUUID(), name, loc, all: input?.all === undefined ? old?.all ?? false : input.all === true,
      departments: strs(input?.departments, old?.departments ?? [], 200, 'departments'), people: strs(input?.people, old?.people ?? [], 2000, 'the people added'), exclude: strs(input?.exclude, old?.exclude ?? [], 2000, 'the people left out'),
      layout: pick(input?.layout, LAY, old?.layout ?? 'columns', 'the layout'), phoneLayout: pick(input?.phoneLayout, LAY, old?.phoneLayout ?? 'list', 'the phone layout'), group: input?.group === undefined ? old?.group ?? true : input.group === true,
      nameFmt: pick(input?.nameFmt, ['first', 'last'] as const, old?.nameFmt ?? 'first', 'the name format'), columns: strs(input?.columns, old?.columns ?? ['department', 'since'], 10, 'the columns').filter(c => COLUMNS.includes(c)),
      sort: pick(input?.sort, ['surname', 'first', 'department', 'status', 'since', 'manual'] as const, old?.sort ?? 'surname', 'the sort order'), desc: input?.desc === undefined ? old?.desc ?? false : input.desc === true, sortKeys: keys,
      pins: strs(input?.pins, old?.pins ?? [], 200, 'the pinned people'), order: strs(input?.order, old?.order ?? [], 5000, 'the manual order'), status: pick(input?.status, ['all', 'in', 'out', 'unknown'] as const, old?.status ?? 'all', 'the status filter'),
      density: pick(input?.density, ['standard', 'compact'] as const, old?.density ?? 'standard', 'the density'), collapsed: strs(input?.collapsed, old?.collapsed ?? [], 200, 'the collapsed groups'), photos: input?.photos === undefined ? old?.photos ?? false : input.photos === true, emails: input?.emails === undefined ? old?.emails ?? false : input.emails === true, rev: (old?.rev ?? 0) + 1, editedAt: new Date().toISOString() };
  }
  /** Make a view, or change one. A change must carry the revision it started from: an older copy cannot silently overwrite a newer one. */
  saveView(tenant: string, owner: string, input: any): View {
    const d = this.doc(tenant, owner), old = input?.id ? d.views.find(v => v.id === input.id) : undefined;
    if (input?.id && !old) throw new HttpError(404, 'view not found');
    if (old && Number(input.rev) !== old.rev) throw new HttpError(409, 'This view was changed on another device since you opened it. Reload the latest, or save yours as a new view.');
    if (!old && d.views.length >= MAX_VIEWS) throw new HttpError(409, `you can keep up to ${MAX_VIEWS} views`);
    const v = this.shape(tenant, owner, input, old);
    const views = old ? d.views.map(x => (x.id === old.id ? v : x)) : [...d.views, v];
    this.write(tenant, 'inout.views.' + owner, { views, defaultId: input?.makeDefault === true ? v.id : d.defaultId }); return v;
  }
  removeView(tenant: string, owner: string, id: string) { const d = this.doc(tenant, owner); if (!d.views.some(v => v.id === id)) throw new HttpError(404, 'view not found'); this.write(tenant, 'inout.views.' + owner, { views: d.views.filter(v => v.id !== id), defaultId: d.defaultId === id ? undefined : d.defaultId }); return { ok: true, wasDefault: d.defaultId === id }; }
  setDefault(tenant: string, owner: string, id: string | null) { const d = this.doc(tenant, owner); if (id && !d.views.some(v => v.id === id)) throw new HttpError(404, 'view not found'); this.write(tenant, 'inout.views.' + owner, { views: d.views, defaultId: id ?? undefined }); return { ok: true }; }
  orderViews(tenant: string, owner: string, ids: unknown) { const d = this.doc(tenant, owner); if (!Array.isArray(ids) || ids.length !== d.views.length || !d.views.every(v => ids.includes(v.id))) throw new HttpError(400, 'send every view once, in the new order'); this.write(tenant, 'inout.views.' + owner, { views: (ids as string[]).map(i => d.views.find(v => v.id === i)!), defaultId: d.defaultId }); return { ok: true }; }

  /** Who a view's rules bring in, and why. Exclusions come off the combined list; then anyone inactive or outside what this user may see. A person picked by name is never a way round that. */
  members(tenant: string, rules: { all?: boolean; departments?: string[]; people?: string[]; exclude?: string[] }, mine: Mine): { person: Person; why: string[] }[] {
    const depts = new Set(rules.departments ?? []), picked = new Set(rules.people ?? []), out = new Set(rules.exclude ?? []);
    return this.staff(tenant, mine).map(p => {
      const why: string[] = []; if (rules.all) why.push('All staff'); if (p.department && depts.has(p.department)) why.push(p.department); if (picked.has(p.id)) why.push('Added individually');
      return { person: p, why };
    }).filter(x => x.why.length && !out.has(x.person.id));
  }
  departments(tenant: string, mine: Mine): string[] { return [...new Set(this.staff(tenant, mine).map(p => p.department || 'Other'))].sort((a, b) => a.localeCompare(b)); }

  private matches(p: Person, q: string): boolean {
    const words = fold(q).split(/[\s,]+/).filter(Boolean); if (!words.length) return true;
    const hay = [fold(p.firstName), fold(p.lastName), fold(p.knownAs ?? '')], digits = (p.phone ?? '').replace(/\D/g, ''), ext = (p.extension ?? '').replace(/\D/g, '');
    return words.every(w => hay.some(x => x.includes(w)) || (/^\d{2,}$/.test(w) && (digits.includes(w) || ext.includes(w))));
  }
  private row(tenant: string, p: Person, loc: string, all: Map<string, Presence>, extra: { why?: string[]; pinned?: boolean; bell?: boolean } = {}) {
    const m = this.markAt(all.get(p.id), loc);
    return { id: p.id, first: p.firstName, last: p.lastName, department: p.department || 'Other', position: p.position ?? '', extension: p.extension ?? '', phone: p.phone ?? '', email: p.email ?? '', hasPhoto: !!p.photoAt, branch: p.branch ?? '',
      state: (m?.s ?? 'unknown') as State, since: m?.at, evidence: m?.ev, ...extra };
  }
  /** The board for one view (or, with no view, everyone this user may see). Search and the department filter are applied before counting; the status tab only narrows the rows. */
  board(tenant: string, owner: string, q: { viewId?: string; search?: string; department?: string; status?: string }, mine: Mine, now = Date.now()) {
    const d = this.views(tenant, owner), view = q.viewId === 'directory' ? undefined : d.views.find(v => v.id === (q.viewId ?? d.defaultId));
    if (q.viewId && q.viewId !== 'directory' && !view) throw new HttpError(404, 'view not found');
    const loc = view?.loc ?? 'site', all = this.presence(tenant, now), bells = new Set(this.rules(tenant).filter(r => r.owner === owner && r.state === 'active').map(r => r.personId));
    const members = view ? this.members(tenant, view, mine) : this.staff(tenant, mine).map(person => ({ person, why: ['All staff'] }));
    const pins = view?.pins ?? [];
    let rows = members.filter(x => this.matches(x.person, q.search ?? '') && (!q.department || (x.person.department || 'Other') === q.department))
      .map(x => this.row(tenant, x.person, loc, all, { why: x.why, pinned: pins.includes(x.person.id), bell: bells.has(x.person.id) }));
    const counts = { all: rows.length, in: rows.filter(r => r.state === 'in').length, out: rows.filter(r => r.state === 'out').length, unknown: rows.filter(r => r.state === 'unknown').length };
    const status = q.status ?? view?.status ?? 'all'; if (status !== 'all') rows = rows.filter(r => r.state === status);
    const sort = view?.sort ?? 'surname', key = (r: typeof rows[number]) => sort === 'first' ? `${r.first} ${r.last}` : sort === 'department' ? `${r.department} ${r.last} ${r.first}` : sort === 'status' ? `${'in out unknown'.indexOf(r.state)} ${r.last}` : sort === 'since' ? r.since ?? '' : `${r.last} ${r.first}`;
    type R = typeof rows[number];
    /* the sort levels, in turn: a blank job title, branch or extension goes after the filled ones; the surname settles what is still equal */
    const levels = view?.sortKeys ?? [], blankLast = (x: string, y: string) => (x ? 0 : 1) - (y ? 0 : 1) || x.localeCompare(y, undefined, { numeric: true }), rank = (r: R, first: string) => r.state === first ? 0 : r.state === 'unknown' ? 2 : 1;
    const by: Record<string, (a: R, b: R) => number> = { status: (a, b) => rank(a, 'in') - rank(b, 'in'), statusOut: (a, b) => rank(a, 'out') - rank(b, 'out'), surname: (a, b) => `${a.last} ${a.first}`.localeCompare(`${b.last} ${b.first}`), first: (a, b) => `${a.first} ${a.last}`.localeCompare(`${b.first} ${b.last}`),
      department: (a, b) => a.department.localeCompare(b.department), position: (a, b) => blankLast(a.position, b.position), branch: (a, b) => blankLast(a.branch, b.branch), extension: (a, b) => blankLast(a.extension, b.extension), since: (a, b) => (b.since ?? '').localeCompare(a.since ?? '') };
    const cmp = (a: R, b: R) => { if (!levels.length) return key(a).localeCompare(key(b)); for (const k of levels) { const c = by[k]?.(a, b) ?? 0; if (c) return c; } return by.surname(a, b); };
    const manual = view?.order ?? [], pos = (id: string) => { const i = manual.indexOf(id); return i < 0 ? 1e9 : i; };
    rows.sort((a, b) => (sort === 'manual' ? pos(a.id) - pos(b.id) || cmp(a, b) : cmp(a, b)) * (view?.desc && sort !== 'manual' ? -1 : 1));
    rows.sort((a, b) => (a.pinned ? pins.indexOf(a.id) : 1e9) - (b.pinned ? pins.indexOf(b.id) : 1e9));   // pinned people first, in the order they were pinned (the sort is stable)
    const s = this.settings(tenant);
    return { view, viewId: view?.id ?? 'directory', views: d.views.map(v => ({ id: v.id, name: v.name, loc: v.loc })), defaultId: d.defaultId, location: this.locName(tenant, loc), siteName: s.siteName, tz: s.tz,
      departments: [...new Set(members.map(x => x.person.department || 'Other'))].sort((a, b) => a.localeCompare(b)), counts, status, rows, total: members.length, unread: this.inbox(tenant, owner).filter(n => !n.readAt).length, now: new Date(now).toISOString() };
  }
  /** Find people this user may see who are not in the view. Never changes the view. */
  directory(tenant: string, search: string, mine: Mine, now = Date.now()) {
    if (fold(search).replace(/\s/g, '').length < 2) return [];
    const all = this.presence(tenant, now); return this.staff(tenant, mine).filter(p => this.matches(p, search)).sort((a, b) => `${a.lastName} ${a.firstName}`.localeCompare(`${b.lastName} ${b.firstName}`)).slice(0, 50).map(p => this.row(tenant, p, 'site', all));
  }
  /** The photo of someone this user may see on a board. */
  photo(tenant: string, id: string, mine: Mine): string | null { if (!this.staff(tenant, mine).some(p => p.id === id)) throw new HttpError(404, 'person not found'); return this.svc.getPhoto(tenant, id) ?? null; }
  /** What the name panel shows: the person, where they are, and what this user may ask to be told. */
  person(tenant: string, owner: string, role: string, id: string, mine: Mine, now = Date.now()) {
    const p = this.staff(tenant, mine).find(x => x.id === id); if (!p) throw new HttpError(404, 'person not found');
    const s = this.settings(tenant), pres = this.presence(tenant, now).get(id), devices = this.svc.store.listDevices(tenant);
    const can = (need: string) => RANK[role] >= RANK[need];
    const places = this.locations(tenant).map(l => {
      const m = this.markAt(pres, l.id), readers = devices.filter(d => d.direction === 'in' && (l.id === 'site' ? !s.perimeter.length || s.perimeter.includes(d.id) : d.areaId === l.id));
      const allowed = can(l.id === 'site' ? s.alertRole : s.areaAlertRole), confirmed = readers.some(d => s.passage.includes(d.id));
      const kinds = !allowed ? [] : [...(confirmed ? ['entry'] : []), ...(s.grantAlerts && readers.length ? ['granted'] : [])];
      const why = !allowed ? 'Your sign-in does not allow alerts for this location.' : !readers.length ? 'No terminal records entry here.' : !kinds.length ? 'The terminals here do not confirm that a person went through, so an entry alert cannot be offered.' : '';
      return { id: l.id, name: l.name, state: (m?.s ?? 'unknown') as State, since: m?.at, evidence: m?.ev, kinds, why };
    }).filter(l => l.id === 'site' || can(s.areaAlertRole) || l.state !== 'unknown');
    return { id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), department: p.department || 'Other', position: p.position ?? '', extension: p.extension ?? '', phone: p.phone ?? '', email: p.email ?? '', hasPhoto: !!p.photoAt, branch: p.branch ?? '', places,
      alerts: this.rules(tenant).filter(r => r.owner === owner && r.personId === id && (r.state === 'active' || r.state === 'paused')), maxDays: s.maxDays, tz: s.tz, canEmail: !!this.mail && !!this.account?.(tenant, owner)?.email };
  }
  /** Recent arrivals and departures of the people in a view, newest first. A grant without confirmed passage is called that. */
  activity(tenant: string, owner: string, viewId: string | undefined, mine: Mine, now = Date.now()) {
    const d = this.views(tenant, owner), view = viewId === 'directory' ? undefined : d.views.find(v => v.id === (viewId ?? d.defaultId));
    const who = new Map((view ? this.members(tenant, view, mine).map(x => x.person) : this.staff(tenant, mine)).map(p => [p.id, p])), s = this.settings(tenant), devs = new Map(this.svc.store.listDevices(tenant).map(x => [x.id, x.name]));
    return this.svc.store.eventsBetween(tenant, new Date(now - DAY).toISOString(), new Date(now + 60_000).toISOString())
      .filter(e => e.type === 'access_granted' && e.userId && who.has(e.userId) && (e.direction === 'in' || e.direction === 'out')).reverse().slice(0, 300)
      .map(e => { const p = who.get(e.userId!)!, sure = s.passage.includes(e.deviceId); return { time: e.time, id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), department: p.department || 'Other', what: sure ? (e.direction === 'in' ? 'Entered' : 'Left') : `Access granted (${e.direction})`, where: devs.get(e.deviceId) ?? e.deviceId, area: e.areaId ?? '' }; });
  }

  // ---- alerts
  private rules(tenant: string): AlertRule[] { return this.read<AlertRule[]>(tenant, 'inout.alerts', []); }
  private saveRules(tenant: string, r: AlertRule[]) { const live = r.filter(x => x.state === 'active' || x.state === 'paused'), done = r.filter(x => x.state !== 'active' && x.state !== 'paused').slice(-500); this.write(tenant, 'inout.alerts', [...done, ...live]); }
  inbox(tenant: string, owner: string): Notice[] { return this.read<Notice[]>(tenant, 'inout.inbox.' + owner, []); }
  /** The local calendar day, weekday and minutes after midnight of an instant, on the site's clock. */
  private local(tenant: string, iso: string) { const off = zoneOffsetMinutes(this.settings(tenant).tz, new Date(iso)), t = new Date(Date.parse(iso) + off * 60_000); return { day: t.toISOString().slice(0, 10), weekday: t.getUTCDay(), minutes: t.getUTCHours() * 60 + t.getUTCMinutes(), off }; }
  /** The instant a local day ends: the following local midnight. */
  private endOfDay(tenant: string, day: string) { const guess = Date.parse(day + 'T00:00:00Z') + DAY, off = zoneOffsetMinutes(this.settings(tenant).tz, new Date(guess)); return new Date(guess - off * 60_000).toISOString(); }
  private expire(tenant: string, now: number): AlertRule[] { const r = this.rules(tenant); let changed = false; for (const x of r) if ((x.state === 'active' || x.state === 'paused') && Date.parse(x.expiresAt) <= now) { x.state = 'expired'; changed = true; } if (changed) this.saveRules(tenant, r); return r; }
  myAlerts(tenant: string, owner: string, mine: Mine, now = Date.now()) {
    const people = new Map(this.svc.store.listPeople(tenant).map(p => [p.id, p]));
    const rules = this.expire(tenant, now).filter(r => r.owner === owner).reverse().map(r => { const p = people.get(r.personId), seen = !!p && mine(r.personId); return { ...r, name: seen ? `${p!.firstName} ${p!.lastName}`.trim() : 'Not available', location: seen ? this.locName(tenant, r.loc) : '', summary: seen ? this.summary(tenant, r, `${p!.firstName} ${p!.lastName}`.trim()) : 'This alert is about someone you can no longer see.' }; });
    return { rules, inbox: this.inbox(tenant, owner).filter(n => mine(n.personId)).slice().reverse(), tz: this.settings(tenant).tz };
  }
  /** The sentence that says exactly what was asked for. */
  summary(tenant: string, r: AlertRule, name: string): string {
    const s = this.settings(tenant), where = this.locName(tenant, r.loc), verb = r.kind === 'entry' ? 'enters' : 'is granted access at';
    const end = this.local(tenant, new Date(Date.parse(r.expiresAt) - 1000).toISOString()).day, DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const when = r.from && r.to ? `, ${r.days && r.days.length < 7 ? r.days.map(d => DAYS[d].slice(0, 3)).join(', ') + ' ' : ''}from ${r.from} to ${r.to}` : r.days && r.days.length < 7 ? `, on ${r.days.map(d => DAYS[d].slice(0, 3)).join(', ')}` : '';
    return r.freq === 'next' ? `Notify me once when ${name} next ${verb} ${where}${when}. This alert expires at the end of ${end} (${s.tz}).` : `Notify me each time ${name} ${verb} ${where}${when}, through ${end} (${s.tz}).`;
  }
  /** Ask to be told. Nothing is sent for where the person already is: only a later arrival counts. */
  addAlert(tenant: string, owner: string, role: string, input: any, mine: Mine, now = Date.now()) {
    const info = this.person(tenant, owner, role, String(input?.personId ?? ''), mine, now), place = info.places.find(l => l.id === (input?.loc ?? 'site'));
    if (!place) throw new HttpError(400, 'choose a location from the list');
    const kind = input?.kind === 'granted' ? 'granted' : 'entry';
    if (!place.kinds.includes(kind)) throw new HttpError(place.why.startsWith('Your') ? 403 : 409, place.why || 'that alert is not offered for this location');
    const freq = input?.freq === 'every' ? 'every' : 'next', s = this.settings(tenant), today = this.local(tenant, new Date(now).toISOString()).day;
    let until = today;
    if (input?.until !== undefined && input.until !== '') { if (typeof input.until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.until) || Number.isNaN(Date.parse(input.until))) throw new HttpError(400, 'the end date must be a date'); until = input.until; }
    else if (freq === 'every') throw new HttpError(400, 'an alert for every entry needs an end date');
    if (until < today) throw new HttpError(400, 'the end date is in the past');
    if ((Date.parse(until) - Date.parse(today)) / DAY > s.maxDays) throw new HttpError(400, `an alert can run for at most ${s.maxDays} days`);
    const hm = (v: unknown, what: string) => { if (v === undefined || v === '') return undefined; if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new HttpError(400, `${what} must be a time such as 07:00`); return v; };
    const from = hm(input?.from, 'the start time'), to = hm(input?.to, 'the end time'); if (!!from !== !!to) throw new HttpError(400, 'give both a start time and an end time, or neither'); if (from && from === to) throw new HttpError(400, 'the start and end time are the same');
    let days: number[] | undefined; if (input?.days !== undefined) { if (!Array.isArray(input.days) || !input.days.length || !input.days.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) throw new HttpError(400, 'choose at least one day of the week'); days = [...new Set(input.days as number[])].sort(); }
    const rules = this.expire(tenant, now), same = rules.find(r => r.owner === owner && r.personId === info.id && r.loc === place.id && r.kind === kind && (r.state === 'active' || r.state === 'paused'));
    if (same) return { duplicate: true, rule: same, summary: this.summary(tenant, same, info.name) };   // one rule per person and place: change that one instead
    if (rules.filter(r => r.owner === owner && (r.state === 'active' || r.state === 'paused')).length >= 100) throw new HttpError(409, 'you have 100 alerts running: cancel one first');
    const at = new Date(now).toISOString(), rule: AlertRule = { id: randomUUID(), owner, personId: info.id, loc: place.id, kind, freq, expiresAt: this.endOfDay(tenant, until), days, from, to, email: input?.email === true && info.canEmail, state: 'active', createdAt: at, activatedAt: at, fired: 0, missed: 0 };
    this.saveRules(tenant, [...rules, rule]); this.svc.store.audit(tenant, owner, 'inout.alert_add', { rule: rule.id, personId: rule.personId, loc: rule.loc, kind, freq });
    return { duplicate: false, rule, summary: this.summary(tenant, rule, info.name), alreadyInside: place.state === 'in' };
  }
  /** Pause, resume or cancel one of your own alerts. Resuming starts a new activation time: nothing from the paused interval is sent. */
  changeAlert(tenant: string, owner: string, id: string, action: string, now = Date.now()) {
    const rules = this.expire(tenant, now), r = rules.find(x => x.id === id && x.owner === owner); if (!r) throw new HttpError(404, 'alert not found');
    if (action === 'pause') { if (r.state !== 'active') throw new HttpError(409, 'only a running alert can be paused'); r.state = 'paused'; }
    else if (action === 'resume') { if (r.state !== 'paused') throw new HttpError(409, 'only a paused alert can be resumed'); r.state = 'active'; r.activatedAt = new Date(now).toISOString(); }
    else if (action === 'cancel') { if (r.state !== 'active' && r.state !== 'paused') throw new HttpError(409, 'this alert has already ended'); r.state = 'cancelled'; }
    else throw new HttpError(400, 'choose pause, resume or cancel');
    this.saveRules(tenant, rules); this.svc.store.audit(tenant, owner, 'inout.alert_' + action, { rule: id }); return r;
  }
  readNotice(tenant: string, owner: string, id: string, now = Date.now()) { const box = this.inbox(tenant, owner), n = id === 'all' ? undefined : box.find(x => x.id === id); if (id !== 'all' && !n) throw new HttpError(404, 'notification not found'); for (const x of box) if ((id === 'all' || x.id === id) && !x.readAt) x.readAt = new Date(now).toISOString(); this.write(tenant, 'inout.inbox.' + owner, box); return { ok: true }; }

  private inWindow(tenant: string, r: AlertRule, iso: string): boolean {
    const t = this.local(tenant, iso);
    if (!r.from || !r.to) return !r.days || r.days.includes(t.weekday);
    const a = +r.from.slice(0, 2) * 60 + +r.from.slice(3), b = +r.to.slice(0, 2) * 60 + +r.to.slice(3);
    if (a < b) return t.minutes >= a && t.minutes < b && (!r.days || r.days.includes(t.weekday));                // the start counts, the end does not
    if (t.minutes >= a) return !r.days || r.days.includes(t.weekday);                                              // past midnight: the day is the one the window started on
    return t.minutes < b && (!r.days || r.days.includes((t.weekday + 6) % 7));
  }
  /** One arrival against every running alert. One notification per recipient, however many of their alerts it meets. */
  private match(tenant: string, e: AccessEvent, entered: { loc: string; ev: Evidence }[], now: number) {
    const rules = this.expire(tenant, now), hit = new Map<string, AlertRule[]>(); let changed = false;
    for (const r of rules) {
      if (r.state !== 'active' || r.personId !== e.userId) continue;
      const here = entered.find(x => x.loc === r.loc); if (!here || (r.kind === 'entry' && here.ev !== 'passage')) continue;
      if (e.time < r.activatedAt || e.time >= r.expiresAt || !this.inWindow(tenant, r, e.time)) continue;        // before it was asked for, after it ended, or outside its hours
      if (this.account && !this.account(tenant, r.owner)) { r.state = 'cancelled'; changed = true; continue; }    // the user is gone
      if (now - Date.parse(e.time) > this.settings(tenant).delayMinutes * 60_000) { r.missed++; changed = true; continue; }   // arrived too late to be news: shown as missed, not sent
      hit.set(r.owner, [...(hit.get(r.owner) ?? []), r]);
    }
    const p = this.svc.store.getPerson(tenant, e.userId!), name = p ? `${p.firstName} ${p.lastName}`.trim() : 'Someone', key = `${e.deviceId}|${e.deviceEventId}`;
    for (const [owner, mineRules] of hit) {
      const box = this.inbox(tenant, owner); if (box.some(n => n.key === key)) continue;                           // the same event sent again by the terminal
      const kind = mineRules.some(r => r.kind === 'entry') ? 'entry' : 'granted', wantsMail = mineRules.some(r => r.email), to = wantsMail ? this.account?.(tenant, owner)?.email : undefined;
      const n: Notice = { id: randomUUID(), key, ruleIds: mineRules.map(r => r.id), personId: e.userId!, name, where: [...new Set(mineRules.map(r => this.locName(tenant, r.loc)))], kind, at: e.time, createdAt: new Date(now).toISOString(), email: wantsMail ? (to && this.mail ? 'pending' : 'failed') : undefined, emailError: wantsMail && !(to && this.mail) ? 'no email address or mail server' : undefined };
      this.write(tenant, 'inout.inbox.' + owner, [...box, n].slice(-200));
      for (const r of mineRules) { r.fired++; if (r.freq === 'next') { r.state = 'completed'; r.completedBy = key; } }   // the notification and the completion go together
      changed = true;
      if (to && this.mail && n.email === 'pending') this.deliver(tenant, owner, n.id, to, 1);
    }
    if (changed) this.saveRules(tenant, rules);
  }
  /** Email for one notification: up to three tries for that same notification. The words on the outside say nothing about who or where. */
  private deliver(tenant: string, owner: string, id: string, to: string, attempt: number) {
    const done = (state: 'sent' | 'failed', err?: string) => { const box = this.inbox(tenant, owner), n = box.find(x => x.id === id); if (n) { n.email = state; n.emailError = err; this.write(tenant, 'inout.inbox.' + owner, box); } };
    this.mail!(tenant, to, 'You have an entry notification', 'An alert you asked for on the IN/OUT Board has been raised. Sign in to Access Register and open My alerts to see it.')
      .then(() => done('sent'), (err: any) => { if (attempt >= 3) done('failed', String(err?.message ?? err).slice(0, 200)); else setTimeout(() => this.deliver(tenant, owner, id, to, attempt + 1), 20_000 * attempt).unref?.(); });
  }
}
