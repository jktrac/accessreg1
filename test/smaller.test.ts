import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', NOW = Date.parse('2026-11-20T12:00:00Z');
let seq = 0;
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), tna = new TnaService(svc);
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' }); svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  tna.setRules(T, { minOvertimeMinutes: 0, holidays: ['2026-11-05'] });
  const shift = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5] });
  const night = tna.saveShift(T, { name: 'Night', start: '22:00', end: '06:00', breakMinutes: 0, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5] });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: shift.id, ...extra });
  const punch = (p: { id: string }, dev: string, date: string, t: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(`${date}T${t}`), type: 'access_granted', userId: p.id });
  return { svc, tna, person, punch, night };
}
const day = (tna: TnaService, p: { id: string }, d: string, now = NOW) => tna.timesheet(T, d, d, p.id, now)[0];

test('a clocking\'s direction can be changed by hand, with a reason, and given back to the terminal', () => {
  const { tna, person, punch } = setup(), a = person('Ann');
  punch(a, 'in', '2026-11-03', '08:00'); punch(a, 'in', '2026-11-03', '17:00');          // clocked out at the entry reader by mistake
  assert.equal(day(tna, a, '2026-11-03').status, 'incomplete');
  const c = tna.clockings(T, a.id, '2026-11-03', NOW).clockings[1];
  assert.throws(() => tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: c.key, direction: 'out' }, 'admin', NOW), /give the reason/);
  assert.throws(() => tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: c.key, direction: 'sideways', note: 'why' }, 'admin', NOW), /clock-in or a clock-out/);
  tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: c.key, direction: 'out', note: 'used the wrong reader' }, 'admin', NOW);
  const r = day(tna, a, '2026-11-03'); assert.deepEqual([r.status, r.workedMin, r.edited], ['present', 480, true]);
  const shown = tna.clockings(T, a.id, '2026-11-03', NOW).clockings[1]; assert.deepEqual([shown.direction, shown.turned, shown.note], ['out', true, 'used the wrong reader (admin)']);
  assert.equal((tna.handClockingsOf(T, a.id)[0] as any).directionChangedTo, 'out', 'it is in the copy of the person\'s information');
  tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: c.key, direction: 'reset' }, 'admin', NOW);
  assert.equal(day(tna, a, '2026-11-03').status, 'incomplete'); assert.equal(tna.clockings(T, a.id, '2026-11-03', NOW).clockings[1].turned, false);
  tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: c.key, direction: 'out', note: 'used the wrong reader' }, 'admin', NOW); tna.approve(T, { from: '2026-11-03', to: '2026-11-03', personIds: [a.id] }, 'boss', NOW);
  assert.throws(() => tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: c.key, direction: 'reset' }, 'admin', NOW), /approved or signed/);
  assert.equal(tna.eraseHandClockings(T, a.id), 1);
});

test('virtual clockings: someone who does not clock gets their shift\'s start and end, once the shift is over', () => {
  const { tna, person, punch, night } = setup(), a = person('Ann', { department: 'Sales' }), b = person('Ben'), n = person('Nia', { shiftId: night.id, department: 'Sales' });
  assert.equal(day(tna, a, '2026-11-03').status, 'absent');
  assert.throws(() => tna.setVirtual(T, { enabled: true, people: ['nobody'] }, 'admin'), /not known/);
  tna.setVirtual(T, { enabled: true, departments: ['Sales'] }, 'admin');
  const r = day(tna, a, '2026-11-03'); assert.deepEqual([r.status, r.workedMin, r.normalMin, r.virtual, r.lateMin], ['present', 480, 480, true, 0]); assert.match(r.note!, /virtual clockings/);
  assert.equal(day(tna, b, '2026-11-03').status, 'absent', 'someone not on the list is as before');
  assert.equal(day(tna, a, '2026-11-07').status, 'rest', 'no shift that day, no clockings made');
  assert.equal(day(tna, a, '2026-11-05').virtual, undefined, 'a public holiday is left alone'); tna.setVirtual(T, { enabled: true, departments: ['Sales'], holidays: true }, 'admin'); assert.equal(day(tna, a, '2026-11-05').virtual, true, 'unless holidays are included');
  assert.equal(day(tna, a, '2026-11-20', Date.parse(utc('2026-11-20T12:00'))).virtual, undefined, 'a shift still running is not filled in'); assert.equal(day(tna, a, '2026-11-20', Date.parse(utc('2026-11-20T17:00'))).virtual, true);
  const nn = day(tna, n, '2026-11-03'); assert.deepEqual([nn.workedMin, nn.virtual], [480, true], 'a night shift runs to the next morning');
  punch(a, 'in', '2026-11-04', '09:30'); const own = day(tna, a, '2026-11-04'); assert.deepEqual([own.virtual, own.status], [undefined, 'incomplete'], 'a day with a real clocking is never filled in');
  const c = tna.clockings(T, a.id, '2026-11-03', NOW).clockings; assert.deepEqual(c.map(x => [x.terminal, x.direction, x.virtual]), [['Virtual: this person does not clock', 'in', true], ['Virtual: this person does not clock', 'out', true]]);
  assert.throws(() => tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: c[0].key, note: 'no' }, 'admin', NOW), /virtual clocking is not a real one/);
  tna.setVirtual(T, { enabled: false, departments: ['Sales'] }, 'admin'); assert.equal(day(tna, a, '2026-11-03').status, 'absent');
});

