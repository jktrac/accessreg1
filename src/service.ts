import { tidyMac } from './drivers/virdi.ts';
import { OrgService } from './org.ts';
import { ComplianceService } from './compliance.ts';
import { HolidayService } from './holidays.ts';
import { randomInt, randomUUID } from 'node:crypto';
import type { Place, PlaceType, AccessEvent, AccessGroup, AccessProfile, Credential, Device, DeviceUserSummary, Person, Schedule } from './types.ts';
import { buildDeviceUser, eligible } from './sync/engine.ts';
import { isTimeZone, zoneOffsetMinutes } from './time.ts';
import { applyNewPersonSettings, getPeopleSettings, missingRequired } from './people-settings.ts';
export { isTimeZone, zoneOffsetMinutes };
import { validateSchedule } from './schedule.ts';
import type { DriverHost } from './drivers/host.ts';
import type { DeviceDriver } from './drivers/driver.ts';
import { Store } from './store.ts';
import { SyncEngine } from './sync/engine.ts';

export interface DeviceStatus {
  id: string; name: string; vendor: string; online: boolean;
  firmware?: string; /** Serial number or hardware address, where the terminal tells. */ serial?: string; /** Worth knowing, not a problem. */ notes?: string[]; userCount?: number; userCapacity?: number; error?: string;
  /** True while the first answer from the terminal is still awaited: neither online nor offline yet. */
  checking?: boolean;
  /** Plain-language problems with this terminal, worst first. Empty when all is well. */
  issues?: string[];
  [extra: string]: unknown;
}

/** Wraps a DriverHost so every driver's real-time events land in the store (once per device). */
class EventingHost implements DriverHost {
  private wired = new Set<string>();
  private inner: DriverHost;
  private onEvent: (tenantId: string, e: AccessEvent) => void;
  constructor(inner: DriverHost, onEvent: (tenantId: string, e: AccessEvent) => void) {
    this.inner = inner; this.onEvent = onEvent;
  }
  async driverFor(device: Device): Promise<DeviceDriver> {
    const d = await this.inner.driverFor(device);
    const key = `${device.tenantId}/${device.id}`;
    if (!this.wired.has(key)) {
      this.wired.add(key);
      d.onEvent(e => this.onEvent(device.tenantId, { ...e, deviceId: device.id }));
    }
    return d;
  }
  forget(device: Device) { this.wired.delete(`${device.tenantId}/${device.id}`); this.inner.forget?.(device); }
}

/** A VIRDI terminal is known by its terminal ID and, once seen or typed, its hardware (MAC) address. */
export function virdiOptions(o: Record<string, unknown>): Record<string, unknown> {
  const id = Number(o.terminalId); if (o.terminalId === '' || o.terminalId === undefined || !Number.isInteger(id) || id < 1 || id > 99_999_999) throw new HttpError(400, 'a VIRDI terminal needs its terminal ID: the number set on the terminal, 1 to 99999999');
  const out: Record<string, unknown> = { terminalId: id };
  if (o.mac !== undefined && o.mac !== null && o.mac !== '') { const mac = tidyMac(o.mac); if (!mac) throw new HttpError(400, 'the hardware (MAC) address is 12 letters and digits, like 00:02:65:22:A3:D8'); out.mac = mac; }
  return out;
}

/** Application service: the only thing the API (or a future UI/CLI) talks to. */
const PLACE_RANK: Record<string, number> = { campus: 1, building: 2, floor: 3 };
const BIOMETRIC = ['face', 'fingerprint', 'iris'];
export class AccessService {
  store: Store;
  engine: SyncEngine;
  host: DriverHost;
  private listeners = new Set<(tenantId: string, e: AccessEvent) => void>();

  /** The account's public holiday calendar. */ readonly holidays: HolidayService;
  /** Departments, branches, their managers and supervisors, and regions. */ readonly org: OrgService; /** Certificates, medicals, inductions and permits. */ readonly compliance: ComplianceService;
  constructor(store: Store, host: DriverHost, backoffMs?: number[]) {
    this.store = store;
    this.host = new EventingHost(host, (t, e) => this.ingestEvent(t, e));
    this.engine = new SyncEngine(store, this.host, backoffMs);
    this.org = new OrgService(store); this.compliance = new ComplianceService(store); this.compliance.onChange = (t, id) => this.pushPerson(t, id); this.compliance.leads = t => p => { const l = this.org.leadsOf(t, p); return [...l.managers, ...l.supervisors]; };
    this.engine.blockedBy = (t, p) => this.compliance.blockedBy(t, p); this.engine.messageFor = (t, p) => this.compliance.messageFor(t, p);
    this.holidays = new HolidayService(store); this.engine.calendar = t => this.holidays.dates(t, 'access', [new Date().getUTCFullYear(), new Date().getUTCFullYear() + 1]);
    this.holidays.onChange = t => { this.engine.configChanged(t); this.engine.refreshDay(t); };
  }

  /** Single entry point for device events, whether they come from an in-process driver or a site agent. */
  ingestEvent(tenantId: string, e: AccessEvent): boolean {
    const dev = this.store.listDevices(tenantId).find(d => d.id === e.deviceId);
    e = { ...e, areaId: e.areaId ?? dev?.areaId, direction: e.direction ?? dev?.direction };
    // A VIRDI terminal knows people by number, not by our record id: the number is the person's user number.
    if (dev?.vendor === 'virdi' && e.userId && !this.store.getPerson(tenantId, e.userId)) { const no = Number(e.userId), p = this.store.listPeople(tenantId).find(x => x.userNo && Number(x.userNo) === no && x.status !== 'deleted'); if (p) e.userId = p.id; }
    const isNew = this.store.saveEvent(tenantId, e);
    if (isNew) this.listeners.forEach(l => l(tenantId, e));
    return isNew;
  }

  private pollingLogs = false;
  /** Why the last attempt to read a terminal's log failed (tenant/deviceId -> message). Cleared on the next success. */
  logErrors = new Map<string, string>();
  /**
   * Fetch access records from terminals that keep their own log (drivers with logPull). This is how events arrive from
   * terminals without a live feed, and it also fills the gap after a terminal or the network was down.
   * A cursor per device remembers how far we got; records are de-duplicated on ingest, so overlap is harmless.
   */
  async pollLogs(tenantId?: string, now = Date.now(), onlyDeviceId?: string): Promise<number> {
    if (this.pollingLogs) return 0;
    this.pollingLogs = true; let added = 0;
    try {
      for (const t of tenantId ? [tenantId] : this.store.tenants()) for (const d of this.store.listDevices(t)) {
        if (onlyDeviceId && d.id !== onlyDeviceId) continue;
        try {
          const drv = await this.host.driverFor(d);
          if (!drv.capabilities().logPull || !drv.pullLogs) { this.logErrors.delete(`${t}/${d.id}`); continue; }   // a terminal with a live feed has no log to read: nothing is wrong once it is reachable
          const key = 'logcursor:' + d.id;
          const since = this.store.getSetting(t, key) ?? new Date(now - 7 * 86_400_000).toISOString();
          let latest = since;
          for (const e of await drv.pullLogs(since)) {
            const ms = Date.parse(e.time);
            if (!Number.isFinite(ms) || ms > now + 86_400_000) continue; // a terminal with a wildly wrong clock must not write future events
            if (this.ingestEvent(t, { ...e, deviceId: d.id })) added++;
            if (e.time > latest) latest = e.time;
          }
          if (latest !== since) this.store.setSetting(t, key, latest);
          this.logErrors.delete(`${t}/${d.id}`);
        } catch (e: any) { this.logErrors.set(`${t}/${d.id}`, String(e?.message ?? e)); } // shown on the Sync screen; we try again next round
      }
    } finally { this.pollingLogs = false; }
    return added;
  }

  subscribe(cb: (tenantId: string, e: AccessEvent) => void) { this.listeners.add(cb); return () => this.listeners.delete(cb); }

  // ---- devices
  addDevice(tenantId: string, d: Omit<Device, 'id' | 'tenantId'> & { id?: string }, actor = 'system'): Device {
    const dev: Device = { ...d, id: d.id ?? randomUUID(), tenantId };
    if (!this.store.listDevices(tenantId).some(x => x.id === dev.id)) this.limits?.device(tenantId);
    this.store.saveDevice(dev);
    this.store.audit(tenantId, actor, 'device.add', { id: dev.id, vendor: dev.vendor });
    // bring the new device up to date with everyone already in the tenant
    this.store.tx(() => {
      this.store.enqueue(tenantId, dev.id, 'pushConfig', '*config');
      for (const p of this.store.listPeople(tenantId)) this.store.enqueue(tenantId, dev.id, 'upsertUser', p.id);
    });
    return dev;
  }

