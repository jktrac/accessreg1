import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, copyFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { takeBackup, listBackups, checkBackup, BackupJob } from '../src/backup.ts';

const KEY = 'a-test-secret-key-0123456789', T = 't';
function live() {
  const dir = mkdtempSync(join(tmpdir(), 'accessctl-bk-')), db = join(dir, 'accessctl.db');
  const store = new Store(db, KEY), svc = new AccessService(store, { async driverFor() { throw new Error('no terminals here'); } } as any, [1]);
  return { dir, db, store, svc, backups: join(dir, 'backups') };
}

test('backup: a complete copy is taken while the app is running, checked, and restores with the same key', t => {
  const { dir, db, store, svc, backups } = live(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Test', idNumber: '8001015009087' });
  const b = takeBackup(db, backups, 14, new Date('2026-12-12T06:00:00Z'));
  assert.equal(b.file, 'accessctl-20261212-060000.db'); assert.ok(b.bytes > 10_000);
  assert.deepEqual(checkBackup(join(backups, b.file)), { ok: true, people: 1 });
  assert.ok(!readFileSync(join(backups, b.file)).includes('8001015009087'), 'the ID number is encrypted in the backup as it is in the database');
  // changes after the backup are not in it
  svc.savePerson(T, { firstName: 'Ben', lastName: 'Later' }); svc.savePerson(T, { ...store.getPerson(T, ann.id)!, lastName: 'Changed' });
  // restore: the backup file opened as the database, with the same key
  const restored = join(dir, 'restored.db'); copyFileSync(join(backups, b.file), restored);
  const back = new Store(restored, KEY), people = back.listPeople(T);
  assert.deepEqual(people.map(p => [p.firstName, p.lastName, p.idNumber]), [['Ann', 'Test', '8001015009087']]);
  assert.throws(() => new Store(restored, 'another-secret-key-000000000'), 'the wrong key is refused');
  assert.equal(store.listPeople(T).length, 2, 'the live database carried on untouched');
});

test('backup: old copies are pruned, a damaged file is reported, and the daily job runs once a day', t => {
  const { dir, db, svc, backups } = live(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  svc.savePerson(T, { firstName: 'Ann', lastName: 'Test' });
  for (let d = 1; d <= 5; d++) takeBackup(db, backups, 3, new Date(`2026-12-0${d}T06:00:00Z`));
  assert.deepEqual(listBackups(backups).map(x => x.file), ['accessctl-20261205-060000.db', 'accessctl-20261204-060000.db', 'accessctl-20261203-060000.db'], 'the newest three are kept');
  writeFileSync(join(backups, 'notes.txt'), 'keep me'); takeBackup(db, backups, 1, new Date('2026-12-06T06:00:00Z'));
  assert.ok(existsSync(join(backups, 'notes.txt')), 'only its own files are ever deleted'); assert.equal(listBackups(backups).length, 1);
  const junk = join(dir, 'junk.db'); writeFileSync(junk, 'this is not a database, it only has the name of one. '.repeat(50));
  const bad = checkBackup(junk); assert.equal(bad.ok, false); assert.ok(bad.problem);
  assert.equal(checkBackup(join(dir, 'missing.db')).ok, false);
  assert.throws(() => takeBackup(':memory:', backups), /no database file/); assert.throws(() => takeBackup(join(dir, 'nope.db'), backups), /no database file/);

  const fresh = join(dir, 'daily'), job = new BackupJob(db, fresh, 14);
  assert.deepEqual(job.status(), { enabled: true, lastAt: undefined, lastBytes: undefined, kept: 0, error: undefined });
  const first = job.tick(new Date()); assert.ok(first); assert.equal(job.tick(new Date()), undefined, 'not again the same day');
  assert.ok(job.tick(new Date(Date.now() + 25 * 3_600_000)), 'a day later, again');
  const st = job.status(); assert.deepEqual([st.enabled, st.kept, typeof st.lastAt, st.error], [true, 2, 'string', undefined]);
  assert.deepEqual(new BackupJob(':memory:', '', 14).status(), { enabled: false }); assert.deepEqual(new BackupJob(db, fresh, 14, false).tick(), undefined);
  const broken = new BackupJob(join(dir, 'gone.db'), fresh, 14); (broken as any).enabled = true; broken.tick(new Date(Date.now() + 99 * 3_600_000));
  assert.match(broken.status().error!, /no database file/, 'a failure is kept for the status line');
});

test('backup: the command a person runs by hand', t => {
  const { dir, db, svc } = live(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  svc.savePerson(T, { firstName: 'Ann', lastName: 'Test' });
  const run = (...a: string[]) => execFileSync(process.execPath, ['--no-warnings', 'src/backup.ts', ...a], { encoding: 'utf8' });
  const out = run(db); assert.match(out, /Backup written and checked: .*backups[\/\\]accessctl-\d{8}-\d{6}\.db \(\d+ KB\)/);
  const file = out.match(/checked: (.*\.db)/)![1];
  assert.match(run('--check', file), /complete and readable \(1 people in it\)/);
  assert.throws(() => run('--check', join(dir, 'missing.db')), (e: any) => e.status === 1 && /NOT usable/.test(e.stdout));
  assert.throws(() => run(), (e: any) => e.status === 2 && /Usage/.test(e.stdout));
});
