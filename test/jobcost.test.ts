import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { PayPeriodService } from '../src/payperiods.ts';
import { HourCategoryService } from '../src/hourcats.ts';
import { NoteService } from '../src/notes.ts';
import { PayFormatService, vbStr } from '../src/payformats.ts';
import { JobCostService } from '../src/jobcost.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', NOW = Date.parse('2026-11-20T12:00:00Z');
let seq = 0;
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const tna = new TnaService(svc), pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay), notes = new NoteService(svc, hours), pf = new PayFormatService(svc, tna, pay, hours, notes), jc = new JobCostService(svc, tna, hours, pay);
  pf.jobcost = jc; jc.columns = t => pf.settings(t).columns;
  svc.addDevice(T, { id: 'yard', name: 'Yard clock', vendor: 'simulator', host: 'h', direction: 'both' }); svc.addDevice(T, { id: 'site', name: 'Site clock', vendor: 'simulator', host: 'h', direction: 'both' });
  tna.setRules(T, { minOvertimeMinutes: 0 });
  const shift = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5] });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: shift.id, ...extra });
  const work = (p: { id: string }, date: string, a: string, b: string, dev = 'yard') => { for (const t of [a, b]) svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(`${date}T${t}`), type: 'access_granted', userId: p.id }); };
  const g = pay.setGroups(T, { groups: [{ name: 'Weekly', cycle: 'week', everyoneElse: true }] }, 'admin').groups[0], period = pay.generate(T, { groupId: g.id, from: '2026-11-02', count: 1 }, 'admin').periods[0];
  const s = jc.set(T, { enabled: true, activities: [{ code: '1', name: 'CLEANER' }, { code: '2', name: 'DRIVER', jobReference: '567' }, { code: '3', name: 'PACKER', jobReference: 'C-88' }] }, 'admin'), [cleaner, driver, packer] = s.activities;
  return { svc, tna, pay, hours, pf, jc, person, work, period, cleaner, driver, packer };
}
const flat = (rows: any[]) => rows.map(r => `${r.name}|${r.activityCode}|${r.project}|${r.col.normal}|${r.col.ot1}|${r.days}`);

test('activities: codes are checked, kept unique, and one with days costed to it can only be retired', () => {
  const { jc, person, cleaner, driver, packer } = setup(), a = person('Ann');
  assert.throws(() => jc.set(T, { activities: [{ code: '1', name: 'A' }, { code: '1', name: 'B' }] }, 'admin'), /there twice/);
  assert.throws(() => jc.set(T, { activities: [{ code: 'no good!', name: 'A' }] }, 'admin'), /not a usable activity code/);
  assert.throws(() => jc.set(T, { terminals: { yard: { activityId: 'nope' } } }, 'admin'), /not in the list/);
  jc.setUsual(T, a.id, cleaner.id, 'admin');
  assert.throws(() => jc.set(T, { activities: [driver, packer] }, 'admin'), /1 has days costed to it: mark it retired/);
  const s = jc.set(T, { activities: [{ ...cleaner, retired: true }, driver, packer], terminals: { yard: { project: 'P100' }, gone: { project: 'X' } } }, 'admin');
  assert.equal(s.activities[0].retired, true); assert.equal(s.activities[0].id, cleaner.id); assert.deepEqual(s.terminals, { yard: { project: 'P100' } }, 'a terminal that does not exist is dropped');
  assert.throws(() => jc.setDays(T, { personId: a.id, date: '2026-11-02', parts: [{ activityId: cleaner.id }] }, 'admin', NOW), /retired/);
});

