// Emergency roll call. When the alarm goes, someone starts a roll call: it takes a snapshot of everyone the system
// believes is on site (last swipe was "in"), and marshals at the assembly points tick people off on their phones.
// Several marshals work on the same list at once. A swipe out, or a swipe at a terminal named as an assembly point,
// ticks the person off without anyone touching a phone. Closing the roll call files it, with who was never found.
import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { ReportService } from './reports.ts';
import type { AccessEvent } from './types.ts';

export type RollState = 'missing' | 'safe' | 'away';
export interface RollEntry {
  personId: string; name: string; kind: string; company: string; department: string; branch: string; phone?: string;
  /** Where the last swipe in was, and when. `stale`: that swipe was long ago, so the person may well have left. */
  area: string; since: string; stale: boolean;
  state: RollState; by?: string; at?: string; note?: string;
  /** Not on the snapshot: found on site by a marshal and added by hand. */ added?: boolean;
}
export interface RollCall { id: string; startedAt: string; startedBy: string; reason: string; entries: RollEntry[]; closedAt?: string; closedBy?: string; closeNote?: string }
export interface RollSummary { id: string; startedAt: string; startedBy: string; reason: string; closedAt?: string; closedBy?: string; closeNote?: string; total: number; safe: number; away: number; missing: number; minutes?: number }
export const ROLL_STATES: Record<RollState, string> = { missing: 'Not accounted for', safe: 'Safe', away: 'Not on site' };
const KEEP = 12;                                                        // closed roll calls kept in full

const tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
export const summarise = (r: RollCall): RollSummary => {
  const n = (s: RollState) => r.entries.filter(e => e.state === s).length;
  return { id: r.id, startedAt: r.startedAt, startedBy: r.startedBy, reason: r.reason, closedAt: r.closedAt, closedBy: r.closedBy, closeNote: r.closeNote, total: r.entries.length, safe: n('safe'), away: n('away'), missing: n('missing'),
    minutes: r.closedAt ? Math.round((Date.parse(r.closedAt) - Date.parse(r.startedAt)) / 60_000) : undefined };
};

export class RollCallService {
  private svc: AccessService; private reports: ReportService;
  /** Which clients have a roll call running, so an ordinary day's swipes cost nothing. */ private running = new Map<string, boolean>();
  /** Whether a client's licence has roll call. Absent: always. */ licensed?: (tenant: string) => boolean;
  /** Told when a roll call starts or closes (webhooks, notices). */ onChange?: (tenant: string, what: 'started' | 'closed', r: RollSummary) => void;
  constructor(svc: AccessService, reports: ReportService) {
    this.svc = svc; this.reports = reports;
    svc.subscribe((t, e) => { try { this.onEvent(t, e); } catch (err) { console.error('roll call error', t, err); } });
  }

