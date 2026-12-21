import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { LifecycleService, NOTICES } from '../src/lifecycle.ts';
import { LicenceService } from '../src/licence.ts';
import { buildDeviceUser } from '../src/sync/engine.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9', DAY = 86_400_000;
const NOW = Date.parse('2027-03-10T08:00:00Z');                        // 10:00 on 10 March at the site (UTC+2)
const iso = (ms: number) => new Date(ms).toISOString();
async function world() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), life = new LifecycleService(svc);
  svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { email: 'boss@example.com' }); await auth.createAdmin(T, 'hr.lead', PW, 'operator', 'system', { email: 'hr@example.com' }); await auth.createAdmin(T, 'nomail', PW, 'viewer');
  let n = 0; const ev = (userId: string | undefined, at: number, over: any = {}) => svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'e' + ++n, time: iso(at), type: 'access_granted', userId, credentialType: 'card', ...over });
  const mails = () => store.dueEmails(NOW + 400 * DAY, 200).filter(r => r.tenant === T).map(r => r.msg), person = (id: string) => store.getPerson(T, id)!;
  return { store, svc, auth, life, ev, mails, person };
}

test('planned suspension (leave): suspended from the first day to the last, active again after, and a swipe in between is emailed to the chosen users', async () => {
  const { svc, life, ev, mails, person, store } = await world();
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', employeeNo: 'E7' }); svc.addCredential(T, ann.id, { type: 'card', value: '11112222' });
  life.setSettings(T, { notices: { suspended_use: ['boss', 'hr.lead', 'nomail'], leave: ['hr.lead'] } }, 'boss');
  for (const [bad, why] of [[{ from: '2027-03-12' }, /first and last day/], [{ from: '2027-03-20', to: '2027-03-12' }, /cannot be before/], [{ from: '2027-02-01', to: '2027-02-05' }, /already passed/], [{ from: '12/03/2027', to: '2027-03-20' }, /like 2027-01-31/]] as const) assert.throws(() => life.addPeriod(T, ann.id, bad, 'boss', NOW), why);
  life.addPeriod(T, ann.id, { from: '2027-03-12', to: '2027-03-14', reason: 'Annual leave' }, 'boss', NOW);
  assert.throws(() => life.addPeriod(T, ann.id, { from: '2027-03-14', to: '2027-03-20' }, 'boss', NOW), /overlaps the suspension from 2027-03-12 to 2027-03-14/);
  assert.equal(person(ann.id).status, 'active', 'not yet');
  // the day before: nothing. The first day (site time, so 22:00 UTC the evening before): suspended.
  assert.deepEqual(life.sweep(Date.parse('2027-03-11T21:00:00Z')), { leaveStarted: 0, leaveEnded: 0, peopleSuspended: 0, methodsSuspended: 0 });
  const start = Date.parse('2027-03-11T22:05:00Z'); assert.equal(life.sweep(start).leaveStarted, 1);
  assert.deepEqual([person(ann.id).status, person(ann.id).autoSuspended?.kind, buildDeviceUser(person(ann.id), store.credentialsOf(T, ann.id), new SimulatorDriver().capabilities()).user.blocked], ['suspended', 'leave', true]);
  assert.equal(life.sweep(start + 5 * 60_000).leaveStarted, 0, 'once');
  // she swipes on the second day: one email, to the users chosen who have an address; a second swipe minutes later is not another email
  const mid = Date.parse('2027-03-13T06:30:00Z'); const orig = Date.now; Date.now = () => mid;
  try { ev(ann.id, mid, { type: 'access_denied', reason: 'user disabled' }); ev(ann.id, mid + 60_000, { type: 'access_denied' }); } finally { Date.now = orig; }
  const use = mails().filter(m => m.rule === NOTICES.suspended_use); assert.equal(use.length, 1);
  assert.deepEqual([use[0].to, use[0].subject], [['boss@example.com', 'hr@example.com'], 'Suspended person at Main gate: Ann Able (E7)']);
  assert.match(use[0].text, /Ann Able \(E7\) used Main gate \(yard\) on 2027-03-13 08:30\.\nThey are on a planned suspension from 2027-03-12 to 2027-03-14 \(Annual leave\)\.\nThe terminal refused access: user disabled\./);
  // the last day is still leave; the day after she is active again, without anyone doing anything
  assert.equal(life.sweep(Date.parse('2027-03-14T21:00:00Z')).leaveEnded, 0);
  assert.equal(life.sweep(Date.parse('2027-03-14T22:01:00Z')).leaveEnded, 1); assert.deepEqual([person(ann.id).status, person(ann.id).autoSuspended], ['active', undefined]);
  const lv = mails().filter(m => m.rule === NOTICES.leave); assert.deepEqual(lv.map(m => [m.to, m.subject]), [[['hr@example.com'], 'Planned suspensions: 1 started'], [['hr@example.com'], 'Planned suspensions: 1 ended']]);
  assert.match(lv[0].text, /Ann Able \(E7\): 2027-03-12 to 2027-03-14 \(Annual leave\)/);
  assert.ok((store.auditLog(T) as any[]).some(a => a.action === 'person.suspended_leave' && a.actor === 'system') && (store.auditLog(T) as any[]).some(a => a.action === 'person.reactivated_leave'));
  // a period that starts today takes effect at once; removing it while in force brings the person straight back
  const t2 = Date.parse('2027-04-01T08:00:00Z'), p = life.addPeriod(T, ann.id, { from: '2027-04-01', to: '2027-04-10' }, 'boss', t2); assert.equal(p.status, 'suspended');
  const back = life.removePeriod(T, ann.id, p.suspensions!.find(x => x.from === '2027-04-01')!.id, 'boss', t2 + 1000); assert.deepEqual([back.status, back.suspensions!.length], ['active', 1]);
  // someone already suspended by hand is not touched by a leave period, and is not made active when it ends
  const bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker', status: 'suspended' }); life.addPeriod(T, bob.id, { from: '2027-04-01', to: '2027-04-02' }, 'boss', t2); life.sweep(t2 + 5 * DAY);
  assert.deepEqual([person(bob.id).status, person(bob.id).autoSuspended], ['suspended', undefined]);
  assert.throws(() => life.addPeriod(T, svc.savePerson(T, { firstName: 'V', lastName: 'Isitor', kind: 'visitor' }).id, { from: '2027-04-01', to: '2027-04-02' }, 'boss', t2), /employees and contractors/);
});

