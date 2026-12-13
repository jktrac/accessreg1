import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { AlarmService } from '../src/alarms.ts';
import { TnaService } from '../src/tna.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9';
async function setup(t: any) {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store), alarms = new AlarmService(svc), tna = new TnaService(svc);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'viewer1', PW, 'viewer'); await auth.createAdmin(T, 'guard1', PW, 'guard');
  const server = createApi(svc, { auth, reports, alarms, tna, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  return { store, svc, login, call, tna };
}

test('each user keeps their own view: dashboard order and last filters, whatever their rights, and nobody else\'s', async t => {
  const { login, call } = await setup(t), boss = await login('boss'), viewer = await login('viewer1');
  assert.deepEqual((await call(boss, 'GET', 'prefs')).json, {});
  const saved = await call(viewer, 'PUT', 'prefs', { dash: { order: ['alarms', 'onsite'], hidden: ['sync'] }, events: { type: 'access_denied' }, somethingElse: { x: 1 } });   // a view-only user may still keep their own view
  assert.deepEqual([saved.status, saved.json], [200, { dash: { order: ['alarms', 'onsite'], hidden: ['sync'] }, events: { type: 'access_denied' } }]);
  assert.deepEqual((await call(viewer, 'PUT', 'prefs', { reports: { kind: 'tna.late' } })).json.dash.hidden, ['sync'], 'one part saved leaves the others');
  assert.deepEqual((await call(viewer, 'PUT', 'prefs', { events: null })).json.events, undefined); assert.deepEqual((await call(boss, 'GET', 'prefs')).json, {}, 'each user\'s own');
  assert.equal((await call(viewer, 'PUT', 'prefs', { dash: { order: Array(4000).fill('a-very-long-name') } })).status, 413);
  const again = await login('viewer1'); assert.deepEqual((await call(again, 'GET', 'prefs')).json.reports, { kind: 'tna.late' }, 'it is there at the next sign-in');
});

test('events can be narrowed by area, direction, method, person type, department, company and reason; the dashboard has the day hour by hour', async t => {
  const { svc, login, call } = await setup(t), boss = await login('boss');
  svc.addDevice(T, { id: 'gate-in', name: 'Gate in', vendor: 'simulator', host: 'x', areaId: 'Site', direction: 'in' }); svc.addDevice(T, { id: 'gate-out', name: 'Gate out', vendor: 'simulator', host: 'x', areaId: 'Site', direction: 'out' }); svc.addDevice(T, { id: 'lab', name: 'Lab', vendor: 'simulator', host: 'x', areaId: 'Lab', direction: 'in' });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', department: 'Finance', company: 'Acme' } as any), bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker', kind: 'contractor', department: 'Stores', company: 'FixIt' } as any);
  const now = Date.now(); let n = 0; const ev = (dev: string, mins: number, type: string, who: any, extra: object = {}) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++n), time: new Date(now - mins * 60_000).toISOString(), type, userId: who?.id, credentialType: 'card', ...extra } as any);
  ev('gate-in', 200, 'access_granted', ann); ev('lab', 190, 'access_granted', ann, { credentialType: 'pin' }); ev('gate-out', 30, 'access_granted', ann); ev('gate-in', 100, 'access_granted', bob); ev('lab', 90, 'access_denied', bob, { reason: 'outside schedule or group' });
  ev('gate-in', 80, 'access_denied', undefined, { reason: 'unknown card', cardNumber: '7001234' }); ev('gate-in', 70, 'access_denied', undefined, { reason: 'unknown card', cardNumber: '7005678' }); ev('lab', 20, 'door_forced', undefined);
  const count = async (q: string) => (await call(boss, 'GET', 'events?paged=1&' + q)).json.total;
  assert.deepEqual([await count(''), await count('areaId=Lab'), await count('areaId=Site&direction=in'), await count('direction=out'), await count('method=pin'), await count('kind=contractor'), await count('department=Finance'), await count('company=FixIt&type=access_denied'),
    await count('reason=unknown'), await count('reason=UNKNOWN%20card'), await count('reason=100%25'), await count('department=Nowhere'), await count('person=ann&areaId=Lab')], [8, 3, 4, 1, 1, 2, 3, 1, 2, 2, 0, 0, 1]);
  const d = (await call(boss, 'GET', 'dashboard')).json;
  assert.equal(d.hours.length, 24); assert.deepEqual([d.hours.reduce((s: number, x: any) => s + x.in, 0), d.hours.reduce((s: number, x: any) => s + x.out, 0), d.hours.reduce((s: number, x: any) => s + x.refused, 0)], [3, 1, 3]);
  assert.deepEqual(d.reasons, [{ reason: 'unknown card', n: 2 }, { reason: 'outside schedule or group', n: 1 }]); assert.deepEqual([d.alarms.open, d.alarms.new, d.alarms.byType, d.alarms.latest[0].device], [1, 1, [{ what: 'Door forced open', n: 1 }], 'Lab']);
  assert.deepEqual([d.movements.length, d.refusals.length], [4, 3]);
});

test('the dashboard\'s attendance today: who is in on time, late, not in, due later and on leave', async t => {
  const { svc, login, call, tna } = await setup(t), boss = await login('boss'), off = 120, now = Date.now(), local = new Date(now + off * 60_000), nowMin = local.getUTCHours() * 60 + local.getUTCMinutes(), date = local.toISOString().slice(0, 10);
  if (nowMin < 150 || nowMin > 1320) return t.skip('too close to midnight at the site for shifts around the present moment');
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, ALL = [0, 1, 2, 3, 4, 5, 6];
  const started = tna.saveShift(T, { name: 'Started', start: hhmm(nowMin - 120), end: hhmm(nowMin + 60), days: ALL, breakMinutes: 0, graceLateMinutes: 5, graceEarlyMinutes: 5 } as any), later = tna.saveShift(T, { name: 'Later', start: hhmm(nowMin + 60), end: hhmm(nowMin + 100), days: ALL, breakMinutes: 0, graceLateMinutes: 5, graceEarlyMinutes: 5 } as any);
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'x', areaId: 'Site', direction: 'in' });
  const mk = (first: string, shiftId: string | undefined, extra: object = {}) => svc.savePerson(T, { firstName: first, lastName: 'Test', tna: true, shiftId, ...extra } as any);
  const early = mk('Early', started.id), late = mk('Late', started.id), missing = mk('Missing', started.id), soon = mk('Soon', later.id), away = mk('Away', started.id, { suspensions: [{ id: 'l1', from: date, to: date, reason: 'Annual leave' }] }); mk('NoShift', undefined); mk('NotTna', started.id, { tna: false });
  let n = 0; const punch = (p: any, minsAgo: number) => svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: String(++n), time: new Date(now - minsAgo * 60_000).toISOString(), type: 'access_granted', userId: p.id } as any);
  punch(early, 125); punch(late, 60); void missing; void soon; void away;
  const a = (await call(boss, 'GET', 'dashboard')).json.attendance, state = (name: string) => a.list.find((x: any) => x.name === name + ' Test')?.state;
  assert.deepEqual([a.scheduled, a.ontime, a.late, a.notin, a.later, a.leave], [4, 1, 1, 1, 1, 1]);
  assert.deepEqual([state('Early'), state('Late'), state('Missing'), state('Soon'), state('Away'), state('NoShift'), state('NotTna')], ['ontime', 'late', 'notin', 'later', 'leave', undefined, undefined]);
  assert.equal(a.list.find((x: any) => x.name === 'Late Test').lateMin, 60);
});
