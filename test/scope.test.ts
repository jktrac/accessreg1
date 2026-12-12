import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { TnaService } from '../src/tna.ts';
import { VisitService } from '../src/visits.ts';
import { RoleService, AREAS } from '../src/roles.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9';
let seq = 0;

// Two branches. Cape Town: area "cpt" (two readers). Durban: area "dbn", behind the site agent "durban", plus a store room "dbn-store".
test('a role limited to a site or area sees only its terminals, their events and its people, everywhere', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), roles = new RoleService(store), tna = new TnaService(svc);
  const visits = new VisitService(svc, 'a-secret-key-of-enough-length');
  svc.addDevice(T, { id: 'cptIn', name: 'CPT In', vendor: 'simulator', host: 'h', areaId: 'cpt', direction: 'in' });
  svc.addDevice(T, { id: 'cptOut', name: 'CPT Out', vendor: 'simulator', host: 'h', areaId: 'cpt', direction: 'out' });
  svc.addDevice(T, { id: 'dbnIn', name: 'DBN In', vendor: 'simulator', host: 'h', areaId: 'dbn', direction: 'in', siteId: 'durban' });
  svc.addDevice(T, { id: 'dbnStore', name: 'DBN Store', vendor: 'simulator', host: 'h', areaId: 'dbn-store', direction: 'in', siteId: 'durban' });
  const gC = svc.saveGroup(T, { name: 'Cape Town staff', areaIds: ['cpt'] }), gD = svc.saveGroup(T, { name: 'Durban staff', areaIds: ['dbn'] });
  const gAll = svc.saveGroup(T, { name: 'Managers (all branches)', areaIds: ['cpt', 'dbn', 'dbn-store'] }), gV = svc.saveGroup(T, { name: 'Visitors', areaIds: ['cpt', 'dbn'] });
  visits.setVisitorGroup(T, gV.id);
  const shift = tna.saveShift(T, { name: 'Day', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 5, graceEarlyMinutes: 5 });
  const person = (first: string, groups: string[], extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'Test', accessGroupIds: groups, tna: true, shiftId: shift.id, email: first.toLowerCase() + '@example.co.za', canHost: true, ...extra });
  const cara = person('Cara', [gC.id], { department: 'Sales', idNumber: '8001015009087' }), dan = person('Dan', [gD.id], { department: 'Stores' }), mo = person('Mo', [gAll.id], { department: 'Management' });
  const ev = (dev: string, p: { id: string } | undefined, minsAgo: number, type: any = 'access_granted') => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: new Date(Date.now() - minsAgo * 60_000).toISOString(), type, userId: p?.id, credentialType: 'card' });
  ev('cptIn', cara, 50); ev('dbnIn', dan, 40); ev('dbnIn', mo, 30); ev('cptIn', undefined, 20, 'access_denied'); ev('dbnStore', undefined, 10, 'access_denied');
  await auth.createAdmin(T, 'boss', PW, 'admin');
  const server = createApi(svc, { auth, visits, reports: new ReportService(store), tna }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), full = Object.fromEntries(Object.keys(AREAS).map(k => [k, 'edit']));
  const names = (rows: any[]) => rows.map(r => r.name ?? r.firstName ?? r.person ?? r.device).sort();

  // roles: one limited by area, one by site; unknown sites and areas are refused
  const opt = (await call(boss, 'GET', 'roles')).json; assert.deepEqual([opt.scopeSites, opt.scopeAreas], [['durban'], ['cpt', 'dbn', 'dbn-store']]);
  assert.match((await call(boss, 'POST', 'roles', { name: 'Try', base: 'operator', access: full, areas: ['nowhere'] })).json.error, /no terminal is set to the area "nowhere"/);
  assert.match((await call(boss, 'POST', 'roles', { name: 'Try', base: 'operator', access: full, sites: ['mars'] })).json.error, /site "mars"/);
  const rC = (await call(boss, 'POST', 'roles', { name: 'CPT branch', base: 'operator', access: full, areas: ['cpt'] })).json;
  const rD = (await call(boss, 'POST', 'roles', { name: 'DBN branch', base: 'operator', access: full, sites: ['durban'] })).json;
  await call(boss, 'POST', 'admins', { username: 'cpt', password: PW, role: rC.id }); await call(boss, 'POST', 'admins', { username: 'dbn', password: PW, role: rD.id });
  const c = await login('cpt'), d = await login('dbn');
  assert.deepEqual((await call(c, 'GET', 'me')).json.scope, { sites: [], areas: ['cpt'] });

  // terminals
  assert.deepEqual(names((await call(c, 'GET', 'devices')).json), ['CPT In', 'CPT Out']);
  assert.deepEqual(names((await call(d, 'GET', 'devices')).json), ['DBN In', 'DBN Store'], 'a site brings all its terminals, whatever their area');
  assert.deepEqual((await call(c, 'GET', 'devices/areas')).json.map((x: any) => x.id), ['cptIn', 'cptOut']);
  assert.deepEqual([(await call(c, 'POST', 'devices/dbnIn/open', {})).status, (await call(c, 'POST', 'devices/cptIn/open', {})).status], [404, 200], 'cannot open another branch\'s door');
  assert.equal((await call(c, 'GET', 'devices/dbnIn/users')).status, 404); assert.equal((await call(c, 'GET', 'devices/dbnIn/scans')).status, 404);

  // people: those whose groups cover the role's areas (Mo covers both branches)
  assert.deepEqual(names((await call(c, 'GET', 'people')).json), ['Cara', 'Mo']); assert.deepEqual(names((await call(d, 'GET', 'people')).json), ['Dan', 'Mo']);
  assert.equal((await call(c, 'GET', `people/${dan.id}/credentials`)).status, 404); assert.equal((await call(c, 'PATCH', `people/${dan.id}`, { status: 'suspended' })).status, 404);
  assert.equal((await call(c, 'POST', `people/${dan.id}/pin`, {})).status, 404);
  assert.equal((await call(c, 'POST', `people/${cara.id}/face-capture`, { deviceId: 'dbnIn' })).status, 404, 'a terminal named in the request body is checked too');
  // groups: only those touching the role's areas; only those wholly inside may be handed out
  assert.deepEqual((await call(c, 'GET', 'groups')).json.map((g: any) => [g.name, g.assignable]).sort(), [['Cape Town staff', true], ['Managers (all branches)', false], ['Visitors', false]]);
  assert.match((await call(c, 'POST', 'people', { firstName: 'New', lastName: 'Hire' })).json.error, /at least one access group/);
  assert.match((await call(c, 'POST', 'people', { firstName: 'New', lastName: 'Hire', accessGroupIds: [gD.id] })).json.error, /cannot give the access group "Durban staff"/);
  assert.match((await call(c, 'POST', 'people', { firstName: 'New', lastName: 'Hire', accessGroupIds: [gC.id, gAll.id] })).json.error, /cannot give the access group "Managers \(all branches\)"/);
  const hire = await call(c, 'POST', 'people', { firstName: 'Nia', lastName: 'Hire', accessGroupIds: [gC.id] }); assert.equal(hire.status, 201);
  assert.match((await call(c, 'PATCH', `people/${mo.id}`, { accessGroupIds: [] })).json.error, /cannot take away the access group "Managers \(all branches\)"/);
  assert.equal((await call(c, 'PATCH', `people/${mo.id}`, { accessGroupIds: [gAll.id, gC.id], department: 'Exec' })).status, 200, 'may add its own group to someone it can see');
  // someone with a Durban-only group as well: Cape Town edits them without seeing or losing that group
  svc.savePerson(T, { ...store.getPerson(T, cara.id)!, accessGroupIds: [gC.id, gD.id] });
  assert.equal((await call(c, 'PATCH', `people/${cara.id}`, { accessGroupIds: [gC.id], phone: '0821234567' })).status, 200);
  assert.deepEqual(store.getPerson(T, cara.id)!.accessGroupIds.sort(), [gC.id, gD.id].sort(), 'the group for the other branch is kept');
  assert.match((await call(c, 'DELETE', `people/${cara.id}`)).json.error, /also has access outside your areas/);
  assert.equal((await call(c, 'DELETE', `people/${hire.json.id}`)).status, 200, 'someone wholly inside the role\'s areas can be deleted');
  svc.savePerson(T, { ...store.getPerson(T, cara.id)!, accessGroupIds: [gC.id] });

  // events and dashboard
  const evC = (await call(c, 'GET', 'events')).json; assert.deepEqual([...new Set(evC.map((e: any) => e.deviceId))].sort(), ['cptIn']); assert.equal(evC.length, 2);
  const dashC = (await call(c, 'GET', 'dashboard')).json, dashD = (await call(d, 'GET', 'dashboard')).json, dashB = (await call(boss, 'GET', 'dashboard')).json;
  assert.deepEqual([dashC.onSite.total, dashD.onSite.total, dashB.onSite.total], [1, 2, 3]);
  assert.deepEqual([names(dashC.people), dashC.devices.total, dashC.last24, dashC.refusals.length], [['Cara Test'], 2, { granted: 1, denied: 1, passback: 0 }, 1]);
  assert.deepEqual(dashC.areas.map((x: any) => x.area), ['cpt']); assert.ok(!JSON.stringify(dashC).includes('Dan') && !JSON.stringify(dashC).includes('DBN'));

  // reports, including time & attendance, and a filter that names something outside
  assert.deepEqual(names((await call(c, 'GET', 'reports/onsite')).json.rows), ['Cara Test']);
  assert.deepEqual(names((await call(c, 'GET', 'reports/devices')).json.rows), ['CPT In', 'CPT Out']);
  assert.deepEqual([...new Set((await call(d, 'GET', 'reports/transactions')).json.rows.map((r: any) => r.device))].sort(), ['DBN In', 'DBN Store']);
  assert.deepEqual(names((await call(c, 'GET', 'reports/inactivity?days=1')).json.rows), [], 'Dan is not listed as inactive at Cape Town: he is not theirs');
  assert.deepEqual([(await call(c, 'GET', 'reports/transactions?deviceId=dbnIn')).status, (await call(c, 'GET', `reports/transactions?userId=${dan.id}`)).status], [404, 404]);
  assert.deepEqual((await call(c, 'GET', 'reports/options')).json.departments, ['Exec', 'Sales']);
  assert.deepEqual([...new Set((await call(c, 'GET', 'reports/tna.timesheet')).json.rows.map((r: any) => r.name))].sort(), ['Cara Test', 'Mo Test']);
  assert.deepEqual([...new Set((await call(c, 'GET', 'tna/timesheet')).json.rows.map((r: any) => r.name))].sort(), ['Cara Test', 'Mo Test']);
  assert.deepEqual((await call(c, 'GET', 'tna/summary')).json.rows.map((r: any) => r.name).sort(), ['Cara Test', 'Mo Test']);
  assert.equal((await call(c, 'GET', `tna/timesheet?personId=${dan.id}`)).status, 404);
  const pdf = await fetch(url + 'reports/transactions?format=csv', { headers: { authorization: 'Bearer ' + c } }); assert.ok(!(await pdf.text()).includes('DBN'), 'exports are limited too');

  // visitors: by host
  const soon = { expectedFrom: new Date(Date.now() - 60_000).toISOString(), expectedTo: new Date(Date.now() + 3600_000).toISOString(), purpose: 'Meeting' };
  const vD = visits.invite(T, { firstName: 'Vee', lastName: 'Durban', hostPersonId: dan.id, ...soon }, 'ops');
  assert.equal((await call(c, 'POST', 'visits', { firstName: 'Val', lastName: 'Cape', hostPersonId: dan.id, ...soon })).status, 404, 'cannot book a visitor for a host at another branch');
  const vC = await call(c, 'POST', 'visits', { firstName: 'Val', lastName: 'Cape', hostPersonId: cara.id, ...soon }); assert.equal(vC.status, 201);
  assert.deepEqual((await call(c, 'GET', 'visits')).json.map((v: any) => v.visitorName), ['Val Cape']); assert.deepEqual((await call(d, 'GET', 'visits')).json.map((v: any) => v.visitorName), ['Vee Durban']);
  assert.equal((await call(c, 'POST', `visits/${vD.visit.id}/checkin`, {})).status, 404); assert.equal((await call(c, 'POST', `visits/${vC.json.visit.id}/checkin`, {})).status, 200);
  assert.ok((await call(c, 'GET', 'notifications')).json.every((n: any) => !/Durban/.test(n.message)));
  assert.deepEqual([(await call(c, 'GET', 'dashboard')).json.visitors.checkedIn, (await call(d, 'GET', 'dashboard')).json.visitors.checkedIn], [1, 0]);

  // sync status; and the limit follows the role when it changes
  assert.equal((await call(c, 'GET', 'sync/status')).status, 200);
  await call(boss, 'POST', 'roles', { ...rC, areas: ['dbn-store'] });
  assert.deepEqual(names((await call(c, 'GET', 'devices')).json), ['DBN Store']); assert.deepEqual(names((await call(c, 'GET', 'people')).json), ['Mo']);
  await call(boss, 'POST', 'roles', { ...rC, areas: [], sites: [] });
  assert.equal((await call(c, 'GET', 'devices')).json.length, 4, 'no sites or areas ticked: the whole tenant'); assert.equal((await call(c, 'GET', 'me')).json.scope, undefined);
  // an admin and the built-in roles are never limited
  assert.equal((await call(boss, 'GET', 'people')).json.length, 5); assert.equal((await call(boss, 'GET', 'events')).json.length, 5);
});
