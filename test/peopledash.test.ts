import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9', DAY = 86_400_000, iso = (d: number) => new Date(Date.now() + d * DAY).toISOString(), ymd = (d: number) => iso(d).slice(0, 10);

test('the People dashboard counts people by type, status, department, method, dates and gaps in their records', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]), auth = new AuthService(store);
  const g = svc.saveGroup(T, { name: 'Office', deviceIds: [] } as any);
  const p = (o: any) => svc.savePerson(T, { lastName: 'Test', ...o });
  const ann = p({ firstName: 'Ann', employeeNo: 'E1', department: 'Stores', branch: 'Cape Town', email: 'ann@x.test', phone: '0821112222', accessGroupIds: [g.id], tna: true, canHost: true });
  const ben = p({ firstName: 'Ben', employeeNo: 'E2', department: 'Stores', branch: 'Cape Town', accessGroupIds: [g.id], expiresAt: iso(10), permits: [{ type: 'Medical', expiresAt: ymd(-3) }] });
  const cy = p({ firstName: 'Cy', department: 'Office', branch: 'Durban', email: 'cy@x.test', suspensions: [{ id: 's1', from: ymd(-1), to: ymd(2) }], permits: [{ type: 'Medical', expiresAt: ymd(400) }] });
  p({ firstName: 'Dee', kind: 'contractor', company: 'Fixit', department: 'Contractors', activeFrom: iso(5), accessGroupIds: [g.id] });
  const eve = p({ firstName: 'Eve', employeeNo: 'E5', department: 'Office', status: 'suspended' }); p({ firstName: 'Fay', employeeNo: 'E6', status: 'blacklist' }); p({ firstName: 'Vic', kind: 'visitor' });
  svc.addCredential(T, ann.id, { type: 'card', value: '1001' }); svc.addCredential(T, ann.id, { type: 'pin', value: '4321' }); svc.addCredential(T, ben.id, { type: 'card', value: '1002' });
  void eve; void cy;
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'look', PW, 'viewer');
  const server = createApi(svc, { auth } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, get = async (u: string, path: string) => { const r = await fetch(base + path, { headers: { authorization: 'Bearer ' + (await auth.login(T, u, PW)).token } }); return { status: r.status, body: await r.json() as any }; };
  const r = await get('look', 'people/dashboard'); assert.equal(r.status, 200); const d = r.body;
  assert.equal(d.total, 7); assert.deepEqual(d.kinds, { employee: 5, contractor: 1, visitor: 1 }); assert.equal(d.status.active, 4); assert.equal(d.status.suspended, 1); assert.equal(d.status.blocked, 1);
  assert.deepEqual(d.departments, [{ name: 'Stores', n: 2 }, { name: 'Contractors', n: 1 }, { name: 'Office', n: 1 }], 'active people only, largest first'); assert.deepEqual(d.branches, [{ name: 'Cape Town', n: 2 }, { name: 'Durban', n: 1 }]); assert.deepEqual(d.companies, [{ name: 'Fixit', n: 1 }]);
  assert.equal(d.methods.people, 4); assert.equal(d.methods.card, 2); assert.equal(d.methods.pin, 1); assert.equal(d.methods.face, 0); assert.equal(d.methods.cardOnly, 2); assert.equal(d.methods.none, 2); assert.deepEqual(d.methods.noneNames.sort(), ['Cy Test', 'Dee Test']);
  assert.deepEqual(d.access, { withProfile: 0, groupsOnly: 3, none: 1 }); assert.equal(d.tna, undefined, 'no Time Register here, so no panel for it');
  assert.equal(d.items.people, 2); assert.equal(d.items.expired, 1); assert.equal(d.items.ok, 1);
  assert.equal(d.coming.ending, 1); assert.equal(d.coming.endingNext[0].name, 'Ben Test'); assert.equal(d.coming.starting, 1); assert.equal(d.coming.startingNext[0].name, 'Dee Test'); assert.equal(d.coming.away, 1);
  assert.deepEqual(d.records, { people: 4, noEmail: 2, noPhone: 3, noEmployeeNo: 1, noPhoto: 4, noDepartment: 0 }); assert.deepEqual(d.hosts, { hosts: 1, noEmail: 0 });
  assert.equal(JSON.stringify(d).includes('4321'), false); assert.equal(JSON.stringify(d).includes('1001'), false, 'no card number or PIN is in the figures');
  // a removed credential no longer counts, and a deleted person leaves the totals
  svc.deletePerson(T, ben.id, 'boss'); const d2 = (await get('boss', 'people/dashboard')).body; assert.equal(d2.methods.card, 1); assert.equal(d2.status.active, 3); assert.equal(d2.items.expired, 0);
  const ui = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(ui, /people: \['peopledash', 'people', 'idcards', 'selfenrol'\]/); assert.match(ui, /k === 'peopledash' \? !hostMode && allowed\('people'\)/); assert.match(ui, /\|\| k === 'peopledash' \? 'Dashboard'/);
  const fn = ui.slice(ui.indexOf('async peopledash()'), ui.indexOf('async people()')); assert.ok(fn.length > 1500 && fn.indexOf('dashKit()') < fn.indexOf('panel('), 'the dashboard takes its helpers before the first panel'); assert.match(fn, /department: x\.name/, 'a department opens its people');
});

test('a user limited to a region gets the dashboard for their own people only', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]), auth = new AuthService(store);
  for (const [f, dep] of [['Ann', 'Stores'], ['Ben', 'Stores'], ['Cy', 'Office']]) svc.savePerson(T, { firstName: f, lastName: 'Test', department: dep });
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator');
  const reg = svc.org.saveRegion(T, { name: 'Stores only', departments: ['Stores'], branches: [] }, 'boss'); auth.setRegions({ tenant: T, username: 'boss', role: 'admin', owner: true } as any, 'oper', [reg.id], [reg.id]);
  const server = createApi(svc, { auth } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/people/dashboard`, { headers: { authorization: 'Bearer ' + (await auth.login(T, 'oper', PW)).token } }); assert.equal(r.status, 200); const d = await r.json() as any;
  assert.equal(d.total, 2); assert.deepEqual(d.departments, [{ name: 'Stores', n: 2 }]);
});
