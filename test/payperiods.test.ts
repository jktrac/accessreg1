import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService, roundClock, roundMinutes } from '../src/tna.ts';
import { PayPeriodService, periodOvertime } from '../src/payperiods.ts';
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
  const tna = new TnaService(svc), pay = new PayPeriodService(svc, tna);
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' });
  svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  const shift = (extra: any = {}) => tna.saveShift(T, { name: 'Office ' + ++seq, start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5, 6], ...extra });
  const person = (first: string, shiftId: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId, ...extra });
  const punch = (p: { id: string }, dev: string, local: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(local), type: 'access_granted', userId: p.id });
  const day = (p: { id: string }, date: string) => tna.timesheet(T, date, date, p.id, NOW)[0];
  return { svc, tna, pay, shift, person, punch, day };
}

test('rounding: a remainder at or past the point rounds up, below it rounds down', () => {
  const at = (hhmm: string) => Date.parse('2026-11-02T' + hhmm + ':00Z') - 120 * 60_000, show = (t: number) => new Date(t + 120 * 60_000).toISOString().slice(11, 16);
  const r = { period: 15, point: 8 };
  assert.equal(show(roundClock(at('07:52'), r, 120)), '07:45');
  assert.equal(show(roundClock(at('07:53'), r, 120)), '08:00');
  assert.equal(show(roundClock(at('08:07'), r, 120)), '08:00');
  assert.equal(show(roundClock(at('23:58'), r, 120)), '00:00');   // rolls into the next day
  assert.equal(roundClock(at('08:07'), undefined, 120), at('08:07'));
  assert.equal(roundMinutes(487, { period: 15, point: 8 }), 480);
  assert.equal(roundMinutes(488, { period: 15, point: 8 }), 495);
  assert.equal(roundMinutes(488), 488);
});

test('rounding of clock-in, clock-out and time worked changes the hours but not the clockings shown', () => {
  const { tna, shift, person, punch, day } = setup(), a = person('Ann', shift().id);
  punch(a, 'in', '2026-11-02T07:53'); punch(a, 'out', '2026-11-02T17:06');
  assert.equal(day(a, '2026-11-02').workedMin, 493);                      // as clocked: 9 h 13 less the hour's break
  tna.setRules(T, { roundIn: { period: 15, point: 8 }, roundOut: { period: 15, point: 8 } });
  const r = day(a, '2026-11-02');
  assert.equal(r.workedMin, 480);                                          // 08:00 to 17:00
  assert.equal(r.firstIn, utc('2026-11-02T07:53')); assert.equal(r.lastOut, utc('2026-11-02T17:06'));
  tna.setRules(T, { roundIn: { period: 0, point: 0 } as any, roundOut: null as any, roundWorked: { period: 30, point: 30 } });
  assert.equal(tna.rules(T).roundIn, undefined);
  assert.equal(day(a, '2026-11-02').workedMin, 480);                      // 493 rounded down to the half hour
  assert.throws(() => tna.setRules(T, { roundIn: { period: 7, point: 3 } }), /round to/);
  assert.throws(() => tna.setRules(T, { roundIn: { period: 15, point: 16 } }), /rounding point/);
});

test('a shift that counts from its start ignores an early clock-in', () => {
  const { shift, person, punch, day } = setup(), plain = person('Ann', shift().id), strict = person('Ben', shift({ countFromStart: true }).id);
  for (const p of [plain, strict]) { punch(p, 'in', '2026-11-02T07:00'); punch(p, 'out', '2026-11-02T17:00'); }
  assert.equal(day(plain, '2026-11-02').workedMin, 540); assert.equal(day(plain, '2026-11-02').overtimeMin, 60);
  assert.equal(day(strict, '2026-11-02').workedMin, 480); assert.equal(day(strict, '2026-11-02').overtimeMin, 0);
});

