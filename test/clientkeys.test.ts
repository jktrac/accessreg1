import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { TenantBackups } from '../src/tenantbackup.ts';

const KEY = 'a-key-for-the-client-key-test';
const PG = process.env.ACCESSCTL_TEST_PG, pgUrl = () => `${PG}${PG!.includes('?') ? '&' : '?'}schema=${'ck_' + randomBytes(6).toString('hex')}`;
const person = (tenantId: string, id: string, idNumber: string) => ({ tenantId, id, employeeNo: id, name: 'Person ' + id, idNumber, groupIds: [], active: true }) as any;
const raw = (s: Store, sql: string, ...a: any[]) => s.db.prepare(sql).all(...a) as any[];

function fill(s: Store) {
  s.savePerson(person('acme', 'p1', '8001015009087')); s.savePerson(person('acme', 'p2', '9002026009088')); s.savePerson(person('beta', 'p1', '7003037009089'));
  s.setSecretSetting('acme', 'smtp.password', 'acme-mail-secret'); s.setSecretSetting('beta', 'smtp.password', 'beta-mail-secret'); s.setSetting('acme', 'site.name', 'Acme HQ');
  s.putEmapImage('acme', 'm1', 'image/png', randomBytes(3000));
  s.saveEvent('acme', { deviceId: 'd1', deviceEventId: 'e1', time: '2026-12-01T06:00:00.000Z', userId: 'p1', cardNumber: '0012345678', granted: true } as any);
  s.audit('acme', 'boss', 'person.saved', { id: 'p1' });
}

