import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { createApi } from '../src/api/server.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

async function boot() {
  const reg = new DriverRegistry(); reg.register('simulator', () => new SimulatorDriver());
  const svc = new AccessService(new Store(), new LocalDriverHost(reg), [10]);
  const server = createApi(svc, { tokens: { tokA: 'A', tokB: 'B' } });
  await new Promise<void>(r => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (tok: string | null, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { svc, call, close: () => server.close() };
}

test('rejects missing or wrong token', async () => {
  const { call, close } = await boot();
  assert.equal((await call(null, 'GET', '/api/people')).status, 401);
  assert.equal((await call('nope', 'GET', '/api/people')).status, 401);
  close();
});

test('tenants cannot see or touch each other; body tenantId is ignored', async () => {
  const { call, close } = await boot();
  const p = await call('tokA', 'POST', '/api/people', { firstName: 'A', lastName: 'One', tenantId: 'B' });
  assert.equal(p.status, 201); assert.equal(p.body.tenantId, 'A');
  assert.equal((await call('tokB', 'GET', '/api/people')).body.length, 0);
  assert.equal((await call('tokB', 'PATCH', `/api/people/${p.body.id}`, { status: 'suspended' })).status, 404);
  assert.equal((await call('tokB', 'DELETE', `/api/people/${p.body.id}`)).status, 404);
  close();
});

test('credential values are never returned and not written to the audit trail', async () => {
  const { call, close } = await boot();
  const p = (await call('tokA', 'POST', '/api/people', { firstName: 'A', lastName: 'One' })).body;
  const c = await call('tokA', 'POST', `/api/people/${p.id}/credentials`, { type: 'card', value: 'SECRET-CARD-123' });
  assert.equal(c.status, 201);
  const list = JSON.stringify((await call('tokA', 'GET', '/api/people')).body);
  const audit = JSON.stringify((await call('tokA', 'GET', '/api/audit')).body);
  assert.ok(!list.includes('SECRET-CARD-123')); assert.ok(!audit.includes('SECRET-CARD-123'));
  close();
});

test('end to end: add device, add person, sync, swipe event is captured, suspend blocks', async () => {
  const { svc, call, close } = await boot();
  const dev = (await call('tokA', 'POST', '/api/devices', { name: 'Gate', vendor: 'simulator', host: '1.2.3.4' })).body;
  const p = (await call('tokA', 'POST', '/api/people', { firstName: 'T', lastName: 'N' })).body;
  await call('tokA', 'POST', `/api/people/${p.id}/credentials`, { type: 'card', value: '555' });
  assert.deepEqual((await call('tokA', 'POST', '/api/sync/run')).body, { ok: 2, failed: 0, pending: 0 });
  const drv = await svc.host.driverFor(svc.store.listDevices('A')[0]) as SimulatorDriver;
  drv.presentCard('555');
  assert.equal((await call('tokA', 'GET', '/api/events')).body[0].type, 'access_granted');
  await call('tokA', 'PATCH', `/api/people/${p.id}`, { status: 'suspended' });
  await call('tokA', 'POST', '/api/sync/run');
  drv.presentCard('555');
  assert.equal((await call('tokA', 'GET', '/api/events')).body[0].type, 'access_denied');
  assert.equal((await call('tokA', 'POST', `/api/devices/${dev.id}/open`)).status, 200);
  close();
});

test('validation and oversize bodies', async () => {
  const { call, close } = await boot();
  assert.equal((await call('tokA', 'POST', '/api/people', { firstName: 'x' })).status, 400);
  assert.equal((await call('tokA', 'POST', '/api/devices', { name: 'x' })).status, 400);
  const big = await call('tokA', 'POST', '/api/people', { firstName: 'x', lastName: 'y'.repeat(1_100_000) }).catch(() => ({ status: 413 }));
  assert.ok([413].includes(big.status));
  close();
});

test('a face photo must be a reasonably sized JPEG', async t => {
  const { Store } = await import('../src/store.ts'); const { AccessService } = await import('../src/service.ts');
  const { createApi } = await import('../src/api/server.ts'); const { SimulatorDriver } = await import('../src/drivers/simulator.ts');
  const svc = new AccessService(new Store(), { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } } as any, [1]);
  const server = createApi(svc, { tokens: { tok: 't' } }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const p = await (await post('/api/people', { firstName: 'A', lastName: 'B' })).json() as any;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000, 7)]).toString('base64');
  assert.equal((await post(`/api/people/${p.id}/credentials`, { type: 'face', value: Buffer.from('not an image at all, just text'.repeat(50)).toString('base64') })).status, 400);
  assert.equal((await post(`/api/people/${p.id}/credentials`, { type: 'face', value: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(710_000)]).toString('base64') })).status, 413);
  const ok = await post(`/api/people/${p.id}/credentials`, { type: 'face', value: jpeg });
  assert.equal(ok.status, 201); assert.deepEqual(Object.keys(await ok.json() as any).sort(), ['id', 'type'], 'the photo itself is never echoed back');
  assert.equal(svc.store.credentialsOf('t', p.id)[0].format, 'jpeg');
});
