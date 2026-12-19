// Custom roles: a built-in role (viewer or operator) narrowed screen by screen.
// A custom role can hide a screen or make it view-only. It can never allow more than its base role, so admin-only
// functions (admins, roles, settings, sites, audit, email, deleting, scheduled reports) stay with full admins.
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

export const AREAS: Record<string, string> = { dashboard: 'Dashboard', devices: 'Devices', people: 'People', events: 'Events', sync: 'Sync', access: 'Access Register', reports: 'Reports', visitors: 'Visitors', tna: 'WFM (Time Register and Shift Register)', emap: 'E-map', alarms: 'Alarm panel' };
/**
 * What a role may do on one screen: letters from "vaed" (view, add, edit, delete); empty means the screen is hidden.
 * Older roles stored none / view / edit; those are read as "", "v" and every right the screen has.
 */
export type Rights = string;
export type Access = Record<string, Rights>;
/** The rights that mean something on each screen. Changes that only an admin may make are not on offer. */
export const RIGHTS_FOR: Record<string, string> = { dashboard: 'v', devices: 've', people: 'vaed', events: 'v', sync: 've', access: 'v', reports: 'v', visitors: 'vae', tna: 'v', emap: 'v', alarms: 've' };
export const RIGHT_WORDS: Record<string, string> = { v: 'View', a: 'Add', e: 'Edit', d: 'Delete' };
/** Rights that are not tied to one screen. A full admin has them all; a custom role has those ticked. */
export const EXTRAS: Record<string, string> = {
  apbExempt: 'Leave people out of anti-passback (and put them back)',
  apbStatus: 'Change a person’s Anti-Passback Status, one at a time or in bulk',
};
export interface CustomRole {
  id: string; name: string; base: 'viewer' | 'operator'; access: Access; extras?: string[];
  /** Limit to these sites (terminals behind these site agents) and areas. Both empty: everything. */
  sites?: string[]; areas?: string[];
}
/** Bring a stored or submitted value to the letters form, keeping only rights the screen has. Add, edit and delete imply view. */
export function rightsOf(area: string, v: unknown): Rights {
  const all = RIGHTS_FOR[area] ?? '';
  let r = v === 'edit' ? all : v === 'view' ? 'v' : v === 'none' || v === undefined || v === null ? '' : typeof v === 'string' && /^[vaed]*$/.test(v) ? v : undefined;
  if (r === undefined) throw new HttpError(400, `the rights for ${AREAS[area] ?? area} are not valid`);
  if (/[aed]/.test(r)) r += 'v';
  return [...all].filter(c => r!.includes(c)).join('');
}
const normal = (r: CustomRole): CustomRole => ({ ...r, access: Object.fromEntries(Object.keys(AREAS).map(k => [k, rightsOf(k, r.access?.[k])])), extras: r.extras ?? [] });

export const listRoles = (store: Store, tenant: string): CustomRole[] => { const raw = store.getSetting(tenant, 'roles'); return raw ? (JSON.parse(raw) as CustomRole[]).map(normal) : []; };
/** Access with every screen hidden: what an account gets if its role can no longer be found. */
export const NO_ACCESS: Access = Object.fromEntries(Object.keys(AREAS).map(k => [k, '']));

/**
 * Which screen an API call belongs to and which right it needs there: v(iew), a(dd), e(dit) or d(elete).
 * `lookup` marks the short lists other screens need to work (names of people, terminals, groups, shifts): any signed-in
 * user may read those, whatever their screens.
 */
export function areaOf(method: string, a?: string, b?: string, c?: string): { areas: string[]; need: string; lookup?: boolean } {
  const get = method === 'GET';
  // reading is view; removing a whole record is delete; everything else changes something that exists
  let need = get ? 'v' : method === 'DELETE' && !c ? 'd' : 'e';
  switch (a) {
    case 'dashboard': return { areas: ['dashboard'], need };
    case 'devices':
      if (c === 'scans') return { areas: ['people'], need: 'e' };             // listening for a card swipe is part of giving a person a card
      return { areas: ['devices'], need, lookup: get && (!b || b === 'areas') };
    case 'sim': return { areas: ['devices'], need };
    case 'idcards': case 'selfenrol': case 'compliance': case 'org': return { areas: ['people'], need: 'v', lookup: get };          // the kinds of certificate, and the departments and their managers: seen with the people; changed by admins, checked where it is done
    case 'people':
      if (method === 'POST' && !b) need = 'a';                                // a new person
      if (c === 'apb') need = 'v';                                            // the anti-passback status: seeing the person is enough here, the special right decides the change
      return { areas: ['people'], need, lookup: get && !b };
    case 'events': return { areas: ['events'], need };
    case 'sync': return { areas: ['sync'], need };
    case 'groups': return { areas: ['access'], need, lookup: get && !b };
    case 'schedules': case 'holidays': case 'areas': case 'profiles': case 'places': return { areas: ['access'], need };
    case 'reports': return { areas: b?.startsWith('tna.') ? ['reports', 'tna'] : ['reports'], need };
    case 'meetings': return { areas: ['access'], need };                         // meeting rooms open doors: they belong with access; the connection itself is for administrators, checked where it is set
    case 'prereg': return { areas: ['visitors'], need };
    case 'invites': return { areas: ['visitors'], need: method === 'POST' && !b ? 'a' : need };   // inviting a colleague is an add, like a visit
    case 'visits': return { areas: ['visitors'], need: method === 'POST' && !b ? 'a' : need };  // a new visit is an add; check-in, check-out and cancel are edits
    case 'blacklist': case 'notifications': case 'permits': return { areas: ['visitors'], need };
    case 'emaps': return { areas: ['emap'], need: 'v' };                         // looking at maps; drawing them is for admins, checked where it is done
    case 'alarms': return { areas: ['alarms'], need: get ? 'v' : 'e' };          // acknowledging and closing an alarm is the edit right
    case 'rollcall': return { areas: [], need: 'v', lookup: true };               // an emergency: anyone who can sign in sees the roll call and may tick people off
    case 'board': return { areas: [], need: 'v', lookup: true };                  // the IN/OUT Board is each user's own: who they may see is narrowed where the rows are made
    case 'shiftreg': return { areas: ['tna'], need: 'v' };                       // seeing WFM lets you see the roster; drafting it needs an operator and publishing an administrator, checked where it is done
    case 'tna': return { areas: ['tna'], need, lookup: get && (b === 'shifts' || b === 'rules') && !c };
    default: return { areas: [], need };                                       // account, admin-only areas: the base role decides
  }
}
const DO: Record<string, string> = { a: 'add to it', e: 'change it', d: 'delete from it' };
/** Refuse a call the role's rights do not allow. */
export function enforceAccess(access: Access, roleName: string, method: string, a?: string, b?: string, c?: string) {
  const { areas, need, lookup } = areaOf(method, a, b, c);
  if (lookup) return;
  for (const area of areas) {
    const have = rightsOf(area, access[area]);
    if (have.includes(need)) continue;
    if (!RIGHTS_FOR[area].includes(need)) continue;                           // not a right this screen has: the base role and the admin checks decide
    throw new HttpError(403, !have.includes('v') ? `Your role (${roleName}) does not include ${AREAS[area]}.` : `Your role (${roleName}) can view ${AREAS[area]} but not ${DO[need]}.`);
  }
}

