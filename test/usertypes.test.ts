import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { ReportScheduler } from '../src/schedules.ts';
import { VisitService } from '../src/visits.ts';
import { LicenceService } from '../src/licence.ts';
import { AiService } from '../src/ai.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const PW = 'Correct-Horse-Battery-9', H = 3_600_000;
async function world(t: any) {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store), visits = new VisitService(svc, 'a-secret-for-visits-123');
  const licence = new LicenceService(store, 'supplier'), ai = new AiService(store, licence), schedules = new ReportScheduler({ store, reports }, () => true);
  (store as any).queueEmail = () => {};
  const server = createApi(svc, { auth, reports, visits, licence, ai, schedules, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  await auth.createAdmin('supplier', 'super', PW, 'admin');           // the supplier's admin from before platform types existed
  const login = async (tenant: string, u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* a file */ } return { status: r.status, json }; };
  const sup = await login('supplier', 'super');
  const made = await call(sup, 'POST', 'platform/tenants', { tenant: 'acme', username: 'boss', password: PW, licence: { level: 'enterprise', maxPeople: 50, maxDevices: 10, term: 'annual' } });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return { store, svc, auth, visits, licence, login, call, sup };
}

test('user types in a client account: owner, system admin, operator, receptionist, system user, support and host each get exactly their part', async t => {
  const w = await world(t), { svc, call, login } = w, boss = await login('acme', 'boss');
  const g = svc.saveGroup('acme', { name: 'Visitors', areaIds: ['lobby'] }); w.visits.setVisitorGroup('acme', g.id);
  svc.addDevice('acme', { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'h', areaId: 'lobby', direction: 'in' });
  const ann = svc.savePerson('acme', { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com', canHost: true, hostPin: '4821', idNumber: '8001015009087' });
  const ben = svc.savePerson('acme', { firstName: 'Ben', lastName: 'Botha', email: 'ben@example.com', canHost: true, hostPin: '1002' });
  const plain = svc.savePerson('acme', { firstName: 'Plain', lastName: 'Staff' });
  const soon = () => ({ purpose: 'Meeting', expectedFrom: new Date(Date.now() - 60_000).toISOString(), expectedTo: new Date(Date.now() + 4 * H).toISOString() });

  // what can be handed out here: the fixed types and the account's own; never the supplier's
  const ty = (await call(boss, 'GET', 'admins/types')).json;
  assert.deepEqual(ty.types.map((x: any) => x.name), ['System admin', 'System operator', 'Receptionist', 'System user', 'System support', 'Security guard', 'Host']);
  assert.deepEqual([ty.iAmOwner, ty.hosts.map((x: any) => x.name)], [true, ['Ann Able', 'Ben Botha']]);
  for (const [u, role, extra] of [['adm2', 'admin'], ['oper', 'operator'], ['desk', 'receptionist'], ['user', 'viewer'], ['supp', 'support'], ['hostann', 'host', { personId: ann.id }]] as const)
    assert.equal((await call(boss, 'POST', 'admins', { username: u, password: PW, role, ...(extra ?? {}) })).status, 201, u);
  for (const [body, status, why] of [[{ role: 'owner' }, 400, /one owner/], [{ role: 'platform-tech' }, 400, /only on the supplier/], [{ role: 'host' }, 400, /choose the person/], [{ role: 'host', personId: plain.id }, 400, /may not host visitors/], [{ role: 'host', personId: ann.id }, 409, /already has a host account/], [{ role: 'nope' }, 400, /unknown user type/]] as const) {
    const r = await call(boss, 'POST', 'admins', { username: 'x' + Math.random().toString(36).slice(2, 8), password: PW, ...body }); assert.equal(r.status, status, JSON.stringify(body)); assert.match(r.json.error, why);
  }
  const tok: Record<string, string> = {}; for (const u of ['adm2', 'oper', 'desk', 'user', 'supp', 'hostann']) tok[u] = await login('acme', u);
  const me = async (u: string) => (await call(u === 'boss' ? boss : tok[u], 'GET', 'me')).json;
  assert.deepEqual(await Promise.all(['boss', 'adm2', 'oper', 'desk', 'user', 'supp', 'hostann'].map(async u => (await me(u)).typeLabel)), ['Tenant (account owner)', 'System admin', 'System operator', 'Receptionist', 'System user', 'System support', 'Host']);
  assert.deepEqual([(await me('boss')).owner, (await me('adm2')).owner, (await me('hostann')).host, (await me('desk')).platform], [true, undefined, { personId: ann.id }, undefined]);
  const list = (await call(boss, 'GET', 'admins')).json as any[];
  assert.deepEqual(list.map(a => [a.username, a.type, a.typeLabel, a.owner ?? false, a.personName ?? '']).sort(), [['adm2', 'admin', 'System admin', false, ''], ['boss', 'owner', 'Tenant (account owner)', true, ''], ['desk', 'receptionist', 'Receptionist', false, ''], ['hostann', 'host', 'Host', false, 'Ann Able'], ['oper', 'operator', 'System operator', false, ''], ['supp', 'support', 'System support', false, ''], ['user', 'viewer', 'System user', false, '']]);
  const st = async (u: string, m: string, p: string, body?: any) => (await call(tok[u], m, p, body)).status;

  // system operator: day-to-day work, no user accounts or settings
  assert.deepEqual([await st('oper', 'POST', 'people', { firstName: 'New', lastName: 'Person' }), await st('oper', 'GET', 'admins'), await st('oper', 'GET', 'ai')], [201, 403, 403]);
  // receptionist: visitors and looking people up, nothing else
  const v1 = await call(tok.desk, 'POST', 'visits', { firstName: 'Vic', lastName: 'Visitor', hostPin: '1002', ...soon() }); assert.equal(v1.status, 201);
  assert.deepEqual([await st('desk', 'POST', `visits/${v1.json.visit.id}/checkin`, {}), await st('desk', 'GET', 'visits'), await st('desk', 'GET', 'people'), await st('desk', 'GET', 'dashboard')], [200, 200, 200, 200]);
  assert.deepEqual([await st('desk', 'POST', 'people', { firstName: 'X', lastName: 'Y' }), await st('desk', 'PATCH', 'people/' + ann.id, { company: 'x' }), await st('desk', 'GET', 'events'), await st('desk', 'GET', 'reports/onsite'), await st('desk', 'GET', 'sync'), await st('desk', 'GET', 'admins'), await st('desk', 'POST', 'devices', { name: 'x', vendor: 'simulator', host: 'h9' })], [403, 403, 403, 403, 403, 403, 403]);
  // system user: sees everything, runs and downloads reports, changes nothing
  assert.deepEqual([await st('user', 'GET', 'reports/onsite'), await st('user', 'GET', 'reports/transactions?format=csv'), await st('user', 'GET', 'reports/transactions?format=xlsx'), await st('user', 'GET', 'reports/transactions?format=pdf'), await st('user', 'GET', 'events'), await st('user', 'GET', 'visits')], [200, 200, 200, 200, 200, 200]);
  assert.deepEqual([await st('user', 'GET', 'reports/masterfile'), await st('user', 'POST', 'report-schedules', {}), await st('user', 'POST', 'people', { firstName: 'X', lastName: 'Y' }), await st('user', 'POST', 'visits', { firstName: 'V', lastName: 'W', hostPin: '1002', ...soon() }), await st('user', 'GET', 'admins')], [403, 403, 403, 403, 403]);
  assert.equal(JSON.stringify((await call(tok.user, 'GET', 'people')).json).includes('8001015009087'), false, 'ID numbers stay masked');
  assert.ok(JSON.stringify((await call(tok.user, 'GET', 'people')).json).includes('Able'));
  // system support: the equipment, not the people
  assert.deepEqual([await st('supp', 'GET', 'events'), await st('supp', 'GET', 'sync/status'), await st('supp', 'POST', 'sync/run', {}), await st('supp', 'PATCH', 'devices/gate', { name: 'Main gate' }), await st('supp', 'GET', 'devices'), await st('supp', 'GET', 'dashboard')], [200, 200, 200, 200, 200, 200]);
  assert.deepEqual([await st('supp', 'DELETE', 'devices/gate'), await st('oper', 'PATCH', 'devices/gate', { name: 'x' })], [403, 403], 'removing a terminal stays with admins; an operator still cannot change one');
  assert.deepEqual([await st('supp', 'GET', 'people/' + ann.id), await st('supp', 'GET', 'visits'), await st('supp', 'GET', 'reports/onsite'), await st('supp', 'POST', 'people', { firstName: 'X', lastName: 'Y' }), await st('supp', 'GET', 'admins')], [403, 403, 403, 403, 403]);

  // host: their own visitors and nothing else
  const mine = await call(tok.hostann, 'POST', 'visits', { firstName: 'Val', lastName: 'Guest', hostPersonId: ben.id, hostPin: '1002', ...soon() });
  assert.deepEqual([mine.status, mine.json.visit.hostName], [201, 'Ann Able'], 'always booked for themselves, whatever was sent');
  assert.deepEqual(((await call(tok.hostann, 'GET', 'visits')).json as any[]).map(v => v.visitorName), ['Val Guest'], 'not Ben\'s visitor');
  assert.deepEqual(((await call(tok.hostann, 'GET', 'visits/hosts')).json as any[]).map(h => h.name), ['Ann Able']);
  assert.deepEqual([await st('hostann', 'POST', `visits/${v1.json.visit.id}/cancel`), await st('hostann', 'POST', `visits/${mine.json.visit.id}/checkin`, {}), await st('hostann', 'POST', `visits/${mine.json.visit.id}/checkout`), await st('hostann', 'GET', 'people'), await st('hostann', 'GET', 'people/' + ann.id), await st('hostann', 'GET', 'notifications'), await st('hostann', 'GET', 'blacklist'), await st('hostann', 'GET', 'dashboard'), await st('hostann', 'GET', 'devices'), await st('hostann', 'GET', 'events'), await st('hostann', 'POST', 'visits/verify', { token: 'x' })],
    [404, 403, 403, 403, 403, 403, 403, 403, 403, 403, 403]);
  assert.equal(await st('hostann', 'POST', `visits/${mine.json.visit.id}/cancel`), 200, 'may cancel a visit of their own that has not started');
  assert.equal(await st('hostann', 'GET', 'me'), 200);
  svc.savePerson('acme', { ...ann, canHost: false });                 // the right to host is taken away on People: the account opens nothing
  assert.deepEqual([await st('hostann', 'GET', 'visits'), await st('hostann', 'POST', 'visits', { firstName: 'A', lastName: 'B', ...soon() })], [403, 403]);

  // the account owner: one, and nobody else can remove or change that account
  for (const r of [await call(tok.adm2, 'DELETE', 'admins/boss'), await call(tok.adm2, 'POST', 'admins/boss/role', { role: 'viewer' })]) { assert.equal(r.status, 403); assert.match(r.json.error, /boss is the account owner/); }
  assert.equal((await call(tok.adm2, 'POST', 'admins/oper/owner')).status, 403, 'only the owner hands the account on');
  assert.equal((await call(boss, 'POST', 'admins/oper/owner')).status, 400, 'and only to a system admin');
  assert.equal((await call(tok.adm2, 'POST', 'admins/oper/role', { role: 'support' })).status, 200, 'a system admin manages everyone else');
  assert.equal((await call(tok.adm2, 'DELETE', 'admins/supp')).status, 200);
  assert.equal((await call(boss, 'POST', 'admins/adm2/owner')).status, 200);
  assert.deepEqual([(await me('adm2')).owner, (await me('boss')).owner, (await me('boss')).typeLabel], [true, undefined, 'System admin']);
  assert.equal((await call(boss, 'DELETE', 'admins/adm2')).status, 403); assert.equal((await call(tok.adm2, 'DELETE', 'admins/boss')).status, 200);
  assert.ok((w.store.auditLog('acme') as any[]).some(a => a.action === 'admin.owner' && a.detail.includes('"to":"adm2"')));

  // the account's own user types still work beside the fixed ones, and cannot take their names
  const own = await call(tok.adm2, 'POST', 'roles', { name: 'Night security', base: 'viewer', access: { events: 'v', dashboard: 'v' } }); assert.equal(own.status, 200);
  assert.equal((await call(tok.adm2, 'POST', 'admins', { username: 'night', password: PW, role: own.json.id })).status, 201);
  const night = await login('acme', 'night'); assert.deepEqual([(await call(night, 'GET', 'me')).json.typeLabel, (await call(night, 'GET', 'events')).status, (await call(night, 'GET', 'reports/onsite')).status], ['Night security', 200, 403]);
  for (const name of ['Receptionist', 'system user', 'Host', 'Platform owner']) assert.equal((await call(tok.adm2, 'POST', 'roles', { name, base: 'viewer', access: { events: 'v' } })).status, 400, name);
  assert.ok((await call(tok.adm2, 'GET', 'admins/types')).json.types.some((x: any) => x.name === 'Night security' && x.kind === 'custom'));
});

test('an account without a marked owner: the first system admin created is the owner', async t => {
  const keyed = new Store(':memory:', 'a-secret-key-of-enough-length-123'); keyed.setSetting('acme', 'x', '1');
  assert.deepEqual(keyed.allTenants(), ['acme'], 'the server\'s own key marker is not listed as a client');
  const store = new Store(), auth = new AuthService(store);
  await auth.createAdmin('old', 'first', PW, 'admin'); await new Promise(r => setTimeout(r, 5)); await auth.createAdmin('old', 'second', PW, 'admin'); await auth.createAdmin('old', 'ops', PW, 'operator');
  assert.equal(auth.ownerOf('old'), 'first');
  const p = async (u: string) => auth.authenticate((await auth.login('old', u, PW)).token)!;
  assert.deepEqual([(await p('first')).owner, (await p('second')).owner, (await p('ops')).owner], [true, undefined, undefined]);
  assert.throws(() => auth.removeAdmin({ tenant: 'old', username: 'second', role: 'admin' }, 'first'), /first is the account owner/);
  assert.equal(auth.ownerOf('nobody-here'), undefined);
});

test('platform user types: the owner does everything, the administrator manages clients and licences, the technician sees everything and changes nothing', async t => {
  const w = await world(t), { call, login, sup, svc } = w;
  svc.savePerson('acme', { firstName: 'Cara', lastName: 'Client', idNumber: '8001015009087' });
  // the supplier's existing admin is a platform owner, and only an owner hands out platform types
  const meSup = (await call(sup, 'GET', 'me')).json; assert.deepEqual([meSup.platform, meSup.typeLabel, meSup.superAdmin], ['owner', 'Platform owner', true]);
  assert.deepEqual((await call(sup, 'GET', 'admins/types')).json.types.filter((x: any) => x.kind === 'platform').map((x: any) => x.name), ['Platform owner', 'Platform administrator', 'Platform technician']);
  for (const [u, role] of [['padmin', 'platform-admin'], ['ptech', 'platform-tech'], ['own2', 'platform-owner'], ['clerk', 'operator']]) assert.equal((await call(sup, 'POST', 'admins', { username: u, password: PW, role })).status, 201, u);
  const padmin = await login('supplier', 'padmin'), ptech = await login('supplier', 'ptech'), clerk = await login('supplier', 'clerk');
  assert.deepEqual(((await call(sup, 'GET', 'admins')).json as any[]).map(a => [a.username, a.typeLabel]).sort(), [['clerk', 'System operator'], ['own2', 'Platform owner'], ['padmin', 'Platform administrator'], ['ptech', 'Platform technician'], ['super', 'Platform owner']]);

  // technician: every screen and setting, on the platform side, look only
  const meT = (await call(ptech, 'GET', 'me')).json; assert.deepEqual([meT.platform, meT.readOnly, meT.typeLabel, meT.role], ['tech', true, 'Platform technician', 'admin']);
  assert.equal(w.store.getAdmin('supplier', 'ptech').role, 'viewer', 'stored as a viewer, so nothing that goes by the stored rank lets a technician change things');
  const seen = await call(ptech, 'GET', 'platform/tenants'); assert.equal(seen.status, 200);
  assert.deepEqual([seen.json.myPlatformType, seen.json.tenants.map((x: any) => x.tenant), seen.json.tenants[0].tech.owner, seen.json.tenants[0].tech.accounts, seen.json.tenants[0].tech.mailServer, seen.json.tenants[0].tech.aiSwitchedOn], ['tech', ['acme'], 'boss', 1, false, false]);
  assert.ok(seen.json.levels && !JSON.stringify(seen.json).includes('Cara'), 'the level table is visible; nothing personal from a client is');
  for (const p of ['admins', 'admins/types', 'audit', 'ai', 'roles', 'people', 'file-naming', 'branding']) assert.equal((await call(ptech, 'GET', p)).status, 200, p + ': settings included');
  for (const [m, p, body] of [['POST', 'platform/tenants', { tenant: 'newco', username: 'boss', password: PW, licence: { level: 'basic' } }], ['POST', 'platform/tenants/acme/renew', {}], ['POST', 'platform/tenants/acme/licence', { level: 'basic' }], ['POST', 'platform/levels', {}],
    ['POST', 'people', { firstName: 'X', lastName: 'Y' }], ['POST', 'admins', { username: 'sneaky', password: PW, role: 'admin' }], ['DELETE', 'admins/clerk', undefined], ['POST', 'ai', { enabled: true }], ['POST', 'file-naming', { heading: 'x' }], ['POST', 'branding', { name: 'x' }]] as const) {
    const r = await call(ptech, m, p, body); assert.equal(r.status, 403, `${m} ${p}`); assert.match(r.json.error, /can see everything but cannot change anything/);
  }
  assert.equal((await call(ptech, 'POST', 'me/password', { oldPassword: 'wrong', newPassword: 'x' })).status, 403, 'their own password is theirs to change (refused here for the wrong old one, not for being look-only)');
  assert.equal(w.svc.store.allTenants().includes('newco'), false);

  // administrator: clients and licences, not the level table, not platform accounts
  const meA = (await call(padmin, 'GET', 'me')).json; assert.deepEqual([meA.platform, meA.readOnly, meA.typeLabel], ['admin', undefined, 'Platform administrator']);
  assert.equal((await call(padmin, 'POST', 'platform/tenants', { tenant: 'newco', username: 'owner1', password: PW, licence: { level: 'standard', maxPeople: 10, maxDevices: 2, term: 'monthly' } })).status, 201);
  assert.equal((await call(padmin, 'POST', 'platform/tenants/newco/renew', {})).status, 200); assert.equal((await call(padmin, 'POST', 'platform/tenants/newco/licence', { level: 'enterprise', maxPeople: 20, maxDevices: 2, term: 'monthly' })).status, 200);
  const lv = await call(padmin, 'POST', 'platform/levels', { basic: [], standard: ['tna'], enterprise: ['tna', 'visitors'] }); assert.equal(lv.status, 403); assert.match(lv.json.error, /only a platform owner changes what each level contains/);
  for (const r of [await call(padmin, 'POST', 'admins', { username: 'tech2', password: PW, role: 'platform-tech' }), await call(padmin, 'POST', 'admins', { username: 'adm22', password: PW, role: 'admin' }), await call(padmin, 'DELETE', 'admins/ptech'), await call(padmin, 'POST', 'admins/ptech/role', { role: 'operator' }), await call(padmin, 'DELETE', 'admins/super'), await call(padmin, 'POST', 'admins/clerk/role', { role: 'platform-owner' })]) { assert.equal(r.status, 403); assert.match(r.json.error, /only a platform owner manages platform user accounts/); }
  assert.equal((await call(padmin, 'POST', 'admins/clerk/role', { role: 'viewer' })).status, 200, 'ordinary accounts on the supplier\'s side are theirs to manage');
  assert.equal((await login('newco', 'owner1')).length > 10 && (await call(await login('newco', 'owner1'), 'GET', 'me')).json.owner, true, 'a new client\'s first account owns it');
  // someone who is not platform staff gets nowhere near it
  assert.deepEqual([(await call(clerk, 'GET', 'platform/tenants')).status, (await call(await login('acme', 'boss'), 'GET', 'platform/tenants')).status, (await call(await login('acme', 'boss'), 'GET', 'me')).json.platform], [403, 403, undefined]);

  // owner: the level table and platform accounts
  assert.equal((await call(sup, 'POST', 'platform/levels', { basic: [], standard: ['tna'], enterprise: ['tna', 'visitors'] })).status, 200);
  assert.equal((await call(sup, 'POST', 'admins/ptech/role', { role: 'platform-admin' })).status, 200); assert.equal((await call(ptech, 'GET', 'me')).json.platform, 'admin', 'a change of type applies at once');
  assert.equal((await call(sup, 'DELETE', 'admins/own2')).status, 200); assert.equal((await call(sup, 'DELETE', 'admins/padmin')).status, 200);
});
