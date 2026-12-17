import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { PayPeriodService } from '../src/payperiods.ts';
import { HourCategoryService } from '../src/hourcats.ts';
import { NoteService } from '../src/notes.ts';
import { PayFormatService, legacyHours } from '../src/payformats.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';
let seq = 0;
const NOW = Date.parse('2026-11-20T12:00:00Z');
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
function setup(groupName = 'Weekly') {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const tna = new TnaService(svc), pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay), notes = new NoteService(svc, hours), pf = new PayFormatService(svc, tna, pay, hours, notes);
  svc.addDevice(T, { id: 'clk', name: 'Clock', vendor: 'simulator', host: 'h', direction: 'both' });
  tna.setRules(T, { minOvertimeMinutes: 0, nightFrom: '18:00', nightTo: '06:00' });
  const shift = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5] });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: shift.id, ...extra });
  const work = (p: { id: string }, date: string, a: string, b: string) => { for (const t of [a, b]) svc.ingestEvent(T, { deviceId: 'clk', deviceEventId: String(++seq), time: utc(`${date}T${t}`), type: 'access_granted', userId: p.id }); };
  const g = pay.setGroups(T, { groups: [{ name: groupName, cycle: 'week', everyoneElse: true }] }, 'admin').groups[0], period = pay.generate(T, { groupId: g.id, from: '2026-11-02', count: 1 }, 'admin').periods[0];
  return { svc, tna, pay, hours, notes, pf, person, work, period, g };
}

test('hours are written the legacy way', () => {
  assert.equal(legacyHours(510), '  008.50'); assert.equal(legacyHours(0), '  000.00'); assert.equal(legacyHours(-90), ' -001.50'); assert.equal(legacyHours(6000), '  100.00');
});

test('the standard file: employee number filled to six, five columns, the closing fields; extra columns once a category uses one', () => {
  const { pf, hours, person, work, period } = setup(), a = person('Ann', { employeeNo: '123' }), b = person('Ben', { employeeNo: 'E000045' });
  for (const d of ['02', '03']) work(a, `2026-11-${d}`, '08:00', '17:00');
  work(a, '2026-11-04', '08:00', '19:00');                                   // 8 h normal, 2 h overtime, 1 h of it in the night window from 18:00
  work(b, '2026-11-08', '08:00', '12:00');                                   // a Sunday: 4 h
  let f = pf.file(T, 'standard', period.id, 'admin', NOW);
  assert.equal(f.name, 'Pay.txt'); assert.equal(f.lines, 2);
  assert.deepEqual(f.content.split('\r\n'), ['000123,  024.00,  002.00,  000.00,  000.00,  001.00,  000.00,00', 'E000045,  000.00,  000.00,  004.00,  000.00,  000.00,  000.00,00', '']);
  pf.set(T, { ...pf.settings(T), pad: 'spaces' }, 'admin');
  assert.equal(pf.file(T, 'standard', period.id, 'admin', NOW).content.split('\r\n')[0].slice(0, 7), '   123,');
  // A sick-leave category in Extra A: the file grows by five columns, and a category with no column is reported, not written.
  const cats = hours.setCategories(T, { categories: [{ code: 'SICK', name: 'Sick leave' }, { code: 'STBY', name: 'Standby' }] }, 'admin').categories;
  hours.addEntries(T, { personIds: [a.id], categoryId: cats[0].id, from: '2026-11-05', minutes: 480 }, 'admin', NOW); hours.addEntries(T, { personIds: [a.id], categoryId: cats[1].id, from: '2026-11-06', minutes: 120 }, 'admin', NOW);
  pf.set(T, { ...pf.settings(T), pad: 'zeros', columns: { ...pf.settings(T).columns, [cats[0].id]: 'a' } }, 'admin');
  f = pf.file(T, 'standard', period.id, 'admin', NOW);
  assert.equal(f.content.split('\r\n')[0], '000123,  024.00,  002.00,  000.00,  000.00,  001.00,  008.00,  000.00,  000.00,  000.00,  000.00,  000.00,00');
  assert.match(f.problems[0], /1 person has hours in a category with no column.*Ann T/);
  assert.throws(() => pf.file(T, 'nope', period.id, 'admin', NOW), /no such payroll format/);
  assert.throws(() => pf.set(T, { columns: { NORMAL: 'zzz' } }, 'admin'), /a column is/);
});

