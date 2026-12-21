// Automatic suspension, planned suspension (leave) and the notices that go with them.
//
//  - A person with no granted transaction for N days is suspended.
//  - A person can be given planned periods (leave): suspended from the first day to the last, and active again after it.
//  - A card or other method that its holder has not used for N days is suspended; the person stays active.
//  - A suspended person, or a suspended card, that is used at a terminal sets off an email.
//  - Each automatic notice goes to the user accounts chosen for it.
//
// "No activity" counts from the latest of: the last granted transaction, the day the person or method was first seen by this
// feature, and the day it was last put back in use. So switching the feature on never suspends everyone at once.
import { randomUUID } from 'node:crypto';
import type { AccessEvent, Person, Credential } from './types.ts';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { EMAIL } from './mail.ts';
import { siteOffset } from './reports.ts';
import { accountEmails } from './schedules.ts';

export const NOTICES: Record<string, string> = {
  suspended_use: 'A suspended person, or a suspended card, is used at a terminal',
  inactive_people: 'People suspended automatically for no activity',
  unused_methods: 'Cards and other methods suspended automatically for no use',
  leave: 'Planned suspensions (leave) that start or end',
  blocklist_use: 'A person on the block list uses, or tries to use, a terminal',
  compliance: 'Certificates, medicals, inductions and permits that are due to expire or have expired',
  roster_access: 'An access change from the roster that was refused or has not reached a terminal',
};
/** The licence module each notice belongs to. */
export const NOTICE_MODULE: Record<string, string> = { suspended_use: 'lifecycle', inactive_people: 'lifecycle', unused_methods: 'lifecycle', leave: 'lifecycle', blocklist_use: 'blocklist', compliance: 'compliance', roster_access: 'shiftreg' };
export const METHODS: Record<string, string> = { card: 'Card', pin: 'PIN', face: 'Face', fingerprint: 'Fingerprint', qr: 'QR code' };
export interface LifecycleSettings {
  /** Suspend a person after this many days without a granted transaction. null: off. */ inactiveDays: number | null;
  /** Suspend a method its holder has not used for this many days. null: off. */ methodDays: number | null; /** Which methods that applies to. */ methods: string[];
  /** Notice -> the user accounts it is emailed to. */ notices: Record<string, string[]>;
}
export interface Period { id: string; from: string; to: string; reason?: string }
const DEFAULTS: LifecycleSettings = { inactiveDays: null, methodDays: null, methods: ['card'], notices: {} };
const DAY = 86_400_000, FRESH_MS = 15 * 60_000, QUIET_MS = 10 * 60_000, FULL_EVERY_MS = 3_600_000, DATE = /^\d{4}-\d\d-\d\d$/;
const nameOf = (p: Person) => `${p.firstName} ${p.lastName}`.trim() + (p.employeeNo ? ` (${p.employeeNo})` : '');

export class LifecycleService {
  private svc: AccessService; private lastFull = new Map<string, number>(); private lastNotice = new Map<string, number>();
  /** Set when licensing is on: says whether a module ('lifecycle', 'blocklist') is in the tenant's licence. */ licensed?: (tenant: string, module: string) => boolean;
  private has(tenant: string, module: string) { return !this.licensed || this.licensed(tenant, module); }
  /** Says whether a mail server is set up, for the settings screen. */ mailReady?: (tenant: string) => boolean;
  constructor(svc: AccessService) { this.svc = svc; svc.subscribe((t, e) => { try { this.onEvent(t, e); } catch (err) { console.error('lifecycle notice error', t, err); } }); }
  private get store() { return this.svc.store; }

