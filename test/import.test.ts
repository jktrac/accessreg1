import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { importPeople, parseCsv, IMPORT_TEMPLATE } from '../src/import.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't';
function setup() {
  const store = new Store(), svc = new AccessService(store, { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } } as any, [1]);
  svc.addDevice(T, { id: 'd', name: 'D', vendor: 'simulator', host: 'h' });
  const office = svc.saveGroup(T, { name: 'Office staff', areaIds: [] }), wh = svc.saveGroup(T, { name: 'Warehouse', areaIds: [] });
  return { store, svc, office, wh };
}

test('CSV parsing copes with quotes, semicolons, a BOM, blank lines and Windows line endings', () => {
  assert.deepEqual(parseCsv('﻿a;b;c\r\n"x; y";"he said ""hi""";3\r\n\r\n 4 ;5;\r\n'), [['a', 'b', 'c'], ['x; y', 'he said "hi"', '3'], ['4', '5', '']]);
  assert.deepEqual(parseCsv('a,b\n1,"two\nlines"'), [['a', 'b'], ['1', 'two\nlines']]);
  assert.deepEqual(parseCsv('a\tb\n1\t2'), [['a', 'b'], ['1', '2']]);
});

test('a dry run reports what would happen and writes nothing; the real run does it', () => {
  const { store, svc, office, wh } = setup();
  const csv = 'Employee No,First Name,Surname,Email,Card Number,Access Groups,Status,Expiry Date,Shoe size\n' +
    'E1,Thandi,Nkosi,thandi@example.co.za,0004521,Office staff,active,,7\n' +
    'E2,Pieter,Botha,,,Office staff;warehouse,,30/06/2027,9\n' +
    'E3,,NoFirst,,,,,,\n' +                       // no name
    'E4,Bad,Group,,,Night shift,,,\n' +            // unknown group
    'E5,Bad,Date,,,,,31/02/2027,\n' +              // not a real date
    'E1,Dup,Emp,,,,,,\n' +                         // employee number repeated
    'E7,Dup,Card,,0004521,,,,\n' +                 // card repeated
    'E8,Bad,Mail,not-an-email,,,,,\n' +
    'E9,Bad,Status,,,,retired,,\n';
  const dry = importPeople(svc, T, csv, { dryRun: true, updateExisting: false });
  assert.deepEqual([dry.total, dry.created, dry.updated, dry.unchanged, dry.errors.length], [9, 2, 0, 0, 7]);
  assert.deepEqual(dry.ignoredColumns, ['Shoe size']);
  assert.deepEqual(dry.errors.map(e => e.line), [4, 5, 6, 7, 8, 9, 10]);
  assert.match(dry.errors[1].message, /no access group called "Night shift"/); assert.match(dry.errors[2].message, /not a real date/);
  assert.match(dry.errors[3].message, /also on line 2/); assert.match(dry.errors[4].message, /same card is also on line 2/);
  assert.equal(store.listPeople(T).length, 0, 'nothing written by a dry run');
  const real = importPeople(svc, T, csv, { dryRun: false, updateExisting: false }, 'adm');
  assert.deepEqual([real.created, real.errors.length], [2, 7]);
  const [pieter, thandi] = store.listPeople(T).sort((a, b) => a.firstName.localeCompare(b.firstName));
  assert.deepEqual([thandi.employeeNo, thandi.lastName, thandi.email, thandi.accessGroupIds], ['E1', 'Nkosi', 'thandi@example.co.za', [office.id]]);
  assert.deepEqual([pieter.accessGroupIds, pieter.expiresAt], [[office.id, wh.id], '2027-06-30T23:59:59.000Z']);
  assert.equal(svc.cardHolder(T, '0004521')!.id, thandi.id);
  assert.equal(store.pending(T) > 0, true, 'the new people are queued for the terminals');
  assert.ok(JSON.stringify(store.auditLog(T)).includes('people.import'));
});

