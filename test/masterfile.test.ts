import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { VisitService } from '../src/visits.ts';
import { createApi } from '../src/api/server.ts';
import { importPeople } from '../src/import.ts';
import { getPeopleSettings, setPeopleSettings } from '../src/people-settings.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } } as any;

async function api(t: any, store = new Store()) {
  const svc = new AccessService(store, host, [1]), auth = new AuthService(store);
  for (const [u, r] of [['adm', 'admin'], ['ops', 'operator'], ['view', 'viewer']] as const) await auth.createAdmin(T, u, 'Correct-Horse-9x', r);
  const server = createApi(svc, { auth, reports: new ReportService(store), visits: new VisitService(svc, 'a-secret-for-visits-123') });
  await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tok: Record<string, string> = {};
  for (const u of ['adm', 'ops', 'view']) tok[u] = (await auth.login(T, u, 'Correct-Horse-9x')).token;
  const call = async (as: string, m: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method: m, headers: { authorization: 'Bearer ' + tok[as], 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = text; } return { status: r.status, body: j }; };
  return { store, svc, call };
}

test('all masterfile details can be saved and edited; each is checked; viewers see sensitive ones masked', async t => {
  const { call } = await api(t);
  const full = { firstName: 'Thandi', lastName: 'Nkosi', title: 'Ms', knownAs: 'T', idNumber: '8001015009087', passportNumber: 'A01234567', nationality: 'South African', gender: 'F', dateOfBirth: '1980-01-01',
    phone: '082 000 0000', email: 't@example.co.za', address: '1 Long Street, Cape Town', company: 'Trac-Tech', branch: 'Cape Town', department: 'Projects', costCentre: 'CC100', position: 'Project manager', occupation: 'Engineer',
    skills: ['First aid', 'Forklift', 'First aid'], notes: 'Night shift only', payRate: 185.5, mealCode: 'A' };
  const made = await call('ops', 'POST', '/api/people', full);
  assert.equal(made.status, 201);
  for (const [k, v] of Object.entries(full)) assert.deepEqual(made.body[k], k === 'skills' ? ['First aid', 'Forklift'] : v, k);
  assert.equal(made.body.userNo, '0001'); assert.equal(made.body.idHash, undefined);
  const id = made.body.id;
  assert.equal((await call('ops', 'PATCH', `/api/people/${id}`, { department: 'Service', gender: '', skills: [] })).body.department, 'Service');
  const seenByOps = (await call('ops', 'GET', '/api/people')).body[0], seenByViewer = (await call('view', 'GET', '/api/people')).body[0];
  assert.deepEqual([seenByOps.idNumber, seenByOps.dateOfBirth, seenByOps.gender, seenByOps.skills], ['8001015009087', '1980-01-01', undefined, []]);
  assert.deepEqual([seenByViewer.idNumber, seenByViewer.passportNumber, seenByViewer.dateOfBirth, seenByViewer.address, seenByViewer.payRate, seenByViewer.department], ['•••• 9087', '•••• 4567', '••••', '••••', undefined, 'Service']);
  for (const bad of [{ gender: 'X' }, { dateOfBirth: '2999-01-01' }, { dateOfBirth: '1980-02-30' }, { skills: 'welding' }, { payRate: -1 }, { userNo: '12a' }, { title: 'x'.repeat(30) }])
    assert.equal((await call('ops', 'PATCH', `/api/people/${id}`, bad)).status, 400, JSON.stringify(bad));
  // the masterfile report: admins only, CSV with every column
  assert.equal((await call('ops', 'GET', '/api/reports/masterfile')).status, 403);
  const rep = await call('adm', 'GET', '/api/reports/masterfile');
  assert.deepEqual([rep.body.rows[0].idNumber, rep.body.rows[0].position, rep.body.rows[0].department], ['8001015009087', 'Project manager', 'Service']);
  const csv = (await call('adm', 'GET', '/api/reports/masterfile?format=csv')).body as string;
  assert.ok(csv.startsWith('User no.,Employee no.,Title,First name,Last name')); assert.ok(csv.includes('"1 Long Street, Cape Town"'));
});

