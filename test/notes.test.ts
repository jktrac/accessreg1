import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { PayPeriodService } from '../src/payperiods.ts';
import { HourCategoryService } from '../src/hourcats.ts';
import { NoteService } from '../src/notes.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', NOW = Date.parse('2026-11-20T12:00:00Z');
function setup() {
  const store = new Store();
  const host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const tna = new TnaService(svc), pay = new PayPeriodService(svc, tna), hours = new HourCategoryService(svc, tna, pay), notes = new NoteService(svc, hours);
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, ...extra });
  return { svc, tna, pay, hours, notes, person };
}

test('note types: no limit on their number, unique codes, and one in use cannot be dropped', () => {
  const { notes, person } = setup(), a = person('Ann');
  const many = notes.setTypes(T, { types: Array.from({ length: 180 }, (_, i) => ({ code: `N${i + 1}`, name: `Type ${i + 1}`, points: -(i % 5) })) }, 'admin');
  assert.equal(many.length, 180); assert.equal(many[4].points, -4);
  notes.add(T, { personIds: [a.id], typeId: many[3].id, date: '2026-11-02' }, 'sup', NOW);
  assert.throws(() => notes.setTypes(T, { types: many.filter(t => t.code !== 'N4') }, 'admin'), /has notes written with it/);
  assert.equal(notes.setTypes(T, { types: many.filter(t => t.code !== 'N5') }, 'admin').length, 179);
  assert.throws(() => notes.setTypes(T, { types: [{ code: 'A', name: 'x' }, { code: 'a', name: 'y' }] }, 'admin'), /used twice/);
  assert.throws(() => notes.setTypes(T, { types: [{ code: 'A', name: 'x', points: 5000 }] }, 'admin'), /points are from/);
  assert.throws(() => notes.setTypes(T, { types: [{ code: 'A', name: 'x', categoryId: 'nope' }] }, 'admin'), /hour category is not in the list/);
});

test('the rating is the sum of the points since the last reset, and the rating report lists the lowest first', () => {
  const { notes, person } = setup(), a = person('Ann', { department: 'Stores' }), b = person('Ben'), c = person('Cy');
  const [awol, sick, good, reset] = notes.setTypes(T, { types: [{ code: 'AWOL', name: 'Absent without leave', points: -3 }, { code: 'SICK', name: 'Sick leave', points: -1, wantsDocument: true }, { code: 'GOOD', name: 'Commendation', points: 2 }, { code: 'RESET', name: 'Rating reset', points: 0, resetsRating: true }] }, 'admin');
  notes.add(T, { personIds: [a.id, b.id], typeId: awol.id, date: '2026-11-02', text: 'no call' }, 'sup', NOW);
  notes.add(T, { personIds: [a.id], typeId: sick.id, date: '2026-11-03', document: { received: false } }, 'sup', NOW);
  notes.add(T, { personIds: [b.id], typeId: good.id, date: '2026-11-04' }, 'sup', NOW);
  assert.deepEqual(notes.ratings(T).map(r => [r.name, r.rating, r.notes]), [['Ann T', -4, 2], ['Ben T', -1, 2], ['Cy T', 0, 0]]);
  // The sick note comes in later.
  const open = notes.list(T, '2026-11-01', '2026-11-30', { typeId: sick.id }); assert.equal(open.length, 1); assert.equal(open[0].documentWanted, true); assert.equal(open[0].documentReceived, false); assert.equal(open[0].department, 'Stores');
  notes.setDocument(T, { personId: a.id, id: open[0].id, document: { received: true, reference: 'MC-1', issuedBy: 'Dr X', practiceNo: '12345' } }, 'sup');
  const got = notes.list(T, '2026-11-01', '2026-11-30', { personId: a.id }).find(n => n.code === 'SICK')!; assert.equal(got.documentReceived, true); assert.equal(got.practiceNo, '12345');
  // A reset for everyone whose rating is not nought; notes after it count again.
  assert.deepEqual(notes.reset(T, { date: '2026-11-10' }, 'admin', NOW), { added: 2 });
  notes.add(T, { personIds: [a.id], typeId: good.id, date: '2026-11-11' }, 'sup', NOW);
  const r = notes.ratings(T); assert.deepEqual(r.map(x => [x.name, x.rating]), [['Ben T', 0], ['Cy T', 0], ['Ann T', 2]]); assert.equal(r.find(x => x.name === 'Ann T')!.ratingSince, '2026-11-10');
  // A note written late for a day before the reset does not count after it.
  notes.add(T, { personIds: [a.id], typeId: awol.id, date: '2026-11-05' }, 'sup', NOW);
  assert.equal(notes.ratings(T).find(x => x.name === 'Ann T')!.rating, 2);
  assert.deepEqual(notes.remove(T, { ids: [notes.list(T, '2026-11-11', '2026-11-11')[0].id] }, 'admin'), { removed: 1 });
  assert.equal(notes.ratings(T).find(x => x.name === 'Ann T')!.rating, 0);
  assert.throws(() => notes.add(T, { personIds: [c.id], typeId: 'nope', date: '2026-11-02' }, 'sup', NOW), /choose a note type/);
  assert.throws(() => notes.add(T, { personIds: [c.id], typeId: awol.id, date: '2026-11-02', minutes: 480 }, 'sup', NOW), /not linked to an hour category/);
  // Someone limited to some people neither sees nor writes notes for the others.
  const mine = new Set([b.id]); assert.equal(notes.list(T, '2026-11-01', '2026-11-30', {}, mine).every(n => n.name === 'Ben T'), true);
  assert.throws(() => notes.add(T, { personIds: [a.id], typeId: awol.id, date: '2026-11-12' }, 'sup', NOW, mine), /no such person/);
});

