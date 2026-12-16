import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';
let seq = 0;
// Week of Mon 2026-11-02 .. Sun 2026-11-08. Site clock = SAST (UTC+2).
const NOW_AFTER = Date.parse('2026-11-12T12:00:00Z');
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();

function setup() {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const tna = new TnaService(svc);
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' });
  svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  svc.addDevice(T, { id: 'both', name: 'Both', vendor: 'simulator', host: 'h', direction: 'both' });
  const office = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 5, graceEarlyMinutes: 5 });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: office.id, ...extra });
  const punch = (p: { id: string }, dev: string, local: string, tenant = T) =>
    svc.ingestEvent(tenant, { deviceId: dev, deviceEventId: String(++seq), time: utc(local), type: 'access_granted', userId: p.id });
  const day = (rows: any[], pid: string, date: string) => rows.find(r => r.personId === pid && r.date === date);
  return { store, svc, tna, office, person, punch, day };
}

test('a full week: late, early, overtime (rounded), absent, holiday, Saturday, Sunday', () => {
  const { tna, person, punch, day } = setup();
  tna.setRules(T, { overtimeRoundMinutes: 30, holidays: ['2026-11-06'] });
  const a = person('Ann');
  punch(a, 'in', '2026-11-02T07:58'); punch(a, 'out', '2026-11-02T17:05');   // Mon: on time, 7 min extra is below the 15 min minimum
  punch(a, 'in', '2026-11-03T08:20'); punch(a, 'out', '2026-11-03T16:30');   // Tue: 20 late, 30 early
  punch(a, 'in', '2026-11-04T08:00'); punch(a, 'out', '2026-11-04T19:20');   // Wed: 140 extra -> rounds down to 120
  /* Thu: nothing -> absent */
  punch(a, 'in', '2026-11-06T08:00'); punch(a, 'out', '2026-11-06T12:00');   // Fri: public holiday
  punch(a, 'in', '2026-11-07T09:00'); punch(a, 'out', '2026-11-07T12:00');   // Sat: rest day
  punch(a, 'in', '2026-11-08T10:00'); punch(a, 'out', '2026-11-08T14:00');   // Sun
  const rows = tna.timesheet(T, '2026-11-02', '2026-11-08', undefined, NOW_AFTER);
  const mon = day(rows, a.id, '2026-11-02'), tue = day(rows, a.id, '2026-11-03'), wed = day(rows, a.id, '2026-11-04');
  assert.deepEqual([mon.workedMin, mon.normalMin, mon.overtimeMin, mon.lateMin, mon.earlyMin, mon.status], [487, 480, 0, 0, 0, 'present']);
  assert.deepEqual([tue.workedMin, tue.normalMin, tue.lateMin, tue.earlyMin], [430, 430, 20, 30]);
  assert.deepEqual([wed.workedMin, wed.normalMin, wed.overtimeMin], [620, 480, 120]);
  assert.equal(day(rows, a.id, '2026-11-05').status, 'absent');
  const fri = day(rows, a.id, '2026-11-06'); assert.deepEqual([fri.dayType, fri.scheduledMin, fri.holidayMin, fri.status], ['holiday', 0, 240, 'worked_rest']);
  const sat = day(rows, a.id, '2026-11-07'); assert.deepEqual([sat.dayType, sat.overtimeMin], ['rest', 180]);
  const sun = day(rows, a.id, '2026-11-08'); assert.deepEqual([sun.dayType, sun.sundayMin], ['sunday', 240]);
  const [s] = tna.summary(T, '2026-11-02', '2026-11-08', undefined, NOW_AFTER);
  assert.deepEqual([s.daysWorked, s.daysAbsent, s.normalMin, s.overtimeMin, s.sundayMin, s.holidayMin, s.lateCount], [6, 1, 1390, 300, 240, 240, 1]);
  const [pay] = tna.payroll(T, '2026-11-02', '2026-11-08', NOW_AFTER);
  assert.deepEqual([pay.normalHours, pay.overtimeHours, pay.sundayHours, pay.holidayHours], [23.17, 5, 4, 4]);
});

