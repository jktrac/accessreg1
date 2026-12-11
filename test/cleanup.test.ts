import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { createApi } from '../src/api/server.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { UfaceDriver, toDeviceId } from '../src/drivers/uface.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { FakeUface } from './fake-uface.ts';

const T = 't';
async function setup() {
  const fake = new FakeUface(), port = await fake.start();
  const registry = new DriverRegistry(); registry.register('uface', () => new UfaceDriver()); registry.register('simulator', () => new SimulatorDriver());
  const store = new Store(), svc = new AccessService(store, new LocalDriverHost(registry), [1]);
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'uface', host: '127.0.0.1', port, options: { password: 'pw12345678', timeoutMs: 2000 } });
  // left over on the terminal from an earlier install: one with a card and a photo, one plain
  fake.people.set('old001', { id: 'old001', name: 'Jonathan Kahn', idcardNum: '3207779226' });
  fake.faces.set('f-old', { faceId: 'f-old', personId: 'old001', imgBase64: 'enrolled-at-the-terminal' });
  fake.people.set('test001', { id: 'test001', name: 'Test One', idcardNum: '' });
  return { fake, store, svc };
}

test('a card already held by a stranger on the terminal gives an error an operator can act on', async () => {
  const { fake, store, svc } = await setup();
  const p = svc.savePerson(T, { firstName: 'Jonathan', lastName: 'Kahn' });
  svc.addCredential(T, p.id, { type: 'card', value: '3207779226' });
  await svc.engine.runOnce();
  const [f] = store.failing(T);
  assert.match(f.lastError, /Card ending 9226 is already registered on this terminal to "Jonathan Kahn"/);
  assert.match(f.lastError, /Check users/); assert.match(f.lastError, /Database is abnormal/);
  assert.equal(f.lastError.includes('3207779226'), false, 'the full card number is not repeated in the message');
  fake.stop();
});

test('the check lists unknown and missing users and changes nothing', async () => {
  const { fake, svc } = await setup();
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'A' }), sus = svc.savePerson(T, { firstName: 'Sue', lastName: 'S', status: 'suspended' });
  await svc.engine.runOnce(); fake.people.delete(toDeviceId(ann.id));   // as after a factory reset of that record
  const before = JSON.stringify([...fake.people]);
  const r = await svc.checkDevice(T, 'gate');
  assert.deepEqual(r.unknown, [
    { userId: 'old001', name: 'Jonathan Kahn', cardEnding: '9226', cardHolder: '', ignored: false },
    { userId: 'test001', name: 'Test One', cardEnding: '', cardHolder: '', ignored: false }]);
  assert.deepEqual(r.missing, [{ personId: ann.id, name: 'Ann A' }], 'the suspended person is rightly absent, so not "missing"');
  assert.ok(sus.id); assert.equal(JSON.stringify([...fake.people]), before);
  assert.deepEqual(await svc.resendMissing(T, 'gate'), { queued: 1 });
  await svc.engine.runOnce(); assert.ok(fake.people.has(toDeviceId(ann.id)));
  fake.stop();
});

test('the operator decides: remove, leave alone, or import (keeping photos enrolled at the terminal)', async () => {
  const { fake, store, svc } = await setup();
  // leave alone
  await svc.resolveUnknown(T, 'gate', 'ignore', ['test001'], 'adm');
  assert.equal((await svc.checkDevice(T, 'gate')).unknown.find(u => u.userId === 'test001')!.ignored, true);
  assert.ok(fake.people.has('test001'));
  await svc.resolveUnknown(T, 'gate', 'unignore', ['test001'], 'adm');
  // import
  let r = await svc.resolveUnknown(T, 'gate', 'import', ['old001'], 'adm');
  assert.deepEqual(r.results, [{ userId: 'old001', ok: true }]);
  const imported = store.getPerson(T, 'old001')!;
  assert.deepEqual([imported.firstName, imported.lastName, imported.keepTerminalPhotos], ['Jonathan', 'Kahn', true]);
  assert.equal(svc.cardHolder(T, '3207779226')!.id, 'old001');
  assert.deepEqual(await svc.engine.runOnce(), { ok: 2, failed: 0 });
  assert.equal(fake.faces.has('f-old'), true, 'the photo enrolled at the terminal survives the sync');
  assert.equal((await svc.checkDevice(T, 'gate')).unknown.some(u => u.userId === 'old001'), false);
  // once the app has its own photo, that one takes over
  svc.addCredential(T, 'old001', { type: 'face', value: Buffer.from('new photo').toString('base64') });
  await svc.engine.runOnce();
  assert.equal(fake.faces.has('f-old'), false); assert.equal(fake.faces.size, 1);
  // remove
  r = await svc.resolveUnknown(T, 'gate', 'remove', ['test001', 'old001', 'ghost'], 'adm');
  assert.deepEqual(r.results.map(x => [x.userId, x.ok]), [['test001', true], ['old001', false], ['ghost', false]]);
  assert.match(r.results[1].message!, /known to the system/); assert.match(r.results[2].message!, /no longer on the terminal/);
  assert.equal(fake.people.has('test001'), false); assert.equal(fake.people.has('old001'), true, 'a known person is never removed by the clean-up');
  assert.ok(JSON.stringify(store.auditLog(T)).includes('device.users.remove'));
  await assert.rejects(svc.resolveUnknown(T, 'gate', 'wipe', ['x']), /action must be/);
  fake.stop();
});

