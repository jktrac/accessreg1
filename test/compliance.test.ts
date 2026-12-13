import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9', DAY = 86_400_000;
async function setup(t: any) {
  const store = new Store(), sim = new SimulatorDriver({ tzOffsetMinutes: 120 } as any), host = { async driverFor(d: any) { if (!sim.isConnected()) await sim.connect(d); return sim; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store);
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { owner: true }); await auth.createAdmin(T, 'north', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator');
  const server = createApi(svc, { auth, reports, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  return { store, svc, sim, login, call };
}
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

test('certificates, medicals, inductions and permits: a notice period per kind, what is due is flagged, an expired one can refuse access, and the terminal shows a message', async t => {
  const { svc, sim, login, call } = await setup(t), boss = await login('boss'), oper = await login('oper');
  // the kinds, each with its own notice period
  const med = (await call(boss, 'POST', 'compliance/types', { name: 'Medical fitness', category: 'medical', noticeDays: 30, onExpiry: 'refuse' })).json, ind = (await call(boss, 'POST', 'compliance/types', { name: 'Site induction', category: 'induction', noticeDays: 7 })).json;
  assert.deepEqual([med.onExpiry, ind.onExpiry, ind.noticeDays], ['refuse', 'warn', 7]);
  for (const [body, why] of [[{ name: 'medical fitness' }, /already in the list/], [{ name: '' }, /give it a name/], [{ name: 'X', noticeDays: 400 }, /0 to 365/], [{ name: 'X', category: 'magic' }, /from the list/], [{ name: 'X', onExpiry: 'explode' }, /warn or refuse/]] as const) assert.match((await call(boss, 'POST', 'compliance/types', body)).json.error, why);
  assert.equal((await call(oper, 'POST', 'compliance/types', { name: 'Y' })).status, 403);
  // people and what they hold
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'x' });
  const mk = async (first: string, dep: string, permits: any[]) => { const p = (await call(boss, 'POST', 'people', { firstName: first, lastName: 'Test', department: dep, permits })).json; svc.addCredential(T, p.id, { type: 'card', value: '9' + first.length + first.charCodeAt(0) }); return p; };
  const ann = await mk('Ann', 'Stores', [{ type: 'Medical fitness', expiresAt: inDays(200), ref: 'MF-1', issuedAt: '2026-01-10' }, { type: 'Site induction', expiresAt: inDays(5) }]);   // induction inside its 7 days
  const bob = await mk('Bob', 'Stores', [{ type: 'medical fitness', expiresAt: inDays(20) }, { type: 'Site induction', expiresAt: inDays(20) }]);                                       // medical inside its 30 days; induction not yet
  const cat = await mk('Cat', 'Plant', [{ type: 'Medical fitness', expiresAt: inDays(-3) }]);                                                                                          // expired, and this kind refuses access
  const dan = await mk('Dan', 'Plant', [{ type: 'Site induction', expiresAt: inDays(-3) }, { type: 'Forklift licence', expiresAt: inDays(10) }]);                                      // expired but only warns; a kind not in the list uses 30 days
  const list = (await call(boss, 'GET', 'people')).json as any[], of = (p: any) => list.find(x => x.id === p.id);
  assert.deepEqual([of(ann).itemsDue, of(ann).itemsExpired, of(bob).itemsDue, of(cat).itemsExpired, of(cat).itemsRefuse, of(dan).itemsExpired, of(dan).itemsDue, of(dan).itemsRefuse], [1, 0, 1, 1, true, 1, 1, false]);
  assert.deepEqual(of(ann).items.map((i: any) => [i.type, i.status, i.ref ?? '']), [['Site induction', 'due', ''], ['Medical fitness', 'valid', 'MF-1']]);
  const c = (await call(boss, 'GET', 'compliance')).json; assert.deepEqual([c.counts, c.attention.map((x: any) => x.name.split(' ')[0] + ':' + x.status), c.types.length], [{ valid: 2, due: 3, expired: 2 }, ['Cat:expired', 'Dan:expired', 'Ann:due', 'Dan:due', 'Bob:due'], 2]);
  // the terminal: the expired medical refuses Cat; the others get in and are shown what is coming
  await svc.engine.runOnce(); const seen: any[] = []; sim.onEvent(e => seen.push(e));
  const swipe = (p: any) => { sim.presentCard('9' + p.firstName.length + p.firstName.charCodeAt(0)); return seen[seen.length - 1]; };
  assert.deepEqual([swipe(ann).type, swipe(ann).message, swipe(bob).message, swipe(cat).type, swipe(dan).type], ['access_granted', 'Site induction expires in 5 days', 'Medical fitness expires in 20 days', 'access_denied', 'access_granted']);
  assert.match(swipe(dan).message, /Site induction expired; Forklift licence expires in 10 days/);
  // the daily look: Cat's medical is renewed, so she gets in again; nothing is said twice
  const first = svc.compliance.sweep(T), mails: string[] = []; svc.compliance.mail = (_t, subject, text, to) => { mails.push(`${to.join(',') || 'users'}|${subject}|${text}`); };
  assert.deepEqual([first.due, first.expired, svc.compliance.sweep(T).due], [3, 2, 0]);
  assert.equal((await call(boss, 'PATCH', 'people/' + cat.id, { permits: [{ type: 'Medical fitness', expiresAt: inDays(365) }] })).status, 200); await svc.engine.runOnce(); assert.equal(swipe(cat).type, 'access_granted');
  // a kind's notice period is changed: more people come due, and they are told (their manager too)
  svc.org.setLeads(T, 'department', 'Stores', { managerId: ann.id }); await call(boss, 'PATCH', 'people/' + ann.id, { email: 'ann@acme.test' });
  await call(boss, 'POST', 'compliance/types', { id: ind.id, name: 'Site induction', noticeDays: 30 });
  svc.compliance.sweep(T, Date.now(), p => svc.org.leadsOf(T, p).managers);
  assert.ok(mails.some(m => m.startsWith('users|1 certificate') && /Bob Test, Stores: Site induction expires on/.test(m)), mails.join('\n')); assert.ok(mails.some(m => m.startsWith('ann@acme.test|') && /Bob Test/.test(m)), 'the manager of Stores hears about Bob');
  // reports: the list, by status and by department; and the summary by department
  const rep = async (k: string, q = '') => (await call(boss, 'GET', `reports/${k}?${q}`)).json;
  const all = await rep('compliance'); assert.deepEqual([all.rows.length, all.columns.map((x: any) => x[1]).slice(6, 13)], [7, ['Item', 'Kind', 'Reference', 'Issued', 'Expires', 'Days left', 'Status']]);
  assert.deepEqual([(await rep('compliance', 'itemStatus=expired')).rows.map((r: any) => r.name), (await rep('compliance', 'department=Stores')).rows.length, (await rep('compliance', 'itemType=Medical%20fitness&department=Plant')).rows.length], [['Dan Test'], 4, 1]);
  assert.deepEqual((await rep('compliancesummary')).rows, [{ department: 'Plant', people: 2, items: 3, valid: 1, due: 1, expired: 1, refused: 0 }, { department: 'Stores', people: 2, items: 4, valid: 1, due: 3, expired: 0, refused: 0 }]);
  assert.ok((await rep('options')).itemTypes.includes('Forklift licence'));
});

test('departments and branches have managers and supervisors; a user limited to a region sees only its people', async t => {
  const { svc, login, call } = await setup(t), boss = await login('boss');
  const mk = (first: string, department: string, branch: string) => svc.savePerson(T, { firstName: first, lastName: 'Test', department, branch } as any);
  const ann = mk('Ann', 'Stores', 'Cape Town'), bob = mk('Bob', 'Stores', 'Durban'), cat = mk('Cat', 'Plant', 'Durban'), dan = mk('Dan', 'Finance', 'Cape Town');
  // who leads what
  assert.equal((await call(boss, 'POST', 'org/leads', { kind: 'department', name: 'Stores', managerId: ann.id, supervisorIds: [bob.id] })).status, 200); await call(boss, 'POST', 'org/leads', { kind: 'branch', name: 'Durban', managerId: cat.id });
  assert.match((await call(boss, 'POST', 'org/leads', { kind: 'department', name: 'Nowhere', managerId: ann.id })).json.error, /no one on file is in the department "Nowhere"/); assert.match((await call(boss, 'POST', 'org/leads', { kind: 'department', name: 'Plant', managerId: 'ghost' })).json.error, /must be an employee or contractor on file/);
  const o = (await call(boss, 'GET', 'org')).json; assert.deepEqual([o.departments.map((d: any) => [d.name, d.people, d.manager ?? '', d.supervisors]), o.branches.map((b: any) => [b.name, b.people, b.manager ?? ''])], [[['Finance', 1, '', []], ['Plant', 1, '', []], ['Stores', 2, 'Ann Test', ['Bob Test']]], [['Cape Town', 2, ''], ['Durban', 2, 'Cat Test']]]);
  assert.deepEqual([svc.org.leadsOf(T, svc.store.getPerson(T, bob.id)!).managers.map(p => p.firstName), svc.org.leadsOf(T, svc.store.getPerson(T, ann.id)!).supervisors.map(p => p.firstName)], [['Ann', 'Cat'], ['Bob']], 'Bob answers to the Stores manager and the Durban manager');
  // a region: the Stores department and the Durban branch
  const region = (await call(boss, 'POST', 'org/regions', { name: 'East coast', departments: ['Stores'], branches: ['Durban'] })).json; assert.match((await call(boss, 'POST', 'org/regions', { name: 'Empty' })).json.error, /at least one department or branch/);
  assert.equal((await call(boss, 'POST', 'admins/north/regions', { regionIds: [region.id] })).status, 200); assert.match((await call(boss, 'POST', 'admins/boss/regions', { regionIds: [region.id] })).json.error, /account owner sees everyone/);
  assert.match((await call(boss, 'POST', 'admins/north/regions', { regionIds: ['nope'] })).json.error, /from the list/); assert.match((await call(boss, 'DELETE', 'org/regions/' + region.id)).json.error, /given to north/);
  const north = await login('north');
  assert.deepEqual(((await call(north, 'GET', 'people')).json as any[]).map(p => p.firstName).sort(), ['Ann', 'Bob', 'Cat'], 'Dan (Finance, Cape Town) is outside the region');
  assert.equal((await call(north, 'GET', 'people/' + dan.id)).status, 404); assert.equal((await call(north, 'PATCH', 'people/' + dan.id, { firstName: 'X' })).status, 404); assert.equal((await call(north, 'PATCH', 'people/' + bob.id, { position: 'Picker' })).status, 200);
  // their transactions too
  svc.addDevice(T, { id: 'gate', name: 'Gate', vendor: 'simulator', host: 'x', areaId: 'Site', direction: 'in' }); let n = 0; for (const p of [ann, dan, dan, cat]) svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: String(++n), time: new Date(Date.now() - n * 60_000).toISOString(), type: 'access_granted', userId: p.id } as any);
  svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'u', time: new Date().toISOString(), type: 'access_denied', reason: 'unknown card' } as any);
  assert.deepEqual([(await call(north, 'GET', 'events?paged=1')).json.total, (await call(boss, 'GET', 'events?paged=1')).json.total, (await call(north, 'GET', 'dashboard')).json.onSite.total, (await call(boss, 'GET', 'dashboard')).json.onSite.total], [2, 5, 2, 3]);
  assert.deepEqual((await call(north, 'GET', 'reports/masterfile')).json.rows.map((r: any) => r.firstName).sort(), ['Ann', 'Bob', 'Cat']);
  // a limited user cannot widen their own view; lifting the limit shows everyone again
  assert.equal((await call(north, 'POST', 'org/regions', { name: 'Mine', departments: ['Finance'] })).status, 403); assert.equal((await call(north, 'POST', 'admins/north/regions', { regionIds: [] })).status, 403);
  await call(boss, 'POST', 'admins/north/regions', { regionIds: [] }); assert.equal(((await call(await login('north'), 'GET', 'people')).json as any[]).length, 4);
});
