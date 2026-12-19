import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { PayPeriodService } from '../src/payperiods.ts';
import { HourCategoryService } from '../src/hourcats.ts';
import { NoteService } from '../src/notes.ts';
import { PayScriptService, parse, check, evaluate, compile, FormulaError } from '../src/payscript.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', NOW = Date.parse('2026-11-20T12:00:00Z');
let seq = 0;
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), tna = new TnaService(svc), pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay), notes = new NoteService(svc, hours), ps = new PayScriptService(svc, tna, hours, notes);
  hours.scripts = ps;
  svc.addDevice(T, { id: 'in', name: 'In', vendor: 'simulator', host: 'h', direction: 'in' }); svc.addDevice(T, { id: 'out', name: 'Out', vendor: 'simulator', host: 'h', direction: 'out' });
  tna.setRules(T, { minOvertimeMinutes: 0 });
  const shift = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 0, graceEarlyMinutes: 0, days: [1, 2, 3, 4, 5] });
  const person = (first: string) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, shiftId: shift.id });
  const punch = (p: { id: string }, dev: string, date: string, t: string) => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(`${date}T${t}`), type: 'access_granted', userId: p.id });
  const work = (p: { id: string }, date: string, a: string, b: string) => { punch(p, 'in', date, a); punch(p, 'out', date, b); };
  const cats = hours.setCategories(T, { categories: [{ code: 'R5', name: 'Rate 5', rate: 2.5 }, { code: 'OT15', name: 'Overtime 1.5', rate: 1.5 }, { code: 'ALLOW', name: 'Attendance allowance', rate: 1 }, { code: 'LEAVE', name: 'Annual leave', rate: 1 }] }, 'admin').categories;
  const types = notes.setTypes(T, { types: [{ code: 'AWOL', name: 'Absent without leave', points: -3 }, { code: 'PERM', name: 'Permission to be away', points: 0, permission: true }] }, 'admin');
  return { svc, tna, hours, notes, ps, person, work, cat: (c: string) => cats.find(x => x.code === c)!.id, type: (c: string) => types.find(x => x.code === c)!.id };
}
const tot = (hours: HourCategoryService, from: string, to: string, p: { id: string }) => Object.fromEntries(hours.totals(T, from, to, { now: NOW }).filter(r => r.personId === p.id).map(r => [r.code, r.totalMin]));
const calc = (src: string, vars: Record<string, any> = {}, prev?: Record<string, any>) => { const n = parse(src); check(n); return evaluate(n, { day: { vars, notes: new Set(['awol']), added: new Map([['leave', 480]]) }, prev: prev ? { vars: prev, notes: new Set(), added: new Map() } : undefined }); };
const fails = (src: string, re: RegExp) => assert.throws(() => { check(parse(src)); }, (e: any) => e instanceof FormulaError && re.test(e.message), src);

test('a formula is a calculation: numbers, hours, comparisons, and/or/not and a few functions', () => {
  assert.equal(calc('1 + 2 * 3'), 7); assert.equal(calc('(1 + 2) * 3'), 9); assert.equal(calc('-5 + 8'), 3); assert.equal(calc('10 / 4'), 2.5);
  assert.equal(calc('8h'), 480); assert.equal(calc('1.5h + 30m'), 120); assert.equal(calc('8:30'), 510);
  assert.equal(calc('max(0, worked - standard)', { worked: 600, standard: 480 }), 120); assert.equal(calc('max(0, worked - standard)', { worked: 400, standard: 480 }), 0);
  assert.equal(calc('min(overtime, 2h)', { overtime: 200 }), 120); assert.equal(calc('if(late > 0, 0, 30)', { late: 5 }), 0); assert.equal(calc('round(127, 15)'), 120); assert.equal(calc('floor(134, 15)'), 120); assert.equal(calc('ceil(121, 15)'), 135);
  assert.equal(calc('worked >= standard and not absent', { worked: 480, standard: 480, absent: false }), true); assert.equal(calc('dayOfWeek = 6 or isHoliday', { dayOfWeek: 2, isHoliday: true }), true);
  assert.equal(calc('shift == "night"', { shift: 'Night ' }), true); assert.equal(calc('shift <> "Night"', { shift: 'Day' }), true);
  assert.equal(calc('note("AWOL")'), true); assert.equal(calc('note("SICK")'), false); assert.equal(calc('added("leave")'), 480);
  assert.equal(calc('not prev.absentNoPermission', {}, { absentNoPermission: true }), false);
  assert.equal(calc('prev.worked + yesterday.worked', {}, undefined), 0, 'a day that is not there counts as nought');
  assert.equal(calc('WORKED - Standard', { worked: 500, standard: 480 }), 20, 'names are not case sensitive');
});

