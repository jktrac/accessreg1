// Meeting rooms from Microsoft 365 (Teams and Outlook). A meeting room in Microsoft 365 is matched to the
// terminals at its door: the ones people enter by and the ones they leave by. When someone books a meeting and
// adds the room, everyone invited is let in for that meeting and no longer:
//  - entry opens a set number of minutes before the meeting starts (15 unless changed) and closes when it ends;
//  - the way out stays open after the end, so nobody is locked in when a meeting runs over. Once a person has
//    left after the end, or after a set number of hours, that closes too. They cannot come back in.
// Delegates are matched to people on file by email address. Someone who declined is left out. A cancelled or
// moved meeting takes its access with it.
//
// It reads the room's calendar through Microsoft Graph with an app registration of the client's own (application
// permission Calendars.Read, limited to the room mailboxes if the client wishes). Nothing is written to Microsoft.
import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { AccessEvent, Person } from './types.ts';

export interface Room { id: string; name: string; /** The room's mailbox in Microsoft 365. */ email: string; entryDeviceIds: string[]; exitDeviceIds: string[]; /** From the room list in Microsoft 365, where the administrator filled them in. */ building?: string; floor?: string; capacity?: number }
export interface MeetingSettings {
  enabled: boolean; /** The Microsoft 365 directory (tenant) ID, and the app registration's ID. */ directoryId: string; clientId: string; hasSecret: boolean;
  /** Entry opens this many minutes before a meeting starts. */ leadMinutes: number; /** The way out stays open this many hours after the end at most. */ exitHours: number;
  /** Book the outside guests of a meeting as visitors of its organiser, when the organiser is a host. */ inviteGuests: boolean;
  /** 'all': every outside guest is booked. 'confirm': only those the host, or reception, says will come in person. */ guestMode: 'all' | 'confirm';
  /** Make the organiser of a meeting a host automatically, so their guests can be booked. */ autoHost: boolean;
  /** Email domains that are the organisation's own besides the organiser's: nobody from them is a visitor. */ ownDomains: string[];
  /** Show what a meeting is about on the room schedule. Off: every booking reads "Reserved". */ showSubjects: boolean;
  rooms: Room[];
}
export interface Meeting {
  key: string; roomId: string; subject: string; organizer: string; start: string; end: string;
  /** The email addresses invited (and the organiser), lower case, without anyone who declined. */ attendees: string[];
  /** The names Microsoft gives for the people invited, by email address. */ names?: Record<string, string>;
  /** Whether the room has accepted the booking. A request the room has not answered yet opens no door. Absent (read before this was kept): confirmed. */ pending?: boolean;
}
type Fetch = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/, HOUR = 3_600_000, MIN = 60_000;
const tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const utc = (s: unknown) => { const t = String(s ?? ''); return new Date(/Z$|[+-]\d\d:\d\d$/.test(t) ? t : t + 'Z').toISOString(); };   // Graph gives UTC times without the Z when asked for UTC

export class MeetingRoomService {
  private svc: AccessService; private fetch: Fetch;
  private tokens = new Map<string, { token: string; until: number }>();
  /** Whether a client's licence has this. Absent: always. */ licensed?: (tenant: string) => boolean;
  /** Which clients have it switched on, so an ordinary swipe costs nothing. */ private on = new Map<string, boolean>();
  constructor(svc: AccessService, fetchFn: Fetch = (globalThis as any).fetch) {
    this.svc = svc; this.fetch = fetchFn;
    svc.subscribe((t, e) => { try { this.onEvent(t, e); } catch (err) { console.error('meeting room error', t, err); } });
  }
  private read<T>(tenant: string, key: string, empty: T): T { try { const raw = this.svc.store.getSetting(tenant, key); return raw ? JSON.parse(raw) as T : empty; } catch { return empty; } }
  private write(tenant: string, key: string, v: unknown) { this.svc.store.setSetting(tenant, key, JSON.stringify(v)); }

