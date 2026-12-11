import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Person, PersonKind } from './types.ts';
import { AccessService, HttpError } from './service.ts';

export type VisitStatus = 'invited' | 'checked_in' | 'checked_out' | 'cancelled' | 'denied' | 'expired';

export interface Visit {
  id: string; tenantId: string; personId?: string; kind: Extract<PersonKind, 'visitor' | 'contractor'>;
  // snapshot of who/why, so the record survives deletion of the person (and can be anonymised later)
  visitorName: string; company?: string; hostPersonId: string; hostName: string; purpose: string;
  expectedFrom: string; expectedTo: string; status: VisitStatus;
  checkedInAt?: string; checkedOutAt?: string; denyReason?: string; overstay?: boolean; anonymisedAt?: string;
}

export interface InviteInput {
  firstName: string; lastName: string; kind?: 'visitor' | 'contractor'; company?: string; email?: string; phone?: string;
  idNumber?: string; hostPersonId: string; purpose: string; expectedFrom: string; expectedTo: string;
  permits?: { type: string; expiresAt: string }[];
}

const MAX_VISIT_MS = 14 * 86_400_000;
const EARLY_GRACE_MS = 30 * 60_000;
const isoOk = (s: unknown): s is string => typeof s === 'string' && !Number.isNaN(Date.parse(s));
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** Visitor and contractor lifecycle on top of the core: invite, check in/out, QR pass, blacklist, permits, retention. */
export class VisitService {
  private svc: AccessService;
  private key: Buffer;
  /** Set by the alert service so that visitor arrivals and overstays can be emailed. */
  onNotify?: (tenant: string, n: { kind: string; toEmail?: string; message: string }) => void;
  constructor(svc: AccessService, secretKey: string) {
    if (!secretKey || secretKey.length < 16) throw new Error('visit service needs a secret key of at least 16 characters');
    this.svc = svc; this.key = Buffer.from(secretKey);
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
  private notify(tenant: string, kind: string, to: Person | undefined, message: string, visitId: string) {
    this.svc.store.addNotification(tenant, { at: new Date().toISOString(), kind, visitId, toPersonId: to?.id, toEmail: to?.email, message, status: 'pending' });
    try { this.onNotify?.(tenant, { kind, toEmail: to?.email, message }); } catch { /* an alert problem must never stop a check-in */ }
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
    const host = this.svc.store.getPerson(tenant, input.hostPersonId);
    if (!host || host.status !== 'active') throw new HttpError(400, 'host must be an active person');
    const group = this.getVisitorGroup(tenant);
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
      hostPersonId: host.id, hostName: `${host.firstName} ${host.lastName}`, purpose: input.purpose.trim(),
      expectedFrom: input.expectedFrom, expectedTo: input.expectedTo, status: 'invited',
    };
    this.svc.store.saveVisit(tenant, visit);
    this.svc.store.audit(tenant, actor, 'visit.invite', { id: visit.id, kind });
    const pass = this.makePass(tenant, visit);
    this.notify(tenant, 'invite', person.email ? person : host, `Visit for ${visit.visitorName} on ${input.expectedFrom}`, visit.id);
    return { visit, pass };
  }

  checkIn(tenant: string, visitId: string, opts: { cardNumber?: string } = {}, actor = 'system', now = Date.now()): Visit {
    const v = this.svc.store.getVisit(tenant, visitId) as Visit | undefined;
    if (!v) throw new HttpError(404, 'visit not found');
    if (v.status !== 'invited') throw new HttpError(409, `visit is ${v.status}`);
    if (now < Date.parse(v.expectedFrom) - EARLY_GRACE_MS) throw new HttpError(409, 'too early for this visit');
    if (now > Date.parse(v.expectedTo)) { this.setStatus(tenant, v, 'expired'); throw new HttpError(409, 'visit window has passed'); }
    const person = v.personId ? this.svc.store.getPerson(tenant, v.personId) : undefined;
    if (!person) throw new HttpError(409, 'visitor record no longer exists');
    const deny = (reason: string): never => { this.setStatus(tenant, v, 'denied', reason); this.svc.store.audit(tenant, actor, 'visit.denied', { id: v.id, reason }); throw new HttpError(403, `check-in denied: ${reason}`); };
    if (person.status === 'blacklist' || (person.idHash && this.svc.store.blacklisted(tenant, person.idHash))) deny('blacklisted');
    const expired = (person.permits ?? []).find(pm => Date.parse(pm.expiresAt) < now);
    if (expired) deny(`permit "${expired.type}" has expired`);

    this.svc.savePerson(tenant, { ...person, status: 'active' }, actor);
    this.svc.addCredential(tenant, person.id, { type: 'qr', value: this.makePass(tenant, v), validTo: v.expectedTo }, actor);
    if (opts.cardNumber) this.svc.addCredential(tenant, person.id, { type: 'card', value: String(opts.cardNumber), validTo: v.expectedTo }, actor);
    v.status = 'checked_in'; v.checkedInAt = new Date(now).toISOString();
    this.svc.store.saveVisit(tenant, v);
    this.svc.store.audit(tenant, actor, 'visit.checkin', { id: v.id });
    this.notify(tenant, 'arrived', this.svc.store.getPerson(tenant, v.hostPersonId), `${v.visitorName} has arrived`, v.id);
    return v;
  }

  checkOut(tenant: string, visitId: string, actor = 'system', now = Date.now()): Visit {
    const v = this.svc.store.getVisit(tenant, visitId) as Visit | undefined;
    if (!v) throw new HttpError(404, 'visit not found');
    if (v.status !== 'checked_in') throw new HttpError(409, `visit is ${v.status}`);
    v.checkedOutAt = new Date(now).toISOString();
    this.setStatus(tenant, v, 'checked_out');
    this.svc.store.audit(tenant, actor, 'visit.checkout', { id: v.id });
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
      else if (v.status === 'checked_in') { v.overstay = true; this.setStatus(tenant, v, 'expired'); n++; this.notify(tenant, 'overstay', this.svc.store.getPerson(tenant, v.hostPersonId), `${v.visitorName} did not check out`, v.id); }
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
