import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { TnaService } from '../src/tna.ts';
import { ReportService } from '../src/reports.ts';
import { ReportWriter, passes } from '../src/reportwriter.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', NOW = Date.parse('2026-12-11T10:00:00Z');
const utc = (local: string) => new Date(Date.parse(local + ':00Z') - 120 * 60_000).toISOString();
const ALL = { 'tna.late': 1, 'tna.absent': 1, 'tna.timesheet': 1, 'tna.overtime': 1, 'tna.hours': 1, transactions: 1, onsite: 1, masterfile: 1, inactivity: 1, compliance: 1, alarms: 1 };
const NAMES = { departments: ['Warehouse', 'Office'], branches: ['Cape Town'], companies: ['Trac-Tech', 'ACME Cleaning'], types: [{ id: 'operator', label: 'System operator' }] };
let seq = 0;
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]);
  const reports = new ReportService(store), tna = new TnaService(svc), ctx = { store, reports, tna, compliance: svc.compliance }, rw = new ReportWriter(store);
  svc.addDevice(T, { id: 'in', name: 'Gate IN', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' }); svc.addDevice(T, { id: 'out', name: 'Gate OUT', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'out' });
  const shift = tna.saveShift(T, { name: 'Day', start: '08:00', end: '17:00', breakMinutes: 60, graceLateMinutes: 5, graceEarlyMinutes: 5 });
  const person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'Test', tna: true, shiftId: shift.id, ...extra });
  const punch = (p: { id: string } | undefined, dev: string, local: string, type: any = 'access_granted') => svc.ingestEvent(T, { deviceId: dev, deviceEventId: String(++seq), time: utc(local), type, userId: p?.id, credentialType: 'card' });
  const ann = person('Ann', { department: 'Warehouse', company: 'Trac-Tech' }), ben = person('Ben', { department: 'Office', company: 'Trac-Tech' }), con = person('Con', { kind: 'contractor', company: 'ACME Cleaning', department: 'Warehouse' });
  // Wednesday 9 and Thursday 10 December: Ben late twice (20 and 40 minutes), Con late once (60), Ann on time
  for (const d of ['2026-12-09', '2026-12-10']) { punch(ann, 'in', d + 'T07:55'); punch(ann, 'out', d + 'T17:02'); }
  punch(ben, 'in', '2026-12-09T08:20'); punch(ben, 'out', '2026-12-09T17:00'); punch(ben, 'in', '2026-12-10T08:40'); punch(ben, 'out', '2026-12-10T17:00');
  punch(con, 'in', '2026-12-10T09:00'); punch(con, 'out', '2026-12-10T17:00'); punch(undefined, 'in', '2026-12-10T13:00', 'access_denied');
  return { store, svc, ctx, rw, ann, ben, con };
}
const boss = { username: 'boss', types: ['admin'], isAdmin: true }, olga = { username: 'olga', types: ['operator'], isAdmin: false }, vic = { username: 'vic', types: ['viewer'], isAdmin: false };
const LATE = { name: 'Late this week', base: 'tna.late', period: 'last7' };

test('a condition compares numbers as numbers and text without regard to capitals', () => {
  const row = { n: 40, s: 'Warehouse', e: '', t: '2026-12-10T08:40:00.000Z' };
  assert.equal(passes(row, { col: 'n', op: 'gt', value: '9' }), true, '40 is more than 9, though "40" sorts before "9"'); assert.equal(passes(row, { col: 'n', op: 'atmost', value: '40' }), true); assert.equal(passes(row, { col: 'n', op: 'is', value: '40.0' }), true);
  assert.equal(passes(row, { col: 's', op: 'is', value: ' warehouse ' }), true); assert.equal(passes(row, { col: 's', op: 'contains', value: 'HOUSE' }), true); assert.equal(passes(row, { col: 's', op: 'notcontains', value: 'office' }), true); assert.equal(passes(row, { col: 's', op: 'isnot', value: 'Office' }), true);
  const hm = { lateMin: '0:25', workedHours: '8:30' };                   // time shown as hours and minutes
  assert.equal(passes(hm, { col: 'lateMin', op: 'gt', value: '15' }), true, '25 minutes is more than 15'); assert.equal(passes(hm, { col: 'lateMin', op: 'gt', value: '0:30' }), false); assert.equal(passes(hm, { col: 'workedHours', op: 'gt', value: '9' }), false, 'a plain number against a column of hours is hours'); assert.equal(passes(hm, { col: 'workedHours', op: 'atleast', value: '8.5' }), true);
  assert.equal(passes(row, { col: 'e', op: 'empty' }), true); assert.equal(passes(row, { col: 'e', op: 'gt', value: '1' }), false, 'nothing is neither more nor less'); assert.equal(passes(row, { col: 't', op: 'gt', value: '2026-12-10' }), true, 'a time after a date');
});

