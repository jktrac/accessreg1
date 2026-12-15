import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { ShiftRegisterService, weekOf } from '../src/shiftreg.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't'; let seq = 0;
// Week of Mon 2026-11-02 .. Sun 2026-11-08. Site clock = SAST (UTC+2).
const NOW = Date.parse('2026-11-20T12:00:00Z'), utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), tna = new TnaService(svc), sr = new ShiftRegisterService(svc, tna); tna.roster = sr;
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' }); svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  const office = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60 }), early = tna.saveShift(T, { name: 'Early', start: '06:00', end: '14:00', breakMinutes: 30 }), night = tna.saveShift(T, { name: 'Night', start: '22:00', end: '06:00', breakMinutes: 30 });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: office.id, ...extra });
  const punch = (p: { id: string }, dev: string, local: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(local), type: 'access_granted', userId: p.id });
  const day = (pid: string, date: string) => tna.timesheet(T, '2026-11-02', '2026-11-15', pid, NOW).find(r => r.date === date)!;
  const fails = (f: () => unknown, status: number, like: RegExp) => assert.throws(f, (e: any) => e instanceof HttpError && e.status === status && like.test(e.message));
  return { svc, tna, sr, office, early, night, person, punch, day, fails };
}

test('a roster is a draft until it is published, and Time Register follows only what was published', () => {
  const { sr, office, early, night, person, punch, day, fails } = setup(), ann = person('Ann');
  assert.equal(weekOf('2026-11-05'), '2026-11-02'); assert.equal(weekOf('2026-11-08'), '2026-11-02'); assert.equal(weekOf('2026-11-09'), '2026-11-09');
  punch(ann, 'in', '2026-11-03T06:00'); punch(ann, 'out', '2026-11-03T14:00');                  // Tue: works the early shift
  punch(ann, 'in', '2026-11-07T22:00'); punch(ann, 'out', '2026-11-08T06:00');                  // Sat night into Sunday

  // before any roster: the fixed shift on her record decides (08:00 to 17:00, so she is 3 hours early in leaving)
  assert.deepEqual([day(ann.id, '2026-11-03').shift, day(ann.id, '2026-11-03').earlyMin], ['Office', 180]);

  const tue = sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: early.id }, 'planner'); assert.equal(tue.state, 'draft');
  sr.assign(T, { personId: ann.id, date: '2026-11-07', shiftId: night.id }, 'planner');
  fails(() => sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id, id: 'nope' }), 404, /no longer on the roster/);
  fails(() => sr.assign(T, { personId: 'ghost', date: '2026-11-03', shiftId: office.id }), 404, /not on file/);
  fails(() => sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: 'nope' }), 400, /choose a shift/);
  assert.equal(day(ann.id, '2026-11-03').shift, 'Office', 'a draft changes nobody\'s hours');
  let wk = sr.week(T, '2026-11-04'); assert.deepEqual([wk.start, wk.days.length, wk.assignments.length, wk.pending, wk.version], ['2026-11-02', 7, 2, 2, 0]);
  assert.deepEqual(wk.totals.find(t => t.date === '2026-11-03'), { date: '2026-11-03', people: 1, hours: 7.5, open: 0 });

  const v1 = sr.publish(T, '2026-11-02', 'boss', NOW); assert.deepEqual([v1.version, v1.by, v1.changes.length, v1.changes[0].kind], [1, 'boss', 2, 'added']);
  fails(() => sr.publish(T, '2026-11-02', 'boss'), 409, /nothing new/);
  // published: Tuesday is the early shift, worked in full; the night shift's morning belongs to Saturday; days with no shift are days off
  const t = day(ann.id, '2026-11-03'); assert.deepEqual([t.shift, t.status, t.normalMin, t.earlyMin, t.lateMin], ['Early', 'present', 450, 0, 0]);
  const s = day(ann.id, '2026-11-07'); assert.deepEqual([s.shift, s.status, s.normalMin, s.dayType], ['Night', 'present', 450, 'weekday']);
  const m = day(ann.id, '2026-11-02'); assert.deepEqual([m.shift, m.status, m.scheduledMin], ['(rostered off)', 'rest', 0], 'not absent: the roster gave her Monday off');
  assert.equal(day(ann.id, '2026-11-09').shift, 'Office', 'a week with no roster for her falls back to her fixed shift');

  // a change to a published shift waits beside it; the published one stays in force and is kept in the history
  const ch = sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id }, 'planner'); assert.deepEqual([ch.id, ch.state, ch.was?.shiftId], [tue.id, 'changed', early.id]);
  assert.equal(day(ann.id, '2026-11-03').shift, 'Early');
  assert.equal(sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: early.id }, 'planner').state, 'published', 'put back as it was: nothing pending');
  sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id }, 'planner'); sr.remove(T, { start: '2026-11-02', id: tue.id, undo: true }); assert.equal(sr.week(T, '2026-11-02').pending, 0);
  sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id }, 'planner');
  const sat = sr.week(T, '2026-11-02').assignments.find(a => a.date === '2026-11-07')!; sr.remove(T, { start: '2026-11-02', id: sat.id }, 'planner');
  assert.equal(day(ann.id, '2026-11-07').shift, 'Night', 'a cancellation is not in force until published');
  const v2 = sr.publish(T, '2026-11-02', 'boss', NOW); assert.deepEqual(v2.changes.map(c => [c.kind, c.date, c.shift, c.before ?? '']).sort(), [['cancelled', '2026-11-07', 'Night', ''], ['changed', '2026-11-03', 'Office', 'Ann T: Early']]);
  assert.deepEqual([day(ann.id, '2026-11-03').shift, day(ann.id, '2026-11-07').shift], ['Office', '(rostered off)']);
  assert.deepEqual(sr.history(T, '2026-11-02').map(h => h.version), [2, 1]);
});

