import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { StructureService, sections, withLevelColumns, structurable } from '../src/structure.ts';

const T = 't1';
function setup() {
  const store: any = new Store(), st = new StructureService(store);
  const person = (id: string, firstName: string, lastName: string, more: any) => store.savePerson({ id, tenantId: T, kind: 'employee', firstName, lastName, status: 'active', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...more });
  return { store, st, person };
}

test('before anything is set up: company, branch and department, one view', () => {
  const { st } = setup(), s = st.get(T);
  assert.deepEqual(Object.entries(s.levels).filter(([, v]) => v.on).map(([k]) => k), ['company', 'branch', 'department']);
  assert.equal(s.views.length, 1); assert.equal(s.defaultView, s.views[0].id);
});

test('a client chooses its levels, names them, and keeps several views', () => {
  const { st } = setup(), levels: any = { region: { on: true }, branch: { on: true, label: 'Store' }, supervisor: { on: true, label: 'Team leader' } };
  const s = st.set(T, { levels, views: [{ name: 'Operations', levels: ['region', 'branch'] }, { name: 'Line', levels: ['supervisor'] }], defaultView: 'x' }, 'admin');
  assert.equal(s.levels.branch.label, 'Store'); assert.equal(s.levels.company.on, false); assert.equal(s.views.length, 2); assert.equal(s.defaultView, s.views[0].id);
  assert.throws(() => st.set(T, { levels, views: [{ name: 'Bad', levels: ['division'] }] }, 'admin'), /not in use/);
  assert.throws(() => st.set(T, { levels, views: [{ name: 'Bad', levels: [] }] }, 'admin'), /no levels/);
  assert.throws(() => st.set(T, { levels, views: [{ name: 'A', levels: ['region'] }, { name: 'a', levels: ['branch'] }] }, 'admin'), /same name/);
  assert.throws(() => st.set(T, { levels: { ...levels, region: { on: true, label: 'Store' } }, views: [] }, 'admin'), /same name/);
});

test('a report is put in the order of a view; region and supervisor fall back to the organisation', () => {
  const { store, st, person } = setup();
  person('p1', 'Anna', 'Abel', { employeeNo: 'E1', branch: 'Durban', department: 'Stores' });
  person('p2', 'Ben', 'Brand', { employeeNo: 'E2', branch: 'Cape Town', department: 'Stores', supervisor: 'Own Boss' });
  person('p3', 'Cara', 'Cole', { employeeNo: 'E3', branch: 'Cape Town', department: 'Stores' });
  person('p4', 'Dan', 'Dube', { employeeNo: 'E4' });
  store.setSetting(T, 'org', JSON.stringify({ regions: [{ id: 'r1', name: 'Coastal', branches: ['Cape Town', 'Durban'], departments: [] }], units: { 'department:Stores': { supervisorIds: ['p1'] } } }));
  const place = st.placer(T), people = store.listPeople(T), at = (id: string) => place(people.find((p: any) => p.id === id));
  assert.equal(at('p3').region, 'Coastal'); assert.equal(at('p3').supervisor, 'Anna Abel'); assert.equal(at('p2').supervisor, 'Own Boss'); assert.equal(at('p4').region, '');
  const s = st.set(T, { levels: { region: { on: true }, branch: { on: true }, supervisor: { on: true } }, views: [{ id: 'v', name: 'Ops', levels: ['region', 'branch'] }] }, 'admin');
  const r: any = { key: 'x', label: 'X', columns: [['name', 'Name'], ['n', 'N']], truncated: false, filters: [],
    rows: [{ personId: 'p1', name: 'Anna Abel', n: 1 }, { employeeNo: 'E4', name: 'Dan Dube', n: 2 }, { name: 'Cara Cole', n: 3 }, { name: 'Nobody Known', n: 4 }, { personId: 'p2', name: 'Ben Brand', n: 5 }] };
  const out = st.arrange(T, r, s.views[0].id);
  assert.deepEqual(out.rows.map((x: any) => x.n), [3, 5, 1, 2, 4]);         // Cape Town (in the report's own order), Durban, then no region
  assert.deepEqual(out.rows[0].__s, ['Coastal', 'Cape Town']); assert.deepEqual(out.rows[3].__s, ['No region', 'No branch']); assert.deepEqual(out.rows[4].__s, ['Not a person on file', 'Not a person on file']);
  assert.match(out.filters.at(-1)!, /Printed by Ops/);
  const sec = sections(out); assert.deepEqual(Object.keys(sec), ['0', '2', '3', '4']); assert.match(sec[0], /Region: Coastal.*Branch: Cape Town.*\(2\)/);
  const flat = withLevelColumns(out); assert.deepEqual(flat.columns.slice(0, 2).map(c => c[1]), ['Region', 'Branch']); assert.equal(flat.rows[0].__s0, 'Coastal');
  assert.throws(() => st.arrange(T, r, 'gone'), /does not exist/);
});

test('two people with the same name are not guessed at', () => {
  const { st, person } = setup(); person('a', 'Sam', 'Same', { branch: 'One' }); person('b', 'Sam', 'Same', { branch: 'Two' });
  const s = st.set(T, { levels: { branch: { on: true } }, views: [{ name: 'B', levels: ['branch'] }] }, 'admin');
  const out = st.arrange(T, { key: 'x', label: 'X', columns: [['name', 'Name']], truncated: false, filters: [], rows: [{ name: 'Sam Same' }] } as any, s.views[0].id);
  assert.deepEqual(out.rows[0].__s, ['Not a person on file']);
});

test('only reports about people, in the three groups, can be printed by the structure', () => {
  assert.equal(structurable('Access Reports', [['name', 'Name']]), true); assert.equal(structurable('Access Reports', [['door', 'Door']]), false); assert.equal(structurable('Admin Reports', [['name', 'Name']]), false);
});