  // ---- settings and rooms
  settings(tenant: string): MeetingSettings {
    const v = this.read<Partial<MeetingSettings>>(tenant, 'meetings.settings', {}), known = new Set(this.svc.store.listDevices(tenant).map(d => d.id));
    const rooms = (Array.isArray(v.rooms) ? v.rooms : []).map(r => ({ ...r, entryDeviceIds: (r.entryDeviceIds ?? []).filter(x => known.has(x)), exitDeviceIds: (r.exitDeviceIds ?? []).filter(x => known.has(x)) }));
    const s = { enabled: v.enabled === true, directoryId: v.directoryId ?? '', clientId: v.clientId ?? '', hasSecret: !!this.svc.store.getSecretSetting(tenant, 'meetings.secret'), leadMinutes: Number.isInteger(v.leadMinutes) ? v.leadMinutes! : 15, exitHours: Number.isInteger(v.exitHours) ? v.exitHours! : 4, showSubjects: v.showSubjects === true, inviteGuests: v.inviteGuests !== false, guestMode: v.guestMode === 'confirm' ? 'confirm' as const : 'all' as const, autoHost: v.autoHost === true, ownDomains: Array.isArray(v.ownDomains) ? v.ownDomains : [], rooms };
    this.on.set(tenant, s.enabled); return s;
  }
  /** Save the connection and the rules. The secret is stored encrypted and never given back; leave it out to keep the one on file. */
  setSettings(tenant: string, input: any, actor = 'system'): MeetingSettings {
    const cur = this.settings(tenant), str = (v: unknown, d: string) => (v === undefined ? d : tidy(v, 100));
    const directoryId = str(input?.directoryId, cur.directoryId), clientId = str(input?.clientId, cur.clientId);
    if (directoryId && !GUID.test(directoryId)) throw new HttpError(400, 'the directory (tenant) ID looks like 11111111-2222-3333-4444-555555555555');
    if (clientId && !GUID.test(clientId)) throw new HttpError(400, 'the application (client) ID looks like 11111111-2222-3333-4444-555555555555');
    const int = (v: unknown, d: number, min: number, max: number, what: string) => { if (v === undefined || v === '') return d; const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${what} must be a whole number from ${min} to ${max}`); return n; };
    const leadMinutes = int(input?.leadMinutes, cur.leadMinutes, 0, 120, 'minutes before the meeting'), exitHours = int(input?.exitHours, cur.exitHours, 0, 24, 'hours the way out stays open');
    if (typeof input?.secret === 'string' && input.secret.trim()) { this.svc.store.setSecretSetting(tenant, 'meetings.secret', input.secret.trim()); this.tokens.delete(tenant); }
    const enabled = input?.enabled === undefined ? cur.enabled : input.enabled === true;
    const guestMode = input?.guestMode === undefined ? cur.guestMode : input.guestMode === 'confirm' ? 'confirm' : input.guestMode === 'all' ? 'all' : (() => { throw new HttpError(400, 'guests: choose all of them, or only those confirmed'); })();
    let ownDomains = cur.ownDomains; if (input?.ownDomains !== undefined) { const list = (Array.isArray(input.ownDomains) ? input.ownDomains : String(input.ownDomains).split(/[\s,;]+/)).map((d: unknown) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean); if (list.length > 50 || !list.every((d: string) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))) throw new HttpError(400, 'own email domains look like yourcompany.com, separated by commas'); ownDomains = [...new Set<string>(list)]; }
    if (enabled && !(directoryId && clientId && this.svc.store.getSecretSetting(tenant, 'meetings.secret'))) throw new HttpError(400, 'give the directory ID, the application ID and the client secret before switching this on');
    if (directoryId !== cur.directoryId || clientId !== cur.clientId) this.tokens.delete(tenant);
    this.write(tenant, 'meetings.settings', { enabled, directoryId, clientId, leadMinutes, exitHours, showSubjects: input?.showSubjects === undefined ? cur.showSubjects : input.showSubjects === true, inviteGuests: input?.inviteGuests === undefined ? cur.inviteGuests : input.inviteGuests === true, guestMode, autoHost: input?.autoHost === undefined ? cur.autoHost : input.autoHost === true, ownDomains, rooms: cur.rooms });
    this.svc.store.audit(tenant, actor, 'meetings.settings', { enabled, leadMinutes, exitHours, secretChanged: typeof input?.secret === 'string' && !!input.secret.trim() });
    if (!enabled) this.apply(tenant, [], Date.now());                    // switched off: every meeting grant goes
    return this.settings(tenant);
  }
  /** Match a Microsoft 365 meeting room to the terminals at its door. */
  saveRoom(tenant: string, input: any, actor = 'system'): Room {
    const cur = this.settings(tenant), known = new Set(this.svc.store.listDevices(tenant).map(d => d.id)), old = input?.id ? cur.rooms.find(r => r.id === input.id) : undefined;
    if (input?.id && !old) throw new HttpError(404, 'room not found');
    const name = tidy(input?.name, 80), email = tidy(input?.email, 200).toLowerCase();
    if (!name) throw new HttpError(400, 'give the room a name'); if (!EMAIL.test(email)) throw new HttpError(400, 'give the email address of the room in Microsoft 365');
    if (cur.rooms.some(r => r.id !== old?.id && r.email === email)) throw new HttpError(409, 'that room is already on the list');
    const ids = (v: unknown, what: string) => { if (!Array.isArray(v) || !v.every(x => typeof x === 'string' && known.has(x))) throw new HttpError(400, `choose the ${what} terminals from the list`); return [...new Set(v as string[])]; };
    const entryDeviceIds = ids(input?.entryDeviceIds ?? [], 'entry'), exitDeviceIds = ids(input?.exitDeviceIds ?? [], 'exit');
    if (!entryDeviceIds.length) throw new HttpError(400, 'choose at least one entry terminal for the room');
    if (entryDeviceIds.some(x => exitDeviceIds.includes(x))) throw new HttpError(400, 'a terminal is either an entry or an exit for a room, not both');
    if (!old && cur.rooms.length >= 200) throw new HttpError(409, 'up to 200 rooms');
    const cap = Number(input?.capacity ?? old?.capacity), room: Room = { id: old?.id ?? randomUUID(), name, email, entryDeviceIds, exitDeviceIds, building: tidy(input?.building ?? old?.building, 80) || undefined, floor: tidy(input?.floor ?? old?.floor, 40) || undefined, capacity: Number.isInteger(cap) && cap > 0 && cap < 10000 ? cap : undefined };
    this.write(tenant, 'meetings.settings', { ...this.read(tenant, 'meetings.settings', {}), rooms: old ? cur.rooms.map(r => (r.id === old.id ? room : r)) : [...cur.rooms, room] });
    this.svc.store.audit(tenant, actor, 'meetings.room', { id: room.id, email, entry: entryDeviceIds.length, exit: exitDeviceIds.length }); return room;
  }
  removeRoom(tenant: string, id: string, actor = 'system') {
    const cur = this.settings(tenant); if (!cur.rooms.some(r => r.id === id)) throw new HttpError(404, 'room not found');
    this.write(tenant, 'meetings.settings', { ...this.read(tenant, 'meetings.settings', {}), rooms: cur.rooms.filter(r => r.id !== id) });
    this.write(tenant, 'meetings.list', this.meetings(tenant).filter(m => m.roomId !== id)); this.svc.store.audit(tenant, actor, 'meetings.room_remove', { id });
    this.tick(tenant); return { ok: true };
  }

  // ---- Microsoft Graph
  /** One call to Microsoft. No answer at all (no internet, a firewall) is said in plain words. */
  private async ask(url: string, init?: any) { try { return await this.fetch(url, init); } catch (e: any) { throw new HttpError(502, `Could not reach Microsoft (${new URL(url).host}). Check that this server can get out to the internet. ${tidy(e?.cause?.code ?? e?.message ?? '', 80)}`.trim()); } }
  private async token(tenant: string, now: number): Promise<string> {
    const have = this.tokens.get(tenant); if (have && have.until > now + 60_000) return have.token;
    const s = this.settings(tenant), secret = this.svc.store.getSecretSetting(tenant, 'meetings.secret');
    if (!s.directoryId || !s.clientId || !secret) throw new HttpError(409, 'the Microsoft 365 connection is not set up yet');
    const r = await this.ask(`https://login.microsoftonline.com/${encodeURIComponent(s.directoryId)}/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: s.clientId, client_secret: secret, scope: 'https://graph.microsoft.com/.default' }).toString() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new HttpError(502, `Microsoft refused the sign-in: ${tidy(j.error_description ?? j.error ?? r.status, 200)}`);
    this.tokens.set(tenant, { token: j.access_token, until: now + (Number(j.expires_in) || 3000) * 1000 }); return j.access_token;
  }
  /** The meetings in one room's calendar from yesterday to the day after tomorrow. */
  private async roomMeetings(tenant: string, room: Room, now: number): Promise<Meeting[]> {
    const tok = await this.token(tenant, now), out: Meeting[] = [];
    let url: string | undefined = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(room.email)}/calendarView?startDateTime=${new Date(now - 24 * HOUR).toISOString()}&endDateTime=${new Date(now + 48 * HOUR).toISOString()}&$select=id,subject,start,end,attendees,organizer,isCancelled,sensitivity,responseStatus&$top=100`;
    for (let page = 0; url && page < 10; page++) {
      if (!url.startsWith('https://graph.microsoft.com/')) break;        // follow Microsoft's own next page only
      const r = await this.ask(url, { headers: { authorization: 'Bearer ' + tok, prefer: 'outlook.timezone="UTC"' } }), j = await r.json().catch(() => ({}));
      if (!r.ok) throw new HttpError(502, `${room.name}: Microsoft answered ${r.status}${j?.error?.message ? ` (${tidy(j.error.message, 160)})` : ''}`);
      for (const e of j.value ?? []) {
        if (e.isCancelled || !e.start?.dateTime || !e.end?.dateTime) continue;
        const answer = String(e.responseStatus?.response ?? ''); if (answer === 'declined') continue;                // the room said no: it is not booked
        const pending = !(answer === 'accepted' || answer === 'organizer');                                           // asked for, and the room has not accepted yet
        const organizer = String(e.organizer?.emailAddress?.address ?? '').toLowerCase();
        const invited = (e.attendees ?? []).filter((a: any) => a?.type !== 'resource' && a?.status?.response !== 'declined'), people = invited.map((a: any) => String(a?.emailAddress?.address ?? '').toLowerCase()).filter((a: string) => a && a !== room.email);
        const names: Record<string, string> = {}; for (const a of [...invited, e.organizer]) { const mail = String(a?.emailAddress?.address ?? '').toLowerCase(), nm = tidy(a?.emailAddress?.name, 80); if (mail && nm && nm.toLowerCase() !== mail) names[mail] = nm; }
        out.push({ key: `${room.id}|${e.id}`, roomId: room.id, subject: e.sensitivity === 'private' || e.sensitivity === 'confidential' ? 'Private meeting' : tidy(e.subject, 120) || 'Meeting', organizer, start: utc(e.start.dateTime), end: utc(e.end.dateTime), attendees: [...new Set([organizer, ...people].filter(Boolean))], names, ...(pending ? { pending } : {}) });
      }
      url = j['@odata.nextLink'];
    }
    return out;
  }
  meetings(tenant: string): Meeting[] { return this.read<Meeting[]>(tenant, 'meetings.list', []); }
  status(tenant: string): { at?: string; ok?: boolean; error?: string; meetings?: number } { return this.read(tenant, 'meetings.status', {}); }
  /** Read every room's calendar and bring access in line. A room that cannot be read keeps the meetings last seen, so a hiccup at Microsoft does not lock anyone out. */
  async sync(tenant: string, now = Date.now()) {
    const s = this.settings(tenant); if (!s.enabled || (this.licensed && !this.licensed(tenant))) return this.status(tenant);
    const before = this.meetings(tenant), next: Meeting[] = [], errors: string[] = [];
    for (const room of s.rooms) { try { next.push(...await this.roomMeetings(tenant, room, now)); } catch (e: any) { errors.push(String(e?.message ?? e)); next.push(...before.filter(m => m.roomId === room.id)); } }
    this.write(tenant, 'meetings.list', next);
    const st = { at: new Date(now).toISOString(), ok: !errors.length, error: errors.length ? errors.slice(0, 3).join('; ') : undefined, meetings: next.length };
    this.write(tenant, 'meetings.status', st); try { this.guests(tenant, now); } catch (e) { console.error('meeting guest error', tenant, e); } this.tick(tenant, now); return st;
  }
  async syncAll(now = Date.now()) { for (const t of this.svc.store.tenants()) { try { if (this.on.get(t) !== false) await this.sync(t, now); } catch (e) { console.error('meeting room error', t, e); } } }
  /** Try the connection: sign in to Microsoft and read the first room's calendar. Says what went wrong in plain words. */
  async test(tenant: string, now = Date.now()) {
    const s = this.settings(tenant); this.tokens.delete(tenant); await this.token(tenant, now);
    if (!s.rooms.length) return { ok: true, message: 'Signed in to Microsoft. Add a room to read its calendar.' };
    const m = await this.roomMeetings(tenant, s.rooms[0], now); return { ok: true, message: `Signed in to Microsoft and read the calendar of ${s.rooms[0].name}: ${m.length} meeting(s) between yesterday and the day after tomorrow.` };
  }

  // ---- access
  private byEmail(tenant: string) { const m = new Map<string, Person>(); for (const p of this.svc.store.listPeople(tenant)) if (p.email && p.status === 'active' && p.kind !== 'visitor') m.set(p.email.toLowerCase(), p); return m; }
  /** Who has left by a room's exit after a meeting ended: their way out is closed from then on. */
  private left(tenant: string): Record<string, string> { return this.read<Record<string, string>>(tenant, 'meetings.left', {}); }
  /** The terminals each person should be on now because of a meeting. */
  private wanted(tenant: string, now: number): Map<string, Set<string>> {
    const s = this.settings(tenant), want = new Map<string, Set<string>>(); if (!s.enabled) return want;
    const people = this.byEmail(tenant), rooms = new Map(s.rooms.map(r => [r.id, r])), left = this.left(tenant), booked = this.booked(tenant);
    for (const m of this.meetings(tenant)) {
      const room = rooms.get(m.roomId), start = Date.parse(m.start), end = Date.parse(m.end); if (!room || m.pending || now < start - s.leadMinutes * MIN) continue;   // a request the room has not accepted opens nothing
      const mayEnter = now < end, mayLeave = now < end + s.exitHours * HOUR; if (!mayLeave && !mayEnter) continue;
      for (const a of m.attendees) { const g = booked[`${m.key}|${a}`], gp = g ? this.svc.store.getPerson(tenant, g.personId) : undefined, p = people.get(a) ?? (gp?.status === 'active' ? gp : undefined); if (!p) continue;   // someone on file, or an outside guest who has checked in at reception
        const set = want.get(p.id) ?? new Set<string>(); want.set(p.id, set);
        if (mayEnter) room.entryDeviceIds.forEach(d => set.add(d));
        if (mayEnter || !left[`${m.key}|${p.id}`]) room.exitDeviceIds.forEach(d => set.add(d)); }
    }
    return want;
  }
  private apply(tenant: string, wantIn: Map<string, Set<string>> | [], now: number): number {
    const want = wantIn instanceof Map ? wantIn : new Map<string, Set<string>>(); let changed = 0;
    for (const p of this.svc.store.listPeople(tenant)) {
      const next = [...(want.get(p.id) ?? [])].sort(), cur = [...(p.meetingDevices ?? [])].sort();
      if (next.join() === cur.join() || p.status === 'deleted') continue;
      this.svc.store.savePerson({ ...p, meetingDevices: next.length ? next : undefined }); this.svc.engine.personChanged(tenant, p.id); changed++;
    }
    return changed;
  }
  /** Open and close meeting access as the minutes pass. Run every minute, and after every read of the calendars. */
  tick(tenant: string, now = Date.now()): number {
    if (this.on.get(tenant) === false) return 0;
    const s = this.settings(tenant); if (!s.enabled && !this.meetings(tenant).length) return 0;
    const live = new Set(this.meetings(tenant).filter(m => now < Date.parse(m.end) + s.exitHours * HOUR).map(m => m.key)), left = this.left(tenant), kept = Object.fromEntries(Object.entries(left).filter(([k]) => live.has(k.slice(0, k.lastIndexOf('|')))));
    if (Object.keys(kept).length !== Object.keys(left).length) this.write(tenant, 'meetings.left', kept);
    return this.apply(tenant, this.wanted(tenant, now), now);
  }
  tickAll(now = Date.now()) { for (const t of this.svc.store.tenants()) { try { this.tick(t, now); } catch (e) { console.error('meeting room error', t, e); } } }
  /** A delegate going out by a room's exit after the meeting has ended has left: they are taken off that exit, and cannot come back in. */
  /** The time now. Tests set it. */ clock: () => number = () => Date.now();
  private onEvent(tenant: string, e: AccessEvent, now = this.clock()) {
    if (e.type !== 'access_granted' || !e.userId || this.on.get(tenant) === false) return;
    const s = this.settings(tenant); if (!s.enabled) return;
    const room = s.rooms.find(r => r.exitDeviceIds.includes(e.deviceId)); if (!room) return;
    const p = this.svc.store.getPerson(tenant, e.userId), mail = p?.email?.toLowerCase(); if (!mail) return;
    const left = this.left(tenant); let any = false;
    for (const m of this.meetings(tenant)) if (m.roomId === room.id && m.attendees.includes(mail) && e.time >= m.end && Date.parse(e.time) < Date.parse(m.end) + s.exitHours * HOUR && !left[`${m.key}|${p!.id}`]) { left[`${m.key}|${p!.id}`] = e.time; any = true; }
    if (any) { this.write(tenant, 'meetings.left', left); this.tick(tenant, now); }
  }
  // ---- outside guests become visitors of the organiser
  /** The visitor module, as far as this needs it. Absent: guests are only listed. */
  visitors?: { invite(tenant: string, input: any, actor: string, now: number): { visit: { id: string; personId?: string } }; cancel(tenant: string, visitId: string, actor: string): unknown; get(tenant: string, visitId: string): { status: string } | undefined; setPlace?(tenant: string, visitId: string, place: string): void };
  /** The visits made for guests: meeting and email address to the visit, with the times it was made for. */
  private booked(tenant: string): Record<string, { visitId: string; personId: string; start: string; end: string }> { return this.read(tenant, 'meetings.visits', {}); }
  /** An address from another organisation than the organiser's. A colleague who is simply not on file is not a visitor. */
  private outside(email: string, organizer: string, own: string[] = this.own) { const d = email.split('@')[1]; return !!organizer && d !== organizer.split('@')[1] && !own.includes(d); }
  private own: string[] = [];
  /** What was decided about a guest where guests need confirming: 'book' (coming in person) or 'skip' (not coming, or joining online). */
  private decisions(tenant: string): Record<string, 'book' | 'skip'> { return this.read(tenant, 'meetings.decisions', {}); }
  /** Guests waiting for someone to say whether they will come in person. `hostId`: only the meetings that person organised. */
  pendingGuests(tenant: string, hostId?: string, now = Date.now()) {
    const s = this.settings(tenant); this.own = s.ownDomains; if (!s.enabled || !s.inviteGuests) return [];
    const people = this.byEmail(tenant), dec = this.decisions(tenant), booked = this.booked(tenant), rooms = new Map(s.rooms.map(r => [r.id, r.name]));
    return this.meetings(tenant).filter(m => !m.pending && Date.parse(m.end) > now && (!hostId || people.get(m.organizer)?.id === hostId)).flatMap(m => m.attendees.filter(a => !people.has(a) && this.outside(a, m.organizer)).map(a => {
      const key = `${m.key}|${a}`, host = people.get(m.organizer); return { key, email: a, name: m.names?.[a] ?? '', room: rooms.get(m.roomId) ?? '', subject: m.subject, start: m.start, end: m.end, host: host ? `${host.firstName} ${host.lastName}`.trim() : m.organizer,
        decision: booked[key] ? 'booked' : dec[key] ?? (s.guestMode === 'confirm' ? 'waiting' : 'booked next read') }; })).sort((a, b) => a.start.localeCompare(b.start));
  }
  /** Say whether a guest will come in person. A host may decide only for the meetings they organised. */
  decideGuest(tenant: string, key: string, coming: boolean, actor: string, hostId?: string, now = Date.now()) {
    if (!this.pendingGuests(tenant, hostId, now).some(g => g.key === key)) throw new HttpError(404, 'that guest is not on a coming meeting of yours');
    const dec = this.decisions(tenant); dec[key] = coming ? 'book' : 'skip'; this.write(tenant, 'meetings.decisions', dec); this.svc.store.audit(tenant, actor, 'meetings.guest', { coming });
    this.guests(tenant, now); return { ok: true };
  }
  private guestNote(tenant: string, m: Meeting, people: Map<string, Person>): string {
    const s = this.settings(tenant), host = people.get(m.organizer); if (!m.attendees.some(a => !people.has(a) && this.outside(a, m.organizer))) return '';
    return !s.inviteGuests ? 'Guests are not booked as visitors: that is switched off.' : !this.visitors ? '' : m.pending ? 'Guests are booked once the room accepts.' : host?.canHost && s.guestMode === 'confirm' && m.attendees.some(a => !people.has(a) && this.outside(a, m.organizer) && !this.decisions(tenant)[`${m.key}|${a}`]) ? 'Waiting for the host or reception to say which guests are coming in person.' : !host ? 'The organiser is not on file here, so the guests have no host and are not booked.' : !host.canHost ? `${host.firstName} ${host.lastName} is not a host, so the guests are not booked. Tick "May host visitors" on their record.` : '';
  }
  /** Book each outside guest of a confirmed meeting as a visitor of its organiser, and take the booking back when the meeting is cancelled, moved or the guest is dropped. */
  private guests(tenant: string, now: number) {
    if (!this.visitors) return; const s = this.settings(tenant), booked = this.booked(tenant), wantKeys = new Set<string>(), dec = this.decisions(tenant); let changed = false, people = this.byEmail(tenant); this.own = s.ownDomains;
    if (s.enabled && s.inviteGuests && s.autoHost) { let made = 0; for (const m of this.meetings(tenant)) { const o = people.get(m.organizer); if (o && !o.canHost && !m.pending && Date.parse(m.end) > now && m.attendees.some(a => !people.has(a) && this.outside(a, m.organizer))) { try { this.svc.savePerson(tenant, { ...o, canHost: true }, 'meeting-register'); made++; } catch (e: any) { console.error('organiser not made a host', tenant, String(e?.message ?? e)); } } } if (made) people = this.byEmail(tenant); }
    const drop = (key: string) => { try { this.visitors!.cancel(tenant, booked[key].visitId, 'meeting-register'); } catch { /* already checked in, checked out or cancelled: left as it is */ } delete booked[key]; changed = true; };
    if (s.enabled && s.inviteGuests) for (const m of this.meetings(tenant)) {
      const host = people.get(m.organizer); if (m.pending || Date.parse(m.end) <= now || !host?.canHost) continue;
      for (const a of m.attendees) { if (people.has(a) || !this.outside(a, m.organizer)) continue;
        const key = `${m.key}|${a}`; if (dec[key] === 'skip' || (s.guestMode === 'confirm' && dec[key] !== 'book')) continue;   // not coming in person, or nobody has said yet
        wantKeys.add(key);
        if (booked[key] && (booked[key].start !== m.start || booked[key].end !== m.end)) drop(key);                       // the meeting moved: the old visit goes and a new one is made
        if (booked[key]) continue;
        const full = (m.names?.[a] ?? a.split('@')[0].replace(/[._-]+/g, ' ')).trim(), parts = full.split(/\s+/), firstName = parts[0] || 'Guest', lastName = parts.slice(1).join(' ') || '(guest)';
        try { const r = this.visitors.invite(tenant, { firstName, lastName, email: a, company: a.split('@')[1], hostPersonId: host.id, purpose: m.subject === 'Private meeting' ? 'Meeting' : m.subject,
            expectedFrom: new Date(Date.parse(m.start) - s.leadMinutes * MIN).toISOString(), expectedTo: new Date(Date.parse(m.end) + Math.max(1, s.exitHours) * HOUR).toISOString() }, 'meeting-register', now);
          booked[key] = { visitId: r.visit.id, personId: r.visit.personId ?? '', start: m.start, end: m.end }; changed = true;
          const room = s.rooms.find(x => x.id === m.roomId); if (room) this.visitors.setPlace?.(tenant, r.visit.id, [room.name, room.building, room.floor ? 'Floor ' + room.floor : ''].filter(Boolean).join(', '));
        } catch (e: any) { console.error('meeting guest not booked', tenant, a.split('@')[1], String(e?.message ?? e)); } }
    }
    for (const key of Object.keys(booked)) if (!wantKeys.has(key)) drop(key);                                              // cancelled, the guest was taken off, or it is over
    if (changed) this.write(tenant, 'meetings.visits', booked);
    const live = new Set(this.meetings(tenant).filter(m => Date.parse(m.end) > now).map(m => m.key)), kept = Object.fromEntries(Object.entries(dec).filter(([k]) => live.has(k.slice(0, k.lastIndexOf('|')))));
    if (Object.keys(kept).length !== Object.keys(dec).length) this.write(tenant, 'meetings.decisions', kept);
  }
  /** The meeting rooms the organisation has in Microsoft 365, to pick from. Needs the Place.Read.All permission. */
  async discover(tenant: string, now = Date.now()) {
    const tok = await this.token(tenant, now), have = new Set(this.settings(tenant).rooms.map(r => r.email)), out: { name: string; email: string; building: string; floor: string; capacity?: number; added: boolean }[] = [];
    let url: string | undefined = 'https://graph.microsoft.com/v1.0/places/microsoft.graph.room?$top=100';
    for (let page = 0; url && page < 10; page++) {
      if (!url.startsWith('https://graph.microsoft.com/')) break;
      const r = await this.ask(url, { headers: { authorization: 'Bearer ' + tok } }), j = await r.json().catch(() => ({}));
      if (r.status === 403) throw new HttpError(502, 'Microsoft will not list the rooms: the application needs the Place.Read.All permission, with admin consent. You can still type a room\'s email address in.');
      if (!r.ok) throw new HttpError(502, `Microsoft answered ${r.status} when asked for the rooms${j?.error?.message ? ` (${tidy(j.error.message, 160)})` : ''}`);
      for (const p of j.value ?? []) { const email = String(p.emailAddress ?? '').toLowerCase(); if (!EMAIL.test(email)) continue;
        out.push({ name: tidy(p.displayName, 80) || email, email, building: tidy(p.building, 80), floor: tidy(p.floorLabel ?? p.floorNumber ?? '', 40), capacity: Number.isInteger(p.capacity) && p.capacity > 0 ? p.capacity : undefined, added: have.has(email) }); }
      url = j['@odata.nextLink'];
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  /** The room schedule: each room, whether it is free now, and its bookings from the start of yesterday on. Says "Reserved" unless subjects are allowed, and never lists who is invited. */
  schedule(tenant: string, now = Date.now()) {
    const s = this.settings(tenant), all = this.meetings(tenant).filter(m => Date.parse(m.end) > now - 12 * HOUR).sort((a, b) => a.start.localeCompare(b.start));
    return { showSubjects: s.showSubjects, status: this.status(tenant), enabled: s.enabled, rooms: s.rooms.map(r => {
      const list = all.filter(m => m.roomId === r.id), cur = list.find(m => !m.pending && Date.parse(m.start) <= now && now < Date.parse(m.end)), next = list.find(m => !m.pending && Date.parse(m.start) > now);
      return { id: r.id, name: r.name, building: r.building ?? '', floor: r.floor ?? '', capacity: r.capacity, state: cur ? 'reserved' : 'available', until: cur ? cur.end : next?.start,
        bookings: list.map(m => ({ start: m.start, end: m.end, pending: !!m.pending, title: m.pending ? 'Awaiting the room\'s answer' : s.showSubjects ? m.subject : 'Reserved', organizer: s.showSubjects ? m.organizer : '', now: m === cur })) };
    }) };
  }
  /** What the screen shows: each meeting, who is matched to a person on file and who is not, and where its access stands. */
  overview(tenant: string, now = Date.now()) {
    const s = this.settings(tenant), people = this.byEmail(tenant), rooms = new Map(s.rooms.map(r => [r.id, r])), left = this.left(tenant), booked = this.booked(tenant); this.own = s.ownDomains;
    return this.meetings(tenant).filter(m => Date.parse(m.end) + s.exitHours * HOUR > now - 12 * HOUR).sort((a, b) => a.start.localeCompare(b.start)).map(m => {
      const start = Date.parse(m.start), end = Date.parse(m.end), state = m.pending ? 'pending' : now < start - s.leadMinutes * MIN ? 'planned' : now < end ? 'open' : now < end + s.exitHours * HOUR ? 'exit only' : 'over';
      return { key: m.key, room: rooms.get(m.roomId)?.name ?? '', subject: m.subject, organizer: m.organizer, start: m.start, end: m.end, opensAt: new Date(start - s.leadMinutes * MIN).toISOString(), state,
        delegates: m.attendees.filter(a => people.has(a)).map(a => { const p = people.get(a)!; return { id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), left: left[`${m.key}|${p.id}`] }; }),
        guests: m.attendees.filter(a => !people.has(a)).map(a => { const b = booked[`${m.key}|${a}`], v = b ? this.visitors?.get(tenant, b.visitId) : undefined; return { email: a, name: m.names?.[a] ?? '', visit: v?.status ?? (this.outside(a, m.organizer) ? '' : 'same company, not on file') }; }),
        guestNote: this.guestNote(tenant, m, people), notOnFile: m.attendees.filter(a => !people.has(a)) };
    });
  }
}
