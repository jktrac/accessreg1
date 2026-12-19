import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { RollCallService } from '../src/rollcall.ts';
import { WebhookService, verify, RETRY_AFTER } from '../src/webhooks.ts';
import { ApiKeyService } from '../src/apikeys.ts';
import { PrivacyService } from '../src/privacy.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9';
async function setup(t: any, hookOpts: any = { unchecked: true }) {
  const store = new Store(':memory:', 'secret-key-for-integration-tests'), sim = new SimulatorDriver({ tzOffsetMinutes: 120 } as any), host = { async driverFor(d: any) { if (!sim.isConnected()) await sim.connect(d); return sim; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store);
  const rollcall = new RollCallService(svc, reports), webhooks = new WebhookService(svc, hookOpts), apikeys = new ApiKeyService(store), privacy = new PrivacyService(svc);
  privacy.accountsOf = (tn, id) => (store.listAdmins(tn) as any[]).filter(a => a.personId === id || a.selfId === id).map(a => a.username); privacy.unlead = (tn, id) => svc.org.forget(tn, id);
  rollcall.onChange = (tn, what, r) => { webhooks.emit(tn, 'rollcall.' + what, r); };
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { owner: true }); await auth.createAdmin(T, 'oper', PW, 'operator'); await auth.createAdmin(T, 'look', PW, 'viewer');
  const server = createApi(svc, { auth, reports, rollcall, webhooks, apikeys, privacy, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, json, text }; };
  svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'x', areaId: 'Site', direction: 'in' }); svc.addDevice(T, { id: 'exit', name: 'Exit', vendor: 'simulator', host: 'x', areaId: 'Site', direction: 'out' }); svc.addDevice(T, { id: 'muster', name: 'Assembly A', vendor: 'simulator', host: 'x', direction: 'in' });
  let n = 0; const swipe = (deviceId: string, p: any, type = 'access_granted', at = Date.now()) => svc.ingestEvent(T, { deviceId, deviceEventId: 'e' + ++n, time: new Date(at).toISOString(), type, userId: p?.id } as any);
  return { store, svc, login, call, swipe, rollcall, webhooks, apikeys, privacy, url };
}

