import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { StaffInviteService } from '../src/invites.ts';
import { AuthService } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', H = 3_600_000, NOW = Date.parse('2026-12-17T06:00:00Z'), iso = (ms: number) => new Date(ms).toISOString(), PW = 'Correct-Horse-Battery-9';
function setup() {
  const store = new Store(), sims: Record<string, SimulatorDriver> = {}, host = { async driverFor(d: { id: string }) { const s = (sims[d.id] ??= new SimulatorDriver()); if (!s.isConnected()) await s.connect(d as any); return s; } };
  const svc = new AccessService(store, host as any, [1]), iv = new StaffInviteService(svc);
  const gA = svc.saveGroup(T, { name: 'Building A', areaIds: ['A'] }), gB = svc.saveGroup(T, { name: 'Building B', areaIds: ['B', 'B-lab'] }), std = svc.saveGroup(T, { name: 'Reception', areaIds: ['lobby'] });
  iv.standardGroup = () => std.id;
  for (const a of ['A', 'B', 'B-lab', 'lobby']) svc.addDevice(T, { id: 'd-' + a, name: 'Door ' + a, vendor: 'simulator', host: 'h', areaId: a, direction: 'in' } as any);
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'A', department: 'Sales', accessGroupIds: [gA.id] });                      // works in Building A
  const ben = svc.savePerson(T, { firstName: 'Ben', lastName: 'B', accessGroupIds: [gB.id], canHost: true, hostGroupId: gB.id, email: 'ben@example.com' });        // works in, and hosts for, Building B
  const cat = svc.savePerson(T, { firstName: 'Cat', lastName: 'C', accessGroupIds: [gA.id], canHost: true, email: 'cat@example.com' });                            // a host with no area of her own: the standard one
  const con = svc.savePerson(T, { firstName: 'Con', lastName: 'Tractor', kind: 'contractor', accessGroupIds: [] });
  const vis = svc.savePerson(T, { firstName: 'Vic', lastName: 'Visitor', kind: 'visitor', accessGroupIds: [] });
  let n = 0; const swipe = (area: string, p: any, at: number, type = 'access_granted') => svc.ingestEvent(T, { deviceId: 'd-' + area, deviceEventId: 'e' + ++n, time: iso(at), type, userId: p.id } as any);
  const fails = (f: () => unknown, status: number, like: RegExp) => assert.throws(f, (e: any) => e instanceof HttpError && e.status === status && like.test(e.message));
  const groups = (p: any) => store.getPerson(T, p.id)!.accessGroupIds;
  return { store, svc, iv, gA, gB, std, ann, ben, cat, con, vis, swipe, fails, groups };
}

