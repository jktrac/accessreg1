// Certificates, medicals, inductions, permits and licences: things a person holds that run out.
// Each kind has its own notice period, and may refuse access once it has expired. A person's items are kept on their record.
import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Person } from './types.ts';
import { HttpError } from './service.ts';
import { siteOffset } from './reports.ts';

export const CATEGORIES: Record<string, string> = { certification: 'Certification', medical: 'Medical', induction: 'Induction', permit: 'Permit', licence: 'Licence', other: 'Other' };
export interface ComplianceType { id: string; name: string; category: string; /** Warn this many days before it expires. */ noticeDays: number; /** Once expired: only warn, or refuse access at every terminal. */ onExpiry: 'warn' | 'refuse' }
export type ItemStatus = 'valid' | 'due' | 'expired';
export interface ItemView { personId: string; type: string; category: string; ref?: string; issuedAt?: string; expiresAt: string; expires: string; daysLeft: number; status: ItemStatus; noticeDays: number; refuses: boolean }
const DEFAULT_NOTICE = 30, DAY = 86_400_000;

export class ComplianceService {
  private store: Store; private cache = new Map<string, ComplianceType[]>();
  /** Called when someone's standing changed (an item ran out, or came into its notice period), so terminals are told. */ onChange?: (tenant: string, personId: string) => void;
  /** Sends a notice by email to the users who chose to get it, and to the addresses given. Set by the app. */ mail?: (tenant: string, subject: string, text: string, extraTo: string[], now: number) => void;
  /** Whether a client's licence includes this. Absent: always. */ licensed?: (tenant: string) => boolean;
  /** Who else hears about a person's items: their manager and supervisors. Set by the service. */ leads?: (tenant: string) => (p: Person) => Person[];
  constructor(store: Store) { this.store = store; }
  private on(tenant: string) { return !this.licensed || this.licensed(tenant); }