test('a mistake in a formula is explained, and nothing outside the language can be used', () => {
  fails('worked -', /stops too early/); fails('(worked', /closing bracket/); fails('worked standard', /wrong place/); fails('standrd', /not known.*Did you mean standard/);
  fails('worked + absent', /needs a number/); fails('not worked', /true or false/); fails('max()', /takes 1 to 8/); fails('note(AWOL)', /code in quotes/); fails('shift == 5', /same kind/);
  fails('nextweek.worked', /prev\. or yesterday\./); fails('prev.max(1, 2)', /not known/); fails('8hours', /not written correctly/); fails('"abc', /closing quote/);
  for (const bad of ['process.exit(1)', 'eval("1")', 'constructor', '__proto__', 'worked; 1', 'a => a', 'worked[0]', '`x`', 'require("fs")', 'this', 'globalThis.x', 'toString()', 'worked.constructor']) assert.throws(() => check(parse(bad)), FormulaError, bad);
  fails('1'.repeat(500), /at most 400/); fails('('.repeat(60) + '1' + ')'.repeat(60), /nested too deeply/);
  assert.throws(() => compile('worked > 1', 'quantity'), /number of minutes/); assert.throws(() => compile('worked', 'when'), /true or false/);
  assert.throws(() => calc('worked / (standard - standard)', { worked: 1, standard: 480 }), /divides by nought/);
});

test('rules are checked before anything is saved, keep their order, and every change is audited', () => {
  const { ps, cat, svc, hours } = setup();
  assert.deepEqual(ps.settings(T), { enabled: false, rules: [] });
  assert.deepEqual(ps.check({ quantity: 'max(0, worked - standard)', when: 'not prev.absentNoPermission' }), { ok: true, errors: [] });
  const c = ps.check({ quantity: '', when: 'worked' }); assert.equal(c.ok, false); assert.deepEqual(c.errors.map(e => e.field), ['quantity', 'when']);
  const ok = { name: 'Rate 5', categoryId: cat('R5'), quantity: 'max(0, worked - standard)', when: 'not prev.absentNoPermission', validFrom: '2026-11-01' };
  assert.throws(() => ps.set(T, { rules: [{ ...ok, name: '' }] }, 'admin'), /a name is needed/); assert.throws(() => ps.set(T, { rules: [{ ...ok, categoryId: 'x' }] }, 'admin'), /choose the hour category/);
  assert.throws(() => ps.set(T, { rules: [{ ...ok, quantity: 'worked -' }] }, 'admin'), /rule 1 \(Rate 5\): the quantity is not right: the formula stops too early/); assert.throws(() => ps.set(T, { rules: [{ ...ok, when: 'worked' }] }, 'admin'), /the condition is not right/);
  assert.throws(() => ps.set(T, { rules: [{ ...ok, from: 'pocket' }] }, 'admin'), /taken from/); assert.throws(() => ps.set(T, { rules: [{ ...ok, validFrom: 'soon' }] }, 'admin'), /applies from/); assert.throws(() => ps.set(T, { rules: [ok, ok] }, 'admin'), /used twice/);
  assert.equal(ps.settings(T).rules.length, 0, 'nothing was saved by a failed attempt');
  const s = ps.set(T, { enabled: true, rules: [ok, { name: 'Allowance', categoryId: cat('ALLOW'), quantity: '30m', when: '', mode: 'add' }] }, 'admin', NOW);
  assert.deepEqual(s.rules.map(r => [r.name, r.mode, r.from, r.validFrom, r.enabled]), [['Rate 5', 'move', 'any', '2026-11-01', true], ['Allowance', 'add', 'any', '2026-11-20', true]]);
  const again = ps.set(T, { rules: [{ ...s.rules[1], quantity: '45m' }, s.rules[0]] }, 'admin'); assert.deepEqual(again.rules.map(r => r.id), [s.rules[1].id, s.rules[0].id]); assert.equal(again.enabled, true); assert.equal(again.rules[0].validFrom, '2026-11-20');
  const a = svc.store.findAudit(T, { action: 'tna.payscripts' }).rows; assert.equal(a.length, 2); assert.ok(JSON.stringify(a).includes('45m'), 'the audit trail holds the formula that was saved');
  hours.setCategories(T, { categories: hours.settings(T).categories.map(x => x.code === 'ALLOW' ? { ...x, retired: true } : x) }, 'admin');
  assert.doesNotThrow(() => ps.set(T, { rules: again.rules }, 'admin'), 'a rule keeps a category retired after it was chosen'); assert.throws(() => ps.set(T, { rules: [{ ...ok, name: 'New', categoryId: cat('ALLOW') }] }, 'admin'), /retired/);
  assert.ok(ps.reference(T).variables.some(v => v.name === 'absentNoPermission')); assert.ok(ps.reference(T).categories.every(x => x.code !== 'ALLOW'));
});

