import { randomUUID } from 'node:crypto';
import type { AccessEvent, AccessGroup, Credential, Device, Person, Schedule } from './types.ts';
import { validateSchedule } from './schedule.ts';
import type { DriverHost } from './drivers/host.ts';
import type { DeviceDriver } from './drivers/driver.ts';
import { Store } from './store.ts';
import { SyncEngine } from './sync/engine.ts';

export interface DeviceStatus {
  id: string; name: string; vendor: string; online: boolean;
  firmware?: string; userCount?: number; userCapacity?: number; error?: string;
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
}

/** Application service: the only thing the API (or a future UI/CLI) talks to. */
export class AccessService {
  store: Store;
  engine: SyncEngine;
  host: DriverHost;
  private listeners = new Set<(tenantId: string, e: AccessEvent) => void>();

  constructor(store: Store, host: DriverHost, backoffMs?: number[]) {
    this.store = store;
    this.host = new EventingHost(host, (t, e) => this.ingestEvent(t, e));
    this.engine = new SyncEngine(store, this.host, backoffMs);
  }

  /** Single entry point for device events, whether they come from an in-process driver or a site agent. */
  ingestEvent(tenantId: string, e: AccessEvent): boolean {
    const dev = this.store.listDevices(tenantId).find(d => d.id === e.deviceId);
    e = { ...e, areaId: e.areaId ?? dev?.areaId, direction: e.direction ?? dev?.direction };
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
  async pollLogs(tenantId?: string, now = Date.now()): Promise<number> {
    if (this.pollingLogs) return 0;
    this.pollingLogs = true; let added = 0;
    try {
      for (const t of tenantId ? [tenantId] : this.store.tenants()) for (const d of this.store.listDevices(t)) {
        try {
          const drv = await this.host.driverFor(d);
          if (!drv.capabilities().logPull || !drv.pullLogs) continue;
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
    this.store.saveDevice(dev);
    this.store.audit(tenantId, actor, 'device.add', { id: dev.id, vendor: dev.vendor });
    // bring the new device up to date with everyone already in the tenant
    this.store.enqueue(tenantId, dev.id, 'pushConfig', '*config');
    for (const p of this.store.listPeople(tenantId)) this.store.enqueue(tenantId, dev.id, 'upsertUser', p.id);
    return dev;
  }

  /** Change a device's name or area. An area change re-evaluates who may be on every device. */
  updateDevice(tenantId: string, id: string, patch: { name?: string; areaId?: string | null; direction?: string | null }, actor = 'system'): Device {
    const d = this.store.listDevices(tenantId).find(x => x.id === id);
    if (!d) throw new HttpError(404, 'device not found');
    const next: Device = { ...d };
    if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim();
    if (patch.areaId !== undefined) next.areaId = patch.areaId || undefined;
    if (patch.direction !== undefined) {
      if (patch.direction && !['in', 'out', 'both'].includes(patch.direction)) throw new HttpError(400, 'direction must be in, out or both');
      next.direction = (patch.direction || undefined) as Device['direction'];
    }
    this.store.saveDevice(next);
    this.store.audit(tenantId, actor, 'device.update', { id, areaId: next.areaId });
    this.engine.configChanged(tenantId);
    return next;
  }

  // ---- schedules and access groups
  saveSchedule(tenantId: string, input: Partial<Schedule> & { name: string }, actor = 'system'): Schedule {
    const err = validateSchedule(input); if (err) throw new HttpError(400, err);
    const sc: Schedule = { windows: [], holidays: [], ...input, id: input.id ?? randomUUID(), tenantId } as Schedule;
    this.store.saveSchedule(sc);
    this.store.audit(tenantId, actor, 'schedule.save', { id: sc.id, name: sc.name });
    this.engine.configChanged(tenantId);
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
    this.store.saveGroup(g);
    this.store.audit(tenantId, actor, 'group.save', { id: g.id, name: g.name, areaIds: g.areaIds, scheduleId: g.scheduleId });
    this.engine.configChanged(tenantId);
    return g;
  }
  deleteGroup(tenantId: string, id: string, actor = 'system') {
    this.store.deleteGroup(tenantId, id);
    for (const p of this.store.listPeople(tenantId)) // nobody keeps a dangling group
      if (p.accessGroupIds.includes(id)) this.store.savePerson({ ...p, accessGroupIds: p.accessGroupIds.filter(x => x !== id) });
    this.store.audit(tenantId, actor, 'group.delete', { id });
    this.engine.configChanged(tenantId);
  }

  async deviceStatuses(tenantId: string): Promise<DeviceStatus[]> {
    return Promise.all(this.store.listDevices(tenantId).map(async d => {
      const base = { id: d.id, name: d.name, vendor: d.vendor };
      try {
        const drv = await this.host.driverFor(d);
        const info = await drv.info();
        return { ...base, online: true, firmware: info.firmware, userCount: info.userCount, userCapacity: info.userCapacity };
      } catch (e: any) { return { ...base, online: false, error: String(e?.message ?? e) }; }
    }));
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
  savePerson(tenantId: string, input: Partial<Person> & Pick<Person, 'firstName' | 'lastName'>, actor = 'system'): Person {
    const existing = input.id ? this.store.getPerson(tenantId, input.id) : undefined;
    const p: Person = {
      kind: 'employee', status: 'active', accessGroupIds: [], ...existing, ...input,
      id: input.id ?? randomUUID(), tenantId,
    };
    if (!Array.isArray(p.accessGroupIds)) throw new HttpError(400, 'accessGroupIds must be a list');
    if (p.shiftId && !this.store.listShifts(tenantId).some(s => s.id === p.shiftId)) throw new HttpError(400, 'unknown shift');
    const known = new Set(this.store.listGroups(tenantId).map(g => g.id));
    const bad = p.accessGroupIds.find(g => !known.has(g));
    if (bad) throw new HttpError(400, `unknown access group ${bad}`);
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

  deletePerson(tenantId: string, id: string, actor = 'system') {
    if (!this.store.getPerson(tenantId, id)) throw new HttpError(404, 'person not found');
    this.engine.personChanged(tenantId, id, true); // queue device deletes first
    this.store.deletePerson(tenantId, id);
    this.store.audit(tenantId, actor, 'person.delete', { id });
  }

  addCredential(tenantId: string, personId: string, c: Pick<Credential, 'type' | 'value'> & Partial<Credential>, actor = 'system'): Credential {
    if (!this.store.getPerson(tenantId, personId)) throw new HttpError(404, 'person not found');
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

  /** Credential values (card numbers, templates) are never returned by the API. */
  listPeople(tenantId: string) {
    return this.store.listPeople(tenantId).map(({ idHash: _h, ...p }) => ({
      ...p,
      credentials: this.store.credentialsOf(tenantId, p.id).map(c => ({ id: c.id, type: c.type, revokedAt: c.revokedAt })),
    }));
  }
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
