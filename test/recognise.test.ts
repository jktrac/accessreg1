import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { RecognitionService, recogniseDays, bandWindows } from '../src/recognise.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';
let seq = 0;
const NOW = Date.parse('2026-11-20T12:00:00Z');
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString(), ms = (local: string) => Date.parse(utc(local));
function setup() {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const tna = new TnaService(svc), recog = new RecognitionService(svc, tna); tna.recog = recog;
  svc.addDevice(T, { id: 'clk', name: 'Clock', vendor: 'simulator', host: 'h', direction: 'both' });
  const mk = (name: string, start: string, end: string) => tna.saveShift(T, { name, start, end, breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5] });
  const early = mk('Early', '06:00', '14:00'), late = mk('Late', '14:00', '22:00'), night = mk('Night', '22:00', '06:00'), office = mk('Office', '08:00', '17:00');
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, ...extra });
  const punch = (p: { id: string }, local: string) => svc.ingestEvent(T, { deviceId: 'clk', deviceEventId: String(++seq), time: utc(local), type: 'access_granted', userId: p.id });
  const day = (p: { id: string }, date: string) => tna.timesheet(T, date, date, p.id, NOW)[0];
  const allDays = [0, 1, 2, 3, 4, 5, 6];
  const three = (extra: any = {}) => recog.set(T, { enabled: true, profiles: [{ name: 'Three shifts', everyoneElse: true, ...extra, rules: [
    { shiftId: early.id, days: allDays, holidays: true, bands: [{ from: '05:00', to: '07:00' }, { from: '13:30', to: '15:30' }] },
    { shiftId: late.id, days: allDays, holidays: true, bands: [{ from: '13:00', to: '15:00' }, { from: '21:30', to: '23:30' }] },
    { shiftId: night.id, days: allDays, holidays: true, bands: [{ from: '21:00', to: '23:00' }, { from: '05:30', to: '07:30' }] }] }] }, 'admin');
  return { svc, tna, recog, early, late, night, office, person, punch, day, three };
}

test('band windows: a band earlier in the day than the one before it is on the next day', () => {
  const w = bandWindows({ bands: [{ from: '21:00', to: '23:00' }, { from: '05:30', to: '07:30' }] }, '2026-11-02', 120);
  assert.deepEqual(w.map(x => [x.a, x.b]), [[ms('2026-11-02T21:00'), ms('2026-11-02T23:00')], [ms('2026-11-03T05:30'), ms('2026-11-03T07:30')]]);
  const over = bandWindows({ bands: [{ from: '23:30', to: '00:30' }] }, '2026-11-02', 120); assert.deepEqual([over[0].a, over[0].b], [ms('2026-11-02T23:30'), ms('2026-11-03T00:30')]);
});

test('the first rule whose every band has a clocking gives the day its shift; the morning out of a night shift is not read as the next day\'s early in', () => {
  const R = (shiftId: string, bands: [string, string][], days = [0, 1, 2, 3, 4, 5, 6], holidays = false) => ({ id: shiftId, shiftId, days, holidays, bands: bands.map(([from, to]) => ({ from, to })) });
  const rules = [R('early', [['05:00', '07:00'], ['13:30', '15:30']]), R('late', [['13:00', '15:00'], ['21:30', '23:30']]), R('night', [['21:00', '23:00'], ['05:30', '07:30']]), R('halfday', [['05:00', '07:00']], [6])];
  const times = [ms('2026-11-02T05:55'), ms('2026-11-02T14:05'), ms('2026-11-03T13:50'), ms('2026-11-03T22:10'), ms('2026-11-04T21:50'), ms('2026-11-05T06:10'), ms('2026-11-07T05:50'), ms('2026-11-07T10:00')];
  const got = recogniseDays(rules, times, '2026-11-01', '2026-11-08', 120, () => false);
  assert.deepEqual([...got], [['2026-11-02', 'early'], ['2026-11-03', 'late'], ['2026-11-04', 'night'], ['2026-11-07', 'halfday']]);       // nothing on the 5th: its 06:10 belongs to the night before
  // On a public holiday only rules ticked for holidays apply, whatever the weekday.
  assert.deepEqual([...recogniseDays(rules, times, '2026-11-02', '2026-11-02', 120, () => true)], []);
  assert.deepEqual([...recogniseDays([R('early', [['05:00', '07:00']], [], true)], times, '2026-11-02', '2026-11-02', 120, () => true)], [['2026-11-02', 'early']]);
});

