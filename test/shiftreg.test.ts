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
  { const v = sr.setSettings(T, { minRestHours: 1, maxWeekHours: 10 }); assert.deepEqual([v.minRestHours, v.maxWeekHours], [1, 10]); } fails(() => sr.setSettings(T, { minRestHours: 30 }), 400, /0 to 24/);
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

test('employment categories: weekly hours each, and open shifts given out in the order of the categories', () => {
  const { sr, svc, tna, office, person, fails } = setup();
  const set = sr.settings(T); assert.deepEqual(set.categories.map(c => [c.id, c.name, c.weeklyHours]), [['permanent', 'Permanent', 40], ['permanent_pt', 'Permanent Part Time', 30], ['part_time', 'Part Time', 24], ['casual', 'Casual', 16], ['seasonal', 'Seasonal', 16]]);
  fails(() => sr.setSettings(T, { categories: [{ id: 'permanent', weeklyHours: 40 }] }), 400, /every category once/);
  fails(() => sr.setSettings(T, { categories: set.categories.map(c => ({ id: c.id, weeklyHours: c.id === 'casual' ? 500 : 8 })) }), 400, /Casual: 0 to 112/);
  // the employer's own order and hours: permanent 16 h first, then casual 8 h, then the rest
  const mine = sr.setSettings(T, { categories: [{ id: 'permanent', weeklyHours: 16 }, { id: 'casual', weeklyHours: 8 }, { id: 'permanent_pt', weeklyHours: 0 }, { id: 'part_time', weeklyHours: 8 }, { id: 'seasonal', weeklyHours: 8 }] });
  assert.deepEqual([mine.categories.map(c => c.id), mine.minRestHours], [['permanent', 'casual', 'permanent_pt', 'part_time', 'seasonal'], 12], 'the other settings stay');

  const pam = person('Pam'), pete = person('Pete'), cas = person('Cas'), ppt = person('Ppt'), nil = person('Nil');
  assert.deepEqual(sr.setCategory(T, { personIds: [pam.id, pete.id], category: 'permanent' }), { changed: 2 }); sr.setCategory(T, { personIds: [cas.id], category: 'casual' }); sr.setCategory(T, { personIds: [ppt.id], category: 'permanent_pt' });
  fails(() => sr.setCategory(T, { personIds: [pam.id], category: 'boss' }), 400, /does not exist/); assert.equal(svc.store.getPerson(T, pam.id)!.empCategory, 'permanent');
  assert.equal(svc.savePerson(T, { ...svc.store.getPerson(T, cas.id)!, firstName: 'Cass' }).empCategory, 'casual', 'saving the person keeps the category');

  fails(() => sr.fill(T, '2026-11-02'), 409, /no open shifts/);
  // 8-hour office shifts: 2 places on each of Mon, Tue and Wed = 6 places. Pam already works Monday.
  sr.assign(T, { personId: pam.id, date: '2026-11-02', shiftId: office.id });
  for (const d of ['2026-11-02', '2026-11-03', '2026-11-04']) sr.assign(T, { date: d, shiftId: office.id, places: 2 });
  const r = sr.fill(T, '2026-11-02', 'planner');
  // permanent first, each to 16 h: Pete gets Mon and Tue, Pam (8 h already) gets Tue. Then casual to 8 h: Cas gets Mon. Permanent Part Time is set to 0 hours, and Nil has no category.
  assert.deepEqual([r.assigned, r.left, r.places, r.uncategorised], [4, 2, 6, 1]);
  assert.deepEqual(r.byCategory.map(c => [c.id, c.shifts, c.hours, c.stillBelow]), [['permanent', 3, 24, 0], ['casual', 1, 8, 0], ['permanent_pt', 0, 0, 0], ['part_time', 0, 0, 0], ['seasonal', 0, 0, 0]]);
  const wk = sr.week(T, '2026-11-02'), on = (id: string) => wk.assignments.filter(a => a.personId === id).map(a => a.date).sort();
  assert.deepEqual([on(pam.id), on(pete.id), on(cas.id), on(ppt.id), on(nil.id)], [['2026-11-02', '2026-11-03'], ['2026-11-02', '2026-11-03'], ['2026-11-02'], [], []]);
  assert.ok(wk.assignments.every(a => a.state === 'draft'), 'given out as drafts');
  assert.deepEqual(wk.assignments.filter(a => !a.personId).map(a => [a.date, a.places]), [['2026-11-04', 2]], 'what was given out is no longer open');
  assert.deepEqual(wk.people.map(p => [p.name, p.category, p.hours]), [['Pam T', 'permanent', 16], ['Pete T', 'permanent', 16], ['Cass T', 'casual', 8], ['Ppt T', 'permanent_pt', 0], ['Nil T', '', 0]], 'listed in the order of the categories');
  assert.deepEqual(wk.categories.map(c => [c.id, c.people, c.rosteredHours, c.targetHours, c.below]), [['permanent', 2, 32, 32, 0], ['casual', 1, 8, 8, 0], ['permanent_pt', 1, 0, 0, 0], ['part_time', 0, 0, 0, 0], ['seasonal', 0, 0, 0, 0], ['', 1, 0, 0, 0]]);
  assert.equal(sr.fill(T, '2026-11-02').assigned, 0, 'everyone is at their hours: a second run gives nothing');
  // more than the category's hours by hand is a warning; rest is respected when filling (a night shift cannot follow the office day)
  sr.assign(T, { personId: cas.id, date: '2026-11-05', shiftId: office.id }); assert.match(sr.week(T, '2026-11-02').issues.map(i => i.text).join(' '), /Cass T is rostered for 16 hours this week; Casual is set to 8/);
  const late = tna.saveShift(T, { name: 'Late', start: '18:00', end: '23:00', breakMinutes: 0 }); sr.setSettings(T, { categories: mine.categories.map(c => ({ id: c.id, weeklyHours: c.id === 'permanent' ? 40 : 0 })) });
  sr.assign(T, { date: '2026-11-03', shiftId: late.id, places: 2 }); const r2 = sr.fill(T, '2026-11-02');
  assert.equal(wk.assignments.length > 0 && sr.week(T, '2026-11-02').assignments.some(a => a.shiftId === late.id && a.personId), false, 'both permanent people work Tuesday already: one shift a day');
  assert.equal(r2.assigned, 2, 'they take the two Wednesday office places instead');
  // an open shift that was published and is then given out stays in force until the week is published again
  sr.publish(T, '2026-11-02', 'boss'); sr.setCategory(T, { personIds: [nil.id], category: 'permanent' }); sr.fill(T, '2026-11-02');
  assert.deepEqual(sr.week(T, '2026-11-02').assignments.filter(a => a.shiftId === late.id).map(a => [a.personId === nil.id ? 'Nil' : a.personId, a.state, a.places ?? 0]).sort((x, y) => String(x[1]).localeCompare(String(y[1]))), [[null, 'changed', 1], ['Nil', 'draft', 0]]);
});
