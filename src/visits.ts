import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AccessEvent, Person, PersonKind } from './types.ts';
import { siteOffset } from './reports.ts';
import { AccessService, HttpError } from './service.ts';

export type VisitStatus = 'invited' | 'checked_in' | 'checked_out' | 'cancelled' | 'denied' | 'expired';

export interface Visit {
  id: string; tenantId: string; personId?: string; kind: Extract<PersonKind, 'visitor' | 'contractor'>;
  // snapshot of who/why, so the record survives deletion of the person (and can be anonymised later)
  visitorName: string; company?: string; hostPersonId: string; hostName: string; purpose: string;
  expectedFrom: string; expectedTo: string; status: VisitStatus;
  checkedInAt?: string; checkedOutAt?: string; denyReason?: string; overstay?: boolean; anonymisedAt?: string;
  /** The access group the visitor was given: the host's own group for visitors, or the account's standard one. */
  accessGroupId?: string;
  /** How many door notices the host has been sent for this visit. */
  notices?: number;
  /** Pre-registration by the visitor before arriving: when, what they accepted, and their vehicle if asked. */
  prereg?: { at: string; termsAt?: string; inductionAt?: string; /** Which wording of the induction, and the score. */ inductionV?: string; score?: number; /** An earlier induction that still counted. */ inductionFrom?: string; vehicle?: string; /** The number in the visitor's QR code. */ qr?: string };
  /** Where the meeting is: the room, building and floor, for a visit booked from a room booking. */
  place?: string;
}

export interface InviteInput {
  firstName: string; lastName: string; kind?: 'visitor' | 'contractor'; company?: string; email?: string; phone?: string;
  idNumber?: string; /** The host, by record… */ hostPersonId?: string; /** …or by their 4-digit host ID. */ hostPin?: string; purpose: string; expectedFrom: string; expectedTo: string;
  permits?: { type: string; expiresAt: string }[];
}

const MAX_VISIT_MS = 14 * 86_400_000;
/** A host is told about at most this many door movements per visit, so a busy day cannot bury their inbox. */
const MAX_DOOR_NOTICES = 50, FRESH_MS = 15 * 60_000, MAX_PER_HOUR = 100;
export interface HostNotices { /** Check-in, check-out and overstay at reception. */ reception: boolean; /** Every door the visitor enters or leaves by. */ doors: boolean }
const listening = new WeakSet<AccessService>();
const EARLY_GRACE_MS = 30 * 60_000;
const isoOk = (s: unknown): s is string => typeof s === 'string' && !Number.isNaN(Date.parse(s));
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** Visitor and contractor lifecycle on top of the core: invite, check in/out, QR pass, blacklist, permits, retention. */
export class VisitService {
  private svc: AccessService;
  private key: Buffer;
  /** Set by the alert service so that visitor arrivals and overstays can be emailed. */
  onNotify?: (tenant: string, n: { kind: string; toEmail?: string; message: string }) => void;
  /** Something a visitor must do before check-in (pre-registration). Returns why not, or nothing. */ gate?: (tenant: string, v: Visit) => string | undefined;
  /** A number to give the terminals as this visitor's card when none is handed over (their QR code). */ cardFor?: (tenant: string, v: Visit) => string | undefined;
  /** Told when a visit is booked. */ onInvite?: (tenant: string, v: Visit, email?: string) => void;
  constructor(svc: AccessService, secretKey: string) {
    if (!secretKey || secretKey.length < 16) throw new Error('visit service needs a secret key of at least 16 characters');
    this.svc = svc; this.key = Buffer.from(secretKey);
    // door events of checked-in visitors go to their host; one listener per service, however many of these are made
    if (!listening.has(svc)) { listening.add(svc); svc.subscribe((tenant, e) => { try { this.onDoor(tenant, e); } catch (err) { console.error('host notice error', err); } }); }
  }
  /** Set at start-up when WhatsApp notices are available: queues one for the host and says what happened, or returns undefined when WhatsApp is not in use. */
  whatsapp?: (tenant: string, host: Person, kind: 'arrived' | 'left' | 'overstay' | 'door', params: string[], now: number) => string | undefined;
  /** The same notices by Telegram, to hosts who have linked it. */
  telegram?: (tenant: string, host: Person, kind: 'arrived' | 'left' | 'overstay' | 'door', params: string[], now: number) => string | undefined;
  /** Set at start-up: whether the account has a mail server. Without one, notices are recorded but cannot be sent. */
  mailReady?: (tenant: string) => boolean;

