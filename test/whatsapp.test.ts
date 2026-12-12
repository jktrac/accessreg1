import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { VisitService } from '../src/visits.ts';
import { LicenceService } from '../src/licence.ts';
import { WhatsAppService, WA_TEMPLATES, waNumber } from '../src/whatsapp.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9', H = 3_600_000, TOKEN = 'EAAG-test-token-0123456789abcdef';
function world(platform?: string) {
  const store = new Store(':memory:', 'a-secret-key-of-enough-length-123'), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), visits = new VisitService(svc, 'a-secret-for-visits-123');
  const calls: { url: string; token: string; body: any }[] = []; let answer: (n: number) => { status: number; json: any } | Error = n => ({ status: 200, json: { messaging_product: 'whatsapp', contacts: [{ input: 'x', wa_id: 'x' }], messages: [{ id: 'wamid.' + n }] } });
  const wa = new WhatsAppService(store, { platformTenant: platform, post: async (url, token, body) => { calls.push({ url, token, body }); const a = answer(calls.length); if (a instanceof Error) throw a; return a; } });
  visits.whatsapp = (t, h, kind, params, now) => wa.hostNotice(t, h, kind, params, now); (store as any).queueEmail = () => {};
  return { store, svc, visits, wa, calls, setAnswer: (f: typeof answer) => { answer = f; } };
}
const sender = { phoneNumberId: '106540352242922', token: TOKEN };

test('whatsapp: numbers, templates that Meta will accept, and a sender whose token is never shown', () => {
  assert.deepEqual(['082 555 0101', '+27 82 555 0101', '0027825550101', '27825550101', '(082) 555-0101', '+1 415 555 2671', '+82 10-1234-5678'].map(n => waNumber(n, '27')), ['27825550101', '27825550101', '27825550101', '27825550101', '27825550101', '14155552671', '821012345678']);
  assert.deepEqual(['', undefined, '12345', 'ann_k', '@ann', '0', '+0825550101', '1'.repeat(20)].map(n => waNumber(n as any, '27')), Array(8).fill(undefined));
  for (const [k, t] of Object.entries(WA_TEMPLATES)) {
    assert.ok(!/^\s*\{\{/.test(t.text) && !/\}\}\s*$/.test(t.text), k + ': may not start or end with a changing part');
    assert.ok(!/\}\}\s*\{\{/.test(t.text) && !/[\n\t]| {4,}/.test(t.text), k + ': no two changing parts side by side, no line breaks');
    assert.deepEqual((t.text.match(/\{\{\d\}\}/g) ?? []), t.params.map((_p, i) => `{{${i + 1}}}`), k + ': parts numbered in order'); assert.match(t.name, /^[a-z0-9_]+$/);
  }
  const { wa, store } = world();
  for (const [bad, why] of [[{ phoneNumberId: '+27 82 555 0101', token: TOKEN }, /phone number ID/], [{ phoneNumberId: '1065403', token: 'short' }, /access token/], [{ ...sender, apiVersion: 'latest' }, /API version/], [{ ...sender, language: 'English' }, /language/], [{ ...sender, countryCode: '0' }, /country code/], [{ ...sender, templates: { arrived: 'Visitor Arrived!' } }, /template names/]] as const) assert.throws(() => wa.setSender(T, bad, 'boss'), why);
  const shown = wa.setSender(T, { ...sender, countryCode: '+27' }, 'boss');
  assert.deepEqual(shown, { phoneNumberId: '106540352242922', apiVersion: 'v25.0', language: 'en', countryCode: '27', templates: { arrived: 'visitor_arrived', left: 'visitor_left', overstay: 'visitor_overstay', door: 'visitor_door', test: 'access_register_test' }, hasToken: true });
  assert.equal(JSON.stringify([shown, store.auditLog(T), store.getSetting(T, 'whatsapp.sender'), store.getSetting(T, 'whatsapp.token')]).includes(TOKEN), false, 'not on screen, not in the audit trail, and encrypted in the database');
  assert.equal(wa.sender(T)!.token, TOKEN);
  assert.equal(wa.setSender(T, { phoneNumberId: '106540352242922', language: 'en_US', templates: { arrived: 'host_visitor_here' } }, 'boss').templates.arrived, 'host_visitor_here'); assert.equal(wa.sender(T)!.token, TOKEN, 'an empty token box keeps the saved one');
  wa.removeSender(T, 'boss'); assert.equal(wa.sender(T), undefined); assert.equal(wa.senderFor(T), undefined);
});

