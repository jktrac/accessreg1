// A backup of one client, on its own and encrypted with that client's own key.
//
// The whole-database backup stays the copy for a disaster. This one is for a single client: put that client back
// without touching the others, hand a client its data, or remove a client's backups when it leaves.
//
// The file:  "TR1B" | length of the header (4 bytes) | header (JSON) | the data, gzipped and sealed (AES-256-GCM) | tag (16 bytes)
// The header is readable and says whose backup it is, when it was made and by which version, and carries the client's
// key sealed with the installation's secret. So a file can be opened with the installation's secret alone, and with
// nothing less: not by another client's key, and not by anyone who holds only the file.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';

const MAGIC = Buffer.from('TR1B'), NAME = /^[\w.-]{1,80}-\d{8}-\d{6}\.tr1b$/, SAFE = /^[\w.-]{1,80}$/;
export interface ClientBackup { file: string; at: string; bytes: number }
export interface BackupHeader { format: 'tracregisterone-client-backup'; v: 1; tenant: string; at: string; version: string; rows: Record<string, number>; key: string; iv: string }

export class TenantBackups {
  private store: Store; private version: string; readonly dir: string; readonly keep: number; private lastRun = '';
  /** `dir` empty: backups can still be made and downloaded, but none is kept on the server and none is made by itself. */
  constructor(store: Store, dir: string, keep = 14, version = '') { this.store = store; this.dir = dir ? resolve(dir) : ''; this.keep = Math.max(1, keep); this.version = version; }
  get ready(): boolean { return this.store.sealing; }
  private need() { if (!this.store.sealing) throw new HttpError(409, 'Client backups are encrypted, so the server needs its secret key (ACCESSCTL_SECRET_KEY). Start it with one.'); }
  private folder(tenant: string) { if (!SAFE.test(tenant)) throw new HttpError(400, 'That client name cannot be used as a folder name.'); return join(this.dir, tenant); }