  // ---- hosts
  /** Everyone who may host visitors right now, with the access group their visitors get. */
  hosts(tenant: string) {
    const groups = new Map(this.svc.store.listGroups(tenant).map(g => [g.id, g.name])), std = this.getVisitorGroup(tenant);
    return this.svc.store.listPeople(tenant).filter(p => p.canHost && p.status === 'active' && p.kind !== 'visitor').map(p => {
      const g = p.hostGroupId && groups.has(p.hostGroupId) ? p.hostGroupId : std;
      return { id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), hostPin: p.hostPin, department: p.department, company: p.company, groupId: g, groupName: g ? groups.get(g) : undefined, ownGroup: g === p.hostGroupId };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }
  hostNotices(tenant: string): HostNotices {
    try { const v = JSON.parse(this.svc.store.getSetting(tenant, 'visitors.hostNotices') ?? '{}'); return { reception: v.reception !== false, doors: v.doors !== false }; } catch { return { reception: true, doors: true }; }
  }
  setHostNotices(tenant: string, input: any, actor = 'system'): HostNotices {
    if (typeof input?.reception !== 'boolean' || typeof input?.doors !== 'boolean') throw new HttpError(400, 'reception and doors must each be true or false');
    const v = { reception: input.reception, doors: input.doors };
    this.svc.store.setSetting(tenant, 'visitors.hostNotices', JSON.stringify(v)); this.svc.store.audit(tenant, actor, 'settings.hostNotices', v); return v;
  }
  when(tenant: string, iso: string) { return new Date(Date.parse(iso) + siteOffset(this.svc.store, tenant) * 60_000).toISOString().slice(11, 16); }
  /** Email the host of a visit, and keep a record of it whether or not it could be sent. Returns true when an email was queued. */
  private tellHost(tenant: string, v: Visit, kind: string, message: string, now: number, wa?: string[]): boolean {
    const host = this.svc.store.getPerson(tenant, v.hostPersonId);
    const hourAgo = new Date(now - 3_600_000).toISOString();
    const why = !host ? 'the host is no longer on file' : !host.email ? 'the host has no email address' : this.mailReady && !this.mailReady(tenant) ? 'no mail server is set up (Settings)'
      : this.svc.store.emailsSince(tenant, hourAgo) >= MAX_PER_HOUR ? 'the hourly email limit was reached' : undefined;
    // WhatsApp beside the email, where the account uses it and the host agreed
    let viaWa: string | undefined; try { viaWa = host && wa ? this.whatsapp?.(tenant, host, kind as any, wa, now) : undefined; } catch (err) { console.error('whatsapp notice error', err); }
    let viaTg: string | undefined; try { viaTg = host && wa ? this.telegram?.(tenant, host, kind as any, wa, now) : undefined; } catch (err) { console.error('telegram notice error', err); }
    this.svc.store.addNotification(tenant, { at: new Date(now).toISOString(), kind, visitId: v.id, toPersonId: host?.id, toEmail: host?.email, message, status: (why ? `not sent: ${why}` : 'emailed') + (viaWa ? `; WhatsApp ${viaWa}` : '') + (viaTg ? `; Telegram ${viaTg}` : '') });
    if (why) return false;
    this.svc.store.queueEmail(tenant, { to: [host!.email!], subject: message, text: `${message}\n\nVisit: ${v.visitorName}${v.company ? ` (${v.company})` : ''}, ${v.purpose}.\n\n--\nYou receive this because you are the host of this visit in TracRegisterOne.`, rule: 'Host notice', at: new Date(now).toISOString() }, now);
    return true;
  }
  /** A door event came in. If it is a visitor who is checked in, their host hears where they went. */
  private onDoor(tenant: string, e: AccessEvent, now = Date.now()) {
    if (e.type !== 'access_granted' || !e.userId || now - Date.parse(e.time) > FRESH_MS) return;   // not a backlog a terminal sends after being offline
    const p = this.svc.store.getPerson(tenant, e.userId); if (!p || p.kind === 'employee') return;
    if (!this.hostNotices(tenant).doors) return;
    const v = (this.svc.store.listVisits(tenant) as Visit[]).find(x => x.personId === e.userId && x.status === 'checked_in');
    if (!v || (v.checkedInAt && e.time < v.checkedInAt) || (v.notices ?? 0) >= MAX_DOOR_NOTICES) return;
    const dev = this.svc.store.listDevices(tenant).find(d => d.id === e.deviceId), did = e.direction === 'in' ? 'entered at' : e.direction === 'out' ? 'left by' : 'passed';
    v.notices = (v.notices ?? 0) + 1; this.svc.store.saveVisit(tenant, v);
    this.tellHost(tenant, v, 'door', `Your visitor ${v.visitorName} ${did} ${dev?.name ?? e.deviceId}${e.areaId ? ` (${e.areaId})` : ''} at ${this.when(tenant, e.time)}`
      + (v.notices === MAX_DOOR_NOTICES ? '. This is the last door notice for this visit' : ''), now, [v.visitorName, `${did} ${dev?.name ?? e.deviceId}${e.areaId ? ` (${e.areaId})` : ''}`, this.when(tenant, e.time)]);
  }

  private mac(domain: string, data: string) { return createHmac('sha256', this.key).update(domain + ':' + data).digest(); }
  private normId(id: string) { return id.toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  idHash(tenant: string, idNumber: string) { return this.mac('id', tenant + ':' + this.normId(idNumber)).toString('hex'); }

  // ---- settings
  setVisitorGroup(tenant: string, groupId: string, actor = 'system') {
    if (!this.svc.store.listGroups(tenant).some(g => g.id === groupId)) throw new HttpError(400, 'unknown access group');
    this.svc.store.setSetting(tenant, 'visitorGroupId', groupId);
    this.svc.store.audit(tenant, actor, 'settings.visitorGroup', { groupId });
  }
  getVisitorGroup(tenant: string) { return this.svc.store.getSetting(tenant, 'visitorGroupId'); }

  // ---- QR pass: signed, expiring, carries no personal data
  makePass(tenant: string, visit: Visit): string {
    const payload = b64u(JSON.stringify({ v: visit.id, t: tenant, e: Date.parse(visit.expectedTo) }));
    return `${payload}.${b64u(this.mac('pass', payload))}`;
  }
  verifyPass(token: string, now = Date.now()): { valid: boolean; reason?: string; visit?: Visit; tenant?: string } {
    const [payload, sig] = String(token ?? '').split('.');
    if (!payload || !sig) return { valid: false, reason: 'malformed' };
    const want = this.mac('pass', payload), got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return { valid: false, reason: 'bad signature' };
    let p: { v: string; t: string; e: number };
    try { p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return { valid: false, reason: 'malformed' }; }
    if (p.e < now) return { valid: false, reason: 'expired' };
    const visit = this.svc.store.getVisit(p.t, p.v) as Visit | undefined;
    if (!visit) return { valid: false, reason: 'unknown visit' };
    if (visit.status !== 'invited' && visit.status !== 'checked_in') return { valid: false, reason: visit.status, visit, tenant: p.t };
    if (now < Date.parse(visit.expectedFrom) - EARLY_GRACE_MS) return { valid: false, reason: 'too early', visit, tenant: p.t };
    return { valid: true, visit, tenant: p.t };
  }

  // ---- blacklist
  addBlacklist(tenant: string, idNumber: string, reason: string, actor = 'system') {
    const norm = this.normId(String(idNumber ?? ''));
    if (norm.length < 5) throw new HttpError(400, 'idNumber looks too short');
    const hash = this.idHash(tenant, norm);
    const entry = { id: randomUUID(), hash, idLast4: norm.slice(-4), reason: String(reason ?? '').slice(0, 200), addedAt: new Date().toISOString() };
    this.svc.store.addBlacklist(tenant, entry);
    this.svc.store.audit(tenant, actor, 'blacklist.add', { id: entry.id, idLast4: entry.idLast4 });
    // anyone already on file with this ID is blocked now
    for (const p of this.svc.store.listPeople(tenant))
      if (p.idHash === hash) this.svc.savePerson(tenant, { ...p, status: 'blacklist' }, actor);
    for (const v of this.svc.store.listVisits(tenant) as Visit[]) {
      const p = v.personId ? this.svc.store.getPerson(tenant, v.personId) : undefined;
      if (p?.idHash === hash && (v.status === 'invited' || v.status === 'checked_in')) this.setStatus(tenant, v, 'denied', 'blacklisted');
    }
    return { id: entry.id, idLast4: entry.idLast4 };
  }
  removeBlacklist(tenant: string, id: string, actor = 'system') {
    if (!this.svc.store.removeBlacklist(tenant, id)) throw new HttpError(404, 'entry not found');
    this.svc.store.audit(tenant, actor, 'blacklist.remove', { id });
  }

  // ---- notifications (recorded now; delivery by email/SMS is a later integration)
  private notify(tenant: string, kind: string, to: Person | undefined, message: string, visitId: string, now = Date.now(), wa?: string[]) {
    // what happens at reception goes straight to the host, unless the account switched that off
    let direct = false;
    const v = kind === 'invite' ? undefined : this.svc.store.getVisit(tenant, visitId) as Visit | undefined;
    try { if (v && this.hostNotices(tenant).reception) { this.tellHost(tenant, v, kind, message, now, wa); direct = true; } } catch (err) { console.error('host notice error', err); }
    if (!direct) this.svc.store.addNotification(tenant, { at: new Date(now).toISOString(), kind, visitId, toPersonId: to?.id, toEmail: to?.email, message, status: kind === 'invite' ? 'recorded' : 'not sent: host notices are switched off' });
    // alert rules (Settings) can copy others in; the host is not emailed a second time by them
    try { this.onNotify?.(tenant, { kind, toEmail: direct ? undefined : to?.email, message }); } catch { /* an alert problem must never stop a check-in */ }
  }

  private setStatus(tenant: string, v: Visit, status: VisitStatus, denyReason?: string) {
    v.status = status; if (denyReason) v.denyReason = denyReason;
    this.svc.store.saveVisit(tenant, v);
    // a denied/ended visit must not leave live access behind
    if (v.personId && status !== 'checked_in') this.endAccess(tenant, v.personId);
  }
  private endAccess(tenant: string, personId: string) {
    const p = this.svc.store.getPerson(tenant, personId);
    if (!p) return;
    for (const c of this.svc.store.credentialsOf(tenant, personId)) if (!c.revokedAt) this.svc.revokeCredential(tenant, personId, c.id, 'visits');
    if (p.status !== 'blacklist') this.svc.savePerson(tenant, { ...p, status: 'inactive' }, 'visits');
  }

  // ---- lifecycle
  invite(tenant: string, input: InviteInput, actor = 'system', now = Date.now()): { visit: Visit; pass: string } {
    for (const k of ['firstName', 'lastName', 'purpose'] as const) if (typeof input[k] !== 'string' || !input[k].trim()) throw new HttpError(400, `${k} required`);
    if (!isoOk(input.expectedFrom) || !isoOk(input.expectedTo)) throw new HttpError(400, 'expectedFrom and expectedTo must be ISO dates');
    const from = Date.parse(input.expectedFrom), to = Date.parse(input.expectedTo);
    if (to <= from) throw new HttpError(400, 'visit must end after it starts');
    if (to - from > MAX_VISIT_MS) throw new HttpError(400, 'visits longer than 14 days are not allowed; create another visit');
    if (to < now) throw new HttpError(400, 'visit window is already over');
    const kind = input.kind ?? 'visitor';
    if (kind !== 'visitor' && kind !== 'contractor') throw new HttpError(400, 'kind must be visitor or contractor');
    // every visit has a host, and only someone given the right to host can be one
    const pin = input.hostPin === undefined || input.hostPin === null || input.hostPin === '' ? undefined : String(input.hostPin);
    if (!pin && !input.hostPersonId) throw new HttpError(400, 'choose the host this visitor is coming to see');
    const host = pin ? this.svc.store.listPeople(tenant).find(p => p.canHost && p.hostPin === pin) : this.svc.store.getPerson(tenant, String(input.hostPersonId));
    if (!host) throw new HttpError(400, pin ? `no host has the host ID ${pin.slice(0, 8)}` : 'the host was not found');
    if (pin && input.hostPersonId && input.hostPersonId !== host.id) throw new HttpError(400, 'the host ID belongs to a different person than the host chosen');
    const hostName = `${host.firstName} ${host.lastName}`.trim();
    if (host.kind === 'visitor' || !host.canHost) throw new HttpError(400, `${hostName} may not host visitors. Tick "May host visitors" on their record under People first.`);
    if (host.status !== 'active') throw new HttpError(400, `${hostName} is not active, so cannot host a visitor`);
    // the visitor gets the host's own access group for visitors, or the account's standard visitor group
    const group = host.hostGroupId && this.svc.store.listGroups(tenant).some(g => g.id === host.hostGroupId) ? host.hostGroupId : this.getVisitorGroup(tenant);
    if (!group) throw new HttpError(409, 'set the visitor access group first, otherwise visitors would get no (or wrong) access');
    const norm = input.idNumber ? this.normId(input.idNumber) : '';
    const idHash = norm ? this.idHash(tenant, norm) : undefined;
    if (idHash && this.svc.store.blacklisted(tenant, idHash)) {
      this.svc.store.audit(tenant, actor, 'visit.blocked', { reason: 'blacklisted', idLast4: norm.slice(-4) });
      throw new HttpError(403, 'this person is on the blacklist');
    }
    for (const pm of input.permits ?? []) if (typeof pm?.type !== 'string' || !isoOk(pm?.expiresAt)) throw new HttpError(400, 'permits need a type and an ISO expiresAt');

    const person = this.svc.savePerson(tenant, {
      firstName: input.firstName.trim(), lastName: input.lastName.trim(), kind, status: 'inactive', // no access until check-in
      accessGroupIds: [group], activeFrom: input.expectedFrom, expiresAt: input.expectedTo,
      company: input.company, email: input.email, phone: input.phone, idHash, idLast4: norm ? norm.slice(-4) : undefined, permits: input.permits,
    }, actor);
    const visit: Visit = {
      id: randomUUID(), tenantId: tenant, personId: person.id, kind, visitorName: `${person.firstName} ${person.lastName}`, company: input.company,
      hostPersonId: host.id, hostName, purpose: input.purpose.trim(), accessGroupId: group,
      expectedFrom: input.expectedFrom, expectedTo: input.expectedTo, status: 'invited',
    };
    this.svc.store.saveVisit(tenant, visit);
    this.svc.store.audit(tenant, actor, 'visit.invite', { id: visit.id, kind });
    const pass = this.makePass(tenant, visit);
    this.notify(tenant, 'invite', person.email ? person : host, `Visit for ${visit.visitorName} on ${input.expectedFrom}`, visit.id);
    try { this.onInvite?.(tenant, visit, person.email); } catch (err) { console.error('visit invitation hook error', err); }
    return { visit, pass };
  }

  checkIn(tenant: string, visitId: string, opts: { cardNumber?: string; /** How long before the visit check-in is allowed, when it is not the usual 30 minutes. */ earlyMs?: number } = {}, actor = 'system', now = Date.now()): Visit {
    const v = this.svc.store.getVisit(tenant, visitId) as Visit | undefined;
    if (!v) throw new HttpError(404, 'visit not found');
    if (v.status !== 'invited') throw new HttpError(409, `visit is ${v.status}`);
    if (now < Date.parse(v.expectedFrom) - (opts.earlyMs ?? EARLY_GRACE_MS)) throw new HttpError(409, 'too early for this visit');
    if (now > Date.parse(v.expectedTo)) { this.setStatus(tenant, v, 'expired'); throw new HttpError(409, 'visit window has passed'); }
    const person = v.personId ? this.svc.store.getPerson(tenant, v.personId) : undefined;
    if (!person) throw new HttpError(409, 'visitor record no longer exists');
    const wait = this.gate?.(tenant, v); if (wait) throw new HttpError(409, wait);                       // something the visitor must do first: the visit stays open
    const deny = (reason: string): never => { this.setStatus(tenant, v, 'denied', reason); this.svc.store.audit(tenant, actor, 'visit.denied', { id: v.id, reason }); throw new HttpError(403, `check-in denied: ${reason}`); };
    if (person.status === 'blacklist' || (person.idHash && this.svc.store.blacklisted(tenant, person.idHash))) deny('blacklisted');
    const expired = (person.permits ?? []).find(pm => Date.parse(pm.expiresAt) < now);
    if (expired) deny(`permit "${expired.type}" has expired`);

    // checked in early (reception, or the visitor's own selfie): access starts now, not at the booked time, or the terminal would still turn them away
    const early = !!person.activeFrom && now < Date.parse(person.activeFrom);
    this.svc.savePerson(tenant, { ...person, status: 'active', activeFrom: early ? new Date(now).toISOString() : person.activeFrom }, actor);
    this.svc.addCredential(tenant, person.id, { type: 'qr', value: this.makePass(tenant, v), validTo: v.expectedTo }, actor);
    const card = opts.cardNumber ?? this.cardFor?.(tenant, v);                                          // a card handed over at reception, or the number in the visitor's own QR code
    if (card) this.svc.addCredential(tenant, person.id, { type: 'card', value: String(card), validTo: v.expectedTo }, actor);
    v.status = 'checked_in'; v.checkedInAt = new Date(now).toISOString();
    this.svc.store.saveVisit(tenant, v);
    this.svc.store.audit(tenant, actor, 'visit.checkin', { id: v.id });
    this.notify(tenant, 'arrived', this.svc.store.getPerson(tenant, v.hostPersonId), `Your visitor ${v.visitorName} has arrived and checked in at ${this.when(tenant, v.checkedInAt!)}`, v.id, now, [v.visitorName, this.when(tenant, v.checkedInAt!)]);
    return v;
  }

  checkOut(tenant: string, visitId: string, actor = 'system', now = Date.now()): Visit {
    const v = this.svc.store.getVisit(tenant, visitId) as Visit | undefined;
    if (!v) throw new HttpError(404, 'visit not found');
    if (v.status !== 'checked_in') throw new HttpError(409, `visit is ${v.status}`);
    v.checkedOutAt = new Date(now).toISOString();
    this.setStatus(tenant, v, 'checked_out');
    this.svc.store.audit(tenant, actor, 'visit.checkout', { id: v.id });
    this.notify(tenant, 'left', this.svc.store.getPerson(tenant, v.hostPersonId), `Your visitor ${v.visitorName} checked out at ${this.when(tenant, v.checkedOutAt!)}`, v.id, now, [v.visitorName, this.when(tenant, v.checkedOutAt!)]);
    return v;
  }

  cancel(tenant: string, visitId: string, actor = 'system'): Visit {
    const v = this.svc.store.getVisit(tenant, visitId) as Visit | undefined;
    if (!v) throw new HttpError(404, 'visit not found');
    if (v.status !== 'invited') throw new HttpError(409, `visit is ${v.status}`);
    this.setStatus(tenant, v, 'cancelled');
    this.svc.store.audit(tenant, actor, 'visit.cancel', { id: v.id });
    return v;
  }

  /** Run periodically. Ends access for anything past its window and flags visitors who never checked out. */
  expire(tenant: string, now = Date.now()): number {
    let n = 0;
    for (const v of this.svc.store.listVisits(tenant) as Visit[]) {
      if (Date.parse(v.expectedTo) >= now) continue;
      if (v.status === 'invited') { this.setStatus(tenant, v, 'expired'); n++; }
      else if (v.status === 'checked_in') { v.overstay = true; this.setStatus(tenant, v, 'expired'); n++; this.notify(tenant, 'overstay', this.svc.store.getPerson(tenant, v.hostPersonId), `Your visitor ${v.visitorName} did not check out by the end of the visit`, v.id, now, [v.visitorName]); }
    }
    return n;
  }

  list(tenant: string, status?: string): Visit[] {
    return (this.svc.store.listVisits(tenant) as Visit[]).filter(v => !status || v.status === status).sort((a, b) => b.expectedFrom.localeCompare(a.expectedFrom));
  }

  /** Contractor permits/licences expiring within `days`. Supports the document-expiry alerts in the spec. */
  permitsExpiring(tenant: string, days: number, now = Date.now()) {
    const limit = now + days * 86_400_000, out: { personId: string; name: string; type: string; expiresAt: string; expired: boolean }[] = [];
    for (const p of this.svc.store.listPeople(tenant))
      for (const pm of p.permits ?? []) if (Date.parse(pm.expiresAt) <= limit) out.push({ personId: p.id, name: `${p.firstName} ${p.lastName}`, type: pm.type, expiresAt: pm.expiresAt, expired: Date.parse(pm.expiresAt) < now });
    return out.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  }

  /**
   * POPIA retention: for visits that ended more than `olderThanDays` ago, delete the visitor's person record
   * (and with it their credentials and device entries) and strip personal details from the visit record.
   */
  purge(tenant: string, olderThanDays: number, actor = 'system', now = Date.now()): number {
    if (!Number.isFinite(olderThanDays) || olderThanDays < 1) throw new HttpError(400, 'olderThanDays must be at least 1');
    let n = 0;
    for (const v of this.svc.store.listVisits(tenant) as Visit[]) {
      if (v.anonymisedAt || v.status === 'invited' || v.status === 'checked_in') continue;
      if (Date.parse(v.expectedTo) > now - olderThanDays * 86_400_000) continue;
      if (v.personId && this.svc.store.getPerson(tenant, v.personId)) this.svc.deletePerson(tenant, v.personId, actor);
      Object.assign(v, { personId: undefined, visitorName: 'Anonymised', company: undefined, anonymisedAt: new Date(now).toISOString() });
      this.svc.store.saveVisit(tenant, v); n++;
    }
    this.svc.store.audit(tenant, actor, 'visit.purge', { olderThanDays, count: n });
    return n;
  }
}