test('ID number, passport, date of birth and address are encrypted on disk', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'accessctl-')), 'a.db'), store = new Store(file, 'a-long-secret-key-for-tests'), svc = new AccessService(store, host, [1]);
  const p = svc.savePerson(T, { firstName: 'Ann', lastName: 'Adams', idNumber: '8001015009087', passportNumber: 'A01234567', dateOfBirth: '1980-01-01', address: '1 Long Street' });
  assert.equal(store.getPerson(T, p.id)!.idNumber, '8001015009087'); assert.equal(store.listPeople(T)[0].address, '1 Long Street');
  store.db.close();
  const disk = [file, file + '-wal'].map(f => { try { return readFileSync(f).toString('latin1'); } catch { return ''; } }).join('');
  for (const v of ['8001015009087', 'A01234567', '1980-01-01', '1 Long Street']) assert.equal(disk.includes(v), false, v);
  assert.ok(disk.includes('Adams'));
  rmSync(file);
});

test('numbering: each type has its own range, numbers are unique and never reused; employee numbers can be automatic', () => {
  const store = new Store(), svc = new AccessService(store, host, [1]);
  const a = svc.savePerson(T, { firstName: 'A', lastName: 'A' }), c = svc.savePerson(T, { firstName: 'C', lastName: 'C', kind: 'contractor' }), v = svc.savePerson(T, { firstName: 'V', lastName: 'V', kind: 'visitor' });
  assert.deepEqual([a.userNo, c.userNo, v.userNo, a.employeeNo], ['0001', '7001', '9001', undefined]);
  svc.deletePerson(T, a.id);
  assert.equal(svc.savePerson(T, { firstName: 'B', lastName: 'B' }).userNo, '0002', 'a deleted person\'s number is not handed out again');
  const typed = svc.savePerson(T, { firstName: 'D', lastName: 'D', userNo: '0003' });
  assert.equal(svc.savePerson(T, { firstName: 'E', lastName: 'E' }).userNo, '0004', 'skips a number that was typed in');
  assert.throws(() => svc.savePerson(T, { firstName: 'F', lastName: 'F', userNo: '0003' }), /user number 0003 already belongs to D D/);
  svc.savePerson(T, { ...typed, firstName: 'Dee' });                               // saving the same person again is fine
  setPeopleSettings(store, T, { employeeNo: { auto: true, prefix: 'TT-', width: 5, start: 100 }, userNo: { contractor: { start: 50000, width: 6 } } });
  const g = svc.savePerson(T, { firstName: 'G', lastName: 'G' }), h = svc.savePerson(T, { firstName: 'H', lastName: 'H', employeeNo: 'tt-00101' });
  assert.equal(g.employeeNo, 'TT-00100'); assert.equal(h.employeeNo, 'tt-00101');
  assert.equal(svc.savePerson(T, { firstName: 'I', lastName: 'I' }).employeeNo, 'TT-00102', 'skips one already in use, whatever its capitals');
  assert.throws(() => svc.savePerson(T, { firstName: 'J', lastName: 'J', employeeNo: 'TT-00100' }), /employee number TT-00100 already belongs to G G/);
  assert.equal(svc.savePerson(T, { firstName: 'K', lastName: 'K', kind: 'contractor' }).userNo, '050000');
  assert.equal(svc.savePerson(T, { firstName: 'L', lastName: 'L', kind: 'contractor' }).employeeNo, undefined, 'only employees get employee numbers');
});

