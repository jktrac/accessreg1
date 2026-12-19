// Webhooks: tell another system, as it happens, about access at the doors, alarms, changes to people, visits,
// certificates coming due and roll calls. Each message is signed with the endpoint's own secret, retried when the
// other side does not answer, and sent only to public https addresses (unless private addresses are allowed here).
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { hostProblem } from './sso.ts';
import type { AccessEvent, Person } from './types.ts';

export const HOOK_EVENTS: Record<string, string> = {
  'access.granted': 'A person was let through at a terminal', 'access.denied': 'A person was refused at a terminal',
  'alarm.raised': 'A door or terminal alarm (forced, held open, tamper, duress, power failure, anti-passback breach, area full, block list)', 'terminal.offline': 'A terminal stopped answering', 'terminal.online': 'A terminal is answering again',
  'person.created': 'A person was added', 'person.updated': 'A person was changed', 'person.deleted': 'A person was deleted or erased',
  'visit.invited': 'A visit was booked', 'visit.checked_in': 'A visitor checked in', 'visit.checked_out': 'A visitor checked out',
  'certificate.due': 'A certificate, medical, induction or permit came within its notice period', 'certificate.expired': 'A certificate, medical, induction or permit ran out',
  'rollcall.started': 'An emergency roll call was started', 'rollcall.closed': 'An emergency roll call was closed',
};
const ALARM_TYPES = new Set(['door_forced', 'door_held_open', 'tamper', 'duress', 'power_fail', 'antipassback', 'area_full', 'blocklist']);
const AUDIT_MAP: Record<string, string> = { 'person.create': 'person.created', 'person.update': 'person.updated', 'person.delete': 'person.deleted', 'person.delete_keep': 'person.deleted', 'person.erase': 'person.deleted',
  'visit.invite': 'visit.invited', 'visit.checkin': 'visit.checked_in', 'visit.checkout': 'visit.checked_out' };
/** Wait this long before each further try. After the last one the message is given up. */
export const RETRY_AFTER = [30_000, 120_000, 600_000, 3_600_000, 21_600_000];
const MAX_QUEUE = 2000, MAX_HOOKS = 10, LOG_KEEP = 60, GIVE_UP_AFTER = 40;

export interface Hook { id: string; name: string; url: string; events: string[]; enabled: boolean; createdAt: string; createdBy: string; failures: number; lastOkAt?: string; lastError?: string; lastErrorAt?: string; disabledWhy?: string }
interface Job { id: string; hookId: string; event: string; body: string; attempts: number; nextAt: number }
export interface Delivery { at: string; hook: string; event: string; ok: boolean; status?: number; error?: string; attempt: number; ms: number }
export type HookFetch = (url: string, init: { headers: Record<string, string>; body: string }) => Promise<{ status: number }>;
export interface WebhookOptions { /** Let endpoints be on private network addresses (an on-premises installation talking to a server next to it). */ allowPrivate?: boolean; fetch?: HookFetch; /** Skip the address check (tests). */ unchecked?: boolean }

