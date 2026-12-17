import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService, HttpError } from '../src/service.ts';
import { VisitService } from '../src/visits.ts';
import { PreRegService } from '../src/prereg.ts';
import { AuthService } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', KEY = 'test-secret-key-0123456789', H = 3_600_000, NOW = Date.parse('2026-12-17T06:00:00Z'), PW = 'Correct-Horse-Battery-9';
function setup() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } }, svc = new AccessService(store, host as any, [1]);
  const visits = new VisitService(svc, KEY), pr = new PreRegService(svc, KEY), sent: { to: string; subject: string; text: string }[] = [];
  visits.gate = (t, v) => pr.blocks(t, v); pr.baseUrl = 'https://access.example.com'; pr.mail = async (_t, to, subject, text) => { sent.push({ to, subject, text }); };
  const mailed: Promise<string>[] = []; visits.onInvite = (t, v, email) => { mailed.push(pr.invited(t, v, email)); };
  visits.setVisitorGroup(T, svc.saveGroup(T, { name: 'Visitors', areaIds: ['lobby'] }).id);
  const hana = svc.savePerson(T, { firstName: 'Hana', lastName: 'Host', email: 'hana@corp.example', canHost: true });
  const book = (extra: any = {}) => visits.invite(T, { firstName: 'Peter', lastName: 'Jones', email: 'peter@other.example', hostPersonId: hana.id, purpose: 'Project meeting', expectedFrom: new Date(NOW + 2 * H).toISOString(), expectedTo: new Date(NOW + 4 * H).toISOString(), ...extra }, 'rec', NOW).visit;
  const fails = (f: () => unknown, status: number, like: RegExp) => assert.throws(f, (e: any) => e instanceof HttpError && e.status === status && like.test(e.message));
  return { store, svc, visits, pr, sent, mailed, hana, book, fails };
}

test('a visitor pre-registers from their link: details, terms and conditions, and the induction, as the client set them', async () => {
  const { store, visits, pr, sent, mailed, book, fails } = setup();
  // the client's settings: what is asked, the two texts, and that check-in waits for it
  fails(() => pr.setSettings(T, { terms: { enabled: true } }), 400, /type the terms and conditions/);
  fails(() => pr.setSettings(T, { induction: { enabled: true, url: 'http://insecure.example/video' } }), 400, /must start with https/);
  fails(() => pr.setSettings(T, { phone: 'sometimes' }), 400, /not asked, optional or required/);
  pr.setSettings(T, { enabled: true, required: true, phone: 'required', company: 'optional', vehicle: 'required', terms: { enabled: true, title: 'Conditions of entry', text: 'No photographs.\nWear your visitor badge.' }, induction: { enabled: true, text: 'Assembly point: main gate.', url: 'https://videos.example.com/induction' } });
  const v = book(); assert.equal(await mailed[0], 'sent');
  assert.deepEqual([sent[0].to, /register before you arrive/.test(sent[0].subject), /check your details, accept the conditions of entry, complete the site induction/.test(sent[0].text), /cannot be checked in at reception until this is done/.test(sent[0].text)], ['peter@other.example', true, true, true]);
  const link = /https:\/\/access\.example\.com\/prereg#(\S+)/.exec(sent[0].text)![1]; assert.equal(link, pr.token(T, v.id));
  // what the page is given: the visitor's own first name, the host, the time and the client's texts. Nothing else
  const page = pr.view(link, NOW);
  assert.deepEqual([page.state, page.firstName, page.host, page.ask, page.terms, page.induction], ['open', 'Peter', 'Hana Host', { phone: 'required', company: 'optional', vehicle: 'required' }, { title: 'Conditions of entry', text: 'No photographs.\nWear your visitor badge.' }, { title: 'Site induction', text: 'Assembly point: main gate.', sections: [], url: 'https://videos.example.com/induction', questions: [], need: 0 }]);
  assert.ok(!JSON.stringify(page).includes('hana@') && !JSON.stringify(page).includes('other.example'));
  // reception cannot check in someone who has not done it
  fails(() => visits.checkIn(T, v.id, {}, 'rec', NOW + 2 * H), 409, /Peter Jones has not pre-registered yet/); assert.equal(store.getVisit(T, v.id).status, 'invited', 'the visit stays open');
  // each thing that is required is asked for by name
  fails(() => pr.submit(link, { company: 'Other Ltd' }, NOW), 400, /give your mobile number/);
  fails(() => pr.submit(link, { phone: 'call me' }, NOW), 400, /mobile number does not look right/);
  fails(() => pr.submit(link, { phone: '082 555 0142' }, NOW), 400, /give your vehicle registration/);
  fails(() => pr.submit(link, { phone: '082 555 0142', vehicle: 'CA 123-456' }, NOW), 400, /read and accept: Conditions of entry/);
  fails(() => pr.submit(link, { phone: '082 555 0142', vehicle: 'CA 123-456', acceptTerms: true }, NOW), 400, /read and confirm: Site induction/);
  const done = pr.submit(link, { phone: '082 555 0142', vehicle: 'CA 123-456', acceptTerms: true, acceptInduction: true }, NOW + 60_000); assert.equal(done.ok, true);
  const saved = store.getVisit(T, v.id), person = store.getPerson(T, saved.personId)!;
  assert.deepEqual([saved.prereg.at, saved.prereg.termsAt, saved.prereg.inductionAt, saved.prereg.vehicle, saved.prereg.qr, person.phone], [done.at, done.at, done.at, 'CA 123-456', undefined, '082 555 0142']);
  assert.equal(pr.view(link, NOW + 2 * 60_000).state, 'done'); assert.equal(visits.checkIn(T, v.id, {}, 'rec', NOW + 2 * H).status, 'checked_in');
  // the link is the key: a changed one opens nothing, and it stops when the visit is over or cancelled
  const cut = link.lastIndexOf('.') + 1, forged = link.slice(0, cut) + (link[cut] === 'A' ? 'B' : 'A') + link.slice(cut + 1);   /* the first character of the signature, changed to one it is not: the last characters carry spare bits and can by chance read the same */
  fails(() => pr.view(forged, NOW), 404, /link is not valid/); fails(() => pr.view(pr.token('other', v.id), NOW), 404, /link is not valid/); fails(() => pr.view('', NOW), 404, /link is not valid/);
  fails(() => pr.submit(link, { phone: '082 555 0142', vehicle: 'X', acceptTerms: true, acceptInduction: true }, NOW + 3 * H), 409, /visit is over/);
  const c = book({ firstName: 'Mary', email: 'mary@other.example' }); visits.cancel(T, c.id, 'rec'); assert.equal(pr.view(pr.token(T, c.id), NOW).state, 'cancelled'); fails(() => pr.submit(pr.token(T, c.id), {}, NOW), 409, /has been cancelled/);
});

