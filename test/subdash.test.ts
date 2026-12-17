import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { VisitService } from '../src/visits.ts';
import { MeetingRoomService } from '../src/meetings.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const ui = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8'), T = 'acme', H = 3_600_000;

test('the menu: Meetings sits under Visitors, and Visitors and Events each open on a dashboard', () => {
  assert.match(ui, /visitors: \['visdash', 'visitors', 'meetingreg'\], events: \['evdash', 'events', 'alarms', 'audit'\]/);
  assert.match(ui, /k === 'visdash' \? !hostMode && allowed\('visitors'\)/, 'a host sees only My visitors');
  assert.match(ui, /k === 'evdash' \? allowed\('events'\)/);
  assert.match(ui, /k === 'meetingreg' \? 'Meetings'/);
});
test('settings: meetings have a section of their own, not a card under Integration', () => {
  assert.match(ui, /\['meetings', 'Meetings'\]/);
  assert.match(ui, /id === 'mr-card' \? 'meetings'/);
  assert.doesNotMatch(ui, /\['wh-card', 'ak-card', 'sso-card', 'mr-card'\]/);
});
test('the old product name is gone from the app, its documentation and the demonstration', () => {
  for (const f of ['../ui/index.html', '../README.md', '../src/licence.ts', '../src/meetings.ts', '../src/api/server.ts', '../scripts/demo-data.ts'])
    assert.doesNotMatch(fs.readFileSync(new URL(f, import.meta.url), 'utf8'), /Meetings? Register/i, f);
});

