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

test('availability and leave: checked on the roster, respected by the fill, and leave is not an absence', () => {
  const { sr, tna, office, night, person, day, fails } = setup(), ann = person('Ann'), bob = person('Bob'); sr.setCategory(T, { personIds: [ann.id, bob.id], category: 'permanent' });
  // a normal week: Ann never on Wednesdays, and on Thursdays only 07:00 to 18:00
  fails(() => sr.setAvailability(T, { personId: ann.id, days: { 4: { kind: 'window', from: '18:00', to: '07:00' } } }), 400, /Thursday: give a start and a later end/);
  const a = sr.setAvailability(T, { personId: ann.id, days: { 3: { kind: 'none' }, 4: { kind: 'window', from: '07:00', to: '18:00' } } }); assert.deepEqual([a.days[3], a.days[4], a.days[1]], [{ kind: 'none' }, { kind: 'window', from: '07:00', to: '18:00' }, { kind: 'any' }]);
  // time off: Bob on annual leave Mon to Tue; Ann not available on Friday
  fails(() => sr.addTimeOff(T, { personId: bob.id, from: '2026-11-03', to: '2026-11-02' }), 400, /before the first/); fails(() => sr.addTimeOff(T, { personId: 'ghost', from: '2026-11-03' }), 404, /person not found/);
  const lv = sr.addTimeOff(T, { personId: bob.id, from: '2026-11-02', to: '2026-11-03', type: 'annual' }, 'hr'); sr.addTimeOff(T, { personId: ann.id, from: '2026-11-06', kind: 'unavailable', note: 'Exam' }, 'hr');
  assert.deepEqual(sr.person(T, bob.id).timeOff.map(o => [o.from, o.to, o.kind, o.type, o.by]), [['2026-11-02', '2026-11-03', 'leave', 'annual', 'hr']]);
  let wk = sr.week(T, '2026-11-02'); assert.deepEqual([wk.away[bob.id]['2026-11-02'], wk.away[ann.id]['2026-11-04'].kind, wk.away[ann.id]['2026-11-05'].text, wk.away[ann.id]['2026-11-06'].text], [{ kind: 'leave', text: 'Annual leave' }, 'unavailable', 'Available 07:00 to 18:00', 'Not available: Exam']);

  // by hand: a shift on leave stops publishing; outside availability is a warning (the office day fits Thursday's window, a night shift does not)
  sr.assign(T, { personId: bob.id, date: '2026-11-02', shiftId: office.id }); sr.assign(T, { personId: ann.id, date: '2026-11-04', shiftId: office.id }); const thu = sr.assign(T, { personId: ann.id, date: '2026-11-05', shiftId: office.id });
  wk = sr.week(T, '2026-11-02'); assert.deepEqual(wk.issues.map(i => [i.level, i.date]), [['block', '2026-11-02'], ['warn', '2026-11-04']]); assert.match(wk.issues[0].text, /Bob T is on leave on 2026-11-02 \(Annual leave\)/);
  fails(() => sr.publish(T, '2026-11-02', 'boss'), 409, /cannot be published yet: Bob T is on leave/);
  sr.assign(T, { id: thu.id, personId: ann.id, date: '2026-11-05', shiftId: night.id }); assert.match(sr.week(T, '2026-11-02').issues.map(i => i.text).join(' '), /Night on 2026-11-05 outside their availability \(available 07:00 to 18:00\)/);
  for (const x of sr.week(T, '2026-11-02').assignments) sr.remove(T, { start: '2026-11-02', id: x.id });

  // the fill leaves people out on days they are away: Monday goes to Ann only, Wednesday to Bob only, Friday to Bob only
  for (const d of ['2026-11-02', '2026-11-04', '2026-11-06']) sr.assign(T, { date: d, shiftId: office.id, places: 2 });
  sr.fill(T, '2026-11-02'); wk = sr.week(T, '2026-11-02'); const on = (id: string) => wk.assignments.filter(x => x.personId === id).map(x => x.date).sort();
  assert.deepEqual([on(ann.id), on(bob.id), wk.issues.length], [['2026-11-02'], ['2026-11-04', '2026-11-06'], 0]);

  // Time Register: Bob has his fixed office shift and no roster that week once the drafts are gone; his leave days are not absences
  for (const x of sr.week(T, '2026-11-02').assignments) sr.remove(T, { start: '2026-11-02', id: x.id });
  const mon = day(bob.id, '2026-11-02'), wed = day(bob.id, '2026-11-04'); assert.deepEqual([mon.status, mon.note, wed.status], ['rest', 'on leave: Annual leave', 'absent']);
  sr.removeTimeOff(T, lv.id); assert.equal(day(bob.id, '2026-11-02').status, 'absent'); fails(() => sr.removeTimeOff(T, lv.id), 404, /no longer on file/); void tna;
});

