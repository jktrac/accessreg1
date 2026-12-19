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
  let seq = 0, now = Date.parse(new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10) + 'T06:00:00Z');   // two days back from the real clock: one test asks the API, which runs on the real clock, about swipes that must not have been forgotten yet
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
  svc.addDevice(T, { id: 'f2', name: 'Second floor', vendor: 'simulator', host: 'h', areaId: '2nd floor', direction: 'in' });   // a name with a space, as the page sends it
  assert.equal((await call('POST', 'areas/' + encodeURIComponent('2nd floor'), { antiPassback: false, forgetHours: 8 })).status, 200); store.deleteDevice(T, 'f2'); store.deleteSetting(T, 'area.rules'); await call('POST', 'areas/yard', { antiPassback: true, forgetHours: 8, maxOccupancy: 1 });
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

test('anti-passback: some people and some readers are left out; an admin can correct a person\'s status', () => {
  const { svc, store, areas, person, swipe, settle, breaches, clock } = setup(), ann = person('Ann'), vip = person('Vip'), ben = person('Ben');
  areas.setRule(T, 'yard', { antiPassback: true }); settle();
  // a person left out of the rule is never reported, whatever they do
  svc.savePerson(T, { ...store.getPerson(T, vip.id)!, apbExempt: true });
  swipe(vip, 'in1'); swipe(vip, 'in2'); swipe(vip, 'in1'); assert.equal(settle(), 0);
  svc.savePerson(T, { ...store.getPerson(T, vip.id)!, apbExempt: false });
  swipe(vip, 'in2'); assert.equal(settle(), 1, 'back under the rule: the next double entry counts');
  // a reader left out of the rule: swipes there are not judged and do not move anyone
  swipe(ann, 'in1'); svc.updateDevice(T, 'in2', { excludeFromApb: true }, 'adm');
  swipe(ann, 'in2'); assert.equal(settle(), 0, 'a second entry at the excluded reader is not a breach');
  swipe(ann, 'out1'); swipe(ann, 'in2'); swipe(ann, 'in1'); assert.equal(settle(), 0, 'the excluded reader did not mark her as inside, so the gate entry is fine');
  swipe(ann, 'in1'); assert.equal(settle(), 1);
  assert.throws(() => svc.updateDevice(T, 'in2', { excludeFromApb: 'yes' as any }), /true or false/);
  svc.updateDevice(T, 'in2', { excludeFromApb: false }, 'adm'); swipe(ann, 'out1'); settle();
  swipe(ann, 'in1'); swipe(ann, 'in2'); assert.equal(settle(), 1, 'put back: it counts again');

  // Anti-Passback Status: Ben came in, then followed a colleague out without swiping
  swipe(ben, 'in1'); settle();
  let st = areas.statusOf(T, ben.id, clock())[0];
  assert.deepEqual([st.areaId, st.status, st.reader], ['yard', 'inside', 'Gate In']);
  assert.deepEqual(areas.statusOf(T, person('New').id, clock()), [{ areaId: 'yard', status: 'unknown' }]);
  const n = breaches().length;
  st = areas.setStatus(T, ben.id, 'yard', 'outside', 'adm', clock() + 1000)!; assert.deepEqual([st.status, st.reader], ['outside', '(set by admin)']);
  swipe(ben, 'in1'); assert.equal(settle(), 0, 'corrected to outside: his entry is accepted'); assert.equal(areas.statusOf(T, ben.id, clock())[0].status, 'inside');
  swipe(ben, 'in1'); assert.equal(settle(), 1); assert.equal(breaches().length, n + 1);
  // "unknown" accepts the next swipe either way
  areas.setStatus(T, ben.id, 'yard', 'unknown', 'adm', clock() + 1000); assert.equal(areas.statusOf(T, ben.id, clock() + 2000)[0].status, 'unknown');
  swipe(ben, 'in1'); assert.equal(settle(), 0); swipe(ben, 'out1'); assert.equal(settle(), 0);
  // set to inside while he is outside: his next entry is then a breach, and the detail says where the state came from
  areas.setStatus(T, ben.id, 'yard', 'inside', 'adm', clock() + 1000); swipe(ben, 'in1'); assert.equal(settle(), 1);
  assert.match(breaches().at(-1)!.reason!, /Previous entry: set by an admin at/);
  // a status set by hand survives a restart, and is on the audit trail
  areas.setStatus(T, ben.id, 'yard', 'outside', 'adm', clock() + 1000);
  assert.equal(new AreaMonitor(svc, new ReportService(store)).statusOf(T, ben.id, clock() + 2000)[0].status, 'outside');
  assert.ok(store.auditLog(T).some((a: any) => a.action === 'apb.status'));
  assert.throws(() => areas.setStatus(T, ben.id, 'lab', 'inside'), /not switched on for that area/); assert.throws(() => areas.setStatus(T, ben.id, 'yard', 'upstairs' as any), /inside, outside or unknown/);
  assert.throws(() => areas.setStatus(T, 'nobody', 'yard', 'inside'), (e: any) => e.status === 404);
});