  settings(tenant: string): LifecycleSettings { const raw = this.store.getSetting(tenant, 'lifecycle.settings'); return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS }; }
  setSettings(tenant: string, input: any, actor = 'system'): LifecycleSettings {
    const days = (v: any, what: string): number | null => { if (v === null || v === undefined || v === '') return null; const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 3650) throw new HttpError(400, `the number of days for ${what} is a whole number from 1 to 3650, or empty to switch it off`); return n; };
    const cur = this.settings(tenant), users = new Set((this.store.listAdmins(tenant) as any[]).map(a => a.username));
    const methods = input?.methods === undefined ? cur.methods : input.methods; if (!Array.isArray(methods) || !methods.every((x: any) => typeof x === 'string' && x in METHODS)) throw new HttpError(400, 'choose the methods from the list');
    const notices: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(input?.notices ?? cur.notices)) {
      if (!(k in NOTICES)) throw new HttpError(400, 'unknown notice'); if (!Array.isArray(v) || !v.every(u => typeof u === 'string')) throw new HttpError(400, 'choose the users for each notice');
      const gone = (v as string[]).find(u => !users.has(u)); if (gone) throw new HttpError(400, `there is no user "${gone}"`);
      if (v.length) notices[k] = [...new Set(v as string[])];
    }
    const next: LifecycleSettings = { inactiveDays: days(input?.inactiveDays === undefined ? cur.inactiveDays : input.inactiveDays, 'people'), methodDays: days(input?.methodDays === undefined ? cur.methodDays : input.methodDays, 'cards and other methods'), methods: Object.keys(METHODS).filter(x => methods.includes(x)), notices };
    if (next.methodDays && !next.methods.length) throw new HttpError(400, 'tick at least one method, or leave its number of days empty');
    this.store.setSetting(tenant, 'lifecycle.settings', JSON.stringify(next));
    this.store.audit(tenant, actor, 'lifecycle.settings', { inactiveDays: next.inactiveDays, methodDays: next.methodDays, methods: next.methods, notices: Object.fromEntries(Object.entries(notices).map(([k, v]) => [k, v.length])) });
    this.lastFull.delete(tenant);
    return next;
  }
  /** The user accounts with the address a notice would go to: the account's own, or that of the person on file it belongs to. */
  users(tenant: string): { username: string; email?: string }[] {
    return accountEmails(this.store, tenant);
  }
  private recipients(tenant: string, notice: string): string[] { const want = new Set(this.settings(tenant).notices[notice] ?? []); return [...new Set(this.users(tenant).filter(u => want.has(u.username) && u.email).map(u => u.email!))]; }
  private mail(tenant: string, notice: string, subject: string, text: string, now: number) {
    const to = this.recipients(tenant, notice); if (!to.length) return false;
    this.store.queueEmail(tenant, { to, subject, text: text + `\n\n--\nAutomatic notice from TracRegisterOne: "${NOTICES[notice]}". An administrator chooses who receives it under Settings.`, rule: NOTICES[notice], at: new Date(now).toISOString() }, now);
    return true;
  }
  /** Send one of the automatic notices: to the users who chose it, and to any other addresses given (a manager, say). */
  notify(tenant: string, notice: string, subject: string, text: string, extraTo: string[], now = Date.now()) {
    if (!extraTo.length) return this.mail(tenant, notice, subject, text, now);
    this.store.queueEmail(tenant, { to: extraTo, subject, text: text + `\n\n--\nAutomatic notice from TracRegisterOne: "${NOTICES[notice]}". You receive it as a manager or supervisor of these people.`, rule: NOTICES[notice], at: new Date(now).toISOString() }, now); return true;
  }
  private today(tenant: string, now: number) { return new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString().slice(0, 10); }
  private localTime(tenant: string, iso: string) { return new Date(Date.parse(iso) + siteOffset(this.store, tenant) * 60_000).toISOString().slice(0, 16).replace('T', ' '); }
  private staff(tenant: string, personId: string): Person { const p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found'); if (p.kind === 'visitor') throw new HttpError(400, 'planned suspensions are for employees and contractors; a visitor has the dates of the visit'); return p; }

  // ---- planned suspension (leave)
  /** The planned suspension this person is in today, if any. */
  currentPeriod(tenant: string, p: Person, now = Date.now()): Period | undefined { const today = this.today(tenant, now); return (p.suspensions ?? []).find(x => x.from <= today && today <= x.to); }
  addPeriod(tenant: string, personId: string, input: any, actor = 'system', now = Date.now()): Person {
    const p = this.staff(tenant, personId), from = String(input?.from ?? ''), to = String(input?.to ?? '');
    for (const d of [from, to]) if (!DATE.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z'))) throw new HttpError(400, 'give the first and last day of the suspension, like 2027-01-31');
    if (to < from) throw new HttpError(400, 'the last day cannot be before the first day');
    if (to < this.today(tenant, now)) throw new HttpError(400, 'that period has already passed');
    const reason = typeof input?.reason === 'string' ? input.reason.trim().slice(0, 100) || undefined : undefined, all = p.suspensions ?? [];
    if (all.length >= 20) throw new HttpError(400, 'at most 20 planned suspensions per person: remove the ones that have passed');
    const clash = all.find(x => x.from <= to && from <= x.to); if (clash) throw new HttpError(409, `this overlaps the suspension from ${clash.from} to ${clash.to}`);
    const period: Period = { id: randomUUID(), from, to, reason };
    this.store.savePerson({ ...p, suspensions: [...all, period].sort((a, b) => a.from < b.from ? -1 : 1) });
    this.store.audit(tenant, actor, 'person.suspension_add', { id: p.id, from, to, reason });
    this.applyLeave(tenant, now);                                     // one that starts today takes effect now
    return this.store.getPerson(tenant, personId)!;
  }
  removePeriod(tenant: string, personId: string, periodId: string, actor = 'system', now = Date.now()): Person {
    const p = this.staff(tenant, personId), hit = (p.suspensions ?? []).find(x => x.id === periodId); if (!hit) throw new HttpError(404, 'that planned suspension was not found');
    this.store.savePerson({ ...p, suspensions: p.suspensions!.filter(x => x.id !== periodId) });
    this.store.audit(tenant, actor, 'person.suspension_remove', { id: p.id, from: hit.from, to: hit.to });
    this.applyLeave(tenant, now);                                     // removed while in force: the person is active again now
    return this.store.getPerson(tenant, personId)!;
  }
  /** Start and end planned suspensions. Cheap, so it runs often. */
  private applyLeave(tenant: string, now: number): { started: string[]; ended: string[] } {
    const today = this.today(tenant, now), at = new Date(now).toISOString(), started: string[] = [], ended: string[] = [];
    for (const p of this.store.listPeople(tenant)) {
      if (p.kind === 'visitor') continue;
      const cur = (p.suspensions ?? []).find(x => x.from <= today && today <= x.to), mark = p.autoSuspended;
      if (mark && p.status !== 'suspended') {                         // someone changed the status by hand: the automatic mark no longer says anything
        this.store.savePerson({ ...p, autoSuspended: undefined, activeBase: p.status === 'active' ? at : p.activeBase }); continue;
      }
      if (cur && p.status === 'active') {
        this.store.savePerson({ ...p, status: 'suspended', autoSuspended: { kind: 'leave', at, periodId: cur.id } });
        this.store.audit(tenant, 'system', 'person.suspended_leave', { id: p.id, from: cur.from, to: cur.to, reason: cur.reason }); this.svc.pushPerson(tenant, p.id);
        started.push(`${nameOf(p)}: ${cur.from} to ${cur.to}${cur.reason ? ` (${cur.reason})` : ''}`);
      } else if (mark?.kind === 'leave' && p.status === 'suspended' && (!cur || cur.id !== mark.periodId)) {
        if (cur) { this.store.savePerson({ ...p, autoSuspended: { kind: 'leave', at, periodId: cur.id } }); continue; }   // one period follows straight on another
        this.store.savePerson({ ...p, status: 'active', autoSuspended: undefined, activeBase: at });
        this.store.audit(tenant, 'system', 'person.reactivated_leave', { id: p.id }); this.svc.pushPerson(tenant, p.id);
        ended.push(nameOf(p));
      }
    }
    return { started, ended };
  }

  // ---- a method put back in use by hand
  reactivateCredential(tenant: string, personId: string, credId: string, actor = 'system', now = Date.now()) {
    const c = this.store.credentialsOf(tenant, personId).find(x => x.id === credId); if (!c || c.revokedAt) throw new HttpError(404, 'credential not found');
    if (!c.suspendedAt) throw new HttpError(409, 'this one is not suspended');
    this.store.saveCredential({ ...c, suspendedAt: undefined, usedBase: new Date(now).toISOString() });
    this.store.audit(tenant, actor, 'credential.reactivate', { personId, type: c.type, id: c.id }); this.svc.pushPerson(tenant, personId);
  }

  // ---- the sweep
  /** Run from a timer. Leave is applied every time; the search for people and methods without activity at most once an hour, or when `full` is asked for. */
  sweep(now = Date.now(), opts: { full?: boolean; tenant?: string } = {}) {
    const out = { leaveStarted: 0, leaveEnded: 0, peopleSuspended: 0, methodsSuspended: 0 };
    for (const tenant of opts.tenant ? [opts.tenant] : this.store.tenants()) {
      const leaveOn = this.has(tenant, 'leave'), idleOn = this.has(tenant, 'lifecycle'); if (!leaveOn && !idleOn) continue;   // planned periods and the search for no activity are two modules
      try {
        const l = leaveOn ? this.applyLeave(tenant, now) : { started: [], ended: [] }; out.leaveStarted += l.started.length; out.leaveEnded += l.ended.length;
        if (l.started.length || l.ended.length) this.mail(tenant, 'leave', 'Planned suspensions: ' + [l.started.length ? `${l.started.length} started` : '', l.ended.length ? `${l.ended.length} ended` : ''].filter(Boolean).join(', '),
          [l.started.length ? 'Suspended from today:\n' + l.started.map(x => '  ' + x).join('\n') : '', l.ended.length ? 'Active again from today:\n' + l.ended.map(x => '  ' + x).join('\n') : ''].filter(Boolean).join('\n\n'), now);
        if (!idleOn) continue;
        if (!opts.full && now - (this.lastFull.get(tenant) ?? 0) < FULL_EVERY_MS) continue;
        this.lastFull.set(tenant, now);
        const r = this.idle(tenant, now); out.peopleSuspended += r.people.length; out.methodsSuspended += r.methods.length;
        const s = this.settings(tenant);
        if (r.people.length) this.mail(tenant, 'inactive_people', `${r.people.length} ${r.people.length === 1 ? 'person' : 'people'} suspended for no activity`, `No granted transaction for ${s.inactiveDays} days, so these are now suspended:\n` + r.people.map(x => '  ' + x).join('\n') + '\n\nTo give one of them access again, set the status back to Active on the People screen.', now);
        if (r.methods.length) this.mail(tenant, 'unused_methods', `${r.methods.length} unused ${r.methods.length === 1 ? 'method' : 'methods'} suspended`, `Not used for ${s.methodDays} days, so these no longer work. The people themselves stay active:\n` + r.methods.map(x => '  ' + x).join('\n') + '\n\nTo put one back in use, open the person on the People screen and choose Reactivate.', now);
      } catch (e) { console.error('lifecycle sweep error', tenant, e); }
    }
    return out;
  }
  private idle(tenant: string, now: number): { people: string[]; methods: string[] } {
    const s = this.settings(tenant), people: string[] = [], methods: string[] = []; if (!s.inactiveDays && !s.methodDays) return { people, methods };
    const at = new Date(now).toISOString(), uses = this.store.lastUses(tenant);
    const byPerson = new Map<string, string>(), byMethod = new Map<string, string>(), later = (m: Map<string, string>, k: string, t: string) => { if ((m.get(k) ?? '') < t) m.set(k, t); };
    for (const u of uses) { later(byPerson, u.userId, u.time); if (u.type) later(byMethod, u.userId + '|' + u.type, u.time); }
    const tooOld = (base: string, days: number) => now - Date.parse(base) > days * DAY, latest = (...xs: (string | undefined)[]) => xs.filter(Boolean).sort().pop() as string | undefined;
    for (let p of this.store.listPeople(tenant)) {
      if (p.kind === 'visitor' || p.status !== 'active' || p.neverAutoSuspend) continue;
      if (s.inactiveDays) {
        const base = latest(byPerson.get(p.id), p.activeBase);
        if (!base) { p = { ...p, activeBase: at }; this.store.savePerson(p); }     // first seen: the count starts today
        else if (tooOld(base, s.inactiveDays)) {
          this.store.savePerson({ ...p, status: 'suspended', autoSuspended: { kind: 'inactive', at } });
          this.store.audit(tenant, 'system', 'person.suspended_inactive', { id: p.id, days: s.inactiveDays, lastActivity: byPerson.get(p.id) ?? null }); this.svc.pushPerson(tenant, p.id);
          people.push(`${nameOf(p)}: ${byPerson.has(p.id) ? 'last transaction ' + this.localTime(tenant, byPerson.get(p.id)!) : 'no transaction on record'}`); continue;
        }
      }
      if (!s.methodDays) continue;
      let changed = false; const creds = this.store.credentialsOf(tenant, p.id), oneCard = creds.filter(c => c.type === 'card' && !c.revokedAt).length === 1;
      for (const c of creds) {
        if (c.revokedAt || c.suspendedAt || !s.methods.includes(c.type)) continue;
        // its own last use as noted when it happened; and from the event log, the person's use of that method (for a card, only when it is their one card: the log does not keep card numbers)
        const used = latest(c.lastUsedAt, c.type !== 'card' || oneCard ? byMethod.get(p.id + '|' + c.type) : undefined), base = latest(used, c.usedBase);
        if (!base) { this.store.saveCredential({ ...c, usedBase: at }); continue; }
        if (!tooOld(base, s.methodDays)) continue;
        this.store.saveCredential({ ...c, suspendedAt: at });
        this.store.audit(tenant, 'system', 'credential.suspended_unused', { personId: p.id, type: c.type, id: c.id, days: s.methodDays }); changed = true;
        methods.push(`${nameOf(p)}: ${METHODS[c.type] ?? c.type}${c.type === 'card' ? ' ending ' + c.value.slice(-4) : ''}, ${used ? 'last used ' + this.localTime(tenant, used) : 'never used'}`);
      }
      if (changed) this.svc.pushPerson(tenant, p.id);
    }
    return { people, methods };
  }

  // ---- a suspended person or card at a terminal
  private onEvent(tenant: string, e: AccessEvent, now = Date.now()) {
    if (e.type !== 'access_granted' && e.type !== 'access_denied') return;
    if (e.type === 'access_granted' && e.userId && (e.credentialType || e.cardNumber)) {      // note the use on the method itself, at most once an hour each (licensed or not, so the history is there when the feature is switched on)
      const type = e.credentialType ?? 'card', mine = this.store.credentialsOf(tenant, e.userId).filter(c => c.type === type && !c.revokedAt);
      for (const c of type === 'card' && e.cardNumber ? mine.filter(x => x.value === e.cardNumber) : type === 'card' && mine.length > 1 ? [] : mine)
        if (!c.lastUsedAt || Date.parse(e.time) - Date.parse(c.lastUsedAt) > 3_600_000) this.store.saveCredential({ ...c, lastUsedAt: e.time });
    }
    if (Math.abs(now - Date.parse(e.time)) > FRESH_MS) return;       // old records caught up from a terminal's log are not news
    const p = e.userId ? this.store.getPerson(tenant, e.userId) : e.cardNumber ? this.svc.cardHolder(tenant, e.cardNumber) : undefined; if (!p) return;
    if (p.status === 'blacklist') {                                   // the block list: an event of its own (so it is in the Events list and raises an alarm), and a notice
      if (!this.has(tenant, 'blocklist')) return;
      const devName = this.store.listDevices(tenant).find(d => d.id === e.deviceId)?.name ?? e.deviceId, granted = e.type === 'access_granted';
      this.svc.ingestEvent(tenant, { deviceId: e.deviceId, deviceEventId: 'blocklist-' + e.deviceEventId, time: e.time, type: 'blocklist', userId: p.id, areaId: e.areaId, direction: e.direction,
        reason: `${granted ? 'ACCESS WAS GRANTED' : 'Refused'}. On the block list${p.blockReason ? ': ' + p.blockReason : ''}` });
      const k = `${tenant}|bl|${p.id}`; if (now - (this.lastNotice.get(k) ?? 0) < QUIET_MS) return; this.lastNotice.set(k, now);
      this.mail(tenant, 'blocklist_use', `BLOCK LIST: ${nameOf(p)} at ${devName}`, `${nameOf(p)} is on the block list and used ${devName}${e.areaId ? ` (${e.areaId})` : ''} on ${this.localTime(tenant, e.time)}.\nReason for the block: ${p.blockReason ?? 'none recorded'}${p.blockedBy ? ` (by ${p.blockedBy})` : ''}.\nThe terminal ${granted ? 'GRANTED access' : 'refused access'}${e.reason ? `: ${e.reason}` : ''}.\nAn alarm is open on the alarm panel.`, now);
      return;
    }
    if (!this.has(tenant, 'lifecycle')) return;
    const card: Credential | undefined = e.cardNumber ? this.store.credentialsOf(tenant, p.id).find(c => c.type === 'card' && !c.revokedAt && c.value === e.cardNumber && c.suspendedAt) : undefined;
    if (p.status !== 'suspended' && !card) return;
    const key = `${tenant}|${p.id}`; if (now - (this.lastNotice.get(key) ?? 0) < QUIET_MS) return; this.lastNotice.set(key, now);
    const dev = this.store.listDevices(tenant).find(d => d.id === e.deviceId)?.name ?? e.deviceId, today = this.today(tenant, now), leave = (p.suspensions ?? []).find(x => x.from <= today && today <= x.to);
    const why = p.status !== 'suspended' ? `Their card ending ${e.cardNumber!.slice(-4)} was suspended automatically because it had not been used.`
      : leave ? `They are on a planned suspension from ${leave.from} to ${leave.to}${leave.reason ? ` (${leave.reason})` : ''}.`
      : p.autoSuspended?.kind === 'inactive' ? `They were suspended automatically on ${this.localTime(tenant, p.autoSuspended.at)} for no activity.` : 'Their status is Suspended.';
    this.mail(tenant, 'suspended_use', `${p.status === 'suspended' ? 'Suspended person' : 'Suspended card'} at ${dev}: ${nameOf(p)}`,
      `${nameOf(p)} used ${dev}${e.areaId ? ` (${e.areaId})` : ''} on ${this.localTime(tenant, e.time)}.\n${why}\nThe terminal ${e.type === 'access_granted' ? 'GRANTED access' : 'refused access'}${e.reason ? `: ${e.reason}` : ''}.`, now);
  }
}