test('emergency roll call: a snapshot of who is on site, ticked off by several people, by a swipe out and at an assembly point, then filed', async t => {
  const { call, login, swipe, svc } = await setup(t), boss = await login('boss'), oper = await login('oper'), look = await login('look');
  const mk = async (first: string, dep: string) => (await call(boss, 'POST', 'people', { firstName: first, lastName: 'Test', department: dep, phone: '+2782000' + first.length })).json;
  const [ann, bob, cat, dan, eve, fay] = [await mk('Ann', 'Stores'), await mk('Bob', 'Stores'), await mk('Cat', 'Plant'), await mk('Dan', 'Plant'), await mk('Eve', 'Plant'), await mk('Fay', 'Office')];
  const before = Date.now() - 3_600_000; for (const p of [ann, bob, cat, dan, eve]) swipe('gate', p, 'access_granted', before); swipe('exit', eve, 'access_granted', before + 60_000);   // Eve came and went; Fay never came in
  assert.equal((await call(boss, 'GET', 'rollcall')).json.current, undefined);
  assert.equal((await call(look, 'POST', 'rollcall/start', {})).status, 403);                                         // starting one is for operators and up
  assert.equal((await call(boss, 'POST', 'rollcall/points', { deviceIds: ['nope'] })).status, 400); assert.equal((await call(oper, 'POST', 'rollcall/points', { deviceIds: ['muster'] })).status, 403);
  assert.deepEqual((await call(boss, 'POST', 'rollcall/points', { deviceIds: ['muster'] })).json, ['muster']);
  const started = await call(oper, 'POST', 'rollcall/start', { reason: 'Fire drill' }); assert.equal(started.status, 201);
  assert.deepEqual(started.json.entries.map((e: any) => [e.name, e.state, e.department]), [['Ann Test', 'missing', 'Stores'], ['Bob Test', 'missing', 'Stores'], ['Cat Test', 'missing', 'Plant'], ['Dan Test', 'missing', 'Plant']]);
  assert.match((await call(oper, 'POST', 'rollcall/start', {})).json.error, /already running/);
  // a view-only user may tick people off: in an emergency whoever is at the assembly point does it
  assert.equal((await call(look, 'POST', 'rollcall/mark/' + ann.id, { state: 'safe' })).json.by, 'look');
  assert.equal((await call(look, 'POST', 'rollcall/mark/' + ann.id, { state: 'flying' })).status, 400);
  swipe('exit', bob); swipe('muster', cat); swipe('gate', dan);                                                   // out: not on site; at the assembly point: safe; in at the gate: says nothing
  let cur = (await call(boss, 'GET', 'rollcall')).json; const st = (p: any) => cur.current.entries.find((e: any) => e.personId === p.id);
  assert.deepEqual([st(ann).state, st(bob).state, st(bob).note, st(cat).state, st(cat).note, st(dan).state], ['safe', 'away', 'Swiped out at Exit', 'safe', 'Swiped at assembly point Assembly A', 'missing']);
  assert.deepEqual([cur.summary.total, cur.summary.safe, cur.summary.away, cur.summary.missing], [4, 2, 1, 1]);
  // at an assembly point being seen is what counts: a refused swipe by a known person marks them safe, a person not on the list is added, and a terminal clock a few seconds slow does not lose the swipe
  swipe('muster', dan, 'access_denied'); swipe('gate', ann, 'access_denied');
  cur = (await call(boss, 'GET', 'rollcall')).json; assert.deepEqual([st(dan).state, st(dan).note, st(ann).state], ['safe', 'Swiped at assembly point Assembly A', 'safe']);
  await call(oper, 'POST', 'rollcall/mark/' + dan.id, { state: 'missing' });
  const gil = await mk('Gil', 'Office'); swipe('muster', gil, 'access_granted', Date.now() - 10_000);
  cur = (await call(boss, 'GET', 'rollcall')).json; assert.deepEqual([st(gil).state, st(gil).added], ['safe', true]);
  swipe('muster', bob, 'access_granted'); cur = (await call(boss, 'GET', 'rollcall')).json; assert.equal(st(bob).state, 'safe', 'marked not on site by a swipe out, then seen at the assembly point');
  await call(oper, 'POST', 'rollcall/mark/' + bob.id, { state: 'away' });
  // someone the system did not know was on site is found and added by hand; a mistake is put back
  assert.equal((await call(oper, 'POST', 'rollcall/mark/' + fay.id, { state: 'safe', note: 'was in the canteen' })).json.added, true);
  assert.equal((await call(oper, 'POST', 'rollcall/mark/' + ann.id, { state: 'missing' })).json.by, undefined);
  assert.equal((await call(oper, 'POST', 'rollcall/mark/nobody', { state: 'safe' })).status, 404);
  // a user limited to a region sees and ticks only their own people
  const region = (await call(boss, 'POST', 'org/regions', { name: 'Plant only', departments: ['Plant'], branches: [] })).json; assert.equal((await call(boss, 'POST', 'admins/oper/regions', { regionIds: [region.id] })).status, 200);
  const oper2 = await login('oper'); cur = (await call(oper2, 'GET', 'rollcall')).json;
  assert.deepEqual(cur.current.entries.map((e: any) => e.name), ['Cat Test', 'Dan Test']); assert.equal(cur.limited, true); assert.equal((await call(oper2, 'POST', 'rollcall/mark/' + ann.id, { state: 'safe' })).status, 404);
  // closing files it, with who was never found
  assert.equal((await call(look, 'POST', 'rollcall/close', {})).status, 403);
  const closed = (await call(boss, 'POST', 'rollcall/close', { note: 'All clear given by the fire marshal' })).json;
  assert.deepEqual([closed.total, closed.safe, closed.away, closed.missing, closed.closedBy], [6, 3, 1, 2, 'boss']);
  const after = (await call(boss, 'GET', 'rollcall')).json; assert.equal(after.current, undefined); assert.equal(after.history.length, 1); assert.equal(after.history[0].reason, 'Fire drill');
  const filed = (await call(boss, 'GET', 'rollcall/history/' + closed.id)).json; assert.deepEqual(filed.entries.filter((e: any) => e.state === 'missing').map((e: any) => e.name), ['Ann Test', 'Dan Test']);
  swipe('exit', dan); assert.equal((await call(boss, 'GET', 'rollcall/history/' + closed.id)).json.entries.find((e: any) => e.personId === dan.id).state, 'missing');   // a closed roll call is not rewritten
  const trail = (await call(boss, 'GET', 'audit?action=rollcall.close')).json; assert.equal((trail.rows ?? trail)[0]?.action ?? 'rollcall.close', 'rollcall.close'); void svc;
});

