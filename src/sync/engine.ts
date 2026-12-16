import type { AccessGroup, Credential, Device, DeviceUser, Person } from '../types.ts';
import { todaysBands, fitBands } from '../schedule.ts';
import type { DriverHost } from '../drivers/host.ts';
import type { OutboxRow, Store } from '../store.ts';

export interface SyncWarning { deviceId: string; personId: string; message: string; fromDevice?: boolean }

/** Resolve person + credentials into what one specific device can hold (capability-aware). */
export function buildDeviceUser(
  person: Person, creds: Credential[], caps: ReturnType<import('../drivers/driver.ts').DeviceDriver['capabilities']>,
  now = new Date().toISOString(),
): { user: DeviceUser; warnings: string[] } {
  const warnings: string[] = [];
  const live = creds.filter(c => !c.revokedAt && !c.suspendedAt && (!c.validTo || c.validTo >= now));
  const cards = live.filter(c => c.type === 'card').map(c => c.value);
  if (cards.length > caps.maxCardsPerUser) {
    warnings.push(`${cards.length} cards, device holds ${caps.maxCardsPerUser}; extra cards not sent`);
    cards.length = caps.maxCardsPerUser;
  }
  const qr = live.filter(c => c.type === 'qr').map(c => c.value);
  if (qr.length && !caps.credentials.includes('qr')) warnings.push('device does not support qr; skipped');
  const templates: DeviceUser['templates'] = [];
  for (const c of live) {
    if (c.type === 'fingerprint' || c.type === 'face' || c.type === 'iris') {
      if (caps.credentials.includes(c.type)) templates.push({ type: c.type, format: c.format, data: c.value });
      else warnings.push(`device does not support ${c.type}; skipped`);
    }
  }
  const pin = live.find(c => c.type === 'pin' && caps.credentials.includes('pin'))?.value;
  const blocked = person.status !== 'active' || (!!person.expiresAt && person.expiresAt < now);
  return {
    warnings,
    user: {
      userId: person.id, userNo: person.userNo, name: `${person.firstName} ${person.lastName}`.trim(), cards, pin, templates,
      qr: caps.credentials.includes('qr') ? qr : [],
      validFrom: caps.userValidity ? person.activeFrom : undefined,
      validTo: caps.userValidity ? person.expiresAt : undefined,
      accessGroupIds: person.accessGroupIds, blocked,
      keepUnknownTemplates: person.keepTerminalPhotos || undefined,
    },
  };
}

/**
 * May this person be on this device? A device with no area accepts everyone (documented default).
 * A device in an area only holds people who belong to at least one group covering that area.
 */
export function eligible(person: Person, device: Device, groups: AccessGroup[], everyone = false): boolean {
  if (person.status === 'deleted') return false;                     // kept on record, but on no terminal
  if (everyone || !device.areaId || person.meetingDevices?.includes(device.id)) return true;   // a meeting room booking puts a delegate on that room's terminals for its time                       // `everyone`: a client with no access control (a Time Register level), where terminals are clocking points
  return groups.some(g => person.accessGroupIds.includes(g.id) && g.areaIds.includes(device.areaId!));
}

/** Groups a device needs to know about: those covering its area (all groups if it has no area). */
export function groupsFor(device: Device, groups: AccessGroup[]): AccessGroup[] {
  return device.areaId ? groups.filter(g => g.areaIds.includes(device.areaId!)) : groups;
}

const CONFIG_KEY = '*config';
/** How many terminals are pushed to at the same time. */
const MAX_PARALLEL_TERMINALS = 8;

export class SyncEngine {
  warnings: SyncWarning[] = [];
  private store: Store;
  private host: DriverHost;
  private backoffMs: number[];
  /** True for a client with no access control: every active person belongs on every terminal, at all hours. Set at start-up from the licence. */
  everyone?: (tenantId: string) => boolean;
  constructor(store: Store, host: DriverHost, backoffMs = [5_000, 30_000, 120_000, 600_000]) {
    this.store = store; this.host = host; this.backoffMs = backoffMs;
  }

