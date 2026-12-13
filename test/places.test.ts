import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ProfileService } from '../src/profiles.ts';
import { ReportScheduler } from '../src/schedules.ts';
import { ReportService } from '../src/reports.ts';
import { eligible } from '../src/sync/engine.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9';
function world() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]);
  const dev = (id: string, areaId: string) => svc.addDevice(T, { id, name: id, vendor: 'simulator', host: id, areaId, direction: 'in' });
  const d = { gate: dev('gate', 'yard'), lobby: dev('lobby', 'lobby'), lab: dev('lab', 'lab'), store1: dev('store1', 'stores'), shed: dev('shed', 'shed') };
  return { store, svc, d };
}

test('places: Corporate > campus > building > floor > area with any level skipped, and a group that picks a place opens every area under it', () => {
  const { svc, store, d } = world(), sorted = (x: string[]) => [...x].sort();
  // Head office campus > Admin block > Ground floor > lobby ; Admin block > lab (no floor) ; Warehouse (a building straight under Corporate) > stores ; yard on the campus itself ; shed nowhere
  const campus = svc.savePlace(T, { type: 'campus', name: 'Head office' }, 'boss'), admin = svc.savePlace(T, { type: 'building', name: 'Admin block', parentId: campus.id }), ground = svc.savePlace(T, { type: 'floor', name: 'Ground floor', parentId: admin.id });
  const wh = svc.savePlace(T, { type: 'building', name: 'Warehouse' }), mezz = svc.savePlace(T, { type: 'floor', name: 'Mezzanine', parentId: campus.id });   // a floor straight under a campus: the building level skipped
  for (const [bad, why] of [[{ type: 'campus', name: 'X', parentId: admin.id }, /a campus cannot go under a building: it belongs under Corporate/], [{ type: 'building', name: 'X', parentId: ground.id }, /a building cannot go under a floor/], [{ type: 'floor', name: 'X', parentId: mezz.id }, /a floor cannot go under a floor/],
    [{ type: 'wing', name: 'X' }, /campus, building or floor/], [{ type: 'floor', name: ' ' }, /give it a name/], [{ type: 'building', name: 'admin BLOCK', parentId: campus.id }, /already a building called/], [{ type: 'floor', name: 'X', parentId: 'nope' }, /was not found/]] as const) assert.throws(() => svc.savePlace(T, bad), why);
  assert.equal(svc.savePlace(T, { type: 'building', name: 'Admin block' }).name, 'Admin block', 'the same name somewhere else is fine');
  svc.placeArea(T, 'lobby', ground.id, 'boss'); svc.placeArea(T, 'lab', admin.id); svc.placeArea(T, 'stores', wh.id); svc.placeArea(T, 'yard', campus.id);
  assert.throws(() => svc.placeArea(T, 'atlantis', campus.id), /area not found/); assert.throws(() => svc.placeArea(T, 'lab', 'nope'), /was not found/);
  assert.deepEqual([svc.areasUnder(T, campus.id), svc.areasUnder(T, admin.id), svc.areasUnder(T, ground.id), svc.areasUnder(T, wh.id), svc.areaNames(T)], [['lab', 'lobby', 'yard'], ['lab', 'lobby'], ['lobby'], ['stores'], ['lab', 'lobby', 'shed', 'stores', 'yard']]);
  // groups: one by building, one by campus plus an area picked by hand
  const gAdmin = svc.saveGroup(T, { name: 'Admin block', placeIds: [admin.id], areaIds: [] }), gAll = svc.saveGroup(T, { name: 'Campus and shed', placeIds: [campus.id], areaIds: ['shed'] });
  assert.deepEqual([sorted(gAdmin.areaIds), gAdmin.ownAreaIds, sorted(gAll.areaIds), gAll.ownAreaIds], [['lab', 'lobby'], [], ['lab', 'lobby', 'shed', 'yard'], ['shed']]);
  assert.throws(() => svc.saveGroup(T, { name: 'X', placeIds: ['nope'] }), /places from the list/);
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able', accessGroupIds: [gAdmin.id] }), on = () => Object.entries(d).filter(([, dev]) => eligible(ann, dev, store.listGroups(T))).map(([k]) => k).sort();
  assert.deepEqual(on(), ['lab', 'lobby']);
  // an area added to the building later is opened by the group without touching the group
  svc.placeArea(T, 'shed', admin.id); assert.deepEqual([sorted(store.listGroups(T).find(g => g.id === gAdmin.id)!.areaIds), on()], [['lab', 'lobby', 'shed'], ['lab', 'lobby', 'shed']]);
  // an area moved out of the building is closed again; a whole floor moved to the warehouse takes its areas along
  svc.placeArea(T, 'shed', null); assert.deepEqual(on(), ['lab', 'lobby']);
  svc.savePlace(T, { id: ground.id, name: 'Ground floor', parentId: wh.id }); assert.deepEqual([on(), svc.areasUnder(T, wh.id)], [['lab'], ['lobby', 'stores']]);
  svc.savePlace(T, { id: ground.id, name: 'Ground floor', parentId: admin.id });
  // a clone keeps the places and the hand-picked areas; a group without places is exactly as before
  const copy = svc.cloneGroup(T, gAll.id, 'Campus and shed B'); assert.deepEqual([copy.placeIds, copy.ownAreaIds, sorted(copy.areaIds)], [[campus.id], ['shed'], ['lab', 'lobby', 'shed', 'yard']]);
  const plain = svc.saveGroup(T, { name: 'Yard only', areaIds: ['yard'] }); assert.deepEqual([plain.areaIds, plain.placeIds, plain.ownAreaIds], [['yard'], undefined, undefined]);
  // a building is removed: its floor and its areas move up to the campus, and groups that picked the building lose that pick
  svc.deletePlace(T, admin.id, 'boss'); const v = svc.places(T);
  assert.deepEqual([v.nodes.find(n => n.id === ground.id)!.parentId, v.areas.lab, svc.areasUnder(T, campus.id), store.listGroups(T).find(g => g.id === gAdmin.id)!.placeIds, store.listGroups(T).find(g => g.id === gAdmin.id)!.areaIds, on()], [campus.id, campus.id, ['lab', 'lobby', 'yard'], [], [], []]);
  assert.throws(() => svc.deletePlace(T, admin.id), /place not found/);
  // the access chart goes by the same areas
  assert.deepEqual(new ProfileService(svc).chart(T, 'group', gAll.id).areas.map(a => a.areaId), ['lab', 'lobby', 'shed', 'yard']);
  assert.ok(['place.create', 'place.update', 'place.area', 'place.delete'].every(a => (store.auditLog(T, 500) as any[]).some(x => x.action === a)));
});

