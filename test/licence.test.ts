import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { TnaService } from '../src/tna.ts';
import { VisitService } from '../src/visits.ts';
import { AreaMonitor } from '../src/areas.ts';
import { PRODUCTS, productFeatures, checkProducts, LicenceService, FEATURES } from '../src/licence.ts';
import { eligible } from '../src/sync/engine.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const TRB = ['tna', 'alerts', 'pdf', 'schedules', 'branding', 'import', 'idcards', 'board', 'timeformat', 'masterfile', 'audit', 'ownaccess', 'filenames', 'extension', 'eventsdash', 'structure', 'repwriter', 'tnaplus'], TRP = ['tna', 'alerts', 'pdf', 'schedules', 'branding', 'import', 'idcards', 'shiftreg', 'board', 'timeformat', 'masterfile', 'audit', 'ownaccess', 'filenames', 'extension', 'eventsdash', 'structure', 'repwriter', 'tnaplus'];
const PW = 'Correct-Horse-Battery-9', NOW = Date.parse('2026-12-12T10:00:00Z');
function setup(platform: string | undefined = 'supplier') {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), lic = new LicenceService(store, platform);
  if (lic.enabled) svc.limits = { person: t => lic.checkAdd(t, 'person'), device: t => lic.checkAdd(t, 'device') };
  return { store, svc, lic };
}

test('licence: levels decide the modules, Global Flexible is ticked per client, and the level table can be changed', () => {
  const { lic, svc } = setup(); svc.savePerson('acme', { firstName: 'A', lastName: 'B' });
  assert.deepEqual(lic.state('acme', NOW).status, 'unlicensed'); assert.equal(lic.has('acme', 'tna', NOW), true, 'a client from before licensing keeps everything until a licence is set');
  assert.equal(lic.state('acme', NOW).ai, false, 'except AI, which always needs the supplier\'s explicit yes');
  lic.set('acme', { level: 'basic', maxPeople: 10, maxDevices: 2, term: 'monthly', validTo: '2027-01-31' }, 'sa');
  let s = lic.state('acme', NOW); assert.deepEqual([s.status, s.levelName, s.features, s.maxPeople, s.maxDevices, s.people, s.readOnly, s.ai], ['active', 'Basic', ['access', 'tna', 'pdf', 'roles', 'import', 'sso', 'tnaplus'], 10, 2, 1, false, false]);
  assert.throws(() => lic.require('acme', 'visitors', NOW), /Visitors and contractors is not part of your licence \(Basic\)\. Contact your supplier/);
  lic.set('acme', { level: 'standard' }); s = lic.state('acme', NOW);
  assert.deepEqual([s.features, s.maxPeople, s.validTo], [['access', 'tna', 'alerts', 'pdf', 'schedules', 'branding', 'roles', 'apb', 'import', 'apbreports', 'sso', 'rollcall', 'selfenrol', 'shiftreg', 'board', 'accessplus', 'leave', 'timeformat', 'masterfile', 'audit', 'ownaccess', 'filenames', 'extension', 'eventsdash', 'structure', 'tnaplus'], null, undefined], 'no limits and no end date unless given');
  lic.set('acme', { level: 'enterprise', ai: true }); assert.deepEqual([lic.state('acme', NOW).features.length, lic.state('acme', NOW).ai], [Object.keys(FEATURES).length, true]);
  lic.set('acme', { level: 'enterprise' }); assert.equal(lic.state('acme', NOW).ai, false, 'AI is in the level but the supplier has not switched it on for this client');
  lic.set('acme', { level: 'flexible', features: ['apb', 'tna'], ai: true }); assert.deepEqual([lic.state('acme', NOW).features, lic.state('acme', NOW).ai], [['tna', 'apb'], false], 'AI ticked without the AI module does nothing');
  lic.set('acme', { level: 'flexible', features: ['ai'], ai: true }); assert.equal(lic.state('acme', NOW).ai, true);
  // the supplier moves a module into Basic
  lic.setLevels({ basic: ['visitors'], standard: ['visitors', 'tna'], enterprise: Object.keys(FEATURES) }, 'sa');
  lic.set('acme', { level: 'basic' }); assert.deepEqual(lic.state('acme', NOW).features, ['access', 'visitors']);
  for (const [bad, re] of [[{ level: 'gold' }, /choose a level/], [{ level: 'basic', maxPeople: -1 }, /whole number/], [{ level: 'basic', maxDevices: 1.5 }, /whole number/], [{ level: 'basic', term: 'weekly' }, /monthly or annual/],
    [{ level: 'basic', validTo: '31/01/2027' }, /2027-01-31/], [{ level: 'flexible', features: ['teleport'] }, /unknown module/]] as const) assert.throws(() => lic.set('acme', bad), re, JSON.stringify(bad));
  assert.throws(() => lic.setLevels({ basic: ['x'], standard: [], enterprise: [] }), /not valid/); assert.throws(() => lic.set('supplier', { level: 'basic' }), /platform tenant needs no licence/);
  assert.deepEqual([lic.state('supplier', NOW).status, lic.state('supplier', NOW).ai, lic.state('supplier', NOW).maxPeople], ['platform', true, null]);
  const off = setup('').lic; assert.deepEqual([off.enabled, off.state('anyone', NOW).status, off.has('anyone', 'ai', NOW)], [false, 'off', true], 'no platform tenant named: licensing is off and everything is allowed');
});

