// Staff invitations. A host invites an employee or contractor into the host's own visitor areas for a set time:
// someone who works in Building A is asked to a meeting in Building B by a host of Building B.
//  - The invitation always opens the host's own visitor areas (the host's access group for visitors, or the
//    account's standard visitor group when the host has none of their own). There is no choice of area, so a host
//    cannot invite anyone to a place they do not host.
//  - Nobody can invite themselves.
//  - It runs from a start time to an end time, and optionally for a number of transactions. When the time is up,
//    the number is reached or it is cancelled, the access is taken away again.
//  - The guest keeps everything they already had. Only what the invitation added is removed afterwards.
import { randomUUID } from 'node:crypto';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import type { AccessEvent, Person } from './types.ts';

export type InviteState = 'planned' | 'active' | 'ended' | 'used' | 'cancelled';
export interface StaffInvite {
  id: string; hostPersonId: string; hostName: string; guestPersonId: string; guestName: string; guestDepartment?: string;
  groupId: string; groupName: string; purpose: string; from: string; to: string;
  /** How many transactions the guest may make in the invited areas. Absent: as many as they like until the end time. */ maxUses?: number; used: number;
  state: InviteState; createdBy: string; createdAt: string; startedAt?: string; endedAt?: string; endedBy?: string;
  /** Whether the invitation put the group on the guest (false: they had it already, so nothing is taken away at the end). */ added?: boolean;
  /** The areas the invitation opened that the guest could not enter before. Transactions are counted there only. */ areas?: string[];
}
export const INVITE_STATES: Record<InviteState, string> = { planned: 'Planned', active: 'In force', ended: 'Ended', used: 'Used up', cancelled: 'Cancelled' };
const KEEP = 1000, MAX_DAYS = 31, DAY = 86_400_000;
const tidy = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const nameOf = (p: Person) => `${p.firstName} ${p.lastName}`.trim();
const staff = (p?: Person): p is Person => !!p && p.status === 'active' && (p.kind === 'employee' || p.kind === 'contractor');

export class StaffInviteService {
  private svc: AccessService;
  /** The account's standard access group for visitors, used for a host with no group of their own. */ standardGroup?: (tenant: string) => string | undefined;
  /** Tell the guest (an email, say). Absent: nobody is told. */ tell?: (tenant: string, guest: Person, subject: string, text: string) => void;
  /** Which clients have an invitation that is planned or in force, so an ordinary day's swipes cost nothing. */ private live = new Map<string, boolean>();
  constructor(svc: AccessService) {
    this.svc = svc;
    svc.subscribe((t, e) => { try { this.onEvent(t, e); } catch (err) { console.error('staff invitation error', t, err); } });
  }