test('a note of a type linked to an hour category adds the hours too; a person\'s notes and added hours are copied and erased with them', () => {
  const { hours, notes, pay, person } = setup(), a = person('Ann'), b = person('Ben');
  const cat = hours.setCategories(T, { categories: [{ code: 'SICK', name: 'Sick leave' }] }, 'admin').categories[0];
  const [sick] = notes.setTypes(T, { types: [{ code: 'SICK', name: 'Sick leave', points: -1, categoryId: cat.id }] }, 'admin');
  assert.deepEqual(notes.add(T, { personIds: [a.id, b.id], typeId: sick.id, date: '2026-11-07', text: 'flu', minutes: 480 }, 'sup', NOW), { added: 2, hoursAdded: 2, hoursLeftOut: 0 });   // a Saturday: the hours go on the day named
  assert.equal(hours.entries(T, '2026-11-07', '2026-11-07', a.id)[0].note, 'SICK: flu');
  pay.setGroups(T, { groups: [{ name: 'W', cycle: 'week', people: [a.id, b.id] }] }, 'admin');
  assert.equal(notes.copyOf(T, a.id).length, 1); assert.equal(hours.copyOf(T, a.id)[0].category, 'Sick leave');
  assert.equal(notes.eraseOf(T, a.id), 1); assert.equal(hours.eraseOf(T, a.id), 1); assert.equal(pay.forget(T, a.id), 1);
  assert.equal(notes.notesOf(T, a.id).length, 0); assert.equal(hours.entries(T, '2026-11-01', '2026-11-30', a.id).length, 0); assert.deepEqual(pay.settings(T).groups[0].people, [b.id]);
  assert.equal(notes.notesOf(T, b.id).length, 1); assert.equal(hours.entries(T, '2026-11-01', '2026-11-30', b.id).length, 1);
});

test('erasing a person through the privacy screen takes their notes and added hours with them, and their copy lists both', async () => {
  const { PrivacyService } = await import('../src/privacy.ts');
  const { svc, hours, notes, person } = setup(), a = person('Ann'), privacy = new PrivacyService(svc);
  privacy.more = [{ key: 'hoursAddedByHand', copy: (t, id) => hours.copyOf(t, id), erase: (t, id) => hours.eraseOf(t, id) }, { key: 'employeeNotes', copy: (t, id) => notes.copyOf(t, id), erase: (t, id) => notes.eraseOf(t, id) }];
  const cat = hours.setCategories(T, { categories: [{ code: 'SICK', name: 'Sick leave' }] }, 'admin').categories[0], [sick] = notes.setTypes(T, { types: [{ code: 'SICK', name: 'Sick leave', categoryId: cat.id }] }, 'admin');
  notes.add(T, { personIds: [a.id], typeId: sick.id, date: '2026-11-03', minutes: 480 }, 'sup', NOW);
  const copy: any = privacy.bundle(T, a.id, 'admin'); assert.equal(copy.employeeNotes.length, 1); assert.equal(copy.hoursAddedByHand.length, 1);
  const done: any = privacy.erase(T, a.id, { confirmName: 'Ann T', reason: 'request by the person' }, 'admin');
  assert.equal(notes.notesOf(T, a.id).length, 0); assert.equal(hours.entries(T, '2026-11-01', '2026-11-30').length, 0);
  assert.equal(done.removed.employeeNotes, 1); assert.equal(done.removed.hoursAddedByHand, 1);
});
