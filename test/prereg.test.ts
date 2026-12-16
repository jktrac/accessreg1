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
  assert.deepEqual([page.state, page.firstName, page.host, page.ask, page.terms, page.induction], ['open', 'Peter', 'Hana Host', { phone: 'required', company: 'optional', vehicle: 'required' }, { title: 'Conditions of entry', text: 'No photographs.\nWear your visitor badge.' }, { title: 'Site induction', text: 'Assembly point: main gate.', url: 'https://videos.example.com/induction' }]);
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
  assert.deepEqual([saved.prereg, person.phone], [{ at: done.at, termsAt: done.at, inductionAt: done.at, vehicle: 'CA 123-456' }, '082 555 0142']);
  assert.equal(pr.view(link, NOW + 2 * 60_000).state, 'done'); assert.equal(visits.checkIn(T, v.id, {}, 'rec', NOW + 2 * H).status, 'checked_in');
  // the link is the key: a changed one opens nothing, and it stops when the visit is over or cancelled
  fails(() => pr.view(link.slice(0, -2) + 'xx', NOW), 404, /link is not valid/); fails(() => pr.view(pr.token('other', v.id), NOW), 404, /link is not valid/); fails(() => pr.view('', NOW), 404, /link is not valid/);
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
  const v = book(), links = await call('GET', 'prereg/links', undefined, rec); assert.deepEqual(links.json[v.id], { path: '/prereg#' + pr.token(T, v.id), done: null });
  const page = await fetch(base + '/prereg'); assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy')!, /script-src 'nonce-/); assert.match(await page.text(), /Register for your visit/);
  const tok = encodeURIComponent(pr.token(T, v.id));
  assert.deepEqual([(await call('GET', 'prereg/' + tok)).json.terms, (await call('GET', 'prereg/not.a.link')).status], [{ title: 'Terms and conditions of entry', text: 'Be safe.' }, 404]);
  assert.equal((await call('POST', 'prereg/' + tok, { phone: '0825550142' })).status, 400); assert.equal((await call('POST', 'prereg/' + tok, { phone: '0825550142', acceptTerms: true })).json.ok, true);
  assert.ok((await call('GET', 'prereg/links', undefined, rec)).json[v.id].done); assert.equal((await call('GET', 'prereg/settings')).status, 401, 'the settings are not open to the world');
});
