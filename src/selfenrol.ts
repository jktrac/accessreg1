// Self-enrolment of a face from the person's own phone.
//  1. A screen at reception shows a QR code that changes every few minutes. It proves the phone is at reception now.
//  2. The code opens a page on this server, with no sign-in. The person types the self-enrol code they were given.
//  3. The page takes a selfie with the phone's front camera and sends it here.
//  4. The photo becomes the person's face for the terminals, exactly as if reception had added it.
// The self-enrol code is for one person, works once, and runs out. Only its hash is kept.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { Visit, VisitService } from './visits.ts';

export interface EnrolSettings { enabled: boolean; /** How long one QR code is shown, in seconds. */ rotateSeconds: number; /** How long a self-enrol code works, in hours. */ codeHours: number; /** How many minutes before their visit starts a visitor may take their photo. */ visitorEarlyMinutes: number }
interface CodeRecord { hash: string; personId: string; issuedAt: string; issuedBy: string; expiresAt: string; usedAt?: string; tries: number }
export interface CodeView { personId: string; name: string; kind: string; issuedAt: string; issuedBy: string; expiresAt: string; usedAt?: string; state: 'waiting' | 'used' | 'expired' }
const DEFAULTS: EnrolSettings = { enabled: false, rotateSeconds: 300, codeHours: 72, visitorEarlyMinutes: 15 };
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';                    // no 0/O or 1/I: the code is read out and typed on a phone
const MAX_TRIES = 6, MAX_PHOTO = 700_000;
const enc = (t: string) => Buffer.from(t, 'utf8').toString('base64url'), dec = (t: string) => Buffer.from(t, 'base64url').toString('utf8');
/** A code as people type it: capitals and digits only, look-alikes mapped (0 is O, 1 is I, which are not used, so they become nothing valid). */
export const tidyCode = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export class SelfEnrolService {
  private svc: AccessService;
  /** Whether a client's licence has self-enrolment. Absent: always. */ licensed?: (tenant: string) => boolean;
  /** Visits, so that a visitor's selfie can check them in. */ visits?: VisitService;
  constructor(svc: AccessService) { this.svc = svc; }

  settings(tenant: string): EnrolSettings { try { return { ...DEFAULTS, ...JSON.parse(this.svc.store.getSetting(tenant, 'selfenrol.settings') ?? '{}') }; } catch { return { ...DEFAULTS }; } }
  setSettings(tenant: string, input: any, actor = 'system'): EnrolSettings {
    const rot = Number(input?.rotateSeconds), hrs = Number(input?.codeHours), early = Number(input?.visitorEarlyMinutes ?? this.settings(tenant).visitorEarlyMinutes);
    if (!Number.isInteger(rot) || rot < 30 || rot > 3600) throw new HttpError(400, 'the QR code changes every 30 seconds to 60 minutes');
    if (!Number.isInteger(hrs) || hrs < 1 || hrs > 720) throw new HttpError(400, 'a self-enrol code works for 1 hour to 30 days');
    if (!Number.isInteger(early) || early < 0 || early > 1440) throw new HttpError(400, 'visitors can take their photo 0 minutes to 24 hours before their visit');
    const v: EnrolSettings = { enabled: input?.enabled === true, rotateSeconds: rot, codeHours: hrs, visitorEarlyMinutes: early };
    this.svc.store.setSetting(tenant, 'selfenrol.settings', JSON.stringify(v)); this.svc.store.audit(tenant, actor, 'selfenrol.settings', v); return v;
  }
  private on(tenant: string): boolean { return this.settings(tenant).enabled && (!this.licensed || this.licensed(tenant)); }

  // ---- the QR code at reception
  private secret(tenant: string): string {
    let s = this.svc.store.getSecretSetting(tenant, 'selfenrol.secret');
    if (!s) { s = randomBytes(32).toString('base64url'); this.svc.store.setSecretSetting(tenant, 'selfenrol.secret', s); }
    return s;
  }
  private sign(tenant: string, slot: number): string { return createHmac('sha256', this.secret(tenant)).update(`enrol.${slot}`).digest('base64url').slice(0, 22); }
  /** What the QR code carries now, and how many seconds until it changes. */
  token(tenant: string, now = Date.now()): { token: string; changesIn: number; rotateSeconds: number } {
    if (!this.on(tenant)) throw new HttpError(409, 'Self-enrolment is switched off. Switch it on under Settings.');
    const rot = this.settings(tenant).rotateSeconds * 1000, slot = Math.floor(now / rot);
    return { token: `${enc(tenant)}.${slot.toString(36)}.${this.sign(tenant, slot)}`, changesIn: Math.ceil(((slot + 1) * rot - now) / 1000), rotateSeconds: rot / 1000 };
  }
  /** Which account a scanned token belongs to. The current code and the one before it are accepted, so nobody is caught by the change. */
  private tenantOf(token: unknown, now: number): string {
    const stale = new HttpError(410, 'This QR code is out of date. Scan the code on the screen at reception again.');
    const parts = String(token ?? '').split('.'); if (parts.length !== 3) throw stale;
    let tenant = ''; try { tenant = dec(parts[0]); } catch { throw stale; }
    if (!tenant || enc(tenant) !== parts[0] || !this.svc.store.tenants().includes(tenant) || !this.on(tenant)) throw stale;
    const slot = parseInt(parts[1], 36), cur = Math.floor(now / (this.settings(tenant).rotateSeconds * 1000));
    if (!Number.isInteger(slot) || (slot !== cur && slot !== cur - 1)) throw stale;
    const want = Buffer.from(this.sign(tenant, slot)), got = Buffer.from(parts[2]);
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw stale;
    return tenant;
  }

  // ---- self-enrol codes
  private codes(tenant: string): CodeRecord[] { try { return JSON.parse(this.svc.store.getSetting(tenant, 'selfenrol.codes') ?? '[]'); } catch { return []; } }
  private put(tenant: string, list: CodeRecord[], now: number) {                                   // used and expired codes are kept a week for the list, then dropped
    this.svc.store.setSetting(tenant, 'selfenrol.codes', JSON.stringify(list.filter(c => Date.parse(c.expiresAt) > now - 7 * 86_400_000 && (!c.usedAt || Date.parse(c.usedAt) > now - 7 * 86_400_000)).slice(-2000)));
  }
  private hash(tenant: string, code: string) { return createHash('sha256').update(`${tenant}\n${code}`).digest('hex'); }
  /** Give a person a code. A new code replaces one they have not used yet. The code is in the answer, once. */
  issue(tenant: string, personId: string, actor: string, now = Date.now()): { code: string; expiresAt: string; name: string } {
    if (!this.on(tenant)) throw new HttpError(409, 'Self-enrolment is switched off. Switch it on under Settings.');
    const p = this.svc.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    if (p.status === 'deleted' || p.status === 'blacklist') throw new HttpError(409, 'this person cannot enrol: they are deleted or on the block list');
    let raw = ''; for (let i = 0; i < 8; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
    const expiresAt = new Date(now + this.settings(tenant).codeHours * 3_600_000).toISOString();
    const rest = this.codes(tenant).filter(c => !(c.personId === personId && !c.usedAt));
    this.put(tenant, [...rest, { hash: this.hash(tenant, raw), personId, issuedAt: new Date(now).toISOString(), issuedBy: actor, expiresAt, tries: 0 }], now);
    this.svc.store.audit(tenant, actor, 'selfenrol.issue', { id: personId, expiresAt });
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt, name: `${p.firstName} ${p.lastName}`.trim() };
  }
  withdraw(tenant: string, personId: string, actor: string, now = Date.now()) {
    const all = this.codes(tenant), rest = all.filter(c => !(c.personId === personId && !c.usedAt)); if (rest.length === all.length) throw new HttpError(404, 'this person has no code waiting');
    this.put(tenant, rest, now); this.svc.store.audit(tenant, actor, 'selfenrol.withdraw', { id: personId });
  }
  list(tenant: string, keep?: (personId: string) => boolean, now = Date.now()): CodeView[] {
    return this.codes(tenant).filter(c => !keep || keep(c.personId)).map(c => { const p = this.svc.store.getPerson(tenant, c.personId);
      return { personId: c.personId, name: p ? `${p.firstName} ${p.lastName}`.trim() : '(removed)', kind: p?.kind ?? '', issuedAt: c.issuedAt, issuedBy: c.issuedBy, expiresAt: c.expiresAt, usedAt: c.usedAt,
        state: (c.usedAt ? 'used' : Date.parse(c.expiresAt) <= now || c.tries >= MAX_TRIES ? 'expired' : 'waiting') as CodeView['state'] }; }).sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  }
  private find(tenant: string, code: unknown, now: number): { all: CodeRecord[]; rec: CodeRecord } {
    const wrong = new HttpError(403, 'That code is not right, or it has already been used or has run out. Check it, or ask reception for a new one.');
    const tidy = tidyCode(code); if (tidy.length !== 8) throw wrong;
    const all = this.codes(tenant), rec = all.find(c => c.hash === this.hash(tenant, tidy));
    if (!rec || rec.usedAt || Date.parse(rec.expiresAt) <= now || rec.tries >= MAX_TRIES) throw wrong;
    return { all, rec };
  }

  // ---- visitors: the selfie is their check-in, and it is allowed only close to the visit
  /** The visit a visitor is here for. Refuses, in words for the visitor, when it is too early, over, or there is none. */
  private visitFor(tenant: string, personId: string, now: number): Visit {
    const mine = (this.svc.store.listVisits(tenant) as Visit[]).filter(v => v.personId === personId && (v.status === 'invited' || v.status === 'checked_in')).sort((a, b) => a.expectedFrom.localeCompare(b.expectedFrom));
    const v = mine.find(x => Date.parse(x.expectedTo) > now);
    if (!v) throw new HttpError(403, mine.length ? 'The time for your visit has passed. Please ask at reception.' : 'There is no visit booked for you. Please ask at reception.');
    const early = this.settings(tenant).visitorEarlyMinutes, opens = Date.parse(v.expectedFrom) - early * 60_000;
    if (v.status === 'invited' && now < opens) { const at = (iso: string) => this.visits ? this.visits.when(tenant, iso) : iso.slice(11, 16);
      throw new HttpError(425, `You are early. Your visit starts at ${at(v.expectedFrom)}. You can take your photo from ${at(new Date(opens).toISOString())}${early ? `, ${early} minutes before` : ''}. Scan the code at reception again then.`); }
    return v;
  }
  /** Someone here on a visit: every visitor, and a contractor who was booked in as a visit. A contractor on the staff list with no visit enrols like an employee. */
  private isGuest(tenant: string, p: { id: string; kind?: string }) { return p.kind === 'visitor' || (p.kind === 'contractor' && (this.svc.store.listVisits(tenant) as Visit[]).some(v => v.personId === p.id)); }

  // ---- what the phone does
  /** Step 2 on the phone: is this code good? Answers with the first name only, so the person can see it is theirs. */
  check(token: unknown, code: unknown, now = Date.now()): { firstName: string; hasFace: boolean } {
    const tenant = this.tenantOf(token, now), { rec } = this.find(tenant, code, now), p = this.svc.store.getPerson(tenant, rec.personId);
    if (!p || p.status === 'deleted' || p.status === 'blacklist') throw new HttpError(403, 'This code can no longer be used. Ask reception.');
    if (this.isGuest(tenant, p) && this.visits) this.visitFor(tenant, p.id, now);
    return { firstName: p.firstName, hasFace: this.svc.store.credentialsOf(tenant, p.id).some(c => c.type === 'face' && !c.revokedAt) };
  }
  /** Step 3 on the phone: the selfie. It replaces any face photo the person had, and the code is spent. */
  enrol(token: unknown, code: unknown, photo: unknown, now = Date.now()): { firstName: string; visitor: boolean; checkedIn: boolean; host?: string } {
    const tenant = this.tenantOf(token, now), { all, rec } = this.find(tenant, code, now), p = this.svc.store.getPerson(tenant, rec.personId);
    if (!p || p.status === 'deleted' || p.status === 'blacklist') throw new HttpError(403, 'This code can no longer be used. Ask reception.');
    const img = Buffer.from(String(photo ?? '').replace(/^data:image\/jpeg;base64,/, ''), 'base64');
    if (img.length < 5000 || img[0] !== 0xff || img[1] !== 0xd8 || img[2] !== 0xff) { rec.tries++; this.put(tenant, all, now); throw new HttpError(400, 'The photo did not arrive properly. Take it again.'); }
    if (img.length > MAX_PHOTO) throw new HttpError(413, 'The photo is too large. Take it again.');
    // A visitor's selfie is their check-in: from then on the terminals let them in, until the visit ends. Refused here, nothing is stored.
    let visit: Visit | undefined, checkedIn = false;
    if (this.isGuest(tenant, p) && this.visits) {
      visit = this.visitFor(tenant, p.id, now);
      if (visit.status === 'invited') { try { this.visits.checkIn(tenant, visit.id, { earlyMs: this.settings(tenant).visitorEarlyMinutes * 60_000 }, 'self-enrol', now); checkedIn = true; }
        catch (e) { rec.usedAt = new Date(now).toISOString(); this.put(tenant, all, now); this.svc.store.audit(tenant, 'self-enrol', 'selfenrol.refused', { id: p.id, reason: e instanceof Error ? e.message : String(e) }); throw new HttpError(403, 'You cannot be checked in from here. Please ask at reception.'); } }
      else checkedIn = true;
    }
    for (const old of this.svc.store.credentialsOf(tenant, p.id).filter(c => c.type === 'face' && !c.revokedAt)) this.svc.revokeCredential(tenant, p.id, old.id, 'self-enrol');
    this.svc.addCredential(tenant, p.id, { type: 'face', value: img.toString('base64'), format: 'jpeg' }, 'self-enrol');
    this.svc.setPhoto(tenant, p.id, img.toString('base64'), 'self-enrol');                     // and it is the photo on their record
    rec.usedAt = new Date(now).toISOString(); this.put(tenant, all, now);
    this.svc.store.audit(tenant, 'self-enrol', 'selfenrol.done', { id: p.id, bytes: img.length, visit: visit?.id });
    return { firstName: p.firstName, visitor: this.isGuest(tenant, p), checkedIn, host: visit?.hostName };
  }
}
