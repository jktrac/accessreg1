// How the people are organised: departments and branches (the names on each person's record), who manages and supervises each,
// and regions: named groups of departments and/or branches that a user account can be limited to.
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Person } from './types.ts';
import { HttpError } from './service.ts';

export interface Region { id: string; name: string; departments: string[]; branches: string[] }
export interface UnitLeads { managerId?: string; supervisorIds: string[] }
export type UnitKind = 'department' | 'branch';
interface Org { regions: Region[]; units: Record<string, UnitLeads> }
const key = (kind: UnitKind, name: string) => `${kind}:${name}`, nameOf = (p: Person) => `${p.firstName} ${p.lastName}`.trim();

export class OrgService {
  private store: Store; private cache = new Map<string, Org>();
  constructor(store: Store) { this.store = store; }
  get(tenant: string): Org { let o = this.cache.get(tenant); if (!o) { const raw = this.store.getSetting(tenant, 'org'); o = raw ? JSON.parse(raw) as Org : { regions: [], units: {} }; this.cache.set(tenant, o); } return o; }
  private put(tenant: string, o: Org) { this.store.setSetting(tenant, 'org', JSON.stringify(o)); this.cache.set(tenant, o); }
  private staff(tenant: string) { return this.store.listPeople(tenant).filter(p => p.kind !== 'visitor' && p.status !== 'deleted'); }
  /** The departments and branches in use, from the people's own records. */
  names(tenant: string, kind: UnitKind): string[] { return [...new Set(this.staff(tenant).map(p => p[kind]).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b)); }

