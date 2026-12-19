import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { ShiftRegisterService } from '../src/shiftreg.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

// The WFM dashboard is one screen over figures the Time Register and Shift Register already work out.
// These checks pin the wiring: where it sits in the menu, who may open it, and that it shares the main dashboard's attendance figures.
const ui = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8'), api = fs.readFileSync(new URL('../src/api/server.ts', import.meta.url), 'utf8');

test('the dashboard is the first screen under WFM, before Time Register and Shift Register', () => {
  assert.match(ui, /wfm: \['wfmdash', 'tna', 'shiftreg'\]/);
  assert.match(ui, /k === 'wfmdash' \|\| k === 'visdash' \|\| k === 'evdash' \|\| k === 'accdash' \|\| k === 'repdash' \|\| k === 'peopledash' \? 'Dashboard'/);
  assert.match(ui, /async wfmdash\(\)/);
});
test('it is open to whoever may open Time Register, and to no one else', () => {
  assert.match(ui, /k === 'wfmdash' \? allowed\('tna'\)/);
  assert.match(api, /a === 'tna' && !\(m === 'GET' && \(b === 'shifts' \|\| b === 'rules'\)\) \? 'tna'/);   // the licence check covers tna\/dashboard
});
test('both dashboards take attendance from one calculation', () => {
  assert.equal(api.match(/attendanceNow\(now\)/g)?.length, 2);
  assert.equal(api.match(/const attendanceNow = /g)?.length, 1);
});
test('the roster part respects the Shift Register licence, a narrowed user type and a limited view; cost is for full administrators', () => {
  assert.match(api, /rosterOk = !!sr && \(!lic \|\| lic\.has\(tenant, 'shiftreg'\)\)/);
  assert.match(api, /sr!\.week\(tenant, start, keep, boss\)/);
  assert.match(api, /tna\.hotlist\(tenant, from7, today, actor, \{ own: false \}, now, only\)/);
});

test('API: the WFM dashboard gives Time Register and Shift Register figures, and leaves the roster out when there is no Shift Register', async t => {
  const T = 'acme', store = new Store(), host = { async driverFor(d: any) { const x = new SimulatorDriver(); await x.connect(d); return x; } };
  const svc = new AccessService(store, host as any, [1]), tna = new TnaService(svc), sr = new ShiftRegisterService(svc, tna);
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' }); svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  const office = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 5, graceEarlyMinutes: 5 });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'T', tna: true, shiftId: office.id }), ben = svc.savePerson(T, { firstName: 'Ben', lastName: 'T', tna: true, shiftId: office.id });
  // yesterday on the site's clock: Ann works a full day, Ben clocks in only
  const off = tna.rules(T).tzOffsetMinutes, local = new Date(Date.now() + off * 60_000), today = local.toISOString().slice(0, 10), yest = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  const at = (d: string, hm: string) => new Date(Date.parse(`${d}T${hm}:00Z`) - off * 60_000).toISOString(); let seq = 0;
  const punch = (p: { id: string }, dev: string, d: string, hm: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: at(d, hm), type: 'access_granted', userId: p.id });
  punch(ann, 'in', yest, '08:00'); punch(ann, 'out', yest, '17:00'); punch(ben, 'in', yest, '08:00');
  const serve = async (opts: any) => { const server = createApi(svc, { tokens: { tokT: T }, tna, ...opts }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; return { base, get: async (p: string) => (await fetch(base + p, { headers: { authorization: 'Bearer tokT' } })).json() as Promise<any> }; };
  const a = await serve({ shiftreg: sr }), d = await a.get('/api/tna/dashboard');
  assert.equal((await fetch(a.base + '/api/tna/dashboard')).status, 401);
  assert.equal(d.today, today); assert.equal(d.people, 2); assert.equal(d.days.length, 7); assert.equal(d.days[6].date, today);
  const y = d.days.find((x: any) => x.date === yest); assert.equal(y.present, 2); assert.equal(y.incomplete, 1);
  if (new Date(yest + 'T00:00:00Z').getUTCDay() % 6 !== 0) assert.equal(y.normalMin, 480);            // a weekday: eight hours of normal time
  assert.equal(d.approve.incomplete, 1); assert.ok(d.hotlist.counts.missing >= 1); assert.equal(d.hotlist.people, 2);
  assert.deepEqual(d.overtime.status.map((x: any) => x.status), ['Over a limit', 'In overtime', 'Approaching']);
  if (new Date(today + 'T00:00:00Z').getUTCDay() % 6 !== 0) { assert.equal(d.attendance.scheduled, 2); assert.equal(d.attendance.ontime + d.attendance.late + d.attendance.notin + d.attendance.later, 2); } assert.equal(d.attendance.out, 0);
  assert.deepEqual(d.periods, []); assert.equal(d.notes, null);                                       // no pay groups or note types here
  assert.equal(d.roster.thisWeek.days.length, 7); assert.equal(d.roster.nextWeek.start > d.roster.thisWeek.start, true); assert.equal(d.roster.thisWeek.drafts, 0);
  sr.assign(T, { start: d.roster.nextWeek.start, personId: ann.id, date: d.roster.nextWeek.start, shiftId: office.id }, 'tester');
  const d2 = await a.get('/api/tna/dashboard'); assert.equal(d2.roster.nextWeek.drafts, 1); assert.equal(d2.roster.nextWeek.days[0].people, 1); assert.equal(d2.roster.nextWeek.publishedAt, null);
  assert.equal((await (await serve({})).get('/api/tna/dashboard')).roster, null);
});

test('each sub dashboard takes its drawing helpers before it draws a panel', () => {
  for (const v of ['wfmdash', 'visdash', 'evdash']) { const body = ui.slice(ui.indexOf(`async ${v}() {`)), kit = body.indexOf('= dashKit()'), first = body.indexOf('panel('); assert.ok(kit > 0 && kit < first, v); }
});