test('a custom report lays conditions, grouping, sorting and a choice of columns over a standard report', () => {
  const { ctx, rw } = setup(), run = (d: any) => rw.run(ctx as any, T, rw.check(d, ALL), {}, NOW);
  const plain = run(LATE); assert.deepEqual(plain.rows.map(r => [r.name, r.lateMin]), [['Ben Test', 20], ['Ben Test', 40], ['Con Test', 60]]); assert.equal(plain.label, 'Late this week'); assert.equal(plain.custom, true); assert.equal(plain.columns.length, 6, 'every column of the base report when none is chosen');
  const some = run({ ...LATE, columns: ['name', 'lateMin', 'nope', 'name'], where: [{ col: 'lateMin', op: 'gt', value: '30' }], sort: [{ col: 'lateMin', dir: 'desc' }] });
  assert.deepEqual(some.columns.map(c => c[0]), ['name', 'lateMin']); assert.deepEqual(some.rows.map(r => r.lateMin), [60, 40]); assert.ok(some.filters.some(f => /more than.* 30/.test(f)) && some.filters.some(f => /^Sorted by/.test(f)), 'what was applied is said under the title');
  const grouped = run({ ...LATE, group: { by: 'name', totals: [{ col: 'lateMin', fn: 'sum' }, { col: 'lateMin', fn: 'max' }, { col: 'lateMin', fn: 'avg' }] }, sort: [{ col: 'count', dir: 'desc' }] });
  assert.deepEqual(grouped.columns.map(c => c[0]), ['name', 'count', 'sum_lateMin', 'max_lateMin', 'avg_lateMin']); assert.deepEqual(grouped.rows, [{ name: 'Ben Test', count: 2, sum_lateMin: 60, max_lateMin: 40, avg_lateMin: 30 }, { name: 'Con Test', count: 1, sum_lateMin: 60, max_lateMin: 60, avg_lateMin: 60 }]);
  assert.match(grouped.columns[2][1], /^Total late/i);
  assert.deepEqual(run({ ...LATE, group: { by: 'name', totals: [] }, having: [{ col: 'count', op: 'atleast', value: '2' }] }).rows, [{ name: 'Ben Test', count: 2 }], 'a condition on the groups: late at least twice');
  assert.deepEqual(run({ ...LATE, params: { department: 'warehouse' } }).rows.map(r => r.name), ['Con Test'], 'the base report\'s own filters still apply'); assert.equal(run({ ...LATE, top: 1 }).rows.length, 1);
  assert.deepEqual(run({ name: 'Refused', base: 'transactions', period: 'last7', where: [{ col: 'event', op: 'contains', value: 'denied' }], columns: ['time', 'device', 'event'] }).rows.map(r => r.device), ['Gate IN']);
  assert.deepEqual(rw.run(ctx as any, T, rw.check({ ...LATE, period: 'ask' }, ALL), { from: utc('2026-12-09T00:00'), to: utc('2026-12-09T23:59') }, NOW).rows.map(r => r.lateMin), [20], 'a report that asks takes the dates given when it is run');
  // a user limited to some people sees only those, as in the standard report
  const { ben } = setup(); void ben; const s2 = setup(); assert.deepEqual(s2.rw.run(s2.ctx as any, T, s2.rw.check(LATE, ALL), {}, NOW, { deviceIds: new Set(['in', 'out']), personIds: new Set([s2.con.id]) }).rows.map(r => r.name), ['Con Test']);
});