test('own access: with the option on, a user cannot change their own groups, profile or roster, unless they are the owner or a system admin', async t => {
  const { svc, store } = world(), auth = new AuthService(store), profiles = new ProfileService(svc);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator', 'system', { email: 'Olga@Example.com' }); await auth.createAdmin(T, 'oper2', PW, 'operator');
  const g = svc.saveGroup(T, { name: 'Yard', areaIds: ['yard'] }), g2 = svc.saveGroup(T, { name: 'Lab', areaIds: ['lab'] }), prof = svc.saveProfile(T, { name: 'Everything', groupIds: [g.id, g2.id] });
  const olga = svc.savePerson(T, { firstName: 'Olga', lastName: 'Operator', employeeNo: 'E20', email: 'olga@example.com', accessGroupIds: [g.id] }), pete = svc.savePerson(T, { firstName: 'Pete', lastName: 'Other', employeeNo: 'E21', accessGroupIds: [g.id] }), bossP = svc.savePerson(T, { firstName: 'Bea', lastName: 'Boss', employeeNo: 'E1' });
  const server = createApi(svc, { auth, profiles, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), oper = await login('oper'), oper2 = await login('oper2'), today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
  // who is who: by the account's email address, or by a link an admin sets with an employee number
  assert.deepEqual([auth.selfOf(T, 'oper'), auth.selfOf(T, 'oper2'), auth.selfOf(T, 'boss')], [olga.id, undefined, undefined]);
  assert.match((await call(boss, 'POST', 'admins/oper2/self', { ref: 'E99' })).json.error, /nobody on file has that/);
  assert.equal((await call(boss, 'POST', 'admins/oper2/self', { ref: 'e21' })).status, 200); assert.equal((await call(boss, 'POST', 'admins/boss/self', { ref: 'E1' })).status, 200);
  assert.deepEqual([auth.selfOf(T, 'oper2'), (await call(boss, 'GET', 'admins')).json.find((u: any) => u.username === 'oper2').selfName], [pete.id, 'Pete Other']);
  // off by default: an operator may give themselves a group
  assert.deepEqual((await call(oper, 'GET', 'settings/self-access')).json, { locked: false });
  assert.equal((await call(oper, 'PATCH', 'people/' + olga.id, { accessGroupIds: [g.id, g2.id] })).status, 200); svc.savePerson(T, { ...store.getPerson(T, olga.id)!, accessGroupIds: [g.id] });
  // only a top admin switches it on
  assert.equal((await call(oper, 'POST', 'settings/self-access', { locked: true })).status, 403); assert.deepEqual((await call(boss, 'POST', 'settings/self-access', { locked: true })).json, { locked: true });
  // now: not their own groups, profile, roster or end date. Everything else on their own record, and other people's access, still works.
  for (const [m, p, body] of [['PATCH', 'people/' + olga.id, { accessGroupIds: [g.id, g2.id] }], ['PATCH', 'people/' + olga.id, { accessGroupIds: [] }], ['POST', `people/${olga.id}/profile`, { profileId: prof.id }], ['POST', `people/${olga.id}/roster`, { from: today, profileId: prof.id }], ['PATCH', 'people/' + olga.id, { expiresAt: '2099-01-01T00:00:00Z' }]] as const) {
    const r = await call(oper, m, p, body); assert.deepEqual([r.status, r.json.error], [403, 'You cannot change your own access rights. Ask a system admin to do it.'], `${m} ${p}`);
  }
  assert.deepEqual(store.getPerson(T, olga.id)!.accessGroupIds, [g.id]);
  assert.equal((await call(oper, 'PATCH', 'people/' + olga.id, { department: 'Security', accessGroupIds: [g.id] })).status, 200, 'saving her own form with the groups unchanged is fine');
  assert.equal((await call(oper, 'PATCH', 'people/' + pete.id, { accessGroupIds: [g.id, g2.id] })).status, 200); assert.equal((await call(oper, 'POST', `people/${pete.id}/profile`, { profileId: prof.id })).status, 200);
  assert.equal((await call(oper2, 'POST', `people/${pete.id}/profile`, { profileId: null })).status, 403, 'the same for the account linked by employee number');
  // a colleague can do it for her; the system admin can do their own
  assert.equal((await call(oper2, 'PATCH', 'people/' + olga.id, { accessGroupIds: [g.id, g2.id] })).status, 200);
  assert.equal((await call(boss, 'POST', `people/${bossP.id}/profile`, { profileId: prof.id })).status, 200);
  assert.ok((store.auditLog(T, 200) as any[]).some(a => a.action === 'access.self_lock') && (store.auditLog(T, 200) as any[]).some(a => a.action === 'admin.self'));
});

test('a scheduled report can go to user accounts, at the address on each account', async () => {
  const { svc, store } = world(), auth = new AuthService(store), sched = new ReportScheduler({ store, reports: new ReportService(store) } as any, () => true);
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { email: 'boss@example.com' }); await auth.createAdmin(T, 'nomail', PW, 'viewer');
  const base = { name: 'Morning doors', report: 'transactions', period: 'last30', frequency: 'daily', time: '06:00', format: 'csv' };
  assert.throws(() => sched.save(T, { ...base, recipients: '' }), /at least one email address, or tick at least one user/); assert.throws(() => sched.save(T, { ...base, users: ['ghost'] }), /no user "ghost"/);
  const s = sched.save(T, { ...base, recipients: 'ops@example.com', users: ['boss', 'nomail'] }); assert.deepEqual([s.recipients, s.users], [['ops@example.com'], ['boss', 'nomail']]);
  assert.match(sched.runNow(T, s.id, 'boss').result, /Queued for 2 recipient/); assert.deepEqual(store.dueEmails(Date.now() + 1000).at(-1)!.msg.to.sort(), ['boss@example.com', 'ops@example.com']);
  const only = sched.save(T, { ...base, name: 'Users only', recipients: '', users: ['nomail'] }); assert.match(sched.runNow(T, only.id, 'boss').result, /none of the users chosen has an email address/);
});
