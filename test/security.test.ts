import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { UfaceDriver, toDeviceId } from '../src/drivers/uface.ts';
import { FakeUface } from './fake-uface.ts';

const KEY = 'a-long-secret-key-for-tests', CARD = '3207779226', PHOTO = Buffer.from('this is a face photo').toString('base64');
const registry = () => { const r = new DriverRegistry(); r.register('simulator', () => new SimulatorDriver()); r.register('uface', () => new UfaceDriver()); return r; };
const tmp = () => join(mkdtempSync(join(tmpdir(), 'accessctl-')), 'a.db');
const raw = (file: string) => { let s = ''; for (const f of [file, file + '-wal']) try { s += readFileSync(f).toString('latin1'); } catch { /* no wal */ } return s; };

test('with a secret, cards, photos, terminal passwords, 2FA secrets and unknown card numbers are unreadable on disk', async () => {
  const file = tmp(), store = new Store(file, KEY), svc = new AccessService(store, new LocalDriverHost(registry()), [1]);
  svc.addDevice('t', { id: 'd', name: 'D', vendor: 'simulator', host: 'h', options: { password: 'terminal-pw-9990' } });
  const p = svc.savePerson('t', { firstName: 'Ann', lastName: 'A' });
  svc.addCredential('t', p.id, { type: 'card', value: CARD }); svc.addCredential('t', p.id, { type: 'face', value: PHOTO });
  svc.ingestEvent('t', { deviceId: 'd', deviceEventId: '1', time: new Date().toISOString(), type: 'access_denied', credentialType: 'card', cardNumber: '5550001234' });
  const auth = new AuthService(store); await auth.createAdmin('t', 'admin', 'Correct-Horse-9x', 'admin');
  const { secret } = auth.beginTotp({ tenant: 't', username: 'admin', role: 'admin' });
  // everything still works through the store
  assert.equal(store.credentialsOf('t', p.id).find(c => c.type === 'card')!.value, CARD);
  assert.deepEqual(store.listDevices('t')[0].options, { password: 'terminal-pw-9990' });
  assert.equal(store.getAdmin('t', 'admin').totpSecret, secret);
  assert.equal(store.getEvent('t', 'd', '1')!.cardNumber, '5550001234');
  assert.equal(svc.cardHolder('t', CARD)!.id, p.id);
  assert.equal(store.scrubCardNumbers('t', { card: '5550001234' }), 1);
  store.db.close();
  const disk = raw(file);
  for (const secretValue of [CARD, PHOTO, 'terminal-pw-9990', secret, '5550001234']) assert.equal(disk.includes(secretValue), false, `${secretValue.slice(0, 6)}… must not be on disk`);
  assert.ok(disk.includes('Ann'), 'names are not encrypted');
  // the same key reads it back; another key, or none, is refused at start-up with a clear message
  assert.equal(new Store(file, KEY).credentialsOf('t', p.id).length, 2);
  assert.throws(() => new Store(file, 'some-other-key-entirely'), /not the one this database was created with/);
  assert.throws(() => new Store(file), /Start the app with the ACCESSCTL_SECRET_KEY/);
  rmSync(file);
});

test('a database written before encryption was on is encrypted in place at the next start', () => {
  const file = tmp(), plain = new Store(file), svc = new AccessService(plain, new LocalDriverHost(registry()), [1]);
  svc.addDevice('t', { id: 'd', name: 'D', vendor: 'simulator', host: 'h', options: { password: 'terminal-pw-9990' } });
  const p = svc.savePerson('t', { firstName: 'Ann', lastName: 'A' }); svc.addCredential('t', p.id, { type: 'card', value: CARD });
  plain.db.close(); assert.ok(raw(file).includes(CARD));
  const store = new Store(file, KEY);
  assert.equal(store.encryptExisting(), 2); assert.equal(store.encryptExisting(), 0);
  assert.equal(store.credentialsOf('t', p.id)[0].value, CARD); assert.deepEqual(store.listDevices('t')[0].options, { password: 'terminal-pw-9990' });
  store.db.exec('vacuum'); store.db.close();
  assert.equal(raw(file).includes(CARD), false); assert.equal(raw(file).includes('terminal-pw-9990'), false);
  rmSync(file);
});

test('two tenants using the same device id never share a connection', async () => {
  const host = new LocalDriverHost(registry()), store = new Store(), svc = new AccessService(store, host, [1]);
  svc.addDevice('a', { id: 'front', name: 'A front', vendor: 'simulator', host: 'h' });
  svc.addDevice('b', { id: 'front', name: 'B front', vendor: 'simulator', host: 'h' });
  const pa = svc.savePerson('a', { firstName: 'Only', lastName: 'A' });
  await svc.engine.runOnce();
  const da = await host.driverFor(store.listDevices('a')[0]), db = await host.driverFor(store.listDevices('b')[0]);
  assert.notEqual(da, db);
  assert.deepEqual(await da.listUserIds(), [pa.id]); assert.deepEqual(await db.listUserIds(), []);
});