test('extra time only after the shift end: an early start adds nothing, staying late does', () => {
  const { shift, person, punch, day } = setup(), s = shift({ extraAfterEndOnly: true }), a = person('Ann', s.id), b = person('Ben', s.id);
  punch(a, 'in', '2026-11-02T07:00'); punch(a, 'out', '2026-11-02T17:00');       // an hour early: capped at the shift's 8 hours
  punch(b, 'in', '2026-11-02T07:00'); punch(b, 'out', '2026-11-02T18:00');       // an hour early and an hour late: 8 + 1
  assert.equal(day(a, '2026-11-02').workedMin, 480); assert.equal(day(a, '2026-11-02').overtimeMin, 0);
  assert.equal(day(b, '2026-11-02').workedMin, 540); assert.equal(day(b, '2026-11-02').overtimeMin, 60);
});

test('late time that cannot be made up comes off the day, but time after the shift end still counts', () => {
  const { shift, person, punch, day } = setup(), s = shift({ lateNoMakeUp: true }), a = person('Ann', s.id), b = person('Ben', s.id);
  punch(a, 'in', '2026-11-02T08:30'); punch(a, 'out', '2026-11-02T17:00');       // 30 late: 7.5 h
  punch(b, 'in', '2026-11-02T08:30'); punch(b, 'out', '2026-11-02T17:30');       // 30 late, 30 after the end: 7.5 h + 0.5 h
  assert.equal(day(a, '2026-11-02').workedMin, 450);
  const r = day(b, '2026-11-02'); assert.equal(r.workedMin, 480); assert.equal(r.normalMin, 480); assert.equal(r.overtimeMin, 0); assert.equal(r.lateMin, 30);
});

test('period overtime: normal time over the limit becomes overtime, with grace and back-fill', () => {
  const g = { normalLimitMin: 2700, graceMin: 0, backfill: false };
  assert.deepEqual(periodOvertime(2880, 60, g), { normalMin: 2700, overtimeMin: 240, movedToOvertimeMin: 180, backfilledMin: 0 });
  assert.deepEqual(periodOvertime(2600, 60, g), { normalMin: 2600, overtimeMin: 60, movedToOvertimeMin: 0, backfilledMin: 0 });
  assert.deepEqual(periodOvertime(2730, 0, { ...g, graceMin: 30 }), { normalMin: 2730, overtimeMin: 0, movedToOvertimeMin: 0, backfilledMin: 0 });       // inside the grace: left alone
  assert.deepEqual(periodOvertime(2731, 0, { ...g, graceMin: 30 }), { normalMin: 2700, overtimeMin: 31, movedToOvertimeMin: 31, backfilledMin: 0 });      // past it: everything over the limit
  assert.deepEqual(periodOvertime(2600, 150, { ...g, backfill: true }), { normalMin: 2700, overtimeMin: 50, movedToOvertimeMin: 0, backfilledMin: 100 });
  assert.deepEqual(periodOvertime(2600, 40, { ...g, backfill: true }), { normalMin: 2640, overtimeMin: 0, movedToOvertimeMin: 0, backfilledMin: 40 });
  assert.deepEqual(periodOvertime(9000, 10, { graceMin: 0, backfill: false }), { normalMin: 9000, overtimeMin: 10, movedToOvertimeMin: 0, backfilledMin: 0 }); // no limit, no change
});

