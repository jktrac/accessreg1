import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { PayPeriodService } from '../src/payperiods.ts';
import { HourCategoryService } from '../src/hourcats.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';
let seq = 0;
// Week of Mon 2026-11-02 .. Sun 2026-11-08. Site clock = SAST (UTC+2).
const NOW = Date.parse('2026-11-20T12:00:00Z');
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();

function setup() {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const tna = new TnaService(svc), pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay);
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' });
  svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  const shift = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5] });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: shift.id, ...extra });
  const punch = (p: { id: string }, dev: string, local: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(local), type: 'access_granted', userId: p.id });
  const work = (p: { id: string }, date: string, a: string, b: string) => { punch(p, 'in', `${date}T${a}`); punch(p, 'out', `${date}T${b}`); };
  return { svc, tna, pay, hours, person, work };
}
const pick = (rows: any[], name: string) => Object.fromEntries(rows.filter(r => r.name === name).map(r => [r.code, r.totalMin]));

test('there is no limit on the number of hour categories: 250 are kept, in order, with their codes unique', () => {
  const { hours } = setup();
  const list = Array.from({ length: 250 }, (_, i) => ({ code: `C${String(i + 1).padStart(3, '0')}`, name: `Category ${i + 1}`, rate: 1 + (i % 4) * 0.5, payrollCode: String(4000 + i) }));
  const s = hours.setCategories(T, { categories: list }, 'admin');
  assert.equal(s.categories.length, 250); assert.equal(s.categories[249].code, 'C250'); assert.equal(s.categories[249].payrollCode, '4249'); assert.equal(s.categories[1].rate, 1.5);
  assert.equal(hours.settings(T).categories.length, 250);
  // Saving again with the ids keeps them; a new line gets a new id.
  const again = hours.setCategories(T, { categories: [...s.categories, { code: 'NEW', name: 'New one' }] }, 'admin');
  assert.equal(again.categories.length, 251); assert.equal(again.categories[0].id, s.categories[0].id); assert.equal(again.categories[250].rate, 1);
  assert.throws(() => hours.setCategories(T, { categories: [{ code: 'A', name: 'One' }, { code: 'a', name: 'Two' }] }, 'admin'), /used twice/);
  assert.throws(() => hours.setCategories(T, { categories: [{ code: 'has space', name: 'One' }] }, 'admin'), /a code is/);
  assert.throws(() => hours.setCategories(T, { categories: [{ code: 'A', name: '' }] }, 'admin'), /a name is needed/);
  assert.throws(() => hours.setCategories(T, { categories: [{ code: 'A', name: 'One', rate: 11 }] }, 'admin'), /rate is 0 to 10/);
});

test('with no categories, time is listed under its built-in names; allocated, it goes to the categories, overtime by the day it was worked', () => {
  const { tna, hours, person, work } = setup(), a = person('Ann');
  tna.setRules(T, { minOvertimeMinutes: 0 });
  work(a, '2026-11-02', '08:00', '17:00');     // Mon: 8 h normal
  work(a, '2026-11-03', '08:00', '19:00');     // Tue: 8 h normal, 2 h overtime
  work(a, '2026-11-07', '08:00', '12:00');     // Sat (a rest day): 4 h overtime
  work(a, '2026-11-08', '08:00', '11:00');     // Sun: 3 h Sunday time
  assert.deepEqual(pick(hours.totals(T, '2026-11-02', '2026-11-08', { now: NOW }), 'Ann T'), { NORMAL: 960, OVERTIME: 360, SUNDAY: 180 });
  const s = hours.setCategories(T, { categories: [{ code: 'NT', name: 'Normal' }, { code: 'OT1', name: 'Overtime 1.5', rate: 1.5 }, { code: 'OT2', name: 'Overtime 2', rate: 2 }, { code: 'SICK', name: 'Sick leave' }] }, 'admin');
  const id = (c: string) => s.categories.find(x => x.code === c)!.id;
  hours.setAllocation(T, { allocation: { normal: id('NT'), overtime: id('OT1'), sunday: id('OT2'), overtimeByDay: { 6: id('OT2') } } }, 'admin');
  const rows = hours.totals(T, '2026-11-02', '2026-11-08', { now: NOW });
  assert.deepEqual(pick(rows, 'Ann T'), { NT: 960, OT1: 120, OT2: 420 });                          // Saturday's overtime and Sunday's time both at double
  assert.equal(rows.find(r => r.code === 'OT2')!.rate, 2);
  assert.throws(() => hours.setAllocation(T, { allocation: { normal: 'nope' } }, 'admin'), /not in the list/);
  // A category that time is allocated to cannot be dropped from the list; an unused one can.
  assert.throws(() => hours.setCategories(T, { categories: s.categories.filter(c => c.code !== 'OT1') }, 'admin'), /has time allocated to it/);
  assert.equal(hours.setCategories(T, { categories: s.categories.filter(c => c.code !== 'SICK') }, 'admin').categories.length, 3);
});

