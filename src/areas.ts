// Area rules: anti-passback and occupancy limits.
//
// Terminals decide access by themselves and report afterwards, so the server cannot stop a second entry at the door.
// What it does: it notices the breach within seconds of the terminal reporting it, records it as an event of its own,
// and lets an email alert go out. The same for an area reaching its occupancy limit.
import type { Store } from './store.ts';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { siteOffset, type ReportService } from './reports.ts';
import type { AccessEvent } from './types.ts';

export interface AreaRule { antiPassback: boolean; /** A person's last position is forgotten after this many hours. */ forgetHours: number; maxOccupancy?: number }
const DEFAULT: AreaRule = { antiPassback: false, forgetHours: 12 };
const HOUR = 3_600_000;
type Move = { time: string; /** none: set to "unknown" by an admin, so the next swipe is never a breach */ direction: 'in' | 'out' | 'none'; deviceId: string };
export type ApbStatus = 'inside' | 'outside' | 'unknown';
/** The reader name recorded against a position an admin set by hand. */
export const MANUAL = '(set by admin)';

export class AreaMonitor {
  /** Set when licensing is on. */
  licensed?: (tenant: string) => boolean; /** The same for occupancy limits, which are a module of their own. */ licensedOccupancy?: (tenant: string) => boolean;
  private store: Store; private svc: AccessService; private reports: ReportService;
  /** Where each person last went, per tenant: "area|person" -> their latest entry or exit. Rebuilt from the event log after a restart. */
  private last = new Map<string, Map<string, Move>>();
  /** Events that arrived before this row id have had one full round to be joined by stragglers from other terminals. */
  private seen = new Map<string, number>();
  /** Readers left out of anti-passback, per tenant. Refreshed every round. */
  private off = new Map<string, Set<string>>();
  constructor(svc: AccessService, reports: ReportService) { this.svc = svc; this.store = svc.store; this.reports = reports; }

  rules(tenant: string): Record<string, AreaRule> { const raw = this.store.getSetting(tenant, 'area.rules'); return raw ? JSON.parse(raw) : {}; }
  private areasOf(tenant: string) { return [...new Set(this.store.listDevices(tenant).map(d => d.areaId).filter((x): x is string => !!x))].sort(); }

  setRule(tenant: string, areaId: string, input: any, actor = 'system'): AreaRule {
    if (!this.areasOf(tenant).includes(areaId)) throw new HttpError(404, 'no terminal is set to that area');
    const forget = input?.forgetHours === undefined || input.forgetHours === '' ? DEFAULT.forgetHours : Number(input.forgetHours);
    if (!Number.isInteger(forget) || forget < 1 || forget > 168) throw new HttpError(400, 'the hours after which a position is forgotten must be 1 to 168');
    let max: number | undefined;
    if (input?.maxOccupancy !== undefined && input.maxOccupancy !== null && input.maxOccupancy !== '') {
      max = Number(input.maxOccupancy); if (!Number.isInteger(max) || max < 1 || max > 100_000) throw new HttpError(400, 'the occupancy limit must be a whole number from 1 to 100000, or empty for no limit');
    }
    const rule: AreaRule = { antiPassback: input?.antiPassback === true, forgetHours: forget, maxOccupancy: max };
    const all = this.rules(tenant); all[areaId] = rule;
    this.store.setSetting(tenant, 'area.rules', JSON.stringify(all));
    this.last.delete(tenant);                                        // positions are worked out afresh under the new rule
    this.store.audit(tenant, actor, 'area.rule', { areaId, ...rule });
    return rule;
  }

  /** Every area with its rule, its readers and how many people are inside now. */
  list(tenant: string, now = Date.now()) {
    const rules = this.rules(tenant), devs = this.store.listDevices(tenant), inside = new Map<string, number>();
    for (const p of this.reports.onSite(tenant, now)) if (!p.stale) inside.set(p.area, (inside.get(p.area) ?? 0) + 1);
    return this.areasOf(tenant).map(areaId => {
      const mine = devs.filter(d => d.areaId === areaId), r = { ...DEFAULT, ...rules[areaId] };
      const entry = mine.filter(d => d.direction === 'in').length, exit = mine.filter(d => d.direction === 'out').length;
      return { areaId, terminals: mine.length, entryReaders: entry, exitReaders: exit, inside: inside.get(areaId) ?? 0, ...r, maxOccupancy: r.maxOccupancy ?? null,
        // both rules count people in and out, so they need a reader for each direction
        problem: (r.antiPassback || r.maxOccupancy) && (!entry || !exit) ? `This area needs both an entry reader and an exit reader. It has ${entry} entry and ${exit} exit.` : undefined };
    });
  }