  types(tenant: string): ComplianceType[] { let t = this.cache.get(tenant); if (!t) { const raw = this.store.getSetting(tenant, 'compliance.types'); t = raw ? JSON.parse(raw) as ComplianceType[] : []; this.cache.set(tenant, t); } return t; }
  saveType(tenant: string, input: any, actor = 'system'): ComplianceType {
    const all = this.types(tenant), cur = input?.id ? all.find(t => t.id === input.id) : undefined; if (input?.id && !cur) throw new HttpError(404, 'not found');
    const name = String(input?.name ?? '').trim(); if (!name || name.length > 60) throw new HttpError(400, 'give it a name (up to 60 characters), such as "First aid level 1"');
    if (all.some(t => t.id !== cur?.id && t.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, `"${name}" is already in the list`);
    const category = String(input.category ?? cur?.category ?? 'other'); if (!(category in CATEGORIES)) throw new HttpError(400, 'choose the kind from the list');
    const noticeDays = input.noticeDays === undefined || input.noticeDays === '' ? cur?.noticeDays ?? DEFAULT_NOTICE : Number(input.noticeDays); if (!Number.isInteger(noticeDays) || noticeDays < 0 || noticeDays > 365) throw new HttpError(400, 'the notice period must be 0 to 365 days');
    const onExpiry = input.onExpiry === undefined ? cur?.onExpiry ?? 'warn' : input.onExpiry; if (onExpiry !== 'warn' && onExpiry !== 'refuse') throw new HttpError(400, 'on expiry: warn or refuse');
    if (!cur && all.length >= 200) throw new HttpError(400, 'at most 200 kinds');
    const t: ComplianceType = { id: cur?.id ?? randomUUID(), name, category, noticeDays, onExpiry }, next = [...all.filter(x => x.id !== t.id), t].sort((a, b) => a.name.localeCompare(b.name));
    this.store.setSetting(tenant, 'compliance.types', JSON.stringify(next)); this.cache.set(tenant, next);
    if (cur && cur.name !== name) for (const p of this.store.listPeople(tenant)) if ((p.permits ?? []).some(i => i.type.toLowerCase() === cur.name.toLowerCase())) this.store.savePerson({ ...p, permits: p.permits!.map(i => i.type.toLowerCase() === cur.name.toLowerCase() ? { ...i, type: name } : i) });   // a renamed kind keeps its items
    this.store.audit(tenant, actor, 'compliance.type', { name, category, noticeDays, onExpiry }); this.sweep(tenant); return t;
  }
  removeType(tenant: string, id: string, actor = 'system') {
    const all = this.types(tenant), t = all.find(x => x.id === id); if (!t) throw new HttpError(404, 'not found');
    const next = all.filter(x => x.id !== id); this.store.setSetting(tenant, 'compliance.types', JSON.stringify(next)); this.cache.set(tenant, next);
    this.store.audit(tenant, actor, 'compliance.type_delete', { name: t.name }); this.sweep(tenant);   // items of that kind stay on people's records, with the standard notice period, and no longer refuse access
  }
  today(tenant: string, now = Date.now()) { return new Date(now + siteOffset(this.store, tenant) * 60_000).toISOString().slice(0, 10); }
  /** A person's items as they stand today. An item is good up to and including its expiry date (the site's own date). */
  of(tenant: string, p: Person, now = Date.now()): ItemView[] {
    if (!p.permits?.length) return [];
    const types = new Map(this.types(tenant).map(t => [t.name.toLowerCase(), t])), today = this.today(tenant, now), off = siteOffset(this.store, tenant);
    return p.permits.map(i => { const t = types.get(i.type.toLowerCase()), expires = new Date(Date.parse(i.expiresAt) + off * 60_000).toISOString().slice(0, 10), daysLeft = Math.round((Date.parse(expires) - Date.parse(today)) / DAY), noticeDays = t?.noticeDays ?? DEFAULT_NOTICE;
      return { personId: p.id, type: t?.name ?? i.type, category: t?.category ?? 'other', ref: (i as any).ref, issuedAt: (i as any).issuedAt, expiresAt: i.expiresAt, expires, daysLeft, status: daysLeft < 0 ? 'expired' : daysLeft <= noticeDays ? 'due' : 'valid', noticeDays, refuses: t?.onExpiry === 'refuse' } as ItemView; })
      .sort((a, b) => a.daysLeft - b.daysLeft);
  }
  /** Why this person is refused at the terminals, when something that must be valid has run out. */
  blockedBy(tenant: string, p: Person, now = Date.now()): string | undefined {
    if (!this.on(tenant) || p.kind === 'visitor') return undefined; const bad = this.of(tenant, p, now).filter(i => i.status === 'expired' && i.refuses);
    return bad.length ? `${bad.map(i => i.type).join(', ')} expired` : undefined;
  }
  /** A short line for terminals that can show a message when a person transacts. */
  messageFor(tenant: string, p: Person, now = Date.now()): string | undefined {
    if (!this.on(tenant)) return undefined; const due = this.of(tenant, p, now).filter(i => i.status !== 'valid'); if (!due.length) return undefined;
    const one = (i: ItemView) => i.status === 'expired' ? `${i.type} expired` : i.daysLeft === 0 ? `${i.type} expires today` : `${i.type} expires in ${i.daysLeft} day${i.daysLeft === 1 ? '' : 's'}`;
    return (due.length > 2 ? `${one(due[0])}; ${due.length - 1} more` : due.map(one).join('; ')).slice(0, 120);
  }
  /** Every item of everyone still on file, for the lists and reports. */
  list(tenant: string, now = Date.now()): (ItemView & { person: Person })[] { return this.store.listPeople(tenant).filter(p => p.status !== 'deleted').flatMap(p => this.of(tenant, p, now).map(i => ({ ...i, person: p }))); }
  /**
   * Once a day per account (and when the kinds change): tell the terminals about everyone whose standing changed, and email what
   * is newly due or newly expired. `extra` gives the people to tell as well for one person: their manager and supervisors.
   */
  /** Told once when an item comes due, and once when it runs out (webhooks). */ onItem?: (tenant: string, p: Person, item: ItemView) => void;
  sweep(tenant: string, now = Date.now(), extra?: (p: Person) => Person[]): { changed: number; due: number; expired: number } {
    const out = { changed: 0, due: 0, expired: 0 }; if (!this.on(tenant)) return out;
    const before: Record<string, string> = JSON.parse(this.store.getSetting(tenant, 'compliance.state') ?? '{}'), after: Record<string, string> = {}, seen: Record<string, string> = JSON.parse(this.store.getSetting(tenant, 'compliance.told') ?? '{}'), told: Record<string, string> = {};
    extra ??= this.leads?.(tenant); const lines = new Map<string, { to: Set<string>; text: string[] }>(), all: string[] = [];
    for (const p of this.store.listPeople(tenant)) {
      if (p.status === 'deleted' || p.kind === 'visitor') continue; const items = this.of(tenant, p, now); if (!items.length) continue;
      const state = (this.blockedBy(tenant, p, now) ? 'B|' : '') + (this.messageFor(tenant, p, now) ?? ''); if (state) after[p.id] = state;
      for (const i of items) { if (i.status === 'valid') continue; const k = `${p.id}|${i.type}|${i.expires}`; told[k] = i.status; if (seen[k] === i.status) continue;   // said once when it comes due, once when it runs out
        if (i.status === 'due') out.due++; else out.expired++;
        try { this.onItem?.(tenant, p, i); } catch (e) { console.error('compliance listener error', e); }
        const line = `  ${p.firstName} ${p.lastName}${p.employeeNo ? ` (${p.employeeNo})` : ''}${p.department ? `, ${p.department}` : ''}: ${i.type} ${i.status === 'expired' ? `EXPIRED on ${i.expires}` + (i.refuses ? ' - access is now refused' : '') : `expires on ${i.expires} (${i.daysLeft} day${i.daysLeft === 1 ? '' : 's'})`}`;
        all.push(line); for (const lead of extra?.(p) ?? []) if (lead.email) { const e = lines.get(lead.email) ?? { to: new Set([lead.email]), text: [] }; e.text.push(line); lines.set(lead.email, e); } }
    }
    for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[id] !== after[id]) { out.changed++; this.onChange?.(tenant, id); }
    this.store.setSetting(tenant, 'compliance.state', JSON.stringify(after)); this.store.setSetting(tenant, 'compliance.told', JSON.stringify(told));
    const subject = (n: number) => `${n} certificate${n === 1 ? '' : 's'}, medical${n === 1 ? '' : 's'} or permit${n === 1 ? '' : 's'} due or expired`;
    if (all.length) this.mail?.(tenant, subject(all.length), 'These need attention:\n\n' + all.sort().join('\n'), [], now);
    for (const [addr, e] of lines) this.mail?.(tenant, subject(e.text.length), 'These people in your department or branch need attention:\n\n' + e.text.sort().join('\n'), [addr], now);
    return out;
  }
  /** Run the daily look for every account, once per site day. */
  tick(tenants: string[], now = Date.now(), extra?: (tenant: string) => (p: Person) => Person[]) { for (const t of tenants) { const d = this.today(t, now); if (this.store.getSetting(t, 'compliance.day') === d) continue; this.store.setSetting(t, 'compliance.day', d); try { this.sweep(t, now, extra?.(t)); } catch (e) { console.error('compliance sweep error', t, e); } } }
}