test('someone whose shift includes Sunday is not paid the Sunday rate', () => {
  const { tna, person, punch, day } = setup();
  const seven = tna.saveShift(T, { name: 'Shopfloor', start: '08:00', end: '16:00', days: [0, 1, 2, 3, 4, 5, 6] });
  const a = person('Sam', { shiftId: seven.id });
  punch(a, 'in', '2026-11-08T08:00'); punch(a, 'out', '2026-11-08T16:00');
  const r = day(tna.timesheet(T, '2026-11-02', '2026-11-08', undefined, NOW_AFTER), a.id, '2026-11-08');
  assert.deepEqual([r.dayType, r.sundayMin, r.normalMin], ['weekday', 0, 480]);
});

test('incomplete days: shown, block payroll, fixable by an audited adjustment with a note', () => {
  const { store, tna, person, punch, day } = setup();
  const b = person('Bob'); punch(b, 'in', '2026-11-02T08:00');
  let rows = tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER);
  assert.deepEqual([day(rows, b.id, '2026-11-02').status, day(rows, b.id, '2026-11-02').note], ['incomplete', 'missing clock-out']);
  assert.equal(tna.report(T, 'incomplete', '2026-11-02', '2026-11-02', NOW_AFTER).length, 1);
  assert.throws(() => tna.payroll(T, '2026-11-02', '2026-11-02', NOW_AFTER), /missing clock-in or clock-out/);
  assert.throws(() => tna.adjust(T, { personId: b.id, date: '2026-11-02', lastOut: utc('2026-11-02T17:00'), note: ' ' }, 'adm', NOW_AFTER), /note/);
  assert.throws(() => tna.adjust(T, { personId: b.id, date: '2026-11-02', firstIn: utc('2026-11-02T10:00'), lastOut: utc('2026-11-02T09:00'), note: 'x' }, 'adm', NOW_AFTER), /after firstIn/);
  assert.throws(() => tna.adjust(T, { personId: b.id, date: '2026-11-02', lastOut: utc('2027-12-01T10:00'), firstIn: utc('2027-12-01T08:00'), note: 'x' }, 'adm', NOW_AFTER), /future/);
  tna.adjust(T, { personId: b.id, date: '2026-11-02', lastOut: utc('2026-11-02T17:00'), note: 'forgot to clock out, confirmed by supervisor' }, 'adm', NOW_AFTER);
  rows = tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER);
  const r = day(rows, b.id, '2026-11-02'); assert.deepEqual([r.status, r.workedMin, r.edited], ['present', 480, true]);
  assert.equal(tna.payroll(T, '2026-11-02', '2026-11-02', NOW_AFTER)[0].normalHours, 8);
  assert.ok(JSON.stringify(store.auditLog(T)).includes('tna.adjust'));
  tna.removeAdjustment(T, b.id, '2026-11-02', 'adm');
  assert.equal(day(tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER), b.id, '2026-11-02').status, 'incomplete');
});

test('night shift: early-morning clock-out belongs to the shift that began the evening before', () => {
  const { tna, person, punch, day } = setup();
  const night = tna.saveShift(T, { name: 'Night', start: '22:00', end: '06:00' });
  const c = person('Cy', { shiftId: night.id });
  punch(c, 'in', '2026-11-02T21:55'); punch(c, 'out', '2026-11-03T06:10');
  const r = day(tna.timesheet(T, '2026-11-02', '2026-11-03', undefined, NOW_AFTER), c.id, '2026-11-02');
  assert.deepEqual([r.status, r.workedMin, r.scheduledMin, r.overtimeMin, r.lateMin, r.earlyMin], ['present', 495, 480, 15, 0, 0]);
});

test('single clock reader (direction both) alternates in/out', () => {
  const { tna, person, punch, day } = setup();
  const d = person('Dee');
  for (const t of ['08:00', '12:00', '13:00', '17:00']) punch(d, 'both', `2026-11-02T${t}`);
  const r = day(tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER), d.id, '2026-11-02');
  assert.deepEqual([r.status, r.workedMin, r.normalMin], ['present', 480, 480]);
});

