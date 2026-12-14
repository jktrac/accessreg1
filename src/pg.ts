// PostgreSQL behind the same few calls the store makes on SQLite: prepare(sql).run/get/all and exec(sql).
// The store is written for SQLite; each statement is rewritten for PostgreSQL here, so there is one set of statements to maintain.
import { Worker, MessageChannel, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import { parsePgUrl, type PgConfig } from './pg-wire.ts';

export const isPgUrl = (path: string) => /^postgres(ql)?:\/\//i.test(path);

/** The columns that identify a row, for the tables the store replaces rows in. */
const KEYS: Record<string, string[]> = { person: ['tenant', 'id'], credential: ['tenant', 'id'], device: ['tenant', 'id'], schedule: ['tenant', 'id'], agroup: ['tenant', 'id'], visit: ['tenant', 'id'], blacklist: ['tenant', 'id'], emap: ['tenant', 'id'],
  emap_image: ['tenant', 'id'], shift: ['tenant', 'id'], setting: ['tenant', 'k'], tna_adjust: ['tenant', 'person', 'date'], admin: ['tenant', 'username'], ai_key: ['hash'], oauth_client: ['id'], oauth_grant: ['id'], event: ['tenant', 'device', 'dev_event_id'] };
/** Tables whose rows are numbered by the database. */
const NUMBERED = new Set(['outbox', 'email', 'wa_out', 'alarm', 'notification', 'audit']);

/** Rewrite one of the store's statements for PostgreSQL. */
export function toPg(sql: string): string {
  let s = sql.trim().replace(/\s+/g, ' ');
  const ins = /^insert (or replace |or ignore )?into (\w+)\s*\(([^)]*)\)/i.exec(s);
  if (ins) {
    const [, how, table, colList] = ins, cols = colList.split(',').map(c => c.trim());
    if (how) {
      s = s.replace(/^insert or (replace|ignore) into/i, 'insert into'); const key = KEYS[table]; if (!key) throw new Error(`no key known for table ${table}`);
      const rest = cols.filter(c => !key.includes(c));
      s += /replace/i.test(how) && rest.length ? ` on conflict (${key.join(',')}) do update set ${rest.map(c => `${c}=excluded.${c}`).join(', ')}` : ` on conflict (${key.join(',')}) do nothing`;
    }
    if (NUMBERED.has(table)) s += ' returning id';
  }
  s = s.replace(/json_extract\(\s*json\s*,\s*'\$\.(\w+)'\s*\)/gi, "(json::json->>'$1')");
  s = s.replace(/\bas ([a-z]+[A-Z]\w*)/g, 'as "$1"');                  // PostgreSQL folds unquoted names to lower case
  s = s.replace(/ like /gi, ' ilike ');                                 // SQLite's like ignores case
  let n = 0, out = '', quoted = false;                                  // ? becomes $1, $2 ... except inside '...'
  for (const ch of s) { if (ch === "'") quoted = !quoted; out += ch === '?' && !quoted ? '$' + (++n) : ch; }
  return out;
}
/** Rewrite the store's table definitions for PostgreSQL. */
export function ddlToPg(sql: string): string {
  return sql.replace(/integer primary key autoincrement/gi, 'bigserial primary key').replace(/\binteger\b/gi, 'bigint').replace(/\bblob\b/gi, 'bytea')
    .replace(/\btext\b/gi, 'text collate "C"')                          // compare text byte by byte, as SQLite does: dates and names then sort the same on both
    .replace(/create table if not exists event\(/i, 'create table if not exists event(rowid bigserial, ')   // SQLite numbers every row by itself; the event log relies on that
    + '\ncreate index if not exists event_rowid on event(tenant, rowid);';
}

export class PgDb {
  private worker: Worker; private port: MessagePort; private flag: Int32Array; private cache = new Map<string, string>(); readonly config: PgConfig;
  constructor(url: string) {
    this.config = parsePgUrl(url); if (!this.config.password && process.env.ACCESSCTL_DATABASE_PASSWORD) this.config.password = process.env.ACCESSCTL_DATABASE_PASSWORD;
    this.flag = new Int32Array(new SharedArrayBuffer(4)); const { port1, port2 } = new MessageChannel(); this.port = port1;
    this.worker = new Worker(new URL('./pg-worker.ts', import.meta.url), { workerData: { port: port2, flag: this.flag, config: this.config }, transferList: [port2] });
    this.worker.unref(); (port1 as any).unref?.();
    this.worker.on('error', () => { Atomics.store(this.flag, 0, 2); Atomics.notify(this.flag, 0); });
  }
  private nap = new Int32Array(new SharedArrayBuffer(4));
  /** Ask the connection's thread and wait here for the answer. */
  call(m: object): { rows: any[]; count: number } {
    Atomics.store(this.flag, 0, 0); this.port.postMessage(m);
    if (Atomics.wait(this.flag, 0, 0, 60_000) === 'timed-out') throw new Error('PostgreSQL did not answer within a minute.');
    // The thread posts its answer and then wakes us. The wake-up can arrive a moment before the answer can be read, so look again briefly before giving up.
    let got = receiveMessageOnPort(this.port)?.message as any;
    for (let i = 0; !got && i < 2000 && Atomics.load(this.flag, 0) !== 2; i++) { Atomics.wait(this.nap, 0, 0, 1); got = receiveMessageOnPort(this.port)?.message as any; }
    if (!got) throw new Error('The PostgreSQL connection stopped working.');
    if (got.error) { const e: any = new Error(got.error); e.code = got.code; throw e; }
    for (const r of got.ok.rows) for (const k in r) if (r[k] instanceof Uint8Array) r[k] = Buffer.from(r[k]);
    return got.ok;
  }
  info(): { encrypted: boolean; version: string } { const r = this.call({ kind: 'info', sql: '' }).rows[0]; return { encrypted: !!r.encrypted, version: r.version }; }
  exec(sql: string) { const s = sql.trim(); this.call({ kind: 'script', sql: /^create /i.test(s) ? ddlToPg(s) : s }); }
  prepare(sql: string) {
    let text = this.cache.get(sql); if (!text) { text = toPg(sql); this.cache.set(sql, text); }
    const q = (params: unknown[]) => this.call({ kind: 'query', sql: text, params });
    return {
      run: (...a: unknown[]) => { const r = q(a); return { changes: r.count, lastInsertRowid: r.rows[0]?.id ?? 0 }; },
      get: (...a: unknown[]) => q(a).rows[0] as any,
      all: (...a: unknown[]) => q(a).rows as any[],
    };
  }
  close() { void this.worker.terminate(); }
}
