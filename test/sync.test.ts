import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import type { Device, Person } from '../src/types.ts';

const T = 't1';
const person = (id: string, over: Partial<Person> = {}): Person =>
  ({ id, tenantId: T, kind: 'employee', firstName: 'A', lastName: id, status: 'active', accessGroupIds: ['g1'], ...over });
const dev = (id: string): Device => ({ id, tenantId: T, name: id, vendor: 'simulator', host: '10.0.0.1' });

function setup(sims: Record<string, SimulatorDriver>) {
  const store = new Store();
  const reg = new DriverRegistry();
  // one sim instance per device id, via a closure that hands them out in order
  const queue = Object.values(sims);
  reg.register('simulator', () => queue.shift()!);
  const engine = new SyncEngine(store, new LocalDriverHost(reg), [1000]);
  for (const id of Object.keys(sims)) store.saveDevice(dev(id));
  return { store, engine };
}

test('push user to two devices; capability filtering warns instead of failing', async () => {
  const a = new SimulatorDriver();
  const b = new SimulatorDriver({ credentials: ['card'] }); // no fingerprint, 1 card
  const { store, engine } = setup({ a, b });
  store.savePerson(person('p1'));
  store.saveCredential({ id: 'c1', tenantId: T, personId: 'p1', type: 'card', value: '111' });
  store.saveCredential({ id: 'c2', tenantId: T, personId: 'p1', type: 'fingerprint', value: 'TPL', format: 'x' });
  engine.personChanged(T, 'p1');
  const r = await engine.runOnce(0);
  assert.equal(r.ok, 2);
  assert.equal(a.users.get('p1')!.templates.length, 1);
  assert.equal(b.users.get('p1')!.templates.length, 0);
  assert.ok(engine.warnings.some(w => w.message.includes('does not support fingerprint')));
});

test('offline device is retried with backoff and does not block others', async () => {
  const a = new SimulatorDriver();
  const b = new SimulatorDriver({ startOffline: true });
  const { store, engine } = setup({ a, b });
  store.savePerson(person('p1'));
  engine.personChanged(T, 'p1');
  let r = await engine.runOnce(0);
  assert.deepEqual(r, { ok: 1, failed: 1 });
  assert.equal(store.pending(T), 1);
  r = await engine.runOnce(500);              // before backoff expires
  assert.deepEqual(r, { ok: 0, failed: 0 });
  b.online = true;
  r = await engine.runOnce(1500);
  assert.deepEqual(r, { ok: 1, failed: 0 });
  assert.equal(store.pending(T), 0);
  assert.ok(b.users.has('p1'));
});

test('suspending a person blocks them on the device; deleting removes them', async () => {
  const a = new SimulatorDriver();
  const { store, engine } = setup({ a });
  store.savePerson(person('p1'));
  engine.personChanged(T, 'p1'); await engine.runOnce(0);
  store.savePerson(person('p1', { status: 'suspended' }));
  engine.personChanged(T, 'p1'); await engine.runOnce(0);
  assert.equal(a.users.get('p1')!.blocked, true);
  engine.personChanged(T, 'p1', true); await engine.runOnce(0);
  assert.equal(a.users.has('p1'), false);
});

test('events are de-duplicated per device and tenant-scoped', async () => {
  const { store } = setup({ a: new SimulatorDriver() });
  const e = { deviceId: 'a', deviceEventId: '1', time: new Date().toISOString(), type: 'access_granted' as const };
  assert.equal(store.saveEvent(T, e), true);
  assert.equal(store.saveEvent(T, e), false);
  assert.equal(store.events('other').length, 0);
});

test('device capacity full is reported as a failure, not silently dropped', async () => {
  const a = new SimulatorDriver({ maxUsers: 1 });
  const { store, engine } = setup({ a });
  store.savePerson(person('p1')); store.savePerson(person('p2'));
  engine.personChanged(T, 'p1'); engine.personChanged(T, 'p2');
  const r = await engine.runOnce(0);
  assert.deepEqual(r, { ok: 1, failed: 1 });
});
