import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { PayPeriodService } from '../src/payperiods.ts';
import { HourCategoryService } from '../src/hourcats.ts';
import { PersonRuleService } from '../src/personrules.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', NOW = Date.parse('2026-11-20T12:00:00Z');
let seq = 0;
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
function setup(limitMin?: number) {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), tna = new TnaService(svc), pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay), pr = new PersonRuleService(svc, hours);
  tna.personRules = pr; hours.personRules = pr; pay.limitFor = (t, id, g, f, to) => pr.limitFor(t, id, g, f, to);
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' }); svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  tna.setRules(T, { minOvertimeMinutes: 0 });
  const shift = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5, 6] });
  const person = (first: string) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: shift.id });
  const punch = (p: { id: string }, dev: string, date: string, t: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(`${date}T${t}`), type: 'access_granted', userId: p.id });
  const work = (p: { id: string }, date: string, a: string, b: string) => { punch(p, 'in', date, a); punch(p, 'out', date, b); };
  const g = pay.setGroups(T, { groups: [{ name: 'Weekly', cycle: 'week', everyoneElse: true, ...(limitMin !== undefined ? { normalLimitMin: limitMin } : {}) }] }, 'admin').groups[0], period = pay.generate(T, { groupId: g.id, from: '2026-11-02', count: 1 }, 'admin').periods[0];
  const cats = hours.setCategories(T, { categories: [{ code: 'OT15', name: 'Overtime 1.5', rate: 1.5 }, { code: 'OT20', name: 'Overtime 2.0', rate: 2 }, { code: 'SAT', name: 'Saturday time', rate: 1.5 }, { code: 'LEAVE', name: 'Annual leave', rate: 1, reducesPeriodLimit: true }] }, 'admin').categories;
  return { svc, tna, pay, hours, pr, person, punch, work, period, cat: (c: string) => cats.find(x => x.code === c)!.id };
}
const day = (tna: TnaService, p: { id: string }, d: string) => tna.timesheet(T, d, d, p.id, NOW)[0];
const tot = (hours: HourCategoryService, from: string, to: string, p: { id: string }) => Object.fromEntries(hours.totals(T, from, to, { now: NOW }).filter(r => r.personId === p.id).map(r => [r.code, r.totalMin]));

test('a rule is checked, can be set for several people at once, and an empty rule takes it off', () => {
  const { pr, person, cat } = setup(), a = person('Ann'), b = person('Ben');
  assert.throws(() => pr.set(T, { personId: a.id, rule: { count: 'sometimes' } }, 'admin'), /first clocking to last/);
  assert.throws(() => pr.set(T, { personId: a.id, rule: { bonusBreakMin: 999 } }, 'admin'), /0 to 240/);
  assert.throws(() => pr.set(T, { personId: a.id, rule: { normalByDay: { 6: 'nope' } } }, 'admin'), /choose an hour category/);
  assert.throws(() => pr.set(T, { personId: 'nobody', rule: { count: 'pairs' } }, 'admin'), /no such person/);
  assert.deepEqual(pr.set(T, { personIds: [a.id, b.id], rule: { count: 'pairs', normalByDay: { 6: cat('SAT') }, note: 'contract' } }, 'admin'), { people: 2, cleared: false });
  assert.deepEqual(pr.of(T, b.id), { count: 'pairs', normalByDay: { 6: cat('SAT') }, note: 'contract' }); assert.equal(pr.list(T).length, 2);
  assert.deepEqual(pr.set(T, { personId: a.id, rule: {} }, 'admin'), { people: 1, cleared: true }); assert.deepEqual(pr.of(T, a.id), {}); assert.equal(pr.list(T).length, 1);
  assert.equal(pr.eraseOf(T, b.id), 1); assert.deepEqual(pr.copyOf(T, b.id), []);
});

test('how the day is counted can differ for one person: first clocking to last, or only the time between clocking in and out', () => {
  const { tna, pr, person, punch } = setup(), a = person('Ann'), b = person('Ben');
  for (const p of [a, b]) { punch(p, 'in', '2026-11-03', '08:00'); punch(p, 'out', '2026-11-03', '10:00'); punch(p, 'in', '2026-11-03', '13:00'); punch(p, 'out', '2026-11-03', '17:00'); }   // away for 3 hours
  assert.equal(day(tna, a, '2026-11-03').workedMin, 480, 'the site pays first to last, less the hour\'s break');
  pr.set(T, { personId: a.id, rule: { count: 'pairs' } }, 'admin');
  assert.equal(day(tna, a, '2026-11-03').workedMin, 360, 'for Ann only the time on site counts'); assert.equal(day(tna, b, '2026-11-03').workedMin, 480, 'Ben is as before');
  tna.setRules(T, { deductTimeOffSite: true }); pr.set(T, { personId: b.id, rule: { count: 'firstLast' } }, 'admin');
  assert.equal(day(tna, b, '2026-11-03').workedMin, 480, 'and the other way round where the site deducts time off site'); assert.equal(day(tna, a, '2026-11-03').workedMin, 360);
});

