// Employee self-service: an employee signs in with a one-time code sent to the email on their record (or their linked Telegram),
// and then sees their own published roster, says they have seen it, asks for an open shift, asks to give a shift back, and asks for leave.
//  - Nothing an employee does changes the roster or the leave on file by itself: every ask is a request a planner approves or declines.
//  - An employee only ever reaches their own record. The sign-in tells a stranger nothing: the answer is the same whether or not the
//    person is on file, codes are kept hashed, last ten minutes and five tries, and sending is limited per person.
//  - Off until an administrator switches it on.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { Person } from './types.ts';
import type { ShiftRegisterService } from './shiftreg.ts';
import { LEAVE_TYPES } from './shiftreg.ts';
import { siteOffset } from './reports.ts';

export interface MeSettings { enabled: boolean }
export interface MeRequest {
  id: string; personId: string; kind: 'claim' | 'giveback' | 'leave'; at: string; state: 'pending' | 'approved' | 'declined' | 'withdrawn';
  /** claim and giveback: the week, the shift on the roster, and what it was when asked. */ start?: string; assignmentId?: string; date?: string; shift?: string;
  /** leave */ from?: string; to?: string; type?: string;
  note?: string; decidedBy?: string; decidedAt?: string; reason?: string;
}
/** How a code or a decision reaches a person. Returns the channel it went by ("email", "Telegram"), or nothing when it could not be sent. */
export type MeSender = (tenant: string, person: Person, subject: string, text: string) => Promise<string | undefined>;

const CODE_MS = 10 * 60_000, SESSION_MS = 12 * 3_600_000, TRIES = 5, SENDS = 3, SEND_WINDOW_MS = 15 * 60_000, DATE = /^\d{4}-\d{2}-\d{2}$/;
const sha = (s: string) => createHash('sha256').update(s).digest();

export class SelfService {
  private svc: AccessService; private sr: ShiftRegisterService; private send: MeSender;
  /** Demo only: hand the code back on screen when it cannot be sent. Never set on a real system. */ showCodes = false;
  private codes = new Map<string, { hash: Buffer; until: number; tries: number; sent: number[] }>();           // by tenant|personId
  private sessions = new Map<string, { tenant: string; personId: string; until: number }>();                  // by hash of the token
  constructor(svc: AccessService, sr: ShiftRegisterService, send: MeSender) { this.svc = svc; this.sr = sr; this.send = send; }
  private get store() { return this.svc.store; }

  settings(tenant: string): MeSettings { try { return { enabled: JSON.parse(this.store.getSetting(tenant, 'me.settings') ?? '{}').enabled === true }; } catch { return { enabled: false }; } }
  setSettings(tenant: string, input: any, actor = 'system'): MeSettings { const s = { enabled: input?.enabled === true }; this.store.setSetting(tenant, 'me.settings', JSON.stringify(s)); this.store.audit(tenant, actor, 'me.settings', s); if (!s.enabled) for (const [k, v] of this.sessions) if (v.tenant === tenant) this.sessions.delete(k); return s; }

  /** Who may use self-service: an employee or contractor on file, linked to time and attendance, not suspended. */
  private usable(p?: Person) { return !!p && p.tna === true && p.kind !== 'visitor' && (p.status ?? 'active') === 'active'; }
  private find(tenant: string, id: string): Person | undefined { const v = id.trim().toLowerCase(); if (!v) return undefined;
    const hits = this.store.listPeople(tenant).filter(p => this.usable(p) && ((p.email ?? '').toLowerCase() === v || (p.employeeNo ?? '').toLowerCase() === v)); return hits.length === 1 ? hits[0] : undefined; }   // two people sharing an email cannot sign in by it