test('pre-registration is the client\'s choice: off, optional, without the texts, and without an address for links', async () => {
  const { visits, pr, sent, mailed, book, fails } = setup();
  // off: nothing is sent, the link does nothing, check-in is as it always was
  const v = book(); assert.equal(await mailed[0], 'off'); fails(() => pr.view(pr.token(T, v.id), NOW), 409, /not in use here/); assert.equal(visits.checkIn(T, v.id, {}, 'rec', NOW + 2 * H).status, 'checked_in');
  // on but not required, asking nothing and showing no texts: one press registers, and reception is not held up either way
  pr.setSettings(T, { enabled: true, required: false, phone: 'no', company: 'no', vehicle: 'no' });
  const w = book({ firstName: 'Mary', email: 'mary@other.example' }), page = pr.view(pr.token(T, w.id), NOW); assert.deepEqual([page.terms, page.induction, page.ask], [null, null, { phone: 'no', company: 'no', vehicle: 'no' }]);
  assert.equal(pr.blocks(T, w), undefined); assert.equal(pr.submit(pr.token(T, w.id), {}, NOW).ok, true);
  // the client can stop the email and hand the link over themselves; with no address for links there is nothing to email
  pr.setSettings(T, { emailLink: false }); book({ firstName: 'Ann', email: 'ann@other.example' }); assert.equal(await mailed.at(-1), 'off');
  pr.setSettings(T, { emailLink: true }); book({ firstName: 'Bob', email: undefined }); assert.equal(await mailed.at(-1), 'no email address');
  pr.baseUrl = undefined; book({ firstName: 'Cy', email: 'cy@other.example' }); assert.equal(await mailed.at(-1), 'no address for links');
  assert.equal(sent.length, 1); assert.match(sent[0].text, /makes check-in at reception quicker/);
});

