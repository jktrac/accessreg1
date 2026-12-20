import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { ReportUseService } from '../src/reportuse.ts';
import { MessageService } from '../src/messages.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 'acme', NOW = Date.parse('2026-12-19T10:00:00Z'), DAY = 86_400_000;
const DEFS = { onsite: { label: 'Who is on site', group: 'Access' }, history: { label: 'Access history', group: 'Access' }, late: { label: 'Late arrivals', group: 'Time Register' }, absent: { label: 'Absent', group: 'Time Register' } };

test('the most popular reports are counted by run and download, over 30 days, for the reports a user may run', () => {
  const store = new Store(), use = new ReportUseService(store);
  for (let i = 0; i < 5; i++) use.note(T, 'ann', 'onsite', 'run', NOW - i * DAY); use.note(T, 'ann', 'onsite', 'pdf', NOW); use.note(T, 'ben', 'late', 'xlsx', NOW - DAY); use.note(T, 'ben', 'late', 'run', NOW - DAY); use.note(T, 'ben', 'late', 'csv', NOW - 2 * DAY);
  use.note(T, 'ben', 'history', 'run', NOW - 40 * DAY); use.note(T, 'ben', 'secret', 'run', NOW); use.note(T, 'old', 'absent', 'run', NOW - 95 * DAY);
  const d = use.dashboard(T, 'ann', DEFS, NOW);
  assert.deepEqual(d.popular.map(r => [r.report, r.name, r.n, r.runs, r.downloads]), [['onsite', 'Who is on site', 6, 5, 1], ['late', 'Late arrivals', 3, 1, 2]], 'older than 30 days and reports the user may not run are left out');
  assert.equal(d.runs, 6); assert.equal(d.downloads, 3); assert.equal(d.used, 2); assert.equal(d.reports, 4); assert.deepEqual(d.formats, { pdf: 1, xlsx: 1, csv: 1 }); assert.deepEqual(d.groups, [{ name: 'Access', n: 6 }, { name: 'Time Register', n: 3 }]);
  assert.equal(d.days.length, 14); assert.deepEqual(d.days[13], { date: '2026-12-19', runs: 1, downloads: 1 }); assert.deepEqual(d.days[12], { date: '2026-12-18', runs: 2, downloads: 1 }); assert.equal(d.days[0].date, '2026-12-06');
  assert.deepEqual(d.unused.map(r => r.report), ['absent'], 'used 40 days ago still counts as used in 90 days; 95 days ago does not');
  assert.deepEqual(d.mine.map(r => [r.report, r.n]), [['onsite', 6]]); assert.equal(d.recent[0].report, 'onsite'); assert.deepEqual(use.dashboard(T, 'ben', DEFS, NOW).mine.map(r => [r.report, r.n]), [['late', 3], ['history', 1]], 'each user has their own most used');
  assert.equal(use.dashboard(T, 'ben', { late: DEFS.late }, NOW).popular.length, 1); assert.equal(use.dashboard('other', 'ann', DEFS, NOW).popular.length, 0, 'another client has its own counts');
  assert.equal(JSON.stringify(store.getSetting(T, 'reports.use')).includes('ann'), false, 'the counts by report hold no usernames');
});

test('on first use, downloads of the last 90 days are taken from the audit trail', () => {
  const store = new Store(); const use = new ReportUseService(store);
  store.audit(T, 'ann', 'report.export', { report: 'onsite', format: 'pdf', rows: 3 }); store.audit(T, 'ann', 'report.export', { report: 'onsite', format: 'xlsx', rows: 3 }); store.audit(T, 'ben', 'report.export', { report: 'late', format: 'csv', rows: 9 }); store.audit(T, 'ben', 'people.update', { x: 1 });
  const d = use.dashboard(T, 'ann', DEFS); assert.equal(d.seeded, true); assert.deepEqual(d.popular.map(r => [r.report, r.downloads, r.runs]), [['onsite', 2, 0], ['late', 1, 0]]); assert.deepEqual(d.mine.map(r => [r.report, r.n]), [['onsite', 2]]);
  store.audit(T, 'ann', 'report.export', { report: 'onsite', format: 'pdf', rows: 3 }); assert.equal(use.dashboard(T, 'ann', DEFS).popular[0].downloads, 2, 'the audit trail is read once; after that the counter counts');
  use.note(T, 'ann', 'onsite', 'pdf'); assert.equal(use.dashboard(T, 'ann', DEFS).popular[0].downloads, 3);
});