  /** Step one: ask for a code. The answer never says whether the person exists. */
  async start(tenantIn: unknown, idIn: unknown, now = Date.now()): Promise<{ ok: true; demoCode?: string }> {
    const tenant = String(tenantIn ?? '').trim().toLowerCase(), id = String(idIn ?? ''); if (!tenant || !id.trim() || id.length > 200) throw new HttpError(400, 'enter your company code and your email address or employee number');
    if (!this.store.tenants().includes(tenant) || !this.settings(tenant).enabled) return { ok: true };
    const p = this.find(tenant, id); if (!p) return { ok: true };
    const key = tenant + '|' + p.id, cur = this.codes.get(key), sent = (cur?.sent ?? []).filter(t => now - t < SEND_WINDOW_MS); if (sent.length >= SENDS) return { ok: true };
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0'); this.codes.set(key, { hash: sha(key + '|' + code), until: now + CODE_MS, tries: 0, sent: [...sent, now] });
    let via: string | undefined; try { via = await this.send(tenant, p, 'Your sign-in code', `Your code to sign in to your roster is ${code}. It works for 10 minutes. If you did not ask for it, ignore this message; nobody can sign in without it.`); } catch { via = undefined; }
    this.store.audit(tenant, 'self-service', 'me.code', { personId: p.id, sent: via ?? 'not sent' });
    return !via && this.showCodes ? { ok: true, demoCode: code } : { ok: true };
  }
  /** Step two: the code. Gives a session that lasts twelve hours. */
  verify(tenantIn: unknown, idIn: unknown, codeIn: unknown, now = Date.now()): { token: string; name: string } {
    const tenant = String(tenantIn ?? '').trim().toLowerCase(), code = String(codeIn ?? '').replace(/\s/g, ''), bad = () => new HttpError(401, 'That code is not right, or it has run out. Ask for a new one.');
    if (!this.store.tenants().includes(tenant) || !this.settings(tenant).enabled) throw bad(); const p = this.find(tenant, String(idIn ?? '')); if (!p) throw bad();
    const key = tenant + '|' + p.id, cur = this.codes.get(key); if (!cur || cur.until < now || cur.tries >= TRIES) { if (cur) this.codes.set(key, { ...cur, until: 0 }); throw bad(); }
    cur.tries++; const h = sha(key + '|' + code); if (!/^\d{6}$/.test(code) || !timingSafeEqual(h, cur.hash)) throw bad();
    this.codes.set(key, { ...cur, until: 0 }); const token = randomBytes(32).toString('base64url'); this.sessions.set(sha(token).toString('hex'), { tenant, personId: p.id, until: now + SESSION_MS });
    this.store.audit(tenant, 'self-service', 'me.signin', { personId: p.id }); return { token, name: `${p.firstName} ${p.lastName}`.trim() };
  }
  /** Who a session token belongs to. Ends when the time is up, self-service is switched off, or the person may no longer use it. */
  who(token: unknown, now = Date.now()): { tenant: string; person: Person } {
    const k = sha(String(token ?? '')).toString('hex'), s = this.sessions.get(k), out = () => new HttpError(401, 'Please sign in again.'); if (!s || s.until < now) { this.sessions.delete(k); throw out(); }
    const p = this.store.getPerson(s.tenant, s.personId); if (!this.settings(s.tenant).enabled || !this.usable(p)) { this.sessions.delete(k); throw out(); } return { tenant: s.tenant, person: p! };
  }
  signOut(token: unknown) { this.sessions.delete(sha(String(token ?? '')).toString('hex')); return { ok: true }; }