test('time shown as hours and minutes is added up, compared and sorted as time', () => {
  const { ctx, rw, store } = setup(); store.setSetting(T, 'tna.rules', JSON.stringify({ ...JSON.parse(store.getSetting(T, 'tna.rules') ?? '{}'), timeFormat: 'hm' }));
  const run = (d: any) => rw.run(ctx as any, T, rw.check(d, ALL), {}, NOW), plain = run(LATE); assert.deepEqual(plain.rows.map(r => r.lateMin), ['0:20', '0:40', '1:00'], 'the site shows time as hours and minutes');
  const g = run({ ...LATE, group: { by: 'name', totals: [{ col: 'lateMin', fn: 'sum' }, { col: 'lateMin', fn: 'avg' }] }, sort: [{ col: 'sum_lateMin', dir: 'desc' }], having: [{ col: 'sum_lateMin', op: 'atleast', value: '60' }] });
  assert.deepEqual(g.rows, [{ name: 'Ben Test', count: 2, sum_lateMin: '1:00', avg_lateMin: '0:30' }, { name: 'Con Test', count: 1, sum_lateMin: '1:00', avg_lateMin: '1:00' }]);
  assert.deepEqual(run({ ...LATE, where: [{ col: 'lateMin', op: 'gt', value: '30' }], sort: [{ col: 'lateMin', dir: 'desc' }] }).rows.map(r => r.lateMin), ['1:00', '0:40']);
});

test('a definition is checked, and each problem is said plainly', () => {
  const { rw } = setup(), bad = (d: any, re: RegExp) => assert.throws(() => rw.check(d, ALL), (e: any) => e instanceof HttpError && re.test(e.message));
  bad({ base: 'tna.late' }, /name/); bad({ name: 'x' }, /based on/); bad({ name: 'x', base: 'tna.late', period: 'someday' }, /period/); bad({ ...LATE, where: [{ col: 'salary', op: 'gt', value: '1' }] }, /does not have: "salary"/);
  bad({ ...LATE, where: [{ col: 'lateMin', op: 'bigger', value: '1' }] }, /not known/); bad({ ...LATE, where: [{ col: 'lateMin', op: 'gt' }] }, /Give the value/); bad({ ...LATE, group: { by: 'salary' } }, /grouped by/); bad({ ...LATE, top: 0 }, /between 1 and 10000/);
  bad({ ...LATE, params: { personKind: 'robot' } }, /employee, contractor or visitor/); assert.throws(() => rw.check({ ...LATE, base: 'masterfile' }, { 'tna.late': 1 }), (e: any) => e.status === 403, 'a report cannot be built on one the user may not run');
  const d = rw.check({ ...LATE, having: [{ col: 'count', op: 'gt', value: '1' }], sort: [{ col: 'nope', dir: 'desc' }], share: { types: ['operator', 'operator', ''], users: ['vic'] }, params: { itemStatus: 'due', department: 'Office' } }, ALL);
  assert.deepEqual(d.having, [], 'conditions on groups mean nothing without a group'); assert.deepEqual(d.sort, []); assert.deepEqual(d.share, { types: ['operator'], users: ['vic'] }); assert.deepEqual(d.params, { department: 'Office' }, 'a filter the base report does not have is dropped');
  assert.equal(rw.check({ name: 'People', base: 'masterfile', period: 'last7' }, ALL).period, undefined, 'a report with no period keeps none'); assert.equal(rw.check({ name: 'Idle', base: 'inactivity' }, ALL).days, 30);
});