test('no activity: people are suspended after the chosen number of days, counted from when the feature first saw them, and the list is emailed', async () => {
  const { svc, life, ev, mails, person } = await world();
  const old = svc.savePerson(T, { firstName: 'Old', lastName: 'Timer' }), busy = svc.savePerson(T, { firstName: 'Busy', lastName: 'Bee' }), quiet = svc.savePerson(T, { firstName: 'Quiet', lastName: 'One' });
  const vip = svc.savePerson(T, { firstName: 'Very', lastName: 'Important', neverAutoSuspend: true }), vis = svc.savePerson(T, { firstName: 'Vis', lastName: 'Itor', kind: 'visitor' });
  ev(old.id, NOW - 100 * DAY); ev(busy.id, NOW - 100 * DAY); ev(busy.id, NOW - 3 * DAY); ev(vip.id, NOW - 400 * DAY); ev(vis.id, NOW - 400 * DAY); ev(old.id, NOW - 2 * DAY, { type: 'access_denied' });
  for (const bad of [0, -5, 1.5, 4000, 'soon']) assert.throws(() => life.setSettings(T, { inactiveDays: bad }), /whole number from 1 to 3650/);
  assert.throws(() => life.setSettings(T, { notices: { inactive_people: ['ghost'] } }), /no user "ghost"/); assert.throws(() => life.setSettings(T, { notices: { weather: ['boss'] } }), /unknown notice/);
  assert.equal(life.sweep(NOW).peopleSuspended, 0, 'switched off until a number of days is set');
  life.setSettings(T, { inactiveDays: 30, notices: { inactive_people: ['boss'] } }, 'boss');
  // first run: Old Timer's last granted transaction was 100 days ago (a refusal since does not count). Quiet One has no transaction at all, so the count starts today.
  assert.equal(life.sweep(NOW).peopleSuspended, 1);
  assert.deepEqual([old, busy, quiet, vip, vis].map(p => person(p.id).status), ['suspended', 'active', 'active', 'active', 'active']); assert.equal(person(old.id).autoSuspended?.kind, 'inactive');
  const m = mails().filter(x => x.rule === NOTICES.inactive_people); assert.deepEqual([m.length, m[0].to, m[0].subject], [1, ['boss@example.com'], '1 person suspended for no activity']);
  assert.match(m[0].text, /No granted transaction for 30 days[^]*Old Timer: last transaction 2026-11-30 10:00/);
  assert.equal(life.sweep(NOW + 10 * 60_000).peopleSuspended, 0); assert.equal(life.sweep(NOW + 20 * DAY).peopleSuspended, 0);
  // 31 days on: Quiet One (never transacted) and Busy Bee (last 34 days ago) go; the exempt person and the visitor never do
  assert.equal(life.sweep(NOW + 31 * DAY).peopleSuspended, 2); assert.deepEqual([busy, quiet, vip, vis].map(p => person(p.id).status), ['suspended', 'suspended', 'active', 'active']);
  assert.match(mails().filter(x => x.rule === NOTICES.inactive_people)[1].text, /Quiet One: no transaction on record/);
  // an admin makes Old Timer active again: the count starts afresh, so he is not suspended again on the next run, only after another 30 quiet days
  svc.savePerson(T, { ...person(old.id), status: 'active' }, 'boss'); const t = NOW + 32 * DAY;
  assert.equal(life.sweep(t, { full: true }).peopleSuspended, 0); assert.deepEqual([person(old.id).status, person(old.id).autoSuspended], ['active', undefined]);
  assert.equal(life.sweep(t + 29 * DAY, { full: true }).peopleSuspended, 0); assert.equal(life.sweep(t + 31 * DAY, { full: true }).peopleSuspended, 1);
  // someone on leave is not also counted as inactive, and comes back with a fresh count
  const lea = svc.savePerson(T, { firstName: 'Lea', lastName: 'Ver' }); ev(lea.id, t + 31 * DAY);
  const t3 = t + 32 * DAY, d = (ms: number) => iso(ms + 2 * 3_600_000).slice(0, 10); life.addPeriod(T, lea.id, { from: d(t3), to: d(t3 + 60 * DAY) }, 'boss', t3);
  assert.equal(life.sweep(t3 + 45 * DAY, { full: true }).peopleSuspended, 0); assert.equal(person(lea.id).autoSuspended?.kind, 'leave');
  const r = life.sweep(t3 + 61 * DAY, { full: true }); assert.deepEqual([r.leaveEnded, r.peopleSuspended, person(lea.id).status], [1, 0, 'active']);
  life.licensed = () => false; assert.deepEqual(life.sweep(t3 + 400 * DAY, { full: true }), { leaveStarted: 0, leaveEnded: 0, peopleSuspended: 0, methodsSuspended: 0 }, 'nothing without the module');
});