test('through the API: the visitor needs no sign-in, only the link; settings are for administrators', async t => {
  const { store, svc, visits, pr, book } = setup(), auth = new AuthService(store); await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'frontdesk', PW, 'operator');
  const server = createApi(svc, { auth, visits, prereg: pr } as any); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, call = async (m: string, path: string, body?: any, tok?: string) => { const r = await fetch(base + '/api/' + path, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const login = async (u: string) => (await call('POST', 'login', { tenant: T, username: u, password: PW })).json.token as string, boss = await login('boss'), rec = await login('frontdesk');
  assert.equal((await call('POST', 'prereg/settings', { enabled: true }, rec)).status, 403); assert.equal((await call('POST', 'prereg/settings', { enabled: true, phone: 'required', terms: { enabled: true, text: 'Be safe.' } }, boss)).json.terms.text, 'Be safe.');
  // this test goes through the API, which reads the real clock: the visit is booked from now, not from the fixed date above
  const v = book({ expectedFrom: new Date(Date.now() + 2 * H).toISOString(), expectedTo: new Date(Date.now() + 4 * H).toISOString() }), links = await call('GET', 'prereg/links', undefined, rec); assert.deepEqual(links.json[v.id], { path: '/prereg#' + pr.token(T, v.id), done: null });
  const page = await fetch(base + '/prereg'); assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy')!, /script-src 'nonce-/); assert.match(await page.text(), /Register for your visit/);
  const tok = encodeURIComponent(pr.token(T, v.id));
  assert.deepEqual([(await call('GET', 'prereg/' + tok)).json.terms, (await call('GET', 'prereg/not.a.link')).status], [{ title: 'Terms and conditions of entry', text: 'Be safe.' }, 404]);
  assert.equal((await call('POST', 'prereg/' + tok, { phone: '0825550142' })).status, 400); assert.equal((await call('POST', 'prereg/' + tok, { phone: '0825550142', acceptTerms: true })).json.ok, true);
  assert.ok((await call('GET', 'prereg/links', undefined, rec)).json[v.id].done); assert.equal((await call('GET', 'prereg/settings')).status, 401, 'the settings are not open to the world');
});

test('an induction with parts and questions, valid for a time; the address and parking; and a QR code for the entrance', async () => {
  const { store, svc, visits, pr, sent, mailed, book, fails } = setup(); visits.cardFor = (t, v) => pr.cardFor(t, v); pr.checkIn = (t, id, now) => visits.checkIn(t, id, {}, 'pre-registration', now);
  const Q = [{ q: 'Where is the assembly point?', options: ['The canteen', 'The main gate', 'The car park'], correct: 1 }, { q: 'Who do you report an injury to?', options: ['Reception', 'Nobody'], correct: 0 }, { q: 'May you take photographs?', options: ['Yes', 'No'], correct: 1 }];
  fails(() => pr.setSettings(T, { induction: { questions: [{ q: 'One answer only?', options: ['Yes'], correct: 0 }] } }), 400, /question 1 needs 2 to 6 answers/);
  fails(() => pr.setSettings(T, { induction: { questions: [{ q: 'Which?', options: ['A', 'B'], correct: 5 }] } }), 400, /mark which answer is right/);
  fails(() => pr.setSettings(T, { induction: { questions: Q, passMark: 4 } }), 400, /pass mark is more than the number of questions/);
  fails(() => pr.setSettings(T, { arrival: { mapUrl: 'ftp://maps' } }), 400, /map link must start with https/); fails(() => pr.setSettings(T, { qr: 'always' }), 400, /the QR code: choose/);
  pr.setSettings(T, { enabled: true, phone: 'no', company: 'no', vehicle: 'required', qr: 'reception', arrival: { address: '12 Dock Road, Paarden Eiland', parking: 'Visitor bays 1 to 6, left of the gate.', mapUrl: 'https://maps.example.com/x' },
    induction: { enabled: true, sections: [{ heading: 'Emergencies', text: 'Assembly point: the main gate.' }, { heading: 'Rules', text: 'No photographs.' }], questions: Q, passMark: 2, validDays: 180 } });
  const v = book(), link = pr.token(T, v.id); store.saveVisit(T, { ...store.getVisit(T, v.id), place: 'Cape Town Boardroom, Head Office, Floor 1' }); await mailed[0];
  assert.match(sent[0].text, /Address: 12 Dock Road, Paarden Eiland\nParking: Visitor bays 1 to 6, left of the gate\.\nMap: https:\/\/maps\.example\.com\/x\n.*Once reception has checked you in, scan it at the entrance/);
  // the page gets the parts and the questions, never which answer is right; and where to come
  const page = pr.view(link, NOW); assert.deepEqual([page.induction!.sections.map(x => x.heading), page.induction!.questions.map(x => Object.keys(x)), page.induction!.need, page.arrival, page.qr], [['Emergencies', 'Rules'], [['q', 'options'], ['q', 'options'], ['q', 'options']], 2, { place: 'Cape Town Boardroom, Head Office, Floor 1', address: '12 Dock Road, Paarden Eiland', parking: 'Visitor bays 1 to 6, left of the gate.', mapUrl: 'https://maps.example.com/x' }, null]);
  assert.ok(!JSON.stringify(page).includes('"correct"'));
  // every question must be answered; too few right is turned back without saying which
  fails(() => pr.submit(link, { vehicle: 'CA 1', acceptInduction: true, answers: [1] }, NOW), 400, /answer every induction question/);
  fails(() => pr.submit(link, { vehicle: 'CA 1', acceptInduction: true, answers: [0, 1, 1] }, NOW), 400, /answered 1 of 3 correctly and need 2\. Please read the induction again/);
  assert.equal(pr.submit(link, { vehicle: 'CA 1', acceptInduction: true, answers: [1, 0, 0] }, NOW).ok, true);
  const saved = store.getVisit(T, v.id); assert.deepEqual([saved.prereg.score, /^\d{9}$/.test(saved.prereg.qr), saved.status], [2, true, 'invited']);
  // the QR code: shown once registered. With "reception", it works after check-in: the number becomes the visitor's card on the terminals
  let after = pr.view(link, NOW); assert.deepEqual([after.state, after.qr!.number, after.qr!.ready, after.qr!.how, /^<svg/.test(after.qr!.svg)], ['done', saved.prereg.qr, false, 'reception', true]);
  assert.deepEqual(store.credentialsOf(T, saved.personId).filter((c: any) => c.type === 'card'), []);
  visits.checkIn(T, v.id, {}, 'rec', NOW + 2 * H); assert.deepEqual(store.credentialsOf(T, saved.personId).filter((c: any) => c.type === 'card').map((c: any) => c.value), [saved.prereg.qr]);
  assert.equal(pr.view(link, NOW + 2 * H).qr!.ready, true);
  // the same visitor a month later: the induction still counts, so it is not asked again. After 180 days, or once the induction is reworded, it is
  const month = NOW + 30 * 24 * H, again = visits.invite(T, { firstName: 'Peter', lastName: 'Jones', email: 'Peter@Other.example', hostPersonId: store.getVisit(T, v.id).hostPersonId, purpose: 'Follow-up', expectedFrom: new Date(month + H).toISOString(), expectedTo: new Date(month + 3 * H).toISOString() }, 'rec', month).visit;
  const p2 = pr.view(pr.token(T, again.id), month); assert.deepEqual([p2.induction, p2.inductionHeld!.at, p2.inductionHeld!.until], [null, saved.prereg.at, new Date(Date.parse(saved.prereg.at) + 180 * 24 * H).toISOString()]);
  assert.equal(pr.submit(pr.token(T, again.id), { vehicle: 'CA 1' }, month).ok, true); assert.equal(store.getVisit(T, again.id).prereg.inductionFrom, saved.prereg.at);
  const late = NOW + 200 * 24 * H, third = visits.invite(T, { firstName: 'Peter', lastName: 'Jones', email: 'peter@other.example', hostPersonId: store.getVisit(T, v.id).hostPersonId, purpose: 'Audit', expectedFrom: new Date(late + H).toISOString(), expectedTo: new Date(late + 3 * H).toISOString() }, 'rec', late).visit;
  assert.ok(pr.view(pr.token(T, third.id), late).induction, 'after 180 days it is asked again');
  pr.setSettings(T, { induction: { sections: [{ heading: 'Emergencies', text: 'Assembly point: the NEW gate.' }] } });
  const fourth = visits.invite(T, { firstName: 'Peter', lastName: 'Jones', email: 'peter@other.example', hostPersonId: store.getVisit(T, v.id).hostPersonId, purpose: 'Review', expectedFrom: new Date(month + 5 * H).toISOString(), expectedTo: new Date(month + 6 * H).toISOString() }, 'rec', month).visit;
  assert.ok(pr.view(pr.token(T, fourth.id), month).induction, 'a reworded induction is done again');
});

