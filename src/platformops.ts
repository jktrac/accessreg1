// The supplier's side of running the service: who on the supplier's staff may sign in and how safely, a full record of
// what the supplier's staff did (on the supplier's own account and inside client accounts), and the health of the
// whole environment on one screen.
//
// Two-factor sign-in for supplier staff is required when the platform owner switches it on in the console, or when the
// server is started with ACCESSCTL_PLATFORM_2FA=1, which nobody can switch off from the screen. While it is required,
// a supplier account that has not set up two-factor can sign in only to set it up: every other request is refused.

import { statSync } from 'node:fs';
import type { Store } from './store.ts';
import type { AccessService } from './service.ts';
import { HttpError } from './service.ts';

const KEY = 'platform.security', DAY = 86_400_000;
export interface OpsInfo { version: string; startedAt: number; database: 'SQLite' | 'PostgreSQL'; dbPath?: string; publicUrl?: string; force2fa: boolean; https: boolean; demo: boolean; /** Set when the server runs as an active copy with standbys (ha.ts). */ ha?: import('./ha.ts').Ha }
type Level = 'ok' | 'attention' | 'problem';
export interface Check { level: Level; what: string; detail: string; client?: string }

export class PlatformOps {
  private store: Store; private svc: AccessService; private lic: any; private tenant: string; private info: OpsInfo; private backup?: { status(): any }; private clientBackups?: import('./tenantbackup.ts').TenantBackups;
  constructor(store: Store, svc: AccessService, lic: any, platformTenant: string, info: OpsInfo, backup?: { status(): any }, clientBackups?: import('./tenantbackup.ts').TenantBackups) { this.clientBackups = clientBackups; this.store = store; this.svc = svc; this.lic = lic; this.tenant = platformTenant; this.info = info; this.backup = backup; }

  security(): { require2fa: boolean; forced: boolean } {
    let v: any = {}; try { v = JSON.parse(this.store.getSetting(this.tenant, KEY) ?? '{}'); } catch { v = {}; }
    return { require2fa: this.info.force2fa || v.require2fa === true, forced: this.info.force2fa };
  }
  /** Only a platform owner who has two-factor on may require it of everyone: otherwise they would lock themselves into setting it up with nobody to help. */
  setSecurity(input: any, actor: string): { require2fa: boolean; forced: boolean } {
    const on = input?.require2fa === true;
    if (!on && this.info.force2fa) throw new HttpError(400, 'Two-factor sign-in is required by the server\'s own setting (ACCESSCTL_PLATFORM_2FA) and cannot be switched off here.');
    if (on && !this.store.getAdmin(this.tenant, actor)?.totpEnabled) throw new HttpError(400, 'Set up two-factor sign-in on your own account first (your name, Account), then require it of everyone.');
    this.store.setSetting(this.tenant, KEY, JSON.stringify({ require2fa: on }));
    this.store.audit(this.tenant, actor, 'platform.security', { require2fa: on });
    return this.security();
  }
  /** True when this supplier account must set up two-factor before it may do anything else. */
  mustEnrol(username: string): boolean { return this.security().require2fa && !this.store.getAdmin(this.tenant, username)?.totpEnabled; }

  /** The supplier's staff: who they are, whether two-factor is on, when they last signed in, and whether they are locked out. */
  staff(now = Date.now()) {
    const last = (u: string) => this.store.findAudit(this.tenant, { actor: u, action: 'login.ok' }, 5).rows.find(r => r.actor === u)?.at;
    return this.store.listAdmins(this.tenant).map((a: any) => ({ username: a.username, type: a.type ?? (a.role === 'admin' ? 'platform-owner' : a.role), twoFactor: !!a.totpEnabled, sso: !!a.ssoSubject, lockedOut: (a.lockedUntil ?? 0) > now, lastSignIn: last(a.username), createdAt: a.createdAt }));
  }

  /**
   * Everything the supplier's staff did, newest first: on the supplier's own account (sign-ins, clients created, licences,
   * levels, staff accounts, messages, this security setting) and inside client accounts (each look into a client, and
   * what the supplier changed for it). One list, so that a review does not have to open every client.
   */
  audit(f: { from?: string; to?: string; text?: string } = {}, limit = 300) {
    const mine = this.store.findAudit(this.tenant, f, limit).rows.map(r => ({ ...r, where: 'Supplier account' }));
    const theirs = this.clients().flatMap(c => this.store.findAudit(c, { ...f, actor: 'supplier' }, limit).rows.filter(r => r.actor === 'supplier' || r.actor.startsWith('supplier:') || r.actor.endsWith('(supplier)')).map(r => ({ ...r, where: 'Client: ' + c })));
    const rows = [...mine, ...theirs].sort((a, b) => b.at.localeCompare(a.at));
    return { rows: rows.slice(0, limit), more: rows.length > limit };
  }
  private clients(): string[] { return this.lic.overview().map((t: any) => t.tenant); }

