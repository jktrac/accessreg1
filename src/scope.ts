// A custom role can be limited to some sites and/or areas. This works out what such a role may see:
//   terminals  - those at one of its sites, or in one of its areas
//   people     - those with an access group that covers one of its areas
//   groups     - "touching" ones are visible; only groups lying wholly inside its areas may be given or taken away
import type { Store } from './store.ts';
import type { AccessGroup, Device, Person } from './types.ts';

export interface RoleScope { sites: string[]; areas: string[] }
export const isScoped = (s?: RoleScope): s is RoleScope => !!s && (s.sites.length > 0 || s.areas.length > 0);

export class Scope {
  readonly devices: Device[]; readonly deviceIds: Set<string>; readonly areaIds: Set<string>;
  /** True when one of the role's terminals has no area: such a terminal takes everybody, so everybody is in view. */
  readonly open: boolean;
  private store: Store; private tenant: string; private groups: AccessGroup[]; private people?: Set<string>;
  /** Set when the user is limited to people (the departments and branches of their regions), with or without a limit on terminals. */ readonly byPeople: boolean;
  private only?: (p: Person) => boolean; private all: boolean;
  constructor(store: Store, tenant: string, rs: RoleScope | undefined, only?: (p: Person) => boolean) {
    this.store = store; this.tenant = tenant; this.only = only; this.byPeople = !!only; this.all = !isScoped(rs);
    const sites = new Set(rs?.sites ?? []), areas = new Set(rs?.areas ?? []);
    this.devices = store.listDevices(tenant).filter(d => this.all || (!!d.siteId && sites.has(d.siteId)) || (!!d.areaId && areas.has(d.areaId)));
    this.deviceIds = new Set(this.devices.map(d => d.id));
    this.areaIds = new Set([...areas, ...this.devices.map(d => d.areaId).filter((x): x is string => !!x)]);
    this.open = this.all || this.devices.some(d => !d.areaId);
    this.groups = store.listGroups(tenant);
  }
  hasDevice(id: string) { return this.deviceIds.has(id); }
  /** The group gives access to at least one of the role's areas. */
  touches(g: AccessGroup) { return this.open || g.areaIds.some(a => this.areaIds.has(a)); }
  /** The group gives access to nothing outside the role's areas, so the role may hand it out or take it away. */
  assignable(g: AccessGroup) { return this.all || (g.areaIds.length > 0 && g.areaIds.every(a => this.areaIds.has(a))); }
  group(id: string) { return this.groups.find(g => g.id === id); }
  covers(p: Pick<Person, 'accessGroupIds'>) { return this.open || p.accessGroupIds.some(id => { const g = this.group(id); return !!g && this.touches(g); }); }
  get personIds(): Set<string> { return this.people ??= new Set(this.store.listPeople(this.tenant).filter(p => this.covers(p) && (!this.only || this.only(p))).map(p => p.id)); }
  hasPerson(id: string) { return this.personIds.has(id); }
}