test('pay groups, generated periods, and a period summary and payroll file for the people of the group', () => {
  const { tna, pay, shift, person, punch } = setup(), s = shift();
  const a = person('Ann', s.id, { department: 'Stores' }), b = person('Ben', s.id, { department: 'Office' }), c = person('Cy', s.id);
  let st = pay.setGroups(T, { groups: [{ name: 'Weekly', cycle: 'week', normalLimitMin: 45 * 60, departments: ['Stores'] }, { name: 'Monthly', cycle: 'month', everyoneElse: true }] }, 'admin');
  const [weekly, monthly] = st.groups;
  assert.equal(pay.groupOf(a, st.groups)!.id, weekly.id); assert.equal(pay.groupOf(b, st.groups)!.id, monthly.id); assert.equal(pay.groupOf(c, st.groups)!.id, monthly.id);
  assert.deepEqual(pay.membership(T), { counts: { [weekly.id]: 1, [monthly.id]: 2 }, none: 0 });
  st = pay.generate(T, { groupId: weekly.id, from: '2026-11-02', count: 2 }, 'admin');
  assert.deepEqual(st.periods.map(p => [p.name, p.from, p.to]), [['Week ending 2026-11-08', '2026-11-02', '2026-11-08'], ['Week ending 2026-11-15', '2026-11-09', '2026-11-15']]);
  assert.throws(() => pay.generate(T, { groupId: weekly.id, from: '2026-11-05', count: 1 }, 'admin'), /already has a pay period/);
  st = pay.generate(T, { groupId: monthly.id, from: '2026-11-01', count: 1 }, 'admin');
  st = pay.generate(T, { groupId: monthly.id, from: '2026-12-26', count: 1 }, 'admin');
  assert.deepEqual(st.periods.filter(p => p.groupId === monthly.id).map(p => [p.name, p.from, p.to]), [['November 2026', '2026-11-01', '2026-11-30'], ['Month ending 2027-01-25', '2026-12-26', '2027-01-25']]);
  // Ann works Monday to Saturday, 8 paid hours a day: 48 hours, all of it normal time day by day.
  for (const d of ['02', '03', '04', '05', '06', '07']) { punch(a, 'in', `2026-11-${d}T08:00`); punch(a, 'out', `2026-11-${d}T17:00`); }
  punch(b, 'in', '2026-11-02T08:00'); punch(b, 'out', '2026-11-02T17:00');
  const week1 = st.periods.find(p => p.from === '2026-11-02')!, sum = pay.summary(T, week1.id, NOW);
  assert.deepEqual(sum.rows.map((r: any) => r.name), ['Ann T']);                                   // Ben is paid monthly
  assert.equal(sum.rows[0].workedNormalMin, 2880); assert.equal(sum.rows[0].normalMin, 2700); assert.equal(sum.rows[0].overtimeMin, 180); assert.equal(sum.rows[0].movedToOvertimeMin, 180);
  assert.equal(tna.summary(T, '2026-11-02', '2026-11-08', a.id, NOW)[0].normalMin, 2880);          // the ordinary summary is untouched
  const file = pay.payroll(T, week1.id, NOW);
  assert.equal(file.length, 1); assert.equal(file[0].normalHours, 45); assert.equal(file[0].overtimeHours, 3); assert.equal(file[0].payGroup, 'Weekly'); assert.equal(file[0].payPeriod, 'Week ending 2026-11-08');
  // A missing clock-out in the period stops the file, as it stops the ordinary export.
  punch(a, 'in', '2026-11-12T08:00');
  assert.throws(() => pay.payroll(T, st.periods.find(p => p.from === '2026-11-09')!.id, NOW), /missing clock-in or clock-out/);
  // Removing a group takes its periods with it; removing a period leaves the rest.
  st = pay.removePeriod(T, week1.id, 'admin'); assert.equal(st.periods.length, 3);
  st = pay.setGroups(T, { groups: [{ id: monthly.id, name: 'Monthly', cycle: 'month', everyoneElse: true }] }, 'admin');
  assert.deepEqual(st.periods.map(p => p.groupId), [monthly.id, monthly.id]);
  assert.throws(() => pay.setGroups(T, { groups: [{ name: 'A', cycle: 'week', everyoneElse: true }, { name: 'B', cycle: 'week', everyoneElse: true }] }, 'admin'), /only one pay group/);
  assert.throws(() => pay.setGroups(T, { groups: [{ name: 'A', cycle: 'week', backfill: true }] }, 'admin'), /need the normal time/);
  assert.throws(() => pay.setGroups(T, { groups: [{ name: 'A', cycle: 'year' }] }, 'admin'), /weekly, fortnightly or monthly/);
});