test('on the timesheet: the recognised shift decides hours, lateness and the night that runs into the next morning', () => {
  const { three, person, punch, day, early, tna } = setup(), a = person('Ann');
  tna.setRules(T, { minOvertimeMinutes: 0 });
  punch(a, '2026-11-02T06:10'); punch(a, '2026-11-02T14:00');     // early, 10 late
  punch(a, '2026-11-03T14:00'); punch(a, '2026-11-03T22:30');     // late, half an hour over
  punch(a, '2026-11-04T22:00'); punch(a, '2026-11-05T06:00');     // night
  assert.equal(day(a, '2026-11-02').shift, '(no shift)');           // recognition not set up yet, and no shift on record
  three();
  const mon = day(a, '2026-11-02'); assert.equal(mon.shift, 'Early'); assert.equal(mon.recognised, true); assert.equal(mon.lateMin, 10); assert.equal(mon.scheduledMin, 420); assert.equal(mon.status, 'present');
  const tue = day(a, '2026-11-03'); assert.equal(tue.shift, 'Late'); assert.equal(tue.normalMin, 420); assert.equal(tue.overtimeMin, 30);
  const wed = day(a, '2026-11-04'); assert.equal(wed.shift, 'Night'); assert.equal(wed.workedMin, 420); assert.equal(wed.lastOut, utc('2026-11-05T06:00'));
  const thu = day(a, '2026-11-05'); assert.equal(thu.recognised, undefined); assert.equal(thu.firstIn, undefined);                    // the morning clocking went to Wednesday's night shift
  assert.throws(() => tna.deleteShift(T, early.id), /used by automatic shift recognition \(Three shifts\)/);
});

test('who it applies to: a profile by department, the shift on record when no rule matches, and off when switched off', () => {
  const { three, recog, person, punch, day, office } = setup(), a = person('Ann', { department: 'Plant', shiftId: office.id }), b = person('Ben', { department: 'Admin', shiftId: office.id });
  three({ everyoneElse: false, departments: ['Plant'] });
  for (const p of [a, b]) { punch(p, '2026-11-02T06:00'); punch(p, '2026-11-02T14:00'); }
  punch(a, '2026-11-03T09:30'); punch(a, '2026-11-03T16:00');       // fits no rule
  assert.equal(day(a, '2026-11-02').shift, 'Early'); assert.equal(day(b, '2026-11-02').shift, 'Office');
  const tue = day(a, '2026-11-03'); assert.equal(tue.shift, 'Office'); assert.equal(tue.recognised, undefined); assert.equal(tue.lateMin, 90);
  recog.set(T, { ...recog.settings(T), enabled: false }, 'admin');
  assert.equal(day(a, '2026-11-02').shift, 'Office');
  assert.equal(recog.settings(T).profiles[0].rules.length, 3);       // switched off, not lost
});

test('the set-up is checked', () => {
  const { recog, early, person } = setup(), ok = { shiftId: early.id, days: [1], holidays: false, bands: [{ from: '05:00', to: '07:00' }] };
  const bad = (rule: any, re: RegExp) => assert.throws(() => recog.set(T, { enabled: true, profiles: [{ name: 'P', rules: [rule] }] }, 'admin'), re);
  bad({ ...ok, shiftId: 'nope' }, /choose a shift/); bad({ ...ok, days: [], holidays: false }, /at least one day/); bad({ ...ok, bands: [] }, /1 to 8 time bands/); bad({ ...ok, bands: [{ from: '05:00', to: '05:00' }] }, /must differ/); bad({ ...ok, bands: [{ from: '05:00', to: '20:00' }] }, /longer than 12 hours/); bad({ ...ok, days: [9] }, /0 \(Sunday\) to 6/);
  assert.throws(() => recog.set(T, { enabled: true, profiles: [{ name: 'P', rules: [] }, { name: 'p', rules: [] }] }, 'admin'), /two profiles/);
  assert.throws(() => recog.set(T, { enabled: true, profiles: [{ name: 'A', everyoneElse: true, rules: [] }, { name: 'B', everyoneElse: true, rules: [] }] }, 'admin'), /only one profile/);
  const a = person('Ann'); recog.set(T, { enabled: true, profiles: [{ name: 'P', people: [a.id], rules: [ok] }] }, 'admin');
  assert.equal(recog.forget(T, a.id), 1); assert.deepEqual(recog.settings(T).profiles[0].people, []);
});

test('a run of night shifts is recognised the same whether one day or the whole week is asked for', () => {
  const { tna, recog, night, early, person, punch } = setup(), a = person('Ann');
  recog.set(T, { enabled: true, profiles: [{ name: 'P', everyoneElse: true, rules: [
    { shiftId: night.id, days: [0, 1, 2, 3, 4, 5, 6], holidays: true, bands: [{ from: '21:00', to: '23:00' }, { from: '05:30', to: '07:30' }] },
    { shiftId: early.id, days: [0, 1, 2, 3, 4, 5, 6], holidays: true, bands: [{ from: '05:00', to: '07:00' }] }] }] }, 'admin');     // a one-band rule that a night worker's morning clock-out could be mistaken for
  for (const d of ['02', '03', '04', '05']) { punch(a, `2026-11-${d}T22:00`); punch(a, `2026-11-${String(Number(d) + 1).padStart(2, '0')}T06:00`); }
  const week = tna.timesheet(T, '2026-11-02', '2026-11-06', a.id, NOW).map(r => r.shift);
  assert.deepEqual(week, ['Night', 'Night', 'Night', 'Night', '(no shift)']);
  for (const [i, d] of ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'].entries()) assert.equal(tna.timesheet(T, d, d, a.id, NOW)[0].shift, week[i], d);
});