  private today(tenant: string, now: number) { return new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString().slice(0, 10); }
  // ---- requests
  private all(tenant: string): MeRequest[] { try { return JSON.parse(this.store.getSetting(tenant, 'me.requests') ?? '[]'); } catch { return []; } }
  private keep(tenant: string, list: MeRequest[]) { const open = list.filter(r => r.state === 'pending'), done = list.filter(r => r.state !== 'pending').slice(-1500); this.store.setSetting(tenant, 'me.requests', JSON.stringify([...done, ...open].sort((a, b) => a.at < b.at ? -1 : 1))); }
  /** What the employee's page shows: this week and next, their requests, and the kinds of leave. */
  home(tenant: string, p: Person, startIn?: unknown, now = Date.now()) {
    const today = this.today(tenant, now), week = this.sr.mine(tenant, p.id, startIn || today), mineReq = this.all(tenant).filter(r => r.personId === p.id).reverse().slice(0, 30);
    return { name: `${p.firstName} ${p.lastName}`.trim(), today, week, requests: mineReq, leaveTypes: LEAVE_TYPES, timeOff: this.sr.person(tenant, p.id).timeOff.filter(o => o.to >= today).map(o => ({ from: o.from, to: o.to, what: o.kind === 'leave' ? LEAVE_TYPES[o.type ?? 'other'] ?? 'Leave' : 'Not available' })) };
  }
  ask(tenant: string, p: Person, input: any, now = Date.now()): MeRequest {
    const list = this.all(tenant), mine = list.filter(r => r.personId === p.id && r.state === 'pending'); if (mine.length >= 10) throw new HttpError(409, 'You have ten requests waiting. Wait for an answer, or withdraw one.');
    const note = input?.note ? String(input.note).trim().slice(0, 200) : undefined, base = { id: randomUUID(), personId: p.id, at: new Date(now).toISOString(), state: 'pending' as const, ...(note ? { note } : {}) }; let r: MeRequest;
    if (input?.kind === 'leave') { const from = String(input.from ?? ''), to = String(input.to ?? input.from ?? ''), type = String(input.type ?? 'annual'), today = this.today(tenant, now);
      if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw new HttpError(400, 'Choose the first and the last day.'); if (to < from) throw new HttpError(400, 'The last day is before the first.'); if (to < today) throw new HttpError(400, 'Those days have passed.');
      if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 92) throw new HttpError(400, 'Ask for at most three months at a time.'); if (!LEAVE_TYPES[type]) throw new HttpError(400, 'Choose the kind of leave.');
      if (mine.some(x => x.kind === 'leave' && x.from! <= to && from <= x.to!)) throw new HttpError(409, 'You have already asked for leave on some of those days.'); r = { ...base, kind: 'leave', from, to, type };
    } else if (input?.kind === 'claim' || input?.kind === 'giveback') { const id = String(input.assignmentId ?? ''), wk = this.sr.mine(tenant, p.id, input.start);
      const item = input.kind === 'claim' ? wk.open.find(o => o.id === id) : wk.shifts.find(s => s.id === id); if (!item) throw new HttpError(409, input.kind === 'claim' ? 'That open shift has been taken or removed.' : 'That shift is no longer on your roster.');
      if (mine.some(x => x.kind === input.kind && x.assignmentId === id)) throw new HttpError(409, 'You have already asked for that.'); r = { ...base, kind: input.kind, start: wk.start, assignmentId: id, date: item.date, shift: `${item.shift} ${item.start} to ${item.end}` };
    } else throw new HttpError(400, 'unknown request');
    list.push(r); this.keep(tenant, list); this.store.audit(tenant, 'self-service', 'me.ask', { personId: p.id, kind: r.kind }); return r;
  }
  withdraw(tenant: string, p: Person, id: unknown): MeRequest { const list = this.all(tenant), r = list.find(x => x.id === String(id ?? '') && x.personId === p.id); if (!r || r.state !== 'pending') throw new HttpError(409, 'That request has already been answered.');
    r.state = 'withdrawn'; r.decidedAt = new Date().toISOString(); this.keep(tenant, list); return r; }
  acknowledge(tenant: string, p: Person, start: unknown, now = Date.now()) { const r = this.sr.ack(tenant, p.id, start, now); this.store.audit(tenant, 'self-service', 'me.ack', { personId: p.id, version: r.version }); return r; }

  // ---- the planner's side
  /** Requests for a planner, waiting ones first. `keep` limits them to the people a user may see. */
  requests(tenant: string, keep?: (personId: string) => boolean) { const names = new Map(this.store.listPeople(tenant).map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
    return this.all(tenant).filter(r => !keep || keep(r.personId)).map(r => ({ ...r, person: names.get(r.personId) ?? 'No longer on file', leave: r.type ? LEAVE_TYPES[r.type] ?? 'Leave' : undefined })).sort((a, b) => (a.state === 'pending' ? 0 : 1) - (b.state === 'pending' ? 0 : 1) || (a.at < b.at ? 1 : -1)).slice(0, 300); }
  /** Approve or decline. Approving a claim or a give-back makes a pending change on the roster for the planner to publish; approving leave records it. The employee is told either way. */
  async decide(tenant: string, input: any, actor: string, keep?: (personId: string) => boolean, now = Date.now()): Promise<MeRequest> {
    const list = this.all(tenant), r = list.find(x => x.id === String(input?.id ?? '')); if (!r || (keep && !keep(r.personId))) throw new HttpError(404, 'that request is no longer on file'); if (r.state !== 'pending') throw new HttpError(409, 'that request has already been answered');
    const approve = input?.approve === true, reason = input?.reason ? String(input.reason).trim().slice(0, 200) : undefined; if (!approve && !reason) throw new HttpError(400, 'say why, so the person knows');
    if (approve) {
      if (r.kind === 'leave') this.sr.addTimeOff(tenant, { personId: r.personId, from: r.from, to: r.to, kind: 'leave', type: r.type, note: r.note ? `Requested: ${r.note}` : 'Requested by the employee' }, actor, undefined, now);
      else if (r.kind === 'claim') this.sr.claimOpen(tenant, r.start, r.assignmentId!, r.personId, actor);
      else { const live = this.sr.liveShift(tenant, r.start, r.assignmentId!); if (!live || live.personId !== r.personId) throw new HttpError(409, 'that shift has changed since it was asked: decline the request, and the person can ask again');
        this.sr.assign(tenant, { id: live.id, date: live.date, personId: null, shiftId: live.shiftId, places: 1 }, actor); }   // the shift becomes an open one, to be published
    }
    r.state = approve ? 'approved' : 'declined'; r.decidedBy = actor; r.decidedAt = new Date(now).toISOString(); if (reason) r.reason = reason; this.keep(tenant, list); this.store.audit(tenant, actor, 'me.decide', { personId: r.personId, kind: r.kind, approved: approve });
    const p = this.store.getPerson(tenant, r.personId), what = r.kind === 'leave' ? `leave from ${r.from} to ${r.to}` : r.kind === 'claim' ? `the open shift on ${r.date} (${r.shift})` : `giving back your shift on ${r.date} (${r.shift})`;
    if (p) { try { await this.send(tenant, p, approve ? 'Your request was approved' : 'Your request was declined', approve ? `Your request for ${what} was approved.${r.kind === 'leave' ? '' : ' It shows on your roster once the roster is published.'}` : `Your request for ${what} was declined: ${reason}`); } catch { /* the decision stands */ } }
    return r;
  }
}