test('QR entry without reception: a pre-registered visitor is checked in when the visit starts, and not before', () => {
  const { store, visits, pr, book } = setup(); visits.gate = (t, v) => pr.blocks(t, v); visits.cardFor = (t, v) => pr.cardFor(t, v); pr.checkIn = (t, id, now) => visits.checkIn(t, id, {}, 'pre-registration', now);
  pr.setSettings(T, { enabled: true, required: true, phone: 'no', company: 'no', vehicle: 'no', qr: 'self' });
  const v = book(), w = book({ firstName: 'Mary', email: 'mary@other.example' });   // both visits run from 08:00 to 10:00; it is 06:00
  pr.submit(pr.token(T, v.id), {}, NOW); pr.tick(T, NOW + H); assert.equal(store.getVisit(T, v.id).status, 'invited', 'an hour early: not yet');
  pr.tick(T, NOW + 2 * H); const got = store.getVisit(T, v.id); assert.deepEqual([got.status, store.credentialsOf(T, got.personId).some((c: any) => c.type === 'card' && c.value === got.prereg.qr), store.getPerson(T, got.personId)!.status], ['checked_in', true, 'active']);
  assert.equal(store.getVisit(T, w.id).status, 'invited', 'someone who has not pre-registered is not let in');
  // registering at the gate, after the visit has started, lets them in at once
  pr.submit(pr.token(T, w.id), {}, NOW + 2 * H + 60_000); assert.equal(store.getVisit(T, w.id).status, 'checked_in');
});