test('licence: the numbers of active people and terminals are held to what was bought', () => {
  const { lic, svc, store } = setup();
  const a = svc.savePerson('acme', { firstName: 'A', lastName: 'One' }), b = svc.savePerson('acme', { firstName: 'B', lastName: 'Two' });
  svc.addDevice('acme', { id: 'd1', name: 'Gate', vendor: 'simulator', host: 'h' });
  lic.set('acme', { level: 'standard', maxPeople: 3, maxDevices: 1 });
  svc.savePerson('acme', { firstName: 'C', lastName: 'Three' });
  assert.throws(() => svc.savePerson('acme', { firstName: 'D', lastName: 'Four' }), /Your licence allows 3 active people and you have 3\. Suspend or remove someone, or contact your supplier for more\./);
  svc.savePerson('acme', { firstName: 'V', lastName: 'Visitor', kind: 'visitor' }); svc.savePerson('acme', { firstName: 'S', lastName: 'Suspended', status: 'suspended' });
  assert.equal(lic.usage('acme').people, 3, 'visitors and suspended people are not counted');
  svc.savePerson('acme', { ...store.getPerson('acme', a.id)!, phone: '0821234567' });              // editing someone who already counts is always fine
  svc.savePerson('acme', { ...store.getPerson('acme', b.id)!, status: 'suspended' });               // freeing a place
  const d = svc.savePerson('acme', { firstName: 'D', lastName: 'Four' });
  assert.throws(() => svc.savePerson('acme', { ...store.getPerson('acme', b.id)!, status: 'active' }), /allows 3 active people/, 're-activating needs a free place too');
  const v = store.listPeople('acme').find(p => p.kind === 'visitor')!; assert.throws(() => svc.savePerson('acme', { ...v, kind: 'employee' }), /allows 3 active people/, 'so does turning a visitor into staff');
  assert.throws(() => svc.addDevice('acme', { id: 'd2', name: 'Dock', vendor: 'simulator', host: 'h' }), /Your licence allows 1 terminal\(s\) and you have 1\./);
  // the supplier lowers the limit below what is in use: nothing breaks, the client is told, nothing more can be added
  lic.set('acme', { level: 'standard', maxPeople: 2, maxDevices: 1 });
  const s = lic.state('acme', NOW); assert.equal(s.readOnly, false); assert.match(s.message!, /over your licence: 3 active people \(licence: 2\)\. Nothing stops working/);
  svc.savePerson('acme', { ...store.getPerson('acme', d.id)!, department: 'Stores' });
  svc.savePerson('other', { firstName: 'X', lastName: 'Y' }); assert.equal(lic.usage('other').people, 1, 'another client is counted on its own');
});

test('licence: monthly and annual terms, warning, grace, expiry and suspension', () => {
  const { lic, svc } = setup(); svc.savePerson('acme', { firstName: 'A', lastName: 'B' });
  const at = (d: string) => Date.parse(d + 'T10:00:00Z'), st = (d: string) => { const s = lic.state('acme', at(d)); return [s.status, s.readOnly, s.daysLeft]; };
  lic.set('acme', { level: 'enterprise', term: 'monthly', validTo: '2026-12-31', ai: true });
  assert.deepEqual(st('2026-12-12'), ['expiring', false, 19].map((v, i) => i === 0 ? 'active' : v)); assert.deepEqual(st('2026-12-20'), ['expiring', false, 11]);
  assert.match(lic.state('acme', at('2026-12-31')).message!, /ends on 2026-12-31 \(today\)/);
  assert.deepEqual(st('2027-01-03'), ['grace', false, -3]); assert.match(lic.state('acme', at('2027-01-03')).message!, /keeps working for 5 more day\(s\)/);
  assert.deepEqual(st('2027-01-08'), ['expired', true, -8]); assert.equal(lic.state('acme', at('2027-01-08')).ai, false, 'the AI connection stops with the licence');
  assert.throws(() => lic.requireWritable('acme', at('2027-01-08')), /ended on 2026-12-31\. Everything can be viewed, nothing can be changed\. Doors and terminals keep working/);
  lic.requireWritable('acme', at('2027-01-03'));
  // renewing moves the end date on by one term
  assert.equal(lic.renew('acme', 'sa', at('2026-12-20')).validTo, '2027-01-31'); assert.equal(lic.renew('acme', 'sa', at('2026-12-20')).validTo, '2027-02-28', '31 January plus a month is the end of February');
  lic.set('acme', { level: 'enterprise', term: 'annual', validTo: '2026-11-30' }); assert.equal(lic.renew('acme', 'sa', at('2026-12-12')).validTo, '2027-12-12', 'renewing after it lapsed runs from today, not from the old date');
  lic.set('acme', { level: 'enterprise', term: 'annual', validTo: '2028-02-29' }); assert.equal(lic.renew('acme', 'sa', at('2026-12-12')).validTo, '2029-02-28');
  assert.throws(() => lic.renew('nobody'), (e: any) => e.status === 404);
  lic.set('acme', { level: 'enterprise', suspended: true, validTo: '2030-01-01' }); assert.deepEqual(st('2026-12-12').slice(0, 2), ['suspended', true]);
  assert.equal(lic.renew('acme', 'sa', at('2026-12-12')).suspended, undefined, 'renewing lifts a suspension');
});