test('a day is costed by hand first, then by the terminal of its first clocking, then by the person\'s usual activity', () => {
  const { jc, person, work, cleaner, driver, packer } = setup(), a = person('Ann', { employeeNo: '1' });
  jc.set(T, { terminals: { yard: { project: 'YARD' }, site: { project: 'SITE9', activityId: packer.id } } }, 'admin'); jc.setUsual(T, a.id, cleaner.id, 'admin');
  work(a, '2026-11-02', '08:00', '17:00');                                    // yard: no activity on the terminal, so the usual one; project YARD
  work(a, '2026-11-03', '08:00', '19:00', 'site');                            // site: the terminal's activity and project; 2 h overtime
  work(a, '2026-11-04', '08:00', '17:00', 'site'); jc.setDays(T, { personId: a.id, date: '2026-11-04', parts: [{ activityId: driver.id, project: 'ROAD' }] }, 'admin', NOW);
  const days = jc.days(T, '2026-11-02', '2026-11-04', { now: NOW }); assert.deepEqual(days.map(d => d.source), ['usual', 'terminal', 'hand']);
  assert.deepEqual(flat(jc.cost(T, '2026-11-02', '2026-11-04', { now: NOW })), ['Ann T|1|YARD|480|0|1', 'Ann T|2|ROAD|480|0|1', 'Ann T|3|SITE9|480|120|1']);
  jc.setDays(T, { personId: a.id, date: '2026-11-04', parts: [] }, 'admin', NOW);                    // taken off again: back to the terminal
  assert.deepEqual(flat(jc.cost(T, '2026-11-04', '2026-11-04', { now: NOW })), ['Ann T|3|SITE9|480|0|1']);
});

test('a day shared between activities: a part with minutes takes its share of every column, the other takes the rest, and nothing is lost', () => {
  const { jc, person, work, cleaner, driver } = setup(), a = person('Ann');
  work(a, '2026-11-03', '08:00', '19:00');                                    // 480 normal + 120 overtime
  assert.throws(() => jc.setDays(T, { personId: a.id, date: '2026-11-03', parts: [{ activityId: cleaner.id }, { activityId: driver.id }] }, 'admin', NOW), /minutes for every activity but one/);
  jc.setDays(T, { personId: a.id, date: '2026-11-03', parts: [{ activityId: cleaner.id }, { activityId: driver.id, minutes: 150 }] }, 'admin', NOW);
  const rows = jc.cost(T, '2026-11-03', '2026-11-03', { now: NOW }), c = rows.find(r => r.activityCode === '1')!, d = rows.find(r => r.activityCode === '2')!;
  assert.deepEqual([d.col.normal, d.col.ot1, d.totalMin], [120, 30, 150]); assert.deepEqual([c.col.normal, c.col.ot1, c.totalMin], [360, 90, 450]);
  jc.setDays(T, { personId: a.id, date: '2026-11-03', parts: [{ activityId: cleaner.id }, { activityId: driver.id, minutes: 900 }] }, 'admin', NOW);    // more than was worked: capped at the day
  const r2 = jc.cost(T, '2026-11-03', '2026-11-03', { now: NOW }); assert.equal(r2.reduce((n, r) => n + r.totalMin, 0), 600); assert.equal(r2.find(r => r.activityCode === '2')!.totalMin, 600);
});

test('a sealed day can no longer be costed by hand; a day with no activity is still counted, under no activity', () => {
  const { jc, tna, person, work, cleaner } = setup(), a = person('Ann');
  work(a, '2026-11-02', '08:00', '17:00'); work(a, '2026-11-03', '08:00', '17:00');
  assert.deepEqual(flat(jc.cost(T, '2026-11-02', '2026-11-03', { now: NOW })), ['Ann T|||960|0|2']);
  tna.approve(T, { from: '2026-11-02', to: '2026-11-02', personIds: [a.id] }, 'boss', NOW);
  assert.throws(() => jc.setDays(T, { personId: a.id, date: '2026-11-02', parts: [{ activityId: cleaner.id }] }, 'admin', NOW), /sealed/);
  assert.deepEqual(jc.setDays(T, { personId: a.id, from: '2026-11-02', to: '2026-11-03', parts: [{ activityId: cleaner.id }] }, 'admin', NOW), { days: 1, skipped: ['2026-11-02'] });
});