test('a report is its maker\'s alone, shared with user types or users, or made standard by an administrator', () => {
  const { rw, store } = setup(), names = (v: any, allowed: any = ALL) => rw.list(T, v, allowed).map(r => r.name);
  const mine = rw.save(T, LATE, olga, ALL); assert.equal(mine.owner, 'olga'); assert.deepEqual(names(olga), ['Late this week']); assert.deepEqual(names(boss), [], 'not even an administrator sees a private report'); assert.deepEqual(names(vic), []);
  assert.throws(() => rw.get(T, mine.id, boss, ALL), (e: any) => e.status === 404); assert.throws(() => rw.save(T, { ...LATE, id: mine.id, name: 'Hijack' }, boss, ALL), (e: any) => e.status === 404); assert.throws(() => rw.remove(T, mine.id, vic), (e: any) => e.status === 404);
  assert.throws(() => rw.save(T, LATE, olga, ALL), (e: any) => e.status === 409 && /already have a report called/.test(e.message)); assert.equal(rw.save(T, LATE, vic, ALL).owner, 'vic', 'two users may use the same name');
  rw.save(T, { ...LATE, id: mine.id, share: { types: ['viewer'] } }, olga, ALL); assert.deepEqual(names(vic), ['Late this week', 'Late this week']); assert.equal(rw.list(T, vic, ALL).find(r => !r.mine)!.canEdit, false);
  assert.throws(() => rw.save(T, { ...LATE, id: mine.id, name: 'Mine now' }, vic, ALL), (e: any) => e.status === 403 && /Copy/.test(e.message)); assert.equal(rw.list(T, boss, ALL)[0].canEdit, true, 'an administrator may change a shared report');
  rw.save(T, { ...LATE, id: mine.id, share: { users: ['boss'] } }, olga, ALL); assert.equal(names(vic).length, 1); assert.deepEqual(names(boss), ['Late this week']);
  assert.throws(() => rw.save(T, { ...LATE, id: mine.id, standard: true }, olga, ALL), (e: any) => e.status === 403 && /Only an administrator/.test(e.message));
  const std = rw.save(T, { ...LATE, id: mine.id, standard: true, share: {} }, boss, ALL); assert.equal(std.standard, true); assert.equal(std.owner, 'olga', 'it stays its maker\'s'); assert.equal(names(vic).length, 2, 'a standard report is listed for everyone');
  assert.deepEqual(names(vic, { transactions: 1 }), [], 'but only for those who may run the report it is built on');
  assert.throws(() => rw.save(T, { ...LATE, id: mine.id }, olga, ALL), (e: any) => e.status === 403, 'its maker cannot quietly take standard away'); rw.save(T, { ...LATE, id: mine.id, standard: true, name: 'Lateness' }, olga, ALL);
  assert.throws(() => rw.remove(T, mine.id, vic), (e: any) => e.status === 403); assert.deepEqual(rw.remove(T, mine.id, boss), { ok: true }); assert.equal(names(olga).length, 0);
  const acts = store.auditLog(T).map((a: any) => a.action); for (const a of ['report.custom.create', 'report.custom.change', 'report.custom.remove']) assert.ok(acts.includes(a), a + ' is on the audit trail');
});

test('the built-in reader drafts from plain words and asks when the subject or the period is not clear', async () => {
  const { rw } = setup(), ask = (text: string, fixed: any = {}, allowed: any = ALL) => rw.draft(T, { turns: [{ role: 'user', content: text }], fixed }, allowed, NAMES, 'olga');
  const q1 = await ask('I need something for the Monday meeting'); assert.equal(q1.question!.id, 'base'); assert.ok(q1.question!.options!.length >= 5); assert.equal(q1.report, undefined);
  const q2 = await ask('who was late in the warehouse'); assert.equal(q2.question!.id, 'period'); assert.match(q2.question!.text, /Late arrivals/); assert.ok(q2.question!.options!.some(o => o.value === 'ask'));
  const d = (await ask('who was late in the warehouse', { period: 'lastMonth' })).report!; assert.equal(d.base, 'tna.late'); assert.equal(d.period, 'lastMonth'); assert.deepEqual(d.params, { department: 'Warehouse' }); assert.match(d.name, /Late arrivals, Warehouse, last month/);
  const g = (await ask('Top 5 employees with the most late arrivals last month, more than 15 minutes late')).report!;
  assert.deepEqual(g.where, [{ col: 'lateMin', op: 'gt', value: '15' }]); assert.equal(g.top, 5); assert.equal(g.params.personKind, 'employee'); assert.deepEqual(g.sort, [{ col: 'lateMin', dir: 'desc' }]);
  const per = (await ask('late arrivals per department last week, called "Lateness by team"')).report; assert.equal(per!.group, undefined); assert.equal(per!.name, 'Lateness by team');
  assert.ok((await ask('late arrivals per department last week')).notes.some(n => /no department column/.test(n)), 'when the report cannot be grouped that way, it says so instead of guessing');
  const per2 = await ask('lateness per person this month, late more than 1 times'); assert.deepEqual(per2.report!.group, { by: 'name', totals: [{ col: 'lateMin', fn: 'sum' }] }); assert.deepEqual(per2.report!.having, [{ col: 'count', op: 'gt', value: '1' }]);
  const ref = (await ask('refused access attempts yesterday by door')).report!; assert.equal(ref.base, 'transactions'); assert.deepEqual(ref.where, [{ col: 'event', op: 'contains', value: 'denied' }]); assert.equal(ref.group!.by, 'device');
  const amb = await ask('overtime and absent people'); assert.equal(amb.question!.id, 'base'); assert.deepEqual(amb.question!.options!.map(o => o.value).sort(), ['tna.absent', 'tna.overtime']); assert.equal((await ask('overtime and absent people', { base: 'tna.absent', period: 'last7' })).report!.base, 'tna.absent');
  assert.equal((await ask('list of contractors')).report!.base, 'masterfile'); assert.equal((await ask('list of contractors')).report!.params.personKind, 'contractor');
  assert.equal((await ask('list of contractors', {}, { 'tna.late': 1 })).question!.id, 'base', 'a report the user may not run is never drafted'); assert.equal((await ask('people inactive for the last 45 days')).report!.days, 45);
  const two = await rw.draft(T, { turns: [{ role: 'user', content: 'absences' }, { role: 'assistant', content: 'Which period?' }, { role: 'user', content: 'last week please' }] }, ALL, NAMES, 'olga'); assert.equal(two.report!.period, 'lastWeek', 'an answer typed in words is read with what was said before');
  await assert.rejects(rw.draft(T, { turns: [] }, ALL, NAMES, 'olga'), (e: any) => e.status === 400);
});

