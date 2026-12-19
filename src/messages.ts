import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

/**
 * Messages: notices shown as a banner at the top of every screen, to the users who sign in to the system.
 *
 * There are two senders.
 *  - The supplier (the platform): a general message to every client, such as planned maintenance, or a message to chosen
 *    clients, such as billing or a notice about one product. Within those clients it goes to every user, to chosen user
 *    types, or, for one client, to chosen users.
 *  - A client's administrator: a message to every user of that client, to chosen user types, or to chosen users. This is
 *    also how users are told that a setting or rule has changed: after saving a setting the administrator is offered
 *    "Tell users about this change", which opens a message of the kind "Change" naming what was changed.
 *
 * A message runs from a start time to an optional end time. A user dismisses it, or, where the sender asked for it, confirms
 * "I have read this"; the sender sees who has. Dismissed messages stay in the user's Messages list. A message can be
 * changed or withdrawn; a change that matters can be shown again to everyone.
 *
 * Text is plain text. It is shown as text and never as markup.
 */

export const KINDS = { info: 'Information', maintenance: 'Planned maintenance', change: 'Change', billing: 'Billing', product: 'Product notice', urgent: 'Urgent' } as const;
export type Kind = keyof typeof KINDS;
export interface Audience {
  /** Supplier messages only: every client, or the clients named. */ clients?: 'all' | string[];
  /** Every user, the user types named (a fixed type such as "operator", or the id of a client's own user type), or the usernames named. */
  users: 'all' | { types: string[] } | { usernames: string[] };
}
export interface Message {
  id: string; from: 'supplier' | 'client'; kind: Kind; title: string; body: string;
  /** Shown from this time… */ startsAt: string; /** …until this time. Empty: until withdrawn. */ endsAt?: string;
  audience: Audience;
  /** The user must press "I have read this"; a plain dismissal is not offered. */ mustConfirm: boolean;
  /** What was changed, where the message announces a change to a setting. */ about?: string;
  createdBy: string; createdAt: string; updatedAt?: string; withdrawnAt?: string;
  /** Raised when a change should be shown again to people who had already dismissed it. */ version: number;
}
export interface UserRef { username: string; type: string; typeLabel: string }
export interface Viewer { tenant: string; username: string; /** The user's type; undefined for a supplier looking into a client. */ type?: string }