test('licence API: modules are refused by name, an expired client is read-only, and only super admins reach the platform screens', async t => {
  const { store, svc, lic } = setup(), auth = new AuthService(store), reports = new ReportService(store), tna = new TnaService(svc), visits = new VisitService(svc, 'a-secret-key-of-enough-length'), areas = new AreaMonitor(svc, reports);
  await auth.createAdmin('supplier', 'super', PW, 'admin'); await auth.createAdmin('supplier', 'staff', PW, 'operator');
  const server = createApi(svc, { auth, reports, tna, visits, areas, licence: lic }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (tenant: string, u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const sa = await login('supplier', 'super');
  assert.deepEqual([(await call(sa, 'GET', 'me')).json.superAdmin, (await call(sa, 'GET', 'me')).json.licence.status], [true, 'platform']);
  // a new client: name, first admin and licence in one step
  for (const [bad, re] of [[{ tenant: 'A B' }, /small letters, digits and hyphens/], [{ tenant: 'supplier' }, /already exists/], [{ licence: { level: 'gold' } }, /choose a level/], [{ password: 'short' }, /./]] as const) {
    const r = await call(sa, 'POST', 'platform/tenants', { ...{ tenant: 'acme', username: 'admin1', password: PW, licence: { level: 'basic', maxPeople: 2, maxDevices: 1, term: 'monthly', validTo: '2099-01-31' } }, ...(bad as any) });
    assert.ok(r.status >= 400 && re.test(r.json.error), JSON.stringify(bad) + ' -> ' + r.json.error);
  }
  assert.ok(!store.allTenants().includes('acme'), 'a refused new client leaves nothing behind');
  assert.equal((await call(sa, 'POST', 'platform/tenants', { tenant: 'acme', username: 'admin1', password: PW, licence: { level: 'basic', maxPeople: 2, maxDevices: 1, term: 'monthly', validTo: '2099-01-31' } })).status, 201);
  const c = await login('acme', 'admin1'), meC = (await call(c, 'GET', 'me')).json;
  assert.deepEqual([meC.superAdmin, meC.licence.levelName, meC.licence.maxPeople, meC.licence.features], [false, 'Basic', 2, ['access', 'tna', 'pdf', 'roles', 'import', 'sso', 'tnaplus']]);
  // Basic: the core works, modules outside it are refused by name
  assert.equal((await call(c, 'POST', 'people', { firstName: 'A', lastName: 'One' })).status, 201); assert.equal((await call(c, 'POST', 'people', { firstName: 'B', lastName: 'Two' })).status, 201);
  assert.match((await call(c, 'POST', 'people', { firstName: 'C', lastName: 'Three' })).json.error, /allows 2 active people/);
  assert.equal((await call(c, 'POST', 'devices', { id: 'd1', name: 'Gate', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' })).status, 201);
  assert.match((await call(c, 'POST', 'devices', { id: 'd2', name: 'Dock', vendor: 'simulator', host: 'h' })).json.error, /allows 1 terminal/);
  for (const [m, p, word] of [['GET', 'visits', 'Visitors'], ['POST', 'devices/d1/open', 'Open a door from the screen'], ['GET', 'reports/apb', 'Anti-passback reports'], ['GET', 'audit', 'Audit trail'],
    ['POST', 'areas/yard', 'Anti-passback'], ['POST', 'branding', 'Company name and logo'], ['GET', 'report-schedules', 'Reports emailed']] as const) {
    const r = await call(c, m, p, m === 'POST' ? {} : undefined); assert.deepEqual([r.status, r.json.error.includes(word) && /not part of your licence \(Basic\)/.test(r.json.error)], [403, true], `${m} ${p}: ${r.json.error}`);
  }
  for (const p of ['people', 'devices', 'events', 'dashboard', 'reports/onsite', 'reports/onsite?format=csv', 'tna/shifts', 'roles', 'areas', 'branding']) assert.equal((await call(c, 'GET', p)).status, 200, p + ' is in every level');
  // the supplier upgrades the client: it applies on the client's next request
  assert.equal((await call(sa, 'POST', 'platform/tenants/acme/licence', { level: 'standard', maxPeople: 5, maxDevices: 1, term: 'annual', validTo: '2099-01-31' })).status, 200);
  assert.equal((await call(c, 'GET', 'visits')).status, 403, 'visitor management is Enterprise'); assert.equal((await call(c, 'GET', 'tna/timesheet')).status, 200); assert.equal((await call(c, 'POST', 'people', { firstName: 'C', lastName: 'Three' })).status, 201);
  assert.equal((await call(c, 'POST', 'areas/yard', { maxOccupancy: 5 })).status, 403, 'occupancy limits are Enterprise');
  const list = (await call(sa, 'GET', 'platform/tenants')).json, row = list.tenants.find((x: any) => x.tenant === 'acme');
  assert.deepEqual([list.tenants.map((x: any) => x.tenant), row.levelName, row.people, row.maxPeople, row.devices, row.status, row.admins, Object.keys(list.levelNames)], [['acme'], 'Standard', 3, 5, 1, 'active', 1, ['basic', 'standard', 'enterprise', 'tr_business', 'tr_plus', 'flexible']]);
  assert.equal((await call(sa, 'POST', 'platform/levels', { basic: ['visitors'], standard: list.levels.standard, enterprise: list.levels.enterprise })).status, 200);
  assert.equal((await call(sa, 'POST', 'platform/tenants/acme/renew', {})).json.validTo, '2100-01-31');
  assert.equal((await call(sa, 'POST', 'platform/tenants/ghost/licence', { level: 'basic' })).status, 404);
  // nobody but a full admin of the platform tenant gets in, and a client cannot set its own licence
  for (const tok of [c, await login('supplier', 'staff')]) for (const [m, p] of [['GET', 'platform/tenants'], ['POST', 'platform/tenants/acme/licence'], ['POST', 'platform/levels']] as const) assert.equal((await call(tok, m, p, m === 'POST' ? {} : undefined)).status, 403, `${m} ${p}`);
  // suspended: look, do not touch; signing out still works; the supplier is never locked out
  await call(sa, 'POST', 'platform/tenants/acme/licence', { level: 'standard', suspended: true });
  assert.equal((await call(c, 'GET', 'people')).status, 200); assert.match((await call(c, 'GET', 'me')).json.licence.message, /suspended/);
  const blocked = await call(c, 'POST', 'people', { firstName: 'D', lastName: 'Four' }); assert.deepEqual([blocked.status, /suspended\. Everything can be viewed, nothing can be changed/.test(blocked.json.error)], [403, true]);
  assert.equal((await call(c, 'PATCH', `people/${(await call(c, 'GET', 'people')).json[0].id}`, { status: 'suspended' })).status, 403);
  assert.equal((await call(sa, 'POST', 'platform/tenants/acme/renew', {})).status, 200); assert.equal((await call(c, 'POST', 'people', { firstName: 'D', lastName: 'Four' })).status, 201, 'renewed: working again');
  assert.equal((await call(c, 'POST', 'logout', {})).status, 200);
  assert.ok(store.auditLog('supplier').some((x: any) => x.action === 'licence.set') && store.auditLog('acme').some((x: any) => x.action === 'licence.changed'), 'on both audit trails');
});

test('licence levels as JK set them (Dec 2026): what Basic, Standard and Enterprise hold, and nobody loses a module by upgrading the software', async t => {
  const { store, svc, lic } = setup(), auth = new AuthService(store), reports = new ReportService(store), areas = new AreaMonitor(svc, reports);
  const has = (f: string) => ['basic', 'standard', 'enterprise'].map(l => lic.levels()[l].includes(f) ? 'Y' : 'n').join('');
  assert.deepEqual(Object.fromEntries(Object.keys(FEATURES).map(f => [f, has(f)])), { access: 'YYY', visitors: 'nnY', tna: 'YYY', alerts: 'nYY', pdf: 'YYY', schedules: 'nYY', branding: 'nYY', roles: 'YYY', apb: 'nYY', agents: 'nnY', ai: 'nnY', whatsapp: 'nnY', emap: 'nnY', import: 'YYY', dooropen: 'nnY', messaging: 'nnY', occupancy: 'nnY', apbreports: 'nYY', lifecycle: 'nnY', keeprecords: 'nnY', blocklist: 'nnY', telegram: 'nnY', sso: 'YYY', compliance: 'nnY', regions: 'nnY', rollcall: 'nYY', webhooks: 'nnY', api: 'nnY', selfenrol: 'nYY', idcards: 'nnY', shiftreg: 'nYY', board: 'nYY', meetings: 'nnY',
    accessplus: 'nYY', leave: 'nYY', timeformat: 'nYY', rolelimits: 'nnY', masterfile: 'nYY', audit: 'nYY', ownaccess: 'nYY', filenames: 'nYY', extension: 'nYY', eventsdash: 'nYY', structure: 'nYY', repwriter: 'nnY', tnaplus: 'YYY' });
  // the levels were redefined in v0.115 (JK, 21 Dec 2026): a level table the supplier saved before that is replaced by the new one, for every client at once
  const fresh = lic.levels();
  store.setSetting('*platform', 'levels', JSON.stringify({ basic: [], standard: ['tna'], enterprise: ['tna', 'apb', 'visitors'] })); assert.deepEqual(lic.levels(), fresh);
  store.setSetting('*platform', 'levels', JSON.stringify({ basic: ['access'], standard: ['access', 'tna', 'dooropen', 'idcards'], enterprise: ['access', 'tna'], known: ['access', 'tna', 'dooropen', 'idcards', 'sso'] })); assert.deepEqual(lic.levels(), fresh, 'also one saved with the module list of the version before');
  // once the supplier saves the table again, it means exactly what it says
  lic.setLevels({ basic: [], standard: ['tna'], enterprise: ['tna', 'apb'] }); assert.deepEqual(lic.levels(), { basic: ['access'], standard: ['access', 'tna'], enterprise: ['access', 'tna', 'apb'], tr_business: TRB, tr_plus: TRP });
  store.setSetting('*platform', 'levels', '');
  // a Global Flexible client ticked before an upgrade loses nothing: what was in every level stays, and what was split off a module follows it; exact once it is saved again
  store.setSetting('acme', 'licence', JSON.stringify({ level: 'flexible', features: ['apb'], maxPeople: null, maxDevices: null, term: 'monthly', ai: false }));
  assert.deepEqual(lic.state('acme', NOW).features, ['access', 'apb', 'import', 'dooropen', 'messaging', 'occupancy', 'apbreports', 'accessplus', 'masterfile', 'audit', 'ownaccess', 'filenames', 'extension', 'eventsdash', 'structure', 'repwriter']); assert.equal(lic.timeOnly('acme'), false, 'ticked before access control was a module: it keeps it');
  store.setSetting('acme', 'licence', JSON.stringify({ level: 'flexible', features: ['tna', 'roles', 'lifecycle'], known: ['access', 'tna', 'roles', 'lifecycle', 'import', 'dooropen', 'messaging', 'occupancy', 'apbreports'], maxPeople: null, maxDevices: null, term: 'monthly', ai: false }));
  assert.deepEqual(lic.state('acme', NOW).features, ['tna', 'roles', 'lifecycle', 'leave', 'timeformat', 'rolelimits', 'masterfile', 'audit', 'ownaccess', 'filenames', 'extension', 'eventsdash', 'structure', 'repwriter', 'tnaplus'], 'leave follows suspension, the time format follows Time Register, limits follow user types');
  lic.set('acme', { level: 'flexible', features: ['apb', 'occupancy'] }); assert.deepEqual(lic.state('acme', NOW).features, ['apb', 'occupancy']);

  // over the API
  await auth.createAdmin('acme', 'boss', PW, 'admin'); svc.addDevice('acme', { id: 'g1', name: 'Gate in', vendor: 'simulator', host: 'h1', areaId: 'yard', direction: 'in' }); svc.addDevice('acme', { id: 'g2', name: 'Gate out', vendor: 'simulator', host: 'h2', areaId: 'yard', direction: 'out' });
  const server = createApi(svc, { auth, reports, areas, licence: lic, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const tok = ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: 'acme', username: 'boss', password: PW }) })).json()) as any).token;
  const call = async (m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const CSV = 'First name,Last name,WhatsApp\nImp,Orted,+27 82 000 1111\n', msg = [{ app: 'telegram', handle: '@ann' }];
  // Basic: T&A, PDF and import are in; door open, anti-passback and messaging are not
  lic.set('acme', { level: 'basic' });
  assert.equal((await call('GET', 'reports/onsite?format=pdf')).status, 200, 'PDF reports are in Basic'); assert.equal(lic.has('acme', 'tna', NOW), true);
  assert.equal((await call('POST', 'people/import', { csv: CSV })).status, 200, 'import is in Basic');
  for (const [mth, path, re] of [['GET', 'audit', /Audit trail is not part/], ['GET', 'events/dashboard', /Events dashboard is not part/], ['GET', 'reports/masterfile', /People details \(masterfile\) report is not part/], ['GET', 'reports/custom', /Report writer is not part/], ['POST', 'file-naming', /File naming for reports and exports is not part/], ['POST', 'settings/self-access', /cannot change their own access rights is not part/], ['POST', 'places', /Access profiles, locations.* is not part/], ['GET', 'areas/dashboard', /Access profiles, locations.* is not part/]] as const)
    assert.match((await call(mth, path, mth === 'POST' ? { locked: true, name: 'x' } : undefined)).json.error ?? '', re, path + ' is not in Basic');
  assert.match((await call('POST', 'roles', { name: 'Gate staff', access: { people: 'v' }, sites: ['s1'] })).json.error, /A user type limited to sites or areas is not part of your licence \(Basic\)/);
  assert.equal((await call('POST', 'roles', { name: 'Gate staff', access: { people: 'v' } })).status, 200, 'user types with rights are in Basic');
  assert.match((await call('POST', 'profiles', { name: 'Day staff', groupIds: [] })).json.error, /Access profiles, locations.* is not part of your licence \(Basic\)/);
  assert.match((await call('GET', 'reports/onsite?structure=v1')).json.error, /Reporting structure and Print by is not part of your licence \(Basic\)/);
  const ext = await call('POST', 'people', { firstName: 'Ed', lastName: 'Ext', extension: '204' }); assert.deepEqual([ext.status, ext.json.extension ?? ''], [201, ''], 'saved, without the extension number');
  assert.ok(!('masterfile' in (await call('GET', 'reports/options')).json.reports) && !('admin.audit' in (await call('GET', 'reports/options')).json.reports), 'and the reports are not offered');
  assert.match((await call('POST', 'devices/g1/open')).json.error, /Open a door from the screen is not part of your licence/);
  assert.match((await call('POST', 'areas/yard', { antiPassback: true })).json.error, /Anti-passback is not part of your licence/);
  const ann = await call('POST', 'people', { firstName: 'Ann', lastName: 'Able', messaging: msg }); assert.deepEqual([ann.status, ann.json.messaging ?? []], [201, []], 'saved, without the contacts this level does not include');
  assert.ok(!Object.keys((await call('GET', 'reports/options')).json.reports).some(k => k.startsWith('apb')));
  // Standard: import and anti-passback; not door open, occupancy limits or messaging
  lic.set('acme', { level: 'standard' });
  const imp = await call('POST', 'people/import', { csv: CSV, dryRun: false }); assert.deepEqual([imp.status, imp.json.created], [200, 1]);
  assert.deepEqual(svc.store.listPeople('acme').find(p => p.firstName === 'Imp')!.messaging ?? [], [], 'the messaging column is left out, the person still comes in');
  assert.match((await call('POST', 'devices/g1/open')).json.error, /Open a door from the screen is not part of your licence \(Standard\)/);
  assert.deepEqual([(await call('GET', 'audit')).status, (await call('GET', 'events/dashboard')).status, (await call('GET', 'areas/dashboard')).status], [200, 200, 200], 'what Basic goes without is in Standard');
  assert.match((await call('GET', 'reports/custom')).json.error, /Report writer is not part of your licence \(Standard\)/);
  assert.deepEqual([(await call('POST', 'areas/yard', { antiPassback: true, forgetHours: 12, maxOccupancy: '' })).status, areas.rules('acme').yard], [200, { antiPassback: true, forgetHours: 12 }]);
  assert.match((await call('POST', 'areas/yard', { antiPassback: true, forgetHours: 12, maxOccupancy: 50 })).json.error, /Occupancy limits per area is not part of your licence \(Standard\)/);
  assert.equal((await call('GET', 'reports/apb')).status, 200, 'anti-passback reports come with anti-passback in Standard');
  assert.deepEqual((await call('PATCH', 'people/' + ann.json.id, { messaging: msg })).json.messaging ?? [], []);
  // Enterprise: all of it
  lic.set('acme', { level: 'enterprise' });
  assert.deepEqual([(await call('POST', 'areas/yard', { antiPassback: true, forgetHours: 12, maxOccupancy: 50 })).status, areas.rules('acme').yard.maxOccupancy, (await call('GET', 'reports/apb')).status], [200, 50, 200]);
  assert.deepEqual((await call('PATCH', 'people/' + ann.json.id, { messaging: msg })).json.messaging.map((m: any) => m.app), ['telegram']);
  assert.ok('apb' in (await call('GET', 'reports/options')).json.reports);
  // back down to Standard: the limit that was set stays as it was, anti-passback can still be changed, and what is on file for a person is not wiped
  lic.set('acme', { level: 'standard' });
  assert.deepEqual([(await call('POST', 'areas/yard', { antiPassback: false, forgetHours: 8, maxOccupancy: '' })).status, areas.rules('acme').yard], [200, { antiPassback: false, forgetHours: 8, maxOccupancy: 50 }]);
  assert.deepEqual((await call('PATCH', 'people/' + ann.json.id, { firstName: 'Anna', messaging: [] })).json.messaging.map((m: any) => m.app), ['telegram']);
  // Global Flexible with occupancy limits only: the limit can be set, anti-passback cannot be switched on
  lic.set('acme', { level: 'flexible', features: ['occupancy'] });
  assert.deepEqual([(await call('POST', 'areas/yard', { antiPassback: false, maxOccupancy: 20 })).status, areas.rules('acme').yard.maxOccupancy], [200, 20]);
  assert.match((await call('POST', 'areas/yard', { antiPassback: true, maxOccupancy: 20 })).json.error, /Anti-passback is not part of your licence/);
});

test('Time Register Business and Business Plus: terminals, enrolment and hours with no access control, and everyone is on every terminal', async t => {
  const { store, svc, lic } = setup(), auth = new AuthService(store), reports = new ReportService(store), tna = new TnaService(svc), areas = new AreaMonitor(svc, reports);
  svc.engine.everyone = x => lic.timeOnly(x);
  assert.deepEqual([lic.levels().tr_business, lic.levels().tr_plus], [TRB, TRP]);
  for (const l of ['basic', 'standard', 'enterprise']) assert.ok(lic.levels()[l].includes('access'), l + ' has access control');
  // the level table: access control cannot be ticked into a Time Register level, nor out of the other three, and a table sent without the new levels leaves them alone
  assert.throws(() => lic.setLevels({ ...lic.levels(), tr_business: ['access', 'tna'] }), /level without access control/);
  lic.setLevels({ basic: ['tna'], standard: ['tna'], enterprise: ['tna'] }); assert.deepEqual([lic.levels().basic, lic.levels().tr_plus], [['access', 'tna'], TRP]);
  store.setSetting('*platform', 'levels', '');
  // a person with no access group, and a terminal in an area: on an access level the terminal does not hold them
  const p = svc.savePerson('acme', { firstName: 'Zed', lastName: 'Clock' }), dev = { id: 'd1', tenantId: 'acme', name: 'Gate', vendor: 'simulator', host: '10.0.0.1', areaId: 'yard' } as any;
  lic.set('acme', { level: 'basic' }); assert.deepEqual([lic.timeOnly('acme'), eligible(p, dev, [], svc.engine.everyone('acme'))], [false, false]);
  // on the Time Register levels it does, and the modules are the ones for time
  lic.set('acme', { level: 'tr_business' });
  let s = lic.state('acme', NOW); assert.deepEqual([s.levelName, s.features, lic.timeOnly('acme'), eligible(p, dev, [], svc.engine.everyone('acme'))], ['Time Register Business', TRB, true, true]);
  assert.equal(eligible({ ...p, status: 'deleted' } as any, dev, [], true), false, 'a deleted person is still on no terminal');
  lic.set('acme', { level: 'tr_plus' }); s = lic.state('acme', NOW); assert.deepEqual([s.levelName, s.features.includes('shiftreg'), s.features.includes('access'), lic.timeOnly('acme')], ['Time Register Business Plus', true, false, true]);
  // Global Flexible: with Access control unticked it behaves the same; ticked, it is an access system
  lic.set('acme', { level: 'flexible', features: ['tna'] }); assert.equal(lic.timeOnly('acme'), true);
  lic.set('acme', { level: 'flexible', features: ['access', 'tna'] }); assert.equal(lic.timeOnly('acme'), false);
  assert.equal(lic.timeOnly('supplier'), false); assert.equal(lic.timeOnly('nobody'), false, 'no licence set: nothing changes');
  // the API: access groups, schedules and profiles can be read (empty pick-lists) but not made; the rest of the level works
  await auth.createAdmin('acme', 'boss', PW, 'admin'); lic.set('acme', { level: 'tr_business' });
  const server = createApi(svc, { auth, reports, tna, areas, licence: lic }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const tok = ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: 'acme', username: 'boss', password: PW }) })).json()) as any).token as string;
  const call = async (m: string, path: string, body?: any) => { const r = await fetch(url + path, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  for (const [path, body] of [['groups', { name: 'G', areaIds: ['yard'] }], ['schedules', { name: 'S' }], ['profiles', { name: 'P', groupIds: [] }]] as const) {
    const r = await call('POST', path, body); assert.equal(r.status, 403, path); assert.match(r.json.error, /Access Register \(access control\).* is not part of your licence \(Time Register Business\)/);
    assert.equal((await call('GET', path)).status, 200, path + ' can still be read');
  }
  assert.equal((await call('GET', 'tna/shifts')).status, 200); assert.equal((await call('POST', 'people', { firstName: 'New', lastName: 'Starter' })).status, 201);
  assert.equal((await call('GET', 'shiftreg/settings')).status, 403, 'Shift Register is the Plus level');
  lic.set('acme', { level: 'tr_plus' }); assert.notEqual((await call('GET', 'shiftreg/settings')).status, 403, 'the licence now lets it through');
});