test('with the AI service on, its draft is checked like one made by hand, and it is never sent names on file', async () => {
  const { rw, store } = setup(); let sent = '', reply = '';
  rw.ai = { live: () => true, call: async (_t, system, turns) => { sent = system + JSON.stringify(turns); return reply; } };
  reply = '{"question": "Which period should it cover?"}'; const q = await rw.draft(T, { turns: [{ role: 'user', content: 'lateness in the warehouse' }] }, ALL, NAMES, 'olga'); assert.equal(q.by, 'ai'); assert.equal(q.question!.text, 'Which period should it cover?');
  assert.ok(sent.includes('tna.late') && sent.includes('lateMin (Late (min))'), 'the reports and their columns are described'); assert.equal(/ACME Cleaning|Trac-Tech|Cape Town|Ben Test/.test(sent), false, 'no department, company or person on file is sent');
  reply = 'Here you go: {"report": {"name": "Late in the warehouse", "base": "tna.late", "period": "lastMonth", "params": {"department": "warehouse", "branch": "Durban"}, "where": [{"col": "lateMin", "op": "gt", "value": "10"}], "sort": [{"col": "lateMin", "dir": "desc"}], "standard": true, "share": {"all": true}}, "explanation": "People late by more than 10 minutes."}';
  const d = await rw.draft(T, { turns: [{ role: 'user', content: 'lateness in the warehouse last month over 10 min' }] }, ALL, NAMES, 'olga');
  assert.equal(d.by, 'ai'); assert.equal(d.report!.params.department, 'Warehouse', 'matched to the department on file'); assert.equal(d.report!.params.branch, undefined); assert.ok(d.notes.some(n => /no branch called "Durban"/.test(n))); assert.equal(d.notes[0], 'People late by more than 10 minutes.');
  assert.equal(d.report!.standard, undefined, 'a draft is never standard or shared by itself'); assert.deepEqual(d.report!.share, {});
  assert.equal(store.auditLog(T).filter((a: any) => a.action === 'assistant.ai').length, 2); assert.equal(JSON.stringify(store.auditLog(T)).includes('warehouse last month'), false, 'the audit trail says the AI service was used, not what was asked');
  reply = '{"report": {"name": "x", "base": "tna.late", "period": "lastMonth", "where": [{"col": "salary", "op": "gt", "value": "1"}]}}';
  const f = await rw.draft(T, { turns: [{ role: 'user', content: 'late last month' }] }, ALL, NAMES, 'olga'); assert.equal(f.by, 'built-in', 'a draft that names a column that does not exist is thrown away'); assert.match(f.notice!, /without the AI service/); assert.equal(f.report!.base, 'tna.late');
  rw.ai = { live: () => true, call: async () => { throw new HttpError(502, 'The AI service could not be reached'); } }; assert.match((await rw.draft(T, { turns: [{ role: 'user', content: 'late last month' }] }, ALL, NAMES, 'olga')).notice!, /could not be reached/);
});