  private all(tenant: string): StaffInvite[] { try { const v = JSON.parse(this.svc.store.getSetting(tenant, 'invites') ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
  private save(tenant: string, list: StaffInvite[]) {
    const open = list.filter(i => i.state === 'planned' || i.state === 'active'), done = list.filter(i => i.state !== 'planned' && i.state !== 'active').slice(-KEEP);
    this.svc.store.setSetting(tenant, 'invites', JSON.stringify([...done, ...open])); this.live.set(tenant, open.length > 0);
  }
  /** Invitations, newest first. With `hostId`, only that host's. `keep` narrows to people a limited user may see. */
  list(tenant: string, hostId?: string, keep?: (personId: string) => boolean): StaffInvite[] {
    return this.all(tenant).filter(i => (!hostId || i.hostPersonId === hostId) && (!keep || keep(i.hostPersonId) || keep(i.guestPersonId))).reverse();
  }

  /** The areas a host's visitors may enter: the group, and its name. */
  private groupOf(tenant: string, host: Person) {
    const groups = this.svc.store.listGroups(tenant), id = host.hostGroupId && groups.some(g => g.id === host.hostGroupId) ? host.hostGroupId : this.standardGroup?.(tenant), g = groups.find(x => x.id === id);
    if (!g) throw new HttpError(409, `${nameOf(host)} has no visitor areas yet. Give them an access group for their visitors on their record under People, or set the standard visitor group.`);
    return g;
  }
  /** The hosts an invitation can be made for, each with the areas it would open. */
  hosts(tenant: string, keep?: (personId: string) => boolean) {
    return this.svc.store.listPeople(tenant).filter(p => staff(p) && p.canHost && (!keep || keep(p.id))).map(p => { try { const g = this.groupOf(tenant, p); return { id: p.id, name: nameOf(p), department: p.department ?? '', groupId: g.id, groupName: g.name, areas: [...g.areaIds] }; } catch { return undefined; } })
      .filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => a.name.localeCompare(b.name));
  }
  /** People who can be invited, by part of a name or employee number. Only what is needed to pick the right person. */
  guests(tenant: string, search: string, exceptId?: string) {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean); if (words.join('').length < 2) return [];
    return this.svc.store.listPeople(tenant).filter(p => staff(p) && p.id !== exceptId && words.every(w => `${p.firstName} ${p.lastName} ${p.employeeNo ?? ''}`.toLowerCase().includes(w)))
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b))).slice(0, 20).map(p => ({ id: p.id, name: nameOf(p), department: p.department ?? '', employeeNo: p.employeeNo ?? '', kind: p.kind }));
  }

  /** Make an invitation. The areas are the host's own; the guest is any other employee or contractor. */
  invite(tenant: string, input: any, actor: string, now = Date.now()): StaffInvite {
    const host = this.svc.store.getPerson(tenant, String(input?.hostPersonId ?? '')), guest = this.svc.store.getPerson(tenant, String(input?.guestPersonId ?? ''));
    if (!staff(host)) throw new HttpError(400, 'choose the host');
    if (!host.canHost) throw new HttpError(403, `${nameOf(host)} is not a host. Tick "May host visitors" on their record under People first.`);
    if (!staff(guest)) throw new HttpError(400, 'choose an employee or contractor who is active');
    if (guest.id === host.id) throw new HttpError(400, 'A host cannot invite themselves.');
    const group = this.groupOf(tenant, host), from = Date.parse(String(input?.from ?? '')), to = Date.parse(String(input?.to ?? ''));
    if (Number.isNaN(from) || Number.isNaN(to)) throw new HttpError(400, 'give the date with a start time and an end time');
    if (to <= from) throw new HttpError(400, 'the end time must be after the start time');
    if (to <= now) throw new HttpError(400, 'that time has already passed');
    if (to - from > MAX_DAYS * DAY) throw new HttpError(400, `an invitation can run for at most ${MAX_DAYS} days`);
    let maxUses: number | undefined;
    if (input?.maxUses !== undefined && input.maxUses !== null && input.maxUses !== '') { maxUses = Number(input.maxUses); if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 999) throw new HttpError(400, 'the number of transactions must be a whole number from 1 to 999'); }
    const list = this.all(tenant);
    if (list.some(i => (i.state === 'planned' || i.state === 'active') && i.guestPersonId === guest.id && i.groupId === group.id && Date.parse(i.from) < to && Date.parse(i.to) > from)) throw new HttpError(409, `${nameOf(guest)} already has an invitation to ${group.name} at that time.`);
    const inv: StaffInvite = { id: randomUUID(), hostPersonId: host.id, hostName: nameOf(host), guestPersonId: guest.id, guestName: nameOf(guest), guestDepartment: guest.department, groupId: group.id, groupName: group.name,
      purpose: tidy(input?.purpose, 200), from: new Date(from).toISOString(), to: new Date(to).toISOString(), maxUses, used: 0, state: 'planned', createdBy: actor, createdAt: new Date(now).toISOString() };
    this.save(tenant, [...list, inv]);
    this.svc.store.audit(tenant, actor, 'invite.create', { id: inv.id, host: host.id, guest: guest.id, group: group.id, from: inv.from, to: inv.to, maxUses });
    try { this.tell?.(tenant, guest, `Invitation from ${inv.hostName}`, `${inv.hostName} has invited you to ${inv.groupName}${inv.purpose ? ` (${inv.purpose})` : ''}. Your access there opens at ${inv.from} and ends at ${inv.to}${maxUses ? `, for ${maxUses} transaction${maxUses === 1 ? '' : 's'}` : ''}.`); } catch { /* telling the guest is a courtesy */ }
    this.tick(tenant, now);                                                 // an invitation that starts now is in force at once
    return this.all(tenant).find(i => i.id === inv.id)!;
  }
  /** Cancel an invitation that is planned or in force. A host can cancel their own only. */
  cancel(tenant: string, id: string, actor: string, hostId?: string, now = Date.now()): StaffInvite {
    const list = this.all(tenant), inv = list.find(i => i.id === id && (!hostId || i.hostPersonId === hostId)); if (!inv) throw new HttpError(404, 'invitation not found');
    if (inv.state !== 'planned' && inv.state !== 'active') throw new HttpError(409, 'this invitation has already ended');
    this.finish(tenant, inv, 'cancelled', now, actor); this.save(tenant, list);
    this.svc.store.audit(tenant, actor, 'invite.cancel', { id }); return inv;
  }

  /** The areas a set of groups opens. */
  private areasOf(tenant: string, groupIds: string[]) { const groups = this.svc.store.listGroups(tenant); return new Set(groupIds.flatMap(id => groups.find(g => g.id === id)?.areaIds ?? [])); }
  private start(tenant: string, inv: StaffInvite, now: number) {
    const p = this.svc.store.getPerson(tenant, inv.guestPersonId), group = this.svc.store.listGroups(tenant).find(g => g.id === inv.groupId);
    if (!staff(p) || !group) return this.finish(tenant, inv, 'ended', now, 'system');   // the guest has left or been suspended, or the group no longer exists
    const had = this.areasOf(tenant, p.accessGroupIds), own = p.ownGroupIds ?? p.accessGroupIds;
    inv.areas = group.areaIds.filter(a => !had.has(a)); inv.added = !p.accessGroupIds.includes(group.id);
    if (inv.added) this.svc.savePerson(tenant, { ...p, ownGroupIds: [...own, group.id] } as any, 'invitation');
    inv.state = 'active'; inv.startedAt = new Date(now).toISOString();
  }
  private finish(tenant: string, inv: StaffInvite, state: InviteState, now: number, by: string) {
    if (inv.state === 'active' && inv.added) {
      const still = this.all(tenant).some(i => i.id !== inv.id && i.state === 'active' && i.added && i.guestPersonId === inv.guestPersonId && i.groupId === inv.groupId);   // another invitation of theirs still needs it
      const p = this.svc.store.getPerson(tenant, inv.guestPersonId), own = p ? p.ownGroupIds ?? p.accessGroupIds : [];
      if (p && !still && own.includes(inv.groupId)) this.svc.savePerson(tenant, { ...p, ownGroupIds: own.filter(g => g !== inv.groupId) } as any, 'invitation');
    }
    inv.state = state; inv.endedAt = new Date(now).toISOString(); inv.endedBy = by;
  }
  /** Bring invitations into force when their time comes and end them when it is over. Run every minute. */
  tick(tenant: string, now = Date.now()): number {
    if (this.live.get(tenant) === false) return 0;
    const list = this.all(tenant); let changed = 0;
    for (const inv of list) {
      if (inv.state === 'planned' && Date.parse(inv.to) <= now) { this.finish(tenant, inv, 'ended', now, 'system'); changed++; }
      else if (inv.state === 'planned' && Date.parse(inv.from) <= now) { this.start(tenant, inv, now); changed++; }
      else if (inv.state === 'active' && Date.parse(inv.to) <= now) { this.finish(tenant, inv, 'ended', now, 'system'); changed++; }
    }
    if (changed) this.save(tenant, list); else this.live.set(tenant, list.some(i => i.state === 'planned' || i.state === 'active'));
    return changed;
  }
  tickAll(now = Date.now()) { for (const t of this.svc.store.tenants()) { try { this.tick(t, now); } catch (e) { console.error('staff invitation error', t, e); } } }

  /** A granted transaction by a guest, in an area the invitation opened for them, counts towards its number. */
  private onEvent(tenant: string, e: AccessEvent, now = Date.now()) {
    if (e.type !== 'access_granted' || !e.userId || !e.areaId || this.live.get(tenant) === false) return;
    const list = this.all(tenant), inv = list.find(i => i.state === 'active' && i.guestPersonId === e.userId && i.areas?.includes(e.areaId!) && e.time >= i.startedAt! && e.time < i.to);
    if (!inv) { this.live.set(tenant, list.some(i => i.state === 'planned' || i.state === 'active')); return; }
    inv.used++;
    if (inv.maxUses && inv.used >= inv.maxUses) this.finish(tenant, inv, 'used', now, 'system');
    this.save(tenant, list);
  }
}
