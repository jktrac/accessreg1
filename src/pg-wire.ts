// A small PostgreSQL client: just what TracRegisterOne needs, with no package to install.
// Speaks the server's wire protocol (version 3): TLS, password sign-in (SCRAM-SHA-256, MD5 or clear text), and statements with parameters.
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

export interface PgConfig {
  host: string; port: number; user: string; password: string; database: string;
  /** disable: never encrypt. prefer: encrypt if the server can. require: encrypt or fail. verify-full: also check the server's certificate and name. */
  ssl: 'disable' | 'prefer' | 'require' | 'verify-full'; /** A CA certificate file for verify-full (for example the one Amazon publishes for RDS). */ rootCert?: string;
  /** Keep all tables in this schema instead of "public". */ schema?: string;
}
export interface PgResult { rows: Record<string, unknown>[]; count: number }
export class PgError extends Error { code?: string; constructor(m: string, code?: string) { super(m); this.code = code; } }

const LOOPBACK = ['localhost', '127.0.0.1', '::1'];
/** Read postgres://user:password@host:port/database?sslmode=require&schema=name */
export function parsePgUrl(url: string): PgConfig {
  let u: URL; try { u = new URL(url); } catch { throw new Error('The PostgreSQL address must look like postgres://user:password@host:5432/database'); }
  if (!['postgres:', 'postgresql:'].includes(u.protocol)) throw new Error('The PostgreSQL address must start with postgres://');
  const host = decodeURIComponent(u.hostname.replace(/^\[|\]$/g, '')) || 'localhost', mode = u.searchParams.get('sslmode') ?? (LOOPBACK.includes(host) ? 'prefer' : 'require');
  if (!['disable', 'prefer', 'require', 'verify-full'].includes(mode)) throw new Error('sslmode must be disable, prefer, require or verify-full');
  const schema = u.searchParams.get('schema') ?? undefined; if (schema !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('the schema name may hold only lower-case letters, digits and _');
  const database = decodeURIComponent(u.pathname.replace(/^\//, '')); if (!database) throw new Error('The PostgreSQL address must name the database: postgres://user:password@host:5432/database');
  return { host, port: Number(u.port) || 5432, user: decodeURIComponent(u.username) || 'postgres', password: decodeURIComponent(u.password), database, ssl: mode as PgConfig['ssl'], rootCert: u.searchParams.get('sslrootcert') ?? undefined, schema };
}

const cstr = (s: string) => Buffer.from(s + '\0', 'utf8');
function msg(type: string, ...parts: Buffer[]): Buffer { const body = Buffer.concat(parts), head = Buffer.alloc(5); head.write(type, 0, 'latin1'); head.writeInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); }
const i32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; }, i16 = (n: number) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const NUMERIC = new Set([20, 21, 23, 26, 700, 701, 1700]);

export class PgConn {
  private cfg: PgConfig; private sock!: Socket; private buf: Buffer = Buffer.alloc(0); private waiting?: { resolve: () => void; reject: (e: Error) => void }; private dead?: Error;
  encrypted = false; serverVersion = '';
  constructor(cfg: PgConfig) { this.cfg = cfg; }
  get alive() { return !!this.sock && !this.dead; }

  private fail(e: Error) { if (!this.dead) this.dead = e; const w = this.waiting; this.waiting = undefined; w?.reject(this.dead); }
  private listen(s: Socket) {
    this.sock = s; s.setNoDelay(true); s.setKeepAlive(true, 30_000);
    s.on('data', d => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; const w = this.waiting; this.waiting = undefined; w?.resolve(); });
    s.on('error', e => this.fail(new PgError('The connection to PostgreSQL failed: ' + e.message))); s.on('close', () => this.fail(new PgError('The connection to PostgreSQL was closed.')));
  }
  private more(): Promise<void> { if (this.dead) return Promise.reject(this.dead); return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; }); }
  private async bytes(n: number): Promise<Buffer> { while (this.buf.length < n) await this.more(); const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out; }
  private async next(): Promise<{ type: string; body: Buffer }> { const h = await this.bytes(5); return { type: String.fromCharCode(h[0]), body: await this.bytes(h.readInt32BE(1) - 4) }; }
  private static error(body: Buffer): PgError {
    const f: Record<string, string> = {}; let i = 0; while (i < body.length && body[i] !== 0) { const k = String.fromCharCode(body[i]), end = body.indexOf(0, i + 1); f[k] = body.toString('utf8', i + 1, end); i = end + 1; }
    return new PgError(`PostgreSQL: ${f.M ?? 'error'}${f.D ? ' (' + f.D + ')' : ''}`, f.C);
  }

  async connect(timeoutMs = 10_000): Promise<void> {
    const c = this.cfg, timer = setTimeout(() => { this.fail(new PgError(`PostgreSQL at ${c.host}:${c.port} did not answer in time.`)); this.sock?.destroy(); }, timeoutMs);
    try {
      const raw = netConnect({ host: c.host, port: c.port }); await new Promise<void>((res, rej) => { raw.once('connect', res); raw.once('error', e => rej(new PgError(`PostgreSQL at ${c.host}:${c.port} could not be reached: ${e.message}`))); });
      if (c.ssl === 'disable') this.listen(raw);
      else {
        raw.write(Buffer.concat([i32(8), i32(80877103)]));
        const answer = await new Promise<string>((res, rej) => { raw.once('data', d => res(String.fromCharCode(d[0]))); raw.once('error', rej); raw.once('close', () => rej(new PgError('The connection to PostgreSQL was closed.'))); });
        if (answer === 'S') {
          const verify = c.ssl === 'verify-full', tls = tlsConnect({ socket: raw, servername: /^[\d.:a-f]+$/i.test(c.host) ? undefined : c.host, rejectUnauthorized: verify, ca: c.rootCert ? readFileSync(c.rootCert) : undefined });
          await new Promise<void>((res, rej) => { tls.once('secureConnect', res); tls.once('error', e => rej(new PgError(`The encrypted connection to PostgreSQL could not be set up: ${e.message}`))); });
          this.encrypted = true; this.listen(tls);
        } else if (c.ssl === 'prefer') this.listen(raw);
        else { raw.destroy(); throw new PgError('This PostgreSQL server does not offer an encrypted connection, and sslmode asks for one.'); }
      }
      const hello = Buffer.concat([i32(196608), cstr('user'), cstr(c.user), cstr('database'), cstr(c.database), cstr('client_encoding'), cstr('UTF8'), cstr('application_name'), cstr('access-register'), Buffer.from([0])]);
      this.sock.write(Buffer.concat([i32(hello.length + 4), hello]));
      await this.authenticate();
      if (c.schema) await this.script(`create schema if not exists "${c.schema}"; set search_path to "${c.schema}"`);
    } finally { clearTimeout(timer); }
  }
  private async authenticate(): Promise<void> {
    const c = this.cfg; let scram: { first: string; nonce: string; serverSig?: Buffer } | undefined;
    for (;;) {
      const m = await this.next();
      if (m.type === 'E') throw PgConn.error(m.body);
      if (m.type === 'Z') return;
      if (m.type === 'S') { const [k, v] = m.body.toString('utf8').split('\0'); if (k === 'server_version') this.serverVersion = v; continue; }
      if (m.type !== 'R') continue;
      const code = m.body.readInt32BE(0);
      if (code === 0) continue;
      if ((code === 3 || code === 5) && !this.encrypted && !LOOPBACK.includes(c.host)) throw new PgError('This PostgreSQL server asks for the password in a weak form over an unencrypted connection. Use sslmode=require, or set the server to scram-sha-256.');
      if (code === 3) this.sock.write(msg('p', cstr(c.password)));
      else if (code === 5) { const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex'); this.sock.write(msg('p', cstr('md5' + md5(Buffer.concat([Buffer.from(md5(c.password + c.user)), m.body.subarray(4, 8)]))))); }
      else if (code === 10) {
        if (!m.body.subarray(4).toString('latin1').split('\0').includes('SCRAM-SHA-256')) throw new PgError('This PostgreSQL server asks for a sign-in method that is not supported here.');
        const nonce = randomBytes(18).toString('base64'); scram = { first: `n=,r=${nonce}`, nonce };
        const first = Buffer.from('n,,' + scram.first); this.sock.write(msg('p', cstr('SCRAM-SHA-256'), i32(first.length), first));
      } else if (code === 11 && scram) {
        const server = m.body.subarray(4).toString('utf8'), p = Object.fromEntries(server.split(',').map(x => [x[0], x.slice(2)]));
        if (!p.r?.startsWith(scram.nonce) || !p.s || !(Number(p.i) >= 4096 && Number(p.i) <= 10_000_000)) throw new PgError('The PostgreSQL server\'s sign-in answer is not valid.');
        const salted = pbkdf2Sync(c.password.normalize('NFKC'), Buffer.from(p.s, 'base64'), Number(p.i), 32, 'sha256'), hmac = (k: Buffer, d: string) => createHmac('sha256', k).update(d).digest();
        const clientKey = hmac(salted, 'Client Key'), bare = `c=biws,r=${p.r}`, authMsg = `${scram.first},${server},${bare}`, sig = hmac(createHash('sha256').update(clientKey).digest(), authMsg);
        scram.serverSig = hmac(hmac(salted, 'Server Key'), authMsg);
        this.sock.write(msg('p', Buffer.from(`${bare},p=${Buffer.from(clientKey.map((b, i) => b ^ sig[i])).toString('base64')}`)));
      } else if (code === 12 && scram?.serverSig) {
        const v = Buffer.from(m.body.subarray(4).toString('utf8').replace(/^v=/, ''), 'base64'); if (v.length !== scram.serverSig.length || !timingSafeEqual(v, scram.serverSig)) throw new PgError('The PostgreSQL server could not prove it knows the password: the connection is not trusted.');
      } else throw new PgError('This PostgreSQL server asks for a sign-in method that is not supported here (use scram-sha-256).');
    }
  }

  private static value(raw: Buffer | null, oid: number): unknown {
    if (raw === null) return null; const s = raw.toString('utf8');
    if (NUMERIC.has(oid)) return Number(s); if (oid === 17) return Buffer.from(s.slice(2), 'hex'); if (oid === 16) return s === 't' ? 1 : 0; return s;
  }
  private static param(v: unknown): Buffer | null {
    if (v === null || v === undefined) return null; if (typeof v === 'boolean') return Buffer.from(v ? '1' : '0');
    if (v instanceof Uint8Array) return Buffer.from('\\x' + Buffer.from(v).toString('hex')); return Buffer.from(String(v), 'utf8');
  }
  /** Collect what the server sends until it is ready again. The first error is thrown after that, so the connection stays usable. */
  private async results(): Promise<PgResult> {
    let fields: { name: string; oid: number }[] = [], rows: Record<string, unknown>[] = [], count = 0, err: PgError | undefined;
    for (;;) {
      const m = await this.next(), b = m.body;
      if (m.type === 'T') { fields = []; rows = []; let o = 2; for (let i = 0, n = b.readInt16BE(0); i < n; i++) { const end = b.indexOf(0, o); fields.push({ name: b.toString('utf8', o, end), oid: b.readInt32BE(end + 7) }); o = end + 19; } }
      else if (m.type === 'D') { const row: Record<string, unknown> = {}; let o = 2; for (let i = 0, n = b.readInt16BE(0); i < n; i++) { const len = b.readInt32BE(o); o += 4; row[fields[i].name] = PgConn.value(len < 0 ? null : b.subarray(o, o + len), fields[i].oid); if (len > 0) o += len; } rows.push(row); }
      else if (m.type === 'C') { const tag = b.toString('utf8', 0, b.length - 1).split(' '); count = Number(tag[tag.length - 1]) || 0; }
      else if (m.type === 'E') err ??= PgConn.error(b);
      else if (m.type === 'Z') { if (err) throw err; return { rows, count }; }
    }
  }
  /** One statement with $1, $2 ... parameters. */
  async query(sql: string, params: unknown[] = []): Promise<PgResult> {
    if (this.dead) throw this.dead; const vals = params.map(PgConn.param);
    this.sock.write(Buffer.concat([msg('P', cstr(''), cstr(sql), i16(0)),
      msg('B', cstr(''), cstr(''), i16(0), i16(vals.length), ...vals.map(v => v === null ? i32(-1) : Buffer.concat([i32(v.length), v])), i16(0)),
      msg('D', Buffer.from('P'), cstr('')), msg('E', cstr(''), i32(0)), msg('S')]));
    return this.results();
  }
  /** Several statements separated by ; with no parameters. */
  async script(sql: string): Promise<PgResult> { if (this.dead) throw this.dead; this.sock.write(msg('Q', cstr(sql))); return this.results(); }
  close() { try { this.sock?.write(msg('X')); this.sock?.end(); } catch { /* already gone */ } }
}