test('hours added by hand: over a run of days, on the chosen weekdays, added to the totals, and removable', () => {
  const { tna, hours, person, work } = setup(), a = person('Ann'), b = person('Ben');
  const s = hours.setCategories(T, { categories: [{ code: 'SICK', name: 'Sick leave' }, { code: 'STBY', name: 'Standby', rate: 0.25 }, { code: 'OLD', name: 'Old', retired: true }] }, 'admin');
  const sick = s.categories[0], stby = s.categories[1];
  work(a, '2026-11-02', '08:00', '17:00');
  assert.deepEqual(hours.addEntries(T, { personIds: [a.id, b.id], categoryId: sick.id, from: '2026-11-03', to: '2026-11-09', minutes: 480, note: 'flu' }, 'admin', NOW), { added: 10, locked: 0 });   // Tue to Fri and the next Mon, for two people
  assert.deepEqual(hours.addEntries(T, { personIds: [a.id], categoryId: stby.id, from: '2026-11-07', to: '2026-11-08', minutes: 600, days: [0, 6] }, 'admin', NOW), { added: 2, locked: 0 });
  const rows = hours.totals(T, '2026-11-02', '2026-11-08', { now: NOW });
  assert.deepEqual(pick(rows, 'Ann T'), { SICK: 1920, STBY: 1200, NORMAL: 480 });
  assert.deepEqual(pick(rows, 'Ben T'), { SICK: 1920 });
  assert.equal(rows.find(r => r.name === 'Ann T' && r.code === 'STBY')!.rate, 0.25);
  assert.equal(hours.entries(T, '2026-11-03', '2026-11-03', a.id)[0].note, 'flu');
  assert.throws(() => hours.addEntries(T, { personIds: [a.id], categoryId: s.categories[2].id, from: '2026-11-03', minutes: 60 }, 'admin', NOW), /retired/);
  assert.throws(() => hours.addEntries(T, { personIds: [a.id], categoryId: sick.id, from: '2026-11-03', minutes: 1500 }, 'admin', NOW), /at most 24/);
  assert.throws(() => hours.addEntries(T, { personIds: [], categoryId: sick.id, from: '2026-11-03', minutes: 60 }, 'admin', NOW), /at least one person/);
  assert.throws(() => hours.setCategories(T, { categories: [s.categories[1]] }, 'admin'), /hours added by hand/);
  // An approved day takes no more hours.
  tna.approve(T, { from: '2026-11-02', to: '2026-11-02', personIds: [a.id] }, 'admin', NOW);
  assert.deepEqual(hours.addEntries(T, { personIds: [a.id], categoryId: sick.id, from: '2026-11-02', minutes: 60 }, 'admin', NOW), { added: 0, locked: 1 });
  const mine = hours.entries(T, '2026-11-01', '2026-11-30', b.id);
  assert.deepEqual(hours.removeEntries(T, { ids: mine.map(e => e.id) }, 'admin'), { removed: 5 });
  assert.deepEqual(pick(hours.totals(T, '2026-11-02', '2026-11-08', { now: NOW }), 'Ben T'), {});
});

test('a pay period: the group\'s own allocation, with period overtime and back-fill moved between the categories', () => {
  const { tna, pay, hours, person, work } = setup(), a = person('Ann', { department: 'Stores' }), b = person('Ben', { department: 'Office' });
  tna.setRules(T, { minOvertimeMinutes: 0 });
  const s = hours.setCategories(T, { categories: [{ code: 'NT', name: 'Normal' }, { code: 'OT1', name: 'Overtime 1.5', rate: 1.5 }, { code: 'OT2', name: 'Overtime 2', rate: 2 }, { code: 'ST-NT', name: 'Stores normal' }] }, 'admin'), id = (c: string) => s.categories.find(x => x.code === c)!.id;
  const g = pay.setGroups(T, { groups: [{ name: 'Stores weekly', cycle: 'week', normalLimitMin: 38 * 60, backfill: true, departments: ['Stores'] }, { name: 'Office', cycle: 'week', normalLimitMin: 45 * 60, backfill: true, departments: ['Office'] }] }, 'admin').groups;
  const per = pay.generate(T, { groupId: g[0].id, from: '2026-11-02', count: 1 }, 'admin').periods[0], perB = pay.generate(T, { groupId: g[1].id, from: '2026-11-02', count: 1 }, 'admin').periods.find(p => p.groupId === g[1].id)!;
  hours.setAllocation(T, { allocation: { normal: id('NT'), overtime: id('OT1'), overtimeByDay: { 6: id('OT2') } }, groupAllocation: { [g[0].id]: { normal: id('ST-NT') }, ghost: { normal: id('NT') } } }, 'admin');
  assert.deepEqual(Object.keys(hours.settings(T).groupAllocation), [g[0].id]);                       // a group that does not exist is dropped
  for (const d of ['02', '03', '04', '05', '06']) work(a, `2026-11-${d}`, '08:00', '17:00');       // Ann: 40 h normal, limit 38: 2 h move to overtime
  for (const d of ['02', '03', '04', '05']) work(b, `2026-11-${d}`, '08:00', '17:00');             // Ben: 32 h normal ...
  work(b, '2026-11-05', '17:30', '18:00');                                                          // (ignored: a second pair after the day's last out moves the last out to 18:00, so Thursday has 1 h overtime)
  work(b, '2026-11-07', '08:00', '14:00');                                                          // ... and Saturday at double: back-fill takes the cheaper overtime first
  const ra = hours.periodTotals(T, per.id, NOW); assert.equal(ra.group.name, 'Stores weekly');
  assert.deepEqual(pick(ra.rows, 'Ann T'), { 'ST-NT': 2280, OT1: 120 }); assert.equal(ra.rows.some(r => r.name === 'Ben T'), false);
  const rb = pick(hours.periodTotals(T, perB.id, NOW).rows, 'Ben T'), day = tna.timesheet(T, '2026-11-05', '2026-11-05', b.id, NOW)[0];
  const normal = 3 * 480 + day.normalMin, ot1 = day.overtimeMin, ot2 = 300 /* six hours less the hour's break */, short = 2700 - normal, fromOt1 = Math.min(short, ot1), fromOt2 = Math.min(short - fromOt1, ot2);
  assert.ok(ot1 > 0 && fromOt2 > 0 && fromOt2 === ot2);
  assert.deepEqual(rb, Object.fromEntries(Object.entries({ NT: normal + fromOt1 + fromOt2, OT1: ot1 - fromOt1, OT2: ot2 - fromOt2 }).filter(([, v]) => v)));
});