/** Names a client's own user type may not take: the fixed types of usertypes.ts, old and new spellings. */
const RESERVED = ['security guard', 'viewer', 'operator', 'admin', 'owner', 'tenant', 'tenant (account owner)', 'account owner', 'system admin', 'system operator', 'receptionist', 'system user', 'system support', 'host', 'platform owner', 'platform administrator', 'platform technician'];
export class RoleService {
  private store: Store;
  constructor(store: Store) { this.store = store; }
  list(tenant: string) { return listRoles(this.store, tenant); }
  save(tenant: string, input: any, actor = 'system'): CustomRole {
    const all = this.list(tenant), old = input?.id ? all.find(r => r.id === input.id) : undefined;
    if (input?.id && !old) throw new HttpError(404, 'role not found');
    const name = String(input?.name ?? '').trim().slice(0, 40);
    if (name.length < 2) throw new HttpError(400, 'give the role a name');
    if (RESERVED.includes(name.toLowerCase())) throw new HttpError(400, 'that name is used by a built-in user type');
    if (all.some(r => r.id !== old?.id && r.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'a role with that name already exists');
    if (input.base !== undefined && input.base !== 'viewer' && input.base !== 'operator') throw new HttpError(400, 'a role is view only or can make changes');
    const access: Access = {};
    for (const k of Object.keys(AREAS)) { const r = rightsOf(k, input.access?.[k]); access[k] = input.base === 'viewer' && r ? 'v' : r; } // asked for as view-only: nothing but view
    if (Object.values(access).every(v => !v)) throw new HttpError(400, 'the role must include at least one screen');
    const ex = input.extras ?? []; if (!Array.isArray(ex) || !ex.every((x: any) => typeof x === 'string' && x in EXTRAS)) throw new HttpError(400, 'unknown special right');
    const extras = input.base === 'viewer' ? [] : [...new Set(ex as string[])].sort();
    // what the account may do at most is worked out from its rights: anything beyond viewing makes it an operator
    const base: 'viewer' | 'operator' = extras.length || Object.values(access).some(v => /[aed]/.test(v)) ? 'operator' : 'viewer';
    if (!old && all.length >= 30) throw new HttpError(400, 'at most 30 roles');
    const devs = this.store.listDevices(tenant), known = { sites: new Set(devs.map(d => d.siteId).filter(Boolean)), areas: new Set(devs.map(d => d.areaId).filter(Boolean)) };
    const pick = (k: 'sites' | 'areas'): string[] => {
      const v = input[k] ?? []; if (!Array.isArray(v) || v.length > 50 || !v.every((x: any) => typeof x === 'string' && x)) throw new HttpError(400, `${k} must be a list`);
      const gone = v.find((x: string) => !known[k].has(x)); if (gone) throw new HttpError(400, `no terminal is set to the ${k === 'sites' ? 'site' : 'area'} "${gone}"`);
      return [...new Set(v as string[])].sort();
    };
    const role: CustomRole = { id: old?.id ?? randomUUID(), name, base, access, extras, sites: pick('sites'), areas: pick('areas') };
    this.store.setSetting(tenant, 'roles', JSON.stringify([...all.filter(r => r.id !== role.id), role].sort((x, y) => x.name.localeCompare(y.name))));
    this.store.audit(tenant, actor, old ? 'role.update' : 'role.create', { name, access, extras, sites: role.sites, areas: role.areas });
    return role;
  }
  remove(tenant: string, id: string, actor = 'system') {
    const all = this.list(tenant), role = all.find(r => r.id === id); if (!role) throw new HttpError(404, 'role not found');
    const users = (this.store.listAdmins(tenant) as any[]).filter(a => a.roleId === id).map(a => a.username);
    if (users.length) throw new HttpError(409, `This role is still given to ${users.slice(0, 5).join(', ')}${users.length > 5 ? ', …' : ''}. Give them another role first.`);
    this.store.setSetting(tenant, 'roles', JSON.stringify(all.filter(r => r.id !== id)));
    this.store.audit(tenant, actor, 'role.delete', { name: role.name });
  }
}
