// The access profile roster (a person's profile changes on set dates, for shift work) and the access chart
// (what a group or a profile allows: which areas, on which days, at what times).
import { randomUUID } from 'node:crypto';
import type { Person, Schedule } from './types.ts';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';
import { siteOffset } from './reports.ts';
import { weekOf, mergeBands as merge, type DayBands } from './schedule.ts';
export { weekOf, type DayBands };

const DATE = /^\d{4}-\d\d-\d\d$/;
/** `time` (HH:MM, site time) puts the entry into force at that time on its date instead of at the start of the day; Shift Register writes those. */
export interface RosterEntry { id: string; from: string; profileId: string | null; time?: string }
export interface AccessChart {
  kind: 'group' | 'profile'; id: string; name: string; people: number;
  /** For a profile: the groups in it. */ groups: { id: string; name: string; schedule: string; /** What its schedule does on a public holiday. */ onHoliday: string }[];
  /** The account's public holidays that count for access control. */ publicHolidays: { date: string; name: string; yearly: boolean }[];
  areas: { areaId: string; terminals: string[]; /** Sunday first. */ days: DayBands[]; always: boolean; via: string[] }[];
  /** Dates on which a schedule used here is closed all day. */ holidays: string[];
}
export class ProfileService {
  private svc: AccessService;
  constructor(svc: AccessService) { this.svc = svc; }
  private get store() { return this.svc.store; }
  private today(tenant: string, now: number) { return new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString().slice(0, 10); }