test('a missing clocking stops every format, as it stops the payroll export', () => {
  const { pf, svc, person, period } = setup(), a = person('Ann', { employeeNo: '1' });
  svc.ingestEvent(T, { deviceId: 'clk', deviceEventId: 'x', time: utc('2026-11-02T08:00'), type: 'access_granted', userId: a.id });
  assert.throws(() => pf.file(T, 'standard', period.id, 'admin', NOW), /missing clock-in or clock-out/);
});

test('Paywell: a fixed-width line for each column with hours and a code; no cost centre, no line', () => {
  const { pf, person, work, period } = setup(), a = person('Ann', { employeeNo: '123', costCentre: 'CC-7' }), b = person('Ben', { employeeNo: '45' });
  work(a, '2026-11-04', '08:00', '19:00'); work(b, '2026-11-04', '08:00', '17:00');
  assert.throws(() => pf.file(T, 'paywell', period.id, 'admin', NOW), /give the Paywell codes first/);
  pf.set(T, { ...pf.settings(T), paywell: { payrollNumber: '12', codes: ['0111', '0222'] } }, 'admin');
  const f = pf.file(T, 'paywell', period.id, 'admin', NOW), lines = f.content.split('\r\n').filter(Boolean);
  assert.equal(lines.length, 2);                                             // normal and OT1; the night hour is in Other, which has no code
  assert.equal(lines[0], '12' + '0' + '000123' + '40' + '0111' + '00000' + '008' + '00' + ' ' + ' ' + 'CC-7'.padEnd(30) + '000' + '00000000' + '00' + '0000000000' + '00000' + ' ' + ' ' + '00000000' + '00000000' + ' '.repeat(15) + '0' + '000123');
  assert.equal(lines[1].slice(0, 26), '120000123400222' + '00000' + '002' + '00' + ' ');
  assert.equal(new Set(lines.map(l => l.length)).size, 1);                   // every line the same width
  assert.match(f.problems.join(' | '), /Ben T \(45\) has no cost centre/);
});

test('Nautilus: daily hours for a week, with a sick day and other hours on a second line', () => {
  const { pf, notes, hours, person, work, period } = setup(), a = person('Ann', { employeeNo: '123' }), b = person('Ben', { employeeNo: '45678' });
  work(a, '2026-11-02', '08:00', '17:00'); work(a, '2026-11-03', '08:00', '19:00'); work(b, '2026-11-02', '06:00', '18:00');
  const cat = hours.setCategories(T, { categories: [{ code: 'SICK', name: 'Sick leave' }] }, 'admin').categories[0], [sick] = notes.setTypes(T, { types: [{ code: 'SICK', name: 'Sick leave', categoryId: cat.id }] }, 'admin');
  notes.add(T, { personIds: [a.id], typeId: sick.id, date: '2026-11-04', minutes: 480 }, 'sup', NOW);
  const lines = pf.file(T, 'nautilus', period.id, 'admin', NOW).content.split('\r\n');
  assert.equal(lines[0], ' EMP#   D1     D2     D3     D4     D5     D6     D7  ');
  assert.equal(lines[1], '  123' + '  8.00 ' + '  8.00 ' + '  0.00 ' + '  0.00 '.repeat(4));
  assert.equal(lines[2], '  123' + '       ' + '  1.00X' + '  8.00S' + '       '.repeat(4));                      // Tuesday's hour after 18:00, Wednesday's sick day
  assert.equal(lines[3], '45678' + '  8.00 ' + '  0.00 '.repeat(6)); assert.equal(lines[4], '');                 // Ben: no second line
});

test('Nautilus and Adcorp need a pay period of exactly seven days', () => {
  const { pf, pay, person, work, g } = setup(), a = person('Ann', { employeeNo: '1' }); work(a, '2026-12-01', '08:00', '17:00');
  const month = pay.setGroups(T, { groups: [{ id: g.id, name: 'Weekly', cycle: 'month', everyoneElse: true }] }, 'admin'), p = pay.generate(T, { groupId: month.groups[0].id, from: '2026-10-01', count: 1 }, 'admin').periods.find(x => x.from === '2026-10-01')!;
  assert.throws(() => pf.file(T, 'nautilus', p.id, 'admin', NOW), /exactly 7 days/); assert.throws(() => pf.file(T, 'adcorp', p.id, 'admin', NOW), /exactly 7 days/);
});