test('today in progress is not an error; future days are not absences; people not linked to T&A are ignored', () => {
  const { tna, person, punch, day, svc } = setup();
  const e = person('Eve'); punch(e, 'in', '2026-11-02T07:55');
  const other = svc.savePerson(T, { firstName: 'No', lastName: 'Tna' }); punch(other, 'in', '2026-11-02T08:00');
  const now = Date.parse('2026-11-02T08:00:00Z'); // 10:00 local Monday
  const rows = tna.timesheet(T, '2026-11-02', '2026-11-04', undefined, now);
  assert.equal(day(rows, e.id, '2026-11-02').status, 'future'); assert.match(day(rows, e.id, '2026-11-02').note, /in progress/);
  assert.equal(day(rows, e.id, '2026-11-03').status, 'future');
  assert.equal(rows.some(r => r.personId === other.id), false);
  assert.doesNotThrow(() => tna.payroll(T, '2026-11-02', '2026-11-04', now));
});

test('tenants are isolated', () => {
  const { tna, person, punch } = setup();
  const a = person('Ann'); punch(a, 'in', '2026-11-02T08:00'); punch(a, 'out', '2026-11-02T17:00');
  assert.equal(tna.timesheet('other', '2026-11-02', '2026-11-02', undefined, NOW_AFTER).length, 0);
  assert.equal(tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER).length, 1);
});

test('reports: late, early, absent, present, overtime, first-in/last-out, hours', () => {
  const { tna, person, punch } = setup();
  const a = person('Ann'), z = person('Zed');
  punch(a, 'in', '2026-11-02T08:30'); punch(a, 'out', '2026-11-02T16:00');
  punch(z, 'in', '2026-11-02T08:00'); punch(z, 'out', '2026-11-02T18:00');
  const r = (k: string) => tna.report(T, k, '2026-11-02', '2026-11-02', NOW_AFTER);
  assert.deepEqual(r('late').map((x: any) => [x.name, x.lateMin]), [['Ann T', 30]]);
  assert.deepEqual(r('early').map((x: any) => [x.name, x.earlyMin]), [['Ann T', 60]]);
  assert.deepEqual(r('overtime').map((x: any) => [x.name, x.overtimeHours]), [['Zed T', 1]]);
  assert.equal(r('present').length, 2); assert.equal(r('absent').length, 0); assert.equal(r('firstinlastout').length, 2);
  assert.equal(r('hours').length, 2);
  assert.throws(() => tna.report(T, 'nonsense', '2026-11-02', '2026-11-02'), HttpError);
});

test('configuration is validated; shifts in use cannot be deleted; unknown shifts rejected', () => {
  const { tna, person, office, svc } = setup();
  assert.throws(() => tna.setRules(T, { overtimeRate: 0.5 }), /between 1 and 5/);
  assert.throws(() => tna.setRules(T, { holidays: ['25-12-2026'] }), /YYYY-MM-DD/);
  assert.throws(() => tna.setRules(T, { tzOffsetMinutes: 9999 }), /tzOffset/);
  assert.equal(tna.setRules(T, { holidays: ['2026-12-26', '2026-12-25', '2026-12-25'] }).holidays.length, 2);
  assert.throws(() => tna.saveShift(T, { name: 'x', start: '8:00', end: '17:00' }), /HH:MM/);
  assert.throws(() => tna.saveShift(T, { name: 'x', start: '08:00', end: '08:00' }), /same time/);
  assert.throws(() => tna.saveShift(T, { name: 'x', start: '08:00', end: '09:00', breakMinutes: 90 }), /break/);
  person('Ann');
  assert.throws(() => tna.deleteShift(T, office.id), /assigned to/);
  assert.throws(() => svc.savePerson(T, { firstName: 'A', lastName: 'B', shiftId: 'nope' }), /unknown shift/);
  assert.throws(() => tna.timesheet(T, '2026-01-01', '2026-06-01'), /63 days/);
  assert.throws(() => tna.timesheet(T, 'bad', '2026-06-01'), /YYYY-MM-DD/);
});