test('a terminal can be re-addressed, given a new password, and deleted', async t => {
  const fake = new FakeUface('old-password-1'), port = await fake.start();
  const store = new Store(), svc = new AccessService(store, new LocalDriverHost(registry()), [1]);
  const server = createApi(svc, { tokens: { tok: 't' } }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); fake.stop(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (m: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method: m, headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() as any }; };
  await call('POST', '/api/devices', { id: 'gate', name: 'Gate', vendor: 'uface', host: '127.0.0.1', port: port + 1 > 65535 ? 1 : 9, options: { password: 'old-password-1', timeoutMs: 1500 } }); // wrong port
  const ann = svc.savePerson('t', { firstName: 'Ann', lastName: 'A' });
  fake.people.set('stranger1', { id: 'stranger1', name: 'Not Ours', idcardNum: '' });
  assert.equal((await call('GET', '/api/devices')).body[0].online, false);
  let r = await call('PATCH', '/api/devices/gate', { port });
  assert.equal(r.status, 200); assert.equal(r.body.options, undefined, 'the password is never sent back');
  const st = (await call('GET', '/api/devices')).body[0];
  assert.deepEqual([st.online, st.host, st.port], [true, '127.0.0.1', port]);
  fake.password = 'new-password-2';                                           // someone changed it at the terminal
  assert.equal((await call('GET', '/api/devices')).body[0].online, false, 'the old password no longer works');
  r = await call('PATCH', '/api/devices/gate', { password: 'new-password-2', name: 'Main gate' });
  assert.equal(r.body.name, 'Main gate');
  await svc.engine.runOnce(); assert.equal(store.failing('t').length, 0); assert.ok(fake.people.has(toDeviceId(ann.id)));
  assert.equal(JSON.stringify(store.auditLog('t')).includes('new-password-2'), false);
  for (const bad of [{ host: 'http://1.2.3.4' }, { port: 70000 }, { direction: 'sideways' }]) assert.equal((await call('PATCH', '/api/devices/gate', bad)).status, 400, JSON.stringify(bad));
  // delete, removing our people from the terminal first
  fake.password = 'changed-again';
  r = await call('DELETE', '/api/devices/gate?removePeople=1');
  assert.equal(r.status, 502); assert.match(r.body.error, /Nothing was deleted/); assert.equal(store.listDevices('t').length, 1);
  fake.password = 'new-password-2';
  svc.host.forget!(store.listDevices('t')[0]);
  r = await call('DELETE', '/api/devices/gate?removePeople=1');
  assert.deepEqual(r.body, { deleted: true, peopleRemovedFromTerminal: 1 });
  assert.deepEqual([...fake.people.keys()], ['stranger1'], 'people this system does not know are left alone');
  assert.equal(store.listDevices('t').length, 0); assert.equal(store.pending('t'), 0);
  assert.equal((await call('DELETE', '/api/devices/gate')).status, 404);
  svc.savePerson('t', { ...ann, firstName: 'Anne' }); assert.equal(store.pending('t'), 0, 'nothing is queued for a deleted device');
});

test('a two-factor code works once: the same code, or an older one, is refused afterwards', async () => {
  const { totp } = await import('../src/auth.ts');
  const store = new Store(), auth = new AuthService(store);
  await auth.createAdmin('t', 'admin', 'Correct-Horse-9x', 'admin');
  const me = { tenant: 't', username: 'admin', role: 'admin' as const };
  const { secret } = auth.beginTotp(me); auth.confirmTotp(me, totp(secret)[1]);
  const t0 = Date.parse('2026-12-11T10:00:10Z'), code = totp(secret, t0)[1];
  await auth.login('t', 'admin', 'Correct-Horse-9x', code, t0);
  await assert.rejects(auth.login('t', 'admin', 'Correct-Horse-9x', code, t0 + 5000), /invalid credentials/, 'replayed within its window');
  await assert.rejects(auth.login('t', 'admin', 'Correct-Horse-9x', totp(secret, t0)[0], t0 + 6000), /invalid credentials/, 'the previous code');
  await auth.login('t', 'admin', 'Correct-Horse-9x', totp(secret, t0 + 30_000)[1], t0 + 30_000);
  assert.ok(JSON.stringify(store.auditLog('t')).includes('bad code'));
});

test('expired sessions are removed; the page and the API send strict security headers', async t => {
  const store = new Store(), svc = new AccessService(store, new LocalDriverHost(registry()), [1]), auth = new AuthService(store);
  await auth.createAdmin('t', 'admin', 'Correct-Horse-9x', 'admin');
  const old = await auth.login('t', 'admin', 'Correct-Horse-9x', undefined, Date.now() - 9 * 3600_000), live = await auth.login('t', 'admin', 'Correct-Horse-9x');
  assert.equal(store.purgeSessions(), 1);
  assert.equal(auth.authenticate(old.token), undefined); assert.ok(auth.authenticate(live.token));
  const server = createApi(svc, { auth }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const page = await fetch(base + '/'), html = await page.text(), csp = page.headers.get('content-security-policy')!;
  const nonce = csp.match(/script-src 'nonce-([^']+)'/)![1];
  assert.ok(html.includes(`<script nonce="${nonce}">`)); assert.equal(/<script>/.test(html), false, 'no script without the nonce');
  assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false);
  for (const need of ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"]) assert.ok(csp.includes(need), need);
  assert.notEqual((await fetch(base + '/')).headers.get('content-security-policy'), csp, 'a fresh nonce each time');
  const api = await fetch(base + '/api/people', { headers: { authorization: 'Bearer ' + live.token } });
  assert.deepEqual([api.headers.get('x-frame-options'), api.headers.get('x-content-type-options'), api.headers.get('referrer-policy'), api.headers.get('content-security-policy')],
    ['DENY', 'nosniff', 'no-referrer', "default-src 'none'; frame-ancestors 'none'"]);
});