  private read<T>(tenant: string, key: string, empty: T): T { try { const raw = this.svc.store.getSetting(tenant, key); return raw ? JSON.parse(raw) as T : empty; } catch { return empty; } }
  current(tenant: string): RollCall | undefined { const r = this.read<RollCall | null>(tenant, 'rollcall.current', null) ?? undefined; this.running.set(tenant, !!r); return r; }
  private save(tenant: string, r: RollCall | undefined) { this.svc.store.setSetting(tenant, 'rollcall.current', JSON.stringify(r ?? null)); this.running.set(tenant, !!r); }
  history(tenant: string): RollCall[] { return this.read<RollCall[]>(tenant, 'rollcall.history', []); }
  /** The terminals that stand at assembly points: a swipe there during a roll call means "safe". */
  points(tenant: string): string[] { return this.read<string[]>(tenant, 'rollcall.points', []); }
  setPoints(tenant: string, ids: unknown, actor = 'system'): string[] {
    const known = new Set(this.svc.store.listDevices(tenant).map(d => d.id));
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every(x => typeof x === 'string' && known.has(x))) throw new HttpError(400, 'choose the assembly point terminals from the list');
    const v = [...new Set(ids as string[])]; this.svc.store.setSetting(tenant, 'rollcall.points', JSON.stringify(v)); this.svc.store.audit(tenant, actor, 'rollcall.points', { terminals: v.length }); return v;
  }

  private entry(tenant: string, personId: string, area: string, since: string, stale: boolean, areaNames: Map<string, string>): RollEntry | undefined {
    const p = this.svc.store.getPerson(tenant, personId); if (!p) return undefined;
    return { personId, name: `${p.firstName} ${p.lastName}`.trim(), kind: p.kind, company: p.company ?? '', department: p.department ?? '', branch: p.branch ?? '', phone: p.phone || undefined, area: areaNames.get(area) ?? area, since, stale, state: 'missing' };
  }

  /** Start a roll call from who is on site now. Only one runs at a time. */
  start(tenant: string, input: any, actor: string, now = Date.now()): RollCall {
    if (this.current(tenant)) throw new HttpError(409, 'A roll call is already running. Close it before starting another.');
    const names = new Map<string, string>(), entries: RollEntry[] = [];
    for (const o of this.reports.onSite(tenant, now)) { const e = this.entry(tenant, o.personId, o.area, o.since, o.stale, names); if (e) entries.push(e); }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const r: RollCall = { id: randomUUID(), startedAt: new Date(now).toISOString(), startedBy: actor, reason: tidy(input?.reason, 200) || 'Emergency', entries };
    this.save(tenant, r); this.svc.store.audit(tenant, actor, 'rollcall.start', { id: r.id, reason: r.reason, people: entries.length });
    this.onChange?.(tenant, 'started', summarise(r)); return r;
  }

  /** Tick a person off, or put them back to "not accounted for". `may` limits a user to the people they are allowed to see. */
  mark(tenant: string, personId: string, input: any, actor: string, may?: (personId: string) => boolean, now = Date.now()): RollEntry {
    const r = this.current(tenant); if (!r) throw new HttpError(409, 'No roll call is running.');
    const state = input?.state as RollState; if (!(state in ROLL_STATES)) throw new HttpError(400, 'mark the person safe, not on site, or not accounted for');
    if (may && !may(personId)) throw new HttpError(404, 'person not found');
    let e = r.entries.find(x => x.personId === personId);
    if (!e) {                                                           // on site without the system knowing: tailgated in, or the terminal was offline
      const made = this.entry(tenant, personId, '', new Date(now).toISOString(), false, new Map()); if (!made) throw new HttpError(404, 'person not found');
      made.added = true; made.area = '(added by hand)'; r.entries.push(made); r.entries.sort((a, b) => a.name.localeCompare(b.name)); e = made;
    }
    e.state = state; e.note = tidy(input?.note, 160) || undefined;
    if (state === 'missing') { e.by = undefined; e.at = undefined; } else { e.by = actor; e.at = new Date(now).toISOString(); }
    this.save(tenant, r); return e;
  }

  /** Close the roll call and file it. Whoever is still not accounted for stays on the record as such. */
  close(tenant: string, input: any, actor: string, now = Date.now()): RollSummary {
    const r = this.current(tenant); if (!r) throw new HttpError(409, 'No roll call is running.');
    r.closedAt = new Date(now).toISOString(); r.closedBy = actor; r.closeNote = tidy(input?.note, 300) || undefined;
    this.svc.store.setSetting(tenant, 'rollcall.history', JSON.stringify([r, ...this.history(tenant)].slice(0, KEEP)));
    this.save(tenant, undefined); const s = summarise(r);
    this.svc.store.audit(tenant, actor, 'rollcall.close', { id: r.id, people: s.total, safe: s.safe, notOnSite: s.away, notAccountedFor: s.missing, minutes: s.minutes });
    this.onChange?.(tenant, 'closed', s); return s;
  }

  private onEvent(tenant: string, e: AccessEvent) {
    if (!e.userId || (e.type !== 'access_granted' && e.type !== 'access_denied')) return;
    if (this.running.get(tenant) === false) return;
    const r = this.current(tenant); if (!r) return;
    if (Date.parse(e.time) < Date.parse(r.startedAt) - 30_000) return;  // a terminal's clock may be some seconds behind the server's
    const atPoint = this.points(tenant).includes(e.deviceId);
    // At an assembly point what counts is that the person was seen there, so a refused swipe by a known person counts too.
    if (e.type === 'access_denied' && !atPoint) return;
    const dev = this.svc.store.listDevices(tenant).find(d => d.id === e.deviceId), at = dev?.name ?? e.deviceId;
    let entry = r.entries.find(x => x.personId === e.userId);
    if (!entry) {                                                       // not on the snapshot, but standing at the assembly point: they are on site and safe
      if (!atPoint) return;
      const made = this.entry(tenant, e.userId, '', e.time, false, new Map()); if (!made) return;
      made.added = true; made.area = '(not shown as on site)'; r.entries.push(made); r.entries.sort((a, b) => a.name.localeCompare(b.name)); entry = made;
    } else if (entry.state === 'safe' || (entry.state === 'away' && !atPoint)) return;   // a marshal's tick stands; someone marked "not on site" who turns up at the assembly point is safe after all
    if (atPoint) { entry.state = 'safe'; entry.note = `Swiped at assembly point ${at}`; }
    else if (e.direction === 'out') { entry.state = 'away'; entry.note = `Swiped out at ${at}`; }
    else return;
    entry.by = 'terminal'; entry.at = e.time; this.save(tenant, r);
  }
}
