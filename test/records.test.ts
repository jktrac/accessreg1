import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { AlarmService } from '../src/alarms.ts';
import { LifecycleService, NOTICES } from '../src/lifecycle.ts';
import { LicenceService } from '../src/licence.ts';
import { ReportService } from '../src/reports.ts';
import { eligible, buildDeviceUser } from '../src/sync/engine.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9', DAY = 86_400_000;
async function world() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), alarms = new AlarmService(svc), life = new LifecycleService(svc);
  const gate = svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { email: 'boss@example.com' }); await auth.createAdmin(T, 'oper', PW, 'operator', 'system', { email: 'oper@example.com' }); await auth.createAdmin(T, 'viewer1', PW, 'viewer');
  let n = 0; const ev = (userId: string | undefined, over: any = {}) => svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'e' + ++n, time: new Date().toISOString(), type: 'access_denied', userId, credentialType: 'face', ...over });
  const mails = () => store.dueEmails(Date.now() + DAY, 200).filter(r => r.tenant === T).map(r => r.msg);
  return { store, svc, auth, alarms, life, gate, ev, mails };
}
const FACE = Buffer.from('a face template').toString('base64');

test('deleting with records kept: off every terminal and unable to transact, history and details stay, the card is free again, and biometric data goes after the set days', async () => {
  const { store, svc, gate, ev } = await world(), t0 = Date.parse('2027-02-01T08:00:00Z');
  assert.deepEqual(svc.deletedPolicy(T), { keepRecords: false, bioDays: 30 }, 'off until the client chooses it');
  for (const bad of [-1, 2.5, 5000, 'x']) assert.throws(() => svc.setDeletedPolicy(T, { keepRecords: true, bioDays: bad }), /whole number from 0 to 3650/);
  assert.deepEqual(svc.setDeletedPolicy(T, { keepRecords: true, bioDays: 30 }, 'boss'), { keepRecords: true, bioDays: 30 });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', employeeNo: 'E7', department: 'Stores', canHost: true, email: 'ann@example.com' });
  svc.addCredential(T, ann.id, { type: 'card', value: '11112222' }); svc.addCredential(T, ann.id, { type: 'pin', value: '4821' }); svc.addCredential(T, ann.id, { type: 'face', value: FACE }); svc.addCredential(T, ann.id, { type: 'fingerprint', value: FACE, format: 'iso' });
  ev(ann.id, { type: 'access_granted', time: new Date(t0 - DAY).toISOString() });
  const gone = svc.archivePerson(T, ann.id, 30, 'boss', t0);
  assert.deepEqual([gone.status, gone.deletedBy, gone.deletedAt, gone.bioUntil, gone.canHost, gone.department, gone.employeeNo], ['deleted', 'boss', '2027-02-01T08:00:00.000Z', '2027-03-03T08:00:00.000Z', undefined, 'Stores', 'E7']);
  assert.equal(eligible(gone, gate, store.listGroups(T)), false, 'on no terminal'); assert.ok(store.pending(T) > 0, 'and the terminals are told to remove them');
  assert.deepEqual(store.credentialsOf(T, ann.id).map(c => [c.type, !!c.revokedAt]).sort(), [['card', true], ['face', false], ['fingerprint', false], ['pin', true]], 'card and PIN withdrawn, biometric data held');
  // the card can go to someone else at once; the history still names the person
  const bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker' }); svc.addCredential(T, bob.id, { type: 'card', value: '11112222' });
  assert.equal(store.findEvents(T, { userIds: [ann.id] }).total, 1); assert.equal(store.getPerson(T, ann.id)!.lastName, 'Able');
  assert.throws(() => svc.archivePerson(T, ann.id, 30, 'boss', t0), /already deleted/); assert.throws(() => svc.savePerson(T, { ...gone, department: 'Yard' }, 'boss'), /restore them before changing/); assert.throws(() => svc.blockPerson(T, ann.id, 'x', 'boss'), /restore them first/);
  // day 29: still there. Day 30: removed for good, values and all.
  assert.equal(svc.purgeBiometrics(T, t0 + 29 * DAY), 0); assert.equal(store.credentialsOf(T, ann.id).filter(c => c.type === 'face' || c.type === 'fingerprint').length, 2);
  assert.equal(svc.purgeBiometrics(T, t0 + 30 * DAY + 1000), 1); assert.deepEqual(store.credentialsOf(T, ann.id).map(c => c.type).sort(), ['card', 'pin']); assert.ok(store.getPerson(T, ann.id)!.bioPurgedAt); assert.equal(svc.purgeBiometrics(T, t0 + 60 * DAY), 0, 'once');
  assert.ok((store.auditLog(T) as any[]).some(a => a.action === 'person.delete_keep' && a.actor === 'boss') && (store.auditLog(T) as any[]).some(a => a.action === 'person.biometrics_removed' && a.actor === 'system'));
  // 0 days: biometric data goes with the delete
  const cat = svc.savePerson(T, { firstName: 'Cat', lastName: 'Cole' }); svc.addCredential(T, cat.id, { type: 'face', value: FACE });
  const c = svc.archivePerson(T, cat.id, 0, 'boss', t0); assert.deepEqual([store.credentialsOf(T, cat.id).length, !!c.bioPurgedAt], [0, true]);
  // restored inside the period: back as Suspended with the face still on file; card and PIN must be issued again
  const dan = svc.savePerson(T, { firstName: 'Dan', lastName: 'Drew' }); svc.addCredential(T, dan.id, { type: 'face', value: FACE }); svc.addCredential(T, dan.id, { type: 'card', value: '33334444' });
  svc.archivePerson(T, dan.id, 30, 'boss', t0); const back = svc.restorePerson(T, dan.id, 'boss');
  assert.deepEqual([back.status, back.deletedAt, back.bioUntil], ['suspended', undefined, undefined]);
  const sent = buildDeviceUser(back, store.credentialsOf(T, dan.id), new SimulatorDriver().capabilities()).user; assert.deepEqual([sent.blocked, sent.cards, store.credentialsOf(T, dan.id).filter(c => c.type === 'face' && !c.revokedAt).length], [true, [], 1]);
  assert.equal(svc.purgeBiometrics(T, t0 + 90 * DAY), 0, 'a restored person keeps their biometric data'); assert.throws(() => svc.restorePerson(T, dan.id), /not deleted/);
  // a deleted person does not count towards the licence, and is in nobody's host list or active reports
  assert.equal(new LicenceService(store, 'supplier').usage(T).people, 1, 'only Bob is active');
});

