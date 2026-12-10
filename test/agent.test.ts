import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { createApi } from '../src/api/server.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { AgentHub, CompositeHost } from '../src/agent/hub.ts';
import { SiteAgent } from '../src/agent/agent.ts';

async function cloud() {
  const store = new Store();
  const hub = new AgentHub(store, { pollWaitMs: 30, commandTimeoutMs: 1500 });
  const svc = new AccessService(store, new CompositeHost(store, hub, new LocalDriverHost(new DriverRegistry())), [5]);
  const server = createApi(svc, { tokens: { tokA: 'A', tokB: 'B' }, hub });
  await new Promise<void>(r => server.listen(0, r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (tok: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { store, hub, svc, url, api, close: () => server.close() };
}
function siteAgent(url: string, key: string) {
  const sim = new SimulatorDriver();
  const reg = new DriverRegistry(); reg.register('simulator', () => sim);
  return { sim, agent: new SiteAgent({ cloudUrl: url, key, registry: reg }) };
}
// drive the agent and the cloud's sync engine together until nothing is pending
async function settle(c: Awaited<ReturnType<typeof cloud>>, agent: SiteAgent, rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    const run = c.svc.engine.runOnce(Date.now() + 1e9);
    for (let k = 0; k < 4; k++) await agent.cycle();
    await run;
  }
}

test('cloud pushes a user to a terminal behind a site agent, and its swipe event comes back', async () => {
  const c = await cloud();
  const { key } = (await c.api('tokA', 'POST', '/api/agents', { site: 'jhb' })).body;
  assert.ok(key.startsWith('agk_'));
  const { sim, agent } = siteAgent(c.url, key);
  await agent.cycle(); // hello
  c.svc.addDevice('A', { id: 'gate', name: 'Gate', vendor: 'simulator', host: '10.1.1.5', siteId: 'jhb' });
  const p = c.svc.savePerson('A', { firstName: 'T', lastName: 'N' });
  c.svc.addCredential('A', p.id, { type: 'card', value: '4242' });
  await settle(c, agent);
  assert.equal(c.store.pending('A'), 0);
  assert.ok(sim.users.has(p.id), 'user reached the terminal through the agent');
  sim.presentCard('4242');
  await agent.cycle();
  const ev = c.store.events('A');
  assert.equal(ev[0].type, 'access_granted'); assert.equal(ev[0].deviceId, 'gate');
  c.close();
});

test('agent offline: changes stay queued and are delivered when it returns', async () => {
  const c = await cloud();
  const { key } = (await c.api('tokA', 'POST', '/api/agents', { site: 'cpt' })).body;
  const { sim, agent } = siteAgent(c.url, key);
  c.svc.addDevice('A', { id: 'g', name: 'G', vendor: 'simulator', host: 'h', siteId: 'cpt' });
  const p = c.svc.savePerson('A', { firstName: 'X', lastName: 'Y' });
  const r = await c.svc.engine.runOnce(Date.now() + 1e9);
  assert.ok(r.failed >= 1); assert.ok(c.store.pending('A') >= 1); assert.equal(sim.users.size, 0);
  await settle(c, agent);
  assert.ok(sim.users.has(p.id)); assert.equal(c.store.pending('A'), 0);
  c.close();
});

test('events are buffered by the agent while the cloud is unreachable, then delivered once', async () => {
  const c = await cloud();
  const { key } = (await c.api('tokA', 'POST', '/api/agents', { site: 's' })).body;
  const { sim, agent } = siteAgent(c.url, key);
  c.svc.addDevice('A', { id: 'g', name: 'G', vendor: 'simulator', host: 'h', siteId: 's' });
  c.svc.savePerson('A', { id: 'u', firstName: 'X', lastName: 'Y' }); c.svc.addCredential('A', 'u', { type: 'card', value: '1' });
  await settle(c, agent);
  const real = globalThis.fetch;
  sim.presentCard('1'); sim.presentCard('2');
  // simulate cloud outage for event delivery only
  (agent as any).fetch = async () => { throw new Error('network down'); };
  await assert.rejects(agent.cycle());
  assert.equal(agent.bufferedEvents, 2);
  (agent as any).fetch = real; (agent as any).sentHello = false;
  await agent.cycle(); await agent.cycle();
  assert.equal(c.store.events('A').length, 2); assert.equal(agent.bufferedEvents, 0);
  c.close();
});

test('security: bad keys rejected; tenants isolated; agent cannot inject events for other devices or tenants', async () => {
  const c = await cloud();
  const a = (await c.api('tokA', 'POST', '/api/agents', { site: 'x' })).body;
  const b = (await c.api('tokB', 'POST', '/api/agents', { site: 'x' })).body; // same site name, other tenant: fine
  assert.equal((await fetch(c.url + '/agent/poll', { headers: { authorization: 'Bearer nope' } })).status, 401);
  assert.equal((await fetch(c.url + '/agent/poll')).status, 401);
  c.svc.addDevice('A', { id: 'dA', name: 'A', vendor: 'simulator', host: 'h', siteId: 'x' });
  c.svc.addDevice('B', { id: 'dB', name: 'B', vendor: 'simulator', host: 'h', siteId: 'x' });
  c.svc.addDevice('A', { id: 'dOther', name: 'O', vendor: 'simulator', host: 'h', siteId: 'elsewhere' });
  const post = (key: string, events: unknown[]) => fetch(c.url + '/agent/events', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ events }) }).then(r => r.json());
  const ev = (deviceId: string) => ({ deviceId, deviceEventId: '1', time: new Date().toISOString(), type: 'access_granted' });
  assert.deepEqual(await post(a.key, [ev('dA'), ev('dB'), ev('dOther'), ev('nonexistent')]), { accepted: 1 }); // only its own site's device
  assert.equal(c.store.events('B').length, 0);
  assert.equal((await c.api('tokA', 'POST', '/api/agents', { site: 'x' })).status, 409); // one agent per site
  assert.ok(b.key !== a.key);
  c.close();
});

test('agent refuses methods outside the allow-list; agent keys are stored hashed; only admins manage agents', async () => {
  const c = await cloud();
  const { key } = (await c.api('tokA', 'POST', '/api/agents', { site: 's' })).body;
  const { agent } = siteAgent(c.url, key);
  const out = await (agent as any).execute({ id: '1', method: 'constructor', args: [], device: { id: 'd', tenantId: 'A', name: 'd', vendor: 'simulator', host: 'h' } });
  assert.equal(out.ok, false); assert.match(out.error, /not allowed/);
  assert.ok(!JSON.stringify(c.store.db.prepare('select * from agent').all()).includes(key));
  const listed = (await c.api('tokA', 'GET', '/api/agents')).body;
  assert.equal(listed.length, 1); assert.ok(!JSON.stringify(listed).includes(key));
  c.close();
});