test('the example: Rate 5 is everything over the standard hours, unless the person was away without permission the working day before', () => {
  const { ps, hours, notes, person, work, cat, type } = setup(), ann = person('Ann'), ben = person('Ben'), cy = person('Cy');
  hours.setAllocation(T, { allocation: { overtime: cat('OT15') } }, 'admin');
  // Mon 2 Nov: Ann and Cy work, Ben stays away. Tue 3 Nov: all three work 08:00 to 19:00 (2 hours over).
  work(ann, '2026-11-02', '08:00', '17:00'); work(cy, '2026-11-02', '08:00', '17:00'); for (const p of [ann, ben, cy]) work(p, '2026-11-03', '08:00', '19:00');
  const before = tot(hours, '2026-11-03', '2026-11-03', ann); assert.deepEqual(before, { NORMAL: 480, OT15: 120 });
  ps.set(T, { enabled: true, rules: [{ name: 'Rate 5', categoryId: cat('R5'), quantity: 'max(0, worked - standard)', when: 'not prev.absentNoPermission', validFrom: '2026-11-01' }] }, 'admin');
  assert.deepEqual(tot(hours, '2026-11-03', '2026-11-03', ann), { NORMAL: 480, R5: 120 }, 'worked the day before: the two hours are Rate 5');
  assert.deepEqual(tot(hours, '2026-11-03', '2026-11-03', ben), { NORMAL: 480, OT15: 120 }, 'away without permission the day before: ordinary overtime');
  const t = ps.tryOut(T, { personId: ben.id, date: '2026-11-03' }, NOW); assert.equal(t.prevDate, '2026-11-02'); assert.equal(t.prev!.absentNoPermission, true); assert.equal(t.results[0].applies, false); assert.deepEqual(t.after, t.before);
  // Ben gets a note of a type that counts as permission: now his overtime is Rate 5 too.
  notes.add(T, { personIds: [ben.id], typeId: type('AWOL'), date: '2026-11-02', text: 'no call' }, 'admin'); assert.deepEqual(tot(hours, '2026-11-03', '2026-11-03', ben), { NORMAL: 480, OT15: 120 }, 'a note that is not permission changes nothing');
  notes.add(T, { personIds: [ben.id], typeId: type('PERM'), date: '2026-11-02', text: 'family matter, agreed' }, 'admin'); assert.deepEqual(tot(hours, '2026-11-03', '2026-11-03', ben), { NORMAL: 480, R5: 120 });
  const t2 = ps.tryOut(T, { personId: ben.id, date: '2026-11-03' }, NOW); assert.equal(t2.prev!.permission, true); assert.deepEqual(t2.prev!.notes.sort(), ['awol', 'perm']); assert.deepEqual(t2.results[0].takenFrom, { overtime: 120 }); assert.deepEqual(t2.after, { ...t2.before, overtime: 0 });
  // A Monday looks back to the Friday, not to the weekend.
  work(cy, '2026-11-06', '08:00', '17:00'); work(cy, '2026-11-09', '08:00', '18:00'); assert.equal(ps.tryOut(T, { personId: cy.id, date: '2026-11-09' }, NOW).prevDate, '2026-11-06'); assert.deepEqual(tot(hours, '2026-11-09', '2026-11-09', cy), { NORMAL: 480, R5: 60 });
  work(ann, '2026-11-09', '08:00', '18:00'); assert.equal(ps.tryOut(T, { personId: ann.id, date: '2026-11-09' }, NOW).prev!.absentNoPermission, true, 'Ann was away on the Friday'); assert.deepEqual(tot(hours, '2026-11-09', '2026-11-09', ann), { NORMAL: 480, OT15: 60 });
  // The day's total never changes, by day and over a period, and the rules can be switched off.
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0); assert.equal(sum(tot(hours, '2026-11-02', '2026-11-09', cy)), sum({ a: 480, b: 600, c: 480, d: 540 }));
  assert.deepEqual(hours.daily(T, '2026-11-03', '2026-11-03', { now: NOW }).find(d => d.personId === ann.id)!.mins, { '=normal': 480, [cat('R5')]: 120 });
  ps.set(T, { enabled: false, rules: ps.settings(T).rules }, 'admin'); assert.deepEqual(tot(hours, '2026-11-03', '2026-11-03', ann), before);
});

