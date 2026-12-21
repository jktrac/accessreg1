import { DatabaseSync } from 'node:sqlite';
import { PgDb, isPgUrl } from './pg.ts';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { AccessEvent, AccessGroup, Credential, Device, Person, Schedule } from './types.ts';

export type OutboxOp = 'upsertUser' | 'deleteUser' | 'pushConfig';
export interface OutboxRow {
  id: number; tenantId: string; deviceId: string; op: OutboxOp; personId: string;
  attempts: number; nextAttemptAt: number; lastError?: string;
  /** Bumped every time the row is (re)queued, so a push that was already in flight cannot clear a newer change. */
  seq: number;
}

const SEALED = 'enc:v1:';
/** Sealed with the client's own key (tenant_key): the client's name is in the value, so it can be opened without being told whose it is. */
const SEALED_T = 'enc:t1:';
const isSealed = (v: string) => v.startsWith(SEALED) || v.startsWith(SEALED_T);
/** Person fields encrypted at rest when a secret is set. */
/** Every table that holds a client's own rows, in the order they are written back. The client's key goes first, so that what follows can be read. */
const TENANT_TABLES = ['tenant_key', 'setting', 'admin', 'person', 'credential', 'device', 'schedule', 'agroup', 'agent', 'visit', 'blacklist', 'ai_key', 'oauth_grant', 'emap', 'emap_image', 'shift', 'tna_adjust', 'alarm', 'event', 'audit'] as const;
const PERSON_SEALED = ['idNumber', 'passportNumber', 'dateOfBirth', 'address'] as const;

/** SQLite for dev / small on-prem. Same shape maps to PostgreSQL for SaaS. Every row is tenant-scoped. */
export class Store {
  db: DatabaseSync;
  /** Set when the data is in PostgreSQL instead of an SQLite file. */ readonly pg?: PgDb;
  private key?: Buffer;
  /**
   * With a secret, the sensitive values are encrypted before they reach the disk (AES-256-GCM): card numbers, PINs, face photos
   * and other templates, terminal passwords, two-factor secrets, and the numbers of unknown cards. Names, events and settings are not.
   * The secret must stay the same for the life of the database: without it those values cannot be read back.
   */
  constructor(path = ':memory:', secret?: string) {
    if (secret) this.key = scryptSync(secret, 'accessctl-at-rest-v1', 32);
    // Tests can be run against PostgreSQL: every in-memory store then gets a schema of its own in that database.
    const testPg = path === ':memory:' ? process.env.ACCESSCTL_TEST_PG : undefined;
    if (testPg) path = `${testPg}${testPg.includes('?') ? '&' : '?'}schema=t_${randomBytes(8).toString('hex')}`;
    if (isPgUrl(path)) { this.pg = new PgDb(path); this.db = this.pg as unknown as DatabaseSync; } else
    this.db = new DatabaseSync(path);
    this.db.exec(`
      create table if not exists person(id text, tenant text, json text, primary key(tenant,id));
      create table if not exists credential(id text, tenant text, person text, json text, primary key(tenant,id));
      create table if not exists device(id text, tenant text, json text, primary key(tenant,id));
      create table if not exists outbox(id integer primary key autoincrement, tenant text, device text,
        op text, person text, attempts integer default 0, next_at integer default 0, last_error text, seq integer default 0);
      create unique index if not exists outbox_dedupe on outbox(tenant,device,person);
      create table if not exists event(tenant text, device text, dev_event_id text, time text, json text,
        primary key(tenant,device,dev_event_id));
      create index if not exists event_time on event(tenant, time);
      create table if not exists schedule(id text, tenant text, json text, primary key(tenant,id));
      create table if not exists agroup(id text, tenant text, json text, primary key(tenant,id));
      create table if not exists agent(id text primary key, tenant text, site text, name text, hash text unique, created_at text);
      create table if not exists visit(id text, tenant text, json text, primary key(tenant,id));
      create table if not exists blacklist(id text, tenant text, hash text, json text, primary key(tenant,id));
      create table if not exists ai_key(hash text primary key, tenant text, id text, json text);
      create table if not exists oauth_client(id text primary key, json text, created integer);
      create table if not exists oauth_grant(id text primary key, tenant text, access text, refresh text, prev_refresh text, json text);
      create index if not exists oauth_grant_access on oauth_grant(access);
      create index if not exists oauth_grant_refresh on oauth_grant(refresh);
      create table if not exists email(id integer primary key autoincrement, tenant text, json text, attempts integer default 0, next_at integer default 0, sent_at integer, error text);
      create table if not exists wa_out(id integer primary key autoincrement, tenant text, json text, attempts integer default 0, next_at integer default 0, sent_at integer, error text);
      create table if not exists emap(id text, tenant text, json text, primary key(tenant,id));
      create table if not exists emap_image(id text, tenant text, type text, data blob, primary key(tenant,id));
      create table if not exists alarm(id integer primary key autoincrement, tenant text, device text, type text, status text, at text, json text);
      create index if not exists alarm_open on alarm(tenant, status);
      create table if not exists notification(id integer primary key autoincrement, tenant text, json text);
      create table if not exists setting(tenant text, k text, v text, primary key(tenant,k));
      create table if not exists shift(id text, tenant text, json text, primary key(tenant,id));
      create table if not exists tna_adjust(tenant text, person text, date text, json text, primary key(tenant,person,date));
      create table if not exists admin(tenant text, username text, json text, primary key(tenant,username));
      create table if not exists session(hash text primary key, tenant text, username text, expires integer);
      create table if not exists audit(id integer primary key autoincrement, tenant text, at text, actor text, action text, detail text);
      create table if not exists tenant_key(tenant text primary key, wrapped text, created text);
    `);
    // A marker sealed with the key, so a wrong or missing key is caught at start-up instead of surfacing later as unreadable data.
    const mark = this.getSetting('', 'keycheck');
    if (mark) this.open(mark); else if (this.key) this.setSetting('', 'keycheck', this.seal('ok') as string);
    // databases created before the seq column existed
    if (!this.pg && !(this.db.prepare('pragma table_info(outbox)').all() as any[]).some(c => c.name === 'seq')) this.db.exec('alter table outbox add column seq integer default 0');
    // When the server received each event, beside the time the terminal recorded it (events can arrive late and out of order).
    if (this.pg) this.db.exec('alter table event add column if not exists received text collate "C"');
    else if (!(this.db.prepare('pragma table_info(event)').all() as any[]).some(c => c.name === 'received')) this.db.exec('alter table event add column received text');
    this.db.exec('create index if not exists event_received on event(tenant, received);');
  }