test('an unused card is suspended while its holder stays active; it stops working, sets off an email if presented, and can be put back in use', async () => {
  const { svc, life, ev, mails, person, store } = await world();
  const caps = new SimulatorDriver().capabilities(), sent = (id: string) => buildDeviceUser(person(id), store.credentialsOf(T, id), caps).user;
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able' }); svc.addCredential(T, ann.id, { type: 'card', value: '11112222' }); svc.addCredential(T, ann.id, { type: 'pin', value: '4821' });
  const two = svc.savePerson(T, { firstName: 'Two', lastName: 'Cards' }); svc.addCredential(T, two.id, { type: 'card', value: '55550001' }); svc.addCredential(T, two.id, { type: 'card', value: '55550002' });
  assert.throws(() => life.setSettings(T, { methodDays: 60, methods: [] }), /tick at least one method/); assert.throws(() => life.setSettings(T, { methodDays: 60, methods: ['telepathy'] }), /from the list/);
  life.setSettings(T, { methodDays: 60, methods: ['card'], notices: { unused_methods: ['hr.lead'], suspended_use: ['boss'] } }, 'boss');
  // Ann uses her face every day and never her card. Two Cards uses only the first card (the terminal reports which).
  const use = (at: number) => { const o = Date.now; Date.now = () => at; try { ev(ann.id, at, { credentialType: 'face' }); ev(two.id, at, { cardNumber: '55550001' }); } finally { Date.now = o; } };
  assert.equal(life.sweep(NOW, { full: true }).methodsSuspended, 0, 'first seen: the count starts today');
  for (let d = 1; d <= 61; d += 10) use(NOW + d * DAY);
  assert.equal(life.sweep(NOW + 59 * DAY, { full: true }).methodsSuspended, 0);
  const r = life.sweep(NOW + 61 * DAY + 3_600_000, { full: true }); assert.deepEqual([r.methodsSuspended, r.peopleSuspended], [2, 0]);
  assert.deepEqual([person(ann.id).status, sent(ann.id).cards, sent(ann.id).pin, sent(ann.id).blocked], ['active', [], '4821', false], 'the card is no longer sent to terminals; the PIN, which was not ticked, still is');
  assert.deepEqual(sent(two.id).cards, ['55550001'], 'only the card that was not used');
  const m = mails().find(x => x.rule === NOTICES.unused_methods)!; assert.deepEqual([m.to, m.subject], [['hr@example.com'], '2 unused methods suspended']);
  assert.match(m.text, /Not used for 60 days[^]*Ann Able: Card ending 2222, never used[^]*Two Cards: Card ending 0002, never used/);
  assert.deepEqual(svc.listPeople(T).find(p => p.id === two.id)!.credentials.map(c => [c.tail, !!c.suspendedAt]).sort(), [['0001', false], ['0002', true]]);
  assert.throws(() => svc.addCredential(T, ann.id, { type: 'card', value: '55550002' }), /already assigned to Two Cards/, 'a suspended card still belongs to its holder');
  // the suspended card is presented: the terminal does not know it, and reports only the number. The chosen users are told whose it is.
  const at = NOW + 62 * DAY, o = Date.now; Date.now = () => at; try { ev(undefined, at, { type: 'access_denied', cardNumber: '55550002', reason: 'unknown card' }); } finally { Date.now = o; }
  const su = mails().find(x => x.rule === NOTICES.suspended_use)!; assert.deepEqual([su.to, su.subject], [['boss@example.com'], 'Suspended card at Main gate: Two Cards']);
  assert.match(su.text, /Their card ending 0002 was suspended automatically because it had not been used\.\nThe terminal refused access: unknown card\./);
  // put back in use: sent to the terminals again, and the count starts afresh
  const cid = store.credentialsOf(T, two.id).find(c => c.value === '55550002')!.id; life.reactivateCredential(T, two.id, cid, 'boss', at);
  assert.deepEqual(sent(two.id).cards.sort(), ['55550001', '55550002']); assert.throws(() => life.reactivateCredential(T, two.id, cid, 'boss', at), /not suspended/);
  assert.equal(life.sweep(at + 30 * DAY, { full: true }).methodsSuspended, 0);
  // a person with one card whose terminal does not report the number: any card transaction of theirs counts for that card
  const one = svc.savePerson(T, { firstName: 'One', lastName: 'Card' }); svc.addCredential(T, one.id, { type: 'card', value: '77770001' });
  life.sweep(at, { full: true }); ev(one.id, at + 50 * DAY); assert.equal(life.sweep(at + 70 * DAY, { full: true }).methodsSuspended, 2, 'Two Cards\' second card again, and its first, unused since; not One Card\'s');
  assert.deepEqual(sent(one.id).cards, ['77770001']);
});