test('a host invites a colleague into the host\'s own areas, for a set time', () => {
  const { iv, gA, gB, std, ann, ben, cat, con, vis, fails, groups } = setup();
  // Ben hosts Building B. He invites Ann, who works in Building A, to a meeting from 10:00 to 12:00
  const inv = iv.invite(T, { hostPersonId: ben.id, guestPersonId: ann.id, from: iso(NOW + 2 * H), to: iso(NOW + 4 * H), purpose: 'Planning meeting' }, 'ben', NOW);
  assert.deepEqual([inv.state, inv.groupName, inv.hostName, inv.guestName, inv.used, inv.maxUses], ['planned', 'Building B', 'Ben B', 'Ann A', 0, undefined]);
  assert.deepEqual(groups(ann), [gA.id], 'nothing is opened before the start time');
  iv.tick(T, NOW + 2 * H + 1000); assert.deepEqual(groups(ann).sort(), [gA.id, gB.id].sort(), 'in force: she can enter Building B as well as her own');
  assert.deepEqual(iv.list(T)[0].areas, ['B', 'B-lab']);
  iv.tick(T, NOW + 4 * H); assert.deepEqual([groups(ann), iv.list(T)[0].state], [[gA.id], 'ended'], 'over: Building B is taken away, her own stays');
  // the rules
  fails(() => iv.invite(T, { hostPersonId: ben.id, guestPersonId: ben.id, from: iso(NOW + H), to: iso(NOW + 2 * H) }, 'ben', NOW), 400, /cannot invite themselves/);
  fails(() => iv.invite(T, { hostPersonId: ann.id, guestPersonId: ben.id, from: iso(NOW + H), to: iso(NOW + 2 * H) }, 'ann', NOW), 403, /is not a host/);
  fails(() => iv.invite(T, { hostPersonId: ben.id, guestPersonId: vis.id, from: iso(NOW + H), to: iso(NOW + 2 * H) }, 'ben', NOW), 400, /employee or contractor/);
  fails(() => iv.invite(T, { hostPersonId: ben.id, guestPersonId: ann.id, from: iso(NOW + 2 * H), to: iso(NOW + H) }, 'ben', NOW), 400, /end time must be after/);
  fails(() => iv.invite(T, { hostPersonId: ben.id, guestPersonId: ann.id, from: iso(NOW - 3 * H), to: iso(NOW - H) }, 'ben', NOW), 400, /already passed/);
  fails(() => iv.invite(T, { hostPersonId: ben.id, guestPersonId: ann.id, from: iso(NOW + H), to: iso(NOW + 40 * 24 * H) }, 'ben', NOW), 400, /at most 31 days/);
  fails(() => iv.invite(T, { hostPersonId: ben.id, guestPersonId: ann.id, from: iso(NOW + H), to: iso(NOW + 2 * H), maxUses: 0 }, 'ben', NOW), 400, /whole number from 1 to 999/);
  // the area is never a choice: whatever is sent, a host's invitation opens that host's own areas. Cat has none of her own, so hers opens the standard visitor area
  const c = iv.invite(T, { hostPersonId: cat.id, guestPersonId: con.id, groupId: gB.id, from: iso(NOW + H), to: iso(NOW + 2 * H) } as any, 'cat', NOW);
  assert.deepEqual([c.groupId, c.guestName], [std.id, 'Con Tractor']);
  fails(() => iv.invite(T, { hostPersonId: cat.id, guestPersonId: con.id, from: iso(NOW + H + 60_000), to: iso(NOW + 3 * H) }, 'cat', NOW), 409, /already has an invitation/);
  assert.deepEqual(iv.hosts(T).map(h => [h.name, h.groupName]), [['Ben B', 'Building B'], ['Cat C', 'Reception']]);
  assert.deepEqual(iv.guests(T, 'a', undefined), []); assert.deepEqual(iv.guests(T, 'ann').map(g => g.name), ['Ann A']); assert.deepEqual(iv.guests(T, 'ben', ben.id), [], 'a host is not offered themselves');
  assert.deepEqual(iv.guests(T, 'vic'), [], 'visitors are not invited this way');
});

