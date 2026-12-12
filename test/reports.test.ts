import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { ReportService, csvCell, toCsv } from '../src/reports.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', H = 3_600_000;
const NOW = Date.parse('2026-11-02T18:00:00Z');
let seq = 0;

function setup() {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const reports = new ReportService(store);
  svc.addDevice(T, { id: 'gateIn', name: 'Gate IN', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  svc.addDevice(T, { id: 'gateOut', name: 'Gate OUT', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'out' });
  svc.addDevice(T, { id: 'office', name: 'Office', vendor: 'simulator', host: 'h', areaId: 'office', direction: 'both' });
  const person = (first: string, last: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: last, ...extra });
  const ev = (deviceId: string, userId: string | undefined, hoursAgo: number, type: any = 'access_granted', reason?: string) =>
    svc.ingestEvent(T, { deviceId, deviceEventId: String(++seq), time: new Date(NOW - hoursAgo * H).toISOString(), type, userId, reason, credentialType: 'card' });
  return { store, svc, reports, person, ev };
}

test('on-site list: latest in/out decides; denied swipes and both-direction readers are ignored; stale flagged', () => {
  const { reports, person, ev } = setup();
  const a = person('Ann', 'In'), b = person('Bob', 'Out'), c = person('Cy', 'Office'), d = person('Di', 'Denied'), e = person('Ed', 'Stale', { company: 'ACME' });
  ev('gateIn', a.id, 3);                                  // Ann: in
  ev('gateIn', b.id, 5); ev('gateOut', b.id, 1);          // Bob: in, then out
  ev('office', c.id, 2);                                  // Cy: only a 'both' reader
  ev('gateIn', d.id, 2, 'access_denied', 'blocked');      // Di: denied
  ev('gateIn', e.id, 30);                                 // Ed: in 30h ago, never out
  const on = reports.onSite(T, NOW);
  assert.deepEqual(on.map(x => [x.name, x.stale]), [['Ann In', false], ['Ed Stale', true]]);
  assert.equal(on[1].company, 'ACME');
});

test('headcount excludes stale entries; muster includes them with a note', () => {
  const { reports, person, ev } = setup();
  const emp = person('E', 'One'), vis = person('V', 'Two', { kind: 'visitor' }), old = person('O', 'Three', { kind: 'contractor' });
  ev('gateIn', emp.id, 2); ev('gateIn', vis.id, 1); ev('gateIn', old.id, 40);
  const hc = reports.headcount(T, NOW);
  assert.deepEqual(hc, [{ area: 'yard', employee: 1, contractor: 0, visitor: 1, total: 2 }]);
  const mu = reports.muster(T, NOW);
  assert.equal(mu.length, 3);
  assert.match(mu.find(m => m.name === 'O Three')!.note, /confirm in person/);
});

test('transactions: filters, newest first, tenant isolation, date limits', () => {
  const { svc, reports, person, ev } = setup();
  const a = person('Ann', 'A', { accessGroupIds: [svc.saveGroup(T, { name: 'G', areaIds: ['yard'] }).id] }), b = person('Bob', 'B');
  ev('gateIn', a.id, 5); ev('gateOut', a.id, 4); ev('office', b.id, 3); ev('gateIn', b.id, 2, 'access_denied', 'unknown');
  svc.ingestEvent('other', { deviceId: 'x', deviceEventId: 'o1', time: new Date(NOW - H).toISOString(), type: 'access_granted' });
  const all = reports.transactions(T, {}, NOW).rows;
  assert.equal(all.length, 4); assert.equal(all[0].person, 'Bob B'); assert.equal(all[0].event, 'access_denied');
  assert.equal(reports.transactions(T, { userId: a.id }, NOW).rows.length, 2);
  assert.equal(reports.transactions(T, { areaId: 'office' }, NOW).rows.length, 1);
  assert.equal(reports.transactions(T, { deviceId: 'gateIn' }, NOW).rows.length, 2);
  assert.equal(reports.transactions(T, { type: 'access_denied' }, NOW).rows.length, 1);
  assert.equal(reports.transactions(T, { groupId: svc.store.listGroups(T)[0].id }, NOW).rows.length, 2);
  assert.equal(reports.transactions(T, { from: new Date(NOW - 3.5 * H).toISOString() }, NOW).rows.length, 2);
  assert.equal(reports.transactions('other', {}, NOW).rows.length, 1);
  assert.throws(() => reports.transactions(T, { from: 'bad' }, NOW), /ISO/);
  assert.throws(() => reports.transactions(T, { from: '2020-01-01T00:00:00Z', to: '2026-01-01T00:00:00Z' }, NOW), /one year/);
});

test('events keep the area and direction they had at the time, even if the device is reconfigured later', () => {
  const { svc, reports, person, ev } = setup();
  const a = person('Ann', 'A'); ev('gateIn', a.id, 2);
  svc.updateDevice(T, 'gateIn', { areaId: 'newarea', direction: 'out' });
  ev('gateIn', a.id, 1);
  const rows = reports.transactions(T, {}, NOW).rows;
  assert.deepEqual(rows.map(r => [r.area, r.direction]), [['newarea', 'out'], ['yard', 'in']]);
  assert.throws(() => svc.updateDevice(T, 'gateIn', { direction: 'sideways' }), /direction/);
});

test('removed people still appear in history, labelled as removed', () => {
  const { svc, reports, person, ev } = setup();
  const a = person('Gone', 'Person'); ev('gateIn', a.id, 1);
  svc.deletePerson(T, a.id);
  assert.equal(reports.transactions(T, {}, NOW).rows[0].person, 'removed user');
});

test('csv: quoting, and spreadsheet formulas in names are neutralised', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('line1\nline2'), '"line1\nline2"');
  for (const bad of ['=cmd|calc', '+1+1', '-2+3', '@SUM(A1)', '\tx', '\rx']) assert.ok(csvCell(bad).startsWith("'") || csvCell(bad).startsWith('"\''), bad);
  assert.equal(csvCell(undefined), '');
  const csv = toCsv([{ n: '=HYPERLINK("http://evil")', t: 5 }], [{ key: 'n', label: 'Name' }, { key: 't', label: 'Total' }]);
  assert.equal(csv, `Name,Total\r\n"'=HYPERLINK(""http://evil"")",5\r\n`);
});

