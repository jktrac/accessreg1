import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { isOpen, validateSchedule } from '../src/schedule.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import type { Schedule } from '../src/types.ts';

const T = 't';
const weekdays: Schedule = { id: 's', tenantId: T, name: 'Office', windows: [{ days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00' }], holidays: ['2026-12-25'] };
const night: Schedule = { id: 'n', tenantId: T, name: 'Night', windows: [{ days: [5], start: '22:00', end: '06:00' }] };
// 2026-11-02 is a Monday. SAST = UTC+2.
const at = (iso: string) => new Date(iso);

test('isOpen: weekday hours in site time, weekends closed, holidays closed', () => {
  assert.equal(isOpen(weekdays, at('2026-11-02T06:30:00Z'), 120), true);   // Mon 08:30 local
  assert.equal(isOpen(weekdays, at('2026-11-02T05:30:00Z'), 120), false);  // Mon 07:30 local
  assert.equal(isOpen(weekdays, at('2026-11-02T15:00:00Z'), 120), false);  // Mon 17:00 local (end exclusive)
  assert.equal(isOpen(weekdays, at('2026-11-07T08:00:00Z'), 120), false);  // Saturday
  assert.equal(isOpen(weekdays, at('2026-12-25T08:00:00Z'), 120), false);  // holiday (Friday)
  assert.equal(isOpen(undefined, at('2026-11-08T03:00:00Z'), 120), true);  // no schedule = always
});

test('isOpen: windows crossing midnight belong to the day they start', () => {
  assert.equal(isOpen(night, at('2026-11-06T20:30:00Z'), 120), true);   // Fri 22:30 local
  assert.equal(isOpen(night, at('2026-11-07T02:00:00Z'), 120), true);   // Sat 04:00 local (Friday's window)
  assert.equal(isOpen(night, at('2026-11-07T04:30:00Z'), 120), false);  // Sat 06:30 local
  assert.equal(isOpen(night, at('2026-11-14T02:00:00Z'), 120), true);   // following Sat 04:00
  assert.equal(isOpen(night, at('2026-11-13T02:00:00Z'), 120), false);  // Fri 04:00: Thursday has no night window
  assert.equal(isOpen(night, at('2026-11-05T20:30:00Z'), 120), false);  // Thu 22:30: not a night-window day
});

test('validateSchedule rejects bad input', () => {
  assert.ok(validateSchedule({ name: '', windows: [] }));
  assert.ok(validateSchedule({ name: 'x', windows: [{ days: [7], start: '08:00', end: '09:00' }] }));
  assert.ok(validateSchedule({ name: 'x', windows: [{ days: [1], start: '8:00', end: '09:00' }] }));
  assert.ok(validateSchedule({ name: 'x', windows: [], holidays: ['25/12/2026'] }));
  assert.equal(validateSchedule({ name: 'x', windows: [{ days: [1], start: '08:00', end: '09:00' }] }), undefined);
});

function setup(simOpts: ConstructorParameters<typeof SimulatorDriver>[0] = {}) {
  const store = new Store();
  const sims: Record<string, SimulatorDriver> = {};
  const host = { async driverFor(d: { id: string }) { const s = (sims[d.id] ??= new SimulatorDriver(simOpts)); if (!s.isConnected()) await s.connect(d as any); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  return { store, svc, sims };
}

test('end to end: card works in hours, is refused outside them, area mapping removes people from other doors', async () => {
  const { svc, sims } = setup({ tzOffsetMinutes: 120 });
  const office = svc.saveSchedule(T, { name: 'Office', windows: weekdays.windows });
  const grp = svc.saveGroup(T, { name: 'Office staff', areaIds: ['office'], scheduleId: office.id });
  svc.addDevice(T, { id: 'door1', name: 'Office door', vendor: 'simulator', host: 'h', areaId: 'office' });
  svc.addDevice(T, { id: 'lab', name: 'Lab door', vendor: 'simulator', host: 'h', areaId: 'lab' });
  const p = svc.savePerson(T, { firstName: 'A', lastName: 'B', accessGroupIds: [grp.id] });
  svc.addCredential(T, p.id, { type: 'card', value: '777' });
  await svc.engine.runOnce(0);
  const d = sims.door1, lab = sims.lab;
  assert.ok(d.users.has(p.id)); assert.ok(!lab.users.has(p.id));          // area mapping
  assert.equal(d.groups.length, 1); assert.equal(d.schedules.length, 1);   // config pushed
  const seen: string[] = []; d.onEvent(e => seen.push(e.type + ':' + (e.reason ?? '')));
  d.presentCard('777', '2026-11-02T06:30:00Z');   // Mon 08:30 local
  d.presentCard('777', '2026-11-02T20:00:00Z');   // Mon 22:00 local
  d.presentCard('777', '2026-11-07T08:00:00Z');   // Saturday
  assert.deepEqual(seen, ['access_granted:', 'access_denied:outside schedule or group', 'access_denied:outside schedule or group']);
});

test('removing a group from a person revokes them on the device; deleting a group cleans up people', async () => {
  const { svc, sims } = setup();
  const g = svc.saveGroup(T, { name: 'G', areaIds: ['a'] });
  svc.addDevice(T, { id: 'd', name: 'D', vendor: 'simulator', host: 'h', areaId: 'a' });
  const p = svc.savePerson(T, { firstName: 'A', lastName: 'B', accessGroupIds: [g.id] });
  await svc.engine.runOnce(0);
  assert.ok(sims.d.users.has(p.id));
  svc.deleteGroup(T, g.id);
  assert.deepEqual(svc.store.getPerson(T, p.id)!.accessGroupIds, []);
  await svc.engine.runOnce(0);
  assert.ok(!sims.d.users.has(p.id));
});

test('referential checks: unknown group/schedule rejected; schedule in use cannot be deleted', () => {
  const { svc } = setup();
  assert.throws(() => svc.savePerson(T, { firstName: 'A', lastName: 'B', accessGroupIds: ['nope'] }), HttpError);
  assert.throws(() => svc.saveGroup(T, { name: 'G', scheduleId: 'nope' }), HttpError);
  const s = svc.saveSchedule(T, { name: 'S', windows: [] });
  svc.saveGroup(T, { name: 'G', scheduleId: s.id });
  assert.throws(() => svc.deleteSchedule(T, s.id), /used by access group/);
});

test('a device that cannot enforce schedules produces a warning instead of silently ignoring them', async () => {
  const { svc } = setup({ noSchedules: true });
  const s = svc.saveSchedule(T, { name: 'S', windows: [{ days: [1], start: '08:00', end: '09:00' }] });
  svc.saveGroup(T, { name: 'G', scheduleId: s.id });
  svc.addDevice(T, { id: 'x', name: 'X', vendor: 'simulator', host: 'h' });
  await svc.engine.runOnce(0);
  assert.ok(svc.engine.warnings.some(w => w.message.includes('cannot enforce schedules')));
});

test('a schedule (access time zone) holds up to 5 time bands for each day of the week, and can be changed in place', async () => {
  const { validateSchedule, MAX_BANDS } = await import('../src/schedule.ts'), { Store } = await import('../src/store.ts'), { AccessService } = await import('../src/service.ts');
  const band = (start: string, end: string, days = [1, 2, 3, 4, 5]) => ({ days, start, end }), five = [band('06:00', '08:00'), band('08:30', '12:00'), band('12:30', '15:00'), band('15:30', '18:00'), band('19:00', '22:00')];
  assert.equal(MAX_BANDS, 5); assert.equal(validateSchedule({ name: 'Shifts', windows: five }), undefined);
  // five on the weekdays, and a different five on Saturday and on Sunday: every day has its own five
  const week = [...five, ...five.map((w, i) => band(w.start, `${String(9 + i * 3).padStart(2, '0')}:59`, [6])), ...five.map(w => band(w.start, w.end, [0]))];
  assert.equal(validateSchedule({ name: 'Whole week', windows: week }), undefined);
  // a sixth band on one day is refused, naming the day; the other days are not the problem
  assert.equal(validateSchedule({ name: 'X', windows: [...five, band('22:30', '23:00', [3])] }), 'Wednesday has more than 5 time bands: a day takes at most 5');
  assert.equal(validateSchedule({ name: 'X', windows: [...five, band('22:30', '23:00', [6])] }), undefined, 'Saturday had none yet');
  assert.match(validateSchedule({ name: 'X', windows: Array.from({ length: 36 }, (_, i) => band('01:00', '02:00', [i % 7])) })!, /at most 5 time bands \(start and end times\) for each day/);
  assert.match(validateSchedule({ name: 'X', windows: [band('08:00', '08:00')] })!, /different end time/); assert.match(validateSchedule({ name: 'X', windows: [band('08:00', '09:00', [])] })!, /days must be/);
  const svc = new AccessService(new Store(), { async driverFor() { throw new Error('none'); } } as any, [1]);
  const made = svc.saveSchedule('t', { name: 'Shifts', windows: week }); assert.equal(made.windows.length, 15);
  assert.throws(() => svc.saveSchedule('t', { name: 'Too many', windows: [...five, band('22:30', '23:00')] }), /Monday has more than 5 time bands/);
  const changed = svc.saveSchedule('t', { id: made.id, name: 'Day shift', windows: five.slice(0, 2) }); assert.deepEqual([changed.id, svc.store.listSchedules('t').map(s => [s.name, s.windows.length])], [made.id, [['Day shift', 2]]]);
});

test('a night-shift band runs past midnight: open from its start on the ticked day until its end the next morning', () => {
  const night = { id: 's', tenantId: 't', name: 'Night', windows: [{ days: [1, 2, 3, 4, 5], start: '22:00', end: '06:00' }, { days: [1, 2, 3, 4, 5], start: '12:00', end: '13:00' }], holidays: [] } as any;
  const at = (iso: string) => isOpen(night, new Date(iso), 120);           // site time UTC+2
  // Friday 22:30 site time: open. Saturday 05:59: still open (Friday's band). Saturday 06:00: closed. Saturday 22:30: closed (Saturday is not ticked). Sunday night into Monday: closed until Monday 22:00.
  assert.deepEqual([at('2027-03-12T20:30:00Z'), at('2027-03-13T03:59:00Z'), at('2027-03-13T04:00:00Z'), at('2027-03-13T20:30:00Z'), at('2027-03-15T01:00:00Z'), at('2027-03-15T20:00:00Z'), at('2027-03-15T10:30:00Z')], [true, true, false, false, false, true, true]);
});