test('Adcorp: quoted fields with the week ending date, the hours, and first, break and last for each day', () => {
  const { pf, person, work, period, tna } = setup(), a = person('Ann', { employeeNo: 'T77', costCentre: 'ASSIGN-9' });
  tna.setRules(T, { deductTimeOffSite: true });
  for (const t of [['08:00', '12:00'], ['12:30', '17:00']]) work(a, '2026-11-02', t[0], t[1]);
  const f = pf.file(T, 'adcorp', period.id, 'admin', NOW), cells = f.content.trim().slice(1, -1).split('","');
  assert.equal(cells.length, 32);
  assert.deepEqual(cells.slice(0, 10), ['T77', 'ASSIGN-9', '', '08/11/2026', '8.00', '', '', '', '', '']);
  assert.deepEqual(cells.slice(10, 13), ['08:00', '00:30', '17:00']); assert.deepEqual(cells.slice(13, 16), ['', '', '']);
});

test('DWAF: columns filled by the name of the pay group and the cost centre', () => {
  const h = setup('Admin hourly'), a = h.person('Ann', { employeeNo: '5', costCentre: 'Contract' }); h.work(a, '2026-11-04', '08:00', '19:00');
  const lines = h.pf.file(T, 'dwaf', h.period.id, 'admin', NOW).content.split('\r\n');
  assert.match(lines[0], /^EmployeeNumber,Name,O\\T 1\.5,O\\T 2,/); assert.equal(lines[1], '5,Ann T,2.00,,,,,,,,Contract,Admin hourly,');
  const m = setup('Technical'), b = m.person('Ben', { employeeNo: '6', costCentre: 'Contract Alt' }); m.work(b, '2026-11-04', '08:00', '19:00'); m.work(b, '2026-11-08', '08:00', '11:00');
  assert.equal(m.pf.file(T, 'dwaf', m.period.id, 'admin', NOW).content.split('\r\n')[1], '6,Ben T,,,,,,2.00,,3.00,Contract Alt,Technical,');
  const o = setup('Weekly'); o.work(o.person('Cy', { employeeNo: '7' }), '2026-11-04', '08:00', '17:00');
  assert.match(o.pf.file(T, 'dwaf', o.period.id, 'admin', NOW).problems.join(' '), /only for pay groups named Admin hourly/);
});

test('VIP leave batch: one fixed-width line for each note of a type that has a VIP leave type and reason', () => {
  const { pf, notes, person, period } = setup(), a = person('Ann', { employeeNo: 'E12' });
  const [sick, late] = notes.setTypes(T, { types: [{ code: 'SICK', name: 'Sick leave', wantsDocument: true }, { code: 'LATE', name: 'Late' }] }, 'admin');
  notes.add(T, { personIds: [a.id], typeId: sick.id, date: '2026-11-04', text: 'flu', document: { received: true, reference: 'MC-1', issuedBy: 'Dr X', practiceNo: '12345' } }, 'sup', NOW);
  notes.add(T, { personIds: [a.id], typeId: late.id, date: '2026-11-05' }, 'sup', NOW);
  assert.throws(() => pf.file(T, 'vipleave', period.id, 'admin', NOW), /give the VIP leave type and reason/);
  assert.throws(() => pf.set(T, { ...pf.settings(T), vip: { company: '003', leave: { [sick.id]: { type: 'SS', reason: 'ILL' } } } }, 'admin'), /one letter or digit/);
  pf.set(T, { ...pf.settings(T), vip: { company: '7', leave: { [sick.id]: { type: 'S', reason: 'ILL' } } } }, 'admin');
  const f = pf.file(T, 'vipleave', period.id, 'admin', NOW), line = f.content.split('\r\n')[0];
  assert.equal(f.name, 'LEAVE.ASC'); assert.equal(f.lines, 1);
  assert.equal(line, 'D' + '7  ' + '@' + '1' + 'E12     ' + 'S' + '  ' + ' ' + 'ILL ' + '20261104' + '20261104' + '000010000' + ' ' + 'Y' + 'MC-1'.padEnd(15) + 'Dr X'.padEnd(20) + '12345'.padEnd(15) + 'flu'.padEnd(50) + 'Z');
  assert.equal(line.length, 150);
});