test('a rule moves only what is there, can add an allowance on top, applies from its own date and in the order of the list', () => {
  const { ps, hours, person, work, cat } = setup(), ann = person('Ann');
  work(ann, '2026-11-03', '08:00', '19:00'); work(ann, '2026-11-04', '08:00', '19:00'); work(ann, '2026-11-05', '08:10', '17:00');
  ps.set(T, { enabled: true, rules: [
    { name: 'First hour', categoryId: cat('OT15'), quantity: 'min(overtime, 1h)', when: '', from: 'overtime', validFrom: '2026-11-04' },
    { name: 'Rate 5', categoryId: cat('R5'), quantity: '5h', when: 'overtime > 0', from: 'overtime', validFrom: '2026-11-04' },
    { name: 'On time', categoryId: cat('ALLOW'), quantity: '30m', when: 'present and late == 0 and worked >= standard', mode: 'add', validFrom: '2026-11-01' },
  ] }, 'admin');
  assert.deepEqual(tot(hours, '2026-11-03', '2026-11-03', ann), { OVERTIME: 120, NORMAL: 480, ALLOW: 30 }, 'before their start date the two moving rules leave the day alone');
  assert.deepEqual(tot(hours, '2026-11-04', '2026-11-04', ann), { OT15: 60, R5: 60, NORMAL: 480, ALLOW: 30 }, 'the second rule asked for 5 hours and got the hour that was left');
  assert.deepEqual(tot(hours, '2026-11-05', '2026-11-05', ann), { NORMAL: 470 }, 'ten minutes late: no allowance');
  const t = ps.tryOut(T, { personId: ann.id, date: '2026-11-04' }, NOW); assert.deepEqual(t.results.map(r => [r.name, r.askedMin, r.minutes]), [['First hour', 60, 60], ['Rate 5', 300, 60], ['On time', 30, 30]]); assert.equal(t.results[0].category, 'OT15');
  assert.equal(ps.tryOut(T, { personId: ann.id, date: '2026-11-03' }, NOW).results[0].skipped, 'applies from 2026-11-04');
  // A draft is tried without being saved, in place of the saved rule with its id, even with the rules switched off.
  const s = ps.settings(T); ps.set(T, { enabled: false, rules: s.rules }, 'admin');
  const d = ps.tryOut(T, { personId: ann.id, date: '2026-11-04', draft: { id: s.rules[1].id, name: 'Rate 5', categoryId: cat('R5'), quantity: '30m', when: '', from: 'any' } }, NOW);
  assert.equal(d.rulesOn, false); assert.deepEqual(d.results.map(r => [r.name, r.minutes]), [['First hour', 60], ['On time', 30], ['Rate 5', 30]]); assert.equal(ps.settings(T).rules[1].quantity, '5h');
  assert.throws(() => ps.tryOut(T, { personId: ann.id, date: '2026-11-04', draft: { categoryId: cat('R5'), quantity: 'worked +' } }, NOW), /quantity is not right/); assert.throws(() => ps.tryOut(T, { personId: 'x', date: '2026-11-04' }, NOW), /no such person/);
});
