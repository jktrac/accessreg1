import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AccessEvent, AccessGroup, Capabilities, Device, DeviceInfo, DeviceUser, Schedule, DeviceUserSummary } from '../types.ts';
import type { DeviceDriver } from '../drivers/driver.ts';
import type { DriverHost } from '../drivers/host.ts';
import type { Store } from '../store.ts';
import { ALLOWED_METHODS, type AgentMethod, type Command, type CommandResult, type Hello } from './protocol.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

interface AgentState {
  queue: Command[];
  waiter?: () => void;
  pending: Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  lastSeen: number;
  caps?: Record<string, Capabilities>;
}

export interface AgentIdentity { id: string; tenant: string; site: string; name: string }

/** Cloud side of the agent link. Agents connect outbound and long-poll for work, so no inbound port is needed at the customer site. */
export class AgentHub {
  private store: Store;
  private agents = new Map<string, AgentState>();
  pollWaitMs: number;
  commandTimeoutMs: number;
  onlineWindowMs: number;
  constructor(store: Store, opts: { pollWaitMs?: number; commandTimeoutMs?: number; onlineWindowMs?: number } = {}) {
    this.store = store;
    this.pollWaitMs = opts.pollWaitMs ?? 20_000;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 15_000;
    this.onlineWindowMs = opts.onlineWindowMs ?? 45_000;
  }

  private state(id: string): AgentState {
    let s = this.agents.get(id);
    if (!s) { s = { queue: [], pending: new Map(), lastSeen: 0 }; this.agents.set(id, s); }
    return s;
  }

  // ---- registration / auth
  createAgent(tenant: string, site: string, name: string): { id: string; key: string } {
    if (!site.trim()) throw new Error('site required');
    if (this.store.agentForSite(tenant, site)) throw Object.assign(new Error('this site already has an agent'), { status: 409 });
    const id = randomUUID(), key = 'agk_' + randomBytes(32).toString('base64url');
    this.store.addAgent({ id, tenant, site, name, hash: sha(key) });
    return { id, key }; // the key is shown once; only its hash is stored
  }
  authenticate(key: string): AgentIdentity | undefined {
    return key ? this.store.agentByHash(sha(key)) : undefined;
  }
  isOnline(id: string, now = Date.now()) { const s = this.agents.get(id); return !!s && now - s.lastSeen < this.onlineWindowMs; }
  removeAgent(tenant: string, id: string) {
    const ok = this.store.deleteAgent(tenant, id);
    const s = this.agents.get(id);
    if (s) { for (const p of s.pending.values()) { clearTimeout(p.timer); p.reject(new Error('agent removed')); } this.agents.delete(id); }
    return ok;
  }

  // ---- agent-facing
  hello(agent: AgentIdentity, h: Hello) {
    const s = this.state(agent.id); s.caps = h.capabilities ?? {}; s.lastSeen = Date.now();
  }
  async poll(agent: AgentIdentity): Promise<{ commands: Command[]; needHello: boolean }> {
    const s = this.state(agent.id); s.lastSeen = Date.now();
    if (!s.queue.length) await new Promise<void>(res => { const t = setTimeout(res, this.pollWaitMs); s.waiter = () => { clearTimeout(t); res(); }; });
    s.waiter = undefined; s.lastSeen = Date.now();
    return { commands: s.queue.splice(0, 20), needHello: !s.caps };
  }
  result(agent: AgentIdentity, r: CommandResult) {
    const s = this.state(agent.id); s.lastSeen = Date.now();
    const p = s.pending.get(r.id); if (!p) return; // late or unknown: ignore
    clearTimeout(p.timer); s.pending.delete(r.id);
    r.ok ? p.resolve(r.value) : p.reject(new Error(r.error || 'agent error'));
  }
  /** Keep only events for devices that really belong to this agent's tenant and site. */
  acceptEvents(agent: AgentIdentity, events: AccessEvent[]): AccessEvent[] {
    const mine = new Set(this.store.listDevices(agent.tenant).filter(d => d.siteId === agent.site).map(d => d.id));
    this.state(agent.id).lastSeen = Date.now();
    return events.filter(e => e && typeof e.deviceId === 'string' && mine.has(e.deviceId) && typeof e.deviceEventId === 'string' && typeof e.time === 'string' && typeof e.type === 'string');
  }