test('API: running and downloading a report is counted, the dashboard is for anyone who has Reports, and it sits first under Reports', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), PW = 'Correct-Horse-Battery-9';
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'look', PW, 'viewer');
  const server = createApi(svc, { auth, reports: new ReportService(store), reportUse: new ReportUseService(store) } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, tok = { boss: (await auth.login(T, 'boss', PW)).token!, look: (await auth.login(T, 'look', PW)).token! };
  const get = async (who: 'boss' | 'look', p: string) => { const r = await fetch(base + p, { headers: { authorization: 'Bearer ' + tok[who] } }); return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() as any : await r.arrayBuffer() }; };
  assert.equal((await get('look', 'reports/dashboard')).body.popular.length, 0);
  for (let i = 0; i < 3; i++) assert.equal((await get('look', 'reports/onsite')).status, 200); assert.equal((await get('boss', 'reports/onsite?format=csv')).status, 200); assert.equal((await get('boss', 'reports/inactivity')).status, 200); assert.equal((await get('boss', 'reports/nope')).status, 404);
  const d = (await get('look', 'reports/dashboard')).body; assert.deepEqual(d.popular.map((r: any) => [r.report, r.n, r.runs, r.downloads]), [['onsite', 4, 3, 1], ['inactivity', 1, 1, 0]]); assert.equal(d.popular[0].name, 'Who is on site'); assert.deepEqual(d.mine.map((r: any) => [r.report, r.n]), [['onsite', 3]]);
  assert.equal(d.schedules, undefined, 'schedules are an administrator matter'); assert.ok(d.unused.length > 3); assert.equal(d.unused.some((r: any) => r.report === 'masterfile'), false, 'a view-only user is not shown a report only administrators run');
  assert.equal((await get('boss', 'reports/dashboard')).body.unused.some((r: any) => r.report === 'masterfile'), true);
  const ui = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(ui, /reports: \['repdash', 'reports', 'repwriter'\]/); assert.match(ui, /k === 'repdash' \? allowed\('reports'\)/); assert.match(ui, /\|\| k === 'repdash' \|\| k === 'peopledash' \? 'Dashboard'/); assert.ok(ui.indexOf('async repdash()') < ui.indexOf('async reports()') && ui.indexOf('async repdash()') > ui.indexOf('async evdash()'), 'the Reports button keeps its place in the menu');
  const fn = ui.slice(ui.indexOf('async repdash()'), ui.indexOf('async reports()')); assert.ok(fn.indexOf('dashKit()') < fn.indexOf('panel('), 'the dashboard takes its helpers before the first panel'); assert.match(fn, /prefs\.reports = \{ \.\.\.\(prefs\.reports \|\| \{\}\), kind: k \}; tab = 'reports'/, 'clicking a report opens it');
});

test('every message a user dismisses or confirms is on the audit trail', () => {
  const store = new Store(), ms = new MessageService(store); ms.usersOf = () => [{ username: 'olga', type: 'operator', typeLabel: 'System operator' }];
  const a = ms.send('client', T, { title: 'Stock take on Friday' }, 'ann'), b = ms.send('client', T, { title: 'New rule', mustConfirm: true }, 'ann'), v = { tenant: T, username: 'olga', type: 'operator' };
  ms.markSeen(v, a.id); ms.markSeen(v, a.id); ms.markSeen(v, b.id);
  const rows = (action: string) => store.findAudit(T, { action }).rows; assert.equal(rows('messages.dismiss').length, 1, 'once, not again for a second press'); assert.equal(rows('messages.confirm').length, 1);
  assert.equal(rows('messages.dismiss')[0].actor, 'olga'); assert.match(String(rows('messages.dismiss')[0].detail), /Stock take on Friday/); assert.match(String(rows('messages.confirm')[0].detail), /New rule/);
});