  // ---- each client's own key
  // A client's sensitive values are sealed with a key of that client's own. The key is kept in tenant_key, itself sealed with the
  // installation's secret, so the secret still opens everything, but one client's values and backups are useless without that client's key,
  // and destroying the key makes them unreadable wherever a copy is.
  private tenantKeys = new Map<string, Buffer>();
  private tenantKey(tenant: string, create: boolean): Buffer | undefined {
    let k = this.tenantKeys.get(tenant); if (k) return k;
    const r = this.db.prepare('select wrapped from tenant_key where tenant=?').get(tenant) as any;
    if (r) k = Buffer.from(this.open(r.wrapped) as string, 'base64');
    else if (create) { k = randomBytes(32); this.db.prepare('insert into tenant_key(tenant,wrapped,created) values(?,?,?)').run(tenant, this.sealMaster(k.toString('base64')), new Date().toISOString()); }
    if (k) this.tenantKeys.set(tenant, k); return k;
  }
  /** When each client's key was made. Clients with nothing sealed yet have none. */
  tenantKeyInfo(): Record<string, string> { return Object.fromEntries((this.db.prepare('select tenant, created from tenant_key').all() as any[]).map(r => [r.tenant, r.created])); }
  /** The client's key sealed with the installation's secret, to go with a backup of that client; and putting one back. */
  wrappedTenantKey(tenant: string): string | undefined { if (!this.key) return undefined; this.tenantKey(tenant, true); return (this.db.prepare('select wrapped from tenant_key where tenant=?').get(tenant) as any)?.wrapped; }
  rawTenantKey(tenant: string): Buffer | undefined { return this.key ? this.tenantKey(tenant, true) : undefined; }
  unwrapKey(wrapped: string): Buffer { return Buffer.from(this.open(wrapped) as string, 'base64'); }
  get sealing(): boolean { return !!this.key; }