test('rotating patterns: a cycle rolled out over weeks as drafts, staggered for crews, and safe to repeat', () => {
  const { sr, tna, office, night, person, fails } = setup(), ann = person('Ann'), bob = person('Bob'), day = tna.saveShift(T, { name: 'Day', start: '06:00', end: '18:00', breakMinutes: 60 }); void office;
  fails(() => sr.savePattern(T, { name: '', cycle: [day.id, ''] }), 400, /name/); fails(() => sr.savePattern(T, { name: 'x', cycle: [day.id] }), 400, /2 to 56 days/); fails(() => sr.savePattern(T, { name: 'x', cycle: ['', ''] }), 400, /at least one shift/); fails(() => sr.savePattern(T, { name: 'x', cycle: ['nope', ''] }), 400, /does not exist/);
  // two days, two nights, four off: a cycle of eight
  const p = sr.savePattern(T, { name: '2-2-4', cycle: [day.id, day.id, night.id, night.id, '', '', '', ''] }, 'boss'); fails(() => sr.savePattern(T, { name: '2-2-4', cycle: [day.id, ''] }), 409, /already has that name/);
  assert.equal(sr.savePattern(T, { id: p.id, name: '2-2-4 crew', cycle: p.cycle }).id, p.id); assert.deepEqual(sr.patterns(T).map(x => [x.name, x.cycle.length]), [['2-2-4 crew', 8]]);
  fails(() => sr.applyPattern(T, { patternId: p.id, personIds: [ann.id], from: '2026-11-02', weeks: 20 }), 400, /1 to 12 weeks/); fails(() => sr.applyPattern(T, { patternId: p.id, personIds: [ann.id], from: '2026-11-02', startDay: 9 }), 400, /1 to 8/); fails(() => sr.applyPattern(T, { patternId: p.id, personIds: ['ghost'], from: '2026-11-02' }), 400, /choose 1 to 1000/);
  // Ann is on leave on the first Monday; the second crew member starts four days into the cycle
  sr.addTimeOff(T, { personId: ann.id, from: '2026-11-02', type: 'annual' });
  const r = sr.applyPattern(T, { patternId: p.id, personIds: [ann.id, bob.id], from: '2026-11-04', weeks: 2, startDay: 1, stagger: 4 }, 'planner');
  assert.deepEqual([r.from, r.to, r.added, r.leave, r.existing], ['2026-11-02', '2026-11-15', 13, 1, 0], 'whole weeks from the Monday; 7 shifts each in 14 days, less Ann\'s day of leave');
  const of = (id: string, wk: string) => sr.week(T, wk).assignments.filter(a => a.personId === id).sort((x, y) => x.date < y.date ? -1 : 1).map(a => `${a.date.slice(8)}${a.shiftId === day.id ? 'D' : 'N'}`).join(' ');
  assert.deepEqual([of(ann.id, '2026-11-02'), of(ann.id, '2026-11-09')], ['03D 04N 05N', '10D 11D 12N 13N'], 'days 1-2 day shift, 3-4 night, 5-8 off, then round again');
  assert.deepEqual([of(bob.id, '2026-11-02'), of(bob.id, '2026-11-09')], ['06D 07D 08N', '09N 14D 15D'], 'four days behind: off while Ann works');
  assert.ok(sr.week(T, '2026-11-02').assignments.every(a => a.state === 'draft')); assert.equal(sr.week(T, '2026-11-02').issues.filter(i => i.level === 'block').length, 0);
  const again = sr.applyPattern(T, { patternId: p.id, personIds: [ann.id, bob.id], from: '2026-11-02', weeks: 2, stagger: 4 }); assert.deepEqual([again.added, again.existing, again.leave], [0, 13, 1], 'rolling out twice adds nothing');
  sr.removePattern(T, p.id); assert.equal(sr.patterns(T).length, 0); assert.equal(sr.week(T, '2026-11-02').assignments.length, 6, 'the shifts stay when the pattern goes');
});

