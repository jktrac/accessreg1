// Custom roles: a built-in role (viewer or operator) narrowed screen by screen.
// A custom role can hide a screen or make it view-only. It can never allow more than its base role, so admin-only
// functions (admins, roles, settings, sites, audit, email, deleting, scheduled reports) stay with full admins.
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

export const AREAS: Record<string, string> = { dashboard: 'Dashboard', devices: 'Devices', people: 'People', events: 'Events', sync: 'Sync', access: 'Access', reports: 'Reports', visitors: 'Visitors', tna: 'Time & Attendance' };
export type Level = 'none' | 'view' | 'edit';
export type Access = Record<string, Level>;
export interface CustomRole { id: string; name: string; base: 'viewer' | 'operator'; access: Access; /** Limit to these sites (terminals behind these site agents) and areas. Both empty: everything. */ sites?: string[]; areas?: string[] }
const RANK: Record<Level, number> = { none: 0, view: 1, edit: 2 };

export const listRoles = (store: Store, tenant: string): CustomRole[] => { const raw = store.getSetting(tenant, 'roles'); return raw ? JSON.parse(raw) : []; };
/** Access with every screen hidden: what an account gets if its role can no longer be found. */
export const NO_ACCESS: Access = Object.fromEntries(Object.keys(AREAS).map(k => [k, 'none' as Level]));

/**
 * Which screen an API call belongs to, and what it needs there. `lookup` marks the short lists other screens need to work
 * (names of people, terminals, groups, shifts): any signed-in user may read those, whatever their screens.
 */
export function areaOf(method: string, a?: string, b?: string, c?: string): { areas: string[]; lookup?: boolean } {
  const get = method === 'GET';
  switch (a) {
    case 'dashboard': return { areas: ['dashboard'] };
    case 'devices':
      if (c === 'scans') return { areas: ['people'] };                       // listening for a card swipe is part of adding a card to a person
      return { areas: ['devices'], lookup: get && (!b || b === 'areas') };
    case 'sim': return { areas: ['devices'] };
    case 'people': return { areas: ['people'], lookup: get && !b };
    case 'events': return { areas: ['events'] };
    case 'sync': return { areas: ['sync'] };
    case 'groups': return { areas: ['access'], lookup: get && !b };
    case 'schedules': case 'holidays': case 'areas': return { areas: ['access'] };
    case 'reports': return { areas: b?.startsWith('tna.') ? ['reports', 'tna'] : ['reports'] };
    case 'visits': case 'blacklist': case 'notifications': case 'permits': return { areas: ['visitors'] };
    case 'tna': return { areas: ['tna'], lookup: get && (b === 'shifts' || b === 'rules') && !c };
    default: return { areas: [] };                                            // account, admin-only areas: the base role decides
  }
}
/** Refuse a call the role's screens do not allow. Reading needs "view"; anything that changes data needs "edit". */
export function enforceAccess(access: Access, roleName: string, method: string, a?: string, b?: string, c?: string) {
  const { areas, lookup } = areaOf(method, a, b, c);
  if (lookup) return;
  const want: Level = method === 'GET' ? 'view' : 'edit';
  for (const area of areas) {
    const have = access[area] ?? 'none';
    if (RANK[have] >= RANK[want]) continue;
    throw new HttpError(403, have === 'none' ? `Your role (${roleName}) does not include ${AREAS[area]}.` : `Your role (${roleName}) can view ${AREAS[area]} but not change it.`);
  }
}

export class RoleService {
  private store: Store;
  constructor(store: Store) { this.store = store; }
  list(tenant: string) { return listRoles(this.store, tenant); }
  save(tenant: string, input: any, actor = 'system'): CustomRole {
    const all = this.list(tenant), old = input?.id ? all.find(r => r.id === input.id) : undefined;
    if (input?.id && !old) throw new HttpError(404, 'role not found');
    const name = String(input?.name ?? '').trim().slice(0, 40);
    if (name.length < 2) throw new HttpError(400, 'give the role a name');
    if (['viewer', 'operator', 'admin'].includes(name.toLowerCase())) throw new HttpError(400, 'that name is used by a built-in role');
    if (all.some(r => r.id !== old?.id && r.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'a role with that name already exists');
    const base = input.base; if (base !== 'viewer' && base !== 'operator') throw new HttpError(400, 'choose what the role is based on: view only, or can make changes');
    const access: Access = {};
    for (const k of Object.keys(AREAS)) {
      const v = input.access?.[k] ?? 'none'; if (!(v in RANK)) throw new HttpError(400, `choose hidden, view or full for ${AREAS[k]}`);
      access[k] = base === 'viewer' && v === 'edit' ? 'view' : v;             // a view-only role cannot change anything anywhere
    }
    if (Object.values(access).every(v => v === 'none')) throw new HttpError(400, 'the role must include at least one screen');
    if (!old && all.length >= 30) throw new HttpError(400, 'at most 30 roles');
    const devs = this.store.listDevices(tenant), known = { sites: new Set(devs.map(d => d.siteId).filter(Boolean)), areas: new Set(devs.map(d => d.areaId).filter(Boolean)) };
    const pick = (k: 'sites' | 'areas'): string[] => {
      const v = input[k] ?? []; if (!Array.isArray(v) || v.length > 50 || !v.every((x: any) => typeof x === 'string' && x)) throw new HttpError(400, `${k} must be a list`);
      const gone = v.find((x: string) => !known[k].has(x)); if (gone) throw new HttpError(400, `no terminal is set to the ${k === 'sites' ? 'site' : 'area'} "${gone}"`);
      return [...new Set(v as string[])].sort();
    };
    const role: CustomRole = { id: old?.id ?? randomUUID(), name, base, access, sites: pick('sites'), areas: pick('areas') };
    this.store.setSetting(tenant, 'roles', JSON.stringify([...all.filter(r => r.id !== role.id), role].sort((x, y) => x.name.localeCompare(y.name))));
    this.store.audit(tenant, actor, old ? 'role.update' : 'role.create', { name, base, access, sites: role.sites, areas: role.areas });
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