test('API: payroll CSV is audited, neutralises formulas, and refuses when days are incomplete', async () => {
  const { store, svc, tna, person, punch } = setup();
  const a = person('=Evil', { employeeNo: 'E1' });
  // a week in the past relative to the real clock
  punch(a, 'in', '2026-10-19T08:00'); punch(a, 'out', '2026-10-19T17:00');
  const server = createApi(svc, { tokens: { tokT: T }, tna });
  await new Promise<void>(r => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (p: string) => fetch(base + p, { headers: { authorization: 'Bearer tokT' } });
  const ok = await get('/api/tna/payroll?from=2026-10-19&to=2026-10-19&format=csv');
  assert.equal(ok.status, 200);
  const csv = await ok.text();
  assert.ok(csv.startsWith('employeeNo,name,normalHours,overtimeHours')); assert.ok(csv.includes("'=Evil T"));
  assert.ok(JSON.stringify(store.auditLog(T)).includes('tna.export'));
  punch(a, 'in', '2026-10-20T08:00');
  const bad = await get('/api/tna/payroll?from=2026-10-19&to=2026-10-20');
  assert.equal(bad.status, 409); assert.match(((await bad.json()) as any).error, /missing clock/);
  assert.equal((await get('/api/tna/timesheet?from=bad')).status, 400);
  assert.equal((await fetch(base + '/api/tna/shifts')).status, 401);
  server.close();
});

test('double taps are ignored, excluded readers do not count, time off site can be deducted, unworked holidays can be paid', () => {
  const { svc, tna, person, punch, day } = setup();
  const a = person('Ann');
  // Monday: double tap in the morning on a single reader would otherwise flip in/out for the whole day
  for (const t of ['08:00', '17:00']) punch(a, 'both', `2026-11-02T${t}`);
  svc.ingestEvent(T, { deviceId: 'both', deviceEventId: 'dbl', time: new Date(Date.parse(utc('2026-11-02T08:00')) + 20_000).toISOString(), type: 'access_granted', userId: a.id });
  let r = day(tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER), a.id, '2026-11-02');
  assert.deepEqual([r.status, r.workedMin], ['present', 480]);
  tna.setRules(T, { duplicatePunchSeconds: 0 });
  assert.equal(day(tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER), a.id, '2026-11-02').workedMin, 0, 'without the rule the second tap is read as clocking out 20 seconds after arriving');
  tna.setRules(T, { duplicatePunchSeconds: 60 });
  // Tuesday: out for 2.5 hours in the middle of the day
  punch(a, 'in', '2026-11-03T08:00'); punch(a, 'out', '2026-11-03T11:00'); punch(a, 'in', '2026-11-03T13:30'); punch(a, 'out', '2026-11-03T17:00');
  r = day(tna.timesheet(T, '2026-11-03', '2026-11-03', undefined, NOW_AFTER), a.id, '2026-11-03');
  assert.deepEqual([r.awayMin, r.workedMin], [150, 480], 'by default only the break is deducted');
  tna.setRules(T, { deductTimeOffSite: true });
  r = day(tna.timesheet(T, '2026-11-03', '2026-11-03', undefined, NOW_AFTER), a.id, '2026-11-03');
  assert.deepEqual([r.awayMin, r.workedMin, r.normalMin], [150, 390, 390], 'the 150 minutes away replace the 60 minute break');
  // Wednesday: passes an internal door that is not a clock
  svc.addDevice(T, { id: 'inner', name: 'Server room', vendor: 'simulator', host: 'h', direction: 'out' });
  punch(a, 'in', '2026-11-04T08:00'); punch(a, 'inner', '2026-11-04T10:00'); punch(a, 'out', '2026-11-04T17:00'); punch(a, 'inner', '2026-11-04T17:30');
  assert.equal(day(tna.timesheet(T, '2026-11-04', '2026-11-04', undefined, NOW_AFTER), a.id, '2026-11-04').workedMin, 510, 'the inner door stretches the day while it counts');
  svc.updateDevice(T, 'inner', { excludeFromTna: true });
  r = day(tna.timesheet(T, '2026-11-04', '2026-11-04', undefined, NOW_AFTER), a.id, '2026-11-04');
  assert.deepEqual([r.workedMin, r.awayMin], [480, 0]);
  // Thursday is a public holiday she is rostered on and does not work
  tna.setRules(T, { holidays: ['2026-11-05'] });
  r = day(tna.timesheet(T, '2026-11-05', '2026-11-05', undefined, NOW_AFTER), a.id, '2026-11-05');
  assert.deepEqual([r.normalMin, r.status], [0, 'rest']);
  tna.setRules(T, { payHolidayNotWorked: true });
  r = day(tna.timesheet(T, '2026-11-05', '2026-11-05', undefined, NOW_AFTER), a.id, '2026-11-05');
  assert.deepEqual([r.normalMin, r.holidayMin, r.note], [480, 0, 'paid public holiday (not worked)']);
  assert.equal(tna.payroll(T, '2026-11-05', '2026-11-05', NOW_AFTER)[0].normalHours, 8);
  assert.throws(() => tna.setRules(T, { duplicatePunchSeconds: 9999 }), /0-600/);
  assert.throws(() => tna.setRules(T, { deductTimeOffSite: 'yes' as any }), /true or false/);
});

