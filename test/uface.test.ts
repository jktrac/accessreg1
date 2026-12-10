import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { UfaceDriver, toDeviceId, fromDeviceId } from '../src/drivers/uface.ts';
import { FakeUface } from './fake-uface.ts';

const T = 't', PHOTO = Buffer.from('pretend this is a jpeg').toString('base64'), PHOTO2 = Buffer.from('a newer jpeg').toString('base64');

async function setup(password = 'pw12345678') {
  const fake = new FakeUface(), port = await fake.start();
  const registry = new DriverRegistry(); registry.register('uface', () => new UfaceDriver());
  const store = new Store(), svc = new AccessService(store, new LocalDriverHost(registry), [1]);
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'uface', host: '127.0.0.1', port, direction: 'in', options: { password, timeoutMs: 2000 } });
  return { fake, store, svc };
}

test('ids survive the round trip to the terminal (which only accepts letters and digits)', () => {
  const id = '3f2b8c1e-9a4d-4e7b-8f10-2c5d6e7f8a9b';
  assert.match(toDeviceId(id), /^[0-9a-f]{32}$/);
  assert.equal(fromDeviceId(toDeviceId(id)), id);
  assert.equal(fromDeviceId('E1001'), 'E1001');
});

test('a person with a card and a photo is put on the terminal; an unchanged photo is not re-sent', async () => {
  const { fake, store, svc } = await setup();
  const p = svc.savePerson(T, { firstName: 'Thandi', lastName: 'Nkosi' });
  svc.addCredential(T, p.id, { type: 'card', value: '0004521' });
  svc.addCredential(T, p.id, { type: 'face', value: PHOTO });
  assert.deepEqual(await svc.engine.runOnce(), { ok: 2, failed: 0 });
  const onDevice = fake.people.get(toDeviceId(p.id));
  assert.deepEqual([onDevice.name, onDevice.idcardNum], ['Thandi Nkosi', '0004521']);
  assert.equal(fake.faces.size, 1);
  svc.savePerson(T, { ...p, firstName: 'Thandiwe' });           // rename only
  await svc.engine.runOnce();
  assert.equal(fake.people.get(toDeviceId(p.id)).name, 'Thandiwe Nkosi');
  assert.equal(fake.calls.filter(c => c === 'face/create').length, 1, 'photo sent once');
  const old = store.credentialsOf(T, p.id).find(c => c.type === 'face')!;
  svc.revokeCredential(T, p.id, old.id); svc.addCredential(T, p.id, { type: 'face', value: PHOTO2 });
  await svc.engine.runOnce();
  assert.deepEqual([...fake.faces.values()].map(f => f.imgBase64), [PHOTO2], 'old photo replaced');
  assert.deepEqual((await svc.deviceStatuses(T)).map(d => [d.online, d.error]), [[true, undefined]]);
  fake.stop();
});

test('a suspended or deleted person is removed from the terminal', async () => {
  const { fake, svc } = await setup();
  const a = svc.savePerson(T, { firstName: 'A', lastName: 'A' }), b = svc.savePerson(T, { firstName: 'B', lastName: 'B' });
  await svc.engine.runOnce(); assert.equal(fake.people.size, 2);
  svc.savePerson(T, { ...a, status: 'suspended' }); svc.deletePerson(T, b.id);
  assert.equal((await svc.engine.runOnce()).failed, 0);
  assert.equal(fake.people.size, 0);
  fake.stop();
});

test('a wrong terminal password fails clearly, keeps the change queued, and never leaks the password', async () => {
  const { fake, store, svc } = await setup('wrong-secret-pw');
  svc.savePerson(T, { firstName: 'A', lastName: 'A' });
  const r = await svc.engine.runOnce(); assert.equal(r.ok, 0); assert.ok(r.failed > 0);
  assert.ok(store.pending(T) > 0);
  const st = (await svc.deviceStatuses(T))[0];
  assert.equal(st.online, false); assert.match(st.error!, /password error/);
  assert.equal(JSON.stringify([st, store.auditLog(T), store.db.prepare('select last_error from outbox').all()]).includes('wrong-secret-pw'), false);
  fake.stop();
});

test('an unreachable terminal reports offline instead of hanging', async () => {
  const { fake, svc } = await setup(); fake.stop();
  const st = (await svc.deviceStatuses(T))[0];
  assert.equal(st.online, false); assert.match(st.error!, /unreachable/);
});

test('records are pulled from the terminal, mapped to our people, de-duplicated, and feed on-site direction', async () => {
  const { fake, store, svc } = await setup();
  const p = svc.savePerson(T, { firstName: 'Thandi', lastName: 'Nkosi' });
  const now = Date.now();
  fake.records.push(
    { id: 101, personId: toDeviceId(p.id), time: now - 3 * 3600_000, type: 'face_0' },
    { id: 102, personId: 'STRANGERBABY', time: now - 2 * 3600_000, type: 'face_2' },
    { id: 103, personId: toDeviceId(p.id), time: now - 3600_000, type: 'card_1' },
    { id: 104, personId: toDeviceId(p.id), time: now + 30 * 86_400_000, type: 'face_0' },   // terminal clock set a month ahead
    { id: 105, personId: toDeviceId(p.id), time: now - 30 * 86_400_000, type: 'face_0' },   // older than the first look-back
  );
  assert.equal(await svc.pollLogs(T, now), 3);
  const evs = store.events(T).reverse();
  assert.deepEqual(evs.map(e => [e.deviceEventId, e.type, e.userId ?? null, e.credentialType, e.direction]), [
    ['101', 'access_granted', p.id, 'face', 'in'], ['102', 'access_denied', null, 'face', 'in'], ['103', 'access_denied', p.id, 'card', 'in']]);
  assert.equal(evs[1].reason, 'not recognised');
  assert.equal(await svc.pollLogs(T, now), 0, 'second poll adds nothing');
  fake.records.push({ id: 106, personId: toDeviceId(p.id), time: now - 60_000, type: 'face_0' });
  assert.equal(await svc.pollLogs(T, now), 1, 'only the new record');
  fake.stop();
});

test('more records than one page are all fetched', async () => {
  const { fake, svc } = await setup();
  const now = Date.now();
  for (let i = 0; i < 450; i++) fake.records.push({ id: i + 1, personId: 'STRANGERBABY', time: now - (500 - i) * 1000, type: 'face_2' });
  assert.equal(await svc.pollLogs(T, now), 450);
  fake.stop();
});

test('the door can be opened remotely', async () => {
  const { fake, svc } = await setup();
  await svc.openDoor(T, 'gate', 'admin'); assert.equal(fake.doorOpened, 1);
  fake.stop();
});

test('the sync status says why a terminal refused a change', async () => {
  const { fake, store, svc } = await setup('wrong-secret-pw');
  svc.savePerson(T, { firstName: 'A', lastName: 'A' });
  await svc.engine.runOnce();
  const f = store.failing(T);
  assert.ok(f.length > 0); assert.match(f[0].lastError, /password error/);
  fake.stop();
});