test('import refuses when the card already belongs to someone here', async () => {
  const { fake, svc } = await setup();
  const p = svc.savePerson(T, { firstName: 'Jon', lastName: 'K' }); svc.addCredential(T, p.id, { type: 'card', value: '3207779226' });
  const r = await svc.resolveUnknown(T, 'gate', 'import', ['old001']);
  assert.equal(r.results[0].ok, false); assert.match(r.results[0].message!, /already assigned to Jon K/);
  assert.equal((await svc.checkDevice(T, 'gate')).unknown[0].cardHolder, 'Jon K');
  fake.stop();
});

test('a terminal type that only lists ids still gets a check', async () => {
  const { fake, svc } = await setup(); fake.stop();
  svc.addDevice(T, { id: 'sim', name: 'Sim', vendor: 'simulator', host: 'h' });
  const drv = await svc.host.driverFor(svc.store.listDevices(T).find(d => d.id === 'sim')!) as any;
  await drv.upsertUser({ userId: 'stray', name: 'Stray', cards: [], templates: [], accessGroupIds: [], blocked: false });
  drv.listUsers = undefined;
  assert.deepEqual((await svc.checkDevice(T, 'sim')).unknown, [{ userId: 'stray', name: '', cardEnding: '', cardHolder: '', ignored: false }]);
  await assert.rejects(svc.checkDevice(T, 'gate'), /could not reach Gate|could not read the user list of Gate/);
});

test('API: one card per person, checked edits, and internal fields cannot be set from outside', async t => {
  const svc = new AccessService(new Store(), { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } } as any, [1]);
  const server = createApi(svc, { tokens: { tok: T } }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (m: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method: m, headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() as any }; };
  const a = (await call('POST', '/api/people', { firstName: 'Ann', lastName: 'A', tenantId: 'other', keepTerminalPhotos: true, expiryHandled: true })).body;
  const b = (await call('POST', '/api/people', { firstName: 'Bob', lastName: 'B' })).body;
  assert.deepEqual([a.tenantId, a.keepTerminalPhotos, a.expiryHandled], [T, undefined, undefined]);
  assert.equal((await call('POST', `/api/people/${a.id}/credentials`, { type: 'card', value: '1001' })).status, 201);
  const dup = await call('POST', `/api/people/${b.id}/credentials`, { type: 'card', value: ' 1001 ' });
  assert.equal(dup.status, 409); assert.match(dup.body.error, /card ending 1001 is already assigned to Ann A/);
  assert.equal((await call('POST', `/api/people/${a.id}/credentials`, { type: 'card', value: '1001' })).status, 409);
  const ok = await call('PATCH', `/api/people/${a.id}`, { firstName: ' Anne ', lastName: 'Adams', employeeNo: 'E7', email: 'anne@example.co.za', phone: '', expiresAt: '2027-06-30', id: 'hijack' });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.id, ok.body.firstName, ok.body.lastName, ok.body.employeeNo, ok.body.email, ok.body.expiresAt], [a.id, 'Anne', 'Adams', 'E7', 'anne@example.co.za', '2027-06-30T00:00:00.000Z']);
  assert.equal((await call('PATCH', `/api/people/${a.id}`, { expiresAt: '' })).body.expiresAt, undefined, 'an empty value clears an optional field');
  for (const bad of [{ firstName: '' }, { status: 'superuser' }, { email: 'not-an-email' }, { expiresAt: 'someday' }, { kind: 'robot' }, { firstName: 'x'.repeat(200) }])
    assert.equal((await call('PATCH', `/api/people/${a.id}`, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await call('GET', '/api/devices/nope/users')).status, 404);
});