function keysAndBackups(s: Store, t: any) {
  fill(s);
  // every protected value carries its client's mark, and none is readable in the database
  const acme = raw(s, "select json from person where tenant='acme'").map(r => r.json).join(), beta = raw(s, "select json from person where tenant='beta'")[0].json;
  assert.ok(!acme.includes('8001015009087') && acme.includes('enc:t1:' + Buffer.from('acme').toString('base64url') + ':'), 'sealed with the client\'s own key');
  assert.ok(beta.includes('enc:t1:' + Buffer.from('beta').toString('base64url') + ':'));
  assert.deepEqual(Object.keys(s.tenantKeyInfo()).sort(), ['acme', 'beta']); assert.match(raw(s, "select wrapped from tenant_key where tenant='acme'")[0].wrapped, /^enc:v1:/, 'the client key is itself sealed with the installation\'s secret');
  assert.equal(s.getPerson('acme', 'p1')!.idNumber, '8001015009087'); assert.equal(s.getSecretSetting('beta', 'smtp.password'), 'beta-mail-secret');
  // one client's value moved into another client's row cannot be read there: it opens only with the key of the client it names
  const stolen = JSON.parse(raw(s, "select json from person where tenant='beta'")[0].json).idNumber as string;
  const forged = 'enc:t1:' + Buffer.from('acme').toString('base64url') + stolen.slice(stolen.indexOf(':', 7));
  const row = JSON.parse(raw(s, "select json from person where tenant='acme' and id='p2'")[0].json); row.idNumber = forged;
  s.db.prepare("update person set json=? where tenant='acme' and id='p2'").run(JSON.stringify(row)); (s as any).peopleCache.clear();
  assert.throws(() => s.getPerson('acme', 'p2'), /cannot be read with that client's key/);
  s.savePerson(person('acme', 'p2', '9002026009088'));

  const dir = mkdtempSync(join(tmpdir(), 'tr1b-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cb = new TenantBackups(s, dir, 2, '9.9.9'), first = cb.exportNow('acme', 'owner', new Date('2099-12-20T01:00:00Z'));
  assert.match(first.file, /^acme-20991220-010000\.tr1b$/); const text = first.data.toString('latin1');
  for (const secret of ['8001015009087', 'Person p1', 'acme-mail-secret', 'Acme HQ', '0012345678']) assert.ok(!text.includes(secret), 'nothing of the client is readable in the file: ' + secret);
  assert.equal(TenantBackups.header(first.data).header.tenant, 'acme'); assert.equal(TenantBackups.header(first.data).header.rows.person, 2);
  // a changed file, and a file made under another secret, are refused
  const bad = Buffer.from(first.data); bad[bad.length - 40] ^= 1; assert.throws(() => cb.open(bad), /damaged or has been changed/);
  const head = Buffer.from(first.data); head[20] ^= 1; assert.throws(() => cb.open(head), /damaged|changed|another secret|not know/);
  const other = new Store(':memory:', 'another-installation'); assert.throws(() => new TenantBackups(other, '', 2).open(first.data), /another secret key/);
  assert.throws(() => cb.restore('beta', first.data, 'owner'), /backup of "acme", not of "beta"/);

  // the client changes, and is put back; the other client is untouched, and the audit trail is not taken back
  s.savePerson(person('acme', 'p3', '6004046009080')); s.deletePerson?.('acme', 'p1'); s.setSetting('acme', 'site.name', 'Changed'); s.setSecretSetting('beta', 'smtp.password', 'beta-new'); s.savePerson(person('beta', 'p9', '5005056009081'));
  const auditBefore = raw(s, "select count(*) as c from audit where tenant='acme'")[0].c;
  const r = cb.restore('acme', cb.read('acme', first.file), 'owner'); assert.equal(r.rows.person, 2); assert.match(r.savedFirst!, /^acme-/);
  assert.deepEqual(s.listPeople('acme').map(p => p.id).sort(), ['p1', 'p2']); assert.equal(s.getPerson('acme', 'p1')!.idNumber, '8001015009087'); assert.equal(s.getSetting('acme', 'site.name'), 'Acme HQ');
  assert.equal(s.getSecretSetting('acme', 'smtp.password'), 'acme-mail-secret'); assert.equal(s.getEmapImage('acme', 'm1')!.data.length, 3000); assert.equal(s.findEvents('acme', {}).rows[0].cardNumber, '0012345678');
  assert.deepEqual(s.listPeople('beta').map(p => p.id).sort(), ['p1', 'p9']); assert.equal(s.getSecretSetting('beta', 'smtp.password'), 'beta-new');
  const actions = raw(s, "select action from audit where tenant='acme' order by id").map(x => x.action); assert.ok(Number(raw(s, "select count(*) as c from audit where tenant='acme'")[0].c) > Number(auditBefore)); assert.equal(actions.at(-1), 'backup.client_restored'); assert.ok(actions.includes('person.saved'));

  // a client that is gone altogether, key included, comes back from its file alone
  for (const tb of ['tenant_key', 'person', 'setting', 'event', 'emap_image', 'audit']) s.db.prepare(`delete from ${tb} where tenant='acme'`).run(); (s as any).tenantKeys.clear(); (s as any).peopleCache.clear();
  new TenantBackups(s, '', 2).restore('acme', first.data, 'owner'); assert.equal(s.getPerson('acme', 'p2')!.idNumber, '9002026009088'); assert.ok(raw(s, "select action from audit where tenant='acme'").some(x => x.action === 'person.saved'), 'with no trail left, the backup\'s is used');

  // only the newest are kept, one client's folder apart from the other's, and one run a day
  cb.exportNow('acme', 'system', new Date('2099-12-21T01:00:00Z')); cb.exportNow('acme', 'system', new Date('2099-12-22T01:00:00Z'));
  assert.equal(cb.list('acme').length, 2); assert.equal(cb.list('acme')[0].at, '2099-12-22T01:00:00.000Z'); assert.deepEqual(cb.list('beta'), []);
  assert.equal(cb.tick(['acme', 'beta', '../x'], new Date('2099-12-22T03:00:00Z')), 1, 'acme has today\'s, beta gets one, an unsafe name is passed over'); assert.equal(cb.tick(['acme', 'beta'], new Date('2099-12-22T09:00:00Z')), 0);
  assert.deepEqual(readdirSync(dir).sort(), ['acme', 'beta']); assert.throws(() => cb.read('acme', '../beta/x.tr1b'), /not found/); assert.throws(() => cb.read('beta', cb.list('acme')[0].file), /not found/);
}

test('each client has its own key, and its own encrypted backup that puts it back alone', t => keysAndBackups(new Store(':memory:', KEY), t));
test('PostgreSQL: each client has its own key and its own encrypted backup', { skip: !PG && 'set ACCESSCTL_TEST_PG to run' }, t => keysAndBackups(new Store(pgUrl(), KEY), t));

test('values sealed before clients had their own keys are moved to them, once', () => {
  const s = new Store(':memory:', KEY), old = (v: string) => (s as any).sealMaster(v);
  s.db.prepare('insert into person(tenant,id,json) values(?,?,?)').run('acme', 'p1', JSON.stringify({ ...person('acme', 'p1', ''), idNumber: old('8001015009087') }));
  s.setSetting('acme', 'smtp.password', old('mail-secret')); s.setSetting('', 'install.thing', old('stays'));
  assert.equal(s.getPerson('acme', 'p1')!.idNumber, '8001015009087', 'old values are still read');
  assert.equal(s.rekeyToClientKeys(), 2); assert.equal(s.rekeyToClientKeys(), 0);
  assert.match(JSON.parse((s.db.prepare("select json from person where tenant='acme'").get() as any).json).idNumber, /^enc:t1:/); assert.match(s.getSetting('acme', 'smtp.password')!, /^enc:t1:/); assert.match(s.getSetting('', 'install.thing')!, /^enc:v1:/);
  (s as any).peopleCache.clear(); assert.equal(s.getPerson('acme', 'p1')!.idNumber, '8001015009087'); assert.equal(s.getSecretSetting('acme', 'smtp.password'), 'mail-secret');
});

test('without a secret key nothing is sealed and a client backup is refused', () => {
  const s = new Store(); s.savePerson(person('acme', 'p1', '8001015009087')); assert.deepEqual(s.tenantKeyInfo(), {});
  assert.throws(() => new TenantBackups(s, '', 2).exportNow('acme', 'x'), /needs its secret key/);
});

test('an event keeps both the time the terminal recorded and the time the server received it', () => {
  const s = new Store(), ev = (id: string, time: string) => ({ deviceId: 'd1', deviceEventId: id, time, type: 'access_granted', userId: 'p1' }) as any;
  // a batch from an offline site arrives a day later and out of order, then is sent again
  assert.equal(s.saveEvent('acme', ev('3', '2026-12-01T08:00:00.000Z'), new Date('2026-12-02T09:00:00Z')), true);
  assert.equal(s.saveEvent('acme', ev('1', '2026-12-01T06:00:00.000Z'), new Date('2026-12-02T09:00:01Z')), true);
  assert.equal(s.saveEvent('acme', ev('2', '2026-12-03T07:00:00.000Z'), new Date('2026-12-03T07:00:02Z')), true);
  assert.equal(s.saveEvent('acme', ev('1', '2026-12-01T06:00:00.000Z'), new Date('2026-12-05T00:00:00Z')), false, 'a repeat is ignored and keeps its first arrival time');
  const all = s.findEvents('acme', {}).rows; assert.deepEqual(all.map(e => e.deviceEventId), ['2', '3', '1'], 'listed by the time recorded');
  assert.equal(all[2].receivedAt, '2026-12-02T09:00:01.000Z'); assert.equal(all[2].time, '2026-12-01T06:00:00.000Z');
  assert.deepEqual(s.findEvents('acme', { receivedFrom: '2026-12-02T00:00:00.000Z', receivedTo: '2026-12-02T23:59:59.000Z' }).rows.map(e => e.deviceEventId), ['3', '1'], 'what arrived on a day');
  // a sender cannot set the arrival time
  s.saveEvent('acme', { ...ev('9', '2026-12-01T06:00:00.000Z'), receivedAt: '2020-01-01T00:00:00.000Z' }, new Date('2026-12-06T00:00:00Z')); assert.equal(s.findEvents('acme', { deviceId: 'd1' }).rows.find(e => e.deviceEventId === '9')!.receivedAt, '2026-12-06T00:00:00.000Z');
});