test('block list: no access, and an attempt is an event of its own, an alarm naming the person, and a notice to the chosen users', async () => {
  const { store, svc, alarms, life, ev, mails } = await world();
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', employeeNo: 'E7', canHost: true, email: 'a@example.com' }), bob = svc.savePerson(T, { firstName: 'Bob', lastName: 'Baker' }); svc.addCredential(T, bob.id, { type: 'card', value: '55556666' });
  life.setSettings(T, { notices: { blocklist_use: ['boss', 'oper', 'viewer1'] } }, 'boss');
  assert.throws(() => svc.blockPerson(T, ann.id, '  ', 'boss'), /give the reason/); assert.throws(() => svc.unblockPerson(T, ann.id), /not on the block list/);
  const b = svc.blockPerson(T, ann.id, 'Dismissed for theft, 12 Feb', 'boss'); assert.deepEqual([b.status, b.blockReason, b.blockedBy, !!b.blockedAt, b.canHost], ['blacklist', 'Dismissed for theft, 12 Feb', 'boss', true, undefined]);
  assert.equal(buildDeviceUser(b, [], new SimulatorDriver().capabilities()).user.blocked, true, 'the terminals refuse them');
  svc.blockPerson(T, bob.id, 'Trespass notice', 'oper');
  alarms.setSettings(T, { triggers: ['door_forced'], issues: ['False alarm'] });     // whatever is ticked, the block list always raises
  // Ann tries her face twice; Bob's card is presented (the terminal reports the number, not the person)
  ev(ann.id, { reason: 'user disabled' }); ev(ann.id); ev(undefined, { credentialType: 'card', cardNumber: '55556666', reason: 'card blocked' });
  const bl = store.findEvents(T, { type: 'blocklist' }).rows; assert.deepEqual(bl.map(e => [e.userId, e.areaId]).sort(), [[ann.id, 'yard'], [ann.id, 'yard'], [bob.id, 'yard']].sort()); assert.match(bl.find(e => e.userId === ann.id && /disabled|Refused/.test(e.reason ?? ''))!.reason!, /^Refused\. On the block list: Dismissed for theft, 12 Feb$/);
  const open = alarms.list(T, { open: true }); assert.deepEqual(open.map(a => [a.what, a.personName, a.count, a.deviceName]).sort(), [['Block-listed person at a terminal', 'Ann Able', 2, 'Main gate'], ['Block-listed person at a terminal', 'Bob Baker', 1, 'Main gate']]);
  const m = mails().filter(x => x.rule === NOTICES.blocklist_use); assert.deepEqual(m.map(x => [x.to, x.subject]), [[['boss@example.com', 'oper@example.com'], 'BLOCK LIST: Ann Able (E7) at Main gate'], [['boss@example.com', 'oper@example.com'], 'BLOCK LIST: Bob Baker at Main gate']], 'one notice per person, not per attempt');
  assert.match(m[0].text, /Ann Able \(E7\) is on the block list and used Main gate \(yard\) on [\d-]+ [\d:]+\.\nReason for the block: Dismissed for theft, 12 Feb \(by boss\)\.\nThe terminal refused access: user disabled\.\nAn alarm is open on the alarm panel\./);
  // a terminal that lets them in anyway says so loudly
  life['lastNotice'].clear(); ev(bob.id, { type: 'access_granted' }); assert.match(mails().at(-1)!.text, /The terminal GRANTED access/); assert.match(store.findEvents(T, { type: 'blocklist' }).rows.find(e => /GRANTED/.test(e.reason ?? ''))!.reason!, /^ACCESS WAS GRANTED\. On the block list: Trespass notice$/);
  // off the block list: back as Suspended, and no more alarms
  const u = svc.unblockPerson(T, ann.id, 'boss'); assert.deepEqual([u.status, u.blockReason, u.blockedAt], ['suspended', undefined, undefined]);
  const before = store.findEvents(T, { type: 'blocklist' }).total; ev(ann.id); assert.equal(store.findEvents(T, { type: 'blocklist' }).total, before);
  assert.ok((store.auditLog(T) as any[]).some(a => a.action === 'person.block' && a.detail.includes('Dismissed for theft')) && (store.auditLog(T) as any[]).some(a => a.action === 'person.unblock'));
  // without the module: nothing is raised
  life.licensed = () => false; ev(bob.id); assert.equal(store.findEvents(T, { type: 'blocklist' }).total, before);
  // deleted while block-listed and kept on record, then restored: still on the block list
  svc.archivePerson(T, bob.id, 0, 'boss'); assert.equal(svc.restorePerson(T, bob.id, 'boss').status, 'blacklist');
});

