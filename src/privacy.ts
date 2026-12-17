// Privacy requests (POPIA in South Africa, and laws like it elsewhere): a register of what people have asked for,
// a complete copy of everything held about one person, and erasure that removes the person from the system and the
// terminals while keeping the doors' history without a name on it.
// This is a tool for the organisation's Information Officer. Whether a request must be granted, and what must be
// kept under other laws (employment and safety records, for instance), is their decision, not this program's.
import { createHash, randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { Person } from './types.ts';

export const REQUEST_KINDS: Record<string, string> = { access: 'A copy of their information', correction: 'Correction of their information', erasure: 'Deletion of their information', objection: 'Objection to how it is used' };
export const REQUEST_STATES: Record<string, string> = { open: 'Open', done: 'Completed', refused: 'Refused' };
export interface PrivacyRequest {
  id: string; no: string; kind: string; personId?: string; name: string; contact?: string; receivedAt: string; dueAt: string; status: 'open' | 'done' | 'refused';
  note?: string; outcome?: string; openedBy: string; closedBy?: string; closedAt?: string; log: { at: string; by: string; what: string }[];
}
export interface PrivacySettings { /** Days allowed to answer a request, counted from the day it was received. */ dueDays: number; officer?: string; officerEmail?: string }
export interface Erasure { id: string; at: string; by: string; reason: string; requestNo?: string; kind: string; ref: string; removed: Record<string, number> }

const BIOMETRIC = ['face', 'fingerprint', 'iris', 'palm'];
const day = (v: unknown, what: string): string => { const s = String(v ?? '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s))) throw new HttpError(400, `${what} is a date`); return s; };
const tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, max);
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

export class PrivacyService {
  private svc: AccessService;
  /** User accounts tied to a person's record (a host account, an "own record" link). */ accountsOf?: (tenant: string, personId: string) => string[];
  /** Forget the person in the departments' manager and supervisor lists. */ unlead?: (tenant: string, personId: string) => void;
  constructor(svc: AccessService) { this.svc = svc; }

  /** Other parts of the system that hold something about a person: each gives a copy for the person's own request, and removes it on erasure. */
  more?: { key: string; copy: (tenant: string, personId: string) => unknown[]; erase: (tenant: string, personId: string) => number }[];
  settings(tenant: string): PrivacySettings {
    try { const v = JSON.parse(this.svc.store.getSetting(tenant, 'privacy.settings') ?? '{}'); return { dueDays: Number.isInteger(v.dueDays) ? v.dueDays : 30, officer: v.officer || undefined, officerEmail: v.officerEmail || undefined }; } catch { return { dueDays: 30 }; }
  }
  setSettings(tenant: string, input: any, actor = 'system'): PrivacySettings {
    const d = Number(input?.dueDays); if (!Number.isInteger(d) || d < 1 || d > 180) throw new HttpError(400, 'the number of days to answer a request is a whole number from 1 to 180');
    const mail = tidy(input?.officerEmail, 120); if (mail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new HttpError(400, 'that email address does not look right');
    const v: PrivacySettings = { dueDays: d, officer: tidy(input?.officer, 80) || undefined, officerEmail: mail || undefined };
    this.svc.store.setSetting(tenant, 'privacy.settings', JSON.stringify(v)); this.svc.store.audit(tenant, actor, 'privacy.settings', v); return v;
  }

  // ---- the register of requests
  requests(tenant: string): PrivacyRequest[] { try { return JSON.parse(this.svc.store.getSetting(tenant, 'privacy.requests') ?? '[]'); } catch { return []; } }
  private put(tenant: string, list: PrivacyRequest[]) { this.svc.store.setSetting(tenant, 'privacy.requests', JSON.stringify(list.slice(0, 2000))); }
  view(tenant: string, today: string) {
    const list = this.requests(tenant).map(r => ({ ...r, overdue: r.status === 'open' && r.dueAt < today, daysLeft: r.status === 'open' ? Math.round((Date.parse(r.dueAt) - Date.parse(today)) / 86_400_000) : undefined }));
    return { settings: this.settings(tenant), kinds: REQUEST_KINDS, states: REQUEST_STATES, requests: list, erasures: this.erasures(tenant), open: list.filter(r => r.status === 'open').length, overdue: list.filter(r => r.overdue).length };
  }
  open(tenant: string, input: any, actor: string, today: string): PrivacyRequest {
    const kind = String(input?.kind ?? ''); if (!(kind in REQUEST_KINDS)) throw new HttpError(400, 'choose what the person asked for');
    let name = tidy(input?.name, 120), personId: string | undefined;
    if (input?.personId) { const p = this.svc.store.getPerson(tenant, String(input.personId)); if (!p) throw new HttpError(404, 'person not found'); personId = p.id; name ||= `${p.firstName} ${p.lastName}`.trim(); }
    if (name.length < 2) throw new HttpError(400, 'give the name of the person who made the request, or pick them from the list');
    const receivedAt = input?.receivedAt ? day(input.receivedAt, 'the date received') : today; if (receivedAt > today) throw new HttpError(400, 'the date received cannot be in the future');
    const all = this.requests(tenant), year = receivedAt.slice(0, 4), n = all.filter(r => r.no.startsWith(`PR-${year}-`)).length + 1;
    const r: PrivacyRequest = { id: randomUUID(), no: `PR-${year}-${String(n).padStart(3, '0')}`, kind, personId, name, contact: tidy(input?.contact, 120) || undefined, receivedAt, dueAt: addDays(receivedAt, this.settings(tenant).dueDays), status: 'open',
      note: tidy(input?.note, 500) || undefined, openedBy: actor, log: [{ at: new Date().toISOString(), by: actor, what: 'Request recorded' }] };
    this.put(tenant, [r, ...all]); this.svc.store.audit(tenant, actor, 'privacy.request', { no: r.no, kind: REQUEST_KINDS[kind] }); return r;
  }
  /** Add a note to a request, or close it as completed or refused (a refusal needs its reason). */
  update(tenant: string, id: string, input: any, actor: string): PrivacyRequest {
    const all = this.requests(tenant), r = all.find(x => x.id === id); if (!r) throw new HttpError(404, 'request not found');
    const at = new Date().toISOString(), status = input?.status;
    if (status !== undefined) {
      if (!(status in REQUEST_STATES)) throw new HttpError(400, 'a request is open, completed or refused');
      const outcome = tidy(input?.outcome, 500);
      if (status === 'refused' && outcome.length < 5) throw new HttpError(400, 'say why the request is refused: the person has to be told the reason');
      if (status !== r.status) { r.status = status; r.outcome = outcome || r.outcome; if (status === 'open') { r.closedAt = undefined; r.closedBy = undefined; } else { r.closedAt = at; r.closedBy = actor; } r.log.push({ at, by: actor, what: `${REQUEST_STATES[status]}${outcome ? ': ' + outcome : ''}` }); }
    }
    const note = tidy(input?.note, 500); if (note) r.log.push({ at, by: actor, what: note });
    r.log = r.log.slice(-40); this.put(tenant, all); this.svc.store.audit(tenant, actor, 'privacy.request_update', { no: r.no, status: REQUEST_STATES[r.status] }); return r;
  }
  private noteOn(tenant: string, requestId: unknown, actor: string, what: string): string | undefined {
    if (!requestId) return undefined; const all = this.requests(tenant), r = all.find(x => x.id === requestId); if (!r) throw new HttpError(404, 'request not found');
    r.log.push({ at: new Date().toISOString(), by: actor, what }); r.log = r.log.slice(-40); this.put(tenant, all); return r.no;
  }

  // ---- a copy of everything held about one person
  /** Everything on file about one person, for handing to them. Biometric templates and PINs are named, not included. */
  bundle(tenant: string, personId: string, actor: string, requestId?: unknown) {
    const store = this.svc.store, p = store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    const groups = new Map(store.listGroups(tenant).map(g => [g.id, g.name])), devices = new Map(store.listDevices(tenant).map(d => [d.id, d.name]));
    const { idHash: _h, tenantId: _t, terminalFaces, ...record } = p as Person & { terminalFaces?: unknown[] };
    const creds = store.credentialsOf(tenant, personId).map(c => ({ type: c.type, issued: c.validFrom, validTo: c.validTo, withdrawn: c.revokedAt,
      value: c.type === 'card' ? `card ending ${String(c.value).slice(-4)}` : c.type === 'pin' ? 'a PIN (not shown)' : BIOMETRIC.includes(c.type) ? 'biometric data held (not shown: it is a template for matching, not a readable record)' : undefined }));
    const events = store.eventsOfPerson(tenant, personId).map(e => ({ time: e.time, terminal: devices.get(e.deviceId) ?? e.deviceId, area: e.areaId, direction: e.direction, result: e.type, method: e.credentialType, reason: e.reason }));
    const visits = (store.listVisits(tenant) as any[]).filter(v => v.personId === personId || v.hostPersonId === personId)
      .map(v => ({ role: v.personId === personId ? 'visitor' : 'host', kind: v.kind, visitorName: v.personId === personId ? v.visitorName : '(another person)', company: v.personId === personId ? v.company : undefined, host: v.hostName, purpose: v.purpose, expectedFrom: v.expectedFrom, expectedTo: v.expectedTo, status: v.status, checkedInAt: v.checkedInAt, checkedOutAt: v.checkedOutAt }));
    const no = this.noteOn(tenant, requestId, actor, 'A copy of the information on file was produced');
    store.audit(tenant, actor, 'privacy.export', { id: personId, request: no, events: events.length });
    return {
      about: 'Everything Access Register holds about this person on the date below. Biometric templates and PINs are listed but not reproduced.',
      producedAt: new Date().toISOString(), producedBy: actor, request: no, informationOfficer: this.settings(tenant).officer,
      record: { ...record, accessGroups: p.accessGroupIds.map(id => groups.get(id) ?? id), photosFromTerminals: Array.isArray(terminalFaces) ? terminalFaces.length : 0 },
      photoOnFile: p.photoAt ? { savedAt: p.photoAt, jpegBase64: this.svc.getPhoto(tenant, personId) } : null,
      credentials: creds, certificatesAndPermits: p.permits ?? [], plannedSuspensions: p.suspensions ?? [],
      attendanceAdjustments: store.adjustsOfPerson(tenant, personId), ...Object.fromEntries((this.more ?? []).map(m => [m.key, m.copy(tenant, personId)])), visits, accessEvents: events,
      changesMadeToTheRecord: store.auditOfPerson(tenant, personId).map(a => ({ at: a.at, by: a.actor, action: a.action })),
      userAccounts: this.accountsOf?.(tenant, personId) ?? [],
    };
  }

  // ---- erasure
  erasures(tenant: string): Erasure[] { try { return JSON.parse(this.svc.store.getSetting(tenant, 'privacy.erasures') ?? '[]'); } catch { return []; } }
  /** What erasing this person would remove, and anything that stands in the way. Nothing is changed. */
  preview(tenant: string, personId: string) {
    const store = this.svc.store, p = store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    const blockers: string[] = [], accounts = this.accountsOf?.(tenant, personId) ?? [];
    if (p.status === 'blacklist') blockers.push('This person is on the block list. Erasing them would lift the block: take them off the block list first if that is what you intend.');
    if (accounts.length) blockers.push(`A user account is tied to this record (${accounts.join(', ')}). Delete or re-link that account first.`);
    if ((store.listVisits(tenant) as any[]).some(v => v.personId === personId && v.status === 'checked_in')) blockers.push('This person is checked in as a visitor right now. Check them out first.');
    const creds = store.credentialsOf(tenant, personId);
    return { name: `${p.firstName} ${p.lastName}`.trim(), kind: p.kind, status: p.status, blockers,
      holds: { credentials: creds.length, biometrics: creds.filter(c => BIOMETRIC.includes(c.type)).length, events: store.eventsOfPerson(tenant, personId).length,
        visits: (store.listVisits(tenant) as any[]).filter(v => v.personId === personId).length, hostedVisits: (store.listVisits(tenant) as any[]).filter(v => v.hostPersonId === personId).length,
        attendanceAdjustments: store.adjustsOfPerson(tenant, personId).length, auditEntries: store.auditOfPerson(tenant, personId).length } };
  }
  /**
   * Erase a person: off every terminal, the record, credentials, biometric data, attendance adjustments and visitor
   * details removed for good; their swipes stay as door history with no person attached; the audit trail keeps what
   * was done and by whom, with the person's details taken out. It cannot be undone.
   */
  erase(tenant: string, personId: string, input: any, actor: string, now = Date.now()): Erasure {
    const store = this.svc.store, pre = this.preview(tenant, personId), p = store.getPerson(tenant, personId)!;
    if (pre.blockers.length) throw new HttpError(409, pre.blockers[0]);
    if (tidy(input?.confirmName, 200).toLowerCase() !== pre.name.toLowerCase()) throw new HttpError(400, 'Type the person\'s full name exactly as it is on file to confirm. Erasure cannot be undone.');
    const reason = tidy(input?.reason, 300); if (reason.length < 5) throw new HttpError(400, 'give the reason for the erasure (for instance: request by the person, no lawful reason to keep the record)');
    const removed: Record<string, number> = { credentials: pre.holds.credentials, biometrics: pre.holds.biometrics };
    this.svc.engine.personChanged(tenant, personId, true);              // first: the terminals are told to delete the person (those that are offline are told when they come back)
    removed.eventsAnonymised = store.scrubEvents(tenant, personId);
    removed.attendanceAdjustments = store.deleteAdjustsOf(tenant, personId);
    for (const m of this.more ?? []) removed[m.key] = m.erase(tenant, personId);   // hours added by hand, employee notes and the like
    let visits = 0, hosted = 0;
    for (const v of store.listVisits(tenant) as any[]) {
      if (v.personId === personId) { Object.assign(v, { personId: undefined, visitorName: 'Erased', company: undefined, anonymisedAt: new Date(now).toISOString() }); store.saveVisit(tenant, v); visits++; }
      else if (v.hostPersonId === personId) { Object.assign(v, { hostName: 'Erased' }); store.saveVisit(tenant, v); hosted++; }
    }
    removed.visitsAnonymised = visits; removed.hostedVisitsRenamed = hosted;
    this.unlead?.(tenant, personId);
    const words = [`${p.firstName} ${p.lastName}`.trim(), p.email, p.phone, p.employeeNo, p.idNumber, p.passportNumber].filter((w): w is string => typeof w === 'string' && w.length > 2);
    removed.auditEntriesCleaned = store.scrubAudit(tenant, personId, words);
    store.deleteSetting(tenant, 'photo.' + personId); this.svc.dropCardPhotos(tenant, personId); removed.photo = p.photoAt ? 1 : 0;
    store.deletePerson(tenant, personId);
    const requestNo = this.noteOn(tenant, input?.requestId, actor, 'The person\'s record was erased');
    const e: Erasure = { id: randomUUID(), at: new Date(now).toISOString(), by: actor, reason, requestNo, kind: p.kind, ref: createHash('sha256').update(personId).digest('hex').slice(0, 12), removed };
    store.setSetting(tenant, 'privacy.erasures', JSON.stringify([e, ...this.erasures(tenant)].slice(0, 1000)));
    store.audit(tenant, actor, 'person.erase', { id: personId, ref: e.ref, request: requestNo, reason, ...removed });
    return e;
  }
}