  /** Call whenever a person/credential changes: queue the change for every device in the tenant. */
  private offset(tenantId: string): number { try { const r = this.store.getSetting(tenantId, 'tna.rules'); if (r) { const o = Number(JSON.parse(r).tzOffsetMinutes); if (Number.isFinite(o)) return o; } } catch { /* default */ } return 120; }
  /** Terminals that are sent each person's times for the day need them again when the day changes. Call often; it acts once per site day. */
  newDay(now = Date.now()): number {
    let n = 0;
    for (const tenantId of this.store.tenants()) {
      const devices = this.store.listDevices(tenantId).filter(d => d.enforceSchedules); if (!devices.length) continue;
      const today = new Date(now + this.offset(tenantId) * 60_000).toISOString().slice(0, 10); if (this.store.getSetting(tenantId, 'sync.day') === today) continue;
      this.store.setSetting(tenantId, 'sync.day', today);
      const people = this.store.listPeople(tenantId);
      this.store.tx(() => { for (const d of devices) for (const p of people) { this.store.enqueue(tenantId, d.id, 'upsertUser', p.id); n++; } });
    }
    return n;
  }
  /** Why a person must be refused although active (a certificate that must be valid has run out), and a line to show them at the terminal. Set by the service. */
  blockedBy?: (tenantId: string, p: Person) => string | undefined; messageFor?: (tenantId: string, p: Person) => string | undefined;
  /** The account's public holiday dates, for schedules. Set by the service. */ calendar?: (tenantId: string) => string[];
  /** Today's times changed (a holiday was added, a schedule edited): terminals that hold each person's times for the day get them again. */
  refreshDay(tenantId: string) { const devices = this.store.listDevices(tenantId).filter(d => d.enforceSchedules); if (!devices.length) return; const people = this.store.listPeople(tenantId); this.store.tx(() => { for (const d of devices) for (const p of people) this.store.enqueue(tenantId, d.id, 'upsertUser', p.id); }); }
  /** Send everyone to one terminal again (its settings changed). */
  resend(tenantId: string, deviceId: string) { this.store.tx(() => { for (const p of this.store.listPeople(tenantId)) this.store.enqueue(tenantId, deviceId, 'upsertUser', p.id); }); }
  personChanged(tenantId: string, personId: string, removed = false) {
    for (const d of this.store.listDevices(tenantId))
      this.store.enqueue(tenantId, d.id, removed ? 'deleteUser' : 'upsertUser', personId);
  }

  /** Schedules, groups or areas changed: re-push config and re-evaluate every person on every device. */
  configChanged(tenantId: string) {
    const people = this.store.listPeople(tenantId);
    this.store.tx(() => {
      for (const d of this.store.listDevices(tenantId)) {
        this.store.enqueue(tenantId, d.id, 'pushConfig', CONFIG_KEY);
        for (const p of people) this.store.enqueue(tenantId, d.id, 'upsertUser', p.id);
      }
    });
  }

  private warn(w: SyncWarning) {
    if (this.warnings.some(x => x.deviceId === w.deviceId && x.personId === w.personId && x.message === w.message)) return;
    this.warnings.push(w);
    if (this.warnings.length > 500) this.warnings.shift();
  }

  /** Process everything due. Offline devices are retried with backoff; they never block other devices. */
  runOnce(now = Date.now(), tenantId?: string): Promise<{ ok: number; failed: number }> {
    // Runs are strictly one after another: an overlapping run would push the same rows twice.
    const next = this.chain.then(() => this.run(now, tenantId));
    this.chain = next.then(() => {}, () => {});
    this.queued++; next.then(() => { this.queued--; }, () => { this.queued--; });
    return next;
  }
  /** True while a run is in progress or waiting. The background timer skips its tick instead of piling up. */
  get busy() { return this.queued > 0; }
  private chain: Promise<void> = Promise.resolve();
  private queued = 0;

