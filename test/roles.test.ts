import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { TnaService } from '../src/tna.ts';
import { VisitService } from '../src/visits.ts';
import { RoleService, areaOf, enforceAccess, AREAS } from '../src/roles.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9';

test('roles: which screen each call belongs to, and what a role may do there', () => {
  assert.deepEqual(areaOf('GET', 'people'), { areas: ['people'], lookup: true });
  assert.deepEqual(areaOf('GET', 'people', 'p1'), { areas: ['people'], lookup: false });
  assert.deepEqual(areaOf('POST', 'people'), { areas: ['people'], lookup: false });
  assert.deepEqual(areaOf('GET', 'devices', 'd1', 'scans'), { areas: ['people'] }, 'listening for a swipe belongs to adding a card');
  assert.deepEqual(areaOf('GET', 'devices', 'areas'), { areas: ['devices'], lookup: true });
  assert.deepEqual(areaOf('POST', 'devices', 'd1', 'open'), { areas: ['devices'], lookup: false });
  assert.deepEqual(areaOf('GET', 'reports', 'tna.late').areas, ['reports', 'tna']);
  assert.deepEqual(areaOf('GET', 'blacklist').areas, ['visitors']);
  assert.deepEqual(areaOf('POST', 'tna', 'shifts'), { areas: ['tna'], lookup: false });
  assert.deepEqual(areaOf('GET', 'admins').areas, [], 'admin-only areas are left to the base role');
  const acc = { ...Object.fromEntries(Object.keys(AREAS).map(k => [k, 'none'])), visitors: 'edit', people: 'view' } as any;
  enforceAccess(acc, 'Reception', 'POST', 'visits'); enforceAccess(acc, 'Reception', 'GET', 'people', 'p1'); enforceAccess(acc, 'Reception', 'GET', 'devices');
  assert.throws(() => enforceAccess(acc, 'Reception', 'POST', 'people'), /Your role \(Reception\) can view People but not change it\./);
  assert.throws(() => enforceAccess(acc, 'Reception', 'GET', 'events'), /does not include Events/);
  assert.throws(() => enforceAccess(acc, 'Reception', 'POST', 'devices', 'd1', 'open'), /does not include Devices/);
  assert.throws(() => enforceAccess({}, 'Empty', 'GET', 'dashboard'), /does not include Dashboard/, 'a screen the role does not mention is hidden');
});

