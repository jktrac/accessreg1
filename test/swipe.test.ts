import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { createApi } from '../src/api/server.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { UfaceDriver, toDeviceId } from '../src/drivers/uface.ts';
import { FakeUface } from './fake-uface.ts';

const T = 't', CARD = '3207779226';

async function setup(t: any) {
  const fake = new FakeUface(), port = await fake.start();
  const registry = new DriverRegistry(); registry.register('uface', () => new UfaceDriver());
  const store = new Store(), svc = new AccessService(store, new LocalDriverHost(registry), [1]);
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'uface', host: '127.0.0.1', port, options: { password: 'pw12345678', timeoutMs: 2000 } });
  const server = createApi(svc, { tokens: { tok: T } }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); fake.stop(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (m: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method: m, headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() as any }; };
  let id = 100;
  const swipe = (card: string, o: { personId?: string; pass?: boolean; ago?: number } = {}) => { fake.record(++id, { card, personId: o.personId, pass: o.pass, time: Date.now() - (o.ago ?? 0) }); return String(id); };
  return { fake, store, svc, call, swipe };
}

test('listen at a terminal: the next unknown card can be given to a person, and reaches the terminal', async t => {
  const { fake, store, svc, call, swipe } = await setup(t);
  const ann = (await call('POST', '/api/people', { firstName: 'Ann', lastName: 'A' })).body;
  await call('POST', `/api/people/${ann.id}/credentials`, { type: 'card', value: '1111' });
  swipe('9999', { ago: 60_000 });                                         // an older stray swipe, before we start listening
  const start = await call('GET', '/api/devices/gate/scans');
  assert.equal(start.status, 200); assert.deepEqual(start.body.scans, []);
  assert.deepEqual((await call('GET', `/api/devices/gate/scans?after=${start.body.cursor}`)).body.scans, [], 'nothing yet, and the old swipe is not offered');
  const ev = swipe(CARD);
  const got = await call('GET', `/api/devices/gate/scans?after=${start.body.cursor}`);
  assert.deepEqual(got.body.scans.map((s: any) => [s.deviceEventId, s.cardEnding, s.assignable, s.holder]), [[ev, '9226', true, '']]);
  assert.equal(JSON.stringify(got.body).includes(CARD), false, 'the full number never reaches the screen');
  const done = await call('POST', `/api/people/${ann.id}/credentials`, { type: 'card', fromSwipe: { deviceId: 'gate', deviceEventId: ev } });
  assert.equal(done.status, 201); assert.deepEqual(done.body, { cardEnding: '9226', replaced: 1 });
  assert.equal(svc.cardHolder(T, CARD)!.id, ann.id); assert.equal(svc.cardHolder(T, '1111'), undefined, 'the old card was taken away');
  await svc.engine.runOnce();
  assert.equal(fake.people.get(toDeviceId(ann.id)).idcardNum, CARD);
  assert.equal(store.getEvent(T, 'gate', ev)!.cardNumber, undefined, 'the stored number is forgotten once assigned');
  assert.equal((await call('POST', `/api/people/${ann.id}/credentials`, { type: 'card', fromSwipe: { deviceId: 'gate', deviceEventId: ev } })).status, 410);
  const audit = JSON.stringify(store.auditLog(T)); assert.ok(audit.includes('credential.assign_from_swipe')); assert.equal(audit.includes(CARD), false);
});

test('a swiped card that already belongs to someone is reported, not offered', async t => {
  const { svc, call, swipe } = await setup(t);
  const ann = (await call('POST', '/api/people', { firstName: 'Ann', lastName: 'A' })).body, bob = (await call('POST', '/api/people', { firstName: 'Bob', lastName: 'B' })).body;
  await call('POST', `/api/people/${ann.id}/credentials`, { type: 'card', value: '1111' });
  await call('POST', `/api/people/${bob.id}/credentials`, { type: 'card', value: '2222' });
  const { cursor } = (await call('GET', '/api/devices/gate/scans')).body;
  swipe('1111', { personId: toDeviceId(ann.id), pass: true });              // the terminal knows Ann
  const stray = swipe('2222');                                              // Bob's card, not yet on the terminal
  const { scans } = (await call('GET', `/api/devices/gate/scans?after=${cursor}`)).body;
  assert.deepEqual(scans.map((s: any) => [s.holder, s.assignable]), [['Ann A', false], ['Bob B', false]]);
  const r = await call('POST', `/api/people/${ann.id}/credentials`, { type: 'card', fromSwipe: { deviceId: 'gate', deviceEventId: stray } });
  assert.equal(r.status, 409); assert.match(r.body.error, /already assigned to Bob B/);
  assert.equal(svc.cardHolder(T, '1111')!.id, ann.id, "Ann keeps her card when the new one is refused");
});

test('events log: unknown cards show their last four digits and can be assigned from there; old numbers are forgotten', async t => {
  const { store, svc, call, swipe } = await setup(t);
  const ann = (await call('POST', '/api/people', { firstName: 'Ann', lastName: 'A' })).body;
  const ev = swipe(CARD), old = swipe('5555000011', { ago: 3 * 86_400_000 });
  await svc.pollLogs(T);
  const list = (await call('GET', '/api/events?limit=50')).body;
  const row = list.find((e: any) => e.deviceEventId === ev);
  assert.deepEqual([row.cardEnding, row.assignable, row.cardNumber, row.reason], ['9226', true, undefined, 'unknown card']);
  assert.equal(JSON.stringify(list).includes(CARD), false);
  assert.equal(store.scrubCardNumbers(T, { before: new Date(Date.now() - 86_400_000).toISOString() }), 1);
  assert.equal(store.getEvent(T, 'gate', old)!.cardNumber, undefined); assert.equal(store.getEvent(T, 'gate', ev)!.cardNumber, CARD);
  assert.equal((await call('POST', `/api/people/${ann.id}/credentials`, { type: 'card', fromSwipe: { deviceId: 'gate', deviceEventId: ev } })).status, 201);
  assert.equal((await call('GET', '/api/events?limit=50')).body.find((e: any) => e.deviceEventId === ev).assignable, undefined);
  assert.equal((await call('POST', `/api/people/${ann.id}/credentials`, { type: 'card', fromSwipe: { deviceId: 'gate', deviceEventId: 'nope' } })).status, 404);
  assert.equal((await call('GET', '/api/devices/nope/scans')).status, 404);
  assert.equal((await call('GET', '/api/devices/gate/scans?after=abc')).status, 400);
});
