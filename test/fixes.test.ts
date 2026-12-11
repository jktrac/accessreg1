import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService, totp } from '../src/auth.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';

/** A terminal whose pushes wait until the test lets them through, so we can change things mid-push. */
function gated() {
  const pushes: { blocked: boolean }[] = []; let active = 0, maxActive = 0;
  let release: () => void = () => {}; let entered: () => void = () => {};
  let gate: Promise<void> | undefined;
  const sim = new SimulatorDriver();
  const driver: any = Object.create(sim);
  driver.upsertUser = async (u: any) => {
    active++; maxActive = Math.max(maxActive, active);
    entered(); if (gate) await gate;
    pushes.push({ blocked: u.blocked }); active--;
    return sim.upsertUser(u);
  };
  let connected = false;
  const host = { async driverFor(d: any) { if (!connected) { await sim.connect(d); connected = true; } return driver; } };
  return {
    host, pushes, get maxActive() { return maxActive; },
    hold() { gate = new Promise<void>(r => { release = r; }); return new Promise<void>(r => { entered = r; }); },
    release() { gate = undefined; release(); },
  };
}

test('a change made while the earlier change is still being pushed is not lost', async () => {
  const g = gated(), store = new Store(), svc = new AccessService(store, g.host as any, [1]);
  svc.addDevice(T, { id: 'd', name: 'D', vendor: 'simulator', host: 'h' });
  await svc.engine.runOnce(); // config push for the new device
  const p = svc.savePerson(T, { firstName: 'Ann', lastName: 'A' });
  const inFlight = g.hold();
  const run = svc.engine.runOnce();
  await inFlight;                                            // the "active" push is now on the wire
  svc.savePerson(T, { ...p, status: 'suspended' });          // suspended while that push is in flight
  g.release(); await run;
  assert.equal(store.pending(T), 1, 'the suspension must still be queued');
  await svc.engine.runOnce();
  assert.equal(store.pending(T), 0);
  assert.deepEqual(g.pushes.map(x => x.blocked), [false, true], 'the terminal ends up with the person blocked');
});

test('sync runs never overlap, and a tenant-scoped run leaves other tenants alone', async () => {
  const g = gated(), store = new Store(), svc = new AccessService(store, g.host as any, [1]);
  svc.addDevice(T, { id: 'd', name: 'D', vendor: 'simulator', host: 'h' });
  svc.addDevice('other', { id: 'o', name: 'O', vendor: 'simulator', host: 'h' });
  await svc.engine.runOnce();
  svc.savePerson(T, { firstName: 'Ann', lastName: 'A' });
  svc.savePerson('other', { firstName: 'Bob', lastName: 'B' });
  const inFlight = g.hold();
  const a = svc.engine.runOnce(Date.now(), T), b = svc.engine.runOnce(Date.now(), T);
  assert.equal(svc.engine.busy, true);
  await inFlight; g.release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(g.maxActive, 1, 'only one push at a time');
  assert.equal(ra.ok + rb.ok, 1, 'the person was pushed exactly once');
  assert.equal(store.pending('other'), 1, 'the other tenant was not touched');
  assert.equal(svc.engine.busy, false);
});

test('2FA cannot be switched off or replaced without a current code, and stays active until the new one is confirmed', async () => {
  const store = new Store(), auth = new AuthService(store);
  await auth.createAdmin(T, 'admin', 'Correct-Horse-9x', 'admin');
  const me = { tenant: T, username: 'admin', role: 'admin' as const };
  const first = auth.beginTotp(me);                          // first enrolment needs no code
  auth.confirmTotp(me, totp(first.secret)[1]);
  assert.throws(() => auth.beginTotp(me), /already on/);     // a stolen session cannot strip it
  assert.throws(() => auth.beginTotp(me, '000000'), /already on/);
  assert.equal(auth.listAdmins(T)[0].totpEnabled, true);
  await assert.rejects(auth.login(T, 'admin', 'Correct-Horse-9x'), /invalid credentials/); // still required at login
  const second = auth.beginTotp(me, totp(first.secret)[1]);  // legitimate replacement
  assert.notEqual(second.secret, first.secret);
  await auth.login(T, 'admin', 'Correct-Horse-9x', totp(first.secret)[1]); // old secret still works until confirmed
  assert.throws(() => auth.confirmTotp(me, totp(first.secret)[1]), /did not match/);
  auth.confirmTotp(me, totp(second.secret)[1]);
  await auth.login(T, 'admin', 'Correct-Horse-9x', totp(second.secret)[1]);
  await assert.rejects(auth.login(T, 'admin', 'Correct-Horse-9x', totp(first.secret)[1]), /invalid credentials/);
  assert.ok(JSON.stringify(store.auditLog(T)).includes('2fa.change_refused'));
});

test('a database created before the fix is upgraded in place when it is opened', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'accessctl-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec("create table outbox(id integer primary key autoincrement, tenant text, device text, op text, person text, attempts integer default 0, next_at integer default 0, last_error text); create unique index outbox_dedupe on outbox(tenant,device,person); insert into outbox(tenant,device,op,person) values('t','d','upsertUser','p');");
  old.close();
  const store = new Store(file);                             // opening runs the upgrade
  assert.equal(store.due(Date.now())[0].seq, 0, 'the queued row survives');
  store.enqueue('t', 'd', 'upsertUser', 'p');
  assert.equal(store.due(Date.now())[0].seq, 1);
  store.db.close(); rmSync(file);
});

test('a slow terminal does not hold up the others: terminals are pushed to in parallel, each in its own order', async () => {
  const order: string[] = []; let releaseSlow: () => void = () => {};
  const slowGate = new Promise<void>(r => { releaseSlow = r; });
  const drivers = new Map<string, any>();
  const host = { async driverFor(d: any) {
    if (!drivers.has(d.id)) { const sim = new SimulatorDriver(); await sim.connect(d); const drv: any = Object.create(sim);
      drv.upsertUser = async (u: any) => { if (d.id === 'slow') await slowGate; order.push(`${d.id}:${u.name}`); return sim.upsertUser(u); };
      drivers.set(d.id, drv); }
    return drivers.get(d.id); } };
  const store = new Store(), svc = new AccessService(store, host as any, [1]);
  svc.addDevice(T, { id: 'slow', name: 'Slow', vendor: 'simulator', host: 'h' }); svc.addDevice(T, { id: 'fast', name: 'Fast', vendor: 'simulator', host: 'h' });
  svc.savePerson(T, { firstName: 'A', lastName: '1' }); svc.savePerson(T, { firstName: 'B', lastName: '2' });
  const run = svc.engine.runOnce();
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(order, ['fast:A 1', 'fast:B 2'], 'the fast terminal finished while the slow one was still busy');
  releaseSlow();
  assert.deepEqual(await run, { ok: 6, failed: 0 });
  assert.deepEqual(order.slice(2), ['slow:A 1', 'slow:B 2'], 'order is kept within a terminal');
});

test('queueing everyone for every terminal is one transaction, and a failure inside it leaves nothing half-done', () => {
  const store = new Store();
  assert.throws(() => store.tx(() => { store.enqueue(T, 'd', 'upsertUser', 'p1'); throw new Error('boom'); }), /boom/);
  assert.equal(store.pending(T), 0);
  store.tx(() => { store.enqueue(T, 'd', 'upsertUser', 'p1'); store.tx(() => store.enqueue(T, 'd', 'upsertUser', 'p2')); });
  assert.equal(store.pending(T), 2);
});