test('products and levels (v0.116): the Platform plus add-ons, each at its own level, in any mix', async t => {
  const { store, svc, lic } = setup(), auth = new AuthService(store), reports = new ReportService(store), tna = new TnaService(svc);
  assert.deepEqual(Object.fromEntries(Object.entries(PRODUCTS).map(([p, d]) => [p, Object.keys(d.levels)])), { platform: ['basic', 'standard', 'enterprise', 'global'], access: ['basic', 'standard', 'enterprise'], time: ['basic', 'standard'], shift: ['standard'] });
  const placed = Object.values(PRODUCTS).flatMap(d => Object.values(d.levels).flatMap(l => l.adds)); assert.deepEqual([...placed].sort(), Object.keys(FEATURES).sort(), 'every module sits in exactly one level of one product');
  const f = (p: any) => productFeatures(checkProducts(p));
  assert.deepEqual(f({ platform: 'basic' }), ['pdf', 'roles', 'import', 'sso']);
  assert.ok(['audit', 'leave', 'structure'].every(x => f({ platform: 'standard' }).includes(x)) && !f({ platform: 'standard' }).includes('repwriter') && !f({ platform: 'standard' }).includes('access'));
  assert.ok(['repwriter', 'api', 'webhooks', 'lifecycle', 'messaging'].every(x => f({ platform: 'enterprise' }).includes(x))); assert.deepEqual(f({ platform: 'global' }), f({ platform: 'enterprise' }));
  // any mix: a small platform with the top Access Register and the first Time Register
  const mix = f({ platform: 'basic', access: 'enterprise', time: 'basic' });
  assert.ok(['access', 'accessplus', 'visitors', 'idcards', 'board', 'tna'].every(x => mix.includes(x)) && !mix.includes('tnaplus') && !mix.includes('shiftreg') && !mix.includes('audit'));
  for (const [bad, re] of [[{}, /every client has the Platform/], [{ platform: 'gold' }, /Platform has no level "gold"/], [{ platform: 'basic', time: 'enterprise' }, /Time Register has no level "enterprise": choose Basic, Standard/], [{ platform: 'basic', shift: 'basic' }, /Shift Register has no level/], [{ platform: 'basic', visitors: 'basic' }, /unknown product/]] as const) assert.throws(() => checkProducts(bad), re);
  lic.set('acme', { products: { platform: 'standard', time: 'standard', shift: 'standard' }, maxPeople: 10 });
  let s = lic.state('acme', NOW); assert.deepEqual([s.level, s.levelName, s.features.includes('tnaplus'), s.features.includes('access'), s.features.includes('board')], ['products', 'Platform Standard, Time Register Standard, Shift Register Standard', true, false, false]);
  assert.equal(lic.timeOnly('acme'), true, 'time and attendance without Access Register: everyone on every terminal');
  lic.set('acme', { products: { platform: 'standard', access: 'basic', time: 'basic' } }); assert.equal(lic.timeOnly('acme'), false);

  // over the API: Time Register Basic opens its screens, and what belongs to Standard is refused by name
  await auth.createAdmin('acme', 'boss', PW, 'admin');
  const server = createApi(svc, { auth, reports, tna, licence: lic, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const tok = ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: 'acme', username: 'boss', password: PW }) })).json()) as any).token;
  const call = async (m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  assert.equal((await call('GET', 'tna/shifts')).status, 200); assert.equal((await call('GET', 'tna/hours/categories')).status < 500, true, 'the lists stay readable');
  for (const p of ['tna/hours/categories', 'tna/notes/types', 'tna/pay/groups', 'tna/jobcost', 'tna/payscripts', 'tna/recognise', 'tna/virtual', 'tna/zones', 'tna/auth'])
    assert.match((await call('POST', p, {})).json.error ?? '', /Time Register Standard.* is not part of your licence \(Platform Standard, Access Register Basic, Time Register Basic\)/, p);
  assert.match((await call('POST', 'profiles', { name: 'Day', groupIds: [] })).json.error, /Access profiles, locations.* is not part of your licence/);
  lic.set('acme', { products: { platform: 'standard', access: 'standard', time: 'standard' } });
  assert.doesNotMatch((await call('POST', 'tna/notes/types', {})).json.error ?? '', /not part of your licence/); assert.doesNotMatch((await call('POST', 'profiles', { name: 'Day', groupIds: [] })).json.error ?? '', /not part of your licence/);
  assert.match((await call('GET', 'visits')).json.error, /Visitors and contractors is not part of your licence \(Platform Standard, Access Register Standard, Time Register Standard\)/);
});
