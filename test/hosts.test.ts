import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService, runReport } from '../src/reports.ts';
import { VisitService } from '../src/visits.ts';
import { personFields } from '../src/validate.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'a-long-password-1', H = 3_600_000;
function world() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), visits = new VisitService(svc, 'a-secret-for-visits-123');
  const std = svc.saveGroup(T, { name: 'Visitors: reception only', areaIds: ['lobby'] }), lab = svc.saveGroup(T, { name: 'Visitors: lab wing', areaIds: ['lobby', 'lab'] });
  visits.setVisitorGroup(T, std.id);
  svc.addDevice(T, { id: 'lobbyIn', name: 'Lobby turnstile', vendor: 'simulator', host: 'h', areaId: 'lobby', direction: 'in' });
  svc.addDevice(T, { id: 'lobbyOut', name: 'Lobby exit', vendor: 'simulator', host: 'h2', areaId: 'lobby', direction: 'out' });
  svc.addDevice(T, { id: 'clock', name: 'Canteen clock', vendor: 'simulator', host: 'h3' });
  const mail: any[] = []; (store as any).queueEmail = (_t: string, m: any) => { mail.push(m); }; (store as any).emailsSince = () => mail.length;
  const soon = () => ({ purpose: 'Meeting', expectedFrom: new Date(Date.now() - 60_000).toISOString(), expectedTo: new Date(Date.now() + 4 * H).toISOString() });
  let n = 0; const door = (deviceId: string, userId: string | undefined, over: any = {}) => svc.ingestEvent(T, { deviceId, deviceEventId: 'e' + ++n, time: new Date().toISOString(), type: 'access_granted', userId, credentialType: 'qr', ...over });
  return { store, svc, visits, std, lab, mail, soon, door };
}

test('hosts: only employees and contractors with the right, an email address and a 4-digit host ID of their own', () => {
  const { svc, lab } = world();
  assert.throws(() => svc.savePerson(T, { firstName: 'No', lastName: 'Mail', canHost: true }), /A host needs an email address/);
  assert.throws(() => svc.savePerson(T, { firstName: 'Vi', lastName: 'Sitor', kind: 'visitor', email: 'v@example.com', canHost: true }), /a visitor cannot host/);
  assert.throws(() => svc.savePerson(T, { firstName: 'Bad', lastName: 'Group', email: 'b@example.com', canHost: true, hostGroupId: 'nope' }), /unknown access group/);
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com', phone: '082 555 0101', canHost: true, hostPin: '4821', hostGroupId: lab.id });
  assert.deepEqual([ann.canHost, ann.hostPin, ann.hostGroupId, ann.phone], [true, '4821', lab.id, '082 555 0101']);
  const con = svc.savePerson(T, { firstName: 'Con', lastName: 'Tractor', kind: 'contractor', email: 'con@example.com', canHost: true });
  assert.match(con.hostPin!, /^\d{4}$/, 'a host ID is given when none is typed'); assert.notEqual(con.hostPin, '4821');
  assert.throws(() => svc.savePerson(T, { firstName: 'Dup', lastName: 'Licate', email: 'd@example.com', canHost: true, hostPin: '4821' }), /host ID 4821 already belongs to Ann Able/);
  assert.equal(svc.savePerson(T, { ...ann, department: 'Lab' }).hostPin, '4821', 'saving again keeps it');
  const pins = new Set<string>(); for (let i = 0; i < 300; i++) pins.add(svc.savePerson(T, { firstName: 'H' + i, lastName: 'X', email: `h${i}@example.com`, canHost: true }).hostPin!);
  assert.equal(pins.size, 300, 'no two hosts share an ID'); assert.ok(!pins.has('4821') && !pins.has(con.hostPin!));
  assert.throws(() => svc.savePerson(T, { ...ann, email: undefined }), /A host needs an email address/, 'the address cannot be removed while they host');
  const plain = svc.savePerson(T, { firstName: 'Plain', lastName: 'Staff' }); assert.deepEqual([plain.canHost, plain.hostPin], [undefined, undefined]);
  // what the API accepts
  assert.deepEqual(personFields({ canHost: true, hostPin: '0042', hostGroupId: lab.id }), { canHost: true, hostPin: '0042', hostGroupId: lab.id });
  assert.deepEqual(personFields({ hostPin: '', hostGroupId: '' }), { hostPin: undefined, hostGroupId: undefined });
  for (const bad of ['123', '12345', 'abcd', '12 4', 1234.5]) assert.throws(() => personFields({ hostPin: bad }), /exactly 4 digits/, String(bad));
  assert.throws(() => personFields({ canHost: 'yes' }), /true or false/);
  // the people details report shows who may host, and their ID
  const rows = runReport({ store: svc.store, reports: new ReportService(svc.store) }, T, 'masterfile').rows as any[];
  assert.deepEqual(rows.filter(r => ['Able', 'Staff'].includes(r.lastName)).map(r => [r.lastName, r.canHost, r.hostPin]).sort(), [['Able', 'yes', '4821'], ['Staff', '', '']]);
});