  /** Change a device's name or area. An area change re-evaluates who may be on every device. */
  updateDevice(tenantId: string, id: string, patch: { name?: string; areaId?: string | null; direction?: string | null; host?: string; port?: number | null; siteId?: string | null; password?: string; excludeFromTna?: boolean; excludeFromApb?: boolean; enforceSchedules?: boolean }, actor = 'system'): Device {
    const d = this.store.listDevices(tenantId).find(x => x.id === id);
    if (!d) throw new HttpError(404, 'device not found');
    const next: Device = { ...d };
    if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim();
    if (patch.areaId !== undefined) next.areaId = patch.areaId || undefined;
    if (patch.direction !== undefined) {
      if (patch.direction && !['in', 'out', 'both'].includes(patch.direction)) throw new HttpError(400, 'direction must be in, out or both');
      next.direction = (patch.direction || undefined) as Device['direction'];
    }
    if (patch.host !== undefined) {
      if (typeof patch.host !== 'string' || !/^[A-Za-z0-9.\-:]{1,253}$/.test(patch.host.trim())) throw new HttpError(400, 'the address must be an IP address or host name, without http:// or a port');
      next.host = patch.host.trim();
    }
    if (patch.port !== undefined) {
      if (patch.port !== null && !(Number.isInteger(patch.port) && patch.port > 0 && patch.port < 65536)) throw new HttpError(400, 'port must be 1-65535');
      next.port = patch.port ?? undefined;
    }
    if (patch.siteId !== undefined) next.siteId = patch.siteId || undefined;
    if (patch.excludeFromTna !== undefined) { if (typeof patch.excludeFromTna !== 'boolean') throw new HttpError(400, 'excludeFromTna must be true or false'); next.excludeFromTna = patch.excludeFromTna || undefined; }
    let resend = false;
    if (patch.enforceSchedules !== undefined) { if (typeof patch.enforceSchedules !== 'boolean') throw new HttpError(400, 'enforceSchedules must be true or false'); resend = !!d.enforceSchedules !== patch.enforceSchedules; next.enforceSchedules = patch.enforceSchedules || undefined; }
    if (resend) queueMicrotask(() => { try { this.engine.resend(tenantId, id); } catch (e) { console.error('resend error', e); } });
    if (patch.excludeFromApb !== undefined) { if (typeof patch.excludeFromApb !== 'boolean') throw new HttpError(400, 'excludeFromApb must be true or false'); next.excludeFromApb = patch.excludeFromApb || undefined; }
    const anyPatch = patch as { terminalId?: unknown; mac?: unknown };
    if (d.vendor === 'virdi' && (anyPatch.terminalId !== undefined || anyPatch.mac !== undefined)) next.options = virdiOptions({ ...(d.options ?? {}), ...(anyPatch.terminalId !== undefined ? { terminalId: anyPatch.terminalId } : {}), ...(anyPatch.mac !== undefined ? { mac: anyPatch.mac } : {}) });
    if (patch.password !== undefined && patch.password !== '') {
      if (typeof patch.password !== 'string' || patch.password.length > 128) throw new HttpError(400, 'password must be text of at most 128 characters');
      next.options = { ...(d.options ?? {}), password: patch.password };
    }
    const reconnect = next.host !== d.host || next.port !== d.port || next.siteId !== d.siteId || next.options !== d.options;
    this.store.saveDevice(next);
    if (reconnect) { this.host.forget?.(d); this.logErrors.delete(`${tenantId}/${id}`); }
    // never write the password into the audit trail
    this.statusCache.delete(`${tenantId}/${id}`);                     // its status is asked afresh
    this.store.audit(tenantId, actor, 'device.update', { id, name: next.name, host: next.host, port: next.port, areaId: next.areaId, siteId: next.siteId, passwordChanged: next.options !== d.options || undefined });
    this.engine.configChanged(tenantId);
    return next;
  }

  /**
   * Remove a terminal from this system. Its past events stay in the log.
   * With removePeople, the people this system put on the terminal are deleted from it first, so the door stops opening for them;
   * if that cannot be done (terminal offline) nothing is deleted, and the caller can choose to delete without it.
   */
  async deleteDevice(tenantId: string, id: string, opts: { removePeople?: boolean } = {}, actor = 'system') {
    const d = this.device(tenantId, id);
    let removed = 0;
    if (opts.removePeople) {
      try {
        const drv = await this.host.driverFor(d);
        const ours = new Set(this.store.listPeople(tenantId).map(p => p.id));
        for (const uid of await drv.listUserIds()) if (ours.has(uid)) { await drv.deleteUser(uid); removed++; }
      } catch (e: any) {
        throw new HttpError(502, `Could not remove people from ${d.name} (${String(e?.message ?? e).replace(/^uFace [^:]+: /, '')}). Nothing was deleted. Bring the terminal online and try again, or delete it without removing people.`);
      }
    }
    this.store.deleteDevice(tenantId, id);
    this.statusCache.delete(`${tenantId}/${id}`);
    this.host.forget?.(d); this.logErrors.delete(`${tenantId}/${id}`);
    this.engine.warnings = this.engine.warnings.filter(w => w.deviceId !== id);
    this.store.audit(tenantId, actor, 'device.delete', { id, name: d.name, peopleRemovedFromTerminal: opts.removePeople ? removed : 'not requested' });
    return { deleted: true, peopleRemovedFromTerminal: removed };
  }

  // ---- schedules and access groups
  saveSchedule(tenantId: string, input: Partial<Schedule> & { name: string }, actor = 'system'): Schedule {
    const err = validateSchedule(input); if (err) throw new HttpError(400, err);
    const sc: Schedule = { windows: [], holidays: [], ...input, id: input.id ?? randomUUID(), tenantId } as Schedule; delete sc.calendar;
    if (sc.onHoliday !== 'bands') delete sc.holidayWindows; else if (!sc.holidayWindows?.length) throw new HttpError(400, 'give the times for public holidays, or choose "closed"');
    this.store.saveSchedule(sc);
    this.store.audit(tenantId, actor, 'schedule.save', { id: sc.id, name: sc.name });
    this.engine.configChanged(tenantId); this.engine.refreshDay(tenantId);
    return sc;
  }
  deleteSchedule(tenantId: string, id: string, actor = 'system') {
    const used = this.store.listGroups(tenantId).find(g => g.scheduleId === id);
    if (used) throw new HttpError(409, `schedule is used by access group "${used.name}"`);
    this.store.deleteSchedule(tenantId, id);
    this.store.audit(tenantId, actor, 'schedule.delete', { id });
    this.engine.configChanged(tenantId);
  }
  saveGroup(tenantId: string, input: Partial<AccessGroup> & { name: string }, actor = 'system'): AccessGroup {
    if (typeof input.name !== 'string' || !input.name.trim()) throw new HttpError(400, 'name required');
    if (input.areaIds !== undefined && (!Array.isArray(input.areaIds) || !input.areaIds.every(a => typeof a === 'string' && a))) throw new HttpError(400, 'areaIds must be a list of names');
    if (input.scheduleId && !this.store.listSchedules(tenantId).some(x => x.id === input.scheduleId)) throw new HttpError(400, 'unknown schedule');
    const g: AccessGroup = { areaIds: [], ...input, id: input.id ?? randomUUID(), tenantId } as AccessGroup;
    if (input.placeIds !== undefined) {                              // places picked at a higher level: the group opens every area under them
      const known = new Set(this.places(tenantId).nodes.map(n => n.id));
      if (!Array.isArray(input.placeIds) || !input.placeIds.every(x => typeof x === 'string' && known.has(x))) throw new HttpError(400, 'choose the places from the list');
      g.placeIds = [...new Set(input.placeIds)]; if (!g.placeIds.length) { delete g.placeIds; delete g.ownAreaIds; }
    }
    if (g.placeIds?.length) { g.ownAreaIds = [...new Set(input.areaIds ?? g.ownAreaIds ?? [])]; g.areaIds = this.groupAreas(tenantId, g); }
    this.store.saveGroup(g);
    this.store.audit(tenantId, actor, 'group.save', { id: g.id, name: g.name, areaIds: g.areaIds, scheduleId: g.scheduleId });
    this.engine.configChanged(tenantId);
    return g;
  }
  deleteGroup(tenantId: string, id: string, actor = 'system') {
    this.store.deleteGroup(tenantId, id);
    const profs = this.listProfiles(tenantId); if (profs.some(x => x.groupIds.includes(id))) this.store.setSetting(tenantId, 'access.profiles', JSON.stringify(profs.map(x => ({ ...x, groupIds: x.groupIds.filter(g => g !== id) }))));
    for (const p of this.store.listPeople(tenantId)) // nobody keeps a dangling group
      if (p.accessGroupIds.includes(id) || p.ownGroupIds?.includes(id)) this.store.savePerson({ ...p, accessGroupIds: p.accessGroupIds.filter(x => x !== id), ownGroupIds: p.ownGroupIds?.filter(x => x !== id) });
    this.store.audit(tenantId, actor, 'group.delete', { id });
    this.engine.configChanged(tenantId);
  }