test('a reader with no direction is a T&A clock, and the clock decides the hours when someone uses it', () => {
  const { svc, tna, person, punch, day } = setup();
  svc.addDevice(T, { id: 'clock', name: 'Canteen clock', vendor: 'simulator', host: 'h' });          // no direction at all
  const a = person('Ann'), b = person('Ben');
  // Ann: through the gate at 07:40, clocks 08:00 to 16:30 at the clock, leaves through the gate at 17:15
  punch(a, 'in', '2026-11-02T07:40'); punch(a, 'clock', '2026-11-02T08:00'); punch(a, 'clock', '2026-11-02T16:30'); punch(a, 'out', '2026-11-02T17:15');
  // Ben never uses the clock: the gate readers are the fallback
  punch(b, 'in', '2026-11-02T08:00'); punch(b, 'out', '2026-11-02T17:00');
  const rows = tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER);
  const ra = day(rows, a.id, '2026-11-02'), rb = day(rows, b.id, '2026-11-02');
  assert.deepEqual([ra.status, ra.workedMin, ra.earlyMin, ra.firstIn, ra.lastOut], ['present', 450, 30, utc('2026-11-02T08:00'), utc('2026-11-02T16:30')]);
  assert.deepEqual([rb.status, rb.workedMin], ['present', 480]);
  // one clock punch only: the day is flagged, even though the gate saw her leave
  punch(a, 'in', '2026-11-03T07:40'); punch(a, 'clock', '2026-11-03T08:00'); punch(a, 'out', '2026-11-03T17:15');
  const r3 = day(tna.timesheet(T, '2026-11-03', '2026-11-03', undefined, NOW_AFTER), a.id, '2026-11-03');
  assert.deepEqual([r3.status, r3.note], ['incomplete', 'missing clock-out']);
  svc.updateDevice(T, 'clock', { excludeFromTna: true });                                            // unless that reader is excluded
  assert.equal(day(tna.timesheet(T, '2026-11-03', '2026-11-03', undefined, NOW_AFTER), a.id, '2026-11-03').workedMin, 515);
});

