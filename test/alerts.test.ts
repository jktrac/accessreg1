import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AlertService } from '../src/alerts.ts';
import { VisitService } from '../src/visits.ts';
import { createApi } from '../src/api/server.ts';
import { sendMail, checkMailSettings } from '../src/mail.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { FakeSmtp } from './fake-smtp.ts';

const T = 't', LOOP = { allowLoopback: true, timeoutMs: 3000 };
const base = (port: number, extra: any = {}) => ({ host: '127.0.0.1', port, security: 'none' as const, fromAddress: 'access@trac-tech.co.za', fromName: 'Access Control', ...extra });
// the checker only allows real mail ports; tests listen on a random port, so they talk to sendMail through this
const send = (port: number, settings: any, msg: any, opts: any = {}) => sendMailOnPort(port, settings, msg, opts);
async function sendMailOnPort(port: number, settings: any, msg: any, opts: any) {
  // forward an allowed port number to the fake server's random port
  const net = (await import('node:net')).default;
  const relay = net.createServer(c => { const up = net.connect(port, '127.0.0.1'); c.pipe(up); up.pipe(c); c.on('error', () => up.destroy()); up.on('error', () => c.destroy()); });
  await new Promise<void>((res, rej) => { relay.once('error', rej); relay.listen(2525, '127.0.0.1', res); });
  try { return await sendMail({ ...settings, port: 2525 }, msg, { ...LOOP, ...opts }); } finally { relay.close(); }
}

test('mail: a message is delivered with safe headers and an intact body', async () => {
  const smtp = new FakeSmtp(), port = await smtp.start();
  await send(port, base(port), { to: ['ops@example.co.za', 'jk@example.co.za'], subject: 'Access refused: Thandi Nkosi\r\nBcc: evil@example.com', text: 'Line one\n.\nLine with a dot above\n– ünïcode' });
  const m = smtp.received[0];
  assert.deepEqual([m.from, m.to], ['access@trac-tech.co.za', ['ops@example.co.za', 'jk@example.co.za']]);
  assert.equal(FakeSmtp.header(m.data, 'Subject'), 'Access refused: Thandi Nkosi Bcc: evil@example.com', 'a line break in a subject cannot add a header');
  assert.equal(/^Bcc:/mi.test(m.data.split('\r\n\r\n')[0]), false);
  assert.equal(FakeSmtp.header(m.data, 'From'), 'Access Control <access@trac-tech.co.za>');
  assert.equal(FakeSmtp.body(m.data), 'Line one\n.\nLine with a dot above\n– ünïcode');
  smtp.stop();
});

test('mail: encrypted connections, login, and failures an admin can understand', async () => {
  for (const mode of ['tls', 'starttls'] as const) {
    const smtp = new FakeSmtp(mode), port = await smtp.start(); smtp.requireAuth = { user: 'mailer', pass: 's3cret-pass' };
    const cfg = base(port, { security: mode, username: 'mailer', password: 's3cret-pass' });
    await assert.rejects(send(port, cfg, { to: ['a@example.co.za'], subject: 's', text: 't' }), /could not connect|could not be set up/, `${mode}: a self-signed certificate is refused by default`);
    await send(port, cfg, { to: ['a@example.co.za'], subject: 's', text: 't' }, { allowSelfSigned: true });
    assert.deepEqual([smtp.received.length, smtp.received[0].secure, smtp.received[0].auth], [1, true, 'mailer'], mode);
    await assert.rejects(send(port, { ...cfg, password: 'wrong' }, { to: ['a@example.co.za'], subject: 's', text: 't' }, { allowSelfSigned: true }), /refused the username or password: 535/);
    smtp.stop();
  }
  const smtp = new FakeSmtp(), port = await smtp.start(); smtp.rejectRcpt = 'gone@example.co.za';
  await assert.rejects(send(port, base(port), { to: ['gone@example.co.za'], subject: 's', text: 't' }), /refused the recipient gone@example.co.za: 550 no such user here/);
  await assert.rejects(send(port, base(port), { to: ['not an address'], subject: 's', text: 't' }), /not an email address/);
  smtp.stop();
  await assert.rejects(sendMail(base(2525), { to: ['a@example.co.za'], subject: 's', text: 't' }), /this server itself, which is not allowed/, 'loopback is refused unless explicitly allowed');
  await assert.rejects(sendMail(base(2525, { host: '169.254.169.254' }), { to: ['a@example.co.za'], subject: 's', text: 't' }, LOOP), /link-local/);
  await assert.rejects(sendMail(base(2525, { host: '10.1.2.3' }), { to: ['a@example.co.za'], subject: 's', text: 't' }, { publicOnly: true }), /private network/);
  for (const bad of [{ port: 22 }, { security: 'ssl' }, { fromAddress: 'nope' }, { host: 'bad host' }, { security: 'none', username: 'u', password: 'p' }]) assert.throws(() => checkMailSettings({ ...base(25), ...bad }), Error, JSON.stringify(bad));
});