  // ---- core-facing
  capsFor(agentId: string, vendor: string): Capabilities {
    const c = this.agents.get(agentId)?.caps?.[vendor];
    if (!c) throw new Error(`site agent has no "${vendor}" driver (or has not reported yet)`);
    return c;
  }
  call(agent: AgentIdentity, device: Device, method: AgentMethod, args: unknown[]): Promise<any> {
    if (!this.isOnline(agent.id)) return Promise.reject(new Error('site agent offline'));
    const s = this.state(agent.id);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { s.pending.delete(id); reject(new Error('site agent timed out')); }, this.commandTimeoutMs);
      s.pending.set(id, { resolve, reject, timer });
      s.queue.push({ id, device, method, args });
      s.waiter?.();
    });
  }
}

/** A DeviceDriver whose calls are executed by a site agent. */
class RemoteDriver implements DeviceDriver {
  readonly vendor: string;
  private hub: AgentHub; private agent: AgentIdentity; private device: Device;
  constructor(hub: AgentHub, agent: AgentIdentity, device: Device) { this.hub = hub; this.agent = agent; this.device = device; this.vendor = device.vendor; }
  private run(method: AgentMethod, ...args: unknown[]) { return this.hub.call(this.agent, this.device, method, args); }
  capabilities() { return this.hub.capsFor(this.agent.id, this.device.vendor); }
  async connect() { /* the agent connects to the device on demand */ }
  async disconnect() {}
  isConnected() { return this.hub.isOnline(this.agent.id); }
  info(): Promise<DeviceInfo> { return this.run('info'); }
  upsertUser(u: DeviceUser): Promise<void | { warnings?: string[] }> { return this.run('upsertUser', u); }
  async deleteUser(id: string) { await this.run('deleteUser', id); }
  listUserIds(): Promise<string[]> { return this.run('listUserIds'); }
  // Agents built before listUsers existed refuse it; the core then falls back to listUserIds.
  listUsers(): Promise<DeviceUserSummary[]> { return this.run('listUsers'); }
  async setClock(timeZone: string) { await this.run('setClock', timeZone); }
  async captureFace(userId: string) { await this.run('captureFace', userId); }
  listFaceIds(userId: string): Promise<string[]> { return this.run('listFaceIds', userId); }
  async pushSchedules(s: Schedule[]) { await this.run('pushSchedules', s); }
  async pushAccessGroups(g: AccessGroup[]) { await this.run('pushAccessGroups', g); }
  async openDoor(n: number, secs?: number) { await this.run('openDoor', n, secs); }
  // Events from agents are delivered via AccessService.ingestEvent, not through this subscription.
  onEvent() { return () => {}; }
  pullLogs(since: string): Promise<AccessEvent[]> { return this.run('pullLogs', since); }
}

/** Devices at a site that has an agent go through the agent; everything else runs in-process. */
export class CompositeHost implements DriverHost {
  private store: Store; private hub: AgentHub; private local: DriverHost;
  constructor(store: Store, hub: AgentHub, local: DriverHost) { this.store = store; this.hub = hub; this.local = local; }
  async driverFor(device: Device): Promise<DeviceDriver> {
    const agent = device.siteId ? this.store.agentForSite(device.tenantId, device.siteId) : undefined;
    return agent ? new RemoteDriver(this.hub, agent, device) : this.local.driverFor(device);
  }
  forget(device: Device) { this.local.forget?.(device); }
}

export { ALLOWED_METHODS };