test('access from the roster: a published shift moves the person to that shift\'s access profile for the day', async () => {
  const { ProfileService } = await import('../src/profiles.ts');
  const { sr, svc, office, night, person, fails } = setup(), profiles = new ProfileService(svc), P = (id: string) => svc.store.getPerson(T, id)!;
  const gDay = svc.saveGroup(T, { name: 'Day doors', areaIds: ['plant'] }), gNight = svc.saveGroup(T, { name: 'Night doors', areaIds: ['plant'] }), gBase = svc.saveGroup(T, { name: 'Canteen', areaIds: ['canteen'] });
  const pDay = svc.saveProfile(T, { name: 'Day worker', groupIds: [gDay.id] }), pNight = svc.saveProfile(T, { name: 'Night worker', groupIds: [gNight.id] }), pBase = svc.saveProfile(T, { name: 'Staff', groupIds: [gBase.id] });
  const ann = person('Ann'); svc.setPersonProfile(T, ann.id, pBase.id);
  fails(() => sr.setAccessLink(T, { enabled: true }), 400, /link at least one shift/); fails(() => sr.setAccessLink(T, { shiftProfiles: { [office.id]: 'nope' } }), 400, /from the list/);
  const NOW0 = Date.parse('2026-10-30T08:00:00Z');                                          // the Friday before the week of 2 November
  // off: nothing published changes access while the link is off
  sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id }); const v1 = sr.publish(T, '2026-11-02', 'boss', NOW0); assert.equal(v1.access, undefined); assert.equal((P(ann.id).profileRoster ?? []).length, 0);
  // on: office shift = Day worker, night shift = Night worker, a day without a shift = own groups only
  assert.deepEqual(sr.setAccessLink(T, { enabled: true, shiftProfiles: { [office.id]: pDay.id, [night.id]: pNight.id }, off: 'none' }), { enabled: true, shiftProfiles: { [office.id]: pDay.id, [night.id]: pNight.id }, off: 'none', mode: 'day', leadMinutes: 30, afterMinutes: 30 });
  sr.assign(T, { personId: ann.id, date: '2026-11-04', shiftId: night.id }); sr.assign(T, { personId: ann.id, date: '2026-11-07', shiftId: office.id });
  const v2 = sr.publish(T, '2026-11-02', 'boss', NOW0); assert.deepEqual(v2.access, { people: 1, changes: 7 });
  const plan = () => (P(ann.id).profileRoster ?? []).map(r => `${r.from.slice(5)} ${r.profileId === pDay.id ? 'day' : r.profileId === pNight.id ? 'night' : r.profileId === pBase.id ? 'base' : r.profileId === null ? 'none' : '?'}`);
  // Mon off; Tue office; Wed night; Thu still the night profile (the morning after); Fri off; Sat office; Sun off; then back to how she was
  assert.deepEqual(plan(), ['11-02 none', '11-03 day', '11-04 night', '11-06 none', '11-07 day', '11-08 none', '11-09 base']);
  // the existing profile roster puts each into force on its day
  const at = (iso: string) => { profiles.apply(T, Date.parse(iso)); const p = P(ann.id); return p.profileId === pDay.id ? 'day' : p.profileId === pNight.id ? 'night' : p.profileId === pBase.id ? 'base' : 'none'; };
  assert.deepEqual([at('2026-11-01T12:00:00Z'), at('2026-11-03T05:00:00Z'), at('2026-11-04T05:00:00Z'), at('2026-11-05T05:00:00Z'), at('2026-11-06T05:00:00Z')], ['base', 'day', 'night', 'night', 'none']);
  assert.deepEqual([...P(ann.id).accessGroupIds], [], 'a day off with "own groups only": she has none of her own');
  // mid-week change, published on the Friday: only today and later is rewritten; Saturday's shift is cancelled, so she is off from Friday and back to base on Monday
  const sat = sr.week(T, '2026-11-02').assignments.find(a => a.date === '2026-11-07')!; sr.remove(T, { start: '2026-11-02', id: sat.id });
  const v3 = sr.publish(T, '2026-11-02', 'boss', Date.parse('2026-11-06T06:00:00Z')); assert.deepEqual(v3.access, { people: 1, changes: 2 }); assert.deepEqual(plan(), ['11-06 none', '11-09 base']);
  assert.equal(at('2026-11-09T05:00:00Z'), 'base'); assert.deepEqual([...P(ann.id).accessGroupIds], [gBase.id]);
  // a week long over changes nothing
  sr.assign(T, { personId: ann.id, date: '2026-10-06', shiftId: office.id }); assert.deepEqual(sr.publish(T, '2026-10-05', 'boss', Date.parse('2026-11-10T06:00:00Z')).access, { people: 0, changes: 0 });
});