test('running the same file again changes nothing; updates need to be asked for; cards are never taken from someone else', () => {
  const { store, svc } = setup();
  const csv = 'Employee no,First name,Last name,Card\nE1,Thandi,Nkosi,111\nE2,Pieter,Botha,222\n';
  importPeople(svc, T, csv, { dryRun: false, updateExisting: false });
  const again = importPeople(svc, T, csv, { dryRun: false, updateExisting: true });
  assert.deepEqual([again.created, again.updated, again.unchanged], [0, 0, 2]);
  const changed = 'Employee no,First name,Last name,Card\nE1,Thandiwe,Nkosi,333\nE2,Pieter,Botha,333\ne3,New,Person,111\n';
  const off = importPeople(svc, T, changed, { dryRun: false, updateExisting: false });
  assert.deepEqual([off.created, off.updated, off.unchanged, off.errors.length], [0, 0, 1, 2], 'existing people are left alone unless updates are asked for');
  assert.match(off.errors[0].message, /same card is also on line 2/); assert.match(off.errors[1].message, /already belongs to Thandi Nkosi/);
  const on = importPeople(svc, T, changed, { dryRun: false, updateExisting: true });
  assert.deepEqual([on.created, on.updated, on.errors.map(e => e.line)], [0, 1, [3, 4]]);
  const thandi = store.listPeople(T).find(p => p.employeeNo === 'E1')!;
  assert.equal(thandi.firstName, 'Thandiwe'); assert.equal(svc.cardHolder(T, '333')!.id, thandi.id); assert.equal(svc.cardHolder(T, '111'), undefined, 'her old card was replaced');
  assert.equal(store.listPeople(T).length, 2);
});

test('people without employee numbers, single name columns, limits and the template', () => {
  const { store, svc } = setup();
  const r = importPeople(svc, T, 'Full name;Cell\nSipho Dlamini;082 111 2222\nMadonna;\n', { dryRun: false, updateExisting: false });
  assert.deepEqual([r.created, r.errors.length], [2, 0]);
  assert.deepEqual(store.listPeople(T).map(p => [p.firstName, p.lastName, p.phone ?? '']).sort(), [['Madonna', '', ''], ['Sipho', 'Dlamini', '082 111 2222']]);
  const dup = importPeople(svc, T, 'Name\nSipho Dlamini\n', { dryRun: true, updateExisting: true });
  assert.match(dup.errors[0].message, /already exists and the row has no employee number/);
  assert.throws(() => importPeople(svc, T, 'Card,Email\n1,a@b.co\n', { dryRun: true, updateExisting: false }), /no name column found/);
  assert.throws(() => importPeople(svc, T, 'First name\n', { dryRun: true, updateExisting: false }), /header row and at least one person/);
  assert.throws(() => importPeople(svc, T, 'First name\n' + 'x\n'.repeat(5001), { dryRun: true, updateExisting: false }), /at most 5000/);
  const { svc: fresh } = setup();
  const t = importPeople(fresh, T, IMPORT_TEMPLATE, { dryRun: true, updateExisting: false });
  assert.deepEqual([t.created, t.errors.length], [2, 0], 'the template we hand out imports cleanly');
});

test('when updating, an empty cell leaves that value as it was', () => {
  const { store, svc, office } = setup();
  importPeople(svc, T, 'Employee no,First name,Last name,Email,Groups\nE1,Thandi,Nkosi,t@example.co.za,Office staff\n', { dryRun: false, updateExisting: false });
  const r = importPeople(svc, T, 'Employee no,First name,Last name,Email,Groups,Phone\nE1,Thandi,Nkosi,,,082 555 0000\n', { dryRun: false, updateExisting: true });
  assert.equal(r.updated, 1);
  const p = store.listPeople(T)[0];
  assert.deepEqual([p.email, p.accessGroupIds, p.phone], ['t@example.co.za', [office.id], '082 555 0000']);
});