test('records and block list over the API: the setting, Delete that keeps, Restore, deleting for good, rights, and the licence modules', async t => {
  const { store, svc, auth, alarms, life } = await world(), lic = new LicenceService(store, 'supplier'); life.licensed = (x, mod) => lic.has(x, mod); alarms.licensed = x => lic.has(x, 'emap');
  const server = createApi(svc, { auth, alarms, lifecycle: life, licence: lic, reports: new ReportService(store), loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), oper = await login('oper'), viewer = await login('viewer1');
  const mk = (first: string) => { const p = svc.savePerson(T, { firstName: first, lastName: 'Test' }); svc.addCredential(T, p.id, { type: 'face', value: FACE }); return p; };
  const a = mk('Ann'), b = mk('Bob'), c = mk('Cat'), status = (id: string) => store.getPerson(T, id)?.status;
  // Standard: neither module. Delete removes for good, as it always did; the block list is refused by name.
  lic.set(T, { level: 'standard' });
  assert.match((await call(boss, 'POST', 'settings/deleted-people', { keepRecords: true, bioDays: 30 })).json.error, /Deleted people stay on record, with biometric data kept for a set time is not part of your licence \(Standard\)/);
  assert.match((await call(boss, 'POST', `people/${a.id}/block`, { reason: 'x' })).json.error, /Block list, with an alarm and a notice when a block-listed person tries is not part of your licence/);
  assert.equal((await call(boss, 'PATCH', 'people/' + a.id, { status: 'blacklist' })).status, 403);
  svc.setDeletedPolicy(T, { keepRecords: true, bioDays: 30 });           // even if it was chosen while on a higher level
  assert.deepEqual([(await call(oper, 'DELETE', 'people/' + c.id)).json, status(c.id)], [{ ok: true, kept: false }, undefined]);
  // Enterprise
  lic.set(T, { level: 'enterprise' }); svc.setDeletedPolicy(T, { keepRecords: false, bioDays: 30 });
  assert.deepEqual([(await call(oper, 'POST', 'settings/deleted-people', { keepRecords: true, bioDays: 30 })).status, (await call(oper, 'GET', 'settings/deleted-people')).json], [403, { keepRecords: false, bioDays: 30 }], 'the setting is for admins');
  assert.deepEqual((await call(boss, 'POST', 'settings/deleted-people', { keepRecords: true, bioDays: 14 })).json, { keepRecords: true, bioDays: 14 });
  // an operator deletes: kept on record. The list still has the person, marked deleted.
  const del = await call(oper, 'DELETE', 'people/' + a.id); assert.deepEqual([del.json, status(a.id)], [{ ok: true, kept: true }, 'deleted']);
  const row = (await call(oper, 'GET', 'people')).json.find((p: any) => p.id === a.id); assert.deepEqual([row.status, row.deletedBy, !!row.bioUntil, row.credentials.filter((x: any) => !x.revokedAt).map((x: any) => x.type)], ['deleted', 'oper', true, ['face']]);
  assert.equal((await call(oper, 'PATCH', 'people/' + a.id, { department: 'X' })).status, 409);
  // restore: people edit right; a viewer cannot
  assert.equal((await call(viewer, 'POST', `people/${a.id}/restore`)).status, 403);
  assert.deepEqual([(await call(oper, 'POST', `people/${a.id}/restore`)).json.status, status(a.id)], ['suspended', 'suspended']);
  // deleting a record for good, where records are kept: an admin, on a person already deleted, or straight away with ?permanent=1
  await call(oper, 'DELETE', 'people/' + a.id); assert.equal((await call(oper, 'DELETE', 'people/' + a.id)).status, 403, 'an operator cannot remove the record itself');
  assert.deepEqual([(await call(boss, 'DELETE', 'people/' + a.id)).json, status(a.id), store.credentialsOf(T, a.id).length], [{ ok: true, kept: false }, undefined, 0]);
  assert.deepEqual([(await call(oper, 'DELETE', `people/${b.id}?permanent=1`)).status, (await call(boss, 'DELETE', `people/${b.id}?permanent=1`)).json.kept, status(b.id)], [403, false, undefined]);
  // a visitor is never kept on record this way
  const v = svc.savePerson(T, { firstName: 'Vis', lastName: 'Itor', kind: 'visitor' }); assert.equal((await call(oper, 'DELETE', 'people/' + v.id)).json.kept, false);
  // the block list: a reason is required; an attempt raises an alarm the guard sees; unblock
  const d = mk('Dan'); assert.match((await call(oper, 'POST', `people/${d.id}/block`, {})).json.error, /give the reason/); assert.equal((await call(viewer, 'POST', `people/${d.id}/block`, { reason: 'x' })).status, 403);
  const blk = await call(oper, 'POST', `people/${d.id}/block`, { reason: 'Banned from site' }); assert.deepEqual([blk.status, blk.json.status, blk.json.blockReason, blk.json.blockedBy, 'idHash' in blk.json], [200, 'blacklist', 'Banned from site', 'oper', false]);
  svc.ingestEvent(T, { deviceId: 'gate', deviceEventId: 'x1', time: new Date().toISOString(), type: 'access_denied', userId: d.id });
  const al = (await call(boss, 'GET', 'alarms')).json; assert.deepEqual([al.counts, al.alarms[0].what, al.alarms[0].personName], [{ open: 1, new: 1 }, 'Block-listed person at a terminal', 'Dan Test']);
  assert.deepEqual(Object.keys((await call(boss, 'GET', 'lifecycle/settings')).json.notices).includes('blocklist_use'), true);
  assert.equal((await call(oper, 'POST', `people/${d.id}/unblock`)).status, 403, 'anyone who edits people can block; only an admin takes someone off the list');
  assert.deepEqual([(await call(boss, 'POST', `people/${d.id}/unblock`)).json.status, status(d.id)], ['suspended', 'suspended']);
  // Global Flexible with only the block list: its notice is offered, the suspension rules and their notices are not
  lic.set(T, { level: 'flexible', features: ['blocklist'] });
  const fx = (await call(boss, 'GET', 'lifecycle/settings')).json; assert.deepEqual([Object.keys(fx.notices), fx.rules], [['blocklist_use'], false]);
  assert.equal((await call(boss, 'POST', 'lifecycle/run')).status, 403);
});