test('bonus break time pays part of the unpaid break; normal time up to so many hours on a day sends the rest to overtime', () => {
  const { tna, pr, person, work } = setup(), a = person('Ann'), b = person('Ben');
  for (const p of [a, b]) { work(p, '2026-11-03', '08:00', '17:00'); work(p, '2026-11-06', '08:00', '17:00'); }
  pr.set(T, { personId: a.id, rule: { bonusBreakMin: 20, normalUpToByDay: { 5: 300 } } }, 'admin');
  const tue = day(tna, a, '2026-11-03'), fri = day(tna, a, '2026-11-06');
  assert.deepEqual([tue.workedMin, tue.normalMin, tue.overtimeMin], [500, 480, 20], '20 minutes of the break are paid, and fall after the shift\'s 8 hours');
  assert.deepEqual([fri.workedMin, fri.normalMin, fri.overtimeMin], [500, 300, 200], 'on a Friday normal time stops at 5 hours for Ann');
  const ben = day(tna, b, '2026-11-06'); assert.deepEqual([ben.workedMin, ben.normalMin, ben.overtimeMin], [480, 480, 0]);
});

test('a person\'s own categories: what normal time on a day counts as, and where their overtime goes', () => {
  const { hours, pr, person, work, cat } = setup(), a = person('Ann'), b = person('Ben');
  hours.setAllocation(T, { allocation: { overtime: cat('OT15') } }, 'admin');
  for (const p of [a, b]) { work(p, '2026-11-03', '08:00', '19:00'); work(p, '2026-11-07', '08:00', '17:00'); }                  // Tuesday with 2 h overtime; a Saturday
  pr.set(T, { personId: a.id, rule: { normalByDay: { 6: cat('SAT') }, allocation: { overtime: cat('OT20') } } }, 'admin');
  assert.deepEqual(tot(hours, '2026-11-02', '2026-11-08', a), { NORMAL: 480, OT20: 120, SAT: 480 });
  assert.deepEqual(tot(hours, '2026-11-02', '2026-11-08', b), { NORMAL: 960, OT15: 120 });
  const d = hours.daily(T, '2026-11-07', '2026-11-07', { now: NOW }).find(x => x.personId === a.id)!; assert.deepEqual(d.mins, { [cat('SAT')]: 480 }, 'the day-by-day view used for job costing agrees');
});

test('the limit on normal time in a pay period: a person\'s own takes the place of the pay group\'s, and leave reduces it', () => {
  const { hours, pay, pr, person, work, period, cat } = setup(40 * 60), a = person('Ann'), b = person('Ben'), c = person('Cy');
  for (const p of [a, b]) for (const d of ['02', '03', '04', '05', '06', '07']) work(p, `2026-11-${d}`, '08:00', '17:00');        // 48 hours of normal time
  for (const d of ['02', '03', '04', '05', '07']) work(c, `2026-11-${d}`, '08:00', '17:00');                                      // 40 hours, and Friday on leave
  hours.addEntries(T, { personIds: [c.id], from: '2026-11-06', to: '2026-11-06', categoryId: cat('LEAVE'), minutes: 480 }, 'admin', NOW);
  pr.set(T, { personId: a.id, rule: { periodLimitMin: 45 * 60 } }, 'admin');
  const row = (p: { id: string }) => { const r: any = pay.summary(T, period.id, NOW).rows.find((x: any) => x.personId === p.id); return [r.normalMin, r.overtimeMin]; };
  assert.deepEqual(row(a), [2700, 180], 'Ann: 45 hours of normal time, 3 of overtime'); assert.deepEqual(row(b), [2400, 480], 'Ben: the group\'s 40 hours');
  assert.deepEqual(row(c), [1920, 480], 'Cy: the day\'s leave takes 8 hours off the 40, so the Saturday is overtime');
  const t = Object.fromEntries(hours.periodTotals(T, period.id, NOW).rows.filter(r => r.personId === c.id).map(r => [r.code, r.totalMin])); assert.deepEqual(t, { NORMAL: 1920, OVERTIME: 480, LEAVE: 480 });
  assert.equal(pr.limitFor(T, b.id, { normalLimitMin: undefined }, period.from, period.to), undefined, 'no limit anywhere stays no limit');
});