async function world(t: any) {
  const smtp = new FakeSmtp(), port = await smtp.start();
  const net = (await import('node:net')).default;
  const relay = net.createServer(c => { const up = net.connect(port, '127.0.0.1'); c.pipe(up); up.pipe(c); c.on('error', () => up.destroy()); up.on('error', () => c.destroy()); });
  await new Promise<void>(r => relay.listen(2525, '127.0.0.1', r));
  const drivers = new Map<string, SimulatorDriver>();
  const host = { async driverFor(d: any) { let s = drivers.get(d.id); if (!s) { s = new SimulatorDriver(); drivers.set(d.id, s); } if ((d.options as any)?.dead) throw new Error('terminal unreachable (timed out)'); if (!s.isConnected()) await s.connect(d); return s; } } as any;
  const store = new Store(':memory:', 'a-long-secret-key-for-tests'), svc = new AccessService(store, host, [1]), alerts = new AlertService(svc, LOOP);
  const visits = new VisitService(svc, 'a-secret-for-visits-123'); visits.onNotify = (tn, n) => alerts.visitorNotice(tn, n);
  svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'h', direction: 'in', areaId: 'yard' }); svc.addDevice(T, { id: 'dock', name: 'Dock', vendor: 'simulator', host: 'h' });
  alerts.setMailSettings(T, { ...base(2525), username: undefined }, 'adm');
  t.after(() => { smtp.stop(); relay.close(); });
  let n = 0;
  const ev = (o: any, agoMs = 0) => svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: String(++n), time: new Date(Date.now() - agoMs).toISOString(), type: 'access_denied', ...o });
  return { smtp, store, svc, alerts, visits, ev };
}

test('alerts: the right events send the right emails to the right people', async t => {
  const { smtp, store, svc, alerts, ev } = await world(t);
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Adams' }), bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Brown' });
  alerts.saveRule(T, { name: 'Refusals at the gate', trigger: 'access_denied', recipients: 'security@example.co.za; jk@example.co.za', deviceId: 'gate', quietMinutes: 0 });
  alerts.saveRule(T, { name: 'Strangers', trigger: 'unknown_credential', recipients: ['security@example.co.za'], quietMinutes: 0 });
  alerts.saveRule(T, { name: 'Bob is in', trigger: 'person_arrived', recipients: ['boss@example.co.za'], personId: bob.id, quietMinutes: 0, subject: '{person} is on site', body: 'Seen at {device} ({area}) at {time}.' });
  alerts.saveRule(T, { name: 'Off', trigger: 'access_denied', recipients: ['nobody@example.co.za'], enabled: false });
  ev({ userId: ann.id, reason: 'outside schedule or group' });
  ev({ credentialType: 'card', reason: 'unknown card', cardNumber: '3207779226' });
  ev({ type: 'access_granted', userId: bob.id }); ev({ type: 'access_granted', userId: ann.id });       // only Bob is watched
  ev({ userId: ann.id, deviceId: 'dock' });                                                             // not the gate
  ev({ userId: ann.id, reason: 'old' }, 3 * 3600_000);                                                   // caught up from a terminal's log hours later
  assert.deepEqual(await alerts.pump(), { sent: 3, failed: 0 });
  const got = smtp.received.map(m => [m.to.join(','), FakeSmtp.header(m.data, 'Subject')]);
  assert.deepEqual(got, [['security@example.co.za,jk@example.co.za', 'Access refused: Ann Adams at Main gate'], ['security@example.co.za', 'Unknown person refused at Main gate'], ['boss@example.co.za', 'Bob Brown is on site']]);
  const body0 = FakeSmtp.body(smtp.received[0].data), body1 = FakeSmtp.body(smtp.received[1].data), body2 = FakeSmtp.body(smtp.received[2].data);
  assert.match(body0, /Ann Adams was refused at Main gate \(yard\) on \d{4}-\d\d-\d\d \d\d:\d\d\.\nReason: outside schedule or group/); assert.match(body0, /Sent by the alert "Refusals at the gate"/);
  assert.match(body1, /card ending 9226/); assert.equal(body1.includes('3207779226'), false, 'never the full card number');
  assert.match(body2, /^Seen at Main gate \(yard\) at /);
  assert.deepEqual(await alerts.pump(), { sent: 0, failed: 0 }, 'nothing is sent twice');
  assert.deepEqual(store.emailLog(T).map(e => !!e.sentAt), [true, true, true]);
});