test('anti-passback reports and the status API', async t => {
  const { svc, store, reports, areas, person, swipe, settle, clock } = setup();
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Test', employeeNo: 'E1', department: 'Stores' }), ben = svc.savePerson(T, { firstName: 'Ben', lastName: 'Test', employeeNo: 'E2', department: 'Office', apbExempt: true });
  void person;
  areas.setRule(T, 'yard', { antiPassback: true, forgetHours: 168 }); settle();   // the test's swipes are dated in the past; the API below runs on the real clock
  swipe(ann, 'in1'); swipe(ann, 'in2'); swipe(ann, 'in1'); swipe(ann, 'out1'); swipe(ann, 'out1'); swipe(ben, 'in1'); swipe(ben, 'in1'); assert.equal(settle(), 3);
  const ctx = { store, reports, areas }, { runReport } = await import('../src/reports.ts');
  const win = { from: new Date(clock() - 3600_000).toISOString(), to: new Date(clock() + 60_000).toISOString() }, run = (k: string, p: any = {}) => runReport(ctx, T, k, { ...win, ...p }, clock());
  const v = run('apb');
  assert.deepEqual(v.columns.map(c => c[1]), ['Time', 'Name', 'Employee no.', 'Department', 'Area', 'Reader', 'Breach', 'Detail']);
  assert.deepEqual(v.rows.map(r => [r.name, r.employeeNo, r.department, r.area, r.device, r.breach]), [['Ann Test', 'E1', 'Stores', 'yard', 'Gate Out', 'Double exit'], ['Ann Test', 'E1', 'Stores', 'yard', 'Gate In', 'Double entry'], ['Ann Test', 'E1', 'Stores', 'yard', 'Side In', 'Double entry']]);
  assert.match(v.rows[2].reason, /Entered yard again without leaving/);
  assert.equal(run('apb', { deviceId: 'in2' }).rows.length, 1); assert.equal(run('apb', { department: 'Office' }).rows.length, 0); assert.equal(run('apb', { userId: ann.id, areaId: 'yard' }).rows.length, 3);
  assert.equal(run('apb', { from: new Date(clock() + 1000).toISOString(), to: new Date(clock() + 2000).toISOString() }).rows.length, 0);
  assert.deepEqual(run('apbcount').rows.map(r => [r.name, r.violations, r.entries, r.exits]), [['Ann Test', 3, 2, 1]]);
  assert.deepEqual(run('apbstatus').rows.map(r => [r.name, r.area, r.status, r.reader, r.exempt]), [['Ben Test', 'yard', 'inside', 'Gate In', true], ['Ann Test', 'yard', 'outside', 'Gate Out', false]]);
  assert.equal(run('masterfile').rows.find(r => r.firstName === 'Ben').apbExempt, 'yes');
  assert.throws(() => runReport({ store, reports }, T, 'apbstatus', {}, clock()), (e: any) => e.status === 404);

  const auth = new (await import('../src/auth.ts')).AuthService(store); await auth.createAdmin(T, 'boss', 'Correct-Horse-Battery-9', 'admin'); await auth.createAdmin(T, 'oper', 'Correct-Horse-Battery-9', 'operator');
  const server = createApi(svc, { auth, reports, areas }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: 'Correct-Horse-Battery-9' }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), oper = await login('oper');
  assert.equal((await call(oper, 'GET', `people/${ann.id}/apb`)).json[0].status, 'outside');
  assert.equal((await call(oper, 'POST', `people/${ann.id}/apb`, { areaId: 'nowhere', status: 'inside' })).status !== 403, true, 'any user may correct the status (JK, Dec 2026)');
  assert.equal((await call(boss, 'POST', `people/${ann.id}/apb`, { areaId: 'yard', status: 'inside' })).json.status, 'inside');
  assert.equal((await call(boss, 'GET', `people/${ann.id}/apb`)).json[0].reader, '(set by admin)');
  assert.equal((await call(boss, 'POST', `people/${ann.id}/apb`, { areaId: 'yard', status: 'gone' })).status, 400); assert.equal((await call(boss, 'GET', 'people/nobody/apb')).status, 404);
  // leaving someone out of the rule is a right of its own: admins have it, the built-in operator does not
  const no = await call(oper, 'PATCH', `people/${ann.id}`, { apbExempt: true }); assert.equal(no.status, 403); assert.match(no.json.error, /may not do this: leave people out of anti-passback/);
  assert.equal((await call(oper, 'PATCH', `people/${ann.id}`, { apbExempt: false, phone: '0821234567' })).status, 200, 'saving the form without changing the tick is fine');
  assert.equal((await call(oper, 'POST', 'people', { firstName: 'X', lastName: 'Y', apbExempt: true })).status, 403);
  assert.equal((await call(boss, 'PATCH', `people/${ann.id}`, { apbExempt: true })).json.apbExempt, true); assert.equal((await call(boss, 'PATCH', `people/${ann.id}`, { apbExempt: 'yes' })).status, 400);
  assert.equal((await call(oper, 'PATCH', `people/${ann.id}`, { apbExempt: false })).status, 403, 'nor may an operator put her back under the rule');
  assert.deepEqual([(await call(boss, 'GET', 'me')).json.can, (await call(oper, 'GET', 'me')).json.can], [{ apbExempt: true, apbStatus: true }, { apbExempt: false, apbStatus: true }]);
  assert.equal((await call(boss, 'PATCH', 'devices/in2', { excludeFromApb: true })).json.excludeFromApb, true);
  assert.equal((await call(boss, 'GET', 'devices')).json.find((d: any) => d.id === 'in2').excludeFromApb, true);
  const rep = await call(oper, 'GET', `reports/apb?from=${encodeURIComponent(win.from)}&to=${encodeURIComponent(win.to)}`); assert.equal(rep.json.rows.length, 3);
  assert.ok((await call(oper, 'GET', 'reports/options')).json.reports.apbstatus);
});

