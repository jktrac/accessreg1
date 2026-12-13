import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { LicenceService } from '../src/licence.ts';
import { ReportService } from '../src/reports.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const PW = 'Correct-Horse-Battery-9';
test('supplier support: a platform technician looks into a client account, view only, for 30 minutes, and the client sees it in their audit log and can switch it off', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), lic = new LicenceService(store, 'supplier'), auth = new AuthService(store); auth.isPlatform = x => lic.isPlatform(x);
  await auth.createAdmin('supplier', 'root', PW, 'admin'); await auth.createAdmin('supplier', 'tech1', PW, 'platform-tech'); await auth.createAdmin('acme', 'boss', PW, 'admin'); await auth.createAdmin('acme', 'oper', PW, 'operator'); await auth.createAdmin('beta', 'bboss', PW, 'admin');
  lic.set('acme', { level: 'enterprise' }); lic.set('beta', { level: 'basic' });
  svc.addDevice('acme', { id: 'gate', name: 'Main gate', vendor: 'simulator', host: 'h', areaId: 'yard', direction: 'in' });
  const ann = svc.savePerson('acme', { firstName: 'Ann', lastName: 'Able', idNumber: '8001015009087' }); svc.savePerson('beta', { firstName: 'Bob', lastName: 'Beta' });
  const server = createApi(svc, { auth, licence: lic, reports: new ReportService(store), loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (ten: string, u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: ten, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const tech = await login('supplier', 'tech1'), root = await login('supplier', 'root'), boss = await login('acme', 'boss'), oper = await login('acme', 'oper');
  // only the supplier's platform users; only real clients
  assert.equal((await call(boss, 'POST', 'platform/tenants/beta/enter')).status, 403); assert.equal((await call(tech, 'POST', 'platform/tenants/nowhere/enter')).status, 404); assert.equal((await call(tech, 'POST', 'platform/tenants/supplier/enter')).status, 404);
  const into = await call(tech, 'POST', 'platform/tenants/acme/enter'); assert.deepEqual([into.status, into.json.tenant, Math.round((into.json.expiresAt - Date.now()) / 60_000)], [200, 'acme', 30]);
  const v = into.json.token as string, me = (await call(v, 'GET', 'me')).json;
  assert.deepEqual([me.tenant, me.username, me.readOnly, me.roleName, me.supplierView], ['acme', 'supplier:tech1', true, 'Supplier support (view only)', { client: 'acme', by: 'tech1' }]);
  // sees the client's screens, settings included; ID numbers masked; changes nothing; no bulk export, backup or AI keys
  const ppl = (await call(v, 'GET', 'people')).json; assert.deepEqual([ppl.length, ppl[0].lastName, /^•••• \d{4}$/.test(ppl[0].idNumber)], [1, 'Able', true]);
  for (const p of ['devices', 'events', 'groups', 'schedules', 'admins', 'audit', 'settings/people', 'reports/onsite']) assert.equal((await call(v, 'GET', p)).status, 200, p);
  for (const [m, p, body] of [['PATCH', 'people/' + ann.id, { firstName: 'X' }], ['POST', 'people', { firstName: 'N', lastName: 'ew' }], ['DELETE', 'people/' + ann.id, undefined], ['POST', 'devices/gate/open', undefined], ['POST', 'admins', { username: 'sneaky', password: PW, role: 'admin' }]] as const) {
    const r = await call(v, m, p, body); assert.deepEqual([r.status, /can see everything but cannot change anything/.test(r.json.error)], [403, true], `${m} ${p}`);
  }
  for (const p of ['reports/masterfile', 'reports/onsite?format=csv', 'backup', 'ai']) assert.match((await call(v, 'GET', p)).json.error, /not available while looking into a client account/, p);
  assert.equal((await call(v, 'GET', 'platform/tenants')).status, 403, 'inside the client account it is not a platform user'); assert.equal(store.getPerson('acme', ann.id)!.firstName, 'Ann');
  // the client sees who looked and when; the supplier's own log has it too
  assert.ok(((await call(boss, 'GET', 'audit')).json as any[]).some(a => a.actor === 'supplier:tech1' && a.action === 'supplier.view'));
  assert.ok((store.auditLog('supplier', 50) as any[]).some(a => a.actor === 'tech1' && a.action === 'platform.enter_client' && a.detail.includes('acme')));
  // it ends by itself after 30 minutes
  assert.equal(auth.authenticate(v, Date.now() + 29 * 60_000)?.supplier, 'tech1'); assert.equal(auth.authenticate(v, Date.now() + 31 * 60_000), undefined);
  // the client switches supplier access off: only their owner or a system admin can, and the next attempt is refused with the reason
  assert.deepEqual([(await call(oper, 'GET', 'settings/supplier-access')).json, (await call(oper, 'POST', 'settings/supplier-access', { allowed: false })).status], [{ allowed: true }, 403]);
  assert.deepEqual((await call(boss, 'POST', 'settings/supplier-access', { allowed: false })).json, { allowed: false });
  assert.match((await call(root, 'POST', 'platform/tenants/acme/enter')).json.error, /has switched off supplier access/);
  assert.equal((await call(root, 'POST', 'platform/tenants/beta/enter')).status, 200, 'other clients are not affected');
});