test('alerts: a quiet period holds back repeats and says how many; a flood is capped', async t => {
  const { smtp, store, svc, alerts, ev } = await world(t);
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Adams' });
  alerts.saveRule(T, { name: 'Refusals', trigger: 'access_denied', recipients: ['s@example.co.za'], quietMinutes: 10 });
  for (let i = 0; i < 5; i++) ev({ userId: ann.id });
  await alerts.pump(); assert.equal(smtp.received.length, 1, 'one email for five identical refusals');
  (alerts as any).last.forEach((v: any) => { v.at -= 11 * 60_000; });                                     // eleven minutes later
  ev({ userId: ann.id }); await alerts.pump();
  assert.equal(smtp.received.length, 2); assert.match(FakeSmtp.body(smtp.received[1].data), /4 similar events were not emailed during the quiet period/);
  alerts.saveRule(T, { name: 'Every stranger', trigger: 'unknown_credential', recipients: ['s@example.co.za'], quietMinutes: 0 });
  for (let i = 0; i < 150; i++) ev({ deviceId: i % 2 ? 'gate' : 'dock' });
  assert.equal(store.emailLog(T, 500).length, 100, 'no more than 100 emails are queued in an hour');
  assert.ok(JSON.stringify(store.auditLog(T)).includes('alert.hourly_limit'));
});

test('alerts: mail that cannot be sent is retried and the reason is kept; terminals going offline and back are noticed', async t => {
  const { smtp, store, svc, alerts, ev } = await world(t);
  alerts.saveRule(T, { name: 'Strangers', trigger: 'unknown_credential', recipients: ['s@example.co.za'], quietMinutes: 0 });
  alerts.saveRule(T, { name: 'Down', trigger: 'device_offline', recipients: ['it@example.co.za'], quietMinutes: 0 });
  alerts.saveRule(T, { name: 'Up', trigger: 'device_online', recipients: ['it@example.co.za'], quietMinutes: 0 });
  smtp.down = true; ev({});
  const now = Date.now();
  assert.deepEqual(await alerts.pump(now), { sent: 0, failed: 1 });
  assert.match(store.emailLog(T)[0].error!, /closed the connection|failed|did not answer/);
  assert.deepEqual(await alerts.pump(now + 30_000), { sent: 0, failed: 0 }, 'waits a minute before trying again');
  smtp.down = false;
  assert.deepEqual(await alerts.pump(now + 61_000), { sent: 1, failed: 0 });
  // terminal monitor
  await alerts.checkDevices();                                                     // baseline
  const dock = store.listDevices(T).find(d => d.id === 'dock')!;
  store.saveDevice({ ...dock, options: { dead: true } });
  await alerts.checkDevices(); assert.equal(store.events(T).some(e => e.type === 'device_offline'), false, 'one missed check is not an outage');
  await alerts.checkDevices(); await alerts.checkDevices();
  assert.equal(store.events(T).filter(e => e.type === 'device_offline').length, 1);
  store.saveDevice({ ...dock, options: {} });
  await alerts.checkDevices();
  assert.equal(store.events(T).filter(e => e.type === 'device_online').length, 1);
  await alerts.pump(now + 120_000);
  assert.deepEqual(smtp.received.slice(1).map(m => FakeSmtp.header(m.data, 'Subject')), ['Terminal offline: Dock', 'Terminal back online: Dock']);
  assert.match(FakeSmtp.body(smtp.received[1].data), /terminal unreachable \(timed out\)/);
});

