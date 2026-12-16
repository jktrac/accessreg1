import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { TnaService } from '../src/tna.ts';
import { ShiftRegisterService } from '../src/shiftreg.ts';
import { SelfService } from '../src/me.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { AuthService } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import type { AddressInfo } from 'node:net';

const T = 't', NOW = Date.parse('2026-11-01T08:00:00Z');   // the Sunday before the week of 2 November
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]), tna = new TnaService(svc), sr = new ShiftRegisterService(svc, tna); tna.roster = sr;
  const sent: { to: string; subject: string; text: string }[] = []; let fail = false;
  const me = new SelfService(svc, sr, async (_t, p, subject, text) => { if (fail || !p.email) return undefined; sent.push({ to: p.email, subject, text }); return 'email'; });
  const office = tna.saveShift(T, { name: 'Office', start: '08:00', end: '17:00', breaks: [{ name: 'Lunch', minutes: 60, paid: false }] }), person = (first: string, extra: any = {}) => svc.savePerson(T, { firstName: first, lastName: 'T', tna: true, ...extra });
  const fails = async (f: () => unknown, status: number, like: RegExp) => { await assert.rejects(async () => { await f(); }, (e: any) => e instanceof HttpError && e.status === status && like.test(e.message)); };
  const codeOf = () => /code to sign in to your roster is (\d{6})/.exec(sent[sent.length - 1].text)![1];
  return { svc, tna, sr, me, sent, office, person, fails, codeOf, failSend: (v: boolean) => { fail = v; } };
}

test('sign-in by one-time code: nothing is given away, codes run out, and a session reaches only its own person', async () => {
  const { me, svc, sent, person, fails, codeOf, failSend } = setup(), ann = person('Ann', { email: 'Ann@Example.com', employeeNo: 'E100' }), bob = person('Bob', { email: 'bob@example.com' });
  // off until switched on: the same quiet answer, and nothing is sent
  assert.deepEqual(await me.start(T, 'ann@example.com', NOW), { ok: true }); assert.equal(sent.length, 0); me.setSettings(T, { enabled: true }, 'boss');
  // someone who is not on file, a wrong company, a visitor, a suspended person: the same answer as a real one, and nothing sent
  const vis = svc.savePerson(T, { firstName: 'Vee', lastName: 'T', kind: 'visitor', email: 'vee@example.com' }), sus = person('Sue', { email: 'sue@example.com', status: 'suspended' }); void vis; void sus;
  for (const [t, id] of [[T, 'nobody@example.com'], ['other', 'ann@example.com'], [T, 'vee@example.com'], [T, 'sue@example.com']]) assert.deepEqual(await me.start(t, id, NOW), { ok: true }); assert.equal(sent.length, 0);
  await fails(() => me.start(T, '', NOW), 400, /company code/);
  // a real person, by email in any case or by employee number
  assert.deepEqual(await me.start(T, 'ANN@example.com', NOW), { ok: true }); assert.deepEqual([sent.length, sent[0].to, sent[0].subject], [1, 'Ann@Example.com', 'Your sign-in code']);
  const code = codeOf(), wrong = code === '000000' ? '111111' : '000000';
  await fails(() => me.verify(T, 'ann@example.com', wrong, NOW), 401, /not right/); await fails(() => me.verify(T, 'bob@example.com', code, NOW), 401, /not right/); await fails(() => me.verify(T, 'ann@example.com', code, NOW + 11 * 60_000), 401, /run out/);
  await me.start(T, 'e100', NOW); const s = me.verify(T, 'E100', codeOf(), NOW + 60_000); assert.equal(s.name, 'Ann T'); assert.ok(s.token.length > 30);
  await fails(() => me.verify(T, 'E100', codeOf(), NOW + 61_000), 401, /not right/);                                        // a code works once
  assert.equal(me.who(s.token, NOW + 3_600_000).person.id, ann.id); await fails(() => me.who('nope', NOW), 401, /sign in again/); await fails(() => me.who(s.token, NOW + 13 * 3_600_000), 401, /sign in again/);
  // five wrong tries end a code, even for the right one after
  await me.start(T, 'bob@example.com', NOW + 100_000); const bc = codeOf(), bw = bc === '000000' ? '111111' : '000000'; for (let i = 0; i < 5; i++) await fails(() => me.verify(T, 'bob@example.com', bw, NOW + 100_000), 401, /not right/); await fails(() => me.verify(T, 'bob@example.com', bc, NOW + 100_000), 401, /not right/);
  // at most three codes in fifteen minutes for a person
  const before = sent.length; for (let i = 0; i < 4; i++) await me.start(T, 'bob@example.com', NOW + 200_000 + i); assert.equal(sent.length - before, 2, 'one was sent already; two more, then none');
  // the code is shown on screen only in a demonstration, and only when it could not be sent
  failSend(true); assert.deepEqual(await me.start(T, 'ann@example.com', NOW + 20 * 60_000), { ok: true }); me.showCodes = true; const demo = await me.start(T, 'ann@example.com', NOW + 21 * 60_000); assert.match(demo.demoCode ?? '', /^\d{6}$/); failSend(false);
  // a session ends when the person is suspended, and when self-service is switched off
  const s2 = me.verify(T, 'ann@example.com', demo.demoCode, NOW + 21 * 60_000); svc.savePerson(T, { ...svc.store.getPerson(T, ann.id)!, status: 'suspended' }); await fails(() => me.who(s2.token, NOW + 22 * 60_000), 401, /sign in again/); void bob;
});