  /** The encrypted backup of one client, as a file's bytes. */
  build(tenant: string, now = new Date()): { name: string; data: Buffer; header: BackupHeader } {
    this.need();
    const key = this.store.rawTenantKey(tenant)!, wrapped = this.store.wrappedTenantKey(tenant)!, dump = this.store.dumpTenant(tenant);
    const iv = randomBytes(12), header: BackupHeader = { format: 'tracregisterone-client-backup', v: 1, tenant, at: now.toISOString(), version: this.version, rows: Object.fromEntries(Object.entries(dump).map(([t, r]) => [t, r.length])), key: wrapped, iv: iv.toString('base64') };
    const head = Buffer.from(JSON.stringify(header)), len = Buffer.alloc(4); len.writeUInt32BE(head.length);
    const c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(head);                       // the header cannot be changed without the file failing to open
    const body = Buffer.concat([c.update(gzipSync(Buffer.from(JSON.stringify(dump)))), c.final()]);
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return { name: `${tenant}-${stamp}.tr1b`, data: Buffer.concat([MAGIC, len, head, body, c.getAuthTag()]), header };
  }
  /** Reads a backup's header without opening it. */
  static header(data: Buffer): { header: BackupHeader; head: Buffer; rest: Buffer } {
    if (data.length < 40 || !data.subarray(0, 4).equals(MAGIC)) throw new HttpError(400, 'This is not a TracRegisterOne client backup.');
    const n = data.readUInt32BE(4); if (n > 1_000_000 || 8 + n + 16 > data.length) throw new HttpError(400, 'The backup file is damaged.');
    const head = data.subarray(8, 8 + n); let header: BackupHeader; try { header = JSON.parse(head.toString('utf8')); } catch { throw new HttpError(400, 'The backup file is damaged.'); }
    if (header.format !== 'tracregisterone-client-backup' || header.v !== 1) throw new HttpError(400, 'This backup was made by a version this server does not know.');
    return { header, head, rest: data.subarray(8 + n) };
  }
  /** Opens a backup and returns what it holds. Fails if the file was changed, or was made under another installation's secret. */
  open(data: Buffer): { header: BackupHeader; dump: Record<string, any[]> } {
    this.need(); const { header, head, rest } = TenantBackups.header(data);
    let key: Buffer; try { key = this.store.unwrapKey(header.key); } catch { throw new HttpError(400, 'This backup was made under another secret key, so this server cannot open it.'); }
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64')); d.setAAD(head); d.setAuthTag(rest.subarray(rest.length - 16));
      return { header, dump: JSON.parse(gunzipSync(Buffer.concat([d.update(rest.subarray(0, rest.length - 16)), d.final()])).toString('utf8')) };
    } catch { throw new HttpError(400, 'The backup file cannot be opened: it is damaged or has been changed.'); }
  }

  /** Makes a backup now and, where a folder is set, keeps it there and removes the oldest beyond the number kept. */
  exportNow(tenant: string, actor: string, now = new Date()): ClientBackup & { data: Buffer } {
    const b = this.build(tenant, now);
    if (this.dir) { const f = this.folder(tenant); mkdirSync(f, { recursive: true, mode: 0o700 }); const path = join(f, b.name); writeFileSync(path, b.data, { mode: 0o600 }); try { chmodSync(path, 0o600); } catch { /* not on every file system */ }
      for (const old of this.list(tenant).slice(this.keep)) rmSync(join(f, old.file), { force: true }); }
    this.store.audit(tenant, actor, 'backup.client', { file: b.name, bytes: b.data.length, kept: !!this.dir });
    return { file: b.name, at: b.header.at, bytes: b.data.length, data: b.data };
  }
  list(tenant: string): ClientBackup[] {
    if (!this.dir || !SAFE.test(tenant)) return []; const f = join(this.dir, tenant); if (!existsSync(f)) return [];
    return readdirSync(f).filter(n => NAME.test(n) && n.startsWith(tenant + '-')).map(file => { const st = statSync(join(f, file)), m = /-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\.tr1b$/.exec(file)!; return { file, at: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`, bytes: st.size }; }).sort((a, b) => a.file < b.file ? 1 : -1);
  }
  read(tenant: string, file: string): Buffer {
    if (!this.dir || !NAME.test(file) || !file.startsWith(tenant + '-')) throw new HttpError(404, 'backup not found');
    const path = join(this.folder(tenant), file); if (!existsSync(path)) throw new HttpError(404, 'backup not found'); return readFileSync(path);
  }
  /** Puts a client back from a backup. The backup must be that client's own. A backup of the present state is taken first, where a folder is set. */
  restore(tenant: string, data: Buffer, actor: string): { at: string; rows: Record<string, number>; savedFirst?: string } {
    const { header, dump } = this.open(data);
    if (header.tenant !== tenant) throw new HttpError(400, `This is a backup of "${header.tenant}", not of "${tenant}". A client is only put back from its own backup.`);
    const savedFirst = this.dir ? this.exportNow(tenant, actor).file : undefined;
    const rows = this.store.loadTenant(tenant, dump);
    this.store.audit(tenant, actor, 'backup.client_restored', { from: header.at, madeBy: header.version, rows: Object.values(rows).reduce((a, b) => a + b, 0), savedFirst });
    return { at: header.at, rows, savedFirst };
  }
  /** Removes every kept backup of a client: for a client that has left. */
  removeAll(tenant: string, actor: string): number { const all = this.list(tenant); for (const b of all) rmSync(join(this.folder(tenant), b.file), { force: true }); if (all.length) this.store.audit(tenant, actor, 'backup.client_removed', { files: all.length }); return all.length; }

  /** Once a day, a backup of every client, where a folder is set. */
  tick(tenants: string[], now = new Date()): number {
    if (!this.dir || !this.store.sealing) return 0; const day = now.toISOString().slice(0, 10); if (this.lastRun === day) return 0; this.lastRun = day; let n = 0;
    for (const t of tenants) { if (!SAFE.test(t) || this.list(t)[0]?.at.slice(0, 10) === day) continue; try { this.exportNow(t, 'system', now); n++; } catch (e) { console.error(`client backup of ${t} failed`, e); } }
    return n;
  }
}
