import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { SelfEnrolService } from '../src/selfenrol.ts';
import { VisitService } from '../src/visits.ts';
import { qrMatrix, qrSvg } from '../src/qr.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9';
const jpeg = (n = 20_000, fill = 7) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)]).toString('base64');

test('QR codes: the same modules as codes a scanner library read back, at four sizes', () => {
  const sum = (t: string) => { const m = qrMatrix(t); return [m.length, createHash('sha256').update(m.map(r => r.map(x => x ? 1 : 0).join('')).join('\n')).digest('hex').slice(0, 16)]; };
  assert.deepEqual(sum('hello world'), [21, '851bd1031e2539fc']);
  assert.deepEqual(sum('http://192.168.0.23:8090/enrol#dHJhY3RlY2g.s9k2a1.Zk3Qx9LmPq7RtUv2'), [37, '63700f85703d1622']);
  assert.deepEqual(sum('y'.repeat(120)), [45, 'f4007e005ff93ebf']);
  assert.deepEqual(sum('q'.repeat(213)), [57, '86d0337bea63245b']);
  assert.throws(() => qrMatrix('q'.repeat(214)), /too long/);
  const m = qrMatrix('x'); for (const [r, c] of [[0, 0], [0, 14], [14, 0]]) { assert.ok(m[r][c] && m[r + 6][c + 6] && m[r + 3][c + 3] && !m[r + 1][c + 1], 'finder pattern'); }
  assert.match(qrSvg('x'), /^<svg [^>]*viewBox="0 0 29 29"/);
});

