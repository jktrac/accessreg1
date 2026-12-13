// Move an existing Access Register database from an SQLite file to PostgreSQL. Run with the app stopped:
//
//   node scripts/sqlite-to-postgres.ts /path/accessctl.db "postgres://user:password@host:5432/database"
//
// Everything is copied as it is, numbers included. Encrypted values stay encrypted with the same key,
// so the app must be started on PostgreSQL with the SAME ACCESSCTL_SECRET_KEY as before.
// The SQLite file is only read; it is left untouched. The PostgreSQL database must be empty of Access Register data.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { Store } from '../src/store.ts';
import { isPgUrl } from '../src/pg.ts';

const [file, url] = process.argv.slice(2);
if (!file || !url || !isPgUrl(url)) { console.error('Use: node scripts/sqlite-to-postgres.ts <sqlite file> "postgres://user:password@host:5432/database"'); process.exit(2); }
if (!existsSync(file)) { console.error(`${file} does not exist`); process.exit(1); }
try {
  const src = new DatabaseSync(file, { readOnly: true });
  const store = new Store(url), db = store.db as any;                  // creates the tables; no key needed, nothing is read or written through the store itself
  const tables = (src.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name").all() as any[]).map(r => r.name as string);
  const there = (db.prepare("select table_name from information_schema.tables where table_schema = current_schema()").all() as any[]).map(r => r.table_name as string);
  const unknown = tables.filter(t => !there.includes(t)); if (unknown.length) throw new Error(`The SQLite file has tables this version does not know (${unknown.join(', ')}). Update Access Register first.`);
  for (const t of ['person', 'admin', 'device', 'event', 'audit']) if (Number(db.prepare(`select count(*) as n from ${t}`).get().n) > 0) throw new Error(`The PostgreSQL database already holds Access Register data (table ${t}). Nothing was copied. Use an empty database or another schema (add ?schema=name to the address).`);
  db.exec('begin'); let total = 0;
  try {
    db.prepare("delete from setting where tenant='' and k='keycheck'").run();   // the source's own marker is copied instead
    for (const t of tables) {
      const cols = (src.prepare(`pragma table_info(${t})`).all() as any[]).map(c => c.name as string), numbered = cols[0] === 'id' && (src.prepare(`pragma table_info(${t})`).all() as any[])[0].type.toLowerCase() === 'integer' && t !== 'session';
      const select = t === 'event' ? `select rowid as rowid, ${cols.join(',')} from event order by rowid` : `select ${cols.join(',')} from ${t}${numbered ? ' order by id' : ''}`, all = t === 'event' ? ['rowid', ...cols] : cols;
      const put = `insert into ${t}(${all.join(',')}) values(${all.map((_, i) => '$' + (i + 1)).join(',')})`; let n = 0;
      for (const row of src.prepare(select).iterate() as Iterable<any>) { (db as any).call({ kind: 'query', sql: put, params: all.map(c => row[c]) }); n++; }
      if (t === 'event') db.exec(`select setval(pg_get_serial_sequence('event','rowid'), coalesce((select max(rowid) from event), 0) + 1, false)`);
      else if (numbered) db.exec(`select setval(pg_get_serial_sequence('${t}','id'), coalesce((select max(id) from ${t}), 0) + 1, false)`);
      console.log(`${t.padEnd(14)} ${n}`); total += n;
    }
    db.exec('commit');
  } catch (e) { db.exec('rollback'); throw e; }
  for (const t of tables) { const a = Number((src.prepare(`select count(*) as n from ${t}`).get() as any).n), b = Number(db.prepare(`select count(*) as n from ${t}`).get().n); if (a !== b) throw new Error(`Check failed: ${t} has ${a} rows in SQLite and ${b} in PostgreSQL.`); }
  console.log(`\nCopied ${total} rows in ${tables.length} tables, and the counts match.\nNow start the app with ACCESSCTL_DATABASE_URL set to this PostgreSQL address and the SAME ACCESSCTL_SECRET_KEY as before.\nKeep the SQLite file until you have checked the result.`);
  process.exit(0);
} catch (e: any) { const m = String(e?.message ?? e); console.error(/encrypted values/.test(m) ? 'The PostgreSQL database already holds Access Register data. Nothing was copied. Use an empty database or another schema (add ?schema=name to the address).' : m); process.exit(1); }