test('paid and unpaid breaks: two paid tea breaks stay in the hours, the unpaid lunch comes off', () => {
  const { tna, person, punch, day } = setup();
  assert.throws(() => tna.saveShift(T, { name: 'X', start: '08:00', end: '17:00', breaks: [{ name: 'Nap', minutes: 0, paid: true }] as any }), /Nap: 1 to 240 minutes/);
  assert.throws(() => tna.saveShift(T, { name: 'X', start: '08:00', end: '09:00', breaks: [{ name: 'Tea', minutes: 30, paid: true }, { name: 'Lunch', minutes: 30, paid: false }] }), /breaks are longer than the shift/);
  const s = tna.saveShift(T, { name: 'Factory', start: '08:00', end: '17:00', breaks: [{ name: 'Tea', minutes: 15, paid: true }, { name: 'Lunch', minutes: 60, paid: false }, { name: 'Tea', minutes: 15, paid: true }] });
  assert.deepEqual([s.breakMinutes, s.breaks!.length], [60, 3], 'only the unpaid hour is taken off');
  const a = person('Ann', { shiftId: s.id }), b = person('Bob', { shiftId: s.id });
  punch(a, 'in', '2026-11-02T08:00'); punch(a, 'out', '2026-11-02T17:00');                     // stays on site all day
  // Bob clocks out and back for both teas (15 min each) and lunch (60 min): 90 minutes away
  punch(b, 'in', '2026-11-02T08:00'); punch(b, 'out', '2026-11-02T10:00'); punch(b, 'in', '2026-11-02T10:15'); punch(b, 'out', '2026-11-02T12:00'); punch(b, 'in', '2026-11-02T13:00'); punch(b, 'out', '2026-11-02T15:00'); punch(b, 'in', '2026-11-02T15:15'); punch(b, 'out', '2026-11-02T17:00');
  const rows = () => tna.timesheet(T, '2026-11-02', '2026-11-02', undefined, NOW_AFTER), get = (p: { id: string }) => day(rows(), p.id, '2026-11-02');
  assert.deepEqual([get(a).scheduledMin, get(a).workedMin, get(a).normalMin, get(a).overtimeMin], [480, 480, 480, 0], '9 hours on site less the unpaid lunch: 8 paid hours, teas included');
  assert.deepEqual([get(b).awayMin, get(b).workedMin], [90, 480]);
  tna.setRules(T, { deductTimeOffSite: true });
  assert.deepEqual([get(b).workedMin, get(b).normalMin], [480, 480], 'time off site is deducted, but the paid teas are allowed: 90 away less 30 paid = the 60 of lunch');
  punch(b, 'out', '2026-11-02T17:01'); // nothing changes for a double tap
  const c = person('Cy', { shiftId: s.id }); punch(c, 'in', '2026-11-02T08:00'); punch(c, 'out', '2026-11-02T10:00'); punch(c, 'in', '2026-11-02T10:45'); punch(c, 'out', '2026-11-02T12:00'); punch(c, 'in', '2026-11-02T13:30'); punch(c, 'out', '2026-11-02T17:00');
  assert.deepEqual([get(c).awayMin, get(c).workedMin], [135, 435], 'a 45 minute tea and a 90 minute lunch: 135 away less the 30 paid = 105 off 540');
  // changing a shift's breaks from the old single figure still works
  assert.equal(tna.saveShift(T, { name: 'Old style', start: '08:00', end: '16:00', breakMinutes: 30 }).breaks, undefined);
});

