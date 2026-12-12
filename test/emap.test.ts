import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService, runReport } from '../src/reports.ts';
import { AlarmService, DEFAULT_ISSUES, DEFAULT_TRIGGERS, ALARM_EVENTS } from '../src/alarms.ts';
import { EmapService, imageInfo, EMAP_ICONS } from '../src/emap.ts';
import { RoleService } from '../src/roles.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 't', PW = 'Correct-Horse-Battery-9';
const png = readFileSync(new URL('./fixtures/map.png', import.meta.url)), PIC = 'data:image/png;base64,' + png.toString('base64');
function world() {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), alarms = new AlarmService(svc), emaps = new EmapService(store);
  svc.addDevice(T, { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  svc.addDevice(T, { id: 'lab', name: 'Lab door', vendor: 'simulator', host: 'h2', areaId: 'lab', direction: 'in' });
  const ann = svc.savePerson(T, { firstName: 'Ann', lastName: 'Able' });
  let n = 0; const ev = (deviceId: string, type: any, over: any = {}) => svc.ingestEvent(T, { deviceId, deviceEventId: 'e' + ++n, time: new Date(Date.now() + n).toISOString(), type, ...over });
  return { store, svc, alarms, emaps, ann, ev };
}

test('alarm panel: chosen events raise alarms, repeats are counted not multiplied, and a guard records what it was from the account\'s own list', () => {
  const { alarms, ev, ann, store } = world();
  assert.deepEqual(alarms.settings(T), { triggers: DEFAULT_TRIGGERS, issues: DEFAULT_ISSUES }); assert.ok(DEFAULT_TRIGGERS.every(x => x in ALARM_EVENTS));
  // ordinary traffic is not an alarm; a forced door is
  ev('gate', 'access_granted', { userId: ann.id }); ev('gate', 'access_denied', { userId: ann.id }); assert.equal(alarms.list(T).length, 0);
  ev('gate', 'door_forced', { reason: 'sensor 1' }); ev('gate', 'door_forced'); ev('gate', 'door_forced'); ev('lab', 'antipassback', { userId: ann.id }); ev('gate', 'tamper');
  const open = alarms.list(T, { open: true });
  assert.deepEqual(open.map(a => [a.what, a.deviceName, a.areaId, a.count, a.status, a.personName ?? '']), [['Terminal tampered with', 'Main gate', 'yard', 1, 'new', ''], ['Anti-passback breach', 'Lab door', 'lab', 1, 'new', 'Ann Able'], ['Door forced open', 'Main gate', 'yard', 3, 'new', '']]);
  assert.deepEqual(alarms.counts(T), { open: 3, new: 3 }); assert.deepEqual(alarms.counts(T, new Set(['lab'])), { open: 1, new: 1 }); assert.equal(open[2].reason, 'sensor 1');
  const forced = open[2], apb = open[1];
  // acknowledge: one person takes it
  const ack = alarms.acknowledge(T, forced.id, 'guard1'); assert.deepEqual([ack.status, ack.acknowledgedBy, !!ack.acknowledgedAt], ['acknowledged', 'guard1', true]);
  assert.throws(() => alarms.acknowledge(T, forced.id, 'guard2'), /guard1 is already dealing with this alarm/); assert.deepEqual(alarms.counts(T), { open: 3, new: 2 });
  ev('gate', 'door_forced'); assert.equal(alarms.list(T, { open: true }).find(a => a.id === forced.id)!.count, 4, 'still the same alarm while it is open');
  // resolve: an issue from the list, notes where the issue says so
  assert.throws(() => alarms.resolve(T, forced.id, { issue: 'Aliens' }, 'guard1'), /choose the issue from the list/);
  assert.throws(() => alarms.resolve(T, forced.id, { issue: 'Other (see notes)' }, 'guard1'), /describe what happened/);
  const done = alarms.resolve(T, forced.id, { issue: 'door forced: checked, area secure', notes: ' Wind caught the door. ' }, 'guard1');
  assert.deepEqual([done.status, done.issue, done.notes, done.resolvedBy, done.acknowledgedBy], ['resolved', 'Door forced: checked, area secure', 'Wind caught the door.', 'guard1', 'guard1']);
  assert.throws(() => alarms.resolve(T, forced.id, { issue: 'False alarm' }, 'guard2'), /already closed by guard1/); assert.throws(() => alarms.acknowledge(T, forced.id, 'guard2'), /already closed/);
  const direct = alarms.resolve(T, apb.id, { issue: 'False alarm' }, 'guard2'); assert.deepEqual([direct.acknowledgedBy, direct.resolvedBy], ['guard2', 'guard2'], 'closing without acknowledging first counts as both');
  assert.throws(() => alarms.resolve(T, 99999, { issue: 'False alarm' }, 'x'), /alarm not found/); assert.throws(() => alarms.acknowledge(T, apb.id, 'x', new Set(['gate'])), /alarm not found/, 'not at a terminal outside the user type\'s area');
  ev('gate', 'door_forced'); assert.deepEqual(alarms.list(T, { open: true }).map(a => [a.what, a.count]), [['Door forced open', 1], ['Terminal tampered with', 1]], 'after closing, the next one is a new alarm');
  assert.equal(alarms.list(T).length, 4); assert.equal(alarms.list('other').length, 0);
  assert.ok((store.auditLog(T) as any[]).some(a => a.action === 'alarm.resolve' && a.actor === 'guard1' && a.detail.includes('Door forced: checked')));
  // a terminal going offline is an alarm; coming back is noted on it, and a person still closes it
  ev('lab', 'device_offline', { reason: 'no answer' }); ev('lab', 'device_online'); const off = alarms.list(T, { open: true }).find(a => a.type === 'device_offline')!; assert.ok(off.clearedAt && off.status === 'new');
  // the account's own settings: which events, and the issue list
  const set = alarms.setSettings(T, { triggers: ['access_denied'], issues: [' Wrong card ', 'wrong card', '', 'Visitor lost'] }, 'boss'); assert.deepEqual(set, { triggers: ['access_denied'], issues: ['wrong card', 'Visitor lost'] });
  ev('lab', 'door_forced'); ev('lab', 'access_denied', { userId: ann.id }); assert.deepEqual(alarms.list(T, { open: true })[0].what, 'Access refused'); assert.ok(!alarms.list(T, { open: true }).some(a => a.type === 'door_forced' && a.deviceId === 'lab'));
  assert.equal(alarms.resolve(T, alarms.list(T, { open: true })[0].id, { issue: 'Visitor lost' }, 'g').issue, 'Visitor lost');
  for (const bad of [{ triggers: ['nonsense'] }, { issues: [] }, { issues: ['  '] }, { issues: 'x' }, { issues: Array.from({ length: 51 }, (_, i) => 'i' + i) }]) assert.throws(() => alarms.setSettings(T, bad), /choose the events|issue list|at most 50/);
  alarms.licensed = () => false; ev('lab', 'access_denied'); assert.equal(alarms.list(T, { open: true }).filter(a => a.type === 'access_denied').length, 0, 'not raised without the module'); alarms.licensed = undefined;
  // the report: every alarm with who dealt with it
  const r = runReport({ store, reports: new ReportService(store) }, T, 'alarms', { from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() });
  assert.deepEqual(r.columns.map(c => c[1]).slice(0, 4), ['Raised', 'Alarm', 'Terminal', 'Area']);
  assert.ok((r.rows as any[]).some(x => x.what === 'Door forced open' && x.resolvedBy === 'guard1' && x.issue === 'Door forced: checked, area secure' && x.notes === 'Wind caught the door.' && x.count === 4) && (r.rows as any[]).some(x => x.status === 'not yet seen'));
  assert.equal(runReport({ store, reports: new ReportService(store) }, T, 'alarms', { deviceId: 'lab' }).rows.every((x: any) => x.device === 'Lab door'), true);
});

test('e-maps: pictures in a tree, terminals and links placed on them, and each icon green or red by what is happening', () => {
  const { emaps, alarms, ev, store, ann } = world();
  assert.deepEqual([imageInfo(png)?.type, imageInfo(readFileSync(new URL('./fixtures/logo.jpg', import.meta.url)))?.type, imageInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), imageInfo(Buffer.from('GIF89a'))], ['png', 'jpeg', undefined, undefined]);
  for (const [bad, why] of [[{ name: 'Site' }, /choose the picture/], [{ name: '', image: PIC }, /give the map a name/], [{ name: 'Site', image: 'data:image/svg+xml;base64,PHN2Zz4=' }, /PNG or JPEG/], [{ name: 'Site', image: 'data:image/png;base64,' + Buffer.from('not a picture at all').toString('base64') }, /not a PNG or JPEG/], [{ name: 'Site', image: 'data:image/jpeg;base64,' + png.toString('base64') }, /not a PNG or JPEG/]] as const) assert.throws(() => emaps.save(T, bad), why);
  const site = emaps.save(T, { name: 'Site plan', image: PIC }, 'boss'), b1 = emaps.save(T, { name: 'Building 1', parentId: site.id, image: PIC }), f1 = emaps.save(T, { name: 'Building 1, floor 1', parentId: b1.id, image: PIC });
  assert.deepEqual([site.image!.type, site.image!.width > 0, emaps.image(T, site.id).data.equals(png), emaps.list(T).map(m => [m.name, m.parentId ?? ''])], ['png', true, true, [['Building 1', site.id], ['Building 1, floor 1', b1.id], ['Site plan', '']]]);
  assert.throws(() => emaps.save(T, { name: 'site plan', image: PIC }), /already exists/); assert.throws(() => emaps.save(T, { id: site.id, parentId: f1.id }), /cannot be placed under itself/); assert.throws(() => emaps.save(T, { id: site.id, parentId: 'nope' }), /was not found/);
  // placing things
  const at = (kind: string, ref: string, x: number, y: number, icon = 'door') => ({ kind, ref, x, y, icon });
  for (const [items, why] of [[[at('device', 'ghost', .5, .5)], /no longer exists/], [[at('map', site.id, .5, .5)], /must open another map/], [[at('device', 'gate', 1.2, .5)], /on the picture/], [[at('device', 'gate', .5, .5, 'rocket')], /icon from the list/], [[at('device', 'gate', .1, .1), at('device', 'gate', .2, .2)], /placed twice/], [[{ kind: 'widget', ref: 'x', x: 0, y: 0, icon: 'door' }], /terminal or a link/]] as const) assert.throws(() => emaps.save(T, { id: site.id, items }), why);
  emaps.save(T, { id: site.id, items: [at('device', 'gate', 0.12345678, 0.9, 'gate'), { ...at('map', b1.id, 0.6, 0.4, 'building'), label: 'Admin block' }] });
  emaps.save(T, { id: f1.id, items: [at('device', 'lab', 0.5, 0.5, 'door')] });
  assert.deepEqual(emaps.list(T).find(m => m.id === site.id)!.items.map(i => [i.kind, i.ref, i.x, i.y, i.icon, i.label ?? '']), [['device', 'gate', 0.1235, 0.9, 'gate', ''], ['map', b1.id, 0.6, 0.4, 'building', 'Admin block']]);
  assert.equal(emaps.save(T, { id: site.id, name: 'Site plan (north)' }).items.length, 2, 'renaming keeps what was placed'); assert.ok('turnstile' in EMAP_ICONS && 'building' in EMAP_ICONS);

  // live: all quiet is green; the last event is shown at its terminal
  const st = (over: Record<string, any> = {}) => [{ id: 'gate', name: 'Main gate', vendor: 'simulator', online: true, ...over.gate }, { id: 'lab', name: 'Lab door', vendor: 'simulator', online: true, ...over.lab }] as any[];
  const live = (over = {}, devs?: Set<string>) => emaps.live(T, st(over), alarms.list(T, { open: true }), devs);
  ev('gate', 'access_granted', { userId: ann.id });
  let l = live(); assert.deepEqual([l.devices.gate.state, l.devices.lab.state, l.devices.gate.last?.type, l.devices.gate.last?.who, Object.values(l.maps).map(m => m.attention)], ['ok', 'ok', 'access_granted', 'Ann Able', [false, false, false]]);
  // an alarm at the lab door: red there, and red all the way up the maps that lead to it
  ev('lab', 'door_forced'); ev('lab', 'door_forced'); l = live();
  assert.deepEqual([l.devices.lab.state, l.devices.lab.why, l.devices.lab.alarms, l.devices.lab.newAlarms, l.devices.gate.state], ['alarm', ['Door forced open (2 times)'], 1, 1, 'ok']);
  assert.deepEqual([l.maps[f1.id].attention, l.maps[b1.id].attention, l.maps[site.id].attention], [true, true, true], 'the floor, its building, and the site plan that links to the building');
  const id = alarms.list(T, { open: true })[0].id; alarms.acknowledge(T, id, 'g'); assert.deepEqual([live().devices.lab.state, live().devices.lab.newAlarms], ['alarm', 0], 'still red until it is closed');
  alarms.resolve(T, id, { issue: 'False alarm' }, 'g'); assert.deepEqual([live().devices.lab.state, live().maps[site.id].attention], ['ok', false]);
  // an error: a terminal that does not answer is red without any alarm; one still being checked is neither
  l = live({ gate: { online: false, error: 'timeout' }, lab: { online: false, checking: true } }); assert.deepEqual([l.devices.gate.state, l.devices.gate.why, l.devices.lab.state, l.maps[site.id].attention, l.maps[f1.id].attention], ['error', ['The terminal is not answering'], 'unknown', true, false]);
  assert.deepEqual(Object.keys(live({}, new Set(['gate'])).devices), ['gate'], 'a user type limited to an area sees only its terminals');
  // a terminal is removed, a map is removed: nothing is left pointing at them
  emaps.remove(T, b1.id, 'boss'); assert.deepEqual(emaps.list(T).map(m => [m.name, m.parentId ?? '', m.items.map(i => i.kind)]), [['Building 1, floor 1', site.id, ['device']], ['Site plan (north)', '', ['device']]], 'the floor moves up; the link is gone');
  assert.throws(() => emaps.image(T, b1.id), /map not found/); assert.equal(store.getEmapImage(T, b1.id), undefined);
});