  /** The health of the environment: the server, its safety, and every client, with a short list of what needs a look. */
  async health(now = Date.now()) {
    const checks: Check[] = [], add = (level: Level, what: string, detail: string, client?: string) => checks.push({ level, what, detail, ...(client ? { client } : {}) });
    const since = new Date(now - DAY).toISOString(), mem = process.memoryUsage();
    // ---- the server
    let dbBytes: number | undefined; if (this.info.database === 'SQLite' && this.info.dbPath && this.info.dbPath !== ':memory:') { try { dbBytes = statSync(this.info.dbPath).size; } catch { /* not readable: left out */ } }
    const b = this.backup?.status(), backup = this.info.database === 'PostgreSQL' ? { kind: 'host', text: 'Made by the database host (snapshots or pg_dump), not by this server' }
      : !b?.enabled ? { kind: 'off', text: 'Switched off' } : { kind: 'own', lastAt: b.lastAt, kept: b.kept, error: b.error, text: b.error ? 'Failed: ' + b.error : b.lastAt ? 'Last copy ' + b.lastAt : 'No copy made yet' };
    const cb = this.clientBackups;                                           // each client's own encrypted backup
    if (cb && !cb.ready && !this.info.demo) add('attention', 'No client backups', 'Backups of single clients are encrypted, and the server runs without ACCESSCTL_SECRET_KEY.');
    else if (cb && !cb.dir && !this.info.demo) add('attention', 'Client backups are not kept', 'No folder is set for the daily backup of each client (ACCESSCTL_EXPORT_DIR). A backup can still be made by hand.');
    else if (cb?.ready && cb.dir && now - this.info.startedAt > 2 * 3_600_000) for (const t of this.lic.overview() as any[]) { const last = cb.list(t.tenant)[0];
      if (!last || now - Date.parse(last.at) > 2 * DAY) add('problem', 'No client backup in the last two days', last ? `The newest is of ${last.at.slice(0, 10)}.` : 'This client has none yet.', t.tenant); }
    if (backup.kind === 'off' && !this.info.demo) add('problem', 'Backups are switched off', 'The server makes no copy of the database. Make sure the host does.');
    if (backup.kind === 'own' && (backup as any).error) add('problem', 'The last backup failed', (backup as any).error);
    else if (backup.kind === 'own' && (!(backup as any).lastAt || now - Date.parse((backup as any).lastAt) > 2 * DAY) && now - this.info.startedAt > 2 * 3_600_000) add('problem', 'No backup in the last two days', (backup as any).lastAt ? 'The newest copy is from ' + (backup as any).lastAt : 'No copy has been made.');
    if (!this.info.https && !this.info.demo) add('attention', 'The public address is not https', 'Set ACCESSCTL_PUBLIC_URL to the https address users sign in at.');
    const queue = this.store.pending();
    // redundancy: which copies of the server are running, and whether a standby is ready to take over
    let copies: any[] | undefined;
    if (this.info.ha) { try { copies = this.info.ha.nodes(now); } catch { copies = []; }
      const standbys = copies.filter(c => c.role === 'standby' && c.fresh);
      if (!standbys.length) add('problem', 'No standby copy is running', 'If the active copy stops, nothing takes over. Start a second copy of the server with the same settings.');
      for (const c of standbys.filter(c => c.version !== this.info.version)) add('attention', 'A standby runs another version', `${c.name} runs ${c.version}; the active copy runs ${this.info.version}.`); }
    else if (this.info.database === 'PostgreSQL' && !this.info.demo) add('attention', 'No redundancy', 'This is the only copy of the server. Start it and a second copy with ACCESSCTL_HA=1 so that one takes over from the other.');
    // ---- safety
    const sec = this.security(), staff = this.staff(now), no2fa = staff.filter(s => !s.twoFactor);
    if (!sec.require2fa) add(this.info.demo ? 'attention' : 'problem', 'Two-factor sign-in is not required for supplier staff', 'Switch it on under Security below, or start the server with ACCESSCTL_PLATFORM_2FA=1.');
    if (no2fa.length) add(sec.require2fa ? 'attention' : 'problem', `${no2fa.length} supplier ${no2fa.length === 1 ? 'account has' : 'accounts have'} no two-factor sign-in`, no2fa.map(s => s.username).join(', ') + (sec.require2fa ? '. They can do nothing until they set it up.' : ''));
    if (staff.filter(s => s.type === 'platform-owner').length < 2) add('attention', 'Only one platform owner', 'A second owner account, kept safe, means one lost phone does not lock everyone out.');
    for (const s of staff.filter(x => x.lockedOut)) add('attention', 'A supplier account is locked out', `${s.username}: too many wrong passwords. It opens again by itself.`);
    const all = [this.tenant, ...this.clients()]; let failed = 0; const failedBy: Record<string, number> = {};
    for (const t of all) { const n = this.store.findAudit(t, { from: since, action: 'login.fail' }, 1).total; if (n) { failed += n; failedBy[t === this.tenant ? 'supplier account' : t] = n; } }
    if (failed >= 20) add('attention', `${failed} failed sign-ins in 24 hours`, Object.entries(failedBy).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t, n]) => `${t}: ${n}`).join(', '));
    const looks = this.clients().reduce((n, c) => n + this.store.findAudit(c, { from: new Date(now - 7 * DAY).toISOString(), action: 'supplier.view' }, 1).total, 0);
    // ---- each client
    const clients = [];
    for (const t of this.lic.overview(now) as any[]) {
      const c = t.tenant, st = await this.svc.deviceStatuses(c, { maxWaitMs: 1500 }).catch(() => []), offline = st.filter(d => !d.online && !(d as any).checking);
      const lastEvent = this.store.events(c, 1)[0]?.time, failing = this.store.failing(c, 200).length, waiting = this.store.pending(c);
      const mail = this.store.emailLog(c, 100).filter((m: any) => !m.sentAt && m.error && m.queuedAt && Date.parse(m.queuedAt) > now - DAY).length;
      const alarms = this.store.listAlarms(c, { open: true }, 500).length, admins = this.store.listAdmins(c) as any[], adminsNo2fa = admins.filter(a => a.role === 'admin' && !a.totpEnabled && !a.ssoSubject).length;
      const people: number = t.people ?? 0;
      clients.push({ client: c, level: t.licence?.level ?? null, status: t.status, daysLeft: t.daysLeft ?? null, people, maxPeople: t.licence?.maxPeople ?? null, terminals: st.length, maxTerminals: t.licence?.maxDevices ?? null, offline: offline.length, syncWaiting: waiting, syncFailing: failing, lastEvent, mailFailed: mail, openAlarms: alarms, users: admins.length, adminsNo2fa });
      if (['expired', 'suspended'].includes(t.status)) add('problem', t.status === 'expired' ? 'Licence ended: read-only' : 'Licence suspended', 'The client can look but change nothing.', c);
      else if (['grace', 'expiring'].includes(t.status)) add('attention', t.status === 'grace' ? 'Licence ended, in grace' : 'Licence ends soon', t.licence?.validTo ? 'Ends ' + t.licence.validTo : '', c);
      else if (t.status === 'unlicensed') add('attention', 'No licence set', 'Set a level and limits for this client.', c);
      if (st.length && offline.length === st.length) add('problem', 'Every terminal is offline', `${st.length} of ${st.length}. Check the site's network or its site agent.`, c);
      else if (offline.length) add('attention', `${offline.length} of ${st.length} terminals offline`, offline.slice(0, 5).map(d => d.name).join(', '), c);
      if (failing) add('attention', `${failing} changes cannot reach a terminal`, 'Open the client\'s Sync screen to see which.', c);
      if (mail) add('attention', `${mail} emails failed in 24 hours`, 'Check the client\'s mail server under Settings, Communication.', c);
      if (t.licence?.maxPeople != null && people > t.licence.maxPeople) add('attention', 'More people than the licence allows', `${people} of ${t.licence.maxPeople}`, c);
    }
    const order: Record<Level, number> = { problem: 0, attention: 1, ok: 2 }; checks.sort((a, b) => order[a.level] - order[b.level]);
    const overall: Level = checks.some(c => c.level === 'problem') ? 'problem' : checks.length ? 'attention' : 'ok';
    return { at: new Date(now).toISOString(), overall, checks,
      server: { version: this.info.version, startedAt: new Date(this.info.startedAt).toISOString(), upHours: Math.round((now - this.info.startedAt) / 360_000) / 10, node: process.version, memoryMb: Math.round(mem.rss / 1_048_576), database: this.info.database, databaseMb: dbBytes === undefined ? undefined : Math.round(dbBytes / 104_857.6) / 10, backup, syncQueue: queue, publicUrl: this.info.publicUrl, https: this.info.https, demo: this.info.demo, redundancy: this.info.ha ? { on: true, thisCopy: this.info.ha.name, copies: (copies ?? []).filter(c => c.fresh) } : { on: false } },
      security: { ...sec, staff, failedSignIns24h: failed, failedBy, looksIntoClients7d: looks },
      clients, totals: { clients: clients.length, people: clients.reduce((n, c) => n + (c.people ?? 0), 0), terminals: clients.reduce((n, c) => n + c.terminals, 0), offline: clients.reduce((n, c) => n + c.offline, 0), openAlarms: clients.reduce((n, c) => n + c.openAlarms, 0) } };
  }
}