test('night shift allowance: only the time inside its own window, whenever the shift starts', () => {
  const { tna, person, punch, day } = setup();
  assert.throws(() => tna.setRules(T, { nightFrom: '22:00' }), /both a start and an end/); assert.throws(() => tna.setRules(T, { nightFrom: '22:00', nightTo: '22:00' }), /different/); assert.throws(() => tna.setRules(T, { nightFrom: '22:00', nightTo: '06:00', nightRate: 9 }), /0 to 5/);
  const night = tna.saveShift(T, { name: 'Night', start: '18:00', end: '06:00', breaks: [{ name: 'Meal', minutes: 60, paid: false }], days: [1, 2, 3, 4, 5] }), a = person('Ann', { shiftId: night.id }), b = person('Bob'), c = person('Cy', { shiftId: night.id });
  punch(a, 'in', '2026-11-02T18:00'); punch(a, 'out', '2026-11-03T06:00');     // the whole night shift
  punch(b, 'in', '2026-11-02T08:00'); punch(b, 'out', '2026-11-02T17:00');     // a day worker
  punch(c, 'in', '2026-11-02T18:00'); punch(c, 'out', '2026-11-02T23:30');     // goes home early
  const rows = () => tna.timesheet(T, '2026-11-02', '2026-11-03', undefined, NOW_AFTER);
  assert.equal('nightMin' in day(rows(), a.id, '2026-11-02'), false, 'no allowance set: the timesheet is as it always was');
  assert.deepEqual([tna.setRules(T, { nightFrom: '22:00', nightTo: '06:00', nightRate: 0.1 }).nightFrom, tna.rules(T).nightRate], ['22:00', 0.1]);
  const r = day(rows(), a.id, '2026-11-02'); assert.deepEqual([r.workedMin, r.nightMin, r.normalMin], [660, 480, 660], 'starts at 18:00, allowance from 22:00: 8 of the 11 paid hours');
  assert.equal(day(rows(), b.id, '2026-11-02').nightMin, 0); assert.equal(day(rows(), c.id, '2026-11-02').nightMin, 90, '22:00 to 23:30');
  assert.equal(day(rows(), a.id, '2026-11-03').nightMin, 0, 'the morning belongs to the shift that started the evening before');
  const sum = tna.summary(T, '2026-11-02', '2026-11-02', a.id, NOW_AFTER)[0]; assert.equal(sum.nightMin, 480);
  const pay = tna.payroll(T, '2026-11-02', '2026-11-02', NOW_AFTER).find(x => x.name === 'Ann T') as any; assert.deepEqual([pay.normalHours, pay.nightAllowanceHours, pay.nightAllowanceRate], [11, 8, 0.1]);
  tna.setRules(T, { nightFrom: '', nightTo: '' }); assert.equal('nightAllowanceHours' in (tna.payroll(T, '2026-11-02', '2026-11-02', NOW_AFTER)[0] as any), false);
});