test('access windows to the minute, a profile per branch, approved overtime, and a record of every change', async () => {
  const { ProfileService } = await import('../src/profiles.ts');
  const { sr, svc, office, person, fails } = setup(), profiles = new ProfileService(svc), P = (id: string) => svc.store.getPerson(T, id)!, notes: string[] = []; sr.notify = (_t, subject) => { notes.push(subject); };
  const g = (n: string) => svc.saveGroup(T, { name: n, areaIds: ['plant'] }), pCpt = svc.saveProfile(T, { name: 'CPT day', groupIds: [g('a').id] }), pJhb = svc.saveProfile(T, { name: 'JHB day', groupIds: [g('b').id] }), pOut = svc.saveProfile(T, { name: 'Canteen only', groupIds: [g('c').id] });
  const ann = person('Ann', { branch: 'Cape Town' }), jay = person('Jay', { branch: 'Johannesburg' }); svc.setPersonProfile(T, ann.id, pOut.id); svc.setPersonProfile(T, jay.id, pOut.id);
  fails(() => sr.setAccessLink(T, { shiftProfiles: { [office.id]: pCpt.id }, leadMinutes: 900 }), 400, /before the shift: 0 to 240/);
  // the office shift (08:00 to 17:00) opens the day profile from 07:30 to 17:15; Johannesburg has its own profile
  const link = sr.setAccessLink(T, { enabled: true, mode: 'window', leadMinutes: 30, afterMinutes: 15, off: 'last', shiftProfiles: { [office.id]: pCpt.id, [office.id + '|Johannesburg']: pJhb.id } }); assert.deepEqual([link.mode, link.leadMinutes, link.afterMinutes, Object.keys(link.shiftProfiles).length], ['window', 30, 15, 2]);
  fails(() => sr.extend(T, { start: '2026-11-02', id: 'nope', until: '19:00' }, 'boss'), 404, /not published/);
  const tue = sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id }); sr.assign(T, { personId: ann.id, date: '2026-11-04', shiftId: office.id }); sr.assign(T, { personId: jay.id, date: '2026-11-03', shiftId: office.id });
  const sun = Date.parse('2026-11-01T10:00:00Z'), pub = sr.publish(T, '2026-11-02', 'boss', sun); assert.deepEqual(pub.access, { people: 2, changes: 8 });
  const name = (id: string | null) => id === pCpt.id ? 'cpt' : id === pJhb.id ? 'jhb' : id === pOut.id ? 'out' : 'none', plan = (id: string) => (P(id).profileRoster ?? []).map(r => `${r.from.slice(8)} ${r.time} ${name(r.profileId)}`);
  assert.deepEqual(plan(ann.id), ['02 00:00 out', '03 07:30 cpt', '03 17:15 out', '04 07:30 cpt', '04 17:15 out']); assert.deepEqual(plan(jay.id), ['02 00:00 out', '03 07:30 jhb', '03 17:15 out'], 'going back to how they were needs no extra step when that is where they already are');
  // the profile roster applies each one at its minute (site time is UTC+2), and the follow-up marks the record
  const at = (iso: string) => { profiles.apply(T, Date.parse(iso)); sr.accessTick(T, Date.parse(iso)); return [name(P(ann.id).profileId ?? null), name(P(jay.id).profileId ?? null)].join(' '); };
  assert.deepEqual([at('2026-11-03T05:29:00Z'), at('2026-11-03T05:30:00Z'), at('2026-11-03T15:14:00Z'), at('2026-11-03T15:15:00Z')], ['out out', 'cpt jhb', 'cpt jhb', 'out out']);
  const states = () => { const c: Record<string, number> = {}; for (const x of sr.grantList(T, '2026-11-02')) c[x.state] = (c[x.state] ?? 0) + 1; return c; };
  assert.deepEqual(states(), { accepted: 2, expired: 4, pending: 2 }, 'the two now in force are accepted, the four they replaced have ended, two are still to come');
  assert.deepEqual(sr.grantList(T, '2026-11-02').filter(x => x.state === 'accepted').map(x => [x.person, x.from, x.time, x.profile]).sort(), [['Ann T', '2026-11-03', '17:15', 'Canteen only'], ['Jay T', '2026-11-03', '17:15', 'Canteen only']]);
  // approved overtime on Wednesday to 19:00: the window is rewritten from now on, at once, and what was pending is withdrawn
  const wed = sr.week(T, '2026-11-02').assignments.find(a => a.personId === ann.id && a.date === '2026-11-04')!, x = sr.extend(T, { start: '2026-11-02', id: wed.id, until: '19:00' }, 'boss', Date.parse('2026-11-04T08:00:00Z'));
  assert.equal(x.until, '19:00'); assert.deepEqual(plan(ann.id).slice(-2), ['04 10:00 cpt', '04 19:15 out'], 'inside the window now: the day profile at once, then out at 19:15');
  assert.equal(sr.week(T, '2026-11-02').extend[wed.id], '19:00'); assert.equal(at('2026-11-04T16:00:00Z'), 'cpt out', 'still in at 18:00 site time'); assert.equal(at('2026-11-04T17:15:00Z'), 'out out');
  assert.ok(states().withdrawn >= 2); void tue;
  // refused: the profile is removed before a change comes due. The record says why and a notice goes out; nothing else changes.
  sr.assign(T, { personId: jay.id, date: '2026-11-06', shiftId: office.id }); sr.publish(T, '2026-11-02', 'boss', Date.parse('2026-11-05T08:00:00Z'));
  svc.setPersonProfile(T, jay.id, null); svc.store.setSetting(T, 'access.profiles', JSON.stringify(svc.listProfiles(T).filter(p => p.id !== pJhb.id)));
  at('2026-11-06T05:31:00Z'); const refused = sr.grantList(T, '2026-11-02').filter(v => v.state === 'rejected'); assert.deepEqual(refused.map(v => [v.person, v.reason]), [['Jay T', 'its access profile was removed']]);
  assert.deepEqual(notes, ['Roster access change refused: Jay T']); at('2026-11-06T05:35:00Z'); assert.equal(notes.length, 1, 'told once');
});

