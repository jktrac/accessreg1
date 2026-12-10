import type { AccessEvent, Capabilities } from '../types.ts';
import type { DriverRegistry } from '../drivers/driver.ts';
import { LocalDriverHost } from '../drivers/host.ts';
import { ALLOWED_METHODS, type Command, type CommandResult } from './protocol.ts';

export interface AgentOptions {
  cloudUrl: string;      // e.g. https://acs.example.com
  key: string;           // agent key issued by the cloud (shown once)
  registry: DriverRegistry;
  fetchImpl?: typeof fetch;
  maxBufferedEvents?: number;
  log?: (msg: string) => void;
}

/**
 * Runs next to the terminals. Makes only OUTBOUND HTTPS calls to the cloud:
 * long-poll for commands, post results, post events. Holds events in memory while the cloud is unreachable.
 */
export class SiteAgent {
  private o: AgentOptions;
  private host: LocalDriverHost;
  private fetch: typeof fetch;
  private wired = new Set<string>();
  private events: AccessEvent[] = [];
  private stopped = false;
  private sentHello = false;
  constructor(o: AgentOptions) {
    this.o = o; this.fetch = o.fetchImpl ?? fetch;
    this.host = new LocalDriverHost(o.registry);
  }
  get bufferedEvents() { return this.events.length; }

  private async api(method: string, path: string, body?: unknown): Promise<any> {
    const r = await this.fetch(this.o.cloudUrl.replace(/\/$/, '') + path, {
      method, headers: { authorization: 'Bearer ' + this.o.key, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.status === 401) throw new Error('agent key rejected by cloud');
    if (!r.ok) throw new Error(`cloud returned ${r.status}`);
    return r.json();
  }

  private capabilities(): Record<string, Capabilities> {
    const out: Record<string, Capabilities> = {};
    for (const v of this.o.registry.vendors()) out[v] = this.o.registry.create(v).capabilities();
    return out;
  }

  private async execute(cmd: Command): Promise<CommandResult> {
    try {
      if (!(ALLOWED_METHODS as readonly string[]).includes(cmd.method)) throw new Error(`method not allowed: ${cmd.method}`);
      const drv = await this.host.driverFor(cmd.device);
      if (!this.wired.has(cmd.device.id)) {
        this.wired.add(cmd.device.id);
        drv.onEvent(e => { this.events.push({ ...e, deviceId: cmd.device.id });
          if (this.events.length > (this.o.maxBufferedEvents ?? 10_000)) this.events.shift(); });
      }
      if (cmd.method === 'connect') return { id: cmd.id, ok: true };
      const fn = (drv as any)[cmd.method];
      if (typeof fn !== 'function') throw new Error(`driver does not implement ${cmd.method}`);
      return { id: cmd.id, ok: true, value: await fn.apply(drv, cmd.args) };
    } catch (e: any) {
      return { id: cmd.id, ok: false, error: String(e?.message ?? e) };
    }
  }

  private async flushEvents() {
    if (!this.events.length) return;
    const batch = this.events.splice(0, 200);
    try { await this.api('POST', '/agent/events', { events: batch }); }
    catch (e) { this.events.unshift(...batch); throw e; } // keep them for the next attempt
  }

  /** One poll cycle; exposed so tests can drive the agent step by step. */
  async cycle() {
    if (!this.sentHello) { await this.api('POST', '/agent/hello', { capabilities: this.capabilities() }); this.sentHello = true; }
    const { commands, needHello } = await this.api('GET', '/agent/poll');
    if (needHello) this.sentHello = false;
    const results = await Promise.all((commands as Command[]).map(c => this.execute(c)));
    for (const r of results) await this.api('POST', '/agent/result', r);
    await this.flushEvents();
  }

  async run() {
    let delay = 1000;
    while (!this.stopped) {
      try { await this.cycle(); delay = 1000; }
      catch (e: any) {
        this.o.log?.(`agent: ${e.message}; retrying in ${delay}ms`);
        this.sentHello = false;
        await new Promise(r => setTimeout(r, delay)); delay = Math.min(delay * 2, 30_000);
      }
    }
  }
  stop() { this.stopped = true; }
}