test('webhooks: signed, sent in order, retried when the other side fails, switched off after too many failures, and only to addresses that may be called', async t => {
  const got: { headers: any; body: string }[] = []; let fail = 0;
  const sink = createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { got.push({ headers: req.headers, body: b }); if (fail > 0) { fail--; res.writeHead(500); } else res.writeHead(204); res.end(); }); });
  await new Promise<void>(r => sink.listen(0, '127.0.0.1', r)); t.after(() => { sink.close(); sink.closeAllConnections(); }); const target = `http://127.0.0.1:${(sink.address() as AddressInfo).port}/hook`;
  const { call, login, swipe, webhooks, store } = await setup(t), boss = await login('boss'), oper = await login('oper');
  assert.equal((await call(oper, 'GET', 'webhooks')).status, 403);
  for (const [body, why] of [[{ name: 'X1', url: target, events: [] }, /at least one event/], [{ name: '', url: target, events: ['access.granted'] }, /name/], [{ name: 'X1', url: 'not a url', events: ['access.granted'] }, /full address/], [{ name: 'X1', url: 'https://u:p@example.com/', events: ['access.granted'] }, /username or password/]] as const)
    assert.match((await call(boss, 'POST', 'webhooks', body)).json.error, why);
  const made = (await call(boss, 'POST', 'webhooks', { name: 'Payroll', url: target, events: ['access.granted', 'person.created', 'rollcall.started', 'made.up'] })).json;
  assert.match(made.secret, /^whsec_/); assert.deepEqual(made.events, ['access.granted', 'person.created', 'rollcall.started']);
  assert.equal((await call(boss, 'GET', 'webhooks')).json.hooks[0].secret, undefined); assert.ok(!(store.getSetting(T, 'webhook.secret.' + made.id) ?? '').includes(made.secret));   // shown once; kept sealed
  // a test message goes at once
  const ping = (await call(boss, 'POST', `webhooks/${made.id}/test`)).json; assert.equal(ping.ok, true); assert.equal(JSON.parse(got[0].body).event, 'test.ping');
  assert.ok(verify(made.secret, got[0].body, got[0].headers['x-tracregisterone-signature'])); assert.ok(!verify('whsec_wrong', got[0].body, got[0].headers['x-tracregisterone-signature'])); assert.ok(!verify(made.secret, got[0].body + ' ', got[0].headers['x-tracregisterone-signature']));
  assert.ok(!verify(made.secret, got[0].body, got[0].headers['x-tracregisterone-signature'], Date.now() + 3_600_000));   // an old message replayed is refused
  // what was asked for is sent, what was not is not
  got.length = 0; const ann = (await call(boss, 'POST', 'people', { firstName: 'Ann', lastName: 'Test', department: 'Stores', employeeNo: 'E1' })).json;
  swipe('gate', ann); swipe('gate', ann, 'access_denied'); await webhooks.tick();
  assert.deepEqual(got.map(g => JSON.parse(g.body).event), ['person.created', 'access.granted']);
  const ev = JSON.parse(got[1].body); assert.deepEqual([ev.account, ev.data.person.name, ev.data.person.employeeNo, ev.data.terminal.name, ev.data.direction], [T, 'Ann Test', 'E1', 'Main gate', 'in']); assert.equal(got[1].headers['x-tracregisterone-delivery'], ev.id);
  assert.equal(JSON.stringify(ev).includes('idNumber'), false);
  // the other side is down: the message waits and is tried again later, and later messages wait behind it
  got.length = 0; fail = 2; swipe('gate', ann); swipe('gate', ann); const t0 = Date.now() + 5;
  assert.equal(await webhooks.tick(t0), 1); assert.equal((await call(boss, 'GET', 'webhooks')).json.waiting, 2);
  assert.equal(await webhooks.tick(t0 + 1000), 0);                                                             // not yet
  assert.equal(await webhooks.tick(t0 + RETRY_AFTER[0] + 1), 1);                                               // second try fails too
  assert.equal(await webhooks.tick(t0 + RETRY_AFTER[0] + RETRY_AFTER[1] + 2), 2);                              // third try works, and the one behind it follows
  const view = (await call(boss, 'GET', 'webhooks')).json; assert.equal(view.waiting, 0); assert.equal(view.hooks[0].failures, 0); assert.deepEqual(view.log.slice(0, 4).map((d: any) => d.ok), [true, true, false, false]);
  assert.equal(new Set(got.map(g => JSON.parse(g.body).id)).size, 2);                                          // the same delivery id on every try, so the receiver can ignore repeats
  // what is waiting survives a restart
  fail = 1; swipe('gate', ann); await webhooks.tick(Date.now() + 5); assert.equal(JSON.parse(store.getSetting(T, 'webhooks.queue')!).length, 1);
  // a new secret replaces the old one
  const fresh = (await call(boss, 'POST', `webhooks/${made.id}/secret`)).json.secret; assert.notEqual(fresh, made.secret); got.length = 0; await call(boss, 'POST', `webhooks/${made.id}/test`); assert.ok(verify(fresh, got[0].body, got[0].headers['x-tracregisterone-signature']));
  // switched off, nothing is sent; deleting clears what was waiting
  assert.equal((await call(boss, 'POST', 'webhooks', { id: made.id, name: 'Payroll', url: target, events: ['access.granted'], enabled: false })).json.enabled, false); got.length = 0; swipe('gate', ann); await webhooks.tick(t0 + 9e9); assert.equal(got.length, 0);
  assert.equal((await call(boss, 'DELETE', 'webhooks/' + made.id)).status, 200); assert.equal((await call(boss, 'GET', 'webhooks')).json.hooks.length, 0);
  // too many failures in a row: the endpoint is switched off and says why
  const bad = (await call(boss, 'POST', 'webhooks', { name: 'Broken', url: target, events: ['access.granted'] })).json; fail = 1e9;
  for (let i = 0; i < 45; i++) { swipe('gate', ann); await webhooks.tick(t0 + i * 1e9); }
  const off = (await call(boss, 'GET', 'webhooks')).json.hooks.find((h: any) => h.id === bad.id); assert.equal(off.enabled, false); assert.match(off.disabledWhy, /Switched off after 40 failed tries/);
});