  // ---- where things are: Corporate > campus > building > floor > area. Any level may be skipped.
  places(tenantId: string): { nodes: Place[]; areas: Record<string, string> } {
    try { const v = JSON.parse(this.store.getSetting(tenantId, 'places') ?? '{}'); return { nodes: Array.isArray(v.nodes) ? v.nodes : [], areas: v.areas && typeof v.areas === 'object' ? v.areas : {} }; } catch { return { nodes: [], areas: {} }; }
  }
  /** Every area name in use: on a terminal, in a group, or placed in the tree. */
  areaNames(tenantId: string): string[] {
    return [...new Set([...this.store.listDevices(tenantId).map(d => d.areaId), ...this.store.listGroups(tenantId).flatMap(g => g.ownAreaIds ?? g.areaIds), ...Object.keys(this.places(tenantId).areas)].filter((a): a is string => !!a))].sort((a, b) => a.localeCompare(b));
  }
  private savePlaces(tenantId: string, v: { nodes: Place[]; areas: Record<string, string> }) {
    this.store.setSetting(tenantId, 'places', JSON.stringify(v));
    // groups that pick places follow the tree
    let changed = false;
    for (const g of this.store.listGroups(tenantId)) { if (!g.placeIds?.length) continue; const live = g.placeIds.filter(id => v.nodes.some(n => n.id === id)), next = { ...g, placeIds: live }; next.areaIds = this.groupAreas(tenantId, next);
      if (live.length !== g.placeIds.length || next.areaIds.length !== g.areaIds.length || next.areaIds.some(a => !g.areaIds.includes(a))) { this.store.saveGroup(next); changed = true; } }
    if (changed) this.engine.configChanged(tenantId);
  }
  /** The areas under a place, at any depth. */
  areasUnder(tenantId: string, placeId: string): string[] {
    const { nodes, areas } = this.places(tenantId), inside = new Set([placeId]);
    for (let grew = true; grew;) { grew = false; for (const n of nodes) if (n.parentId && inside.has(n.parentId) && !inside.has(n.id)) { inside.add(n.id); grew = true; } }
    return Object.entries(areas).filter(([, p]) => inside.has(p)).map(([a]) => a).sort();
  }
  private groupAreas(tenantId: string, g: Pick<AccessGroup, 'placeIds' | 'ownAreaIds' | 'areaIds'>): string[] {
    return [...new Set([...(g.ownAreaIds ?? g.areaIds ?? []), ...(g.placeIds ?? []).flatMap(p => this.areasUnder(tenantId, p))])];
  }
  /** Add, rename or move a place. A place sits under a place of a higher level (a floor under a building or a campus), or directly under Corporate. */
  savePlace(tenantId: string, input: any, actor = 'system'): Place {
    const v = this.places(tenantId), cur = input?.id ? v.nodes.find(n => n.id === input.id) : undefined; if (input?.id && !cur) throw new HttpError(404, 'place not found');
    const type: PlaceType = cur?.type ?? input?.type; if (!(type in PLACE_RANK)) throw new HttpError(400, 'choose campus, building or floor');
    const name = typeof input?.name === 'string' ? input.name.trim() : ''; if (!name || name.length > 80) throw new HttpError(400, 'give it a name (up to 80 characters)');
    const parentId: string | undefined = input?.parentId ? String(input.parentId) : undefined, parent = parentId ? v.nodes.find(n => n.id === parentId) : undefined;
    if (parentId && !parent) throw new HttpError(400, 'the place it belongs to was not found');
    if (parent && PLACE_RANK[parent.type] >= PLACE_RANK[type]) throw new HttpError(400, `a ${type} cannot go under a ${parent.type}: it belongs under ${type === 'campus' ? 'Corporate' : type === 'building' ? 'a campus, or Corporate' : 'a building, a campus, or Corporate'}`);
    if (v.nodes.some(n => n.id !== cur?.id && n.type === type && (n.parentId ?? '') === (parentId ?? '') && n.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, `there is already a ${type} called "${name}" there`);
    if (!cur && v.nodes.length >= 2000) throw new HttpError(400, 'at most 2000 places');
    const node: Place = { id: cur?.id ?? randomUUID(), name, type, parentId };
    this.savePlaces(tenantId, { nodes: [...v.nodes.filter(n => n.id !== node.id), node], areas: v.areas });
    this.store.audit(tenantId, actor, cur ? 'place.update' : 'place.create', { id: node.id, type, name, under: parent?.name ?? 'Corporate' });
    return node;
  }
  /** Remove a place. What was under it moves up to where it stood. */
  deletePlace(tenantId: string, id: string, actor = 'system') {
    const v = this.places(tenantId), hit = v.nodes.find(n => n.id === id); if (!hit) throw new HttpError(404, 'place not found');
    const up = hit.parentId, areas = Object.fromEntries(Object.entries(v.areas).flatMap(([a, p]) => p !== id ? [[a, p]] : up ? [[a, up]] : []));
    this.savePlaces(tenantId, { nodes: v.nodes.filter(n => n.id !== id).map(n => n.parentId === id ? { ...n, parentId: up } : n), areas });
    this.store.audit(tenantId, actor, 'place.delete', { id, type: hit.type, name: hit.name });
  }
  /** Say where an area is: on a floor, in a building, on a campus, or (null) directly under Corporate. */
  placeArea(tenantId: string, areaId: unknown, parentId: unknown, actor = 'system') {
    const v = this.places(tenantId), area = typeof areaId === 'string' ? areaId.trim() : ''; if (!area || !this.areaNames(tenantId).includes(area)) throw new HttpError(404, 'area not found');
    const areas = { ...v.areas }; if (parentId) { if (!v.nodes.some(n => n.id === parentId)) throw new HttpError(400, 'the place it belongs to was not found'); areas[area] = String(parentId); } else delete areas[area];
    this.savePlaces(tenantId, { nodes: v.nodes, areas });
    this.store.audit(tenantId, actor, 'place.area', { area, under: parentId ? v.nodes.find(n => n.id === parentId)!.name : 'Corporate' });
  }

  /** A copy of a group under a new name, to change from there. */
  cloneGroup(tenantId: string, id: string, name: unknown, actor = 'system'): AccessGroup {
    const g = this.store.listGroups(tenantId).find(x => x.id === id); if (!g) throw new HttpError(404, 'access group not found');
    const nm = this.freshName(name, this.store.listGroups(tenantId).map(x => x.name), 'access group');
    const made = this.saveGroup(tenantId, { name: nm, areaIds: [...(g.ownAreaIds ?? g.areaIds)], placeIds: g.placeIds ? [...g.placeIds] : undefined, scheduleId: g.scheduleId }, actor);
    this.store.audit(tenantId, actor, 'group.clone', { from: g.name, to: nm }); return made;
  }
  private freshName(name: unknown, taken: string[], what: string): string {
    const nm = typeof name === 'string' ? name.trim() : ''; if (!nm || nm.length > 80) throw new HttpError(400, `give the ${what} a name (up to 80 characters)`);
    if (taken.some(t => t.toLowerCase() === nm.toLowerCase())) throw new HttpError(409, `there is already an ${what} called "${nm}"`);
    return nm;
  }

  // ---- access profiles: named sets of access groups
  listProfiles(tenantId: string): AccessProfile[] { try { const v = JSON.parse(this.store.getSetting(tenantId, 'access.profiles') ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
  profileGroupIds(tenantId: string, profileId?: string | null): string[] { return profileId ? this.listProfiles(tenantId).find(x => x.id === profileId)?.groupIds ?? [] : []; }
  saveProfile(tenantId: string, input: any, actor = 'system'): AccessProfile {
    const all = this.listProfiles(tenantId), cur = input?.id ? all.find(x => x.id === input.id) : undefined; if (input?.id && !cur) throw new HttpError(404, 'access profile not found');
    const name = this.freshName(input?.name, all.filter(x => x.id !== cur?.id).map(x => x.name), 'access profile');
    const known = new Set(this.store.listGroups(tenantId).map(g => g.id)), ids = input?.groupIds;
    if (!Array.isArray(ids) || !ids.every((g: unknown) => typeof g === 'string' && known.has(g))) throw new HttpError(400, 'choose the access groups of this profile from the list');
    if (!ids.length) throw new HttpError(400, 'a profile needs at least one access group');
    if (!cur && all.length >= 500) throw new HttpError(400, 'at most 500 access profiles');
    const prof: AccessProfile = { id: cur?.id ?? randomUUID(), name, groupIds: [...new Set(ids as string[])] };
    this.store.setSetting(tenantId, 'access.profiles', JSON.stringify([...all.filter(x => x.id !== prof.id), prof].sort((a, b) => a.name.localeCompare(b.name))));
    this.store.audit(tenantId, actor, cur ? 'profile.update' : 'profile.create', { id: prof.id, name, groups: prof.groupIds.length });
    if (cur) this.reapplyProfile(tenantId, prof.id);                 // everyone who has it gets the new set
    return prof;
  }
  cloneProfile(tenantId: string, id: string, name: unknown, actor = 'system'): AccessProfile {
    const src = this.listProfiles(tenantId).find(x => x.id === id); if (!src) throw new HttpError(404, 'access profile not found');
    const made = this.saveProfile(tenantId, { name, groupIds: src.groupIds }, actor);
    this.store.audit(tenantId, actor, 'profile.clone', { from: src.name, to: made.name }); return made;
  }
  /** Remove a profile. People who have it lose it (and the groups it gave them); roster entries for it are dropped. */
  deleteProfile(tenantId: string, id: string, actor = 'system'): { people: number } {
    const all = this.listProfiles(tenantId), hit = all.find(x => x.id === id); if (!hit) throw new HttpError(404, 'access profile not found');
    this.store.setSetting(tenantId, 'access.profiles', JSON.stringify(all.filter(x => x.id !== id)));
    let n = 0;
    for (const p of this.store.listPeople(tenantId)) {
      const had = p.profileId === id, inRoster = p.profileRoster?.some(r => r.profileId === id); if (!had && !inRoster) continue;
      const own = p.ownGroupIds ?? p.accessGroupIds;
      this.store.savePerson({ ...p, profileId: had ? undefined : p.profileId, ownGroupIds: own, accessGroupIds: had ? [...own] : p.accessGroupIds, profileRoster: p.profileRoster?.filter(r => r.profileId !== id) });
      if (had) { n++; this.engine.personChanged(tenantId, p.id); }
    }
    this.store.audit(tenantId, actor, 'profile.delete', { id, name: hit.name, people: n });
    return { people: n };
  }
  /** Work a profile's groups into everyone who has it, after the profile changed. */
  private reapplyProfile(tenantId: string, profileId: string) {
    const groups = this.profileGroupIds(tenantId, profileId);
    for (const p of this.store.listPeople(tenantId)) if (p.profileId === profileId) { const own = p.ownGroupIds ?? p.accessGroupIds; this.store.savePerson({ ...p, ownGroupIds: own, accessGroupIds: [...new Set([...own, ...groups])] }); this.engine.personChanged(tenantId, p.id); }
  }
  /** Give a person a profile now (null: none). Their own groups stay. `quiet` is for the roster, which writes its own audit line. */
  setPersonProfile(tenantId: string, id: string, profileId: string | null, actor = 'system', extra: Partial<Person> = {}): Person {
    const p = this.store.getPerson(tenantId, id); if (!p) throw new HttpError(404, 'person not found');
    if (p.status === 'deleted') throw new HttpError(409, 'this person is deleted: restore them first');
    const prof = profileId ? this.listProfiles(tenantId).find(x => x.id === profileId) : undefined; if (profileId && !prof) throw new HttpError(400, 'unknown access profile');
    const own = p.ownGroupIds ?? p.accessGroupIds, next: Person = { ...p, ...extra, profileId: prof?.id, ownGroupIds: own, accessGroupIds: [...new Set([...own, ...(prof?.groupIds ?? [])])] };
    this.store.savePerson(next); this.store.audit(tenantId, actor, 'person.profile', { id, profile: prof?.name ?? null });
    this.engine.personChanged(tenantId, id);
    return next;
  }

  /** The last answer from each terminal, so a screen never waits on one that is not answering. */
  private statusCache = new Map<string, { at: number; value?: DeviceStatus; busy?: Promise<DeviceStatus> }>();
  /**
   * The state of every terminal. Screens get the last known state at once while a fresh check runs in the background
   * (a terminal that is switched off takes seconds to give up on). `fresh` waits for a new answer from every terminal.
   */
  async deviceStatuses(tenantId: string, opts: { fresh?: boolean; maxWaitMs?: number } = {}): Promise<DeviceStatus[]> {
    const wait = opts.maxWaitMs ?? 1500;
    return Promise.all(this.store.listDevices(tenantId).map(async d => {
      const key = `${tenantId}/${d.id}`, c = this.statusCache.get(key) ?? {} as { at: number; value?: DeviceStatus; busy?: Promise<DeviceStatus> };
      this.statusCache.set(key, c);
      if (!c.busy) c.busy = this.probeDevices(tenantId, d.id).then(v => { c.value = v; c.at = Date.now(); return v; }).finally(() => { c.busy = undefined; });
      if (opts.fresh) return c.busy;
      // details that can be edited come from the record as it is now, not from the last answer
      const base = { id: d.id, name: d.name, vendor: d.vendor, timeZone: d.timeZone, excludeFromTna: d.excludeFromTna, excludeFromApb: d.excludeFromApb, enforceSchedules: d.enforceSchedules, host: d.host, port: d.port, siteId: d.siteId, areaId: d.areaId, direction: d.direction };
      c.busy.catch(() => { /* reported through whoever waits for it */ });
      if (c.value && !c.value.online) return { ...c.value, ...base };  // it was not answering a moment ago: do not make the screen wait for it again
      // otherwise give the terminal a moment to answer, and fall back on the last known state if it does not
      const first = await Promise.race([c.busy.catch(() => undefined), new Promise<undefined>(res => setTimeout(() => res(undefined), wait).unref())]);
      if (first) return first;
      if (c.value) return { ...c.value, ...base };
      return first ?? { ...base, online: false, checking: true, issues: [] };
    }));
  }
  /** Ask one terminal (or all) how it is. Can take as long as the terminal's time-out. */
  private async probeDevices(tenantId: string, onlyId: string): Promise<DeviceStatus> {
    const failing = this.store.failing(tenantId, 1000);
    const all = await Promise.all(this.store.listDevices(tenantId).filter(d => d.id === onlyId).map(async d => {
      // Everything an operator should know about this terminal in one place (shown in the Status column).
      const waiting = () => {
        const out: string[] = [], log = this.logErrors.get(`${tenantId}/${d.id}`), stuck = failing.filter(f => f.deviceId === d.id).length;
        if (log) out.push('Its event log could not be read: ' + log.replace(/^uFace [^:]+: /, ''));
        if (stuck) out.push(`${stuck} change${stuck > 1 ? 's' : ''} not accepted by the terminal. See the Sync screen.`);
        return out;
      };
      const base = { id: d.id, name: d.name, vendor: d.vendor, timeZone: d.timeZone, excludeFromTna: d.excludeFromTna, excludeFromApb: d.excludeFromApb, host: d.host, port: d.port, siteId: d.siteId, areaId: d.areaId, direction: d.direction };
      try {
        const drv = await this.host.driverFor(d);
        const info = await drv.info();
        // Is the terminal's own clock in the zone it should be? Expected: the zone set for it, else this server's zone.
        const expected = d.timeZone ? zoneOffsetMinutes(d.timeZone) : -new Date().getTimezoneOffset();
        const clock = info.clockOffsetMinutes === undefined ? {} : { clockOffsetMinutes: info.clockOffsetMinutes, clockWrong: info.clockOffsetMinutes !== expected };
        const utc = (m: number) => `UTC${m >= 0 ? '+' : '-'}${Math.floor(Math.abs(m) / 60)}${m % 60 ? ':' + String(Math.abs(m) % 60).padStart(2, '0') : ''}`;
        const issues = [...(info.issues ?? []), ...waiting()];
        if (info.clockOffsetMinutes !== undefined && info.clockOffsetMinutes !== expected) issues.unshift(`Its clock is on ${utc(info.clockOffsetMinutes)}, expected ${utc(expected)}. Use Edit, then Set terminal clock.`);
        return { ...base, online: true, firmware: info.firmware, serial: info.serial, notes: info.notes, userCount: info.userCount, userCapacity: info.userCapacity, canSetClock: !!drv.setClock, ...clock, issues };
      } catch (e: any) {
        const error = String(e?.message ?? e).replace(/^uFace [^:]+: /, '');
        return { ...base, online: false, error, issues: [error.charAt(0).toUpperCase() + error.slice(1), ...waiting()] };
      }
    }));
    if (!all.length) throw new HttpError(404, 'device not found');
    return all[0] as DeviceStatus;
  }

  async openDoor(tenantId: string, deviceId: string, actor: string) {
    const dev = this.store.listDevices(tenantId).find(d => d.id === deviceId);
    if (!dev) throw new HttpError(404, 'device not found');
    const drv = await this.host.driverFor(dev);
    if (!drv.capabilities().remoteDoorOpen || !drv.openDoor) throw new HttpError(409, 'device cannot open remotely');
    await drv.openDoor(1);
    this.store.audit(tenantId, actor, 'door.open', { deviceId });
  }

  // ---- people
  /**
   * Create or update a person. For a new person the customer's settings fill in defaults, the user number, an automatic
   * employee number and an end date. `enforceRequired` is set by the screens and the import, so that compulsory fields
   * are insisted on there but internal callers (visitor check-in, expiry sweeps) are never blocked.
   */
  /** Set when licensing is on: called before one more active person or one more terminal is taken on, and throws if the licence is full. */
  limits?: { person(tenantId: string): void; device(tenantId: string): void };

  savePerson(tenantId: string, input: Partial<Person> & Pick<Person, 'firstName' | 'lastName'>, actor = 'system', opts: { enforceRequired?: boolean } = {}): Person {
    const existing = input.id ? this.store.getPerson(tenantId, input.id) : undefined;
    const p: Person = {
      kind: 'employee', status: 'active', accessGroupIds: [], ...existing, ...input,
      id: input.id ?? randomUUID(), tenantId,
    };
    p.photoAt = existing?.photoAt; p.cardPhoto = existing?.cardPhoto;       // set only by setPhoto and removePhoto, and by the ID card service
    // someone who starts to count towards the licence: new and active, re-activated, or a visitor turned into staff
    const counts = (x?: Person) => !!x && x.status === 'active' && x.kind !== 'visitor';
    if (counts(p) && !counts(existing)) this.limits?.person(tenantId);
    if (existing?.status === 'deleted') throw new HttpError(409, 'this person is deleted: restore them before changing anything');
    if (!Array.isArray(p.accessGroupIds)) throw new HttpError(400, 'accessGroupIds must be a list');
    // Access groups: those given by hand, plus those of the access profile. A caller may hand in either list; work out which one changed.
    if (p.profileId && !this.listProfiles(tenantId).some(x => x.id === p.profileId)) throw new HttpError(400, 'unknown access profile');
    if (p.profileId || existing?.ownGroupIds || input.ownGroupIds) {
      const same = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));
      const exOwn = existing ? existing.ownGroupIds ?? existing.accessGroupIds : [];
      let own: string[];
      if (!existing) own = input.ownGroupIds ?? input.accessGroupIds ?? [];
      else if (input.ownGroupIds && !same(input.ownGroupIds, exOwn)) own = input.ownGroupIds;
      else if (input.accessGroupIds && !same(input.accessGroupIds, existing.accessGroupIds)) { const fromProfile = this.profileGroupIds(tenantId, existing.profileId).filter(g => !exOwn.includes(g)); own = input.accessGroupIds.filter(g => !fromProfile.includes(g)); }
      else own = exOwn;
      if (!Array.isArray(own)) throw new HttpError(400, 'ownGroupIds must be a list');
      p.ownGroupIds = [...new Set(own)]; p.accessGroupIds = [...new Set([...own, ...this.profileGroupIds(tenantId, p.profileId)])];
    }
    if (p.shiftId && !this.store.listShifts(tenantId).some(s => s.id === p.shiftId)) throw new HttpError(400, 'unknown shift');
    const known = new Set(this.store.listGroups(tenantId).map(g => g.id));
    const bad = p.accessGroupIds.find(g => !known.has(g));
    if (bad) throw new HttpError(400, `unknown access group ${bad}`);
    // hosting visitors: staff only, reachable by email, and each host has an ID of their own
    if (p.canHost) {
      if (p.kind === 'visitor') throw new HttpError(400, 'a visitor cannot host visitors: only employees and contractors can');
      if (!p.email) throw new HttpError(400, 'A host needs an email address: notices about their visitors are sent there.');
      if (p.hostGroupId && !known.has(p.hostGroupId)) throw new HttpError(400, 'unknown access group for this host\'s visitors');
    }
    if (p.canHost || p.hostPin) {
      const taken = new Map(this.store.listPeople(tenantId).filter(o => o.id !== p.id && o.hostPin).map(o => [o.hostPin!, o]));
      if (p.hostPin && taken.has(p.hostPin)) { const o = taken.get(p.hostPin)!; throw new HttpError(409, `host ID ${p.hostPin} already belongs to ${o.firstName} ${o.lastName}`.trim()); }
      if (p.canHost && !p.hostPin) {
        if (taken.size >= 9000) throw new HttpError(409, 'no host IDs are left: type one in, or remove the host right from people who no longer host');
        do p.hostPin = String(randomInt(0, 10_000)).padStart(4, '0'); while (taken.has(p.hostPin));
      }
    }
    // numbers identify one person each
    if (p.employeeNo || p.userNo) for (const o of this.store.listPeople(tenantId)) {
      if (o.id === p.id) continue;
      if (p.employeeNo && o.employeeNo && o.employeeNo.toLowerCase() === p.employeeNo.toLowerCase()) throw new HttpError(409, `employee number ${p.employeeNo} already belongs to ${o.firstName} ${o.lastName}`.trim());
      if (p.userNo && o.userNo === p.userNo) throw new HttpError(409, `user number ${p.userNo} already belongs to ${o.firstName} ${o.lastName}`.trim());
    }
    if (opts.enforceRequired) {
      const preview: Person = { ...p }; if (!existing) { const s = getPeopleSettings(this.store, tenantId); if (s.employeeNo.auto && !preview.employeeNo) preview.employeeNo = 'auto'; for (const [k, v] of Object.entries(s.defaults)) if (!(preview as any)[k]) (preview as any)[k] = v; }
      const missing = missingRequired(this.store, tenantId, preview);
      if (missing.length) throw new HttpError(400, `These are required and still empty: ${missing.join(', ')}`);
    }
    if (!existing) applyNewPersonSettings(this.store, tenantId, p);
    if (!existing || existing.expiresAt !== p.expiresAt) delete p.expiryHandled; // a new expiry date needs a new sweep
    this.store.savePerson(p);
    this.store.audit(tenantId, actor, existing ? 'person.update' : 'person.create', { id: p.id, status: p.status });
    this.engine.personChanged(tenantId, p.id);
    return p;
  }

  /**
   * Terminals that cannot enforce an expiry date themselves only learn about it when we push again.
   * Run periodically: once a person's expiry has passed, queue one re-push so they are blocked on every device.
   */
  sweepExpiries(tenantId: string, now = Date.now()): number {
    let n = 0;
    for (const p of this.store.listPeople(tenantId)) {
      if (!p.expiresAt || p.expiryHandled || Date.parse(p.expiresAt) > now) continue;
      this.store.savePerson({ ...p, expiryHandled: true });
      this.engine.personChanged(tenantId, p.id); n++;
    }
    return n;
  }

  // ---- deletion that keeps the record (an option, see settings 'people.deleted')
  /** What happens when a person is deleted: gone for good, or kept on record with biometric data held for some days. */
  deletedPolicy(tenantId: string): { keepRecords: boolean; bioDays: number } {
    try { const v = JSON.parse(this.store.getSetting(tenantId, 'people.deleted') ?? '{}'); return { keepRecords: v.keepRecords === true, bioDays: Number.isInteger(v.bioDays) ? v.bioDays : 30 }; } catch { return { keepRecords: false, bioDays: 30 }; }
  }
  setDeletedPolicy(tenantId: string, input: any, actor = 'system') {
    const days = input?.bioDays === '' || input?.bioDays === undefined || input?.bioDays === null ? 0 : Number(input.bioDays);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new HttpError(400, 'the number of days to keep biometric data is a whole number from 0 to 3650 (0: remove it at once)');
    const v = { keepRecords: input?.keepRecords === true, bioDays: days };
    this.store.setSetting(tenantId, 'people.deleted', JSON.stringify(v)); this.store.audit(tenantId, actor, 'people.deleted_policy', v); return v;
  }
  /** Delete a person but keep them on record: off every terminal, cards and PIN withdrawn (a card can be issued again), history and details kept. Biometric data is held for `bioDays`, then removed. */
  archivePerson(tenantId: string, id: string, bioDays: number, actor = 'system', now = Date.now()): Person {
    const p = this.store.getPerson(tenantId, id); if (!p) throw new HttpError(404, 'person not found');
    if (p.status === 'deleted') throw new HttpError(409, 'this person is already deleted');
    const at = new Date(now).toISOString();
    for (const c of this.store.credentialsOf(tenantId, id)) if (!BIOMETRIC.includes(c.type) && !c.revokedAt) this.store.saveCredential({ ...c, revokedAt: at });
    const next: Person = { ...p, status: 'deleted', deletedAt: at, deletedBy: actor, statusBeforeDelete: p.status, canHost: undefined, autoSuspended: undefined, bioUntil: bioDays > 0 ? new Date(now + bioDays * 86_400_000).toISOString() : at, bioPurgedAt: undefined };
    this.store.savePerson(next);
    this.store.audit(tenantId, actor, 'person.delete_keep', { id, name: `${p.firstName} ${p.lastName}`.trim(), biometricsKeptDays: bioDays });
    this.engine.personChanged(tenantId, id, true);
    if (bioDays <= 0) this.purgeBiometrics(tenantId, now);
    return this.store.getPerson(tenantId, id)!;
  }
  /** Bring a deleted person back. They come back Suspended, so access is a deliberate second step; cards and PIN have to be issued again. */
  restorePerson(tenantId: string, id: string, actor = 'system'): Person {
    const p = this.store.getPerson(tenantId, id); if (!p) throw new HttpError(404, 'person not found');
    if (p.status !== 'deleted') throw new HttpError(409, 'this person is not deleted');
    const next: Person = { ...p, status: p.statusBeforeDelete === 'blacklist' ? 'blacklist' : 'suspended', deletedAt: undefined, deletedBy: undefined, statusBeforeDelete: undefined, bioUntil: undefined };
    this.store.savePerson(next); this.store.audit(tenantId, actor, 'person.restore', { id, biometrics: p.bioPurgedAt ? 'removed' : 'kept' });
    this.engine.personChanged(tenantId, id);
    return next;
  }
  /** Remove the biometric data of deleted people whose retention has run out. Run periodically. */
  purgeBiometrics(tenantId: string, now = Date.now()): number {
    let n = 0;
    for (const p of this.store.listPeople(tenantId)) {
      if (p.status !== 'deleted' || p.bioPurgedAt || !p.bioUntil || Date.parse(p.bioUntil) > now) continue;
      const removed = this.store.dropCredentials(tenantId, p.id, BIOMETRIC);
      this.store.deleteSetting(tenantId, 'photo.' + p.id); this.dropCardPhotos(tenantId, p.id);   // the photo on file is a picture of a face: it goes with the biometrics, and so do copies made for the ID card
      this.store.savePerson({ ...p, bioPurgedAt: new Date(now).toISOString(), terminalFaces: undefined, keepTerminalPhotos: undefined, photoAt: undefined, cardPhoto: undefined });
      this.store.audit(tenantId, 'system', 'person.biometrics_removed', { id: p.id, items: removed }); n++;
    }
    return n;
  }

  // ---- the block list
  blockPerson(tenantId: string, id: string, reason: unknown, actor = 'system'): Person {
    const p = this.store.getPerson(tenantId, id); if (!p) throw new HttpError(404, 'person not found');
    if (p.status === 'deleted') throw new HttpError(409, 'this person is deleted: restore them first');
    const why = typeof reason === 'string' ? reason.trim().slice(0, 200) : ''; if (!why) throw new HttpError(400, 'give the reason for putting this person on the block list');
    const next: Person = { ...p, status: 'blacklist', blockedAt: new Date().toISOString(), blockedBy: actor, blockReason: why, autoSuspended: undefined, canHost: undefined };
    this.store.savePerson(next); this.store.audit(tenantId, actor, 'person.block', { id, name: `${p.firstName} ${p.lastName}`.trim(), reason: why });
    this.engine.personChanged(tenantId, id);
    return next;
  }
  /** Off the block list. They come off as Suspended: giving access again is a separate, deliberate step. */
  unblockPerson(tenantId: string, id: string, actor = 'system'): Person {
    const p = this.store.getPerson(tenantId, id); if (!p) throw new HttpError(404, 'person not found');
    if (p.status !== 'blacklist') throw new HttpError(409, 'this person is not on the block list');
    const next: Person = { ...p, status: 'suspended', blockedAt: undefined, blockedBy: undefined, blockReason: undefined };
    this.store.savePerson(next); this.store.audit(tenantId, actor, 'person.unblock', { id, name: `${p.firstName} ${p.lastName}`.trim() });
    this.engine.personChanged(tenantId, id);
    return next;
  }

  // ---- the photo on file: part of the person's record (for the screen, reports and badges). It is not what the terminals match against; that is a face credential.
  /** Save a person's photo: a JPEG in base64, 1 KB to 700 KB. */
  setPhoto(tenantId: string, id: string, photo: unknown, actor = 'system'): { photoAt: string } {
    const p = this.store.getPerson(tenantId, id); if (!p || p.status === 'deleted') throw new HttpError(404, 'person not found');
    const img = Buffer.from(String(photo ?? '').replace(/^data:image\/jpeg;base64,/, ''), 'base64');
    if (img.length < 1000 || img[0] !== 0xff || img[1] !== 0xd8 || img[2] !== 0xff) throw new HttpError(400, 'the photo must be a JPEG picture');
    if (img.length > 700_000) throw new HttpError(413, 'the photo is too large (700 KB at most)');
    const photoAt = new Date().toISOString();
    this.dropCardPhotos(tenantId, id);                                        // a retouched copy of the old photo is not this photo
    this.store.setSecretSetting(tenantId, 'photo.' + id, img.toString('base64')); this.store.savePerson({ ...p, photoAt, cardPhoto: p.cardPhoto?.consentAt ? { consentAt: p.cardPhoto.consentAt, consentBy: p.cardPhoto.consentBy } : undefined });
    this.store.audit(tenantId, actor, 'person.photo', { id, bytes: img.length }); return { photoAt };
  }
  /** Copies of the photo retouched for the ID card: the one in use and one waiting for approval. */
  dropCardPhotos(tenantId: string, id: string) { this.store.deleteSetting(tenantId, 'cardphoto.' + id); this.store.deleteSetting(tenantId, 'cardphoto.pending.' + id); }
  getPhoto(tenantId: string, id: string): string | undefined { return this.store.getPerson(tenantId, id)?.photoAt ? this.store.getSecretSetting(tenantId, 'photo.' + id) : undefined; }
  removePhoto(tenantId: string, id: string, actor = 'system') {
    const p = this.store.getPerson(tenantId, id); if (!p) throw new HttpError(404, 'person not found');
    this.store.deleteSetting(tenantId, 'photo.' + id); this.dropCardPhotos(tenantId, id); this.store.savePerson({ ...p, photoAt: undefined, cardPhoto: undefined }); this.store.audit(tenantId, actor, 'person.photo_removed', { id });
  }

  deletePerson(tenantId: string, id: string, actor = 'system') {
    if (!this.store.getPerson(tenantId, id)) throw new HttpError(404, 'person not found');
    this.engine.personChanged(tenantId, id, true); // queue device deletes first
    this.store.deleteSetting(tenantId, 'photo.' + id); this.dropCardPhotos(tenantId, id);
    this.store.deletePerson(tenantId, id);
    this.store.audit(tenantId, actor, 'person.delete', { id });
  }

  addCredential(tenantId: string, personId: string, c: Pick<Credential, 'type' | 'value'> & Partial<Credential>, actor = 'system'): Credential {
    if (!this.store.getPerson(tenantId, personId)) throw new HttpError(404, 'person not found');
    if (c.type === 'card') { // one card, one person: a terminal cannot hold the same card twice, and neither should we
      const value = String(c.value).trim();
      if (!value) throw new HttpError(400, 'card number required');
      const holder = this.cardHolder(tenantId, value);
      if (holder) throw new HttpError(409, holder.id === personId ? 'this person already has that card' : `card ending ${value.slice(-4)} is already assigned to ${holder.firstName} ${holder.lastName}`.trim());
      c = { ...c, value };
    }
    if (c.type === 'pin') { // a terminal finds the person by PIN alone, so two people can never share one
      const value = String(c.value);
      if (!/^\d{4,8}$/.test(value)) throw new HttpError(400, 'a PIN is 4 to 8 digits');
      if (this.pinInUse(tenantId, value, personId)) throw new HttpError(409, 'choose a different PIN');
      for (const old of this.store.credentialsOf(tenantId, personId).filter(x => x.type === 'pin' && !x.revokedAt)) this.store.saveCredential({ ...old, revokedAt: new Date().toISOString() }); // one PIN per person
    }
    if (c.type === 'face') { // a photo added here takes over from any photo enrolled at a terminal
      const p = this.store.getPerson(tenantId, personId)!;
      if (p.keepTerminalPhotos || p.terminalFaces?.length) this.store.savePerson({ ...p, keepTerminalPhotos: undefined, terminalFaces: undefined });
    }
    const cred: Credential = { ...c, id: randomUUID(), tenantId, personId };
    this.store.saveCredential(cred);
    // never write credential values into the audit trail
    this.store.audit(tenantId, actor, 'credential.add', { personId, type: cred.type, id: cred.id });
    this.engine.personChanged(tenantId, personId);
    return cred;
  }

  revokeCredential(tenantId: string, personId: string, credId: string, actor = 'system') {
    const c = this.store.credentialsOf(tenantId, personId).find(x => x.id === credId);
    if (!c) throw new HttpError(404, 'credential not found');
    this.store.saveCredential({ ...c, revokedAt: new Date().toISOString() });
    this.store.audit(tenantId, actor, 'credential.revoke', { personId, id: credId });
    this.engine.personChanged(tenantId, personId);
  }

  private pinInUse(tenantId: string, value: string, exceptPersonId?: string): boolean {
    return this.store.liveCredentials(tenantId, 'pin').some(c => c.value === value && c.personId !== exceptPersonId);
  }
  /**
   * Give a person a new random 6-digit PIN, replacing any they had. The PIN is returned once so it can be handed over;
   * after that it is never shown again. Random PINs avoid birthdays and 1234, and avoid telling an operator that a PIN they typed is someone else's.
   */
  newPin(tenantId: string, personId: string, actor = 'system'): { pin: string } {
    if (!this.store.getPerson(tenantId, personId)) throw new HttpError(404, 'person not found');
    let pin = '';
    for (let i = 0; i < 200 && !pin; i++) {
      const c = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const weak = /^(\d)\1+$/.test(c) || '0123456789012345'.includes(c) || '9876543210987654'.includes(c);
      if (!weak && !this.pinInUse(tenantId, c)) pin = c;
    }
    if (!pin) throw new HttpError(503, 'could not find a free PIN; try again');
    this.addCredential(tenantId, personId, { type: 'pin', value: pin }, actor);
    return { pin };
  }
  removePin(tenantId: string, personId: string, actor = 'system') {
    const pins = this.store.credentialsOf(tenantId, personId).filter(c => c.type === 'pin' && !c.revokedAt);
    for (const c of pins) this.revokeCredential(tenantId, personId, c.id, actor);
    return { removed: pins.length };
  }

  /** Who currently holds this card number (live credentials only). */
  cardHolder(tenantId: string, value: string): Person | undefined {
    const now = new Date().toISOString();
    const hit = this.store.liveCredentials(tenantId, 'card').find(c => c.value === value && (!c.validTo || c.validTo >= now));
    return hit ? this.store.getPerson(tenantId, hit.personId) : undefined;
  }

  // ---- terminal clocks
  /** Set a terminal's time zone and clock now, and remember the zone so the clock is kept in step from then on. */
  async setDeviceClock(tenantId: string, deviceId: string, timeZone: string, actor = 'system') {
    const d = this.device(tenantId, deviceId);
    if (typeof timeZone !== 'string' || !isTimeZone(timeZone)) throw new HttpError(400, 'time zone must be a name such as Africa/Johannesburg');
    let drv;
    try { drv = await this.host.driverFor(d); } catch (e: any) { throw new HttpError(502, `could not reach ${d.name}: ${e?.message ?? e}`); }
    if (!drv.setClock) throw new HttpError(409, `${d.name} does not let this system set its clock`);
    try { await drv.setClock(timeZone); } catch (e: any) { throw new HttpError(502, `${d.name} refused: ${String(e?.message ?? e).replace(/^uFace [^:]+: /, '')}`); }
    this.store.saveDevice({ ...d, timeZone, clockSetAt: new Date().toISOString() });
    this.statusCache.delete(`${tenantId}/${deviceId}`);
    this.store.audit(tenantId, actor, 'device.clock_set', { deviceId, timeZone });
    return { ok: true, timeZone, offsetMinutes: zoneOffsetMinutes(timeZone) };
  }
  /** Re-send the time to every terminal that has a zone set (clocks drift; attendance depends on them). Offline terminals are skipped. */
  async syncClocks(tenantId?: string): Promise<number> {
    let n = 0;
    for (const t of tenantId ? [tenantId] : this.store.tenants()) for (const d of this.store.listDevices(t)) {
      if (!d.timeZone) continue;
      try { const drv = await this.host.driverFor(d); if (drv.setClock) { await drv.setClock(d.timeZone); n++; } } catch { /* next round */ }
    }
    return n;
  }

  // ---- enrolling a face at a terminal
  private faceCaptures = new Map<string, { before: string[]; at: number }>();
  /** Put a terminal into face-enrolment mode for one person. They must already be on that terminal. */
  async startFaceCapture(tenantId: string, personId: string, deviceId: string, actor = 'system') {
    const person = this.store.getPerson(tenantId, personId);
    if (!person) throw new HttpError(404, 'person not found');
    const d = this.device(tenantId, deviceId);
    let drv;
    try { drv = await this.host.driverFor(d); } catch (e: any) { throw new HttpError(502, `could not reach ${d.name}: ${e?.message ?? e}`); }
    if (!drv.captureFace || !drv.listFaceIds) throw new HttpError(409, `${d.name} cannot enrol a face at the terminal. Add a photo with "Add photo" or "Use camera" instead`);
    if (person.status !== 'active') throw new HttpError(409, 'this person is not active, so they are not on the terminal');
    try {
      const before = await drv.listFaceIds(personId);
      await drv.captureFace(personId);
      this.faceCaptures.set(`${tenantId}/${personId}/${deviceId}`, { before, at: Date.now() });
    } catch (e: any) { throw new HttpError(502, `${d.name}: ${String(e?.message ?? e).replace(/^uFace [^:]+: /, '')}`); }
    this.store.audit(tenantId, actor, 'face.capture_started', { personId, deviceId });
    return { started: true, device: d.name };
  }
  /** Has the enrolment started above produced a new photo on the terminal yet? */
  async faceCaptureStatus(tenantId: string, personId: string, deviceId: string, actor = 'system') {
    const key = `${tenantId}/${personId}/${deviceId}`, c = this.faceCaptures.get(key);
    if (!c) throw new HttpError(404, 'no face enrolment is in progress for this person at this terminal');
    if (Date.now() - c.at > 120_000) { this.faceCaptures.delete(key); return { done: false, expired: true }; }
    const d = this.device(tenantId, deviceId);
    let now: string[];
    try { now = await (await this.host.driverFor(d)).listFaceIds!(personId); } catch (e: any) { throw new HttpError(502, `could not read ${d.name}: ${e?.message ?? e}`); }
    if (!now.some(f => !c.before.includes(f))) return { done: false };
    this.faceCaptures.delete(key);
    const p = this.store.getPerson(tenantId, personId);
    if (p) this.store.savePerson({ ...p, keepTerminalPhotos: true, terminalFaces: [...new Set([...(p.terminalFaces ?? []), deviceId])] }); // no re-sync needed: the photo is already where it belongs
    this.store.audit(tenantId, actor, 'face.captured_at_terminal', { personId, deviceId });
    return { done: true, device: d.name };
  }

  // ---- adding a card by swiping it at a terminal
  /**
   * Cards presented at one terminal since a marker (see Store.eventCursor). Fetches the terminal's log first, so a swipe shows
   * within a second or two instead of waiting for the background poll. Full card numbers never leave the server.
   */
  async cardScans(tenantId: string, deviceId: string, after: number) {
    this.device(tenantId, deviceId);
    await this.pollLogs(tenantId, Date.now(), deviceId);
    const err = this.logErrors.get(`${tenantId}/${deviceId}`);
    const name = (p?: Person) => p ? `${p.firstName} ${p.lastName}`.trim() : '';
    const scans = this.store.eventsAfter(tenantId, deviceId, after).filter(e => e.credentialType === 'card').map(e => {
      const holder = e.userId ? this.store.getPerson(tenantId, e.userId) : e.cardNumber ? this.cardHolder(tenantId, e.cardNumber) : undefined;
      return { deviceEventId: e.deviceEventId, time: e.time, cardEnding: e.cardNumber ? e.cardNumber.slice(-4) : '', holder: name(holder), holderId: holder?.id ?? '', assignable: !holder && !!e.cardNumber };
    }).filter(x => x.assignable || x.holder);
    return { cursor: this.store.eventCursor(tenantId), scans, error: err };
  }

  /** Give a person the card that was swiped in a recorded "unknown card" event. It replaces any card they had. */
  assignScannedCard(tenantId: string, personId: string, deviceId: string, deviceEventId: string, actor = 'system') {
    const person = this.store.getPerson(tenantId, personId);
    if (!person) throw new HttpError(404, 'person not found');
    const e = this.store.getEvent(tenantId, deviceId, deviceEventId);
    if (!e) throw new HttpError(404, 'that swipe was not found');
    if (!e.cardNumber) throw new HttpError(410, 'the card number from that swipe is no longer kept (it was assigned already, or the swipe is more than 7 days old). Swipe the card again.');
    const card = e.cardNumber, old = this.store.credentialsOf(tenantId, personId).filter(c => c.type === 'card' && !c.revokedAt);
    this.addCredential(tenantId, personId, { type: 'card', value: card }, actor); // refuses a card that belongs to someone else
    for (const c of old) this.revokeCredential(tenantId, personId, c.id, actor);
    this.store.scrubCardNumbers(tenantId, { card });
    this.store.audit(tenantId, actor, 'credential.assign_from_swipe', { personId, deviceId, cardEnding: card.slice(-4), replaced: old.length });
    return { cardEnding: card.slice(-4), replaced: old.length };
  }

  // ---- clean-up check: compare what a terminal holds with what we think it should hold
  private device(tenantId: string, deviceId: string): Device {
    const d = this.store.listDevices(tenantId).find(x => x.id === deviceId);
    if (!d) throw new HttpError(404, 'device not found');
    return d;
  }
  private ignored(tenantId: string, deviceId: string): string[] {
    try { return JSON.parse(this.store.getSetting(tenantId, 'reconcile-ignore:' + deviceId) ?? '[]'); } catch { return []; }
  }
  private async usersOn(d: Device): Promise<DeviceUserSummary[]> {
    let drv;
    try { drv = await this.host.driverFor(d); } catch (e: any) { throw new HttpError(502, `could not reach ${d.name}: ${e?.message ?? e}`); }
    try {
      if (d.vendor === 'virdi' && drv.listUsers) {                      // a VIRDI terminal knows people by number: a user it holds is the person with that user number, whoever enrolled them
        const byNo = new Map(this.store.listPeople(d.tenantId).filter(p => p.userNo && p.status !== 'deleted').map(p => [Number(p.userNo), p.id]));
        return (await drv.listUsers()).map(u => ({ ...u, userId: /^\d+$/.test(u.userId) ? byNo.get(Number(u.userId)) ?? u.userId : u.userId }));
      }
      if (drv.listUsers) { try { return await drv.listUsers(); } catch (e: any) { if (!/not allowed|does not implement/.test(String(e?.message))) throw e; } }
      return (await drv.listUserIds()).map(userId => ({ userId, cards: [] }));
    } catch (e: any) { throw new HttpError(502, `could not read the user list of ${d.name}: ${e?.message ?? e}`); }
  }

  /**
   * Nothing is changed here. Returns:
   *  - unknown: users on the terminal that this system has no record of (left over from another system, an earlier install, or added at the terminal);
   *  - missing: people who should be on the terminal but are not (for example after a factory reset).
   */
  async checkDevice(tenantId: string, deviceId: string) {
    const d = this.device(tenantId, deviceId);
    const onDevice = await this.usersOn(d);
    const people = new Map(this.store.listPeople(tenantId).map(p => [p.id, p]));
    const ignored = new Set(this.ignored(tenantId, deviceId));
    const unknown = onDevice.filter(u => !people.has(u.userId)).map(u => ({
      userId: u.userId, name: u.name ?? '', cardEnding: u.cards[0] ? u.cards[0].slice(-4) : '', // full card numbers are never sent to the screen
      cardHolder: u.cards[0] ? (h => h ? `${h.firstName} ${h.lastName}`.trim() : '')(this.cardHolder(tenantId, u.cards[0])) : '',
      ignored: ignored.has(u.userId),
    }));
    const present = new Set(onDevice.map(u => u.userId)), groups = this.store.listGroups(tenantId);
    const drv = await this.host.driverFor(d), caps = drv.capabilities(), now = new Date().toISOString();
    const missing = [...people.values()].filter(p => !present.has(p.id) && eligible(p, d, groups, this.engine.everyone?.(tenantId) === true)
      && !buildDeviceUser(p, this.store.credentialsOf(tenantId, p.id), caps, now).user.blocked)
      .map(p => ({ personId: p.id, name: `${p.firstName} ${p.lastName}`.trim() }));
    return { device: d.name, onDevice: onDevice.length, unknown, missing };
  }

  /**
   * The operator's decision for unknown users on one terminal:
   *  - remove:   delete them from the terminal;
   *  - import:   create them here with the terminal's id, name and card, keeping their photos on the terminal;
   *  - ignore:   leave them on the terminal and stop listing them (unignore reverses this).
   * Only users that really are unknown, and really are on the terminal right now, are touched.
   */
  async resolveUnknown(tenantId: string, deviceId: string, action: string, userIds: unknown, actor = 'system') {
    if (!['remove', 'import', 'ignore', 'unignore'].includes(action)) throw new HttpError(400, 'action must be remove, import, ignore or unignore');
    if (!Array.isArray(userIds) || !userIds.length || userIds.length > 500 || !userIds.every(x => typeof x === 'string' && x)) throw new HttpError(400, 'userIds must be a list of 1 to 500 ids');
    const d = this.device(tenantId, deviceId);
    const onDevice = new Map((await this.usersOn(d)).map(u => [u.userId, u]));
    const results: { userId: string; ok: boolean; message?: string }[] = [];
    const ignore = new Set(this.ignored(tenantId, deviceId));
    const drv = await this.host.driverFor(d);
    for (const userId of new Set(userIds as string[])) {
      try {
        const u = onDevice.get(userId);
        if (!u) throw new Error('no longer on the terminal');
        if (this.store.getPerson(tenantId, userId)) throw new Error('this user is known to the system; manage them on the People screen');
        if (action === 'remove') { await drv.deleteUser(userId); ignore.delete(userId); }
        else if (action === 'ignore') ignore.add(userId);
        else if (action === 'unignore') ignore.delete(userId);
        else {
          if (!/^[A-Za-z0-9-]{1,64}$/.test(userId)) throw new Error('the terminal id of this user cannot be used here; remove them and add them again on the People screen');
          const card = u.cards[0], holder = card ? this.cardHolder(tenantId, card) : undefined;
          if (holder) throw new Error(`their card (ending ${card!.slice(-4)}) is already assigned to ${holder.firstName} ${holder.lastName} here; remove the terminal entry instead`);
          const words = (u.name ?? '').trim().split(/\s+/).filter(Boolean);
          this.savePerson(tenantId, { id: userId, firstName: words.length > 1 ? words.slice(0, -1).join(' ') : words[0] ?? userId, lastName: words.length > 1 ? words[words.length - 1] : '', keepTerminalPhotos: true }, actor);
          if (card) this.addCredential(tenantId, userId, { type: 'card', value: card }, actor);
          ignore.delete(userId);
        }
        results.push({ userId, ok: true });
      } catch (e: any) { results.push({ userId, ok: false, message: String(e?.message ?? e) }); }
    }
    this.store.setSetting(tenantId, 'reconcile-ignore:' + deviceId, JSON.stringify([...ignore]));
    this.store.audit(tenantId, actor, 'device.users.' + action, { deviceId, done: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length });
    return { results };
  }

  /** Queue everyone who is missing from a terminal to be sent again. */
  async resendMissing(tenantId: string, deviceId: string, actor = 'system') {
    const { missing } = await this.checkDevice(tenantId, deviceId);
    for (const m of missing) this.store.enqueue(tenantId, deviceId, 'upsertUser', m.personId);
    this.store.audit(tenantId, actor, 'device.users.resend', { deviceId, count: missing.length });
    return { queued: missing.length };
  }

  /** Credential values (card numbers, templates) are never returned by the API. */
  /** Send a person to the terminals again after something outside this class changed them. */
  pushPerson(tenantId: string, personId: string) { this.engine.personChanged(tenantId, personId); }

  listPeople(tenantId: string, opts: { maskSensitive?: boolean } = {}) {
    const tail = (v?: string) => v ? '•••• ' + v.slice(-4) : undefined;
    return this.store.listPeople(tenantId).map(({ idHash: _h, ...p }) => ({
      ...p,
      // viewers see that these exist, not what they are
      ...(opts.maskSensitive ? { idNumber: tail(p.idNumber), passportNumber: tail(p.passportNumber), dateOfBirth: p.dateOfBirth ? '••••' : undefined, address: p.address ? '••••' : undefined, payRate: undefined } : {}),
      credentials: this.store.credentialsOf(tenantId, p.id).map(c => ({ id: c.id, type: c.type, revokedAt: c.revokedAt, suspendedAt: c.suspendedAt, tail: c.type === 'card' ? c.value.slice(-4) : undefined })),
    }));
  }
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