test('visits: every visit is linked to a host with the right, by record or host ID, and the visitor gets that host\'s access group', () => {
  const { svc, visits, std, lab, soon } = world();
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com', canHost: true, hostPin: '4821', hostGroupId: lab.id });
  const ben = svc.savePerson(T, { firstName: 'Ben', lastName: 'Botha', email: 'ben@example.com', canHost: true, hostPin: '1002' });
  const plain = svc.savePerson(T, { firstName: 'Plain', lastName: 'Staff', email: 'p@example.com' });
  const who = { firstName: 'Vic', lastName: 'Visitor' };
  assert.throws(() => visits.invite(T, { ...who, ...soon() } as any), /choose the host/);
  assert.throws(() => visits.invite(T, { ...who, hostPersonId: plain.id, ...soon() }), /Plain Staff may not host visitors. Tick "May host visitors"/);
  assert.throws(() => visits.invite(T, { ...who, hostPin: '9999', ...soon() }), /no host has the host ID 9999/);
  assert.throws(() => visits.invite(T, { ...who, hostPin: '4821', hostPersonId: ben.id, ...soon() }), /belongs to a different person/);
  assert.throws(() => visits.invite(T, { ...who, hostPersonId: 'nope', ...soon() }), /host was not found/);
  // by host ID: Ann's visitors get the lab wing
  const a = visits.invite(T, { ...who, hostPin: '4821', ...soon() });
  assert.deepEqual([a.visit.hostPersonId, a.visit.hostName, a.visit.accessGroupId, svc.store.getPerson(T, a.visit.personId!)!.accessGroupIds], [ann.id, 'Ann Able', lab.id, [lab.id]]);
  // by record: Ben has no group of his own, so the account's standard visitor group
  const b = visits.invite(T, { ...who, firstName: 'Val', hostPersonId: ben.id, ...soon() });
  assert.deepEqual([b.visit.hostName, b.visit.accessGroupId, svc.store.getPerson(T, b.visit.personId!)!.accessGroupIds], ['Ben Botha', std.id, [std.id]]);
  // who can be chosen, and what their visitors get
  assert.deepEqual(visits.hosts(T).map(h => [h.name, h.hostPin, h.groupName, h.ownGroup]), [['Ann Able', '4821', 'Visitors: lab wing', true], ['Ben Botha', '1002', 'Visitors: reception only', false]]);
  // the right is taken away, or the host is suspended: no new visits
  svc.savePerson(T, { ...ben, canHost: false }); assert.throws(() => visits.invite(T, { ...who, hostPin: '1002', ...soon() }), /no host has the host ID 1002/);
  svc.savePerson(T, { ...ann, status: 'suspended' }); assert.throws(() => visits.invite(T, { ...who, hostPin: '4821', ...soon() }), /Ann Able is not active/);
  assert.deepEqual(visits.hosts(T), []);
});