test('self-enrolment: a changing QR code, a one-time code per person, and a selfie that becomes the face on the terminals', async t => {
  const store = new Store(':memory:', 'secret-key-for-self-enrol-tests'), sim = new SimulatorDriver({} as any), host = { async driverFor(d: any) { if (!sim.isConnected()) await sim.connect(d); return sim; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), se = new SelfEnrolService(svc), visits = new VisitService(svc, 'secret-key-for-self-enrol-tests'); se.visits = visits;
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { owner: true }); await auth.createAdmin(T, 'oper', PW, 'operator'); await auth.createAdmin(T, 'look', PW, 'viewer');
  const server = createApi(svc, { auth, selfenrol: se, visits, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (tok: string | undefined, m: string, p: string, body?: any) => { const r = await fetch(`${base}/api/${p}`, { method: m, headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => ({})) as any }; };
  const login = async (u: string) => (await call(undefined, 'POST', 'login', { tenant: T, username: u, password: PW })).json.token as string;
  const boss = await login('boss'), oper = await login('oper'), look = await login('look');
  svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'x', areaId: 'lobby' });
  const grp = svc.saveGroup(T, { name: 'Lobby', areaIds: ['lobby'] }); visits.setVisitorGroup(T, grp.id);
  const ann = (await call(boss, 'POST', 'people', { firstName: 'Ann', lastName: 'Test', accessGroupIds: [grp.id] })).json;
  const helen = svc.savePerson(T, { firstName: 'Helen', lastName: 'Host', email: 'helen@example.co.za', canHost: true });
  const start = Date.now() + 60 * 60_000, iso = (ms: number) => new Date(ms).toISOString();   // a meeting in an hour, for two hours
  const vis = visits.invite(T, { firstName: 'Vusi', lastName: 'Guest', hostPersonId: helen.id, purpose: 'Meeting', expectedFrom: iso(start), expectedTo: iso(start + 2 * 3_600_000) }, 'boss').visit;

  // off until an admin switches it on
  assert.match((await call(boss, 'GET', 'selfenrol/qr')).json.error, /switched off/); assert.match((await call(oper, 'POST', `people/${ann.id}/enrol-code`)).json.error, /switched off/);
  assert.equal((await call(oper, 'POST', 'selfenrol/settings', { enabled: true, rotateSeconds: 300, codeHours: 72 })).status, 403);
  for (const bad of [{ enabled: true, rotateSeconds: 5, codeHours: 72 }, { enabled: true, rotateSeconds: 300, codeHours: 0 }, { enabled: true, rotateSeconds: 300, codeHours: 2, visitorEarlyMinutes: -1 }]) assert.equal((await call(boss, 'POST', 'selfenrol/settings', bad)).status, 400);
  assert.deepEqual((await call(boss, 'POST', 'selfenrol/settings', { enabled: true, rotateSeconds: 60, codeHours: 2 })).json, { enabled: true, rotateSeconds: 60, codeHours: 2, visitorEarlyMinutes: 15 }, 'visitors: 15 minutes before, unless the customer sets another');

  // the QR code for the reception screen: a link to the phone page, changing with time, and only this server can make one
  const qr = (await call(look, 'GET', 'selfenrol/qr')).json; assert.match(qr.link, new RegExp(`^${base}/enrol#`)); assert.match(qr.svg, /^<svg /); assert.ok(qr.changesIn > 0 && qr.changesIn <= 60);
  const now = Math.floor(Date.now() / 600_000) * 600_000, t0 = se.token(T, now).token;   /* the start of a code's life: taken at any moment, 61 seconds on is now and then two codes later, and the check below fails once in a while */ assert.notEqual(se.token(T, now + 61_000).token, t0);
  const page = await fetch(`${base}/enrol`); assert.equal(page.status, 200); assert.match(await page.text(), /Enrol your face/); assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'nonce-/);

  // a code for a person: shown once, kept as a hash, a new one replaces the old
  assert.equal((await call(look, 'POST', `people/${ann.id}/enrol-code`)).status, 403);
  const first = (await call(oper, 'POST', `people/${ann.id}/enrol-code`)).json, second = (await call(oper, 'POST', `people/${ann.id}/enrol-code`)).json;
  assert.match(second.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/); assert.equal(second.name, 'Ann Test'); assert.ok(!store.getSetting(T, 'selfenrol.codes')!.includes(second.code.replace('-', '')));
  const token = (await call(boss, 'GET', 'selfenrol/qr')).json.token;

  // on the phone, with no sign-in: the code is checked first
  assert.equal((await call(undefined, 'POST', 'enrol/check', { token, code: first.code })).status, 403, 'the replaced code no longer works');
  assert.equal((await call(undefined, 'POST', 'enrol/check', { token, code: 'AAAA-AAAA' })).status, 403);
  assert.equal((await call(undefined, 'POST', 'enrol/check', { token: 'nonsense', code: second.code })).status, 410);
  assert.equal((await call(undefined, 'POST', 'enrol/check', { token: token.slice(0, -3) + 'abc', code: second.code })).status, 410, 'a made-up QR code');
  assert.throws(() => se.check(t0, second.code, now + 3 * 60_000), /out of date/, 'a photo of the QR code taken earlier does not work later');
  assert.deepEqual(se.check(t0, second.code, now + 61_000), { firstName: 'Ann', hasFace: false }, 'the code before the current one is still accepted');
  assert.deepEqual((await call(undefined, 'POST', 'enrol/check', { token, code: second.code.toLowerCase().replace('-', ' ') })).json, { firstName: 'Ann', hasFace: false });

  // the selfie
  assert.match((await call(undefined, 'POST', 'enrol/photo', { token, code: second.code, photo: Buffer.from('not a picture at all').toString('base64') })).json.error, /did not arrive properly/);
  assert.equal((await call(undefined, 'POST', 'enrol/photo', { token, code: second.code, photo: jpeg(710_000) })).status, 413);
  const done = await call(undefined, 'POST', 'enrol/photo', { token, code: second.code, photo: 'data:image/jpeg;base64,' + jpeg() }); assert.deepEqual(done.json, { firstName: 'Ann', visitor: false, checkedIn: false });
  let faces = store.credentialsOf(T, ann.id).filter(c => c.type === 'face' && !c.revokedAt); assert.equal(faces.length, 1); assert.equal(faces[0].value, jpeg());
  // the selfie is also the photo on the person's record, kept apart from the record and sealed
  const rec = store.getPerson(T, ann.id)!; assert.ok(rec.photoAt); assert.ok(JSON.stringify((await call(look, 'GET', 'people')).json).includes(rec.photoAt!), 'the people list says there is a photo'); assert.ok(!JSON.stringify(rec).includes(jpeg().slice(0, 60)), 'the picture is not in the record itself');
  assert.equal((await call(look, 'GET', `people/${ann.id}/photo`)).json.photo, jpeg()); assert.ok(!store.getSetting(T, 'photo.' + ann.id)!.includes(jpeg().slice(0, 60)), 'sealed in the database');
  await svc.engine.runOnce();
  assert.ok((await sim.listUsers()).some(u => u.userId === ann.id), 'the person is sent to the terminal');
  assert.equal((await call(undefined, 'POST', 'enrol/photo', { token, code: second.code, photo: jpeg() })).status, 403, 'a code works once');
  const trail = JSON.stringify((await call(boss, 'GET', 'audit')).json); assert.ok(trail.includes('selfenrol.done') && trail.includes('selfenrol.issue')); assert.ok(!trail.includes(second.code.replace('-', '')));

  // enrolling again replaces the photo; a visitor is told they still have to be checked in
  const third = (await call(oper, 'POST', `people/${ann.id}/enrol-code`)).json; assert.equal((await call(undefined, 'POST', 'enrol/check', { token, code: third.code })).json.hasFace, true);
  await call(undefined, 'POST', 'enrol/photo', { token, code: third.code, photo: jpeg(20_000, 9) });
  faces = store.credentialsOf(T, ann.id).filter(c => c.type === 'face' && !c.revokedAt); assert.equal(faces.length, 1); assert.equal(faces[0].value, jpeg(20_000, 9));

  // a visitor: not before the set number of minutes ahead of the meeting; then the selfie checks them in, so the terminals let them in
  const vc = (await call(oper, 'POST', `people/${vis.personId}/enrol-code`)).json;
  const early = await call(undefined, 'POST', 'enrol/check', { token, code: vc.code }); assert.equal(early.status, 425); assert.match(early.json.error, /You are early\. Your visit starts at \d\d:\d\d\. You can take your photo from \d\d:\d\d, 15 minutes before/);
  assert.equal((await call(undefined, 'POST', 'enrol/photo', { token, code: vc.code, photo: jpeg() })).status, 425, 'the photo is refused too, not only the first step');
  assert.equal(store.credentialsOf(T, vis.personId!).filter(c => c.type === 'face').length, 0); assert.equal(store.getPerson(T, vis.personId!)!.status, 'inactive');
  const onGate = (id: string) => (sim as any).users.get(id) as { blocked?: boolean; templates: any[]; validFrom?: string } | undefined;
  await svc.engine.runOnce(); assert.ok(onGate(vis.personId!)?.blocked !== false, 'the terminal does not let them in while it is too early');
  const at = (ms: number) => ({ now: ms, token: se.token(T, ms).token });
  let w = at(start - 16 * 60_000); assert.throws(() => se.check(w.token, vc.code, w.now), /You are early/, '16 minutes before');
  w = at(start - 14 * 60_000); assert.deepEqual(se.check(w.token, vc.code, w.now), { firstName: 'Vusi', hasFace: false }, '14 minutes before');
  assert.deepEqual(se.enrol(w.token, vc.code, jpeg(), w.now), { firstName: 'Vusi', visitor: true, checkedIn: true, host: 'Helen Host' });
  assert.equal(store.getVisit(T, vis.id).status, 'checked_in'); assert.equal(store.getPerson(T, vis.personId!)!.status, 'active'); assert.equal(store.credentialsOf(T, vis.personId!).filter(c => c.type === 'face' && !c.revokedAt).length, 1);
  await svc.engine.runOnce(); const g = onGate(vis.personId!)!; assert.equal(g.blocked, false, 'the terminal lets the visitor in');
  assert.ok(Date.parse(store.getPerson(T, vis.personId!)!.activeFrom!) <= w.now, 'from now, not from the booked time');
  // the customer's own setting: 45 minutes before
  await call(boss, 'POST', 'selfenrol/settings', { enabled: true, rotateSeconds: 60, codeHours: 2, visitorEarlyMinutes: 45 });
  const v2 = visits.invite(T, { firstName: 'Zola', lastName: 'Second', hostPersonId: helen.id, purpose: 'Meeting', expectedFrom: iso(start), expectedTo: iso(start + 3_600_000) }, 'boss').visit, c2 = se.issue(T, v2.personId!, 'oper').code;
  w = at(start - 50 * 60_000); assert.throws(() => se.check(w.token, c2, w.now), /45 minutes before/);
  w = at(start - 40 * 60_000); assert.equal(se.enrol(w.token, c2, jpeg(), w.now).checkedIn, true, 'earlier than the usual reception allowance, because the customer said so');
  // after the visit, and a visitor nobody booked
  const v3 = visits.invite(T, { firstName: 'Late', lastName: 'Comer', hostPersonId: helen.id, purpose: 'Meeting', expectedFrom: iso(start), expectedTo: iso(start + 3_600_000) }, 'boss').visit, c3 = se.issue(T, v3.personId!, 'oper', start).code;
  w = at(start + 2 * 3_600_000 - 60_000); assert.throws(() => se.check(w.token, c3, w.now), /time for your visit has passed/);
  const loose = svc.savePerson(T, { firstName: 'No', lastName: 'Visit', kind: 'visitor' }), c4 = se.issue(T, loose.id, 'oper').code; assert.throws(() => se.check(token, c4), /no visit booked/);

  // codes run out, can be withdrawn, and are listed without the code itself
  const bob = (await call(boss, 'POST', 'people', { firstName: 'Bob', lastName: 'Test' })).json, bc = se.issue(T, bob.id, 'oper', now);
  assert.throws(() => se.check(se.token(T, now + 3 * 3_600_000).token, bc.code, now + 3 * 3_600_000), /not right/, 'after its two hours');
  const wc = (await call(oper, 'POST', `people/${bob.id}/enrol-code`)).json; assert.equal((await call(oper, 'DELETE', `people/${bob.id}/enrol-code`)).status, 200); assert.equal((await call(undefined, 'POST', 'enrol/check', { token, code: wc.code })).status, 403);
  const list = (await call(boss, 'GET', 'selfenrol')).json; assert.deepEqual(list.codes.map((c: any) => [c.name, c.state]).sort(), [['Ann Test', 'used'], ['Ann Test', 'used'], ['Vusi Guest', 'used'], ['Zola Second', 'used'], ['Late Comer', 'waiting'], ['No Visit', 'waiting']].sort()); assert.ok(!JSON.stringify(list).includes(third.code.replace('-', '')));
  await call(boss, 'POST', `people/${bob.id}/block`, { reason: 'test' }); assert.match((await call(oper, 'POST', `people/${bob.id}/enrol-code`)).json.error, /block list/);

  // the photo on file, set by hand: a JPEG only, by those who may edit people; saving the person keeps it; removing it leaves the face for the terminals
  assert.equal((await call(look, 'POST', `people/${bob.id}/photo`, { photo: jpeg(3000) })).status, 403);
  assert.equal((await call(oper, 'POST', `people/${bob.id}/photo`, { photo: Buffer.from('x'.repeat(3000)).toString('base64') })).status, 400);
  assert.ok((await call(oper, 'POST', `people/${bob.id}/photo`, { photo: jpeg(3000) })).json.photoAt);
  assert.equal((await call(boss, 'PATCH', `people/${ann.id}`, { lastName: 'Renamed', photoAt: null })).status, 200); assert.ok(store.getPerson(T, ann.id)!.photoAt, 'saving the person keeps the photo'); assert.equal((await call(look, 'GET', `people/${bob.id}/photo`)).json.photo, jpeg(3000));
  assert.equal((await call(oper, 'DELETE', `people/${bob.id}/photo`)).status, 200); assert.equal((await call(look, 'GET', `people/${bob.id}/photo`)).json.photo, null); assert.equal(store.getSetting(T, 'photo.' + bob.id), undefined);
  await call(oper, 'DELETE', `people/${ann.id}/photo`); assert.equal(store.credentialsOf(T, ann.id).filter(c => c.type === 'face' && !c.revokedAt).length, 1);

  // switched off: the page's calls and the QR code stop at once
  await call(boss, 'POST', 'selfenrol/settings', { enabled: false, rotateSeconds: 60, codeHours: 2 });
  assert.equal((await call(undefined, 'POST', 'enrol/check', { token, code: third.code })).status, 410);
});
