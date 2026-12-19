import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/store.ts';
import { toPg, ddlToPg, isPgUrl } from '../src/pg.ts';
import { parsePgUrl } from '../src/pg-wire.ts';

test('PostgreSQL: the store\'s SQLite statements are rewritten correctly', () => {
  assert.equal(toPg('select v from setting where tenant=? and k=?'), 'select v from setting where tenant=$1 and k=$2');
  assert.equal(toPg('insert or replace into setting(tenant,k,v) values(?,?,?)'), 'insert into setting(tenant,k,v) values($1,$2,$3) on conflict (tenant,k) do update set v=excluded.v');
  assert.equal(toPg('insert or replace into credential(id,tenant,person,json) values(?,?,?,?)'), 'insert into credential(id,tenant,person,json) values($1,$2,$3,$4) on conflict (tenant,id) do update set person=excluded.person, json=excluded.json');
  assert.equal(toPg('insert or ignore into event(tenant,device,dev_event_id,time,json) values(?,?,?,?,?)'), 'insert into event(tenant,device,dev_event_id,time,json) values($1,$2,$3,$4,$5) on conflict (tenant,device,dev_event_id) do nothing');
  assert.equal(toPg('insert into alarm(tenant,device,type,status,at,json) values(?,?,?,?,?,?)'), 'insert into alarm(tenant,device,type,status,at,json) values($1,$2,$3,$4,$5,$6) returning id', 'the new row\'s number is asked for');
  assert.match(toPg(`insert into outbox(tenant,device,op,person) values(?,?,?,?)\n      on conflict(tenant,device,person) do update set op=excluded.op, seq=outbox.seq+1`), /values\(\$1,\$2,\$3,\$4\) on conflict\(tenant,device,person\) do update set op=excluded\.op, seq=outbox\.seq\+1 returning id$/);
  assert.equal(toPg('select tenant as tenantId, next_at as nextAttemptAt, count(*) as n from outbox'), 'select tenant as "tenantId", next_at as "nextAttemptAt", count(*) as n from outbox', 'mixed-case names survive');
  assert.equal(toPg("select json_extract(json,'$.userId') u from event where json_extract(json,'$.type')='access_granted'"), "select (json::json->>'userId') u from event where (json::json->>'type')='access_granted'");
  assert.equal(toPg("select 1 from audit where actor like ? escape '\\' and detail like '%what?%'"), "select 1 from audit where actor ilike $1 escape '\\' and detail ilike '%what?%'", 'a ? inside quotes is left alone; like ignores case as in SQLite');
  assert.throws(() => toPg('insert or replace into mystery(a) values(?)'), /no key known for table mystery/);
  const ddl = ddlToPg('create table if not exists event(tenant text, json text, primary key(tenant));\ncreate table if not exists email(id integer primary key autoincrement, next_at integer default 0);\ncreate table if not exists emap_image(id text, data blob);');
  assert.match(ddl, /event\(rowid bigserial, tenant text collate "C"/); assert.match(ddl, /email\(id bigserial primary key, next_at bigint default 0\)/); assert.match(ddl, /data bytea/); assert.match(ddl, /create index if not exists event_rowid/);
});

test('PostgreSQL: the address is read with safe defaults', () => {
  assert.deepEqual(parsePgUrl('postgres://ar:p%40ss%2Fword@db.example.com/access?schema=acme'), { host: 'db.example.com', port: 5432, user: 'ar', password: 'p@ss/word', database: 'access', ssl: 'require', rootCert: undefined, schema: 'acme' });
  assert.equal(parsePgUrl('postgresql://u:p@localhost:5433/x').ssl, 'prefer', 'on the same machine encryption is optional'); assert.equal(parsePgUrl('postgres://u:p@10.0.0.5/x').ssl, 'require', 'over a network it is required unless switched off on purpose');
  assert.deepEqual([parsePgUrl('postgres://u:p@h/x?sslmode=verify-full&sslrootcert=/etc/rds.pem').ssl, parsePgUrl('postgres://u:p@h/x?sslmode=verify-full&sslrootcert=/etc/rds.pem').rootCert], ['verify-full', '/etc/rds.pem']);
  assert.throws(() => parsePgUrl('postgres://u:p@h'), /must name the database/); assert.throws(() => parsePgUrl('postgres://u:p@h/x?sslmode=maybe'), /sslmode must be/); assert.throws(() => parsePgUrl('postgres://u:p@h/x?schema=a;drop'), /schema name/);
  assert.deepEqual([isPgUrl('postgres://x'), isPgUrl('PostgreSQL://x'), isPgUrl('/data/accessctl.db'), isPgUrl(':memory:')], [true, true, false, false]);
});

// The rest needs a PostgreSQL server: ACCESSCTL_TEST_PG=postgres://user:password@host:port/database
// With that set, every other test in this project also runs on PostgreSQL (each in-memory store gets a schema of its own).
const PG = process.env.ACCESSCTL_TEST_PG, withSchema = (s: string) => `${PG}${PG!.includes('?') ? '&' : '?'}schema=${s}`;

test('PostgreSQL: values come back as they went in, and a lost connection is picked up again', { skip: !PG && 'set ACCESSCTL_TEST_PG to run' }, () => {
  const s = new Store(withSchema('t_' + randomBytes(6).toString('hex')), 'a-key-for-the-postgres-test');
  assert.match(s.pg!.info().version, /^\d+/);
  const img = randomBytes(5000); s.putEmapImage('acme', 'm1', 'image/png', img); assert.deepEqual(s.getEmapImage('acme', 'm1'), { type: 'image/png', data: img }, 'binary data');
  const big = Date.now() + 9_000_000_000; s.putSession('h1', 'acme', 'boss', big); assert.strictEqual(s.getSession('h1')!.expires, big, 'a time in milliseconds is a number, not text, and is not cut short');
  s.setSetting('acme', 'odd', 'né \u{1F512} \'quoted\' "double" 100% _x\\y\nline2'); assert.equal(s.getSetting('acme', 'odd'), 'né \u{1F512} \'quoted\' "double" 100% _x\\y\nline2');
  assert.equal(s.getSetting('acme', 'missing'), undefined); assert.equal(s.addAlarm('acme', { deviceId: 'd', type: 'forced', at: 'x', status: 'new' }), 1); assert.equal(s.addAlarm('acme', { deviceId: 'd', type: 'held', at: 'x', status: 'new' }), 2);
  // a change that fails half-way leaves nothing behind
  assert.throws(() => s.tx(() => { s.setSetting('acme', 'half', 'done'); throw new Error('stop'); }), /stop/); assert.equal(s.getSetting('acme', 'half'), undefined);
  // the database server ends our connection (a restart, a failover): the next statement connects again by itself, in the right schema
  try { (s.pg as any).call({ kind: 'query', sql: 'select pg_terminate_backend(pg_backend_pid())', params: [] }); } catch { /* the statement that ends the connection cannot answer */ } const until = Date.now() + 3000; let v: string | undefined;
  for (;;) { try { v = s.getSetting('acme', 'odd'); break; } catch (e) { if (Date.now() > until) throw e; } }
  assert.match(v!, /^né /); s.pg!.close();
});

test('PostgreSQL: an SQLite database is moved across whole, and reads the same with the same key', { skip: !PG && 'set ACCESSCTL_TEST_PG to run' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'arpg-')), file = join(dir, 'a.db'), KEY = 'the-key-this-database-was-made-with', schema = 't_' + randomBytes(6).toString('hex');
  const a = new Store(file, KEY); a.savePerson({ id: 'p1', tenantId: 'acme', firstName: 'Ann', lastName: 'Able', kind: 'employee', status: 'active', accessGroupIds: [], idNumber: '8001015009087' } as any);
  a.saveCredential({ id: 'c1', tenantId: 'acme', personId: 'p1', type: 'card', value: '12345678' } as any); a.setSetting('acme', 'k', 'v'); a.putEmapImage('acme', 'm', 'image/png', Buffer.from([0, 1, 2, 255]));
  for (let i = 1; i <= 5; i++) a.saveEvent('acme', { deviceId: 'gate', deviceEventId: String(i), time: `2026-12-0${i}T08:00:00.000Z`, type: 'access_granted', userId: 'p1' } as any);
  a.audit('acme', 'boss', 'test.one', { n: 1 }); a.addAlarm('acme', { deviceId: 'gate', type: 'forced', at: 'x', status: 'new' }); const cursor = a.eventCursor('acme'); a.db.close();
  const out = execFileSync(process.execPath, ['--no-warnings', 'scripts/sqlite-to-postgres.ts', file, withSchema(schema)], { encoding: 'utf8', env: { ...process.env, ACCESSCTL_TEST_PG: '' } }); assert.match(out, /counts match/);
  const b = new Store(withSchema(schema), KEY);
  assert.equal(b.getPerson('acme', 'p1')!.idNumber, '8001015009087', 'an encrypted field opens with the same key'); assert.equal(b.credentialsOf('acme', 'p1')[0].value, '12345678'); assert.deepEqual([...b.getEmapImage('acme', 'm')!.data], [0, 1, 2, 255]);
  assert.equal(b.eventCursor('acme'), cursor, 'the event log keeps its numbering, so nothing is processed twice or skipped'); assert.equal(b.eventsAfter('acme', 'gate', cursor - 2).length, 2);
  b.saveEvent('acme', { deviceId: 'gate', deviceEventId: '6', time: '2026-12-06T08:00:00.000Z', type: 'access_granted', userId: 'p1' } as any); assert.equal(b.eventCursor('acme'), cursor + 1, 'and numbering carries on from there');
  assert.equal(b.addAlarm('acme', { deviceId: 'gate', type: 'held', at: 'y', status: 'new' }), 2); assert.equal((b.auditLog('acme', 10) as any[]).some(r => r.action === 'test.one'), true);
  assert.throws(() => execFileSync(process.execPath, ['--no-warnings', 'scripts/sqlite-to-postgres.ts', file, withSchema(schema)], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ACCESSCTL_TEST_PG: '' } }), /already holds TracRegisterOne data/);
  assert.throws(() => new Store(withSchema(schema), 'a-different-key-altogether'), /not the one this database was created with/); b.pg!.close();
});