test('e-map and alarms over the API: guards respond, only admins draw maps and change the lists, and limits by area hold', async t => {
  const { svc, store, alarms, emaps, ev } = world(), auth = new AuthService(store), roles = new RoleService(store);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'guard1', PW, 'guard'); await auth.createAdmin(T, 'viewer1', PW, 'viewer'); await auth.createAdmin(T, 'desk', PW, 'receptionist');
  const yard = roles.save(T, { name: 'Yard guard', base: 'operator', access: { emap: 'v', alarms: 've' }, areas: ['yard'] }, 'boss'); await auth.createAdmin(T, 'yardguard', PW, yard.id);
  const server = createApi(svc, { auth, alarms, emaps, reports: new ReportService(store), loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, type: r.headers.get('content-type'), json: (await r.clone().json().catch(() => ({}))) as any, bytes: Buffer.from(await r.arrayBuffer()) }; };
  const boss = await login('boss'), guard = await login('guard1'), viewer = await login('viewer1'), desk = await login('desk'), yg = await login('yardguard');
  assert.equal((await call(guard, 'GET', 'me')).json.typeLabel, 'Security guard');
  // maps: an admin draws them, everyone with the screen sees them, the picture comes back as a picture
  const site = await call(boss, 'POST', 'emaps', { name: 'Site plan', image: PIC, items: [{ kind: 'device', ref: 'gate', x: .2, y: .3, icon: 'gate' }, { kind: 'device', ref: 'lab', x: .7, y: .6, icon: 'door' }] }); assert.equal(site.status, 201);
  assert.deepEqual([(await call(guard, 'POST', 'emaps', { name: 'X', image: PIC })).status, (await call(guard, 'PATCH', 'emaps/' + site.json.id, { name: 'X' })).status, (await call(guard, 'DELETE', 'emaps/' + site.json.id)).status, (await call(desk, 'GET', 'emaps')).status], [403, 403, 403, 403]);
  const seen = (await call(guard, 'GET', 'emaps')).json; assert.deepEqual([seen.maps.length, seen.maps[0].items.length, seen.canEdit, seen.icons.turnstile, seen.devices.map((d: any) => d.name)], [1, 2, false, 'Turnstile', ['Main gate', 'Lab door']]);
  assert.equal((await call(boss, 'GET', 'emaps')).json.canEdit, true);
  const img = await call(guard, 'GET', `emaps/${site.json.id}/image`); assert.deepEqual([img.status, img.type, img.bytes.equals(png)], [200, 'image/png', true]);
  assert.equal((await fetch(url + `emaps/${site.json.id}/image`)).status, 401, 'not without signing in');
  // alarms: a guard and a viewer both see them; only the guard responds
  ev('gate', 'door_forced'); ev('lab', 'tamper');
  const list = (await call(guard, 'GET', 'alarms')).json; assert.deepEqual([list.alarms.length, list.counts, list.issues.length > 3], [2, { open: 2, new: 2 }, true]);
  assert.deepEqual((await call(viewer, 'GET', 'alarms/count')).json, { open: 2, new: 2 }); const gate = list.alarms.find((a: any) => a.deviceId === 'gate'), lab = list.alarms.find((a: any) => a.deviceId === 'lab');
  assert.deepEqual([(await call(viewer, 'POST', `alarms/${gate.id}/acknowledge`)).status, (await call(desk, 'GET', 'alarms')).status, (await call(desk, 'POST', `alarms/${gate.id}/resolve`, { issue: 'False alarm' })).status], [403, 403, 403]);
  const live = (await call(guard, 'GET', 'emaps/live')).json; assert.deepEqual([live.devices.gate.state, live.devices.lab.state, live.maps[site.json.id].attention], ['alarm', 'alarm', true]);
  assert.equal((await call(guard, 'POST', `alarms/${gate.id}/acknowledge`)).json.acknowledgedBy, 'guard1');
  const closed = await call(guard, 'POST', `alarms/${gate.id}/resolve`, { issue: 'False alarm', notes: 'Delivery driver leaned on the gate.' }); assert.deepEqual([closed.status, closed.json.resolvedBy, closed.json.issue], [200, 'guard1', 'False alarm']);
  assert.deepEqual([(await call(guard, 'GET', 'alarms')).json.alarms.length, (await call(guard, 'GET', 'alarms?show=all')).json.alarms.length, (await call(guard, 'GET', 'emaps/live')).json.devices.gate.state], [1, 2, 'ok']);
  // a guard limited to the yard: the yard's terminal, the yard's alarms, nothing of the lab
  const y = (await call(yg, 'GET', 'emaps')).json; assert.deepEqual([y.maps[0].items.map((i: any) => i.ref), y.devices.map((d: any) => d.id), Object.keys((await call(yg, 'GET', 'emaps/live')).json.devices)], [['gate'], ['gate'], ['gate']]);
  assert.deepEqual([(await call(yg, 'GET', 'alarms')).json.alarms.length, (await call(yg, 'GET', 'alarms/count')).json.open, (await call(yg, 'POST', `alarms/${lab.id}/resolve`, { issue: 'False alarm' })).status], [0, 0, 404]);
  // settings: admins only
  assert.deepEqual([(await call(guard, 'GET', 'alarms/settings')).status, (await call(guard, 'POST', 'alarms/settings', { issues: ['x'] })).status], [200, 403]);
  const set = await call(boss, 'POST', 'alarms/settings', { issues: ['False alarm', 'Contractor without permit'], triggers: ['door_forced', 'tamper', 'access_denied'] }); assert.deepEqual([set.status, set.json.issues, set.json.events.tamper], [200, ['False alarm', 'Contractor without permit'], 'Terminal tampered with']);
  assert.equal((await call(guard, 'POST', `alarms/${lab.id}/resolve`, { issue: 'Contractor without permit' })).json.issue, 'Contractor without permit');
  // the report
  const rep = await call(boss, 'GET', 'reports/alarms?format=csv'); assert.equal(rep.status, 200); assert.ok(rep.bytes.toString().includes('Delivery driver leaned on the gate.') && rep.bytes.toString().includes('Contractor without permit'));
});