const SETTING = 'messages.list', MAX_KEPT = 400, YEAR = 366 * 86_400_000;
const text = (v: unknown, n: number) => String(v ?? '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, n);
const iso = (v: unknown, what: string) => { const t = Date.parse(String(v)); if (Number.isNaN(t)) throw new HttpError(400, `${what} is not a date and time`); return new Date(t).toISOString(); };
const seenKey = (username: string) => 'messages.seen.' + username.toLowerCase();

export class MessageService {
  private store: Store;
  /** Where the supplier's messages are kept: the platform's own account. Undefined: there is no supplier on this installation. */ platformTenant?: string;
  /** The users of a client, with their user types. */ usersOf: (tenant: string) => UserRef[] = () => [];
  /** The clients on this installation. */ clients: () => string[] = () => [];
  constructor(store: Store, platformTenant?: string) { this.store = store; this.platformTenant = platformTenant?.trim() || undefined; }

  private list(owner: string): Message[] { try { const v = JSON.parse(this.store.getSetting(owner, SETTING) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
  private save(owner: string, list: Message[]) { const live = list.filter(m => !m.withdrawnAt), gone = list.filter(m => m.withdrawnAt).sort((a, b) => a.createdAt < b.createdAt ? 1 : -1); this.store.setSetting(owner, SETTING, JSON.stringify([...live, ...gone].slice(0, MAX_KEPT))); }
  private seen(tenant: string, username: string): Record<string, { v: number; at: string }> { try { const v = JSON.parse(this.store.getSetting(tenant, seenKey(username)) ?? '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } }

  private clean(input: any, from: 'supplier' | 'client', tenant: string, was: Message | undefined, now: number): Omit<Message, 'id' | 'createdBy' | 'createdAt' | 'version'> {
    const title = text(input?.title, 120), body = text(input?.body, 2000); if (!title) throw new HttpError(400, 'a message needs a heading');
    const kind: Kind = input?.kind in KINDS ? input.kind : was?.kind ?? 'info';
    const startsAt = input?.startsAt ? iso(input.startsAt, 'the start') : was?.startsAt ?? new Date(now).toISOString(), endsAt = input?.endsAt ? iso(input.endsAt, 'the end') : input?.endsAt === '' || input?.endsAt === null ? undefined : was?.endsAt;
    if (endsAt && endsAt <= startsAt) throw new HttpError(400, 'the end must be after the start'); if (endsAt && Date.parse(endsAt) - Date.parse(startsAt) > YEAR) throw new HttpError(400, 'a message runs for a year at most');
    const a = input?.audience ?? was?.audience ?? {}, u = a.users; let users: Audience['users'];
    if (u === undefined || u === 'all') users = 'all';
    else if (Array.isArray(u?.types)) { const types = [...new Set<string>(u.types.map((x: unknown) => text(x, 80)).filter(Boolean))]; if (!types.length) throw new HttpError(400, 'choose at least one user type'); users = { types }; }
    else if (Array.isArray(u?.usernames)) { const usernames = [...new Set<string>(u.usernames.map((x: unknown) => text(x, 80).toLowerCase()).filter(Boolean))]; if (!usernames.length) throw new HttpError(400, 'choose at least one user'); if (usernames.length > 500) throw new HttpError(400, 'at most 500 users by name: use user types for more'); users = { usernames }; }
    else throw new HttpError(400, 'choose who the message is for');
    let clients: Audience['clients'];
    if (from === 'supplier') {
      const known = new Set(this.clients());
      if (a.clients === undefined || a.clients === 'all') clients = 'all';
      else if (Array.isArray(a.clients)) { clients = [...new Set<string>(a.clients.map(String))]; if (!clients.length) throw new HttpError(400, 'choose at least one client'); const bad = clients.find(c => !known.has(c)); if (bad) throw new HttpError(400, `there is no client "${bad}"`); }
      else throw new HttpError(400, 'choose which clients the message is for');
      if (typeof users === 'object' && 'usernames' in users) { if (clients === 'all' || clients.length !== 1) throw new HttpError(400, 'a message to chosen users is for one client: choose that client'); const there = new Set(this.usersOf(clients[0]).map(x => x.username.toLowerCase())), bad = users.usernames.find(x => !there.has(x)); if (bad) throw new HttpError(400, `${clients[0]} has no user "${bad}"`); }
    } else if (typeof users === 'object') {
      const all = this.usersOf(tenant);
      if ('usernames' in users) { const there = new Set(all.map(x => x.username.toLowerCase())), bad = users.usernames.find(x => !there.has(x)); if (bad) throw new HttpError(400, `there is no user "${bad}"`); }
    }
    const about = text(input?.about ?? was?.about, 120);
    return { from, kind, title, body, startsAt, ...(endsAt ? { endsAt } : {}), audience: { ...(clients ? { clients } : {}), users }, mustConfirm: input?.mustConfirm === undefined ? was?.mustConfirm ?? false : input.mustConfirm === true, ...(about ? { about } : {}) };
  }

  private owner(from: 'supplier' | 'client', tenant: string) { if (from === 'client') return tenant; if (!this.platformTenant) throw new HttpError(404, 'there is no supplier account on this installation'); return this.platformTenant; }

  /** Sends a message. `from` supplier: `tenant` is ignored and the message is kept with the supplier. */
  send(from: 'supplier' | 'client', tenant: string, input: any, actor: string, now = Date.now()): Message {
    const owner = this.owner(from, tenant), m: Message = { id: randomUUID(), ...this.clean(input, from, tenant, undefined, now), createdBy: actor, createdAt: new Date(now).toISOString(), version: 1 };
    this.save(owner, [m, ...this.list(owner)]); this.store.audit(owner, actor, 'messages.send', { id: m.id, kind: m.kind, title: m.title, audience: m.audience, mustConfirm: m.mustConfirm, startsAt: m.startsAt, endsAt: m.endsAt, about: m.about });
    return m;
  }
  /** Changes a message. With `showAgain`, people who had dismissed or confirmed it see it again. */
  change(from: 'supplier' | 'client', tenant: string, id: string, input: any, actor: string, now = Date.now()): Message {
    const owner = this.owner(from, tenant), list = this.list(owner), i = list.findIndex(m => m.id === id); if (i < 0) throw new HttpError(404, 'no such message'); if (list[i].withdrawnAt) throw new HttpError(409, 'this message was withdrawn');
    const c = this.clean({ ...list[i], ...input }, from, tenant, list[i], now), m: Message = { ...list[i], ...c, updatedAt: new Date(now).toISOString(), version: list[i].version + (input?.showAgain === true ? 1 : 0) }; if (!c.endsAt) delete m.endsAt; if (!c.about) delete m.about;
    list[i] = m; this.save(owner, list); this.store.audit(owner, actor, 'messages.change', { id, title: m.title, audience: m.audience, showAgain: input?.showAgain === true });
    return m;
  }
  /** Takes a message off every screen at once. It stays in the sender's list. */
  withdraw(from: 'supplier' | 'client', tenant: string, id: string, actor: string, now = Date.now()): Message {
    const owner = this.owner(from, tenant), list = this.list(owner), m = list.find(x => x.id === id); if (!m) throw new HttpError(404, 'no such message');
    if (!m.withdrawnAt) { m.withdrawnAt = new Date(now).toISOString(); this.save(owner, list); this.store.audit(owner, actor, 'messages.withdraw', { id, title: m.title }); }
    return m;
  }

  private forClient(m: Message, tenant: string) { return m.from === 'client' || m.audience.clients === 'all' || (Array.isArray(m.audience.clients) && m.audience.clients.includes(tenant)); }
  private forUser(m: Message, v: Viewer) { const u = m.audience.users; return u === 'all' ? true : 'types' in u ? !!v.type && u.types.includes(v.type) : u.usernames.includes(v.username.toLowerCase()); }
  /** Every message addressed to this user, newest first, whatever its dates. */
  private addressed(v: Viewer): Message[] {
    const mine = this.list(v.tenant).filter(m => m.from === 'client'), sup = this.platformTenant && v.tenant !== this.platformTenant ? this.list(this.platformTenant).filter(m => m.from === 'supplier' && this.forClient(m, v.tenant)) : [];
    return [...mine, ...sup].filter(m => !m.withdrawnAt && this.forUser(m, v)).sort((a, b) => a.startsAt < b.startsAt ? 1 : -1);
  }
  private show(m: Message, seen?: { v: number; at: string }) { return { id: m.id, from: m.from, kind: m.kind, kindLabel: KINDS[m.kind], title: m.title, body: m.body, startsAt: m.startsAt, endsAt: m.endsAt, mustConfirm: m.mustConfirm, about: m.about, changed: !!m.updatedAt && m.version > 1, seenAt: seen && seen.v >= m.version ? seen.at : undefined }; }

  /** What the banner shows this user now: messages that are running and that they have not dismissed or confirmed. Urgent first. */
  current(v: Viewer, now = Date.now()) {
    const at = new Date(now).toISOString(), seen = this.seen(v.tenant, v.username), rank = (m: Message) => m.kind === 'urgent' ? 0 : m.mustConfirm ? 1 : 2;
    return this.addressed(v).filter(m => m.startsAt <= at && (!m.endsAt || m.endsAt > at) && !((seen[m.id]?.v ?? 0) >= m.version)).sort((a, b) => rank(a) - rank(b) || (a.startsAt < b.startsAt ? 1 : -1)).map(m => this.show(m));
  }
  /** The user's Messages list: everything addressed to them that has started, for the last 90 days, read or not. */
  inbox(v: Viewer, now = Date.now()) {
    const at = new Date(now).toISOString(), since = new Date(now - 90 * 86_400_000).toISOString(), seen = this.seen(v.tenant, v.username);
    return this.addressed(v).filter(m => m.startsAt <= at && (!m.endsAt || m.endsAt >= since)).map(m => ({ ...this.show(m, seen[m.id]), running: !m.endsAt || m.endsAt > at }));
  }
  /** The user dismisses a message, or confirms having read it. */
  markSeen(v: Viewer, id: string, now = Date.now()) {
    const m = this.addressed(v).find(x => x.id === id); if (!m) throw new HttpError(404, 'no such message');
    const seen = this.seen(v.tenant, v.username); if ((seen[id]?.v ?? 0) >= m.version) return { ok: true };
    seen[id] = { v: m.version, at: new Date(now).toISOString() };
    const live = new Set(this.addressed(v).map(x => x.id)); for (const k of Object.keys(seen)) if (!live.has(k)) delete seen[k];          // forget messages that are gone, so this stays small
    this.store.setSetting(v.tenant, seenKey(v.username), JSON.stringify(seen));
    this.store.audit(v.tenant, v.username, m.mustConfirm ? 'messages.confirm' : 'messages.dismiss', { id, title: m.title, from: m.from });   // who read which message, and when, is on the audit trail
    return { ok: true };
  }

  /** Who a message reaches in one client, and who of them has dismissed or confirmed it. */
  private reach(m: Message, tenant: string) {
    const users = this.usersOf(tenant).filter(u => this.forUser(m, { tenant, username: u.username, type: u.type }));
    const seen = users.filter(u => (this.seen(tenant, u.username)[m.id]?.v ?? 0) >= m.version).map(u => u.username);
    return { users: users.map(u => u.username), seen };
  }
  /** The sender's list, newest first, with how many people each message reaches and how many have seen it. */
  sent(from: 'supplier' | 'client', tenant: string, now = Date.now()) {
    const owner = from === 'supplier' ? this.platformTenant : tenant; if (!owner) return [];
    const at = new Date(now).toISOString();
    return this.list(owner).filter(m => m.from === from).sort((a, b) => a.createdAt < b.createdAt ? 1 : -1).map(m => {
      const where = from === 'client' ? [tenant] : this.clients().filter(c => c !== this.platformTenant && this.forClient(m, c)), per = where.map(c => ({ client: c, ...this.reach(m, c) }));
      const state = m.withdrawnAt ? 'withdrawn' : m.startsAt > at ? 'waiting' : m.endsAt && m.endsAt <= at ? 'ended' : 'running';
      return { ...m, kindLabel: KINDS[m.kind], state, reaches: per.reduce((n, p) => n + p.users.length, 0), seenBy: per.reduce((n, p) => n + p.seen.length, 0), clients: where.length,
        notSeen: from === 'client' ? per[0].users.filter(u => !per[0].seen.includes(u)) : undefined, seenNames: from === 'client' ? per[0].seen : undefined,
        perClient: from === 'supplier' ? per.map(p => ({ client: p.client, reaches: p.users.length, seenBy: p.seen.length })) : undefined };
    });
  }
  /** What a sender can choose from: the kinds of message, and for a client its user types and users. */
  options(tenant: string) { const users = this.usersOf(tenant), types = new Map<string, string>(); for (const u of users) types.set(u.type, u.typeLabel); return { kinds: Object.entries(KINDS).map(([id, name]) => ({ id, name })), types: [...types].map(([id, name]) => ({ id, name, users: users.filter(u => u.type === id).length })), users: users.map(u => ({ username: u.username, typeLabel: u.typeLabel })) }; }
}