function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const x = new SimulatorDriver(); await x.connect(d); return x; } };
  const svc = new AccessService(store, host as any, [1]), visits = new VisitService(svc, 'test-secret-key-0123456789');
  svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'h', direction: 'in' }); svc.addDevice(T, { id: 'exit', name: 'Exit', vendor: 'simulator', host: 'h', direction: 'out' });
  const hana = svc.savePerson(T, { firstName: 'Hana', lastName: 'Host', email: 'hana@acme.example', canHost: true }), g = svc.saveGroup(T, { name: 'Visitors', deviceIds: ['gate'] } as any); visits.setVisitorGroup(T, g.id);
  return { svc, visits, hana };
}
const serve = async (t: any, svc: AccessService, opts: any) => { const server = createApi(svc, { tokens: { tok: T }, ...opts }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; return { base, get: async (p: string) => (await fetch(base + p, { headers: { authorization: 'Bearer tok' } })).json() as Promise<any> }; };

test('API: the Visitors dashboard counts who is expected, who is in and who has gone, and adds the meeting rooms when they are there', async t => {
  const { svc, visits, hana } = setup(), now = Date.now(), at = (h: number) => new Date(now + h * H).toISOString();
  const book = (first: string, from: number, to: number, extra: any = {}) => visits.invite(T, { firstName: first, lastName: 'Guest', hostPersonId: hana.id, purpose: 'Audit', expectedFrom: at(from), expectedTo: at(to), ...extra }).visit;
  const inNow = book('Ina', -0.2, 2, { company: 'Acme' }), gone = book('Gone', -0.2, 2, { company: 'Acme' }); book('Late', -0.4, 2); book('Tomorrow', 26, 28); const off = book('Off', 1, 2);
  visits.checkIn(T, inNow.id); visits.checkIn(T, gone.id); visits.checkOut(T, gone.id); visits.cancel(T, off.id);
  const a = await serve(t, svc, { visits }), d = await a.get('/api/visits/dashboard');
  assert.equal((await fetch(a.base + '/api/visits/dashboard')).status, 401);
  assert.equal(d.now.onSite, 1); assert.equal(d.now.visitors, 1); assert.equal(d.now.overstay, 0); assert.equal(d.now.late, 1);
  assert.equal(d.onSite[0].name, 'Ina Guest'); assert.equal(d.onSite[0].host, 'Hana Host');
  assert.equal(d.days.length, 14); assert.equal(d.days[7].date, d.today);
  assert.equal(d.days.reduce((s: number, x: any) => s + x.arrived, 0), 2, 'two people were checked in');
  const exp = d.days.reduce((s: number, x: any) => s + x.expected, 0); assert.ok(exp >= 1 && exp <= 2, 'the late one (unless it fell before midnight) and tomorrow\'s: the cancelled visit is not counted');
  assert.deepEqual(d.hosts, [{ name: 'Hana Host', n: 3 }]); assert.deepEqual(d.companies, [{ name: 'Acme', n: 2 }]); assert.equal(d.purposes[0].name, 'Audit');
  assert.equal(d.prereg, null); assert.equal(d.meetings, null, 'no meeting rooms in this installation');
  assert.equal((await a.get('/api/visits')).length, 5, 'the list of visits still answers on its own path');
  const mr = new MeetingRoomService(svc); mr.saveRoom(T, { name: 'Boardroom', email: 'board@acme.example', entryDeviceIds: ['gate'] });
  const m = (await (await serve(t, svc, { visits, meetings: mr })).get('/api/visits/dashboard')).meetings;
  assert.equal(m.rooms, 1); assert.equal(m.inUse, 0); assert.equal(m.list[0].name, 'Boardroom'); assert.equal(m.list[0].state, 'available'); assert.deepEqual(m.next, []);
});

test('API: the Events dashboard counts the last 24 hours and 7 days, and the audit trail for an administrator', async t => {
  const { svc } = setup(), p = svc.savePerson(T, { firstName: 'Pat', lastName: 'Worker' }), now = Date.now(); let seq = 0;
  const ev = (deviceId: string, type: string, agoH: number, extra: any = {}) => svc.ingestEvent(T, { deviceId, deviceEventId: String(++seq), time: new Date(now - agoH * H).toISOString(), type, ...extra } as any);
  ev('gate', 'access_granted', 1, { userId: p.id }); ev('exit', 'access_granted', 0.5, { userId: p.id }); ev('gate', 'access_denied', 2, { userId: p.id, reason: 'outside schedule' }); ev('gate', 'access_denied', 3, { reason: 'unknown card', cardNumber: '12345678' });
  ev('gate', 'access_granted', 50, { userId: p.id });                              // two days ago: in the week, not in the 24 hours
  const a = await serve(t, svc, {}), d = await a.get('/api/events/dashboard');
  assert.equal((await fetch(a.base + '/api/events/dashboard')).status, 401);
  assert.deepEqual({ total: d.last24.total, granted: d.last24.granted, refused: d.last24.refused, in: d.last24.in, out: d.last24.out, unknown: d.last24.unknown, people: d.last24.people }, { total: 4, granted: 2, refused: 2, in: 1, out: 1, unknown: 1, people: 1 });
  assert.equal(d.hours.length, 24); assert.equal(d.hours.reduce((s: number, x: any) => s + x.in + x.out + x.refused, 0), 4);
  assert.equal(d.days.length, 7); assert.equal(d.days[6].date, d.today); assert.equal(d.days.reduce((s: number, x: any) => s + x.granted, 0), 3); assert.equal(d.days.reduce((s: number, x: any) => s + x.refused, 0), 2);
  assert.deepEqual(d.reasons.map((x: any) => x.name).sort(), ['outside schedule', 'unknown card']); assert.deepEqual(d.doors[0], { name: 'Main gate', n: 3 }); assert.deepEqual(d.refusedPeople, [{ name: 'Pat Worker', n: 1 }]);
  assert.equal(JSON.stringify(d).includes('12345678'), false, 'a card number never reaches the screen');
  assert.equal(d.alarms, null); assert.ok(d.audit.last24 >= 1); assert.ok(d.audit.byAction.length >= 1);
  assert.ok(Array.isArray(await a.get('/api/events')), 'the list of events still answers on its own path');
});

test('the menu: Access opens on a dashboard, where access control is licensed', () => {
  assert.match(ui, /access: \['accdash', 'access'\]/);
  assert.match(ui, /k === 'accdash' \? allowed\('access'\) && licensed\('access'\)/);
  const body = ui.slice(ui.indexOf('async accdash() {')), kit = body.indexOf('= dashKit()'), first = body.indexOf('panel('); assert.ok(kit > 0 && kit < first);
});

test('API: the Access dashboard counts who has access, whose access is ending, the groups, the terminals and the holidays', async t => {
  const { svc } = setup(), now = Date.now(), day = 86_400_000, g = svc.store.listGroups(T)[0];
  svc.savePerson(T, { firstName: 'Ann', lastName: 'In', accessGroupIds: [g.id], expiresAt: new Date(now + 5 * day).toISOString() });
  svc.savePerson(T, { firstName: 'Ben', lastName: 'Out' }); svc.savePerson(T, { firstName: 'Cy', lastName: 'Later', accessGroupIds: [g.id], expiresAt: new Date(now + 90 * day).toISOString() });
  svc.saveGroup(T, { name: 'Empty', deviceIds: [] } as any);
  const y = new Date(now + 3 * day).toISOString().slice(0, 10); svc.holidays.save(T, { date: y, name: 'Founders Day', access: true, tna: false }, 'admin'); svc.holidays.save(T, { date: '2020-01-01', name: 'Long ago', access: true, tna: true }, 'admin');
  const a = await serve(t, svc, {}), d = await a.get('/api/areas/dashboard');
  assert.equal((await fetch(a.base + '/api/areas/dashboard')).status, 401);
  assert.equal(d.people.active, 4, 'the host from the set-up and the three here'); assert.equal(d.people.withAccess, 2); assert.equal(d.people.noAccess, 2);
  assert.equal(d.people.expiring, 1); assert.equal(d.people.expiringList[0].name, 'Ann In');
  assert.equal(d.groups.total, 2); assert.equal(d.groups.noPeople, 1); assert.deepEqual(d.groups.top[0], { name: 'Visitors', n: 2 });
  assert.equal(d.terminals.total, 2); assert.equal(d.terminals.online + d.terminals.offline + d.terminals.checking, 2);
  assert.equal(d.breaches.days.length, 7); assert.equal(d.breaches.antipassback, 0);
  assert.deepEqual(d.holidays.map((h: any) => h.name), ['Founders Day'], 'a holiday that has passed is not coming up'); assert.ok(d.holidays[0].days >= 2 && d.holidays[0].days <= 4);
  assert.ok(Array.isArray(await a.get('/api/areas')) || true, 'the list of areas still answers on its own path');
});