test('privacy: a person\'s costing is in their copy and goes with their erasure', () => {
  const { jc, person, work, cleaner } = setup(), a = person('Ann'); work(a, '2026-11-02', '08:00', '17:00');
  jc.setUsual(T, a.id, cleaner.id, 'admin'); jc.setDays(T, { personId: a.id, date: '2026-11-02', parts: [{ activityId: cleaner.id, project: 'P1' }], note: 'moved' }, 'admin', NOW);
  const c = jc.copyOf(T, a.id); assert.equal(c.usualActivity, '1 CLEANER'); assert.equal(c.days[0].parts[0].project, 'P1');
  assert.equal(jc.eraseOf(T, a.id), 2); assert.deepEqual(jc.copyOf(T, a.id), { usualActivity: '', days: [] });
});

test('Visual Basic wrote hours with no leading nought', () => { assert.deepEqual([0, 30, 480, 495, 600].map(vbStr), ['0', '.5', '8', '8.25', '10']); });

test('the activity payroll files need job costing switched on', () => {
  const { pf, jc, period } = setup(); jc.set(T, { enabled: false }, 'admin');
  for (const f of ['paywellcost', 'vipcost', 'emwin', 'buildsmart']) assert.throws(() => pf.file(T, f, period.id, 'admin', NOW), /switch job costing on first/);
});