  private positions(tenant: string, rules: Record<string, AreaRule>, upToRow: number, now: number): Map<string, Move> {
    let m = this.last.get(tenant);
    if (!m) {                                                        // first look since start (or since a rule changed): read back as far as the longest memory
      m = new Map(); this.last.set(tenant, m);
      const longest = Math.max(1, ...Object.values(rules).filter(r => r.antiPassback).map(r => r.forgetHours));
      this.off.set(tenant, new Set(this.store.listDevices(tenant).filter(d => d.excludeFromApb).map(d => d.id)));
      for (const e of this.store.movesSince(tenant, new Date(now - longest * HOUR).toISOString(), upToRow)) this.note(m, { ...e, tenantId: tenant });
    }
    return m;
  }
  private note(m: Map<string, Move>, e: AccessEvent): Move | undefined {
    const manual = e.type === 'apb_reset';
    if ((!manual && e.type !== 'access_granted') || !e.userId || !e.areaId) return undefined;
    if (!manual && (e.direction !== 'in' && e.direction !== 'out' || this.off.get(e.tenantId ?? '')?.has(e.deviceId))) return undefined; // not an entry or exit, or a reader left out of anti-passback
    const k = `${e.areaId}|${e.userId}`, prev = m.get(k);
    if (prev && prev.time > e.time) return prev;                     // an older record arriving late does not move anyone back
    m.set(k, { time: e.time, direction: e.direction === 'in' || e.direction === 'out' ? e.direction : 'none', deviceId: e.deviceId });
    return prev;
  }

  /** Where anti-passback believes a person is, for every area with the rule on. */
  statusOf(tenant: string, personId: string, now = Date.now()): { areaId: string; status: ApbStatus; since?: string; reader?: string }[] {
    return this.statusIn(tenant, this.current(tenant, now), personId, now);
  }
  /** The status of many people, worked out from one snapshot. */
  statusOfMany(tenant: string, personIds: string[], now = Date.now()) { const snap = this.current(tenant, now); return new Map(personIds.map(id => [id, this.statusIn(tenant, snap, id, now)])); }
  /** Everyone's latest position: what has been judged so far, plus anything that has arrived since (on a copy, so judging is not disturbed). */
  private current(tenant: string, now: number): Map<string, Move> {
    const cursor = Number(this.store.getSetting(tenant, 'area.cursor') ?? this.store.eventCursor(tenant));
    const pos = new Map(this.positions(tenant, this.rules(tenant), cursor, now));
    for (const e of this.store.eventsInRows(tenant, cursor, this.store.eventCursor(tenant)).sort((a, b) => a.time < b.time ? -1 : 1)) this.note(pos, { ...e, tenantId: tenant });
    return pos;
  }
  private statusIn(tenant: string, pos: Map<string, Move>, personId: string, now: number): { areaId: string; status: ApbStatus; since?: string; reader?: string }[] {
    const rules = this.rules(tenant), names = new Map(this.store.listDevices(tenant).map(d => [d.id, d.name]));
    return Object.entries(rules).filter(([, r]) => r.antiPassback).sort(([a], [b]) => a.localeCompare(b)).map(([areaId, r]) => {
      const m = pos.get(`${areaId}|${personId}`);
      if (!m || m.direction === 'none' || now - Date.parse(m.time) > r.forgetHours * HOUR) return { areaId, status: 'unknown' as const };
      return { areaId, status: m.direction === 'in' ? 'inside' as const : 'outside' as const, since: m.time, reader: m.deviceId === MANUAL ? MANUAL : names.get(m.deviceId) ?? m.deviceId };
    });
  }
  /** An admin corrects a person's position (they tailgated out, say, and now cannot be told from a breach). Kept in the event log. */
  setStatus(tenant: string, personId: string, areaId: string, status: ApbStatus, actor = 'system', now = Date.now()) {
    const p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    if (!this.rules(tenant)[areaId]?.antiPassback) throw new HttpError(400, 'anti-passback is not switched on for that area');
    if (!['inside', 'outside', 'unknown'].includes(status)) throw new HttpError(400, 'status must be inside, outside or unknown');
    const e: AccessEvent = { deviceId: MANUAL, deviceEventId: `apbset:${personId}:${areaId}:${now}`, time: new Date(now).toISOString(), type: 'apb_reset', userId: personId, areaId,
      direction: status === 'inside' ? 'in' : status === 'outside' ? 'out' : undefined, reason: `Anti-passback status set to ${status} by ${actor}.` };
    const pos = this.positions(tenant, this.rules(tenant), Number(this.store.getSetting(tenant, 'area.cursor') ?? this.store.eventCursor(tenant)), now);
    this.svc.ingestEvent(tenant, e);
    this.note(pos, { ...e, tenantId: tenant });                      // takes effect at once, not a round later
    this.store.audit(tenant, actor, 'apb.status', { personId, name: `${p.firstName} ${p.lastName}`.trim(), areaId, status });
    return this.statusOf(tenant, personId, now).find(s => s.areaId === areaId);
  }

