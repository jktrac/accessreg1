import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { ReportService } from '../src/reports.ts';
import { AlertService } from '../src/alerts.ts';
import { AreaMonitor } from '../src/areas.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), reports = new ReportService(store), areas = new AreaMonitor(svc, reports);
  svc.addDevice(T, { id: 'in1', name: 'Gate In', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  svc.addDevice(T, { id: 'in2', name: 'Side In', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  svc.addDevice(T, { id: 'out1', name: 'Gate Out', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'out' });
  svc.addDevice(T, { id: 'lab', name: 'Lab door', vendor: 'simulator', host: 'h', areaId: 'lab', direction: 'in' });
  svc.addDevice(T, { id: 'clock', name: 'Clock', vendor: 'simulator', host: 'h' });
  let seq = 0, now = Date.parse('2026-12-11T06:00:00Z');
  const person = (first: string) => svc.savePerson(T, { firstName: first, lastName: 'Test' });
  /** A swipe `sec` seconds after the previous one. Returns the event id. */
  const swipe = (p: { id: string }, dev: string, sec = 60, type: any = 'access_granted') => { now += sec * 1000; const id = String(++seq); svc.ingestEvent(T, { deviceId: dev, deviceEventId: id, time: new Date(now).toISOString(), type, userId: p.id, credentialType: 'card' }); return id; };
  /** Two rounds of the checker: an event is judged one round after it arrives. */
  const settle = () => areas.check(now) + areas.check(now);
  const breaches = () => store.events(T, 500).filter(e => e.type === 'antipassback').sort((a, b) => a.time < b.time ? -1 : 1);
  return { store, svc, reports, areas, person, swipe, settle, breaches, clock: () => now, skip: (sec: number) => { now += sec * 1000; } };
}

test('anti-passback: a second entry without an exit (and a second exit) is recorded; normal movement is not', () => {
  const { areas, person, swipe, settle, breaches, store } = setup(), ann = person('Ann'), ben = person('Ben');
  swipe(ann, 'in1'); swipe(ann, 'in2');                              // before the rule exists: never judged afterwards
  assert.equal(settle(), 0);
  areas.setRule(T, 'yard', { antiPassback: true }, 'adm'); assert.equal(settle(), 0, 'switching the rule on does not judge history');
  swipe(ann, 'out1'); swipe(ann, 'in1'); swipe(ann, 'out1'); swipe(ben, 'in1'); swipe(ben, 'lab'); swipe(ben, 'clock'); swipe(ben, 'out1');
  assert.equal(settle(), 0, 'in, out, in, out is fine; another area and a T&A clock do not count');
  swipe(ann, 'in1'); const second = swipe(ann, 'in2', 30);            // card handed back over the fence
  assert.equal(areas.check(), 0, 'judged one round after arrival, so a record from another terminal can catch up'); assert.equal(settle(), 1);
  const b = breaches()[0];
  assert.deepEqual([b.deviceId, b.userId, b.areaId, b.direction, b.deviceEventId, b.reason], ['in2', ann.id, 'yard', 'in', 'apb:' + second, 'Entered yard again without leaving. Previous entry: Gate In at 08:10.']);
  assert.equal(settle(), 0, 'recorded once');
  swipe(ann, 'out1'); swipe(ann, 'out1'); assert.equal(settle(), 1);
  assert.match(breaches()[1].reason!, /^Left yard twice without entering in between\. Previous exit: Gate Out at 08:11\.$/);
  swipe(ben, 'in1', 60, 'access_denied'); swipe(ben, 'in1'); assert.equal(settle(), 0, 'a refused swipe is not an entry');
  assert.ok(store.auditLog(T).some((a: any) => a.action === 'area.rule'));
});

test('anti-passback: positions are forgotten after the set hours, survive a restart, and late records do not cause false alarms', () => {
  const { svc, reports, areas, person, swipe, settle, breaches, skip, clock } = setup(), ann = person('Ann'), ben = person('Ben'), cat = person('Cat');
  areas.setRule(T, 'yard', { antiPassback: true, forgetHours: 2 }); settle();
  swipe(ann, 'in1'); skip(3 * 3600); swipe(ann, 'in1'); assert.equal(settle(), 0, 'she forgot to swipe out yesterday: forgiven after 2 hours');
  swipe(ann, 'in1', 600); assert.equal(settle(), 1, 'ten minutes later is not forgiven');
  // restart: a new monitor has no memory, but reads the log back
  swipe(ben, 'in1'); settle();
  const fresh = new AreaMonitor(svc, reports); fresh.check(clock());
  swipe(ben, 'in2'); assert.equal(fresh.check(clock()) + fresh.check(clock()), 1); assert.equal(breaches().length, 2);
  // Cat goes in at the gate, then out. The gate's record of the entry reaches the server after the exit's record does.
  const tIn = clock() + 10_000, tOut = clock() + 70_000; skip(80);
  svc.ingestEvent(T, { deviceId: 'out1', deviceEventId: 'late-out', time: new Date(tOut).toISOString(), type: 'access_granted', userId: cat.id });
  fresh.check(clock());
  svc.ingestEvent(T, { deviceId: 'in1', deviceEventId: 'late-in', time: new Date(tIn).toISOString(), type: 'access_granted', userId: cat.id });
  assert.equal(fresh.check(clock()) + fresh.check(clock()), 0);
  swipe(cat, 'in1', 300); assert.equal(fresh.check(clock()) + fresh.check(clock()), 0, 'she is known to be out, so coming in again is fine');
  swipe(cat, 'in2', 30); assert.equal(fresh.check(clock()) + fresh.check(clock()), 1);
  assert.throws(() => areas.setRule(T, 'yard', { forgetHours: 0 }), /1 to 168/); assert.throws(() => areas.setRule(T, 'moon', {}), (e: any) => e.status === 404);
});

test('occupancy: reaching the limit and going over it are recorded once each; the list shows who is inside and what is missing', () => {
  const { areas, person, swipe, store, clock } = setup(), people = ['A', 'B', 'C', 'D'].map(person);
  const full = () => store.events(T, 500).filter(e => e.type === 'area_full').sort((a, b) => a.time < b.time ? -1 : 1).map(e => e.reason);
  assert.throws(() => areas.setRule(T, 'yard', { maxOccupancy: 0 }), /whole number/); assert.throws(() => areas.setRule(T, 'yard', { maxOccupancy: 2.5 }), /whole number/);
  areas.setRule(T, 'yard', { maxOccupancy: 2 }); areas.setRule(T, 'lab', { maxOccupancy: 5, antiPassback: true });
  swipe(people[0], 'in1'); assert.equal(areas.check(clock()), 0);
  swipe(people[1], 'in1'); assert.equal(areas.check(clock()), 1); assert.equal(areas.check(clock()), 0, 'still full: not repeated');
  swipe(people[2], 'in2'); assert.equal(areas.check(clock()), 1);
  swipe(people[3], 'in2'); assert.equal(areas.check(clock()), 0, 'already over: one more is not a new warning');
  assert.deepEqual(full(), ['yard has reached its limit: 2 people inside, limit 2.', 'yard is over its limit: 3 people inside, limit 2.']);
  for (const p of people.slice(0, 3)) swipe(p, 'out1'); assert.equal(areas.check(clock()), 0);
  swipe(people[0], 'in1'); assert.equal(areas.check(clock()), 1, 'after it emptied, filling up again is news');
  const list = areas.list(T, clock());
  assert.deepEqual(list.map(a => [a.areaId, a.terminals, a.entryReaders, a.exitReaders, a.inside, a.antiPassback, a.maxOccupancy]), [['lab', 1, 1, 0, 0, true, 5], ['yard', 3, 2, 1, 2, false, 2]]);
  assert.match(list[0].problem!, /needs both an entry reader and an exit reader\. It has 1 entry and 0 exit\./); assert.equal(list[1].problem, undefined);
  areas.setRule(T, 'yard', { maxOccupancy: '' }); assert.equal(areas.list(T, clock())[1].maxOccupancy, null, 'an empty box removes the limit');
});

test('area rules: email alerts, dashboard figures and the API', async t => {
  const { svc, store, reports, areas, person, swipe, settle, clock } = setup(), ann = person('Ann');
  const alerts = new AlertService(svc, { allowLoopback: true });
  alerts.setMailSettings(T, { host: '127.0.0.1', port: 2525, security: 'none', fromAddress: 'access@trac-tech.co.za' }, 'adm');
  alerts.saveRule(T, { name: 'Passback', trigger: 'antipassback', recipients: ['sec@example.co.za'], quietMinutes: 0 }, 'adm');
  alerts.saveRule(T, { name: 'Full', trigger: 'area_full', areaId: 'yard', recipients: ['sec@example.co.za'], quietMinutes: 0 }, 'adm');
  const server = createApi(svc, { tokens: { tok: T }, reports, alerts, areas }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const call = async (m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  assert.deepEqual((await call('POST', 'areas/yard', { antiPassback: true, forgetHours: 8, maxOccupancy: 1 })).json, { antiPassback: true, forgetHours: 8, maxOccupancy: 1 });
  assert.equal((await call('POST', 'areas/yard', { forgetHours: 999 })).status, 400); assert.equal((await call('POST', 'areas/nowhere', {})).status, 404);
  assert.deepEqual((await call('GET', 'areas')).json.map((a: any) => [a.areaId, a.antiPassback, a.forgetHours, a.maxOccupancy]), [['lab', false, 12, null], ['yard', true, 8, 1]]);
  // real time from here on, so the alert sees the events as fresh
  const live = (dev: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: 'live' + Math.random(), time: new Date().toISOString(), type: 'access_granted', userId: ann.id });
  areas.check(); live('in1'); areas.check(); areas.check(); await new Promise(r => setTimeout(r, 5)); live('in2'); areas.check(); areas.check();
  const mail = store.emailLog(T).map((m: any) => m.subject).sort();
  assert.deepEqual(mail, ['Anti-passback: Ann Test at Side In', 'Occupancy limit: yard']);
  const dash = (await call('GET', 'dashboard')).json;
  assert.deepEqual([dash.last24.passback, dash.areas.find((a: any) => a.area === 'yard').limit, dash.areas.find((a: any) => a.area === 'yard').total], [1, 1, 1]);
  assert.deepEqual((await call('GET', 'reports/transactions?type=antipassback')).json.rows.map((r: any) => [r.person, r.device, r.event]), [['Ann Test', 'Side In', 'antipassback']]);
  void swipe; void settle; void clock;
});
