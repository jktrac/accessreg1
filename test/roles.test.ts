import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { TnaService } from '../src/tna.ts';
import { VisitService } from '../src/visits.ts';
import { areaOf, enforceAccess, rightsOf, listRoles, AREAS } from '../src/roles.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9';
const none = Object.fromEntries(Object.keys(AREAS).map(k => [k, '']));

test('rights: which screen each call belongs to and whether it is a view, an add, an edit or a delete', () => {
  const of = (m: string, ...p: string[]) => { const r = areaOf(m, ...p); return [r.areas.join('+'), r.need, !!r.lookup]; };
  assert.deepEqual(of('GET', 'people'), ['people', 'v', true]);
  assert.deepEqual(of('GET', 'people', 'p1'), ['people', 'v', false]);
  assert.deepEqual(of('POST', 'people'), ['people', 'a', false]);
  assert.deepEqual(of('PATCH', 'people', 'p1'), ['people', 'e', false]);
  assert.deepEqual(of('DELETE', 'people', 'p1'), ['people', 'd', false]);
  assert.deepEqual(of('POST', 'people', 'p1', 'pin'), ['people', 'e', false]);
  assert.deepEqual(of('DELETE', 'people', 'p1', 'pin'), ['people', 'e', false], 'taking a PIN or a card away changes the person, it does not delete them');
  assert.deepEqual(of('POST', 'people', 'p1', 'apb'), ['people', 'v', false], 'the status change is decided by its own right');
  assert.deepEqual(of('GET', 'devices', 'd1', 'scans'), ['people', 'e', false], 'listening for a swipe belongs to giving someone a card');
  assert.deepEqual(of('GET', 'devices', 'areas'), ['devices', 'v', true]);
  assert.deepEqual(of('POST', 'devices', 'd1', 'open'), ['devices', 'e', false]);
  assert.deepEqual(of('POST', 'visits'), ['visitors', 'a', false]); assert.deepEqual(of('POST', 'visits', 'v1', 'checkin'), ['visitors', 'e', false]);
  assert.deepEqual(of('GET', 'reports', 'tna.late')[0], 'reports+tna'); assert.deepEqual(of('GET', 'blacklist')[0], 'visitors'); assert.deepEqual(of('GET', 'admins')[0], '');
  // stored and submitted values: letters, or the older none / view / edit
  assert.deepEqual([rightsOf('people', 'edit'), rightsOf('people', 'view'), rightsOf('people', 'none'), rightsOf('people', undefined), rightsOf('devices', 'edit'), rightsOf('reports', 'edit')], ['vaed', 'v', '', '', 've', 'v']);
  assert.deepEqual([rightsOf('people', 'a'), rightsOf('people', 'dv'), rightsOf('visitors', 'vaed'), rightsOf('events', 'vaed')], ['va', 'vd', 'vae', 'v'], 'add needs view; rights a screen does not have are dropped');
  assert.throws(() => rightsOf('people', 'all'), /not valid/); assert.throws(() => rightsOf('people', 7 as any), /not valid/);
  const acc = { ...none, visitors: 'vae', people: 'va' } as any, go = (m: string, ...p: string[]) => enforceAccess(acc, 'Reception', m, ...p);
  go('POST', 'visits'); go('POST', 'people'); go('GET', 'people', 'p1'); go('GET', 'devices');
  assert.throws(() => go('PATCH', 'people', 'p1'), /Your role \(Reception\) can view People but not change it\./);
  assert.throws(() => go('DELETE', 'people', 'p1'), /can view People but not delete from it\./);
  assert.throws(() => enforceAccess({ ...none, people: 've' }, 'Editor', 'POST', 'people'), /can view People but not add to it\./);
  assert.throws(() => go('GET', 'events'), /does not include Events/); assert.throws(() => go('POST', 'devices', 'd1', 'open'), /does not include Devices/);
  assert.throws(() => enforceAccess({}, 'Empty', 'GET', 'dashboard'), /does not include Dashboard/, 'a screen the role does not mention is hidden');
});