test('settings: defaults, end dates and required fields apply on screen and in imports, and are validated', async t => {
  const { store, svc, call } = await api(t);
  assert.equal((await call('ops', 'POST', '/api/settings/people', { required: ['department'] })).status, 403);
  for (const bad of [{ required: ['shoeSize'] }, { userNo: { visitor: { start: 1, width: 4 } } }, { employeeNo: { prefix: 'no spaces' } }, { defaultExpiryDays: { visitor: -1 } }, { userNo: { employee: { start: 1, width: 99 } } }])
    assert.equal((await call('adm', 'POST', '/api/settings/people', bad)).status, 400, JSON.stringify(bad));
  const saved = await call('adm', 'POST', '/api/settings/people', { required: ['department', 'idNumber', 'company'], defaults: { company: 'Trac-Tech', nationality: 'South African' }, defaultExpiryDays: { contractor: 30 } });
  assert.equal(saved.status, 200); assert.deepEqual(getPeopleSettings(store, T).required, ['department', 'idNumber', 'company']);
  const no = await call('ops', 'POST', '/api/people', { firstName: 'Ann', lastName: 'A' });
  assert.equal(no.status, 400); assert.equal(no.body.error, 'These are required and still empty: Department, ID number', 'company is covered by its default');
  const yes = await call('ops', 'POST', '/api/people', { firstName: 'Ann', lastName: 'A', department: 'Stores', idNumber: '8001015009087' });
  assert.deepEqual([yes.status, yes.body.company, yes.body.nationality, yes.body.expiresAt], [201, 'Trac-Tech', 'South African', undefined]);
  assert.equal((await call('ops', 'PATCH', `/api/people/${yes.body.id}`, { department: '' })).status, 400, 'a required field cannot be emptied');
  assert.equal((await call('ops', 'PATCH', `/api/people/${yes.body.id}`, { phone: '021 555 0000' })).status, 200);
  // someone on file from before the rule: status can still be changed, details cannot be saved until complete
  const old = svc.savePerson(T, { firstName: 'Old', lastName: 'Timer' });
  assert.equal((await call('ops', 'PATCH', `/api/people/${old.id}`, { status: 'suspended' })).status, 200);
  assert.equal((await call('ops', 'PATCH', `/api/people/${old.id}`, { phone: '1' })).status, 400);
  // contractors: not subject to employee rules, and get the default end date
  const con = await call('ops', 'POST', '/api/people', { firstName: 'Con', lastName: 'Tractor', kind: 'contractor' });
  assert.equal(con.status, 201); const days = (Date.parse(con.body.expiresAt) - Date.now()) / 86_400_000; assert.ok(days > 29.9 && days < 30.1); assert.equal(con.body.company, undefined);
  // import
  const r = importPeople(svc, T, 'First name,Last name,Department,ID Number,Gender,DOB,Skills,Job Title\nBob,Brown,Stores,7505055009081,male,05/05/1975,Forklift;First aid,Driver\nCat,Cole,,,,,,\n', { dryRun: false, updateExisting: false });
  assert.deepEqual([r.created, r.errors.length], [1, 1]); assert.match(r.errors[0].message, /required and empty: Department, ID number/);
  const bob = store.listPeople(T).find(p => p.firstName === 'Bob')!;
  assert.deepEqual([bob.gender, bob.dateOfBirth, bob.skills, bob.position, bob.company], ['M', '1975-05-05', ['Forklift', 'First aid'], 'Driver', 'Trac-Tech']);
});

test('visitors are numbered from the visitor range and are not held to employee rules', async t => {
  const { store, svc, call } = await api(t);
  setPeopleSettings(store, T, { required: ['department', 'idNumber'] });
  const g = svc.saveGroup(T, { name: 'Visitors', areaIds: [] }); assert.equal((await call('adm', 'POST', '/api/settings/visitor-group', { groupId: g.id })).status, 200);
  const hostP = svc.savePerson(T, { firstName: 'Host', lastName: 'Person', email: 'host@example.co.za', canHost: true });
  const from = new Date(Date.now() - 60_000).toISOString(), to = new Date(Date.now() + 3600_000).toISOString();
  const inv = await call('ops', 'POST', '/api/visits', { firstName: 'Vee', lastName: 'Sitor', hostPersonId: hostP.id, purpose: 'Meeting', expectedFrom: from, expectedTo: to });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  assert.equal(store.listPeople(T).find(p => p.kind === 'visitor')!.userNo, '9001');
});