  private async run(now: number, tenantId?: string): Promise<{ ok: number; failed: number }> {
    // One queue per terminal: rows for a terminal go in order, but terminals are worked in parallel,
    // so a slow or unreachable terminal no longer holds up the others.
    const queues = new Map<string, OutboxRow[]>();
    for (const row of this.store.due(now)) {
      if (tenantId && row.tenantId !== tenantId) continue;
      const key = `${row.tenantId}/${row.deviceId}`;
      (queues.get(key) ?? queues.set(key, []).get(key)!).push(row);
    }
    let ok = 0, failed = 0, breath = Date.now();
    const work = [...queues.values()];
    const worker = async () => {
      for (let rows = work.shift(); rows; rows = work.shift()) {
        const device = this.store.listDevices(rows[0].tenantId).find(x => x.id === rows[0].deviceId);
        for (const row of rows) {
          // a long queue (a new terminal, or everyone sent again) must not hold up the screens: let other work through every few milliseconds
          if (Date.now() - breath > 20) { await new Promise<void>(r => setImmediate(r)); breath = Date.now(); }
          try {
            if (!device) { this.store.done(row.id, row.seq); continue; } // device removed
            const driver = await this.host.driverFor(device);
            const groups = this.store.listGroups(row.tenantId);
            if (row.op === 'pushConfig') {
              const caps = driver.capabilities();
              const relevant = groupsFor(device, groups);
              if (relevant.some(g => g.scheduleId) && !caps.schedules && !(caps.dailyWindows && device.enforceSchedules))
                this.warn({ deviceId: device.id, personId: CONFIG_KEY, message: 'device cannot enforce schedules; time restrictions are NOT applied on this device' });
              if (caps.schedules && driver.pushSchedules) {
                const used = new Set(relevant.map(g => g.scheduleId).filter(Boolean));
                const calendar = this.calendar?.(row.tenantId) ?? [];
                await driver.pushSchedules(this.store.listSchedules(row.tenantId).filter(x => used.has(x.id)).map(x => ({ ...x, calendar })));
              }
              if (caps.accessGroups && driver.pushAccessGroups) await driver.pushAccessGroups(relevant);
            } else if (row.op === 'deleteUser') await driver.deleteUser(row.personId);
            else {
              const person = this.store.getPerson(row.tenantId, row.personId);
              const everyone = this.everyone?.(row.tenantId) === true;
              if (!person || !eligible(person, device, groups, everyone)) await driver.deleteUser(row.personId);
              else {
                const { user, warnings } = buildDeviceUser(person, this.store.credentialsOf(row.tenantId, person.id), driver.capabilities(), new Date(now).toISOString());
                const caps = driver.capabilities();
                if (this.blockedBy?.(row.tenantId, person)) user.blocked = true;
                if (caps.userMessage) user.message = this.messageFor?.(row.tenantId, person);
                if (device.enforceSchedules && caps.dailyWindows && !everyone) {          // a terminal that knows only "these times, every day" is told today's times
                  const all = this.store.listSchedules(row.tenantId), mine = groupsFor(device, groups).filter(g => person.accessGroupIds.includes(g.id));
                  const today = todaysBands(mine.map(g => g.scheduleId ? all.find(s => s.id === g.scheduleId) : undefined), new Date(now), this.offset(row.tenantId), (set => (d: string) => set.has(d))(new Set(this.calendar?.(row.tenantId) ?? [])));
                  if (today === null || !mine.length || person.meetingDevices?.includes(device.id)) user.dayBands = null;   // a meeting is its own time: no schedule narrows it
                  else { const fit = fitBands(today, caps.dailyWindows); user.dayBands = fit.bands; if (fit.widened) warnings.push(`today's schedule has more time bands than this terminal holds (${caps.dailyWindows}); the closest ones were joined, so access is slightly wider than the schedule`); }
                }
                warnings.forEach(message => this.warn({ deviceId: device.id, personId: person.id, message }));
                const res = await driver.upsertUser(user);
            const said = res && Array.isArray(res.warnings) ? res.warnings.filter(w => typeof w === 'string').slice(0, 5) : [];
            // warnings from the terminal describe its current state, so they replace what it said about this person before
            this.warnings = this.warnings.filter(w => !(w.deviceId === device.id && w.personId === person.id && w.fromDevice));
            said.forEach(message => this.warn({ deviceId: device.id, personId: person.id, message, fromDevice: true }));
              }
            }
            this.store.done(row.id, row.seq); ok++;
          } catch (e: any) {
            const wait = this.backoffMs[Math.min(row.attempts, this.backoffMs.length - 1)];
            this.store.fail(row.id, String(e?.message ?? e), now + wait, row.seq); failed++;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_TERMINALS, work.length) }, worker));
    return { ok, failed };
  }
}