test('host notices: the host is emailed when the visitor checks in, at every door they enter or leave by, and when they check out', () => {
  const { svc, visits, store, mail, soon, door } = world();
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com', canHost: true });
  const ben = svc.savePerson(T, { firstName: 'Ben', lastName: 'Botha', email: 'ben@example.com', canHost: true });
  const v = visits.invite(T, { firstName: 'Vic', lastName: 'Visitor', company: 'Acme', hostPersonId: ann.id, ...soon() }).visit, vic = v.personId!;
  assert.equal(mail.length, 0, 'an invitation is not a notice'); door('lobbyIn', vic); assert.equal(mail.length, 0, 'nothing before check-in');
  visits.checkIn(T, v.id);
  assert.deepEqual([mail.length, mail[0].to, mail[0].rule], [1, ['ann@example.com'], 'Host notice']);
  assert.match(mail[0].subject, /^Your visitor Vic Visitor has arrived and checked in at \d\d:\d\d$/); assert.match(mail[0].text, /Visit: Vic Visitor \(Acme\), Meeting\./);
  door('lobbyIn', vic); door('clock', vic); door('lobbyOut', vic);
  assert.deepEqual(mail.slice(1).map(m => m.subject.replace(/ at \d\d:\d\d$/, '')), ['Your visitor Vic Visitor entered at Lobby turnstile (lobby)', 'Your visitor Vic Visitor passed Canteen clock', 'Your visitor Vic Visitor left by Lobby exit (lobby)']);
  assert.ok(mail.every(m => m.to.length === 1 && m.to[0] === 'ann@example.com'), 'only the host of this visit');
  // not a notice: a refusal, someone else, an employee, another host's visitor going to that host, and old events a terminal sends after being offline
  const n = mail.length;
  door('lobbyIn', vic, { type: 'access_denied' }); door('lobbyIn', undefined); door('lobbyIn', ben.id); door('lobbyIn', vic, { time: new Date(Date.now() - 20 * 60_000).toISOString() });
  assert.equal(mail.length, n);
  const w = visits.invite(T, { firstName: 'Wes', lastName: 'Other', hostPersonId: ben.id, ...soon() }).visit; visits.checkIn(T, w.id); door('lobbyIn', w.personId!);
  assert.deepEqual(mail.slice(n).map(m => m.to[0]), ['ben@example.com', 'ben@example.com']);
  // checking out tells the host, and ends the notices
  visits.checkOut(T, v.id); assert.match(mail.at(-1).subject, /^Your visitor Vic Visitor checked out at \d\d:\d\d$/); assert.equal(mail.at(-1).to[0], 'ann@example.com');
  const m2 = mail.length; door('lobbyOut', vic); assert.equal(mail.length, m2);
  // each notice is on record with whether it went
  const log = store.listNotifications(T) as any[];
  assert.ok(log.some(x => x.kind === 'arrived' && x.toEmail === 'ann@example.com' && x.status === 'emailed') && log.some(x => x.kind === 'door' && x.status === 'emailed') && log.some(x => x.kind === 'left'));
  assert.ok(log.some(x => x.kind === 'invite' && x.status === 'recorded'));
});

test('host notices: switched per account, capped per visit, and recorded with the reason when they cannot be sent', () => {
  const { svc, visits, store, mail, soon, door } = world();
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com', canHost: true });
  const start = () => { const v = visits.invite(T, { firstName: 'Vic', lastName: 'Visitor', hostPersonId: ann.id, ...soon() }).visit; visits.checkIn(T, v.id); return v; };
  assert.deepEqual(visits.hostNotices(T), { reception: true, doors: true }, 'both on unless switched off');
  assert.throws(() => visits.setHostNotices(T, { reception: 'yes' }), /true or false/);
  // doors off: arrival still told
  visits.setHostNotices(T, { reception: true, doors: false }, 'boss'); let v = start(); door('lobbyIn', v.personId!);
  assert.deepEqual(mail.map(m => m.subject.split(' at ')[0]), ['Your visitor Vic Visitor has arrived and checked in']); visits.checkOut(T, v.id); mail.length = 0;
  // reception off: doors still told
  visits.setHostNotices(T, { reception: false, doors: true }, 'boss'); v = start(); door('lobbyIn', v.personId!); visits.checkOut(T, v.id);
  assert.deepEqual(mail.map(m => m.subject.split(' at ')[0]), ['Your visitor Vic Visitor entered']); mail.length = 0;
  assert.ok((store.listNotifications(T) as any[]).some(x => x.kind === 'arrived' && x.status === 'not sent: host notices are switched off'));
  assert.ok((store.auditLog(T) as any[]).some(a => a.action === 'settings.hostNotices' && a.actor === 'boss'));
  // at most 50 door notices a visit, and the last one says so
  visits.setHostNotices(T, { reception: false, doors: true }); v = start(); (store as any).emailsSince = () => 0;
  for (let i = 0; i < 60; i++) door(i % 2 ? 'lobbyOut' : 'lobbyIn', v.personId!);
  assert.equal(mail.length, 50); assert.match(mail[49].subject, /This is the last door notice for this visit$/); assert.doesNotMatch(mail[48].subject, /last door notice/);
  visits.checkOut(T, v.id); mail.length = 0;
  // no mail server, or the hourly limit: nothing is queued, and the record says why
  visits.setHostNotices(T, { reception: true, doors: true }); visits.mailReady = () => false; v = start();
  assert.equal(mail.length, 0); assert.equal((store.listNotifications(T) as any[])[0].status, 'not sent: no mail server is set up (Settings)');
  visits.mailReady = () => true; (store as any).emailsSince = () => 100; door('lobbyIn', v.personId!);
  assert.equal(mail.length, 0); assert.equal((store.listNotifications(T) as any[])[0].status, 'not sent: the hourly email limit was reached');
  // a second service on the same data does not double the notices
  (store as any).emailsSince = () => 0; new VisitService(svc, 'a-secret-for-visits-123'); door('lobbyIn', v.personId!); assert.equal(mail.length, 1);
});