test('anti-passback: status set in bulk, with a count first, for whoever holds that right', async t => {
  const { svc, store, reports, areas, swipe, settle, clock } = setup();
  const mk = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'Test', ...extra });
  const a = mk('A', { department: 'Stores' }), b = mk('B', { department: 'Stores' }), c = mk('C', { department: 'Office' }), d = mk('D', { department: 'Office', kind: 'contractor' }), gone = mk('Gone', { status: 'suspended' });
  areas.setRule(T, 'yard', { antiPassback: true, forgetHours: 168 }); settle();
  swipe(a, 'in1'); swipe(b, 'in1'); swipe(c, 'in1'); swipe(c, 'out1'); settle();          // A and B inside, C outside, D unknown
  const ids = [a.id, b.id, c.id, d.id], st = () => ids.map(id => areas.statusOf(T, id, clock() + 5000)[0].status);
  assert.deepEqual(st(), ['inside', 'inside', 'outside', 'unknown']);
  assert.deepEqual(areas.setStatusBulk(T, 'yard', 'outside', ids, 'any', true, 'adm', clock() + 1000), { count: 3, changed: false }, 'a count first: C is outside already');
  assert.deepEqual(st(), ['inside', 'inside', 'outside', 'unknown'], 'the count changes nothing');
  assert.deepEqual(areas.setStatusBulk(T, 'yard', 'outside', ids, 'inside', false, 'adm', clock() + 1000), { count: 2, changed: true });
  assert.deepEqual(st(), ['outside', 'outside', 'outside', 'unknown']);
  swipe(a, 'in1', 120); assert.equal(settle(), 0, 'after the reset her entry is accepted');
  assert.deepEqual(areas.setStatusBulk(T, 'yard', 'unknown', ids, 'any', false, 'adm', clock() + 1000).count, 3);
  assert.deepEqual(new AreaMonitor(svc, reports).statusOfMany(T, ids, clock() + 5000).get(b.id)![0].status, 'unknown', 'kept across a restart');
  assert.throws(() => areas.setStatusBulk(T, 'lab', 'outside', ids), /not switched on/); assert.throws(() => areas.setStatusBulk(T, 'yard', 'away' as any, ids), /inside, outside or unknown/);
  assert.ok(store.auditLog(T).some((x: any) => x.action === 'apb.status.bulk'));

  const { AuthService } = await import('../src/auth.ts'), { RoleService, AREAS } = await import('../src/roles.ts');
  const auth = new AuthService(store), PW = 'Correct-Horse-Battery-9', none = Object.fromEntries(Object.keys(AREAS).map(k => [k, '']));
  const sup = new RoleService(store).save(T, { name: 'Supervisor', access: { ...none, people: 'v' }, extras: ['apbStatus'] });
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator'); await auth.createAdmin(T, 'sup', PW, sup.id);
  const server = createApi(svc, { auth, reports, areas }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), oper = await login('oper'), s = await login('sup');
  assert.equal((await call(oper, 'POST', 'apb/bulk', { areaId: 'nowhere', status: 'outside' })).status !== 403, true, 'any user may reset in bulk too');
  assert.deepEqual((await call(s, 'GET', 'apb/areas')).json.map((x: any) => x.areaId), ['yard']);
  // the supervisor may only view People, yet holds the status right: single and bulk changes both work, the "left out" tick does not
  assert.deepEqual((await call(s, 'POST', 'apb/bulk', { areaId: 'yard', status: 'inside', department: 'stores', dryRun: true })).json, { count: 2, changed: false });
  assert.deepEqual((await call(s, 'POST', 'apb/bulk', { areaId: 'yard', status: 'inside', department: 'stores' })).json, { count: 2, changed: true });
  assert.deepEqual((await call(s, 'POST', 'apb/bulk', { areaId: 'yard', status: 'inside', personKind: 'contractor' })).json.count, 1);
  assert.equal((await call(s, 'POST', `people/${c.id}/apb`, { areaId: 'yard', status: 'outside' })).json.status, 'outside');
  assert.deepEqual((await Promise.all(ids.map(async id => (await call(s, 'GET', `people/${id}/apb`)).json[0].status))), ['inside', 'inside', 'outside', 'inside']);
  assert.equal((await call(s, 'PATCH', `people/${a.id}`, { apbExempt: true })).status, 403); assert.equal((await call(s, 'PATCH', `people/${a.id}`, { phone: '0820000000' })).status, 403, 'view only on People');
  assert.equal((await call(boss, 'POST', 'apb/bulk', { areaId: 'yard', status: 'outside', from: 'sideways' })).status, 400); assert.equal((await call(boss, 'POST', 'apb/bulk', { areaId: 'lab', status: 'outside' })).status, 400);
  assert.equal((await call(boss, 'POST', 'apb/bulk', { areaId: 'yard', status: 'outside' })).json.count, 3, 'suspended people are not touched'); void gone;
});