test('whatsapp notices: only to hosts who agreed, through the account\'s own sender or the supplier\'s, with retries and reasons', async () => {
  const { svc, visits, wa, store, calls, setAnswer } = world('supplier');
  const g = svc.saveGroup(T, { name: 'Visitors', areaIds: ['lobby'] }); visits.setVisitorGroup(T, g.id);
  svc.addDevice(T, { id: 'gate', name: 'Lobby turnstile', vendor: 'simulator', host: 'h', areaId: 'lobby', direction: 'in' });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com', phone: '082 555 0101', canHost: true });
  const soon = () => ({ purpose: 'Meeting', expectedFrom: new Date(Date.now() - 60_000).toISOString(), expectedTo: new Date(Date.now() + 4 * H).toISOString() });
  const visit = () => { const v = visits.invite(T, { firstName: 'Vic', lastName: 'Visitor', hostPersonId: ann.id, ...soon() }).visit; visits.checkIn(T, v.id); return v; };
  const last = () => (store.listNotifications(T) as any[])[0].status as string;
  let n = 0; const door = (v: any) => svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'e' + ++n, time: new Date().toISOString(), type: 'access_granted', userId: v.personId, credentialType: 'qr' });

  // nothing set up: email only, WhatsApp not mentioned
  assert.equal(wa.notReady(T), 'WhatsApp notices are switched off'); visit(); assert.equal(last(), 'emailed'); assert.equal(store.waLog(T).length, 0);
  assert.throws(() => wa.setSettings(T, { enabled: true, doors: false }), /no WhatsApp sender yet/);
  // the supplier's sender serves the client
  wa.setSender('supplier', sender, 'super'); assert.deepEqual([wa.senderFor(T)!.via, wa.senderFor('supplier')!.via], ['supplier', 'own']);
  wa.setSettings(T, { enabled: true, doors: false }, 'boss'); assert.equal(wa.notReady(T), undefined);
  visit(); assert.equal(last(), 'emailed; WhatsApp not sent: the host has not agreed to WhatsApp notices'); assert.equal(store.waLog(T).length, 0);
  svc.savePerson(T, { ...ann, whatsappOptIn: true, phone: 'ext 14' }); visit(); assert.equal(last(), 'emailed; WhatsApp not sent: the host has no usable mobile number');
  svc.savePerson(T, { ...ann, whatsappOptIn: true, phone: '082 555 0101' });
  const v = visit(); assert.equal(last(), 'emailed; WhatsApp queued for …0101');
  door(v); assert.equal(last(), 'emailed', 'door movements are not sent by WhatsApp unless the account ticks them');
  assert.deepEqual(store.waLog(T).map(m => [m.kind, m.to, m.via, m.sentAt]), [['arrived', '…0101', 'supplier', undefined]]);

  // what goes to Meta
  assert.deepEqual(await wa.pump(), { sent: 1, failed: 0 }); assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].url, calls[0].token], ['https://graph.facebook.com/v25.0/106540352242922/messages', TOKEN]);
  const b = calls[0].body; assert.deepEqual([b.messaging_product, b.recipient_type, b.to, b.type, b.template.name, b.template.language], ['whatsapp', 'individual', '27825550101', 'template', 'visitor_arrived', { code: 'en' }]);
  assert.equal(b.template.components[0].type, 'body'); assert.equal(b.template.components[0].parameters[0].text, 'Vic Visitor'); assert.match(b.template.components[0].parameters[1].text, /^\d\d:\d\d$/);
  assert.ok(store.waLog(T)[0].sentAt && /^Access Register: your visitor Vic Visitor has arrived and checked in at \d\d:\d\d\. Please meet them at reception\.$/.test(store.waLog(T)[0].text));
  assert.deepEqual(await wa.pump(), { sent: 0, failed: 0 }, 'sent once');
  assert.equal(wa.billedThisMonth(T), 1, 'counted for the supplier, who pays Meta');

  // doors ticked; check-out; the WhatsApp contact on the record wins over the mobile number
  wa.setSettings(T, { enabled: true, doors: true }); svc.savePerson(T, { ...ann, whatsappOptIn: true, phone: '082 555 0101', messaging: [{ app: 'whatsapp', handle: '+27 83 111 2222' }] });
  door(v); assert.equal(last(), 'emailed; WhatsApp queued for …2222'); visits.checkOut(T, v.id); assert.equal(last(), 'emailed; WhatsApp queued for …2222');
  await wa.pump(); assert.deepEqual(calls.slice(1).map(c => [c.body.to, c.body.template.name, c.body.template.components[0].parameters.length]), [['27831112222', 'visitor_door', 3], ['27831112222', 'visitor_left', 2]]);
  assert.equal(calls[1].body.template.components[0].parameters[1].text, 'entered at Lobby turnstile (lobby)');

  // Meta refuses for good (template not approved): given up at once, with Meta's reason
  setAnswer(() => ({ status: 400, json: { error: { message: '(#132001) Template name does not exist in the translation', code: 132001, error_data: { details: 'template name (visitor_arrived) does not exist in en' } } } }));
  visit(); assert.deepEqual(await wa.pump(), { sent: 0, failed: 1 });
  assert.deepEqual([store.waLog(T)[0].givenUp, store.waLog(T)[0].error], [true, 'template name (visitor_arrived) does not exist in en (code 132001) [HTTP 400]']); assert.deepEqual(await wa.pump(), { sent: 0, failed: 0 });
  // Meta is busy, or the line drops: tried again later
  setAnswer(k => k % 2 ? { status: 503, json: {} } : new Error('socket hang up'));
  visit(); const t0 = Date.now(); assert.deepEqual(await wa.pump(t0), { sent: 0, failed: 1 }); assert.deepEqual([store.waLog(T)[0].givenUp, store.waLog(T)[0].attempts], [false, 1]);
  assert.deepEqual(await wa.pump(t0 + 30_000), { sent: 0, failed: 0 }, 'not before a minute has passed'); assert.deepEqual(await wa.pump(t0 + 61_000), { sent: 0, failed: 1 }); assert.equal(store.waLog(T)[0].error, 'socket hang up');
  setAnswer(k => ({ status: 200, json: { messages: [{ id: 'wamid.' + k }] } })); assert.deepEqual(await wa.pump(t0 + 10 * 60_000), { sent: 1, failed: 0 });

  // the account's own sender takes over from the supplier's, and is not billed to the supplier
  wa.setSender(T, { phoneNumberId: '555000111222', token: 'EAAG-client-own-token-abcdefgh', language: 'en_US' }, 'boss'); assert.equal(wa.senderFor(T)!.via, 'own');
  const before = wa.billedThisMonth(T); visit(); await wa.pump(Date.now() + H); assert.equal(calls.at(-1)!.url, 'https://graph.facebook.com/v25.0/555000111222/messages'); assert.equal(calls.at(-1)!.token, 'EAAG-client-own-token-abcdefgh'); assert.equal(wa.billedThisMonth(T), before);
  // a licence without the module, or switched off: nothing
  wa.licensed = () => false; assert.equal(wa.notReady(T), 'WhatsApp notices are not part of this licence'); visit(); assert.equal(last(), 'emailed'); wa.licensed = undefined;
  // at most 200 an hour per account
  for (let i = 0; i < 205; i++) wa.hostNotice(T, { ...ann, whatsappOptIn: true, phone: '0825550101' } as any, 'arrived', ['V', '10:00']);
  assert.equal(wa.hostNotice(T, { ...ann, whatsappOptIn: true, phone: '0825550101' } as any, 'arrived', ['V', '10:00']), 'not sent: the hourly WhatsApp limit was reached'); assert.ok(store.waSince(T, new Date(Date.now() - H).toISOString()) <= 200);
  assert.equal(wa.hostNotice(T, { ...ann, whatsappOptIn: true, phone: '0825550101' } as any, 'arrived', ['Line\nbreak\tand    spaces', '10:00']), 'not sent: the hourly WhatsApp limit was reached');
});