test('expiry, inactivity and device success reports', () => {
  const { reports, person, ev } = setup();
  const soon = person('Soon', 'Gone', { expiresAt: new Date(NOW + 5 * 24 * H).toISOString() });
  person('Far', 'Away', { expiresAt: new Date(NOW + 90 * 24 * H).toISOString() });
  const idle = person('Idle', 'Person', { employeeNo: 'E9' }); const busy = person('Busy', 'Bee');
  ev('gateIn', busy.id, 2); ev('gateIn', busy.id, 1, 'access_denied'); ev('office', busy.id, 1);
  assert.deepEqual(reports.upcomingExpiry(T, 30, NOW).map(x => x.name), ['Soon Gone']);
  assert.deepEqual(reports.inactivity(T, 7, NOW).map(x => x.name).sort(), ['Far Away', 'Idle Person', 'Soon Gone']);
  const ds = reports.deviceSuccess(T, undefined, undefined, NOW);
  assert.deepEqual(ds.map(d => [d.device, d.granted, d.denied, d.successRate]), [['Gate IN', 1, 1, '50%'], ['Gate OUT', 0, 0, ''], ['Office', 1, 0, '100%']]);
  void soon; void idle;
});

test('API: reports need a sign-in, are tenant-scoped, CSV export works and is audited', async () => {
  const { store, svc, reports, person, ev } = setup();
  const a = person('=Evil', 'Name'); ev('gateIn', a.id, 1);
  const server = createApi(svc, { tokens: { tokT: T, tokO: 'other' }, reports });
  await new Promise<void>(r => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (tok: string | null, p: string) => fetch(base + p, { headers: tok ? { authorization: 'Bearer ' + tok } : {} });
  const from = new Date(NOW - 5 * H).toISOString(), to = new Date(NOW).toISOString();
  assert.equal((await get(null, '/api/reports/onsite')).status, 401);
  const json = await (await get('tokT', `/api/reports/transactions?from=${from}&to=${to}`)).json() as any;
  assert.equal(json.rows.length, 1);
  assert.equal(((await (await get('tokO', `/api/reports/transactions?from=${from}&to=${to}`)).json()) as any).rows.length, 0);
  const csv = await get('tokT', `/api/reports/transactions?from=${from}&to=${to}&format=csv`);
  assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type')!, /text\/csv/); assert.match(csv.headers.get('content-disposition')!, /attachment/);
  const body = await csv.text();
  assert.ok(body.startsWith('Time,Device,Area,Direction,Event,Person,Credential,Reason\r\n'));
  assert.ok(body.includes("'=Evil Name"));                       // formula neutralised
  assert.ok(JSON.stringify(store.auditLog(T)).includes('report.export'));
  assert.equal((await get('tokT', '/api/reports/nonsense')).status, 404);
  assert.equal((await get('tokT', '/api/reports/transactions?from=bad')).status, 400);
  server.close();
});

test('dashboard: one call gives on-site counts, areas, movement, refusals and system health, per tenant', async t => {
  const { Store } = await import('../src/store.ts'); const { AccessService } = await import('../src/service.ts'); const { ReportService } = await import('../src/reports.ts');
  const { createApi } = await import('../src/api/server.ts'); const { SimulatorDriver } = await import('../src/drivers/simulator.ts');
  const store = new Store(), svc = new AccessService(store, { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } } as any, [1]);
  const server = createApi(svc, { tokens: { a: 'ta', b: 'tb' }, reports: new ReportService(store) }); await new Promise<void>(r => server.listen(0, r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as any).port}`, get = async (tok: string) => (await fetch(base + '/api/dashboard', { headers: { authorization: 'Bearer ' + tok } })).json() as Promise<any>;
  svc.addDevice('ta', { id: 'in', name: 'Gate in', vendor: 'simulator', host: 'h', direction: 'in', areaId: 'yard' }); svc.addDevice('ta', { id: 'out', name: 'Gate out', vendor: 'simulator', host: 'h', direction: 'out', areaId: 'yard' });
  const emp = svc.savePerson('ta', { firstName: 'Ann', lastName: 'A' }), con = svc.savePerson('ta', { firstName: 'Con', lastName: 'C', kind: 'contractor', company: 'KoolAir' }), gone = svc.savePerson('ta', { firstName: 'Left', lastName: 'L' }), old = svc.savePerson('ta', { firstName: 'Stale', lastName: 'S' });
  const now = Date.now(); let n = 0;
  const ev = (userId: string | undefined, dev: string, minsAgo: number, type = 'access_granted', extra: any = {}) => svc.ingestEvent('ta', { deviceId: dev, deviceEventId: String(++n), time: new Date(now - minsAgo * 60_000).toISOString(), type: type as any, userId, ...extra });
  ev(emp.id, 'in', 120); ev(con.id, 'in', 60); ev(gone.id, 'in', 200); ev(gone.id, 'out', 30); ev(old.id, 'in', 20 * 60);
  ev(undefined, 'in', 5, 'access_denied', { credentialType: 'card', reason: 'unknown card', cardNumber: '3207779226' });
  const d = await get('a');
  assert.deepEqual(d.onSite, { total: 2, employee: 1, contractor: 1, visitor: 0, stale: 1 });
  assert.deepEqual(d.areas, [{ area: 'yard', employee: 1, contractor: 1, visitor: 0, total: 2, limit: null }]);
  assert.deepEqual(d.people.map((p: any) => [p.name, p.stale]).sort(), [['Ann A', false], ['Con C', false], ['Stale S', true]]);
  assert.deepEqual(d.movements.map((m: any) => [m.person, m.direction, m.device]).slice(0, 2), [['Left L', 'out', 'Gate out'], ['Con C', 'in', 'Gate in']]);
  assert.deepEqual([d.refusals.length, d.refusals[0].reason, d.last24.denied, d.last24.granted], [1, 'unknown card (card ending 9226)', 1, 5]);
  assert.equal(JSON.stringify(d).includes('3207779226'), false, 'no full card number on the dashboard');
  assert.deepEqual([d.devices.total, d.devices.online, d.devices.offline, d.sync.notAccepted], [2, 2, 0, 0]);
  const other = await get('b');
  assert.deepEqual([other.onSite.total, other.people.length, other.movements.length, other.devices.total], [0, 0, 0, 0], 'another tenant sees nothing of this');
});