const defaultFetch: HookFetch = async (url, init) => {
  const r = await fetch(url, { method: 'POST', headers: init.headers, body: init.body, redirect: 'error', signal: AbortSignal.timeout(8000) });
  try { await r.body?.cancel(); } catch { /* nothing to read */ } return { status: r.status };
};
/** The signature header for a body: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. */
export function sign(secret: string, body: string, now = Date.now()): string { const t = Math.floor(now / 1000); return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`; }
/** What a receiver does: check the signature, and that it is no older than `maxAgeSeconds`. */
export function verify(secret: string, body: string, header: string, now = Date.now(), maxAgeSeconds = 300): boolean {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? ''); if (!m) return false;
  if (Math.abs(now / 1000 - Number(m[1])) > maxAgeSeconds) return false;
  const want = createHmac('sha256', secret).update(`${m[1]}.${body}`).digest(); return timingSafeEqual(want, Buffer.from(m[2], 'hex'));
}

export class WebhookService {
  private svc: AccessService; private opts: WebhookOptions; private call: HookFetch;
  private queues = new Map<string, Job[]>(); private logs = new Map<string, Delivery[]>(); private dirty = new Set<string>(); private busy = new Set<string>(); private timer?: ReturnType<typeof setInterval>;
  /** Whether a client's licence has webhooks. Absent: always. */ licensed?: (tenant: string) => boolean;
  constructor(svc: AccessService, opts: WebhookOptions = {}) {
    this.svc = svc; this.opts = opts; this.call = opts.fetch ?? defaultFetch;
    svc.subscribe((t, e) => { try { this.onEvent(t, e); } catch (err) { console.error('webhook error', t, err); } });
    svc.store.onAudit = (t, actor, action, detail) => { const ev = AUDIT_MAP[action]; if (ev) this.emit(t, ev, this.changeData(t, action, actor, detail)); };
  }

  // ---- endpoints
  list(tenant: string): Hook[] { try { return JSON.parse(this.svc.store.getSetting(tenant, 'webhooks') ?? '[]'); } catch { return []; } }
  private put(tenant: string, hooks: Hook[]) { this.svc.store.setSetting(tenant, 'webhooks', JSON.stringify(hooks)); }
  private async checkUrl(raw: unknown): Promise<string> {
    let u: URL; try { u = new URL(String(raw ?? '').trim()); } catch { throw new HttpError(400, 'give the full address, starting with https://'); }
    if (u.username || u.password) throw new HttpError(400, 'the address must not contain a username or password');
    if (!this.opts.unchecked) { const why = await hostProblem(u, !!this.opts.allowPrivate); if (why) throw new HttpError(400, `This address cannot be used: ${why}.`); }
    return u.toString();
  }
  /** Add or change an endpoint. A new one gets a secret, shown once. */
  async save(tenant: string, input: any, actor = 'system'): Promise<Hook & { secret?: string }> {
    const all = this.list(tenant), old = input?.id ? all.find(h => h.id === input.id) : undefined;
    if (input?.id && !old) throw new HttpError(404, 'endpoint not found');
    if (!old && all.length >= MAX_HOOKS) throw new HttpError(400, `at most ${MAX_HOOKS} endpoints`);
    const name = String(input?.name ?? '').trim().slice(0, 60); if (name.length < 2) throw new HttpError(400, 'give the endpoint a name');
    const events = [...new Set(Array.isArray(input?.events) ? input.events as unknown[] : [])].filter((e): e is string => typeof e === 'string' && e in HOOK_EVENTS);
    if (!events.length) throw new HttpError(400, 'choose at least one event to send');
    const url = await this.checkUrl(input?.url), enabled = input?.enabled !== false;
    const hook: Hook = { id: old?.id ?? randomUUID(), name, url, events, enabled, createdAt: old?.createdAt ?? new Date().toISOString(), createdBy: old?.createdBy ?? actor,
      failures: enabled && !old?.enabled ? 0 : old?.failures ?? 0, lastOkAt: old?.lastOkAt, lastError: old?.lastError, lastErrorAt: old?.lastErrorAt, disabledWhy: enabled ? undefined : old?.disabledWhy };
    let secret: string | undefined;
    if (!old) { secret = 'whsec_' + randomBytes(24).toString('base64url'); this.svc.store.setSecretSetting(tenant, 'webhook.secret.' + hook.id, secret); }
    this.put(tenant, [...all.filter(h => h.id !== hook.id), hook].sort((a, b) => a.name.localeCompare(b.name)));
    this.svc.store.audit(tenant, actor, old ? 'webhook.update' : 'webhook.create', { name, url: new URL(url).host, events, enabled });
    return { ...hook, secret };
  }
  /** A new secret for an endpoint; the old one stops working at once. */
  newSecret(tenant: string, id: string, actor = 'system'): string {
    const h = this.list(tenant).find(x => x.id === id); if (!h) throw new HttpError(404, 'endpoint not found');
    const secret = 'whsec_' + randomBytes(24).toString('base64url'); this.svc.store.setSecretSetting(tenant, 'webhook.secret.' + id, secret);
    this.svc.store.audit(tenant, actor, 'webhook.secret', { name: h.name }); return secret;
  }
  remove(tenant: string, id: string, actor = 'system') {
    const all = this.list(tenant), h = all.find(x => x.id === id); if (!h) throw new HttpError(404, 'endpoint not found');
    this.put(tenant, all.filter(x => x.id !== id)); this.svc.store.setSetting(tenant, 'webhook.secret.' + id, '');
    this.queue(tenant).splice(0, Infinity, ...this.queue(tenant).filter(j => j.hookId !== id)); this.dirty.add(tenant);
    this.svc.store.audit(tenant, actor, 'webhook.delete', { name: h.name });
  }
  view(tenant: string) { return { events: HOOK_EVENTS, hooks: this.list(tenant), waiting: this.queue(tenant).length, log: this.log(tenant).slice(0, 30) }; }

  // ---- what is sent
  private person(p?: Person) { return p ? { id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), kind: p.kind, employeeNo: p.employeeNo, department: p.department, branch: p.branch, company: p.company } : undefined; }
  private onEvent(tenant: string, e: AccessEvent) {
    const name = e.type === 'access_granted' ? 'access.granted' : e.type === 'access_denied' ? 'access.denied' : e.type === 'device_offline' ? 'terminal.offline' : e.type === 'device_online' ? 'terminal.online' : ALARM_TYPES.has(e.type) ? 'alarm.raised' : undefined;
    if (!name || !this.wanted(tenant, name)) return;
    const dev = this.svc.store.listDevices(tenant).find(d => d.id === e.deviceId), p = e.userId ? this.svc.store.getPerson(tenant, e.userId) : undefined;
    this.emit(tenant, name, { time: e.time, type: e.type, terminal: { id: e.deviceId, name: dev?.name }, area: e.areaId ?? dev?.areaId, direction: e.direction, method: (e as any).method, reason: e.reason, person: this.person(p) });
  }
  private changeData(tenant: string, action: string, actor: string, detail: any) {
    const id = detail?.id; if (action.startsWith('person.')) { const p = id ? this.svc.store.getPerson(tenant, id) : undefined; return { by: actor, person: this.person(p) ?? { id, name: detail?.name }, status: p?.status }; }
    const v = id ? (this.svc.store.listVisits(tenant) as any[]).find(x => x.id === id) : undefined;
    return { by: actor, visit: v ? { id: v.id, kind: v.kind, visitorPersonId: v.personId, hostPersonId: v.hostPersonId, company: v.company, expectedFrom: v.expectedFrom, expectedTo: v.expectedTo, status: v.status } : { id } };
  }
  private wanted(tenant: string, event: string): Hook[] { if (this.licensed && !this.licensed(tenant)) return []; return this.list(tenant).filter(h => h.enabled && h.events.includes(event)); }

  // ---- the queue
  private queue(tenant: string): Job[] {
    let q = this.queues.get(tenant);
    if (!q) { try { q = JSON.parse(this.svc.store.getSetting(tenant, 'webhooks.queue') ?? '[]') as Job[]; } catch { q = []; } this.queues.set(tenant, q); }
    return q;
  }
  private log(tenant: string): Delivery[] {
    let l = this.logs.get(tenant);
    if (!l) { try { l = JSON.parse(this.svc.store.getSetting(tenant, 'webhooks.log') ?? '[]') as Delivery[]; } catch { l = []; } this.logs.set(tenant, l); }
    return l;
  }
  /** Queue an event for every endpoint that asked for it. Returns how many messages were queued. */
  emit(tenant: string, event: string, data: unknown, now = Date.now()): number {
    const hooks = this.wanted(tenant, event); if (!hooks.length) return 0;
    const q = this.queue(tenant);
    for (const h of hooks) { const id = randomUUID(); q.push({ id, hookId: h.id, event, attempts: 0, nextAt: now, body: JSON.stringify({ id, event, time: new Date(now).toISOString(), account: tenant, data }) }); }
    if (q.length > MAX_QUEUE) q.splice(0, q.length - MAX_QUEUE);          // the other side has been away for a long time: the oldest give way
    this.dirty.add(tenant); return hooks.length;
  }
  /** Send one test message to an endpoint now, and say how it went. */
  async test(tenant: string, id: string, now = Date.now()): Promise<Delivery> {
    const h = this.list(tenant).find(x => x.id === id); if (!h) throw new HttpError(404, 'endpoint not found');
    const jid = randomUUID(), job: Job = { id: jid, hookId: id, event: 'test.ping', attempts: 0, nextAt: now, body: JSON.stringify({ id: jid, event: 'test.ping', time: new Date(now).toISOString(), account: tenant, data: { message: 'This is a test from TracRegisterOne.' } }) };
    return this.send(tenant, h, job, now, true);
  }
  private async send(tenant: string, h: Hook, job: Job, now: number, test = false): Promise<Delivery> {
    const started = Date.now(); let status: number | undefined, error: string | undefined;
    try {
      if (!this.opts.unchecked) { const why = await hostProblem(new URL(h.url), !!this.opts.allowPrivate); if (why) throw new Error(why); }   // checked again at every send: a name can be pointed somewhere else later
      const secret = this.svc.store.getSecretSetting(tenant, 'webhook.secret.' + h.id) ?? '';
      const r = await this.call(h.url, { body: job.body, headers: { 'content-type': 'application/json', 'user-agent': 'TracRegisterOne-Webhooks/1', 'x-tracregisterone-event': job.event, 'x-tracregisterone-delivery': job.id, 'x-tracregisterone-signature': sign(secret, job.body, now) } });
      status = r.status; if (status < 200 || status >= 300) error = `answered ${status}`;
    } catch (e: any) { error = String(e?.cause?.code ?? e?.message ?? e).slice(0, 160); }
    const d: Delivery = { at: new Date(now).toISOString(), hook: h.name, event: job.event, ok: !error, status, error, attempt: job.attempts + 1, ms: Date.now() - started };
    const l = this.log(tenant); l.unshift(d); l.splice(LOG_KEEP); this.dirty.add(tenant);
    const all = this.list(tenant), cur = all.find(x => x.id === h.id);
    if (cur) {
      if (d.ok) { cur.failures = 0; cur.lastOkAt = d.at; }
      else { cur.lastError = error; cur.lastErrorAt = d.at; if (!test) cur.failures++; if (cur.failures >= GIVE_UP_AFTER && cur.enabled) { cur.enabled = false; cur.disabledWhy = `Switched off after ${GIVE_UP_AFTER} failed tries in a row. Last problem: ${error}`; this.svc.store.audit(tenant, 'system', 'webhook.disabled', { name: cur.name, why: error }); } }
      this.put(tenant, all);
    }
    return d;
  }
  /** Send what is due. Called every few seconds; one message at a time per endpoint, so they arrive in order. */
  async tick(now = Date.now()): Promise<number> {
    let sent = 0;
    for (const [tenant, q] of this.queues) {
      if (!q.length || this.busy.has(tenant)) continue; this.busy.add(tenant);
      try {
        const hooks = new Map(this.list(tenant).map(h => [h.id, h])), held = new Set<string>();
        for (const job of [...q]) {
          const h = hooks.get(job.hookId);
          if (!h || !h.enabled) { q.splice(q.indexOf(job), 1); this.dirty.add(tenant); continue; }
          if (held.has(h.id)) continue; if (job.nextAt > now) { held.add(h.id); continue; }
          const d = await this.send(tenant, h, job, now); sent++;
          if (d.ok) q.splice(q.indexOf(job), 1);
          else { job.attempts++; if (job.attempts > RETRY_AFTER.length) q.splice(q.indexOf(job), 1); else { job.nextAt = now + RETRY_AFTER[job.attempts - 1]; held.add(h.id); } }
          this.dirty.add(tenant); if (sent >= 200) break;
        }
      } finally { this.busy.delete(tenant); }
    }
    this.flush(); return sent;
  }
  /** Write queues and logs that changed, so nothing waiting is lost by a restart. */
  flush() { for (const t of this.dirty) { this.svc.store.setSetting(t, 'webhooks.queue', JSON.stringify(this.queues.get(t) ?? [])); this.svc.store.setSetting(t, 'webhooks.log', JSON.stringify(this.logs.get(t) ?? [])); } this.dirty.clear(); }
  /** Pick up what was waiting when the server last stopped, and start sending. */
  start(tenants: string[], everyMs = 3000) { for (const t of tenants) this.queue(t); this.timer = setInterval(() => { this.tick().catch(e => console.error('webhook tick error', e)); }, everyMs); this.timer.unref?.(); }
  stop() { if (this.timer) clearInterval(this.timer); this.flush(); }
}
