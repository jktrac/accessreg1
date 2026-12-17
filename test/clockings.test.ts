import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';
let seq = 0;
const NOW = Date.parse('2026-11-20T12:00:00Z');
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
function setup(shiftExtra: any = {}) {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const tna = new TnaService(svc);
  svc.addDevice(T, { id: 'clk', name: 'Clock', vendor: 'simulator', host: 'h', direction: 'both' });
  const shift = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5], ...shiftExtra });
  const a = svc.savePerson(T, { firstName: 'Ann', lastName: 'T', tna: true, shiftId: shift.id });
  const punch = (local: string) => svc.ingestEvent(T, { deviceId: 'clk', deviceEventId: String(++seq), time: utc(local), type: 'access_granted', userId: a.id });
  const day = (date: string) => tna.timesheet(T, date, date, a.id, NOW)[0];
  return { svc, tna, a, punch, day, shift };
}

test('a missing clock-out is added by hand, and removed again', () => {
  const { tna, a, punch, day } = setup();
  punch('2026-11-02T08:00');
  assert.equal(day('2026-11-02').status, 'incomplete');
  assert.throws(() => tna.addClocking(T, { personId: a.id, time: utc('2026-11-02T17:00'), note: '' }, 'admin', NOW), /give the reason/);
  assert.throws(() => tna.addClocking(T, { personId: a.id, time: utc('2026-12-25T17:00'), note: 'future' }, 'admin', NOW), /not come yet/);
  tna.addClocking(T, { personId: a.id, time: utc('2026-11-02T17:00'), note: 'forgot to clock out' }, 'admin', NOW);
  const r = day('2026-11-02'); assert.equal(r.status, 'present'); assert.equal(r.workedMin, 480); assert.equal(r.edited, true); assert.equal(r.note, 'clockings changed by hand');
  const c = tna.clockings(T, a.id, '2026-11-02', NOW); assert.deepEqual(c.clockings.map(x => [x.terminal, x.manual, x.ignored]), [['Clock', false, false], ['Added by hand', true, false]]); assert.match(c.clockings[1].note, /forgot to clock out \(admin\)/);
  assert.deepEqual(tna.setClocking(T, { personId: a.id, date: '2026-11-02', key: c.clockings[1].key }, 'admin', NOW), { removed: true });
  assert.equal(day('2026-11-02').status, 'incomplete'); assert.equal(day('2026-11-02').edited, false);
  // Where a time clock was used, the gate readers are listed but marked as not used for the hours.
  const g = setup(); g.svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'h', direction: 'in' }); g.svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'g1', time: utc('2026-11-02T07:50'), type: 'access_granted', userId: g.a.id }); g.punch('2026-11-02T08:00'); g.punch('2026-11-02T17:00');
  assert.deepEqual(g.tna.clockings(T, g.a.id, '2026-11-02', NOW).clockings.map(x => [x.terminal, x.usedForHours]), [['Gate', false], ['Clock', true], ['Clock', true]]);
});

test('a stray clocking is left out of the hours with a reason, stays listed, and can be counted again', () => {
  const { tna, a, punch, day } = setup();
  punch('2026-11-03T08:00'); punch('2026-11-03T12:30'); punch('2026-11-03T17:00');      // three clockings: in, out, in, so the day has no clock-out after the last in
  assert.equal(day('2026-11-03').workedMin, 270);                                        // 08:00 to 12:30, under five hours so no break comes off
  const stray = tna.clockings(T, a.id, '2026-11-03', NOW).clockings[1];
  assert.throws(() => tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: stray.key }, 'admin', NOW), /give the reason/);
  assert.deepEqual(tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: stray.key, note: 'tapped by mistake' }, 'admin', NOW), { ignored: true });
  const r = day('2026-11-03'); assert.equal(r.workedMin, 480); assert.equal(r.edited, true);
  const list = tna.clockings(T, a.id, '2026-11-03', NOW).clockings; assert.equal(list.length, 3); assert.deepEqual(list.map(x => x.ignored), [false, true, false]);
  assert.deepEqual(tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: stray.key, ignore: false }, 'admin', NOW), { ignored: false });
  assert.equal(day('2026-11-03').workedMin, 270);
  assert.throws(() => tna.setClocking(T, { personId: a.id, date: '2026-11-03', key: 'clk|999', note: 'nope' }, 'admin', NOW), /no such clocking/);
});

test('an approved day refuses changes to its clockings', () => {
  const { tna, a, punch } = setup();
  punch('2026-11-04T08:00'); punch('2026-11-04T17:00');
  tna.approve(T, { from: '2026-11-04', to: '2026-11-04' }, 'admin', NOW);
  assert.throws(() => tna.addClocking(T, { personId: a.id, time: utc('2026-11-04T18:00'), note: 'late job' }, 'admin', NOW), /approved or signed/);
  assert.throws(() => tna.setClocking(T, { personId: a.id, date: '2026-11-04', key: tna.clockings(T, a.id, '2026-11-04', NOW).clockings[0].key, note: 'x y z' }, 'admin', NOW), /approved or signed/);
});

test('break times of day: clocking out or in inside a break counts at its edge', () => {
  const plain = setup(), banded = setup({ breakBands: [{ from: '12:00', to: '13:00' }] });
  for (const s of [plain, banded]) { s.tna.setRules(T, { deductTimeOffSite: true, minOvertimeMinutes: 0 }); s.punch('2026-11-05T08:00'); s.punch('2026-11-05T12:10'); s.punch('2026-11-05T12:50'); s.punch('2026-11-05T17:00'); }
  assert.equal(plain.day('2026-11-05').awayMin, 40); assert.equal(banded.day('2026-11-05').awayMin, 60);           // out at 12:10 counts as 12:00, back at 12:50 as 13:00
  assert.equal(plain.day('2026-11-05').workedMin, 480); assert.equal(banded.day('2026-11-05').workedMin, 480);      // the hour's unpaid break covers either
  // Leaving for the day during the break: the day ends at the break's start, and the clocking shown is still the real one.
  const early = setup({ breakBands: [{ from: '12:00', to: '13:00' }] }); early.punch('2026-11-05T08:00'); early.punch('2026-11-05T12:40');
  const r = early.day('2026-11-05'); assert.equal(r.workedMin, 240); assert.equal(r.lastOut, utc('2026-11-05T12:40'));
  // Starting during the break: the day starts at its end.
  const lateIn = setup({ breakBands: [{ from: '12:00', to: '13:00' }] }); lateIn.punch('2026-11-05T12:20'); lateIn.punch('2026-11-05T17:00');
  assert.equal(lateIn.day('2026-11-05').workedMin, 240);
  assert.throws(() => plain.tna.saveShift(T, { ...plain.shift, breakBands: [{ from: '12:00', to: '12:00' }] }), /must differ/);
  assert.throws(() => plain.tna.saveShift(T, { ...plain.shift, breakBands: [{ from: '12:00', to: '18:00' }] }), /longer than 4 hours/);
  assert.equal(plain.tna.saveShift(T, { ...plain.shift, breakBands: [] }).breakBands, undefined);
});

test('clockings changed by hand are in the person\'s copy and go when they are erased', () => {
  const { tna, a, punch } = setup();
  punch('2026-11-02T08:00'); tna.addClocking(T, { personId: a.id, time: utc('2026-11-02T17:00'), note: 'forgot to clock out' }, 'admin', NOW);
  assert.equal(tna.handClockingsOf(T, a.id).length, 1); assert.equal(tna.eraseHandClockings(T, a.id), 1); assert.equal(tna.handClockingsOf(T, a.id).length, 0);
});