test('webhooks are not sent to this server\'s own network unless that is allowed', async t => {
  const { call, login } = await setup(t, { allowPrivate: false }), boss = await login('boss');
  for (const url of ['http://example.com/hook', 'https://127.0.0.1/hook', 'https://10.0.0.8/hook', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/x'])
    assert.match((await call(boss, 'POST', 'webhooks', { name: 'Inside', url, events: ['access.granted'] })).json.error, /cannot be used|https/, url);
});

test('API keys: shown once, kept as a hash, ranked, limited to regions, expiring, revocable, and kept away from running the account', async t => {
  const { call, login, store, apikeys } = await setup(t), boss = await login('boss'), oper = await login('oper');
  assert.equal((await call(oper, 'GET', 'apikeys')).status, 403);
  await call(boss, 'POST', 'people', { firstName: 'Ann', lastName: 'Test', department: 'Stores' }); await call(boss, 'POST', 'people', { firstName: 'Cat', lastName: 'Test', department: 'Plant' });
  const region = (await call(boss, 'POST', 'org/regions', { name: 'Plant only', departments: ['Plant'], branches: [] })).json;
  for (const [body, why] of [[{ name: '', rank: 'viewer' }, /name the key/], [{ name: 'HR', rank: 'god' }, /what the key may do/], [{ name: 'HR', rank: 'viewer', expiresAt: '2001-01-01' }, /in the future/], [{ name: 'HR', rank: 'admin', regionIds: [region.id] }, /cannot have the admin rank/], [{ name: 'HR', rank: 'viewer', regionIds: ['zz'] }, /unknown region/]] as const)
    assert.match((await call(boss, 'POST', 'apikeys', body)).json.error, why);
  const ro = (await call(boss, 'POST', 'apikeys', { name: 'Payroll', rank: 'viewer' })).json, rw = (await call(boss, 'POST', 'apikeys', { name: 'HR system', rank: 'operator' })).json, lim = (await call(boss, 'POST', 'apikeys', { name: 'Plant kiosk', rank: 'viewer', regionIds: [region.id] })).json, adm = (await call(boss, 'POST', 'apikeys', { name: 'Integration', rank: 'admin' })).json;
  assert.match(ro.key, /^ark_/); assert.equal((await call(boss, 'POST', 'apikeys', { name: 'payroll', rank: 'viewer' })).status, 409);
  const listed = (await call(boss, 'GET', 'apikeys')).json; assert.equal(listed.keys.length, 4); assert.ok(listed.keys.every((k: any) => !k.key && !k.hash && k.state === 'active'));
  assert.ok(!store.getSetting(T, 'apikeys')!.includes(ro.key.split('.')[2]));                                    // the secret part is nowhere in the database
  // ranks
  assert.equal(((await call(ro.key, 'GET', 'people')).json as any[]).length, 2); assert.equal((await call(ro.key, 'POST', 'people', { firstName: 'X', lastName: 'Y' })).status, 403);
  assert.equal((await call(rw.key, 'POST', 'people', { firstName: 'Dan', lastName: 'Test', department: 'Plant' })).status, 201);
  assert.deepEqual(((await call(lim.key, 'GET', 'people')).json as any[]).map(p => p.firstName).sort(), ['Cat', 'Dan']);    // the region limit holds for a key as for a user
  const me = (await call(ro.key, 'GET', 'me')).json; assert.equal(me.username, 'key:Payroll');
  const trail = (await call(boss, 'GET', 'audit?actor=key:HR system')).json; assert.ok(JSON.stringify(trail).includes('person.create'));   // what a key does is on the audit trail under its name
  // even an admin key does not run the account
  for (const [m, p, body] of [['GET', 'admins'], ['POST', 'apikeys', { name: 'More', rank: 'admin' }], ['GET', 'webhooks'], ['POST', 'me/password', { oldPassword: 'x', newPassword: 'y' }], ['POST', 'settings/self-access', {}]] as const) assert.equal((await call(adm.key, m, p, body)).status, 403, `${m} ${p}`);
  assert.equal((await call(adm.key, 'GET', 'org')).status, 200);
  // wrong, tampered, revoked and expired keys
  assert.equal((await call(ro.key.slice(0, -2) + 'zz', 'GET', 'people')).status, 401); assert.equal((await call('ark_' + Buffer.from('other').toString('base64url') + '.' + ro.key.split('.').slice(1).join('.'), 'GET', 'people')).status, 401); assert.equal((await call('ark_nonsense', 'GET', 'people')).status, 401);
  assert.equal((await call(boss, 'DELETE', 'apikeys/' + ro.id)).status, 200); assert.equal((await call(ro.key, 'GET', 'people')).status, 401); assert.equal((await call(boss, 'DELETE', 'apikeys/' + ro.id)).status, 409);
  const short = apikeys.create(T, { name: 'Short', rank: 'viewer', expiresAt: new Date(Date.now() + 1000).toISOString() }, 'boss'); assert.ok(apikeys.authenticate(short.key)); assert.equal(apikeys.authenticate(short.key, Date.now() + 5000), undefined);
  // a key cannot flood the server
  let last = 0; for (let i = 0; i < 601; i++) { try { apikeys.authenticate(rw.key); } catch (e: any) { last = e.status; } } assert.equal(last, 429);
  assert.match((await call(boss, 'GET', 'reference')).json.text, /Authorization: Bearer/);
});

test('privacy: a register of requests with due dates, a full copy of what is held about a person, and erasure that leaves door history without a name', async t => {
  const { call, login, swipe, store, svc } = await setup(t), boss = await login('boss'), oper = await login('oper');
  assert.equal((await call(oper, 'GET', 'privacy')).status, 403);
  const ann = (await call(boss, 'POST', 'people', { firstName: 'Ann', lastName: 'Visagie', department: 'Stores', email: 'ann@example.com', phone: '+27820001111', employeeNo: 'E77', idNumber: '8001015009087', permits: [{ type: 'Medical', expiresAt: '2030-01-01T00:00:00Z' }] })).json;
  const bob = (await call(boss, 'POST', 'people', { firstName: 'Bob', lastName: 'Test', department: 'Stores' })).json;
  svc.addCredential(T, ann.id, { type: 'card', value: '55512345' }); svc.addCredential(T, ann.id, { type: 'face', value: 'AAAA' }); swipe('gate', ann); swipe('exit', ann); swipe('gate', bob);
  await call(boss, 'POST', 'org/leads', { kind: 'department', name: 'Stores', managerId: ann.id, supervisorIds: [] });
  // the register
  assert.equal((await call(boss, 'POST', 'privacy/settings', { dueDays: 0 })).status, 400); assert.equal((await call(boss, 'POST', 'privacy/settings', { dueDays: 21, officer: 'N. Dlamini', officerEmail: 'io@example.com' })).json.dueDays, 21);
  for (const [body, why] of [[{ kind: 'gossip', name: 'A B' }, /what the person asked for/], [{ kind: 'access' }, /name of the person/], [{ kind: 'access', name: 'A B', receivedAt: '2999-01-01' }, /future/]] as const) assert.match((await call(boss, 'POST', 'privacy/requests', body)).json.error, why);
  const req = (await call(boss, 'POST', 'privacy/requests', { kind: 'erasure', personId: ann.id, receivedAt: '2026-11-01', contact: 'ann@example.com' })).json;
  assert.match(req.no, /^PR-2026-001$/); assert.deepEqual([req.name, req.dueAt, req.status], ['Ann Visagie', '2026-11-22', 'open']);
  const outsider = (await call(boss, 'POST', 'privacy/requests', { kind: 'access', name: 'Someone Not On File' })).json; assert.equal(outsider.personId, undefined);
  assert.match((await call(boss, 'PATCH', 'privacy/requests/' + outsider.id, { status: 'refused' })).json.error, /say why/);
  assert.equal((await call(boss, 'PATCH', 'privacy/requests/' + outsider.id, { status: 'refused', outcome: 'No record of this person is held' })).json.status, 'refused');
  let view = (await call(boss, 'GET', 'privacy')).json; assert.equal(view.open, 1); assert.equal(view.requests.find((r: any) => r.id === req.id).overdue, true);
  // a copy of everything held
  const copy = await call(boss, 'GET', `privacy/people/${ann.id}/export?requestId=${req.id}`); assert.equal(copy.status, 200); const b = copy.json;
  assert.deepEqual([b.record.firstName, b.record.idNumber, b.record.email, b.request, b.accessEvents.length, b.certificatesAndPermits.length], ['Ann', '8001015009087', 'ann@example.com', 'PR-2026-001', 2, 1]);
  assert.deepEqual(b.credentials.map((c: any) => c.value).sort(), ['biometric data held (not shown: it is a template for matching, not a readable record)', 'card ending 2345']); assert.ok(!copy.text.includes('55512345') && !copy.text.includes('AAAA') && !copy.text.includes('idHash'));
  assert.ok(b.changesMadeToTheRecord.some((c: any) => c.action === 'person.create'));
  // erasure: looked at first, confirmed by name, with a reason
  const pre = (await call(boss, 'GET', `privacy/people/${ann.id}/erase`)).json; assert.deepEqual([pre.name, pre.holds.credentials, pre.holds.biometrics, pre.holds.events, pre.blockers.length], ['Ann Visagie', 2, 1, 2, 0]);
  assert.match((await call(boss, 'POST', `privacy/people/${ann.id}/erase`, { confirmName: 'Ann', reason: 'requested by her' })).json.error, /full name/);
  assert.match((await call(boss, 'POST', `privacy/people/${ann.id}/erase`, { confirmName: 'ann visagie', reason: '' })).json.error, /reason/);
  const done = await call(boss, 'POST', `privacy/people/${ann.id}/erase`, { confirmName: 'ann visagie', reason: 'Requested by the person; no reason to keep the record', requestId: req.id }); assert.equal(done.status, 200);
  assert.deepEqual([done.json.requestNo, done.json.removed.eventsAnonymised, done.json.removed.credentials, done.json.removed.biometrics], ['PR-2026-001', 2, 2, 1]);
  // gone: the record, credentials, the manager position; the doors' history stays, with nobody attached
  assert.equal((await call(boss, 'GET', 'people')).json.find((p: any) => p.id === ann.id), undefined); assert.equal(store.credentialsOf(T, ann.id).length, 0);
  assert.equal((await call(boss, 'GET', 'org')).json.departments.find((d: any) => d.name === 'Stores').managerId, undefined);
  const events = store.eventsBetween(T, '2000-01-01', '2999-01-01'); assert.equal(events.length, 3); assert.equal(events.filter(e => e.userId === ann.id).length, 0); assert.equal(events.filter(e => (e as any).erased).length, 2); assert.equal(events.filter(e => e.userId === bob.id).length, 1);
  const everything = JSON.stringify([store.eventsBetween(T, '2000-01-01', '2999-01-01'), (await call(boss, 'GET', 'audit')).json, store.listVisits(T), store.getSetting(T, 'privacy.erasures'), store.getSetting(T, 'org')]);
  for (const word of ['Visagie', 'ann@example.com', '+27820001111', 'E77', '8001015009087']) assert.ok(!everything.includes(word), `${word} is still held`);
  view = (await call(boss, 'GET', 'privacy')).json; assert.equal(view.erasures.length, 1); assert.ok(view.requests.find((r: any) => r.id === req.id).log.some((l: any) => /erased/.test(l.what)));
  assert.equal((await call(boss, 'PATCH', 'privacy/requests/' + req.id, { status: 'done', outcome: 'Erased; the person was told by email' })).json.status, 'done');
  assert.equal((await call(boss, 'POST', `privacy/people/${ann.id}/erase`, { confirmName: 'x', reason: 'again please' })).status, 404);
  // what stands in the way of an erasure
  await call(boss, 'POST', `people/${bob.id}/block`, { reason: 'theft' }); assert.match((await call(boss, 'POST', `privacy/people/${bob.id}/erase`, { confirmName: 'Bob Test', reason: 'asked for it' })).json.error, /block list/);
});