  // ---- roster
  /** From `from`, the person has this profile (null: none) until the next entry. One entry per date. */
  addRoster(tenant: string, personId: string, input: any, actor = 'system', now = Date.now()): Person {
    const p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    if (p.kind === 'visitor') throw new HttpError(400, 'the roster is for employees and contractors'); if (p.status === 'deleted') throw new HttpError(409, 'this person is deleted: restore them first');
    const from = String(input?.from ?? ''); if (!DATE.test(from) || Number.isNaN(Date.parse(from + 'T00:00:00Z'))) throw new HttpError(400, 'give the date the profile starts, like 2027-01-31');
    if (from < this.today(tenant, now)) throw new HttpError(400, 'that date has passed: a roster entry starts today or later');
    const profileId: string | null = input?.profileId ? String(input.profileId) : null;
    if (profileId && !this.svc.listProfiles(tenant).some(x => x.id === profileId)) throw new HttpError(400, 'unknown access profile');
    const rest = (p.profileRoster ?? []).filter(r => r.from !== from); if (rest.length >= 60) throw new HttpError(400, 'at most 60 roster entries per person: remove the ones that have passed');
    const entry: RosterEntry = { id: randomUUID(), from, profileId };
    this.store.savePerson({ ...p, profileRoster: [...rest, entry].sort((a, b) => a.from < b.from ? -1 : 1) });
    this.store.audit(tenant, actor, 'person.roster_add', { id: p.id, from, profile: profileId ? this.svc.listProfiles(tenant).find(x => x.id === profileId)!.name : null });
    this.apply(tenant, now);                                          // one that starts today takes effect now
    return this.store.getPerson(tenant, personId)!;
  }
  /** The same entry for many people at once: a shift team moving to another profile on a date. */
  addRosterMany(tenant: string, personIds: unknown, input: any, actor = 'system', now = Date.now()): { added: number; skipped: { personId: string; why: string }[] } {
    if (!Array.isArray(personIds) || !personIds.length || !personIds.every(x => typeof x === 'string')) throw new HttpError(400, 'choose the people');
    if (personIds.length > 2000) throw new HttpError(400, 'at most 2000 people at a time');
    let added = 0; const skipped: { personId: string; why: string }[] = [];
    for (const id of [...new Set(personIds as string[])]) { try { this.addRoster(tenant, id, input, actor, now); added++; } catch (e: any) { if (/starts|unknown access profile|passed/.test(e.message)) throw e; skipped.push({ personId: id, why: e.message }); } }
    return { added, skipped };
  }
  removeRoster(tenant: string, personId: string, entryId: string, actor = 'system'): Person {
    const p = this.store.getPerson(tenant, personId); if (!p) throw new HttpError(404, 'person not found');
    const hit = (p.profileRoster ?? []).find(r => r.id === entryId); if (!hit) throw new HttpError(404, 'that roster entry was not found');
    const next = { ...p, profileRoster: p.profileRoster!.filter(r => r.id !== entryId) }; this.store.savePerson(next);
    this.store.audit(tenant, actor, 'person.roster_remove', { id: p.id, from: hit.from }); return next;   // the profile in force stays until changed
  }
  /** Put into force the roster entries whose date has come. Run every minute; cheap. */
  apply(tenant: string, now = Date.now()): number {
    const today = this.today(tenant, now), clock = new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString().slice(11, 16), key = (r: { from: string; time?: string }) => r.from + ' ' + (r.time ?? ''), names = new Map(this.svc.listProfiles(tenant).map(x => [x.id, x.name])); let n = 0;
    for (const p of this.store.listPeople(tenant)) {
      if (!p.profileRoster?.length || p.status === 'deleted') continue;
      const due = [...p.profileRoster].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0).filter(r => r.from < today || (r.from === today && (!(r as RosterEntry).time || (r as RosterEntry).time! <= clock))).pop(); if (!due || p.rosterApplied === due.id) continue;
      if (due.profileId && !names.has(due.profileId)) continue;       // its profile was removed: nothing to apply
      // entries older than the one now in force have done their work
      this.svc.setPersonProfile(tenant, p.id, due.profileId, 'roster', { rosterApplied: due.id, profileRoster: p.profileRoster.filter(r => key(r) >= key(due)) }); n++;
    }
    return n;
  }
  applyAll(now = Date.now()) { let n = 0; for (const t of this.store.tenants()) { try { n += this.apply(t, now); } catch (e) { console.error('roster error', t, e); } } return n; }
  /** Who is on which profile, and what is coming, for the roster screen. */
  roster(tenant: string, keep?: (p: Person) => boolean) {
    const names = new Map(this.svc.listProfiles(tenant).map(x => [x.id, x.name]));
    return this.store.listPeople(tenant).filter(p => p.kind !== 'visitor' && p.status !== 'deleted' && (!keep || keep(p))).map(p => ({ id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), employeeNo: p.employeeNo ?? '', department: p.department ?? '', status: p.status,
      profileId: p.profileId ?? null, profile: p.profileId ? names.get(p.profileId) ?? '' : '', upcoming: (p.profileRoster ?? []).filter(r => r.id !== p.rosterApplied).map(r => ({ id: r.id, from: r.from, profileId: r.profileId, profile: r.profileId ? names.get(r.profileId) ?? 'removed profile' : 'No profile' })) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---- the access chart
  chart(tenant: string, kind: string, id: string): AccessChart {
    const groups = this.store.listGroups(tenant), schedules = new Map(this.store.listSchedules(tenant).map(s => [s.id, s])), devices = this.store.listDevices(tenant);
    const prof = kind === 'profile' ? this.svc.listProfiles(tenant).find(x => x.id === id) : undefined, one = kind === 'group' ? groups.find(g => g.id === id) : undefined;
    if (!prof && !one) throw new HttpError(404, kind === 'profile' ? 'access profile not found' : 'access group not found');
    const used = prof ? groups.filter(g => prof.groupIds.includes(g.id)) : [one!];
    const areas = new Map<string, { days: DayBands[]; via: string[] }>(), holidays = new Set<string>();
    for (const g of used) {
      const s = g.scheduleId ? schedules.get(g.scheduleId) : undefined, week = weekOf(s); for (const h of s?.holidays ?? []) holidays.add(h);
      for (const a of g.areaIds) { const cur = areas.get(a) ?? { days: Array.from({ length: 7 }, () => [] as DayBands), via: [] }; cur.days = cur.days.map((d, i) => merge([...d, ...week[i].map(b => [...b] as [number, number])])); cur.via.push(g.name); areas.set(a, cur); }
    }
    const people = this.store.listPeople(tenant).filter(p => p.status !== 'deleted' && (prof ? p.profileId === prof.id : p.accessGroupIds.includes(one!.id))).length;
    return { kind: prof ? 'profile' : 'group', id, name: (prof ?? one!).name, people, holidays: [...holidays].sort(),
      groups: used.map(g => { const s = g.scheduleId ? schedules.get(g.scheduleId) : undefined; return { id: g.id, name: g.name, schedule: g.scheduleId ? s?.name ?? 'removed schedule' : 'Always',
        onHoliday: !s || !s.onHoliday || s.onHoliday === 'normal' ? 'as a normal day' : s.onHoliday === 'closed' ? 'closed' : (s.holidayWindows ?? []).map(w => `${w.start}–${w.end}`).join(', ') }; }),
      publicHolidays: this.svc.holidays.list(tenant).filter(h => h.access).map(h => ({ date: h.date, name: h.name, yearly: !!h.yearly })),
      areas: [...areas.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([areaId, v]) => ({ areaId, terminals: devices.filter(d => d.areaId === areaId).map(d => d.name), days: v.days, always: v.days.every(d => d.length === 1 && d[0][0] === 0 && d[0][1] === 1440), via: v.via })) };
  }
}