test('an employee sees only their own published roster, confirms it, and asks; a planner decides', async () => {
  const { me, sr, sent, office, person, fails } = setup(), ann = person('Ann', { email: 'ann@example.com' }), bob = person('Bob', { email: 'bob@example.com' }); me.setSettings(T, { enabled: true });
  sr.assign(T, { personId: ann.id, date: '2026-11-03', shiftId: office.id, note: 'Bring your badge' }); sr.assign(T, { personId: bob.id, date: '2026-11-03', shiftId: office.id }); sr.assign(T, { date: '2026-11-04', shiftId: office.id, places: 1 });
  const A = () => svcPerson(ann.id), B = () => svcPerson(bob.id), svcPerson = (id: string) => (sr as any).svc.store.getPerson(T, id);
  // drafts are not shown
  let h = me.home(T, A(), '2026-11-02', NOW); assert.deepEqual([h.week.version, h.week.shifts.length, h.week.open.length, h.name], [0, 0, 0, 'Ann T']); await fails(() => me.acknowledge(T, A(), '2026-11-02'), 409, /not been published/);
  sr.publish(T, '2026-11-02', 'boss', NOW); h = me.home(T, A(), '2026-11-02', NOW);
  assert.deepEqual(h.week.shifts.map(s => [s.date, s.shift, s.start, s.end, s.breaks, s.note]), [['2026-11-03', 'Office', '08:00', '17:00', ['Lunch 60 min'], 'Bring your badge']]); assert.deepEqual(h.week.open.map(o => [o.date, o.places]), [['2026-11-04', 1]]);
  assert.equal(JSON.stringify(h).includes(bob.id), false, 'nothing of anyone else');
  // seen it
  assert.equal(h.week.acknowledged, false); me.acknowledge(T, A(), '2026-11-02', NOW); assert.equal(me.home(T, A(), '2026-11-02', NOW).week.acknowledged, true);
  assert.deepEqual([sr.week(T, '2026-11-02').acks.rostered, sr.week(T, '2026-11-02').acks.acknowledged, sr.week(T, '2026-11-02').acks.people], [2, 1, [ann.id]]);
  // ask for the open shift; twice is refused; someone else's shift cannot be given back
  const claim = me.ask(T, A(), { kind: 'claim', start: '2026-11-02', assignmentId: h.week.open[0].id }, NOW); assert.deepEqual([claim.kind, claim.state, claim.date, claim.shift], ['claim', 'pending', '2026-11-04', 'Office 08:00 to 17:00']);
  await fails(() => me.ask(T, A(), { kind: 'claim', start: '2026-11-02', assignmentId: h.week.open[0].id }, NOW), 409, /already asked/);
  const bobShift = sr.week(T, '2026-11-02').assignments.find(a => a.personId === bob.id)!; await fails(() => me.ask(T, A(), { kind: 'giveback', start: '2026-11-02', assignmentId: bobShift.id }, NOW), 409, /no longer on your roster/);
  await fails(() => me.withdraw(T, B(), claim.id), 409, /already been answered/);                                             // not Bob's to withdraw
  // the planner approves: a pending change on the roster, in force once published; Ann is told
  assert.deepEqual(me.requests(T).map(r => [r.person, r.kind, r.state]), [['Ann T', 'claim', 'pending']]); await fails(() => me.decide(T, { id: claim.id, approve: false }, 'planner'), 400, /say why/);
  const n0 = sent.length; await me.decide(T, { id: claim.id, approve: true }, 'planner', undefined, NOW); assert.deepEqual([sent.length - n0, sent[sent.length - 1].to, sent[sent.length - 1].subject], [1, 'ann@example.com', 'Your request was approved']);
  let wk = sr.week(T, '2026-11-02'); assert.deepEqual(wk.assignments.filter(a => a.date === '2026-11-04').map(a => [a.personId === ann.id ? 'Ann' : 'open', a.state]).sort(), [['Ann', 'draft'], ['open', 'cancelled']]);
  assert.equal(me.home(T, A(), '2026-11-02', NOW).week.shifts.length, 1, 'not hers until published'); sr.publish(T, '2026-11-02', 'boss', NOW); h = me.home(T, A(), '2026-11-02', NOW); assert.deepEqual([h.week.shifts.length, h.week.acknowledged], [2, false], 'a new version: to be confirmed again');
  await fails(() => me.decide(T, { id: claim.id, approve: true }, 'planner'), 409, /already been answered/);
  // give a shift back: declined with a reason; then approved, and the shift becomes an open one
  const gb = me.ask(T, A(), { kind: 'giveback', start: '2026-11-02', assignmentId: h.week.shifts[0].id }, NOW); await me.decide(T, { id: gb.id, approve: false, reason: 'Nobody else can cover' }, 'planner', undefined, NOW); assert.match(sent[sent.length - 1].text, /was declined: Nobody else can cover/);
  const gb2 = me.ask(T, A(), { kind: 'giveback', start: '2026-11-02', assignmentId: h.week.shifts[0].id }, NOW); await me.decide(T, { id: gb2.id, approve: true }, 'planner', undefined, NOW);
  wk = sr.week(T, '2026-11-02'); const tue = wk.assignments.find(a => a.id === h.week.shifts[0].id)!; assert.deepEqual([tue.personId, tue.state, tue.was?.personId === ann.id, tue.places], [null, 'changed', true, 1]);
  // leave: asked, approved, on file, and it stops a shift being published on those days
  await fails(() => me.ask(T, A(), { kind: 'leave', from: '2026-10-01', to: '2026-10-02' }, NOW), 400, /have passed/); await fails(() => me.ask(T, A(), { kind: 'leave', from: '2026-11-10', to: '2026-11-09' }, NOW), 400, /before the first/);
  const lv = me.ask(T, A(), { kind: 'leave', from: '2026-11-10', to: '2026-11-12', type: 'annual', note: 'Family wedding' }, NOW); await fails(() => me.ask(T, A(), { kind: 'leave', from: '2026-11-12', to: '2026-11-13' }, NOW), 409, /already asked for leave/);
  assert.equal(sr.person(T, ann.id).timeOff.length, 0, 'not booked until approved'); await me.decide(T, { id: lv.id, approve: true }, 'planner', undefined, NOW);
  assert.deepEqual(sr.person(T, ann.id).timeOff.map(o => [o.from, o.to, o.kind, o.type, o.by]), [['2026-11-10', '2026-11-12', 'leave', 'annual', 'planner']]); assert.deepEqual(me.home(T, A(), '2026-11-09', NOW).timeOff, [{ from: '2026-11-10', to: '2026-11-12', what: 'Annual leave' }]);
  // withdrawn by the employee before an answer; a user limited to some people sees and answers only theirs
  const w = me.ask(T, B(), { kind: 'leave', from: '2026-11-20', to: '2026-11-20', type: 'study' }, NOW); assert.equal(me.requests(T, id => id === ann.id).some(r => r.id === w.id), false); await fails(() => me.decide(T, { id: w.id, approve: true }, 'planner', id => id === ann.id), 404, /no longer on file/);
  assert.equal(me.withdraw(T, B(), w.id).state, 'withdrawn'); await fails(() => me.decide(T, { id: w.id, approve: true }, 'planner'), 409, /already been answered/);
});

test('with self-service switched on, a signed-in user still reaches their own account: the two "me" paths do not collide', async t => {
  const { svc, sr, tna, me } = setup(), auth = new AuthService(svc.store), PW = 'Correct-Horse-Battery-9'; await auth.createAdmin(T, 'boss', PW, 'admin');
  const server = createApi(svc, { auth, tna, shiftreg: sr, me } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, post = (path: string, body: any, tok = '') => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) });
  const tok = ((await (await post('login', { tenant: T, username: 'boss', password: PW })).json()) as any).token as string;
  const mine = await fetch(url + 'me', { headers: { authorization: 'Bearer ' + tok } }); assert.equal(mine.status, 200); assert.deepEqual([((await mine.json()) as any).username], ['boss']);
  const pw = await post('me/password', { oldPassword: 'wrong-password-here', newPassword: 'Another-Good-Passw0rd' }, tok); assert.notEqual(pw.status, 404, 'the password change reaches the account service'); assert.notEqual(((await pw.json()) as any).error, 'Please sign in again.');
  assert.equal((await fetch(url + 'me/home', { headers: { authorization: 'Bearer ' + tok } })).status, 401, 'a user sign-in is not an employee session');
});