test('suspension over the API: user email addresses, who receives which notice, periods on a person, the licence module, and coming back early', async t => {
  const { svc, auth, life, store } = await world(), lic = new LicenceService(store, 'supplier'); life.licensed = (x, mod) => lic.has(x, mod);
  const server = createApi(svc, { auth, lifecycle: life, licence: lic, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), hr = await login('hr.lead'), viewer = await login('nomail');
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com' }), today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10), later = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10);
  // Standard: not included
  lic.set(T, { level: 'basic' });
  assert.match((await call(boss, 'GET', 'lifecycle/settings')).json.error, /Automatic suspension, planned suspension \(leave\) and their notices is not part of your licence \(Basic\)/);
  assert.match((await call(boss, 'POST', `people/${ann.id}/suspensions`, { from: today, to: later })).json.error, /Planned suspension periods \(leave\) is not part of your licence \(Basic\)/);
  // Standard has the planned periods, without the automatic suspension
  lic.set(T, { level: 'standard' }); assert.equal(lic.has(T, 'leave'), true); assert.equal(lic.has(T, 'lifecycle'), false);
  assert.match((await call(boss, 'GET', 'lifecycle/settings')).json.error, /is not part of your licence \(Standard\)/);
  // Enterprise
  lic.set(T, { level: 'enterprise' });
  const s = await call(boss, 'GET', 'lifecycle/settings'); assert.deepEqual([s.status, s.json.settings, Object.keys(s.json.notices).length, s.json.methods.card, s.json.users.map((u: any) => [u.username, u.email ?? ''])], [200, { inactiveDays: null, methodDays: null, methods: ['card'], notices: {} }, 7, 'Card', [['boss', 'boss@example.com'], ['hr.lead', 'hr@example.com'], ['nomail', '']]]);
  assert.deepEqual([(await call(hr, 'GET', 'lifecycle/settings')).status, (await call(hr, 'POST', 'lifecycle/settings', { inactiveDays: 5 })).status, (await call(hr, 'POST', 'lifecycle/run')).status], [403, 403, 403], 'settings are for admins');
  // a user gets an address; a new user can be given one at creation; a host account uses the address of its person on file
  assert.match((await call(boss, 'POST', 'admins/nomail/email', { email: 'not-an-address' })).json.error, /is not an email address/);
  assert.equal((await call(boss, 'POST', 'admins/nomail/email', { email: 'viewer@example.com' })).status, 200);
  assert.equal((await call(boss, 'POST', 'admins', { username: 'guard.one', password: PW, role: 'guard', email: 'guard@example.com' })).status, 201);
  assert.deepEqual((await call(boss, 'GET', 'admins')).json.map((u: any) => u.email ?? '').sort(), ['boss@example.com', 'guard@example.com', 'hr@example.com', 'viewer@example.com']);
  assert.equal((await call(viewer, 'POST', 'admins/nomail/email', { email: 'x@example.com' })).status, 403);
  const set = await call(boss, 'POST', 'lifecycle/settings', { inactiveDays: 90, methodDays: 180, methods: ['card', 'pin'], notices: { suspended_use: ['boss', 'guard.one'], inactive_people: ['hr.lead'], leave: [] } });
  assert.deepEqual([set.status, set.json.settings], [200, { inactiveDays: 90, methodDays: 180, methods: ['card', 'pin'], notices: { suspended_use: ['boss', 'guard.one'], inactive_people: ['hr.lead'] } }]);
  assert.equal((await call(boss, 'POST', 'lifecycle/settings', { inactiveDays: '' })).json.settings.inactiveDays, null, 'empty switches it off; the rest stays'); assert.equal(life.settings(T).methodDays, 180);
  assert.deepEqual((await call(boss, 'POST', 'lifecycle/run')).json, { leaveStarted: 0, leaveEnded: 0, peopleSuspended: 0, methodsSuspended: 0 });
  // an operator (people: edit) plans a suspension starting today; a viewer cannot
  assert.equal((await call(viewer, 'POST', `people/${ann.id}/suspensions`, { from: today, to: later })).status, 403);
  const made = await call(hr, 'POST', `people/${ann.id}/suspensions`, { from: today, to: later, reason: 'Maternity leave' }); assert.deepEqual([made.status, made.json.status, made.json.suspensions.map((x: any) => [x.from, x.to, x.reason]), 'idHash' in made.json], [201, 'suspended', [[today, later, 'Maternity leave']], false]);
  assert.deepEqual((await call(hr, 'GET', 'people')).json.find((p: any) => p.id === ann.id).suspensions.length, 1);
  // making her active by hand while the period runs is refused, with the way to do it; removing the period brings her back
  const early = await call(hr, 'PATCH', 'people/' + ann.id, { status: 'active' }); assert.deepEqual([early.status, early.json.error], [409, `Ann Able is on a planned suspension until ${later}. Remove that suspension to bring them back early.`]);
  const gone = await call(hr, 'DELETE', `people/${ann.id}/suspensions/${made.json.suspensions[0].id}`); assert.deepEqual([gone.status, gone.json.status, gone.json.suspensions], [200, 'active', []]);
  assert.equal((await call(hr, 'DELETE', `people/${ann.id}/suspensions/nope`)).status, 404);
  // the tick that leaves a person out of automatic suspension
  assert.equal((await call(hr, 'PATCH', 'people/' + ann.id, { neverAutoSuspend: true })).json.neverAutoSuspend, true);
  // a suspended card is put back in use from the person's record
  const c = svc.addCredential(T, ann.id, { type: 'card', value: '99990001' }); store.saveCredential({ ...store.credentialsOf(T, ann.id)[0], suspendedAt: new Date().toISOString() });
  assert.deepEqual([(await call(viewer, 'POST', `people/${ann.id}/credentials/${c.id}/reactivate`)).status, (await call(hr, 'POST', `people/${ann.id}/credentials/${c.id}/reactivate`)).status, store.credentialsOf(T, ann.id)[0].suspendedAt], [403, 200, undefined]);
});