test('roles: a custom role narrows an account screen by screen, at once, and never widens it', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), roles = new RoleService(store), visits = new VisitService(svc, 'a-secret-key-of-enough-length');
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'h', direction: 'in' });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Test', idNumber: '8001015009087', phone: '0821234567' });
  await auth.createAdmin(T, 'boss', PW, 'admin');
  const server = createApi(svc, { auth, visits, reports: new ReportService(store), tna: new TnaService(svc) }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss');

  // defining roles: admins only, validated
  const none = Object.fromEntries(Object.keys(AREAS).map(k => [k, 'none']));
  const made = await call(boss, 'POST', 'roles', { name: 'Reception', base: 'operator', access: { ...none, visitors: 'edit', people: 'view' } });
  assert.equal(made.status, 200); const rid = made.json.id;
  for (const [bad, re] of [[{ name: 'x' }, /name/], [{ name: 'Admin' }, /built-in/], [{ name: 'reception' }, /already exists/], [{ base: 'admin' }, /based on/], [{ access: none }, /at least one screen/], [{ access: { ...none, people: 'all' } }, /hidden, view or full/]] as const) {
    const r = await call(boss, 'POST', 'roles', { ...{ name: 'Other', base: 'operator', access: { ...none, events: 'view' } }, ...(bad as any) }); assert.ok(r.status >= 400 && re.test(r.json.error), JSON.stringify(bad) + ' -> ' + r.json.error);
  }
  const guard = await call(boss, 'POST', 'roles', { name: 'Guard', base: 'viewer', access: { ...none, dashboard: 'edit', events: 'edit' } });
  assert.deepEqual([guard.json.access.dashboard, guard.json.access.events], ['view', 'view'], 'a view-only role cannot be given "full" anywhere');

  // an account with the Reception role
  assert.equal((await call(boss, 'POST', 'admins', { username: 'recep', password: PW, role: rid })).status, 201);
  assert.equal((await call(boss, 'POST', 'admins', { username: 'nobody', password: PW, role: 'made-up-id' })).status, 400);
  const rec = await login('recep'), me = (await call(rec, 'GET', 'me')).json;
  assert.deepEqual([me.role, me.roleName, me.access.visitors, me.access.people, me.access.events], ['operator', 'Reception', 'edit', 'view', 'none']);
  assert.equal((await call(rec, 'GET', 'visits')).status, 200);
  assert.equal((await call(rec, 'POST', 'blacklist', { idNumber: '1', reason: 'x' })).status, 403, 'admin-only parts of a screen stay admin-only');
  assert.equal((await call(rec, 'GET', 'people')).status, 200, 'the people list is needed to choose a host');
  assert.equal((await call(rec, 'GET', `people/${ann.id}/credentials`)).status !== 403, true, 'view on People allows reading a person');
  const edit = await call(rec, 'POST', 'people', { firstName: 'New', lastName: 'Person' });
  assert.deepEqual([edit.status, edit.json.error], [403, 'Your role (Reception) can view People but not change it.']);
  for (const p of ['events', 'dashboard', 'sync/status', 'reports/onsite', 'tna/timesheet', 'schedules']) assert.equal((await call(rec, 'GET', p)).status, 403, p);
  assert.match((await call(rec, 'GET', 'events')).json.error, /does not include Events/);
  assert.equal((await call(rec, 'POST', 'devices/gate/open', {})).status, 403, 'cannot open a door without the Devices screen');
  assert.equal((await call(rec, 'GET', 'devices')).status, 200, 'terminal names are a lookup list');
  for (const p of ['admins', 'roles', 'audit']) assert.equal((await call(rec, 'GET', p)).status, 403, p + ' stays admin-only');
  assert.equal((await call(rec, 'POST', 'roles', { name: 'Mine', base: 'operator', access: { ...none, people: 'edit' } })).status, 403, 'cannot write itself a wider role');
  assert.equal((await call(rec, 'POST', 'admins/recep/role', { role: 'admin' })).status, 403);

  // a role without People still gets names for pick-lists, but no ID numbers
  await call(boss, 'POST', 'admins', { username: 'guard', password: PW, role: guard.json.id });
  const g = await login('guard'), seen = (await call(g, 'GET', 'people')).json.find((p: any) => p.id === ann.id);
  assert.ok(seen.firstName === 'Ann' && !JSON.stringify(seen).includes('8001015009087'));
  assert.equal((await call(g, 'GET', `people/${ann.id}/credentials`)).status, 403);
  assert.equal((await call(g, 'GET', 'events')).status, 200);
  assert.equal((await call(g, 'GET', 'reports/tna.late')).status, 403);

  // changing the role changes what its holders can do on their very next request, without signing in again
  await call(boss, 'POST', 'roles', { id: rid, name: 'Reception', base: 'operator', access: { ...none, visitors: 'view', people: 'edit', reports: 'view' } });
  assert.equal((await call(rec, 'POST', 'people', { firstName: 'New', lastName: 'Person' })).status, 201);
  assert.equal((await call(rec, 'GET', 'reports/onsite')).status, 200);
  assert.equal((await call(rec, 'GET', 'reports/tna.late')).status, 403, 'a T&A report needs the T&A screen as well as Reports');
  assert.equal((await call(rec, 'GET', 'reports/masterfile')).status, 403, 'ID numbers stay with admins');
  assert.match((await call(rec, 'POST', 'visits', {})).json.error, /can view Visitors but not change it/);

  // moving an account between roles; a role in use cannot be deleted; nobody changes their own role
  assert.match((await call(boss, 'DELETE', 'roles/' + rid)).json.error, /still given to recep/);
  assert.equal((await call(boss, 'POST', 'admins/recep/role', { role: 'viewer' })).status, 200);
  assert.deepEqual((await call(rec, 'GET', 'me')).json.access, undefined);
  assert.equal((await call(rec, 'GET', 'events')).status, 200); assert.equal((await call(rec, 'POST', 'people', { firstName: 'Z', lastName: 'Z' })).status, 403);
  assert.equal((await call(boss, 'DELETE', 'roles/' + rid)).status, 200);
  assert.equal((await call(boss, 'POST', 'admins/boss/role', { role: 'viewer' })).status, 409);
  const list = (await call(boss, 'GET', 'admins')).json;
  assert.deepEqual(list.map((a: any) => [a.username, a.role, a.roleName]).sort(), [['boss', 'admin', undefined], ['guard', 'viewer', 'Guard'], ['recep', 'viewer', undefined]]);
  // if a role record is lost while an account still points at it, the account sees nothing rather than everything
  store.setSetting(T, 'roles', '[]');
  assert.equal((await call(g, 'GET', 'events')).status, 403); assert.equal((await call(g, 'GET', 'me')).json.roleName, 'removed role');
  const acts = store.auditLog(T).map((a: any) => a.action);
  for (const a of ['role.create', 'role.update', 'role.delete', 'admin.role']) assert.ok(acts.includes(a), a);
});