  private sealWith(key: Buffer, v: string, aad?: string): string {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); if (aad) c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(v, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }
  private openWith(key: Buffer, b64: string, aad?: string): string {
    const raw = Buffer.from(b64, 'base64'), d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)); if (aad) d.setAAD(Buffer.from(aad));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }
  private sealMaster(v: string): string { return SEALED + this.sealWith(this.key!, v); }
  /** With a client named, the value is sealed with that client's key; without, with the installation's secret. */
  private seal<T>(v: T, tenant?: string): T | string {
    if (!this.key || typeof v !== 'string' || isSealed(v)) return v;
    if (!tenant) return this.sealMaster(v);
    return SEALED_T + Buffer.from(tenant).toString('base64url') + ':' + this.sealWith(this.tenantKey(tenant, true)!, v, tenant);
  }
  private open<T>(v: T): T | string {
    if (typeof v !== 'string' || !isSealed(v)) return v; // written before encryption was switched on
    if (!this.key) throw new Error('This database holds encrypted values. Start the app with the ACCESSCTL_SECRET_KEY it was created with.');
    if (v.startsWith(SEALED_T)) {
      const at = v.indexOf(':', SEALED_T.length), tenant = Buffer.from(v.slice(SEALED_T.length, at), 'base64url').toString(), key = this.tenantKey(tenant, false);
      if (!key) throw new Error(`The key of client "${tenant}" is not in this database, so its protected values cannot be read. Restore the client from a backup, which carries its key.`);
      try { return this.openWith(key, v.slice(at + 1), tenant); } catch { throw new Error(`A protected value of client "${tenant}" cannot be read with that client's key.`); }
    }
    try { return this.openWith(this.key, v.slice(SEALED.length)); }
    catch { throw new Error('Stored secrets cannot be read: ACCESSCTL_SECRET_KEY is not the one this database was created with.'); }
  }
  private eventOut(json: string): AccessEvent { const e = JSON.parse(json); if (e.cardNumber) e.cardNumber = this.open(e.cardNumber); return e; }
  private adminOut(json: string): any { const a = JSON.parse(json); for (const k of ['totpSecret', 'totpPending']) if (a[k]) a[k] = this.open(a[k]); return a; }
  private deviceOut(json: string): Device { const { optionsEnc, ...d } = JSON.parse(json); return optionsEnc ? { ...d, options: JSON.parse(this.open(optionsEnc) as string) } : d; }

  /** Encrypt anything that was stored before a secret was configured. Safe to run on every start. Returns how many rows changed. */
  encryptExisting(): number {
    if (!this.key) return 0;
    let n = 0;
    const each = (table: string, hit: (j: any) => boolean, fix: (j: any) => unknown) => {
      const rid = this.pg ? 'ctid' : 'rowid';                           // each database's own name for "this very row"
      for (const r of this.db.prepare(`select ${rid} as id, json from ${table}`).all() as any[]) {
        const j = JSON.parse(r.json); if (!hit(j)) continue;
        this.db.prepare(`update ${table} set json=? where ${rid}=?`).run(JSON.stringify(fix(j)), r.id); n++;
      }
    };
    const plain = (v: unknown) => typeof v === 'string' && v !== '' && !isSealed(v);
    each('credential', j => plain(j.value), j => ({ ...j, value: this.seal(j.value, j.tenantId) }));
    each('device', j => !!j.options, ({ options, ...j }) => ({ ...j, optionsEnc: this.seal(JSON.stringify(options), j.tenantId) }));
    each('admin', j => plain(j.totpSecret) || plain(j.totpPending), j => ({ ...j, totpSecret: this.seal(j.totpSecret), totpPending: this.seal(j.totpPending) }));
    each('event', j => plain(j.cardNumber), j => ({ ...j, cardNumber: this.seal(j.cardNumber, j.tenantId) }));
    return n;
  }

  private put(table: string, tenant: string, id: string, obj: unknown, extra?: string) {
    if (table === 'credential')
      this.db.prepare('insert or replace into credential(id,tenant,person,json) values(?,?,?,?)').run(id, tenant, extra!, JSON.stringify(obj));
    else this.db.prepare(`insert or replace into ${table}(id,tenant,json) values(?,?,?)`).run(id, tenant, JSON.stringify(obj));
  }

  savePerson(p: Person) {
    const sealed: any = { ...p };
    for (const k of PERSON_SEALED) if (sealed[k]) sealed[k] = this.seal(sealed[k], p.tenantId);
    this.put('person', p.tenantId, p.id, sealed);
    const cached = this.peopleCache.get(p.tenantId); // keep the cache in step rather than rebuilding it for every save
    if (cached) { const i = cached.findIndex(x => x.id === p.id); if (i >= 0) cached[i] = { ...p }; else cached.push({ ...p }); }
  }
  // This process is the only writer, so the decoded people of a tenant and its live cards/PINs are kept in memory between writes.
  // Without this, checks that look across everyone (duplicate numbers, card holders) cost one database read per person per check.
  private peopleCache = new Map<string, Person[]>();
  private credCache = new Map<string, { id: string; type: string; value: string; personId: string; validTo?: string }[]>();
  /** For each person, the kinds of credential they hold that are not withdrawn (card, pin, face…). No values are read. */
  credentialKinds(t: string): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const r of this.db.prepare('select json from credential where tenant=?').all(t) as any[]) { const c = JSON.parse(r.json); if (c.revokedAt || !c.personId) continue; (out.get(c.personId) ?? out.set(c.personId, new Set()).get(c.personId)!).add(c.type); }
    return out;
  }
  /** Live (not withdrawn) credentials of a type across the tenant. */
  liveCredentials(t: string, type: string) {
    let all = this.credCache.get(t);
    if (!all) {
      all = (this.db.prepare('select json from credential where tenant=?').all(t) as any[]).map(r => JSON.parse(r.json)).filter(c => !c.revokedAt && (c.type === 'card' || c.type === 'pin'))
        .map(c => ({ id: c.id, type: c.type, value: this.open(c.value) as string, personId: c.personId, validTo: c.validTo }));
      this.credCache.set(t, all);
    }
    return all.filter(c => c.type === type);
  }
  private personOut(json: string): Person { const p = JSON.parse(json); for (const k of PERSON_SEALED) if (p[k]) p[k] = this.open(p[k]); return p; }
  getPerson(t: string, id: string): Person | undefined {
    const r = this.db.prepare('select json from person where tenant=? and id=?').get(t, id) as any;
    return r ? this.personOut(r.json) : undefined;
  }
  listPeople(t: string): Person[] {
    let all = this.peopleCache.get(t);
    if (!all) { all = (this.db.prepare('select json from person where tenant=?').all(t) as any[]).map(r => this.personOut(r.json)); this.peopleCache.set(t, all); }
    return all.map(p => ({ ...p })); // copies, so a caller changing one cannot alter what the next caller reads
  }
  saveSchedule(x: Schedule) { this.put('schedule', x.tenantId, x.id, x); }
  listSchedules(t: string): Schedule[] { return (this.db.prepare('select json from schedule where tenant=?').all(t) as any[]).map(r => JSON.parse(r.json)); }
  deleteSchedule(t: string, id: string) { this.db.prepare('delete from schedule where tenant=? and id=?').run(t, id); }
  saveGroup(x: AccessGroup) { this.put('agroup', x.tenantId, x.id, x); }
  listGroups(t: string): AccessGroup[] { return (this.db.prepare('select json from agroup where tenant=?').all(t) as any[]).map(r => JSON.parse(r.json)); }
  deleteGroup(t: string, id: string) { this.db.prepare('delete from agroup where tenant=? and id=?').run(t, id); }
  addAgent(a: { id: string; tenant: string; site: string; name: string; hash: string }) {
    this.db.prepare('insert into agent(id,tenant,site,name,hash,created_at) values(?,?,?,?,?,?)').run(a.id, a.tenant, a.site, a.name, a.hash, new Date().toISOString());
  }
  agentByHash(hash: string): { id: string; tenant: string; site: string; name: string } | undefined {
    return this.db.prepare('select id,tenant,site,name from agent where hash=?').get(hash) as any;
  }
  agentForSite(tenant: string, site: string): { id: string; tenant: string; site: string; name: string } | undefined {
    return this.db.prepare('select id,tenant,site,name from agent where tenant=? and site=?').get(tenant, site) as any;
  }
  listAgents(tenant: string): { id: string; site: string; name: string }[] {
    return this.db.prepare('select id,site,name from agent where tenant=?').all(tenant) as any;
  }
  deleteAgent(tenant: string, id: string): boolean {
    return Number(this.db.prepare('delete from agent where tenant=? and id=?').run(tenant, id).changes) > 0;
  }
  saveVisit(tenant: string, v: { id: string }) { this.db.prepare('insert or replace into visit(id,tenant,json) values(?,?,?)').run(v.id, tenant, JSON.stringify(v)); }
  getVisit(tenant: string, id: string): any | undefined { const r = this.db.prepare('select json from visit where tenant=? and id=?').get(tenant, id) as any; return r ? JSON.parse(r.json) : undefined; }
  listVisits(tenant: string): any[] { return (this.db.prepare('select json from visit where tenant=?').all(tenant) as any[]).map(r => JSON.parse(r.json)); }
  deleteVisit(tenant: string, id: string) { this.db.prepare('delete from visit where tenant=? and id=?').run(tenant, id); }
  addBlacklist(tenant: string, e: { id: string; hash: string }) { this.db.prepare('insert or replace into blacklist(id,tenant,hash,json) values(?,?,?,?)').run(e.id, tenant, e.hash, JSON.stringify(e)); }
  blacklisted(tenant: string, hash: string): any | undefined { const r = this.db.prepare('select json from blacklist where tenant=? and hash=?').get(tenant, hash) as any; return r ? JSON.parse(r.json) : undefined; }
  listBlacklist(tenant: string): any[] { return (this.db.prepare('select json from blacklist where tenant=?').all(tenant) as any[]).map(r => { const j = JSON.parse(r.json); delete j.hash; return j; }); }
  removeBlacklist(tenant: string, id: string): boolean { return Number(this.db.prepare('delete from blacklist where tenant=? and id=?').run(tenant, id).changes) > 0; }
  addNotification(tenant: string, n: unknown) { this.db.prepare('insert into notification(tenant,json) values(?,?)').run(tenant, JSON.stringify(n)); }
  listNotifications(tenant: string, limit = 100): any[] { return (this.db.prepare('select json from notification where tenant=? order by id desc limit ?').all(tenant, limit) as any[]).map(r => this.eventOut(r.json)); }
  /** A setting holding a secret (a mail password): encrypted at rest when a key is set. */
  setSecretSetting(tenant: string, k: string, v: string) { this.setSetting(tenant, k, this.seal(v, tenant) as string); }
  getSecretSetting(tenant: string, k: string): string | undefined { const v = this.getSetting(tenant, k); return v === undefined ? undefined : this.open(v) as string; }
  // ---- outgoing email queue
  queueEmail(tenant: string, m: unknown, now = Date.now()) { this.db.prepare('insert into email(tenant,json,next_at) values(?,?,?)').run(tenant, JSON.stringify(m), now); }
  dueEmails(now = Date.now(), limit = 20): { id: number; tenant: string; attempts: number; msg: any }[] {
    return (this.db.prepare('select id,tenant,attempts,json from email where sent_at is null and attempts<5 and next_at<=? order by id limit ?').all(now, limit) as any[]).map(r => ({ id: r.id, tenant: r.tenant, attempts: r.attempts, msg: JSON.parse(r.json) }));
  }
  emailSent(id: number, now = Date.now()) {
    const r = this.db.prepare('select json from email where id=?').get(id) as any;
    let json = r?.json; try { const m = JSON.parse(json); if (m.attachments) { delete m.attachments; json = JSON.stringify(m); } } catch { /* keep as is */ } // attached files are not kept once delivered
    this.db.prepare('update email set sent_at=?, error=null, json=? where id=?').run(now, json, id);
  }
  emailFailed(id: number, error: string, nextAt: number) { this.db.prepare('update email set attempts=attempts+1, error=?, next_at=? where id=?').run(error.slice(0, 300), nextAt, id); }
  emailLog(tenant: string, limit = 50) {
    return (this.db.prepare('select id,json,attempts,next_at,sent_at,error from email where tenant=? order by id desc limit ?').all(tenant, limit) as any[]).map(r => { const m = JSON.parse(r.json);
      return { id: r.id, to: m.to, subject: m.subject, rule: m.rule, files: m.files, queuedAt: m.at, attempts: r.attempts, sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : undefined, error: r.error ?? undefined, givenUp: !r.sent_at && r.attempts >= 5 }; });
  }
  // ---- site maps: the record (name, parent, what is placed where) and, apart from it, the picture
  saveEmap(tenant: string, m: object & { id: string }) { this.db.prepare('insert or replace into emap(id,tenant,json) values(?,?,?)').run(m.id, tenant, JSON.stringify(m)); }
  getEmap(tenant: string, id: string): any | undefined { const r = this.db.prepare('select json from emap where tenant=? and id=?').get(tenant, id) as any; return r ? JSON.parse(r.json) : undefined; }
  listEmaps(tenant: string): any[] { return (this.db.prepare('select json from emap where tenant=?').all(tenant) as any[]).map(r => JSON.parse(r.json)); }
  deleteEmap(tenant: string, id: string) { this.db.prepare('delete from emap where tenant=? and id=?').run(tenant, id); this.db.prepare('delete from emap_image where tenant=? and id=?').run(tenant, id); }
  putEmapImage(tenant: string, id: string, type: string, data: Buffer) { this.db.prepare('insert or replace into emap_image(id,tenant,type,data) values(?,?,?,?)').run(id, tenant, type, data); }
  getEmapImage(tenant: string, id: string): { type: string; data: Buffer } | undefined { const r = this.db.prepare('select type,data from emap_image where tenant=? and id=?').get(tenant, id) as any; return r ? { type: r.type, data: Buffer.from(r.data) } : undefined; }
  // ---- alarms: one row per alarm, open until a guard records what it was
  addAlarm(tenant: string, a: object & { deviceId: string; type: string; at: string; status: string }): number { return Number(this.db.prepare('insert into alarm(tenant,device,type,status,at,json) values(?,?,?,?,?,?)').run(tenant, a.deviceId, a.type, a.status, a.at, JSON.stringify(a)).lastInsertRowid); }
  updateAlarm(tenant: string, id: number, a: object & { status: string }) { this.db.prepare('update alarm set status=?, json=? where tenant=? and id=?').run(a.status, JSON.stringify(a), tenant, id); }
  getAlarm(tenant: string, id: number): any | undefined { const r = this.db.prepare('select id,json from alarm where tenant=? and id=?').get(tenant, id) as any; return r ? { ...JSON.parse(r.json), id: r.id } : undefined; }
  /** The alarm still open (not resolved) for this terminal and kind of event, if there is one. */
  openAlarm(tenant: string, deviceId: string, type: string): any | undefined { const r = this.db.prepare("select id,json from alarm where tenant=? and device=? and type=? and status<>'resolved' order by id desc limit 1").get(tenant, deviceId, type) as any; return r ? { ...JSON.parse(r.json), id: r.id } : undefined; }
  listAlarms(tenant: string, f: { open?: boolean; from?: string; to?: string } = {}, limit = 500): any[] {
    const w = ['tenant=?'], a: any[] = [tenant];
    if (f.open) w.push("status<>'resolved'"); if (f.from) { w.push('at>=?'); a.push(f.from); } if (f.to) { w.push('at<=?'); a.push(f.to); }
    return (this.db.prepare(`select id,json from alarm where ${w.join(' and ')} order by id desc limit ?`).all(...a, limit) as any[]).map(r => ({ ...JSON.parse(r.json), id: r.id }));
  }
  // ---- WhatsApp messages waiting to go out, and what became of them (same shape as the email queue)
  queueWa(tenant: string, m: unknown, now = Date.now()) { this.db.prepare('insert into wa_out(tenant,json,next_at) values(?,?,?)').run(tenant, JSON.stringify(m), now); }
  dueWa(now = Date.now(), limit = 20): { id: number; tenant: string; attempts: number; msg: any }[] {
    return (this.db.prepare('select id,tenant,attempts,json from wa_out where sent_at is null and attempts<5 and next_at<=? order by id limit ?').all(now, limit) as any[]).map(r => ({ id: r.id, tenant: r.tenant, attempts: r.attempts, msg: JSON.parse(r.json) }));
  }
  waSent(id: number, waId: string, now = Date.now()) { const r = this.db.prepare('select json from wa_out where id=?').get(id) as any; this.db.prepare('update wa_out set sent_at=?, error=null, json=? where id=?').run(now, JSON.stringify({ ...JSON.parse(r.json), waId }), id); }
  /** `giveUp`: the answer was a refusal that trying again cannot change. */
  waFailed(id: number, error: string, nextAt: number, giveUp = false) { this.db.prepare(`update wa_out set attempts=${giveUp ? '5' : 'attempts+1'}, error=?, next_at=? where id=?`).run(error.slice(0, 300), nextAt, id); }
  waLog(tenant: string, limit = 30) {
    return (this.db.prepare('select id,json,attempts,sent_at,error from wa_out where tenant=? order by id desc limit ?').all(tenant, limit) as any[]).map(r => { const m = JSON.parse(r.json);
      return { id: r.id, to: m.toShown, kind: m.kind, text: m.preview, via: m.via, queuedAt: m.at, attempts: r.attempts, sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : undefined, error: r.error ?? undefined, givenUp: !r.sent_at && r.attempts >= 5 }; });
  }
  /** How many WhatsApp messages an account queued since a moment, by whose sender they go out: for the hourly limit and for billing. */
  waSince(tenant: string, sinceIso: string, via?: string): number { return (this.db.prepare('select json from wa_out where tenant=?').all(tenant) as any[]).map(r => JSON.parse(r.json)).filter(m => m.at >= sinceIso && (!via || m.via === via)).length; }
  emailsSince(tenant: string, sinceIso: string): number { return (this.db.prepare('select json from email where tenant=?').all(tenant) as any[]).filter(r => JSON.parse(r.json).at >= sinceIso).length; }
  purgeEmails(beforeMs: number) { this.db.prepare('delete from email where (sent_at is not null and sent_at<?) or (sent_at is null and attempts>=5 and next_at<?)').run(beforeMs, beforeMs); }
  getSetting(tenant: string, k: string): string | undefined { const r = this.db.prepare('select v from setting where tenant=? and k=?').get(tenant, k) as any; return r?.v; }
  // Keys that let a client's AI assistant connect. Only a hash of each key is kept.
  putAiKey(tenant: string, id: string, hash: string, rec: unknown) { this.db.prepare('insert or replace into ai_key(hash,tenant,id,json) values(?,?,?,?)').run(hash, tenant, id, JSON.stringify(rec)); }
  aiKeyByHash(hash: string): { tenant: string; rec: any } | undefined { const r = this.db.prepare('select tenant, json from ai_key where hash=?').get(hash) as any; return r ? { tenant: r.tenant, rec: JSON.parse(r.json) } : undefined; }
  listAiKeys(tenant: string): any[] { return (this.db.prepare('select json from ai_key where tenant=?').all(tenant) as any[]).map(r => JSON.parse(r.json)); }
  updateAiKey(hash: string, rec: unknown) { this.db.prepare('update ai_key set json=? where hash=?').run(JSON.stringify(rec), hash); }
  deleteAiKey(tenant: string, id: string): boolean { return Number(this.db.prepare('delete from ai_key where tenant=? and id=?').run(tenant, id).changes) > 0; }
  // ---- assistants that signed in (OAuth). Only hashes of tokens are kept; a client registration holds nothing secret.
  putOauthClient(id: string, rec: unknown, now = Date.now()) { this.db.prepare('insert or replace into oauth_client(id,json,created) values(?,?,?)').run(id, JSON.stringify(rec), now); }
  getOauthClient(id: string): any | undefined { const r = this.db.prepare('select json from oauth_client where id=?').get(id) as any; return r && JSON.parse(r.json); }
  countOauthClients(): number { return Number((this.db.prepare('select count(*) as n from oauth_client').get() as any).n); }
  /** Forget registrations older than `before` that no connection uses. */
  pruneOauthClients(before: number): number { return Number(this.db.prepare("delete from oauth_client where created<? and id not in (select json_extract(json,'$.clientId') from oauth_grant)").run(before).changes); }
  putOauthGrant(tenant: string, id: string, access: string, refresh: string, prev: string | null, rec: unknown) { this.db.prepare('insert or replace into oauth_grant(id,tenant,access,refresh,prev_refresh,json) values(?,?,?,?,?,?)').run(id, tenant, access, refresh, prev, JSON.stringify(rec)); }
  oauthGrantBy(col: 'access' | 'refresh' | 'prev_refresh' | 'id', v: string): { tenant: string; rec: any } | undefined { const r = this.db.prepare(`select tenant, json from oauth_grant where ${col}=?`).get(v) as any; return r ? { tenant: r.tenant, rec: JSON.parse(r.json) } : undefined; }
  listOauthGrants(tenant: string): any[] { return (this.db.prepare('select json from oauth_grant where tenant=?').all(tenant) as any[]).map(r => JSON.parse(r.json)); }
  updateOauthGrant(id: string, rec: unknown) { this.db.prepare('update oauth_grant set json=? where id=?').run(JSON.stringify(rec), id); }
  deleteOauthGrant(id: string): boolean { return Number(this.db.prepare('delete from oauth_grant where id=?').run(id).changes) > 0; }
  deleteSetting(tenant: string, k: string) { this.db.prepare('delete from setting where tenant=? and k=?').run(tenant, k); }
  setSetting(tenant: string, k: string, v: string) { this.db.prepare('insert or replace into setting(tenant,k,v) values(?,?,?)').run(tenant, k, v); }
  /** Every tenant that has anything at all, including ones with only an admin account so far. */
  allTenants(): string[] { return (this.db.prepare('select tenant from person union select tenant from device union select tenant from visit union select tenant from admin union select tenant from setting').all() as any[]).map(r => r.tenant).filter(t => t !== ''); }   // '' holds the server's own markers (the key check), not an account
  tenants(): string[] { return (this.db.prepare('select tenant from person union select tenant from device union select tenant from visit').all() as any[]).map(r => r.tenant); }
  saveShift(tenant: string, s: { id: string }) { this.db.prepare('insert or replace into shift(id,tenant,json) values(?,?,?)').run(s.id, tenant, JSON.stringify(s)); }
  listShifts(tenant: string): any[] { return (this.db.prepare('select json from shift where tenant=?').all(tenant) as any[]).map(r => JSON.parse(r.json)); }
  deleteShift(tenant: string, id: string) { this.db.prepare('delete from shift where tenant=? and id=?').run(tenant, id); }
  saveAdjust(tenant: string, person: string, date: string, a: unknown) { this.db.prepare('insert or replace into tna_adjust(tenant,person,date,json) values(?,?,?,?)').run(tenant, person, date, JSON.stringify(a)); }
  deleteAdjust(tenant: string, person: string, date: string) { this.db.prepare('delete from tna_adjust where tenant=? and person=? and date=?').run(tenant, person, date); }
  listAdjusts(tenant: string, from: string, to: string): any[] { return (this.db.prepare('select json from tna_adjust where tenant=? and date>=? and date<=?').all(tenant, from, to) as any[]).map(r => this.eventOut(r.json)); }
  getAdmin(t: string, u: string): any | undefined {
    const r = this.db.prepare('select json from admin where tenant=? and username=?').get(t, u) as any;
    return r ? this.adminOut(r.json) : undefined;
  }
  putAdmin(t: string, u: string, a: any) {
    this.db.prepare('insert or replace into admin(tenant,username,json) values(?,?,?)').run(t, u, JSON.stringify({ ...a, totpSecret: this.seal(a.totpSecret, t), totpPending: this.seal(a.totpPending, t) }));
  }
  listAdmins(t: string): any[] {
    return (this.db.prepare('select json from admin where tenant=?').all(t) as any[]).map(r => this.adminOut(r.json));
  }
  /** Admins in one tenant, or in every tenant when none is named. */
  countAdmins(t?: string): number {
    return ((t === undefined ? this.db.prepare('select count(*) c from admin').get() : this.db.prepare('select count(*) c from admin where tenant=?').get(t)) as any).c;
  }
  putSession(hash: string, t: string, u: string, expires: number) {
    this.db.prepare('insert into session(hash,tenant,username,expires) values(?,?,?,?)').run(hash, t, u, expires);
  }
  getSession(hash: string): { tenant: string; username: string; expires: number } | undefined {
    return this.db.prepare('select tenant,username,expires from session where hash=?').get(hash) as any;
  }
  /** Remove sessions that have expired. Returns how many. */
  purgeSessions(now = Date.now()): number { return Number(this.db.prepare('delete from session where expires<?').run(now).changes); }
  dropSession(hash: string) { this.db.prepare('delete from session where hash=?').run(hash); }
  dropSessionsOf(t: string, u: string) { this.db.prepare('delete from session where tenant=? and username=?').run(t, u); }
  /** Remove credentials for good (their values too), for example a deleted person's biometric data once its retention has run out. */
  dropCredentials(t: string, personId: string, types: string[]): number {
    const rows = (this.db.prepare('select id, json from credential where tenant=? and person=?').all(t, personId) as any[]).filter(r => types.includes(JSON.parse(r.json).type));
    for (const r of rows) this.db.prepare('delete from credential where tenant=? and id=?').run(t, r.id);
    this.credCache.delete(t); return rows.length;
  }
  deletePerson(t: string, id: string) {
    this.db.prepare('delete from credential where tenant=? and person=?').run(t, id);
    this.db.prepare('delete from person where tenant=? and id=?').run(t, id);
    const pc = this.peopleCache.get(t); if (pc) { const i = pc.findIndex(x => x.id === id); if (i >= 0) pc.splice(i, 1); }
    const cc = this.credCache.get(t); if (cc) this.credCache.set(t, cc.filter(x => x.personId !== id));
  }
  auditLog(t: string, limit = 100) {
    return this.db.prepare('select at,actor,action,detail from audit where tenant=? order by id desc limit ?').all(t, limit);
  }
  /** The audit trail, newest first, narrowed by time, by who, by what (an action or its first part, such as "person"), or by any text in the entry. */
  findAudit(t: string, f: { from?: string; to?: string; actor?: string; action?: string; text?: string } = {}, limit = 100, offset = 0): { rows: { at: string; actor: string; action: string; detail: string }[]; total: number } {
    const like = (v: string) => v.replace(/[\\%_]/g, c => '\\' + c);
    const w = ['tenant=?'], a: any[] = [t];
    if (f.from) { w.push('at>=?'); a.push(f.from); }
    if (f.to) { w.push('at<=?'); a.push(f.to); }
    if (f.actor) { w.push("actor like ? escape '\\'"); a.push('%' + like(f.actor) + '%'); }
    if (f.action) { w.push("action like ? escape '\\'"); a.push(like(f.action) + '%'); }
    if (f.text) { w.push("(detail like ? escape '\\' or action like ? escape '\\' or actor like ? escape '\\')"); const x = '%' + like(f.text) + '%'; a.push(x, x, x); }
    const where = w.join(' and ');
    return { total: Number((this.db.prepare(`select count(*) as n from audit where ${where}`).get(...a) as any).n),
      rows: this.db.prepare(`select at,actor,action,detail from audit where ${where} order by id desc limit ? offset ?`).all(...a, limit, offset) as any[] };
  }
  /** The different actions on a tenant's audit trail, for a pick-list. */
  auditActions(t: string): string[] { return (this.db.prepare('select distinct action from audit where tenant=? order by action').all(t) as any[]).map(r => r.action); }
  saveCredential(c: Credential) {
    const cached = this.credCache.get(c.tenantId);
    if (cached) {
      const i = cached.findIndex(x => x.id === c.id); if (i >= 0) cached.splice(i, 1);
      if (!c.revokedAt && (c.type === 'card' || c.type === 'pin')) cached.push({ id: c.id, type: c.type, value: c.value, personId: c.personId, validTo: c.validTo });
    }
    this.putCredential(c);
  }
  private putCredential(c: Credential) { this.put('credential', c.tenantId, c.id, { ...c, value: this.seal(c.value, c.tenantId) }, c.personId); }
  credentialsOf(t: string, personId: string): Credential[] {
    return (this.db.prepare('select json from credential where tenant=? and person=?').all(t, personId) as any[]).map(r => { const c = JSON.parse(r.json); c.value = this.open(c.value); return c; });
  }
  saveDevice(d: Device) {
    const { options, ...rest } = d; // options hold the terminal password
    this.put('device', d.tenantId, d.id, options && this.key ? { ...rest, optionsEnc: this.seal(JSON.stringify(options), d.tenantId) } : d);
  }
  /** Remove a device with its queued changes and per-device settings. Its events stay. */
  deleteDevice(t: string, id: string) {
    this.db.prepare('delete from device where tenant=? and id=?').run(t, id);
    this.db.prepare('delete from outbox where tenant=? and device=?').run(t, id);
    this.db.prepare('delete from setting where tenant=? and k in (?,?)').run(t, 'logcursor:' + id, 'reconcile-ignore:' + id);
  }
  listDevices(t: string): Device[] {
    return (this.db.prepare('select json from device where tenant=?').all(t) as any[]).map(r => this.deviceOut(r.json));
  }

  /**
   * Values sealed before clients had keys of their own are sealed again with their client's key. Done once (it reads every row),
   * and safe to run again. Returns how many rows changed.
   */
  rekeyToClientKeys(): number {
    if (!this.key || this.getSetting('', 'clientkeys') === '1') return 0;
    let n = 0; const rid = this.pg ? 'ctid' : 'rowid', old = (v: unknown): v is string => typeof v === 'string' && v.startsWith(SEALED);
    const move = (v: unknown, tenant: string) => old(v) ? this.seal(this.open(v) as string, tenant) : v;
    const each = (table: string, fields: string[]) => {
      for (const r of this.db.prepare(`select ${rid} as rid, tenant, json from ${table}`).all() as any[]) {
        if (!r.tenant || !r.json.includes(SEALED)) continue; const j = JSON.parse(r.json); let hit = false;
        for (const f of fields) if (old(j[f])) { j[f] = move(j[f], r.tenant); hit = true; }
        if (hit) { this.db.prepare(`update ${table} set json=? where ${rid}=?`).run(JSON.stringify(j), r.rid); n++; }
      }
    };
    this.tx(() => {
      each('person', [...PERSON_SEALED]); each('credential', ['value']); each('device', ['optionsEnc']); each('admin', ['totpSecret', 'totpPending']); each('event', ['cardNumber']);
      for (const r of this.db.prepare('select tenant, k, v from setting').all() as any[]) if (r.tenant && old(r.v)) { this.setSetting(r.tenant, r.k, move(r.v, r.tenant) as string); n++; }
      this.setSetting('', 'clientkeys', '1');
    });
    this.peopleCache.clear(); this.credCache.clear();
    return n;
  }

  /** Everything this database holds for one client, table by table, as stored (protected values stay sealed with the client's key). */
  dumpTenant(tenant: string): Record<string, any[]> {
    const out: Record<string, any[]> = {};
    for (const t of TENANT_TABLES) {
      const order = t === 'event' ? ' order by time' : ['alarm', 'audit'].includes(t) ? ' order by id' : '';
      out[t] = (this.db.prepare(`select * from ${t} where tenant=?${order}`).all(tenant) as any[]).map(r => { const row: any = {};
        for (const [k, v] of Object.entries(r)) { if (k === 'rowid' || (k === 'id' && ['alarm', 'audit'].includes(t))) continue; row[k] = v instanceof Uint8Array ? { $bytes: Buffer.from(v).toString('base64') } : typeof v === 'bigint' ? Number(v) : v; }
        return row; });
    }
    return out;
  }
  /**
   * Puts one client back as a dump holds it: the client's present rows are removed and the dump's rows written, all or nothing.
   * The audit trail is never taken back: what is on record stays, and the dump's entries are used only where the client has none.
   * Work waiting to go out (changes for terminals, emails, sign-in sessions) is dropped, since it belongs to the state that is replaced.
   */
  loadTenant(tenant: string, dump: Record<string, any[]>): Record<string, number> {
    const counts: Record<string, number> = {};
    this.tx(() => {
      const hasAudit = Number((this.db.prepare('select count(*) as c from audit where tenant=?').get(tenant) as any).c) > 0;
      for (const t of ['outbox', 'email', 'wa_out', 'notification', 'session']) this.db.prepare(`delete from ${t} where tenant=?`).run(tenant);
      for (const t of TENANT_TABLES) {
        if (t === 'audit' && hasAudit) continue;
        this.db.prepare(`delete from ${t} where tenant=?`).run(tenant); const rows = dump[t] ?? []; counts[t] = rows.length;
        for (const r of rows) {
          if (r.tenant !== tenant) throw new Error(`The backup holds a row of another client in ${t}. Nothing was changed.`);
          const cols = Object.keys(r).filter(c => /^[a-z_]+$/.test(c));
          this.db.prepare(`insert into ${t}(${cols.join(',')}) values(${cols.map(() => '?').join(',')})`).run(...cols.map(c => r[c] && typeof r[c] === 'object' && '$bytes' in r[c] ? Buffer.from(r[c].$bytes, 'base64') : r[c]));
        }
      }
    });
    this.tenantKeys.delete(tenant); this.peopleCache.delete(tenant); this.credCache.delete(tenant);
    return counts;
  }

  /** Run several writes as one transaction: all or nothing, and far faster than one disk sync per row. */
  tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.inTx = true; this.db.exec('begin');
    try { const r = fn(); this.db.exec('commit'); return r; } catch (e) { this.db.exec('rollback'); this.peopleCache.clear(); this.credCache.clear(); throw e; } finally { this.inTx = false; }
  }
  private inTx = false;

  /** Queue a change for a device. One pending row per (device, person): latest op wins. */
  enqueue(tenant: string, device: string, op: OutboxOp, person: string) {
    this.db.prepare(`insert into outbox(tenant,device,op,person) values(?,?,?,?)
      on conflict(tenant,device,person) do update set op=excluded.op, attempts=0, next_at=0, last_error=null, seq=outbox.seq+1`)
      .run(tenant, device, op, person);
  }
  due(now: number): OutboxRow[] {
    return (this.db.prepare('select id,tenant as tenantId,device as deviceId,op,person as personId,attempts,next_at as nextAttemptAt,last_error as lastError,seq from outbox where next_at<=? order by id').all(now)) as any;
  }
  pending(tenant?: string): number {
    const r = this.db.prepare(`select count(*) c from outbox ${tenant ? 'where tenant=?' : ''}`).get(...(tenant ? [tenant] : [])) as any;
    return r.c;
  }
  /** Clear a row after a push, but only if nothing re-queued it meanwhile (seq unchanged). Returns false if a newer change is waiting. */
  /** Queued changes that have failed at least once, with the terminal's last error. */
  failing(tenant: string, limit = 50): { deviceId: string; personId: string; op: string; attempts: number; lastError: string }[] {
    return this.db.prepare('select device as deviceId, person as personId, op, attempts, last_error as lastError from outbox where tenant=? and attempts>0 order by id limit ?').all(tenant, limit) as any;
  }
  done(id: number, seq?: number): boolean {
    const r = seq === undefined ? this.db.prepare('delete from outbox where id=?').run(id) : this.db.prepare('delete from outbox where id=? and seq=?').run(id, seq);
    return Number(r.changes) > 0;
  }
  /** Record a failed push. A row that was re-queued meanwhile is left alone so the newer change goes out straight away. */
  fail(id: number, err: string, nextAt: number, seq?: number) {
    if (seq === undefined) this.db.prepare('update outbox set attempts=attempts+1,last_error=?,next_at=? where id=?').run(err, nextAt, id);
    else this.db.prepare('update outbox set attempts=attempts+1,last_error=?,next_at=? where id=? and seq=?').run(err, nextAt, id, seq);
  }
  outboxRow(id: number) { return this.db.prepare('select * from outbox where id=?').get(id) as any; }

  /** Returns true if the event was new. */
  saveEvent(tenant: string, e: AccessEvent, now = new Date()): boolean {
    const receivedAt = now.toISOString();                                   // set here, never taken from the sender
    const r = this.db.prepare('insert or ignore into event(tenant,device,dev_event_id,time,json,received) values(?,?,?,?,?,?)')
      .run(tenant, e.deviceId, e.deviceEventId, e.time, JSON.stringify({ ...e, tenantId: tenant, receivedAt, cardNumber: this.seal(e.cardNumber, tenant) }), receivedAt);
    return Number(r.changes) > 0;
  }
  /** A marker for "events stored up to now". Based on arrival order, so it does not depend on any terminal's clock. */
  eventCursor(tenant: string): number {
    return Number((this.db.prepare('select max(rowid) as m from event where tenant=?').get(tenant) as any)?.m ?? 0);
  }
  eventsAfter(tenant: string, device: string, cursor: number): AccessEvent[] {
    return (this.db.prepare('select json from event where tenant=? and device=? and rowid>? order by rowid').all(tenant, device, cursor) as any[]).map(r => this.eventOut(r.json));
  }
  getEvent(tenant: string, device: string, deviceEventId: string): AccessEvent | undefined {
    const r = this.db.prepare('select json from event where tenant=? and device=? and dev_event_id=?').get(tenant, device, deviceEventId) as any;
    return r ? this.eventOut(r.json) : undefined;
  }
  /** Forget stored unknown-card numbers: one particular card (after it is assigned), or all seen before a moment. */
  scrubCardNumbers(tenant: string, by: { card?: string; before?: string }): number {
    let n = 0;
    const rows = this.db.prepare(`select rowid as id, json from event where tenant=? and json like '%"cardNumber"%'` + (by.before ? ' and time<?' : '')).all(...(by.before ? [tenant, by.before] : [tenant])) as any[];
    for (const r of rows) {
      const e = this.eventOut(r.json);
      if (by.card !== undefined && e.cardNumber !== by.card) continue;
      delete e.cardNumber; this.db.prepare('update event set json=? where rowid=?').run(JSON.stringify(e), r.id); n++;
    }
    return n;
  }
  /** Events by arrival order: those stored after row `after`, up to and including row `upTo`. */
  eventsInRows(tenant: string, after: number, upTo: number): AccessEvent[] {
    return (this.db.prepare('select json from event where tenant=? and rowid>? and rowid<=? order by rowid').all(tenant, after, upTo) as any[]).map(r => JSON.parse(r.json));
  }
  /** Events since a time, in time order, that had arrived by row `upTo`. */
  movesSince(tenant: string, from: string, upTo: number): AccessEvent[] {
    return (this.db.prepare('select json from event where tenant=? and time>=? and rowid<=? order by time asc').all(tenant, from, upTo) as any[]).map(r => JSON.parse(r.json));
  }
  eventsBetween(tenant: string, from: string, to: string): AccessEvent[] {
    return (this.db.prepare('select json from event where tenant=? and time>=? and time<=? order by time asc').all(tenant, from, to) as any[]).map(r => JSON.parse(r.json));
  }
  /** Events, newest first, narrowed by time, terminal, kind and person, one page at a time. `devices` limits the search to those terminals (a scoped user type); `userIds` to those people. */
  /** The latest granted transaction of each person, by method. */
  lastUses(tenant: string): { userId: string; type?: string; time: string }[] {
    return (this.db.prepare("select json_extract(json,'$.userId') u, json_extract(json,'$.credentialType') ct, max(time) t from event where tenant=? and json_extract(json,'$.type')='access_granted' and json_extract(json,'$.userId') is not null group by u, ct").all(tenant) as any[])
      .map(r => ({ userId: r.u, type: r.ct ?? undefined, time: r.t }));
  }
  findEvents(tenant: string, f: { from?: string; to?: string; deviceId?: string; type?: string; userIds?: string[]; devices?: Set<string>; areaId?: string; direction?: string; method?: string; reason?: string; receivedFrom?: string; receivedTo?: string } = {}, limit = 100, offset = 0): { rows: AccessEvent[]; total: number } {
    const w = ['tenant=?'], a: any[] = [tenant], list = (xs: string[]) => xs.map(() => '?').join(',');
    if (f.from) { w.push('time>=?'); a.push(f.from); }
    if (f.to) { w.push('time<=?'); a.push(f.to); }
    if (f.receivedFrom) { w.push('received>=?'); a.push(f.receivedFrom); }   // by when it arrived: events from before this version have no arrival time and are left out
    if (f.receivedTo) { w.push('received<=?'); a.push(f.receivedTo); }
    if (f.deviceId) { w.push('device=?'); a.push(f.deviceId); }
    if (f.devices) { if (!f.devices.size) return { rows: [], total: 0 }; w.push(`device in (${list([...f.devices])})`); a.push(...f.devices); }
    if (f.type) { w.push("json_extract(json,'$.type')=?"); a.push(f.type); }
    if (f.areaId) { w.push("json_extract(json,'$.areaId')=?"); a.push(f.areaId); }
    if (f.direction) { w.push("json_extract(json,'$.direction')=?"); a.push(f.direction); }
    if (f.method) { w.push("json_extract(json,'$.credentialType')=?"); a.push(f.method); }
    if (f.reason) { w.push("json_extract(json,'$.reason') like ? escape '\\'"); a.push('%' + f.reason.replace(/[\\%_]/g, c => '\\' + c) + '%'); }
    if (f.userIds) { if (!f.userIds.length) return { rows: [], total: 0 }; w.push(`json_extract(json,'$.userId') in (${list(f.userIds)})`); a.push(...f.userIds); }
    const where = w.join(' and ');
    return { total: Number((this.db.prepare(`select count(*) as n from event where ${where}`).get(...a) as any).n),
      rows: (this.db.prepare(`select json from event where ${where} order by time desc, rowid desc limit ? offset ?`).all(...a, limit, offset) as any[]).map(r => this.eventOut(r.json)) };
  }
  events(tenant: string, limit = 100): AccessEvent[] {
    return (this.db.prepare('select json from event where tenant=? order by time desc limit ?').all(tenant, limit) as any[]).map(r => JSON.parse(r.json));
  }

  // ---- privacy: finding and removing what is held about one person
  /** Every event of one person, oldest first. */
  eventsOfPerson(tenant: string, personId: string): AccessEvent[] {
    return (this.db.prepare('select json from event where tenant=? and json like ? order by time asc').all(tenant, `%${personId}%`) as any[]).map(r => this.eventOut(r.json)).filter(e => e.userId === personId);
  }
  /** Take a person's identity off their events: the swipe stays (door, time, result) for counts and investigations, with nobody attached. */
  scrubEvents(tenant: string, personId: string): number {
    const rows = this.db.prepare('select device, dev_event_id, json from event where tenant=? and json like ?').all(tenant, `%${personId}%`) as any[]; let n = 0;
    for (const r of rows) {
      const e = JSON.parse(r.json); if (e.userId !== personId) continue;
      delete e.userId; delete e.cardNumber; delete e.cardEnding; delete e.message; e.erased = true;
      this.db.prepare('update event set json=? where tenant=? and device=? and dev_event_id=?').run(JSON.stringify(e), tenant, r.device, r.dev_event_id); n++;
    }
    return n;
  }
  /** Audit entries that mention a person's record. */
  auditOfPerson(tenant: string, personId: string): { at: string; actor: string; action: string; detail: string }[] {
    return this.db.prepare('select at, actor, action, detail from audit where tenant=? and detail like ? order by id asc').all(tenant, `%${personId}%`) as any[];
  }
  /** Take names and other personal details out of the audit entries about a person. The entries stay: who did what, and when, is still on record. */
  scrubAudit(tenant: string, personId: string, words: string[]): number {
    const rows = this.db.prepare('select id, detail from audit where tenant=? and detail like ?').all(tenant, `%${personId}%`) as any[]; let n = 0;
    const clean = (v: any): any => {
      if (typeof v === 'string') { let t = v; for (const w of words) if (w.length > 2) t = t.split(w).join('(erased)'); return t; }
      if (Array.isArray(v)) return v.map(clean);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !['name', 'personName', 'email', 'phone', 'idNumber', 'employeeNo'].includes(k)).map(([k, x]) => [k, clean(x)]));
      return v;
    };
    for (const r of rows) { let d: any; try { d = JSON.parse(r.detail); } catch { continue; } const next = JSON.stringify(clean(d)); if (next !== r.detail) { this.db.prepare('update audit set detail=? where id=?').run(next, r.id); n++; } }
    return n;
  }
  adjustsOfPerson(tenant: string, personId: string): any[] { return (this.db.prepare('select json from tna_adjust where tenant=? and person=? order by date').all(tenant, personId) as any[]).map(r => JSON.parse(r.json)); }
  deleteAdjustsOf(tenant: string, personId: string): number { return Number(this.db.prepare('delete from tna_adjust where tenant=? and person=?').run(tenant, personId).changes ?? 0); }
  /** Told of every entry written to the audit trail (webhooks listen here for changes to people and visits). */ onAudit?: (tenant: string, actor: string, action: string, detail: unknown) => void;
  audit(tenant: string, actor: string, action: string, detail: unknown) {
    this.db.prepare('insert into audit(tenant,at,actor,action,detail) values(?,?,?,?,?)')
      .run(tenant, new Date().toISOString(), actor, action, JSON.stringify(detail));
    try { this.onAudit?.(tenant, actor, action, detail); } catch (e) { console.error('audit listener error', e); }
  }
}