test('roster cost, demand, fatigue and how the work is shared', () => {
  const { sr, tna, office, night, person, fails } = setup(), ann = person('Ann'), bob = person('Bob'), cas = person('Cas'); sr.setCategory(T, { personIds: [ann.id, bob.id], category: 'permanent' }); sr.setCategory(T, { personIds: [cas.id], category: 'casual' });
  // pay: R100 an hour for permanent, Bob on his own R150; casual has no rate. Sunday is paid double (the Time Register rule).
  fails(() => sr.setPay(T, { rates: { permanent: -5 } }), 400, /Permanent rate: 0 to/); const pay = sr.setPay(T, { rates: { permanent: 100 }, people: { [bob.id]: 150 }, budget: 3000 }); assert.deepEqual([pay.rates, pay.people[bob.id], pay.budget, pay.currency], [{ permanent: 100 }, 150, 3000, 'R']);
  sr.assign(T, { personId: ann.id, date: '2026-11-02', shiftId: office.id }); sr.assign(T, { personId: bob.id, date: '2026-11-02', shiftId: office.id }); sr.assign(T, { personId: ann.id, date: '2026-11-08', shiftId: office.id }); sr.assign(T, { personId: cas.id, date: '2026-11-03', shiftId: office.id });
  assert.equal((sr.week(T, '2026-11-02') as any).cost, undefined, 'not shown unless asked for by an administrator'); assert.equal((sr.week(T, '2026-11-02', () => true, true) as any).cost, undefined, 'nor to a user limited to some people');
  const c = (sr.week(T, '2026-11-02', undefined, true) as any).cost; assert.deepEqual([c.total, c.byDay[0], c.byDay[6], c.byCategory, c.budget, c.over, c.unpriced], [3600, 2000, 1600, { permanent: 3600 }, 3000, 600, 1], 'Mon 8 h x 100 + 8 h x 150; Sun 8 h x 100 x 2; the casual has no rate');
  // demand: the office shift needs 3 on Monday and 2 on Tuesday; two are rostered on Monday and one on Tuesday
  fails(() => sr.setDemand(T, { demand: { [office.id]: [5000] } }), 400, /0 to 999/); sr.setDemand(T, { demand: { [office.id]: [3, 2, 0, 0, 0, 0, 0], nope: [1] } }); assert.deepEqual(sr.demand(T), { [office.id]: [3, 2, 0, 0, 0, 0, 0] });
  assert.deepEqual(sr.week(T, '2026-11-02').short, [1, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(sr.openFromDemand(T, '2026-11-02'), { places: 2, shifts: 2 }); assert.deepEqual(sr.week(T, '2026-11-02').short, [0, 0, 0, 0, 0, 0, 0]); assert.deepEqual(sr.openFromDemand(T, '2026-11-02'), { places: 0, shifts: 0 }, 'twice adds nothing');
  // fatigue: Cas on seven days in a row, then five nights in a row, against limits of 6 and 4
  for (const d of ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15']) sr.assign(T, { personId: cas.id, date: d, shiftId: office.id });
  const texts = (wk: string) => sr.week(T, wk).issues.map(i => i.text).join(' | '); assert.match(texts('2026-11-09'), /Cas T works more than 6 days in a row, up to 2026-11-15/);
  for (const d of ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20']) sr.assign(T, { personId: bob.id, date: d, shiftId: night.id }); assert.match(texts('2026-11-16'), /Bob T works more than 4 night shifts in a row, up to 2026-11-20/);
  assert.deepEqual([sr.setSettings(T, { maxDaysInRow: 10, maxNightsInRow: 7 }).maxDaysInRow, /in a row/.test(texts('2026-11-09') + texts('2026-11-16'))], [10, false]); fails(() => sr.setSettings(T, { maxDaysInRow: 0 }), 400, /1 to 31/);
  // how the work was shared over the three weeks to 22 November
  const f = sr.fairness(T, '2026-11-16', 3); assert.deepEqual([f.from, f.to], ['2026-11-02', '2026-11-22']);
  assert.deepEqual(f.rows.map(r => [r.name, r.categoryName, r.hours, r.shifts, r.nights, r.weekend, r.categoryAverage]), [['Bob T', 'Permanent', 45.5, 6, 5, 0, 30.8], ['Ann T', 'Permanent', 16, 2, 0, 1, 30.8], ['Cas T', 'Casual', 64, 8, 0, 2, 64]]); void tna;
});

test('split shifts: two shifts in a day, the gap unpaid, and no rest warning between the two parts', () => {
  const { sr, tna, office, person, punch, day, fails } = setup(), ann = person('Ann'), bob = person('Bob');
  const breakfast = tna.saveShift(T, { name: 'Breakfast', start: '06:00', end: '10:00' }), dinner = tna.saveShift(T, { name: 'Dinner', start: '17:00', end: '21:00', breaks: [{ name: 'Tea', minutes: 15, paid: true }] }), lunch = tna.saveShift(T, { name: 'Lunch', start: '09:00', end: '13:00' });
  const first = sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: breakfast.id }), second = sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: dinner.id, add: true });
  assert.notEqual(first.id, second.id); assert.equal(sr.week(T, '2026-11-02').assignments.length, 2);
  fails(() => sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: dinner.id, add: true }), 409, /already has that shift/); fails(() => sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id }), 409, /more than one shift on that date/);
  // without "add", a single shift on a day is still replaced, as before
  sr.assign(T, { personId: bob.id, date: '2026-11-03', shiftId: office.id }); sr.assign(T, { personId: bob.id, date: '2026-11-03', shiftId: breakfast.id }); assert.deepEqual(sr.week(T, '2026-11-02').assignments.filter(a => a.personId === bob.id).map(a => a.shiftId), [breakfast.id]);
  // seven hours between the two parts is not a rest warning; overlapping parts still stop publication
  assert.deepEqual(sr.week(T, '2026-11-02').issues, []); const clash = sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: lunch.id, add: true });
  assert.match(sr.week(T, '2026-11-02').issues.filter(i => i.level === 'block').map(i => i.text).join(' '), /Ann T is on two shifts at once: Breakfast .* and Lunch/); sr.remove(T, { start: '2026-11-02', id: clash.id });
  fails(() => { sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: lunch.id, add: true }); sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id, add: true }); }, 409, /at most three shifts/);
  sr.remove(T, { start: '2026-11-02', id: sr.week(T, '2026-11-02').assignments.find(a => a.shiftId === lunch.id)!.id });
  assert.deepEqual(sr.week(T, '2026-11-02').totals.find(t => t.date === '2026-11-03'), { date: '2026-11-03', people: 3, hours: 12, open: 0 }, 'Ann 4 + 4, Bob 4');
  sr.publish(T, '2026-11-02', 'boss', NOW);
  // Time Register: one day, 06:00 to 21:00, with the 7-hour gap unpaid: 8 scheduled hours, and she is neither late nor early
  punch(ann, 'in', '2026-11-03T06:00'); punch(ann, 'out', '2026-11-03T10:00'); punch(ann, 'in', '2026-11-03T17:00'); punch(ann, 'out', '2026-11-03T21:00');
  const t = day(ann.id, '2026-11-03'); assert.deepEqual([t.shift, t.scheduledMin, t.workedMin, t.normalMin, t.overtimeMin, t.lateMin, t.earlyMin, t.awayMin], ['Breakfast + Dinner', 480, 480, 480, 0, 0, 0, 420]);
  // copying the week keeps both parts, once
  assert.equal(sr.copy(T, '2026-11-09').copied, 3); assert.equal(sr.copy(T, '2026-11-09').copied, 0); assert.equal(sr.week(T, '2026-11-09').assignments.filter(a => a.personId === ann.id).length, 2);
});