test('whatsapp over the API: admins only, a licensed module, a test message, and the supplier sees what each client used', async t => {
  const { svc, wa, store } = world('supplier'), auth = new AuthService(store), licence = new LicenceService(store, 'supplier'); wa.licensed = x => licence.isPlatform(x) || licence.has(x, 'whatsapp');
  const server = createApi(svc, { auth, licence, whatsapp: wa, reports: new ReportService(store), loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  await auth.createAdmin('supplier', 'super', PW, 'admin');
  const login = async (tenant: string, u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const sup = await login('supplier', 'super');
  for (const [name, level] of [['acme', 'enterprise'], ['smallco', 'standard']]) assert.equal((await call(sup, 'POST', 'platform/tenants', { tenant: name, username: 'boss', password: PW, licence: { level, maxPeople: 10, maxDevices: 2, term: 'annual' } })).status, 201);
  await call(sup, 'POST', 'admins', { username: 'ptech', password: PW, role: 'platform-tech' });
  const boss = await login('acme', 'boss'), small = await login('smallco', 'boss'), tech = await login('supplier', 'ptech');
  await call(boss, 'POST', 'admins', { username: 'oper', password: PW, role: 'operator' });

  // the supplier sets up the one sender
  const first = (await call(sup, 'GET', 'settings/whatsapp')).json; assert.deepEqual([first.isSupplier, first.sender, first.settings, first.templates.arrived.name, first.templates.arrived.parts], [true, null, { enabled: false, doors: false }, 'visitor_arrived', ['visitor', 'time']]);
  const set = await call(sup, 'POST', 'settings/whatsapp/sender', sender); assert.equal(set.status, 200); assert.deepEqual([set.json.sender.hasToken, set.json.via, JSON.stringify(set.json).includes(TOKEN)], [true, 'own', false]);
  assert.equal((await call(sup, 'POST', 'settings/whatsapp/sender', { phoneNumberId: 'abc', token: TOKEN })).status, 400);
  // a client on a level with the module switches it on and sends a test; it goes out through the supplier's sender
  const c = (await call(boss, 'GET', 'settings/whatsapp')).json; assert.deepEqual([c.licensed, c.via, c.sender, c.notReady], [true, 'supplier', null, 'WhatsApp notices are switched off']);
  assert.deepEqual((await call(boss, 'POST', 'settings/whatsapp', { enabled: true, doors: false })).json.settings, { enabled: true, doors: false });
  const sent = await call(boss, 'POST', 'settings/whatsapp/test', { to: '082 555 0101' }); assert.deepEqual([sent.status, sent.json.result], [200, 'queued for …0101']);
  assert.equal((await call(boss, 'POST', 'settings/whatsapp/test', { to: 'not a number' })).status, 400);
  await wa.pump(); const after = (await call(boss, 'GET', 'settings/whatsapp')).json; assert.deepEqual([after.log.length, after.log[0].kind, !!after.log[0].sentAt, after.billedThisMonth, after.log[0].text], [1, 'test', true, 1, 'Access Register: this is a test message for the account acme. WhatsApp notices are working.']);
  // who may not
  assert.deepEqual([(await call(await login('acme', 'oper'), 'GET', 'settings/whatsapp')).status, (await call(tech, 'GET', 'settings/whatsapp')).status, (await call(tech, 'POST', 'settings/whatsapp/sender', sender)).status, (await call(tech, 'POST', 'settings/whatsapp/test', { to: '0825550101' })).status], [403, 200, 403, 403]);
  const no = await call(small, 'POST', 'settings/whatsapp', { enabled: true, doors: false }); assert.equal(no.status, 403); assert.match(no.json.error, /WhatsApp notices/);
  assert.equal((await call(small, 'GET', 'settings/whatsapp')).json.licensed, false); assert.equal((await call(small, 'POST', 'settings/whatsapp/test', { to: '0825550101' })).status, 403);
  // the supplier's client list shows what to bill
  const list = (await call(tech, 'GET', 'platform/tenants')).json.tenants as any[]; assert.deepEqual(list.map(x => [x.tenant, x.tech.whatsappThisMonth]), [['acme', 1], ['smallco', 0]]);
  assert.ok((await call(sup, 'GET', 'platform/tenants')).json.features.whatsapp, 'a module on the level table');
  // removing the only sender switches the notices off with it
  assert.equal((await call(sup, 'DELETE', 'settings/whatsapp/sender')).status, 200); assert.deepEqual([wa.senderFor('acme'), (await call(boss, 'GET', 'settings/whatsapp')).json.notReady], [undefined, 'no WhatsApp sender is set up']);
});