test('alerts: a visitor arriving emails the host; settings and rules are validated and admin-only; the password is never returned', async t => {
  const { smtp, store, svc, alerts, visits } = await world(t);
  const g = svc.saveGroup(T, { name: 'Visitors', areaIds: [] }); visits.setVisitorGroup(T, g.id);
  const hostP = svc.savePerson(T, { firstName: 'Host', lastName: 'Person', email: 'host@example.co.za', canHost: true });
  alerts.saveRule(T, { name: 'Tell the host', trigger: 'visitor_arrived', recipients: ['reception@example.co.za'], toHost: true });
  const v = visits.invite(T, { firstName: 'Vee', lastName: 'Sitor', hostPersonId: hostP.id, purpose: 'Meeting', expectedFrom: new Date(Date.now() - 60_000).toISOString(), expectedTo: new Date(Date.now() + 3600_000).toISOString() }, 'ops');
  visits.checkIn(T, v.visit.id, {}, 'ops');
  await alerts.pump();
  // the host is told directly, once; the alert rule copies reception in and does not email the host a second time
  assert.deepEqual(smtp.received.map((m: any) => m.to).sort(), [['host@example.co.za'], ['reception@example.co.za']]);
  for (const m of smtp.received) assert.match(FakeSmtp.body(m.data), /Vee Sitor has arrived/);
  for (const bad of [{ trigger: 'nope' }, { name: '' }, { recipients: ['not-an-email'] }, { recipients: [] }, { quietMinutes: -5 }, { deviceId: 'ghost', trigger: 'access_denied' }])
    assert.throws(() => alerts.saveRule(T, { name: 'x', trigger: 'access_denied', recipients: ['a@example.co.za'], ...bad }), Error, JSON.stringify(bad));
  // API
  const { AuthService } = await import('../src/auth.ts'); const auth = new AuthService(store);
  await auth.createAdmin(T, 'adm', 'Correct-Horse-9x', 'admin'); await auth.createAdmin(T, 'ops', 'Correct-Horse-9x', 'operator');
  const server = createApi(svc, { auth, alerts }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tok = { adm: (await auth.login(T, 'adm', 'Correct-Horse-9x')).token, ops: (await auth.login(T, 'ops', 'Correct-Horse-9x')).token };
  const call = async (as: 'adm' | 'ops', m: string, path: string, body?: unknown) => { const r = await fetch(url + path, { method: m, headers: { authorization: 'Bearer ' + tok[as], 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() as any }; };
  assert.equal((await call('ops', 'GET', '/api/settings/email')).status, 403); assert.equal((await call('ops', 'GET', '/api/alerts')).status, 403);
  let r = await call('adm', 'POST', '/api/settings/email', { host: 'smtp.example.co.za', port: 587, security: 'starttls', username: 'mailer', password: 'super-secret-mail-pw', fromAddress: 'access@trac-tech.co.za' });
  assert.deepEqual([r.status, r.body.hasPassword, r.body.password], [200, true, undefined]);
  r = await call('adm', 'POST', '/api/settings/email', { host: 'smtp.example.co.za', port: 465, security: 'tls', username: 'mailer', fromAddress: 'access@trac-tech.co.za' });
  assert.equal(alerts.mailSettings(T)!.password, 'super-secret-mail-pw', 'leaving the password empty keeps the saved one');
  assert.equal(JSON.stringify([store.auditLog(T), (await call('adm', 'GET', '/api/settings/email')).body]).includes('super-secret-mail-pw'), false);
  assert.equal(store.getSetting(T, 'email.password')!.includes('super-secret-mail-pw'), false, 'encrypted in the database');
  assert.equal((await call('adm', 'POST', '/api/settings/email', { host: 'x', port: 22, security: 'tls', fromAddress: 'a@b.co' })).status, 400);
  assert.equal((await call('adm', 'POST', '/api/settings/email/test', { to: 'nobody' })).status, 400);
  const list = await call('adm', 'GET', '/api/alerts'); assert.equal(list.body.rules.length, 1); assert.ok(list.body.triggers.device_offline.label);
  const made = await call('adm', 'POST', '/api/alerts', { name: 'Alarm', trigger: 'door_alarm', recipients: 'a@example.co.za' });
  assert.equal(made.status, 200); assert.equal((await call('adm', 'DELETE', '/api/alerts/' + made.body.id)).status, 200); assert.equal((await call('adm', 'DELETE', '/api/alerts/' + made.body.id)).status, 404);
  assert.equal((await call('adm', 'GET', '/api/alerts/log')).body.length, 2, 'the host notice and the alert');
});