  /**
   * Set many people's position in one go: after a fire drill, a power cut, or a turnstile left open.
   * `from` narrows it to people the rule currently places inside, outside or nowhere. People already in the wanted state are left alone.
   */
  setStatusBulk(tenant: string, areaId: string, status: ApbStatus, personIds: string[], from: 'any' | ApbStatus = 'any', dryRun = false, actor = 'system', now = Date.now()) {
    if (!this.rules(tenant)[areaId]?.antiPassback) throw new HttpError(400, 'anti-passback is not switched on for that area');
    if (!['inside', 'outside', 'unknown'].includes(status)) throw new HttpError(400, 'status must be inside, outside or unknown');
    const rule = this.rules(tenant)[areaId], snap = this.current(tenant, now);
    const todo = personIds.filter(id => { const m = snap.get(`${areaId}|${id}`), cur: ApbStatus = !m || m.direction === 'none' || now - Date.parse(m.time) > rule.forgetHours * HOUR ? 'unknown' : m.direction === 'in' ? 'inside' : 'outside'; return cur !== status && (from === 'any' || cur === from); });
    if (dryRun) return { count: todo.length, changed: false };
    const pos = this.positions(tenant, this.rules(tenant), Number(this.store.getSetting(tenant, 'area.cursor') ?? this.store.eventCursor(tenant)), now);
    this.store.tx(() => { for (const id of todo) {
      const e: AccessEvent = { deviceId: MANUAL, deviceEventId: `apbset:${id}:${areaId}:${now}`, time: new Date(now).toISOString(), type: 'apb_reset', userId: id, areaId,
        direction: status === 'inside' ? 'in' : status === 'outside' ? 'out' : undefined, reason: `Anti-passback status set to ${status} by ${actor} (bulk).` };
      this.store.saveEvent(tenant, e); this.note(pos, { ...e, tenantId: tenant });
    } });
    this.store.audit(tenant, actor, 'apb.status.bulk', { areaId, status, from, count: todo.length });
    return { count: todo.length, changed: true };
  }

  /** Look at what has arrived since the last round. Returns how many breaches and limit warnings were recorded. */
  check(now = Date.now()): number {
    let raised = 0;
    for (const tenant of this.store.tenants()) {
      const rules = this.rules(tenant); if (!Object.values(rules).some(r => r.antiPassback || r.maxOccupancy)) continue;
      const apb = !this.licensed || this.licensed(tenant), occ = !this.licensedOccupancy || this.licensedOccupancy(tenant); if (!apb && !occ) continue;
      try { raised += (apb ? this.passback(tenant, rules, now) : 0) + (occ ? this.occupancy(tenant, rules, now) : 0); } catch (e) { console.error('area rule error', tenant, e); }
    }
    return raised;
  }