test('Paywell by activity: one set of lines per activity, the job reference as the cost code; an activity without one is named and left out', () => {
  const { pf, jc, person, work, period, cleaner, driver } = setup(), a = person('Ann', { employeeNo: '123' });
  pf.set(T, { paywell: { payrollNumber: '7', codes: ['N1', 'O1'] } }, 'admin');
  work(a, '2026-11-02', '08:00', '17:00'); jc.setDays(T, { personId: a.id, date: '2026-11-02', parts: [{ activityId: driver.id }] }, 'admin', NOW);
  work(a, '2026-11-03', '08:00', '19:00'); jc.setDays(T, { personId: a.id, date: '2026-11-03', parts: [{ activityId: driver.id }] }, 'admin', NOW);
  work(a, '2026-11-04', '08:00', '17:00'); jc.setDays(T, { personId: a.id, date: '2026-11-04', parts: [{ activityId: cleaner.id }] }, 'admin', NOW);
  const f = pf.file(T, 'paywellcost', period.id, 'admin', NOW), tail = '000' + '0'.repeat(8) + '00' + '0'.repeat(10) + '0'.repeat(5) + '  ' + '0'.repeat(16) + ' '.repeat(15) + '0000123';
  assert.deepEqual(f.content.split('\r\n').filter(Boolean), ['7' + '0' + '000123' + '40' + 'N1' + '00000' + '016' + '00' + ' ' + ' ' + '567'.padEnd(30) + tail, '7' + '0' + '000123' + '40' + 'O1' + '00000' + '002' + '00' + ' ' + ' ' + '567'.padEnd(30) + tail]);
  assert.match(f.problems.join('\n'), /Ann T \(123\): activity 1 CLEANER has no job reference, not in the file \(NT 8, OT1 0/);
});

test('VIP job costing: a line for each transaction code, per project and cost centre, laid out as the legacy file was', () => {
  const { pf, jc, person, work, period, driver } = setup(), a = person('Ann', { employeeNo: 'A12', occupation: 'ARTISAN-LONG', costCentre: 'CC77' }), b = person('Ben', { employeeNo: 'B1' });
  assert.throws(() => jc.set(T, { terminals: { yard: { project: 'PROJ-ALPHA-123456' } } }, 'admin'), /project code is up to 12/);
  jc.set(T, { terminals: { yard: { project: 'ALPHA' } }, vipCodes: ['5001', '5002'] }, 'admin');
  work(a, '2026-11-02', '08:00', '17:00');                                    // no activity: the person's own cost centre
  work(a, '2026-11-03', '08:00', '19:30'); jc.setDays(T, { personId: a.id, date: '2026-11-03', parts: [{ activityId: driver.id }] }, 'admin', NOW);   // 8 h + 2.5 h, cost centre DRIVER
  work(b, '2026-11-02', '08:00', '17:00');                                    // no occupation, no cost centre
  const f = pf.file(T, 'vipcost', period.id, 'admin', NOW), line = (code: string, h: string, cost: string) => 'D003#' + 'A12     ' + code + ' '.repeat(9) + '20261108' + ' '.repeat(4) + '0'.repeat(11) + ' ' + '0'.repeat(7) + h + ' '.repeat(29) + 'ALPHA       ' + cost.padEnd(8) + 'ARTISA' + ' '.repeat(4) + 'Z';
  assert.deepEqual(f.content.split('\r\n').filter(Boolean), [line('5001', '00800', 'CC77'), line('5002', '00000', 'CC77'), line('5001', '00800', 'DRIVER'), line('5002', '00250', 'DRIVER')]);
  assert.equal(f.content.split('\r\n')[0].length, 5 + 8 + 4 + 9 + 8 + 4 + 11 + 1 + 12 + 29 + 12 + 8 + 6 + 4 + 1);
  assert.match(f.problems.join('\n'), /Ben T \(B1\): no occupation, no cost centre, not in the file \(NT 8/);
  jc.set(T, { vipCodes: [] }, 'admin'); assert.throws(() => pf.file(T, 'vipcost', period.id, 'admin', NOW), /VIP transaction code for normal time/);
});

test('Emwin job costing: one line per project and cost centre, with the codes cut to Emwin\'s lengths', () => {
  const { pf, jc, person, work, period, driver } = setup(), a = person('Ann', { employeeNo: 'A12', occupation: 'ARTISAN', costCentre: 'CC77' });
  jc.set(T, { terminals: { yard: { project: 'ALPHA-99' } } }, 'admin');
  work(a, '2026-11-02', '08:00', '17:00'); work(a, '2026-11-03', '08:00', '17:30'); jc.setDays(T, { personId: a.id, date: '2026-11-03', parts: [{ activityId: driver.id }] }, 'admin', NOW);
  const f = pf.file(T, 'emwin', period.id, 'admin', NOW);
  assert.deepEqual(f.content.split('\r\n').filter(Boolean), [',,,"A12",,,1,,ALPHA-,CC77,ARTI,8,0,0,0,0,0,0', ',,,"A12",,,1,,ALPHA-,DRIV,ARTI,8,.5,0,0,0,0,0']);
});

test('Buildsmart: the heading, then a line per person and activity with the contract, the week and eight columns of hours', () => {
  const { pf, jc, person, work, period, driver, cleaner } = setup(), a = person('Ann', { employeeNo: '0045', costCentre: 'GL-9' });
  work(a, '2026-11-02', '08:00', '17:00'); work(a, '2026-11-03', '08:00', '17:30'); jc.setDays(T, { personId: a.id, from: '2026-11-02', to: '2026-11-03', parts: [{ activityId: driver.id }] }, 'admin', NOW);
  work(a, '2026-11-04', '08:00', '17:00'); jc.setDays(T, { personId: a.id, date: '2026-11-04', parts: [{ activityId: cleaner.id }] }, 'admin', NOW);
  assert.throws(() => pf.file(T, 'buildsmart', period.id, 'admin', NOW, { week: '45' }), /Buildsmart payroll \(PRL\) first/);
  jc.set(T, { buildsmart: { prl: '001', activity: 'LAB' } }, 'admin');
  assert.throws(() => pf.file(T, 'buildsmart', period.id, 'admin', NOW), /give the Buildsmart week/);
  const f = pf.file(T, 'buildsmart', period.id, 'admin', NOW, { week: '45' }); assert.equal(f.name, 'CLOCKCARDBATCH.txt');
  assert.deepEqual(f.content.split('\r\n').filter(Boolean), ['PRL,EMPCODE,CONTRACT,ACTIVITY,GL CODE,WEEK,DAY,NT,OT1,OT2,OT3,OT4,OT5,SHIFTS,STAMPS', '001,0045,567,LAB,GL-9,45,,16,0.5,0,0,0,0,0,0,']);
  assert.match(f.problems.join('\n'), /activity 1 CLEANER has no job reference \(the contract\)/);
});