test('checks, open shifts and copying a week', () => {
  const { sr, svc, tna, office, night, person, fails } = setup(), ann = person('Ann'), bob = person('Bob'), early = tna.saveShift(T, { name: 'Dawn', start: '05:00', end: '13:00', breakMinutes: 30 });
  // a night shift then an early start is two shifts at once and stops publication
  sr.assign(T, { personId: ann.id, date: '2026-11-02', shiftId: night.id });
  assert.equal(sr.assign(T, { personId: ann.id, date: '2026-11-02', shiftId: night.id }).state, 'draft'); assert.equal(sr.week(T, '2026-11-02').assignments.length, 1, 'the same person and date again replaces the shift: one per person per day');
  const clash = sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: early.id });
  let wk = sr.week(T, '2026-11-02'); assert.deepEqual(wk.issues.map(i => i.level), ['block']); assert.match(wk.issues[0].text, /Ann T is on two shifts at once/);
  fails(() => sr.publish(T, '2026-11-02', 'boss'), 409, /cannot be published yet/);
  // moved to the office shift: 2 hours after the night shift ends, so it is a rest warning, not a block
  sr.assign(T, { id: clash.id, personId: ann.id, date: '2026-11-03', shiftId: office.id });
  wk = sr.week(T, '2026-11-02'); assert.deepEqual(wk.issues.map(i => i.level), ['warn']); assert.match(wk.issues[0].text, /2 hours of rest .* your limit is 12/);
  assert.deepEqual(sr.setSettings(T, { minRestHours: 1, maxWeekHours: 10 }), { minRestHours: 1, maxWeekHours: 10 }); fails(() => sr.setSettings(T, { minRestHours: 30 }), 400, /0 to 24/);
  wk = sr.week(T, '2026-11-02'); assert.match(wk.issues[0].text, /rostered for 15.5 hours this week; your limit is 10/);
  // an open shift: nobody yet, with places; then given to someone
  fails(() => sr.assign(T, { date: '2026-11-04', shiftId: office.id, places: 0 }), 400, /1 to 99 places/);
  const open = sr.assign(T, { date: '2026-11-04', shiftId: office.id, places: 2, note: 'Stocktake' }); assert.deepEqual([open.personId, open.places], [null, 2]);
  assert.equal(sr.week(T, '2026-11-02').totals.find(t => t.date === '2026-11-04')!.open, 2);
  assert.equal(sr.assign(T, { id: open.id, personId: bob.id, date: '2026-11-04', shiftId: office.id }).personId, bob.id);
  sr.publish(T, '2026-11-02', 'boss');

  // copy into the next week: drafts, nothing in force; a second copy adds nothing; someone who has left is skipped with the reason
  svc.savePerson(T, { ...svc.store.getPerson(T, bob.id)!, tna: false });
  const c1 = sr.copy(T, '2026-11-09', 'planner'); assert.deepEqual([c1.copied, c1.skipped.map(s => s.reason)], [2, ['the person is no longer on file or linked to time and attendance']]);
  const next = sr.week(T, '2026-11-09'); assert.deepEqual([next.assignments.map(a => a.state), next.assignments.map(a => a.date).sort(), next.version], [['draft', 'draft'], ['2026-11-09', '2026-11-10'], 0]);
  assert.equal(sr.copy(T, '2026-11-11', 'planner').copied, 0, 'copying twice adds nothing');
  // a user limited to some people sees and changes only those
  const onlyAnn = (id: string) => id === ann.id; assert.equal(sr.week(T, '2026-11-02', onlyAnn).people.length, 1);
  fails(() => sr.assign(T, { personId: bob.id, date: '2026-11-12', shiftId: office.id }, 'x', onlyAnn), 404, /not on file/);
});