  private passback(tenant: string, rules: Record<string, AreaRule>, now: number): number {
    const top = this.store.eventCursor(tenant), raw = this.store.getSetting(tenant, 'area.cursor');
    if (raw === undefined || raw === null) { this.store.setSetting(tenant, 'area.cursor', String(top)); this.seen.set(tenant, top); return 0; } // switched on just now: history is not judged
    const cursor = Number(raw), upTo = this.seen.get(tenant) ?? cursor;  // judge only what was already here last round
    this.seen.set(tenant, top);
    if (upTo <= cursor) return 0;
    const offNow = new Set(this.store.listDevices(tenant).filter(d => d.excludeFromApb).map(d => d.id)), offBefore = this.off.get(tenant);
    if (offBefore && (offBefore.size !== offNow.size || [...offNow].some(x => !offBefore.has(x)))) this.last.delete(tenant); // a reader was taken out or put back: work positions out afresh
    const pos = this.positions(tenant, rules, cursor, now), exempt = new Set(this.store.listPeople(tenant).filter(p => p.apbExempt).map(p => p.id)), names = new Map(this.store.listDevices(tenant).map(d => [d.id, d.name]));
    let n = 0; const off = siteOffset(this.store, tenant);
    for (const e of this.store.eventsInRows(tenant, cursor, upTo).sort((a, b) => a.time < b.time ? -1 : 1)) {
      const rule = e.areaId ? rules[e.areaId] : undefined, k = `${e.areaId}|${e.userId}`, before = pos.get(k), prev = this.note(pos, { ...e, tenantId: tenant });
      if (e.type !== 'access_granted' || (e.userId && exempt.has(e.userId))) continue;     // a position set by hand is not judged; neither is anyone left out of the rule
      if (!rule?.antiPassback || !prev || pos.get(k) === before) continue;     // not a move in a guarded area, nothing known before it, or it arrived out of order
      if (prev.direction !== e.direction || Date.parse(e.time) - Date.parse(prev.time) > rule.forgetHours * HOUR) continue;
      const at = prev.deviceId === MANUAL ? 'set by an admin' : names.get(prev.deviceId) ?? prev.deviceId, when = new Date(Date.parse(prev.time) + off * 60_000).toISOString().slice(11, 16);
      const reason = e.direction === 'in' ? `Entered ${e.areaId} again without leaving. Previous entry: ${at} at ${when}.` : `Left ${e.areaId} twice without entering in between. Previous exit: ${at} at ${when}.`;
      if (this.svc.ingestEvent(tenant, { deviceId: e.deviceId, deviceEventId: `apb:${e.deviceEventId}`, time: e.time, type: 'antipassback', userId: e.userId, areaId: e.areaId, direction: e.direction, credentialType: e.credentialType, reason })) n++;
    }
    this.off.set(tenant, offNow);
    this.store.setSetting(tenant, 'area.cursor', String(upTo));
    return n;
  }

  private occupancy(tenant: string, rules: Record<string, AreaRule>, now: number): number {
    const limited = Object.entries(rules).filter(([, r]) => r.maxOccupancy); if (!limited.length) return 0;
    const inside = new Map<string, number>(); for (const p of this.reports.onSite(tenant, now)) if (!p.stale) inside.set(p.area, (inside.get(p.area) ?? 0) + 1);
    const raw = this.store.getSetting(tenant, 'area.fill'), state: Record<string, number> = raw ? JSON.parse(raw) : {}, devs = this.store.listDevices(tenant);
    let n = 0, changed = false;
    for (const [areaId, r] of limited) {
      const count = inside.get(areaId) ?? 0, max = r.maxOccupancy!, level = count > max ? 2 : count === max ? 1 : 0, was = state[areaId] ?? 0;
      if (level !== was) { state[areaId] = level; changed = true; }
      if (level <= was) continue;                                    // only a step up is news: reaching the limit, then going over it
      const dev = devs.find(d => d.areaId === areaId && d.direction === 'in') ?? devs.find(d => d.areaId === areaId); if (!dev) continue;
      const reason = level === 2 ? `${areaId} is over its limit: ${count} people inside, limit ${max}.` : `${areaId} has reached its limit: ${count} people inside, limit ${max}.`;
      if (this.svc.ingestEvent(tenant, { deviceId: dev.id, deviceEventId: `full:${areaId}:${now}`, time: new Date(now).toISOString(), type: 'area_full', areaId, reason })) n++;
    }
    if (changed) this.store.setSetting(tenant, 'area.fill', JSON.stringify(state));
    return n;
  }
}
