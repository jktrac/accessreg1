import type { AccessEvent, AccessGroup, Capabilities, Device, DeviceInfo, DeviceUser, Schedule } from '../types.ts';
import type { DeviceDriver } from './driver.ts';
import { isOpen } from '../schedule.ts';

export interface SimOptions {
  tzOffsetMinutes?: number;
  noSchedules?: boolean;
  credentials?: Capabilities['credentials'];
  maxUsers?: number;
  maxCardsPerUser?: number;
  startOffline?: boolean;
}

/** In-memory fake terminal. Lets the core, sync engine and UI be tested without hardware. */
export class SimulatorDriver implements DeviceDriver {
  readonly vendor = 'simulator';
  users = new Map<string, DeviceUser>();
  schedules: Schedule[] = [];
  groups: AccessGroup[] = [];
  log: AccessEvent[] = [];
  online = true;
  private connected = false;
  private device?: Device;
  private listeners = new Set<(e: AccessEvent) => void>();
  private seq = 0;

  private opts: SimOptions;
  constructor(opts: SimOptions = {}) {
    this.opts = opts;
    if (opts.startOffline) this.online = false;
  }

  capabilities(): Capabilities {
    return {
      credentials: this.opts.credentials ?? ['card', 'pin', 'fingerprint', 'qr'],
      maxUsers: this.opts.maxUsers ?? 1000,
      maxCardsPerUser: this.opts.maxCardsPerUser ?? 2,
      accessGroups: true, schedules: !this.opts.noSchedules, antiPassback: false, userMessage: true,
      remoteDoorOpen: true, realtimeEvents: true, logPull: true, userValidity: true,
    };
  }

  private need() { if (!this.online) throw new Error('device unreachable'); }

  async connect(d: Device) { this.device = d; this.need(); this.connected = true; }
  async disconnect() { this.connected = false; }
  isConnected() { return this.connected && this.online; }
  async info(): Promise<DeviceInfo> {
    this.need();
    return { firmware: 'sim-1.0', userCount: this.users.size, userCapacity: this.capabilities().maxUsers, logCount: this.log.length };
  }

  async upsertUser(u: DeviceUser) {
    this.need();
    const max = this.capabilities().maxUsers!;
    if (!this.users.has(u.userId) && this.users.size >= max) throw new Error('device user capacity full');
    this.users.set(u.userId, structuredClone(u));
  }
  async deleteUser(id: string) { this.need(); this.users.delete(id); }
  async listUserIds() { this.need(); return [...this.users.keys()]; }
  async listUsers() { this.need(); return [...this.users.values()].map(u => ({ userId: u.userId, name: u.name, cards: [...u.cards] })); }
  async pushSchedules(s: Schedule[]) { this.need(); this.schedules = structuredClone(s); }
  async pushAccessGroups(g: AccessGroup[]) { this.need(); this.groups = structuredClone(g); }
  async openDoor() { this.need(); this.emit({ type: 'door_opened', reason: 'remote' }); }

  onEvent(cb: (e: AccessEvent) => void) { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  async pullLogs(since: string) { this.need(); return this.log.filter(e => e.time >= since); }

  /** Test helper: simulate someone presenting a card at the door. */
  presentQr(code: string, time = new Date().toISOString()) { this.presentCard(code, time, 'qr'); }
  presentCard(card: string, time = new Date().toISOString(), kind: 'card' | 'qr' = 'card') {
    const u = [...this.users.values()].find(x => (kind === 'qr' ? x.qr ?? [] : x.cards).includes(card));
    const when = new Date(time);
    const tz = this.opts.tzOffsetMinutes ?? 0;
    // groups the device knows about; with none pushed, fall back to "any valid user" (older behaviour)
    const mine = u ? this.groups.filter(g => u.accessGroupIds.includes(g.id)) : [];
    const groupOk = !this.groups.length || mine.some(g => isOpen(this.schedules.find(s => s.id === g.scheduleId), when, tz));
    const ok = !!u && !u.blocked && groupOk
      && (!u.validFrom || u.validFrom <= time) && (!u.validTo || u.validTo >= time);
    this.emit({
      type: ok ? 'access_granted' : 'access_denied', userId: u?.userId, credentialType: kind,
      reason: ok ? undefined : !u ? 'unknown card' : !groupOk ? 'outside schedule or group' : 'blocked or expired', time,
      cardNumber: !u && kind === 'card' ? card : undefined, message: u?.message,
    });
  }

  private emit(p: Partial<AccessEvent> & Pick<AccessEvent, 'type'>) {
    const e: AccessEvent = {
      deviceId: this.device?.id ?? 'sim', deviceEventId: String(++this.seq),
      time: p.time ?? new Date().toISOString(), ...p,
    };
    this.log.push(e);
    if (this.online) this.listeners.forEach(l => l(e));
  }
}