test('API: anyone with Reports keeps their own reports; sharing, standard and the base report\'s own limits hold', async t => {
  const { svc, store } = setup(), auth = new AuthService(store), PW = 'Correct-Horse-Battery-9';
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'olga', PW, 'operator'); await auth.createAdmin(T, 'vic', PW, 'viewer');
  const server = createApi(svc, { auth, reports: new ReportService(store), tna: new TnaService(svc), reportWriter: new ReportWriter(store) } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, tok: any = {}; for (const u of ['boss', 'olga', 'vic']) tok[u] = (await auth.login(T, u, PW)).token;
  const call = async (who: string, m: string, p: string, body?: any) => { const r = await fetch(base + p, { method: m, headers: { authorization: 'Bearer ' + tok[who], ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, type: r.headers.get('content-type') ?? '', body: r.headers.get('content-type')?.includes('json') ? await r.json() as any : await r.text() }; };
  const first = await call('vic', 'GET', 'reports/custom'); assert.equal(first.status, 200); assert.deepEqual(first.body.reports, []); assert.ok(first.body.catalogue.some((c: any) => c.key === 'tna.late' && c.columns.some((x: any) => x[0] === 'lateMin'))); assert.equal(first.body.catalogue.some((c: any) => c.key === 'masterfile'), false, 'a view-only user is not offered the masterfile');
  assert.ok(first.body.types.some((x: any) => x.id === 'operator')); assert.equal(first.body.isAdmin, false);
  const dr = await call('vic', 'POST', 'reports/custom/draft', { turns: [{ role: 'user', content: 'late arrivals, ask me for the dates each time' }] }); assert.equal(dr.status, 200); assert.equal(dr.body.report.base, 'tna.late'); assert.equal(dr.body.report.period, 'ask');
  const W = { from: utc('2026-12-07T00:00'), to: utc('2026-12-11T23:59') }, QS = '?' + new URLSearchParams(W);   // the fixture's own week, whatever today is
  const pv = await call('vic', 'POST', 'reports/custom/preview', { ...dr.body.report, ...W }); assert.equal(pv.status, 200); assert.equal(pv.body.total, 3); assert.equal(pv.body.rows.length, 3);
  const saved = await call('vic', 'POST', 'reports/custom', { ...dr.body.report, name: 'My lateness' }); assert.equal(saved.status, 200, 'a view-only user may keep reports of their own'); const id = saved.body.id;
  assert.equal((await call('olga', 'GET', `reports/custom/${id}/run`)).status, 404, 'private'); assert.equal((await call('vic', 'POST', 'reports/custom', { ...dr.body.report, id, name: 'My lateness', standard: true })).status, 403);
  assert.equal((await call('vic', 'POST', 'reports/custom', { ...dr.body.report, id, name: 'My lateness', share: { types: ['operator'] } })).status, 200);
  const run = await call('olga', 'GET', `reports/custom/${id}/run${QS}`); assert.equal(run.status, 200); assert.equal(run.body.rows.length, 3); assert.equal(run.body.name, 'My lateness');
  const csv = await call('olga', 'GET', `reports/custom/${id}/run${QS}&format=csv`); assert.match(csv.type, /text\/csv/); assert.match(csv.body, /Ben Test/); assert.match((await call('olga', 'GET', `reports/custom/${id}/run${QS}&format=pdf`)).type, /pdf/);
  assert.ok(store.auditLog(T).some((a: any) => a.action === 'report.export' && String(a.detail).includes('custom: My lateness')));
  assert.equal((await call('boss', 'POST', 'reports/custom', { name: 'Everyone', base: 'masterfile', share: { all: true }, standard: true })).status, 200);
  assert.equal((await call('vic', 'GET', 'reports/custom')).body.reports.some((r: any) => r.name === 'Everyone'), false, 'a report built on an administrators\' report is not listed for others, standard or not');
  assert.equal((await call('vic', 'POST', 'reports/custom/preview', { name: 'x', base: 'masterfile' })).status, 403); assert.equal((await call('olga', 'DELETE', `reports/custom/${id}`)).status, 403); assert.equal((await call('vic', 'DELETE', `reports/custom/${id}`)).status, 200);
  assert.equal((await call('boss', 'POST', 'reports/onsite')).status, 404, 'the standard reports still answer only to GET');
});

test('the standard reports sit in five groups, and the admin and system reports say who may do what, what was done and how the system is set up', async () => {
  const { REPORT_DEFS, REPORT_GROUPS, runReport } = await import('../src/reports.ts');
  assert.deepEqual([...REPORT_GROUPS], ['Admin Reports', 'System Reports', 'Access Reports', 'Time and Attendance Reports', 'Shift/Scheduling Reports']);
  assert.deepEqual([...new Set(Object.values(REPORT_DEFS).map(d => d.group))], [...REPORT_GROUPS], 'the reports are listed group by group, in that order');
  const groupOf = (k: string) => REPORT_DEFS[k].group; assert.equal(groupOf('admin.audit'), 'Admin Reports'); assert.equal(groupOf('alarms'), 'System Reports'); assert.equal(groupOf('devices'), 'System Reports'); assert.equal(groupOf('transactions'), 'Access Reports'); assert.equal(groupOf('tna.late'), 'Time and Attendance Reports'); assert.equal(groupOf('shift.roster'), 'Shift/Scheduling Reports');
  for (const [k, d] of Object.entries(REPORT_DEFS)) if (k.startsWith('admin.')) assert.equal(d.admin, true, k + ' is for administrators');
  const { ctx, store, svc } = setup(), auth = new AuthService(store), PW = 'Correct-Horse-Battery-9', run = (k: string, p: any = {}) => runReport(ctx as any, T, k, p, Date.now());
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'olga', PW, 'operator'); await auth.login(T, 'olga', PW); await auth.login(T, 'olga', 'wrong-password-1').catch(() => undefined);
  store.audit(T, 'olga', 'person.update', { name: 'Ann Test' }); store.audit(T, 'olga', 'report.export', { report: 'onsite', format: 'pdf' });
  const users = run('admin.users').rows; assert.deepEqual(users.map(u => [u.username, u.rank]), [['boss', 'Administrator'], ['olga', 'Operator']]); assert.ok(users[1].lastSignIn, 'the last sign-in comes from the audit trail'); assert.equal(users[0].lastSignIn, ''); assert.equal(JSON.stringify(users).includes('hash'), false);
  const rights = run('admin.rights').rows; assert.ok(rights.some(r => r.userType === 'System operator' && r.users === 1)); assert.ok(rights.some(r => r.userType === 'Receptionist' && r.screen === 'Visitors' && /view/.test(r.rights)));
  const week = { from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
  const act = run('admin.activity', week).rows.find(r => r.user === 'olga'); assert.equal(act.signIns, 1); assert.equal(act.failedSignIns, 1); assert.equal(act.changes, 1); assert.equal(act.exports, 1); assert.equal(act.activeDays, 1);
  assert.ok(run('admin.audit', week).rows.some(r => r.user === 'olga' && r.action === 'person.update' && /Ann Test/.test(r.detail)));
  const devs = run('sys.devices').rows; assert.deepEqual(devs.map(d => [d.device, d.direction, d.area]), [['Gate IN', 'In', 'yard'], ['Gate OUT', 'Out', 'yard']]); assert.equal(run('sys.devices', { areaId: 'nowhere' }).rows.length, 0);
  store.setSetting(T, 'email.settings', JSON.stringify({ host: 'mail.example.com', port: 587, from: 'gate@example.com', password: 'hunter2-secret', user: 'gate' })); store.setSetting(T, 'tna.rules', JSON.stringify({ timeFormat: 'hm', overtimeMultiplier: 1.5 }));
  const params = run('sys.settings').rows; assert.ok(params.some(r => r.setting === 'Email server' && r.value === 'mail.example.com')); assert.ok(params.some(r => r.setting === 'Overtime rate' && r.value === '1.5')); assert.ok(params.some(r => r.setting === 'People on file' && r.value === '3'));
  assert.equal(JSON.stringify(params).includes('hunter2'), false, 'only the settings named for the report are shown: never a password or key'); assert.equal(run('sys.alerts', week).rows.length, 0);
  assert.throws(() => run('shift.roster', week), (e: any) => e.status === 404, 'the roster reports need Shift Register'); void svc;
  // over the API: the admin reports are for administrators, the device list is for anyone with Reports
  const server = createApi(svc, { auth, reports: new ReportService(store), tna: new TnaService(svc) } as any); await new Promise<void>(r => server.listen(0, r));
  try { const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, tok = (await auth.login(T, 'olga', PW)).token!, get = async (p: string) => { const r = await fetch(base + p, { headers: { authorization: 'Bearer ' + tok } }); return { status: r.status, body: await r.json() as any }; };
    assert.equal((await get('reports/admin.users')).status, 403); assert.equal((await get('reports/sys.settings')).status, 403); assert.equal((await get('reports/sys.devices')).body.rows.length, 2);
    const opts = (await get('reports/options')).body.reports; assert.equal(opts['admin.audit'], undefined); assert.equal(opts['shift.roster'], undefined, 'not listed without Shift Register'); assert.equal(opts['sys.devices'].group, 'System Reports');
  } finally { server.close(); server.closeAllConnections(); }
});
