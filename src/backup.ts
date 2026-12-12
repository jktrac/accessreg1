// Database backups: a complete, consistent copy of the database file, taken while the app runs.
//
// Automatic: once a day into a "backups" folder beside the database, keeping the newest 14 (see main.ts).
// By hand:   node --no-warnings src/backup.ts <database file> [folder]      take a backup now
//            node --no-warnings src/backup.ts --check <backup file>          test that a backup can be read
// Restore:   stop the app, copy the backup over the database file, start the app with the SAME secret key.
//
// A backup holds the same encrypted fields as the live database. Without the secret key it cannot be opened by the app.
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const NAME = /^accessctl-\d{8}-\d{6}\.db$/;
export interface BackupInfo { file: string; at: string; bytes: number }

/** Backups in a folder, newest first. */
export function listBackups(dir: string): BackupInfo[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => NAME.test(f)).map(file => { const st = statSync(join(dir, file)); return { file, at: st.mtime.toISOString(), bytes: st.size }; }).sort((a, b) => a.file < b.file ? 1 : -1);
}
/** Can this file be opened as a database, and is it whole? Returns the number of people in it as a quick sanity figure. */
export function checkBackup(file: string): { ok: boolean; people?: number; problem?: string } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const r = (db.prepare('pragma integrity_check').all() as any[]).map(x => Object.values(x)[0]);
    if (r.length !== 1 || r[0] !== 'ok') return { ok: false, problem: String(r[0] ?? 'integrity check failed') };
    return { ok: true, people: Number((db.prepare('select count(*) c from person').get() as any).c) };
  } catch (e: any) { return { ok: false, problem: String(e?.message ?? e) }; }
  finally { try { db?.close(); } catch { /* already closed */ } }
}
/**
 * Copy the database at `dbPath` into `dir`, check the copy, and delete all but the newest `keep` backups.
 * Uses SQLite's own snapshot (VACUUM INTO), so the copy is consistent even while the app is writing.
 */
export function takeBackup(dbPath: string, dir: string, keep = 14, now = new Date()): BackupInfo {
  if (dbPath === ':memory:' || !existsSync(dbPath)) throw new Error('there is no database file to back up');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15), file = `accessctl-${stamp}.db`, target = join(dir, file);
  if (existsSync(target)) rmSync(target);                             // two in the same second: the later one wins
  const src = new DatabaseSync(dbPath, { readOnly: true });
  try { src.prepare('vacuum into ?').run(target); } finally { src.close(); }
  try { chmodSync(target, 0o600); } catch { /* not every file system has permissions */ }
  const check = checkBackup(target);
  if (!check.ok) { rmSync(target, { force: true }); throw new Error('the backup could not be read back: ' + check.problem); }
  for (const old of listBackups(dir).slice(Math.max(keep, 1))) rmSync(join(dir, old.file), { force: true });
  return { file, at: now.toISOString(), bytes: statSync(target).size };
}

export interface BackupStatus { enabled: boolean; lastAt?: string; lastBytes?: number; kept?: number; error?: string }
/** Takes a backup when the newest one is older than a day. Call it every so often; it does nothing in between. */
export class BackupJob {
  private dbPath: string; private dir: string; private keep: number; private error?: string; enabled: boolean;
  constructor(dbPath: string, dir: string, keep = 14, enabled = true) { this.dbPath = dbPath; this.dir = dir; this.keep = keep; this.enabled = enabled && dbPath !== ':memory:'; }
  tick(now = new Date()): BackupInfo | undefined {
    if (!this.enabled) return undefined;
    const last = listBackups(this.dir)[0];
    if (last && now.getTime() - Date.parse(last.at) < 24 * 3_600_000) return undefined;
    try { const b = takeBackup(this.dbPath, this.dir, this.keep, now); this.error = undefined; return b; }
    catch (e: any) { this.error = String(e?.message ?? e); console.error('backup failed:', this.error); return undefined; }
  }
  status(): BackupStatus {
    if (!this.enabled) return { enabled: false };
    const all = listBackups(this.dir);
    return { enabled: true, lastAt: all[0]?.at, lastBytes: all[0]?.bytes, kept: all.length, error: this.error };
  }
}

// ---- run by hand
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--check' && args[1]) {
      const r = checkBackup(args[1]);
      console.log(r.ok ? `This backup is complete and readable (${r.people} people in it).` : `This backup is NOT usable: ${r.problem}`); process.exit(r.ok ? 0 : 1);
    } else if (args[0] && !args[0].startsWith('-')) {
      const dir = args[1] ?? join(resolve(args[0], '..'), 'backups'), b = takeBackup(args[0], dir, Number(process.env.ACCESSCTL_BACKUP_KEEP ?? 14) || 14);
      console.log(`Backup written and checked: ${join(dir, b.file)} (${Math.round(b.bytes / 1024)} KB)`);
    } else { console.log('Usage:\n  node --no-warnings src/backup.ts <database file> [folder]\n  node --no-warnings src/backup.ts --check <backup file>'); process.exit(2); }
  } catch (e: any) { console.error('Backup failed: ' + (e?.message ?? e)); process.exit(1); }
}