test('reports: scheduled work, unscheduled work and breaks', () => {
  const { tna, person, punch } = setup(), a = person('Ann'), b = person('Ben');
  punch(a, 'in', '2026-11-03', '08:00'); punch(a, 'out', '2026-11-03', '12:00'); punch(a, 'in', '2026-11-03', '13:30'); punch(a, 'out', '2026-11-03', '17:00');   // a break of 90 minutes against 60 allowed
  punch(a, 'in', '2026-11-04', '08:00'); punch(a, 'out', '2026-11-04', '15:00');                                                                          // two hours short, no break clocked
  punch(a, 'in', '2026-11-07', '09:00'); punch(a, 'out', '2026-11-07', '13:00');                                                                          // a Saturday: not scheduled
  punch(b, 'in', '2026-11-05', '08:00'); punch(b, 'out', '2026-11-05', '12:00');                                                                          // the public holiday
  const sch = tna.report(T, 'scheduled', '2026-11-03', '2026-11-04', NOW) as any[];
  assert.deepEqual(sch.filter(r => r.name === 'Ann T').map(r => [r.date, r.outcome, r.varianceMin]), [['2026-11-03', 'worked', 0], ['2026-11-04', 'worked short', -120]]);
  assert.deepEqual(sch.filter(r => r.name === 'Ben T').map(r => r.outcome), ['absent', 'absent']);
  const un = tna.report(T, 'unscheduled', '2026-11-02', '2026-11-08', NOW) as any[]; assert.deepEqual(un.map(r => [r.name, r.date, r.dayType, r.workedHours]), [['Ann T', '2026-11-07', 'day off', 4], ['Ben T', '2026-11-05', 'public holiday', 4]]);
  const br = tna.report(T, 'breaks', '2026-11-03', '2026-11-04', NOW) as any[];
  assert.deepEqual(br.map(r => [r.date, r.breaksTaken, r.awayMin, r.allowedMin, r.overMin, r.finding]), [['2026-11-03', 1, 90, 60, 30, 'over the allowed break'], ['2026-11-04', 0, 0, 60, 0, 'no break clocked']]);
});

test('colour zones: times of day with a colour, checked on saving', () => {
  const { tna } = setup(); assert.deepEqual(tna.zones(T), { enabled: false, variance: false, zones: [] });
  assert.throws(() => tna.setZones(T, { zones: [{ from: '8', to: '09:00', colour: '#ff0000' }] }, 'admin'), /HH:MM/);
  assert.throws(() => tna.setZones(T, { zones: [{ from: '08:00', to: '09:00', colour: 'red' }] }, 'admin'), /choose a colour/);
  assert.throws(() => tna.setZones(T, { zones: Array.from({ length: 11 }, () => ({ from: '08:00', to: '09:00', colour: '#ff0000' })) }, 'admin'), /at most 10/);
  const z = tna.setZones(T, { enabled: true, variance: true, zones: [{ from: '08:10', to: '09:56', colour: '#FF0000', on: 'in', label: 'Late' }, { from: '22:00', to: '02:00', colour: '#00aa00' }] }, 'admin');
  assert.deepEqual(z, { enabled: true, variance: true, zones: [{ from: '08:10', to: '09:56', colour: '#ff0000', on: 'in', label: 'Late' }, { from: '22:00', to: '02:00', colour: '#00aa00', on: 'both' }] });
});