  saveRegion(tenant: string, input: any, actor = 'system'): Region {
    const o = this.get(tenant), cur = input?.id ? o.regions.find(r => r.id === input.id) : undefined; if (input?.id && !cur) throw new HttpError(404, 'region not found');
    const name = String(input?.name ?? '').trim(); if (!name || name.length > 60) throw new HttpError(400, 'give the region a name (up to 60 characters)');
    if (o.regions.some(r => r.id !== cur?.id && r.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'a region with that name already exists');
    const list = (v: unknown, kind: UnitKind) => { if (v === undefined) return []; if (!Array.isArray(v) || !v.every(x => typeof x === 'string' && x)) throw new HttpError(400, `${kind}s must be a list of names`); return [...new Set(v as string[])].sort(); };
    const r: Region = { id: cur?.id ?? randomUUID(), name, departments: list(input.departments, 'department'), branches: list(input.branches, 'branch') };
    if (!r.departments.length && !r.branches.length) throw new HttpError(400, 'a region needs at least one department or branch');
    if (!cur && o.regions.length >= 200) throw new HttpError(400, 'at most 200 regions');
    this.put(tenant, { ...o, regions: [...o.regions.filter(x => x.id !== r.id), r].sort((a, b) => a.name.localeCompare(b.name)) }); this.store.audit(tenant, actor, 'org.region', { id: r.id, name, departments: r.departments.length, branches: r.branches.length }); return r;
  }
  removeRegion(tenant: string, id: string, actor = 'system') {
    const o = this.get(tenant), r = o.regions.find(x => x.id === id); if (!r) throw new HttpError(404, 'region not found');
    const used = (this.store.listAdmins(tenant) as any[]).filter(a => (a.regionIds ?? []).includes(id)).map(a => a.username); if (used.length) throw new HttpError(409, `this region is given to ${used.join(', ')}: take it off those users first`);
    this.put(tenant, { ...o, regions: o.regions.filter(x => x.id !== id) }); this.store.audit(tenant, actor, 'org.region_delete', { id, name: r.name });
  }
  /** Who manages and who supervises a department or a branch. They must be people on file. */
  /** Take a person out of every manager and supervisor position (they were deleted or erased). */
  forget(tenant: string, personId: string) {
    const o = this.get(tenant), units: Record<string, UnitLeads> = {}; let changed = false;
    for (const [k, l] of Object.entries(o.units)) { const next: UnitLeads = { managerId: l.managerId === personId ? undefined : l.managerId, supervisorIds: l.supervisorIds.filter(x => x !== personId) }; if (next.managerId !== l.managerId || next.supervisorIds.length !== l.supervisorIds.length) changed = true; if (next.managerId || next.supervisorIds.length) units[k] = next; }
    if (changed) this.put(tenant, { ...o, units });
  }
  setLeads(tenant: string, kind: unknown, name: unknown, input: any, actor = 'system'): UnitLeads {
    if (kind !== 'department' && kind !== 'branch') throw new HttpError(400, 'choose department or branch'); if (typeof name !== 'string' || !this.names(tenant, kind).includes(name)) throw new HttpError(404, `no one on file is in the ${kind} "${String(name).slice(0, 60)}"`);
    const ok = new Set(this.staff(tenant).map(p => p.id)), managerId = input?.managerId ? String(input.managerId) : undefined, sup = input?.supervisorIds ?? [];
    if (managerId && !ok.has(managerId)) throw new HttpError(400, 'the manager must be an employee or contractor on file'); if (!Array.isArray(sup) || !sup.every((x: unknown) => typeof x === 'string' && ok.has(x))) throw new HttpError(400, 'supervisors must be employees or contractors on file');
    if (sup.length > 30) throw new HttpError(400, 'at most 30 supervisors');
    const o = this.get(tenant), leads: UnitLeads = { managerId, supervisorIds: [...new Set(sup as string[])] }, units = { ...o.units }; if (!managerId && !leads.supervisorIds.length) delete units[key(kind, name)]; else units[key(kind, name)] = leads;
    this.put(tenant, { ...o, units }); this.store.audit(tenant, actor, 'org.leads', { kind, name, manager: !!managerId, supervisors: leads.supervisorIds.length }); return leads;
  }
  /** Every department and branch, with its head count and who leads it. */
  overview(tenant: string) {
    const staff = this.staff(tenant), o = this.get(tenant), who = new Map(staff.map(p => [p.id, nameOf(p)]));
    const unit = (kind: UnitKind) => this.names(tenant, kind).map(name => { const l = o.units[key(kind, name)] ?? { supervisorIds: [] }; return { kind, name, people: staff.filter(p => p[kind] === name).length, managerId: l.managerId && who.has(l.managerId) ? l.managerId : undefined, manager: l.managerId ? who.get(l.managerId) : undefined,
      supervisorIds: l.supervisorIds.filter(x => who.has(x)), supervisors: l.supervisorIds.map(x => who.get(x)).filter(Boolean) as string[] }; });
    return { departments: unit('department'), branches: unit('branch'), regions: o.regions };
  }
  /** The manager and supervisors a person answers to: those of their department and of their branch. */
  leadsOf(tenant: string, p: Person): { managers: Person[]; supervisors: Person[] } {
    const o = this.get(tenant), ids = (f: (l: UnitLeads) => string[]) => [...new Set((['department', 'branch'] as UnitKind[]).flatMap(k => p[k] && o.units[key(k, p[k]!)] ? f(o.units[key(k, p[k]!)]) : []))].filter(id => id !== p.id);
    const get = (list: string[]) => list.map(id => this.store.getPerson(tenant, id)).filter((x): x is Person => !!x && x.status !== 'deleted');
    return { managers: get(ids(l => l.managerId ? [l.managerId] : [])), supervisors: get(ids(l => l.supervisorIds)) };
  }
  /** Says whether a person falls inside any of these regions: by department or by branch. Unknown regions give nobody. */
  filterFor(tenant: string, regionIds: string[]): (p: Person) => boolean {
    const rs = this.get(tenant).regions.filter(r => regionIds.includes(r.id)), deps = new Set(rs.flatMap(r => r.departments)), brs = new Set(rs.flatMap(r => r.branches));
    return p => (!!p.department && deps.has(p.department)) || (!!p.branch && brs.has(p.branch));
  }
}