test('hosts over the API: set on a person, listed for reception, chosen by host ID, notices switched by an admin', async t => {
  const { svc, visits, store, lab, soon, mail } = world(), auth = new AuthService(store);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'desk', PW, 'operator');
  const server = createApi(svc, { auth, visits, reports: new ReportService(store) }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), desk = await login('desk');
  const noMail = await call(desk, 'POST', 'people', { firstName: 'Ann', lastName: 'Able', canHost: true }); assert.equal(noMail.status, 400); assert.match(noMail.json.error, /A host needs an email address/);
  const ann = (await call(desk, 'POST', 'people', { firstName: 'Ann', lastName: 'Able', email: 'ann@example.com', phone: '0825550101', canHost: true, hostGroupId: lab.id })).json;
  assert.match(ann.hostPin, /^\d{4}$/); assert.equal(ann.canHost, true);
  assert.equal((await call(desk, 'PATCH', 'people/' + ann.id, { hostPin: '77' })).status, 400);
  assert.equal((await call(desk, 'PATCH', 'people/' + ann.id, { hostPin: '7700' })).json.hostPin, '7700');
  const other = await call(desk, 'POST', 'people', { firstName: 'Ben', lastName: 'Botha', email: 'ben@example.com', canHost: true, hostPin: '7700' }); assert.equal(other.status, 409);
  assert.deepEqual((await call(desk, 'GET', 'visits/hosts')).json.map((h: any) => [h.name, h.hostPin, h.groupName]), [['Ann Able', '7700', 'Visitors: lab wing']]);
  const noHost = await call(desk, 'POST', 'visits', { firstName: 'Vic', lastName: 'Visitor', ...soon() }); assert.deepEqual([noHost.status, noHost.json.error], [400, 'choose the host this visitor is coming to see']);
  const made = await call(desk, 'POST', 'visits', { firstName: 'Vic', lastName: 'Visitor', hostPin: '7700', ...soon() });
  assert.deepEqual([made.status, made.json.visit.hostName, made.json.visit.accessGroupId], [201, 'Ann Able', lab.id]);
  assert.equal((await call(desk, 'POST', `visits/${made.json.visit.id}/checkin`, {})).status, 200); assert.equal(mail.length, 1); assert.deepEqual(mail[0].to, ['ann@example.com']);
  assert.deepEqual((await call(desk, 'GET', 'settings/host-notices')).json, { reception: true, doors: true });
  assert.equal((await call(desk, 'POST', 'settings/host-notices', { reception: false, doors: false })).status, 403);
  assert.deepEqual((await call(boss, 'POST', 'settings/host-notices', { reception: false, doors: false })).json, { reception: false, doors: false });
  assert.equal((await call(boss, 'POST', 'settings/host-notices', { reception: false })).status, 400);
  assert.ok(((await call(desk, 'GET', 'notifications')).json as any[]).some(x => x.kind === 'arrived' && x.status === 'emailed'));
});