test('user types: view, add, edit and delete are separate rights, enforced on every request and applied at once', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), visits = new VisitService(svc, 'a-secret-key-of-enough-length');
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'h', direction: 'in' });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Test', idNumber: '8001015009087', phone: '0821234567' });
  await auth.createAdmin(T, 'boss', PW, 'admin');
  const server = createApi(svc, { auth, visits, reports: new ReportService(store), tna: new TnaService(svc) }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss');

  // what the form needs to draw itself
  const meta = (await call(boss, 'GET', 'roles')).json;
  assert.deepEqual([meta.rightsFor.people, meta.rightsFor.visitors, meta.rightsFor.reports, meta.rightWords, Object.keys(meta.extras)], ['vaed', 'vae', 'v', { v: 'View', a: 'Add', e: 'Edit', d: 'Delete' }, ['apbExempt', 'apbStatus']]);
  // defining user types: admins only, validated
  const made = await call(boss, 'POST', 'roles', { name: 'Reception', access: { ...none, visitors: 'vae', people: 'va' } });
  assert.equal(made.status, 200); const rid = made.json.id;
  assert.deepEqual([made.json.access.visitors, made.json.access.people, made.json.access.events, made.json.extras], ['vae', 'va', '', []]);
  for (const [bad, re] of [[{ name: 'x' }, /name/], [{ name: 'Admin' }, /built-in/], [{ name: 'reception' }, /already exists/], [{ base: 'admin' }, /view only or can make changes/], [{ access: none }, /at least one screen/], [{ access: { ...none, people: 'all' } }, /rights for People are not valid/], [{ extras: ['root'] }, /unknown special right/]] as const) {
    const r = await call(boss, 'POST', 'roles', { ...{ name: 'Other', access: { ...none, events: 'v' } }, ...(bad as any) }); assert.ok(r.status >= 400 && re.test(r.json.error), JSON.stringify(bad) + ' -> ' + r.json.error);
  }
  const guard = await call(boss, 'POST', 'roles', { name: 'Guard', base: 'viewer', access: { ...none, dashboard: 'edit', events: 'edit', people: 'edit' }, extras: ['apbStatus'] });
  assert.deepEqual([guard.json.access.dashboard, guard.json.access.people, guard.json.extras, guard.json.base], ['v', 'v', [], 'viewer'], 'asked for as view-only: nothing but view, and no special rights');
  // a role saved by an earlier version (none / view / edit) still reads correctly
  store.setSetting(T, 'roles', JSON.stringify([...JSON.parse(store.getSetting(T, 'roles')!), { id: 'old', name: 'Old style', base: 'operator', access: { people: 'edit', visitors: 'view', events: 'none' } }]));
  assert.deepEqual((({ access: x, extras }) => [x.people, x.visitors, x.events, x.devices, extras])(listRoles(store, T).find(r => r.id === 'old')!), ['vaed', 'v', '', '', []]);

  // Reception: may add people but not change or delete them; full use of visitors
  assert.equal((await call(boss, 'POST', 'admins', { username: 'recep', password: PW, role: rid })).status, 201);
  assert.equal((await call(boss, 'POST', 'admins', { username: 'nobody', password: PW, role: 'made-up-id' })).status, 400);
  const rec = await login('recep'), me = (await call(rec, 'GET', 'me')).json;
  assert.deepEqual([me.role, me.roleName, me.access.visitors, me.access.people, me.access.events, me.can], ['operator', 'Reception', 'vae', 'va', '', { apbExempt: false, apbStatus: false }]);
  assert.equal((await call(rec, 'GET', 'visits')).status, 200);
  assert.equal((await call(rec, 'POST', 'blacklist', { idNumber: '1', reason: 'x' })).status, 403, 'admin-only parts of a screen stay admin-only');
  assert.equal((await call(rec, 'GET', `people/${ann.id}/credentials`)).status !== 403, true);
  const added = await call(rec, 'POST', 'people', { firstName: 'New', lastName: 'Person' }); assert.equal(added.status, 201);
  const edit = await call(rec, 'PATCH', `people/${added.json.id}`, { phone: '0820000000' });
  assert.deepEqual([edit.status, edit.json.error], [403, 'Your role (Reception) can view People but not change it.']);
  assert.deepEqual((({ status, json }) => [status, json.error])(await call(rec, 'DELETE', `people/${added.json.id}`)), [403, 'Your role (Reception) can view People but not delete from it.']);
  assert.equal((await call(rec, 'POST', `people/${added.json.id}/pin`, {})).status, 403, 'giving a PIN is an edit');
  for (const p of ['events', 'dashboard', 'sync/status', 'reports/onsite', 'tna/timesheet', 'schedules']) assert.equal((await call(rec, 'GET', p)).status, 403, p);
  assert.equal((await call(rec, 'POST', 'devices/gate/open', {})).status, 403); assert.equal((await call(rec, 'GET', 'devices')).status, 200, 'terminal names are a lookup list');
  for (const p of ['admins', 'roles', 'audit']) assert.equal((await call(rec, 'GET', p)).status, 403, p + ' stays admin-only');
  assert.equal((await call(rec, 'POST', 'roles', { name: 'Mine', access: { ...none, people: 'vaed' } })).status, 403, 'cannot write itself a wider role');
  assert.equal((await call(rec, 'POST', 'admins/recep/role', { role: 'admin' })).status, 403);

  // each right on its own: edit without add or delete, delete without edit
  const mk = async (name: string, user: string, people: string) => { const r = await call(boss, 'POST', 'roles', { name, access: { ...none, people } }); await call(boss, 'POST', 'admins', { username: user, password: PW, role: r.json.id }); return login(user); };
  const ed = await mk('Editor', 'editor', 've'), del = await mk('Remover', 'remover', 'vd'), look = await mk('Looker', 'looker', 'v');
  assert.deepEqual([(await call(ed, 'PATCH', `people/${ann.id}`, { phone: '0829999999' })).status, (await call(ed, 'POST', 'people', { firstName: 'A', lastName: 'B' })).status, (await call(ed, 'DELETE', `people/${ann.id}`)).status], [200, 403, 403]);
  assert.deepEqual([(await call(del, 'PATCH', `people/${ann.id}`, { phone: '0828888888' })).status, (await call(del, 'POST', 'people', { firstName: 'A', lastName: 'B' })).status, (await call(del, 'DELETE', `people/${added.json.id}`)).status], [403, 403, 200]);
  assert.deepEqual([(await call(look, 'GET', 'me')).json.role, (await call(look, 'PATCH', `people/${ann.id}`, { phone: '1' })).status], ['viewer', 403], 'a type with nothing but view is a viewer');
  assert.ok(!JSON.stringify((await call(look, 'GET', 'people')).json).includes('8001015009087'), 'and sees ID numbers masked, as a viewer does');

  // a type without People still gets names for pick-lists, but no ID numbers
  await call(boss, 'POST', 'admins', { username: 'guard', password: PW, role: guard.json.id });
  const g = await login('guard'); await call(boss, 'POST', 'roles', { ...guard.json, base: 'viewer', access: { ...none, events: 'v', dashboard: 'v' } });
  const seen = (await call(g, 'GET', 'people')).json.find((p: any) => p.id === ann.id);
  assert.ok(seen.firstName === 'Ann' && !JSON.stringify(seen).includes('8001015009087'));
  assert.equal((await call(g, 'GET', `people/${ann.id}/credentials`)).status, 403); assert.equal((await call(g, 'GET', 'events')).status, 200); assert.equal((await call(g, 'GET', 'reports/tna.late')).status, 403);

  // changing the type changes what its holders can do on their very next request, without signing in again
  await call(boss, 'POST', 'roles', { id: rid, name: 'Reception', access: { ...none, visitors: 'v', people: 'vaed', reports: 'v' } });
  assert.equal((await call(rec, 'PATCH', `people/${added.json.id}`, { phone: '0820000000' })).status, 404, 'deleted above by the remover'); assert.equal((await call(rec, 'PATCH', `people/${ann.id}`, { phone: '0820000000' })).status, 200);
  assert.equal((await call(rec, 'GET', 'reports/onsite')).status, 200);
  assert.equal((await call(rec, 'GET', 'reports/tna.late')).status, 403, 'a T&A report needs the T&A screen as well as Reports');
  assert.equal((await call(rec, 'GET', 'reports/masterfile')).status, 403, 'ID numbers stay with admins');
  assert.match((await call(rec, 'POST', 'visits', {})).json.error, /can view Visitors but not add to it/);

  // moving an account between types; a type in use cannot be deleted; nobody changes their own
  assert.match((await call(boss, 'DELETE', 'roles/' + rid)).json.error, /still given to recep/);
  assert.equal((await call(boss, 'POST', 'admins/recep/role', { role: 'viewer' })).status, 200);
  assert.deepEqual((await call(rec, 'GET', 'me')).json.access, undefined);
  assert.equal((await call(rec, 'GET', 'events')).status, 200); assert.equal((await call(rec, 'POST', 'people', { firstName: 'Z', lastName: 'Z' })).status, 403);
  assert.equal((await call(boss, 'DELETE', 'roles/' + rid)).status, 200);
  assert.equal((await call(boss, 'POST', 'admins/boss/role', { role: 'viewer' })).status, 409);
  // if a type's record is lost while an account still points at it, the account sees nothing rather than everything
  store.setSetting(T, 'roles', '[]');
  assert.equal((await call(g, 'GET', 'events')).status, 403); assert.equal((await call(g, 'GET', 'me')).json.roleName, 'removed role');
  const acts = store.auditLog(T).map((a: any) => a.action);
  for (const a of ['role.create', 'role.update', 'role.delete', 'admin.role']) assert.ok(acts.includes(a), a);
});