test('a number of transactions, cancelling, and a guest who already had the area', () => {
  const { svc, iv, gA, gB, ann, ben, con, swipe, fails, groups } = setup();
  // two transactions allowed; swipes in her own building and refusals do not count
  const inv = iv.invite(T, { hostPersonId: ben.id, guestPersonId: ann.id, from: iso(NOW - H), to: iso(NOW + 4 * H), maxUses: 2 }, 'ben', NOW);
  assert.deepEqual([inv.state, groups(ann).includes(gB.id)], ['active', true], 'one that has started is in force at once');
  swipe('A', ann, NOW + 1000); swipe('B', ann, NOW + 2000, 'access_denied'); assert.equal(iv.list(T)[0].used, 0);
  swipe('B', ann, NOW + 3000); assert.deepEqual([iv.list(T)[0].used, iv.list(T)[0].state], [1, 'active']);
  swipe('B-lab', ann, NOW + 4000); assert.deepEqual([iv.list(T)[0].used, iv.list(T)[0].state, groups(ann)], [2, 'used', [gA.id]], 'the second transaction uses it up and the access goes');
  swipe('B', ann, NOW + 5000); assert.equal(iv.list(T)[0].used, 2);
  // cancel: a host cancels only their own; the access is taken away at once
  const c = iv.invite(T, { hostPersonId: ben.id, guestPersonId: con.id, from: iso(NOW - H), to: iso(NOW + 4 * H) }, 'ben', NOW); assert.deepEqual(groups(con), [gB.id]);
  fails(() => iv.cancel(T, c.id, 'cat', 'someone-else', NOW), 404, /invitation not found/);
  assert.equal(iv.cancel(T, c.id, 'ben', ben.id, NOW).state, 'cancelled'); assert.deepEqual(groups(con), []); fails(() => iv.cancel(T, c.id, 'ben', ben.id, NOW), 409, /already ended/);
  // a guest who already has the area keeps it afterwards: the invitation only takes away what it gave
  const dee = svc.savePerson(T, { firstName: 'Dee', lastName: 'D', accessGroupIds: [gA.id, gB.id] });
  const d = iv.invite(T, { hostPersonId: ben.id, guestPersonId: dee.id, from: iso(NOW - H), to: iso(NOW + H) }, 'ben', NOW); assert.deepEqual([d.added, d.areas], [false, []]);
  iv.tick(T, NOW + 2 * H); assert.deepEqual(groups(dee).sort(), [gA.id, gB.id].sort());
  // a guest suspended before the start never gets the access
  const eve = svc.savePerson(T, { firstName: 'Eve', lastName: 'E', accessGroupIds: [] }); iv.invite(T, { hostPersonId: ben.id, guestPersonId: eve.id, from: iso(NOW + H), to: iso(NOW + 2 * H) }, 'ben', NOW);
  svc.savePerson(T, { ...svc.store.getPerson(T, eve.id)!, status: 'suspended' }); iv.tick(T, NOW + H + 1000); assert.deepEqual([groups(eve), iv.list(T)[0].state], [[], 'ended']);
});

test('through the API: a host account invites to its own areas only, and sees only its own invitations', async t => {
  const { store, svc, iv, gB, std, ann, ben, cat } = setup(), auth = new AuthService(store);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'host.ben', PW, 'host', 'boss', { personId: ben.id } as any); await auth.createAdmin(T, 'host.cat', PW, 'host', 'boss', { personId: cat.id } as any);
  const server = createApi(svc, { auth, invites: iv } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, path: string, body?: any) => { const r = await fetch(url + path, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const benTok = await login('host.ben'), catTok = await login('host.cat'), boss = await login('boss'), from = iso(Date.now() + H), to = iso(Date.now() + 2 * H);
  // Ben's account: the host is always Ben, whatever is sent, so the areas are always his
  const made = await call(benTok, 'POST', 'invites', { hostPersonId: cat.id, guestPersonId: ann.id, from, to, maxUses: 3, purpose: 'Meeting' });
  assert.deepEqual([made.status, made.json.hostName, made.json.groupId, made.json.maxUses], [201, 'Ben B', gB.id, 3]);
  assert.equal((await call(benTok, 'POST', 'invites', { guestPersonId: ben.id, from, to })).status, 400, 'not himself');
  assert.deepEqual((await call(benTok, 'GET', 'invites/guests?q=ann')).json.map((g: any) => g.name), ['Ann A']);
  // Cat sees none of Ben's, cannot cancel it, and her own goes to the standard visitor area
  const cats = await call(catTok, 'GET', 'invites'); assert.deepEqual([cats.json.invites, cats.json.hosts.map((h: any) => h.groupName), cats.json.asHost], [[], ['Reception'], cat.id]);
  assert.equal((await call(catTok, 'POST', `invites/${made.json.id}/cancel`)).status, 404);
  assert.equal((await call(catTok, 'POST', 'invites', { guestPersonId: ann.id, from, to })).json.groupId, std.id);
  assert.equal((await call(catTok, 'GET', 'people')).status, 403, 'a host account still sees nothing else');
  // an administrator sees all of them and can make one on a host's behalf, but still only into that host's areas
  assert.equal((await call(boss, 'GET', 'invites')).json.invites.length, 2);
  assert.equal((await call(boss, 'POST', 'invites', { hostPersonId: ann.id, guestPersonId: ben.id, from, to })).status, 403, 'Ann is not a host');
  assert.equal((await call(benTok, 'POST', `invites/${made.json.id}/cancel`)).json.state, 'cancelled');
});