test('approval: an approved day is kept as it was, cannot be corrected, and payroll can wait for it', () => {
  const { tna, svc, person, punch, day } = setup(), a = person('Ann'), b = person('Bob');
  punch(a, 'in', '2026-11-02T08:00'); punch(a, 'out', '2026-11-02T17:00'); punch(a, 'in', '2026-11-03T08:00'); punch(a, 'out', '2026-11-03T17:00');
  punch(b, 'in', '2026-11-02T08:00');                                             // Bob never clocked out on Monday
  const sheet = () => tna.timesheet(T, '2026-11-02', '2026-11-03', undefined, NOW_AFTER);
  assert.deepEqual(tna.approve(T, { from: '2026-11-02', to: '2026-11-03' }, 'boss', NOW_AFTER), { people: 1, days: 2, skipped: ['Bob T'] }, 'Ann is approved; Bob has a missing clock-out and is left out, by name');
  const mon = day(sheet(), a.id, '2026-11-02'); assert.deepEqual([mon.approvedBy, mon.normalMin, !!mon.approvedAt], ['boss', 480, true]); assert.equal(day(sheet(), b.id, '2026-11-02').approvedBy, undefined);
  assert.deepEqual(tna.approve(T, { from: '2026-11-02', to: '2026-11-03', personIds: [a.id] }, 'other', NOW_AFTER), { people: 0, days: 0, skipped: [] }, 'already approved: left as it is');
  // kept as approved: a late punch, a change of shift and a change of rules do not move it
  punch(a, 'out', '2026-11-02T19:30'); tna.setRules(T, { minOvertimeMinutes: 0 }); const office2 = tna.saveShift(T, { name: 'Short', start: '08:00', end: '12:00' }); svc.savePerson(T, { ...svc.store.getPerson(T, a.id)!, shiftId: office2.id });
  assert.deepEqual([day(sheet(), a.id, '2026-11-02').normalMin, day(sheet(), a.id, '2026-11-02').overtimeMin, day(sheet(), a.id, '2026-11-02').shift], [480, 0, 'Office']);
  // no corrections while approved
  assert.throws(() => tna.adjust(T, { personId: a.id, date: '2026-11-02', lastOut: '2026-11-02T15:00:00.000Z', note: 'x' }, 'boss'), /This day is approved/); assert.throws(() => tna.removeAdjustment(T, a.id, '2026-11-02', 'boss'), /This day is approved/);
  // the summary counts what is approved and what still waits; payroll can be made to wait
  tna.adjust(T, { personId: b.id, date: '2026-11-02', lastOut: '2026-11-02T15:00:00.000Z', note: 'forgot to clock out' }, 'boss');
  const sum = tna.summary(T, '2026-11-02', '2026-11-03', undefined, NOW_AFTER); assert.deepEqual(sum.map(s => [s.name, s.approvedDays, s.toApprove]), [['Ann T', 2, 0], ['Bob T', 0, 2]], 'Bob: Monday worked, Tuesday absent');
  assert.equal(tna.payroll(T, '2026-11-02', '2026-11-03', NOW_AFTER).length, 2, 'not required unless the rule is on');
  tna.setRules(T, { payrollNeedsApproval: true }); assert.throws(() => tna.payroll(T, '2026-11-02', '2026-11-03', NOW_AFTER), /1 person\(s\) have days in this period that are not approved yet \(Bob T\)/);
  assert.deepEqual(tna.approve(T, { from: '2026-11-02', to: '2026-11-03' }, 'boss', NOW_AFTER), { people: 1, days: 2, skipped: [] }); assert.equal(tna.payroll(T, '2026-11-02', '2026-11-03', NOW_AFTER).length, 2);
  // taking it off: worked out afresh (the late punch and the new shift now count), and it can be corrected again
  assert.deepEqual(tna.unapprove(T, { from: '2026-11-02', to: '2026-11-02', personIds: [a.id] }, 'boss'), { people: 1, days: 1 });
  const fresh = day(sheet(), a.id, '2026-11-02'); assert.deepEqual([fresh.approvedBy, fresh.shift, fresh.normalMin > 0, fresh.overtimeMin > 0], [undefined, 'Short', true, true]); assert.equal(day(sheet(), a.id, '2026-11-03').approvedBy, 'boss', 'Tuesday is still approved');
  tna.adjust(T, { personId: a.id, date: '2026-11-02', lastOut: '2026-11-02T10:00:00.000Z', note: 'left at noon' }, 'boss');
});

test('time can be shown as minutes, hours and minutes, or hours and decimals', async () => {
  const { showTime, showTimes, TnaService } = await import('../src/tna.ts');
  assert.deepEqual([showTime(510, 'minutes'), showTime(510, 'hm'), showTime(510, 'decimal'), showTime(510), showTime(5, 'hm'), showTime(0, 'hm'), showTime(-75, 'hm'), showTime(125, 'decimal')], [510, '8:30', 8.5, 8.5, '0:05', '0:00', '-1:15', 2.08]);
  assert.deepEqual(showTimes([{ name: 'A', workedMin: 510, lateMin: 7, note: 'x', daysWorked: 3 }], 'hm'), [{ name: 'A', workedMin: '8:30', lateMin: '0:07', note: 'x', daysWorked: 3 }], 'only lengths of time change');
  const { Store } = await import('../src/store.ts'), { AccessService, HttpError } = await import('../src/service.ts');
  const svc = new AccessService(new Store(), { async driverFor() { throw new Error('none'); } } as any, [1]), tna = new TnaService(svc);
  assert.equal(tna.rules('t').timeFormat, undefined); assert.equal(tna.setRules('t', { timeFormat: 'hm' }).timeFormat, 'hm');
  assert.throws(() => tna.setRules('t', { timeFormat: 'seconds' as any }), (e: any) => e instanceof HttpError && /minutes, hours and minutes, or hours and decimals/.test(e.message));
});
