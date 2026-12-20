import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService, totp } from '../src/auth.ts';
import { LicenceService } from '../src/licence.ts';
import { PlatformOps } from '../src/platformops.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const PW = 'Correct-Horse-Battery-9';
async function world(t: any, force2fa = false) {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), licence = new LicenceService(store, 'supplier'); auth.isPlatform = x => licence.isPlatform(x);
  const platformOps = new PlatformOps(store, svc, licence, 'supplier', { version: '9.9.9', startedAt: Date.now() - 3 * 3_600_000, database: 'SQLite', force2fa, https: true, publicUrl: 'https://app.example', demo: false }, { status: () => ({ enabled: true, lastAt: new Date().toISOString(), kept: 3 }) });
  const server = createApi(svc, { auth, licence, platformOps, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  await auth.createAdmin('supplier', 'owner1', PW, 'admin'); await auth.createAdmin('supplier', 'owner2', PW, 'admin');
  const login = async (tenant: string, u: string, code?: string) => { const r = await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant, username: u, password: PW, code }) }); return ((await r.json()) as any).token as string; };
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* a file */ } return { status: r.status, json, text }; };
  const enrol = async (tok: string) => { const b = await call(tok, 'POST', 'me/totp', {}); assert.equal(b.status, 200, b.text); const c = await call(tok, 'POST', 'me/totp/confirm', { code: totp(b.json.secret)[1] }); assert.equal(c.status, 200, c.text); return b.json.secret as string; };
  return { store, svc, auth, licence, platformOps, login, call, enrol };
}

test('two-factor can be required of every supplier account; an account without it can only set it up', async t => {
  const w = await world(t), o1 = await w.login('supplier', 'owner1'), o2 = await w.login('supplier', 'owner2');
  assert.equal((await w.call(o1, 'POST', 'platform/security', { require2fa: true })).status, 400);          // not before the owner has it on their own account
  const secret = await w.enrol(o1);
  assert.equal((await w.call(o1, 'POST', 'platform/security', { require2fa: true })).json.require2fa, true);
  // the other owner is now held to setting it up
  assert.equal((await w.call(o2, 'GET', 'me')).json.must2fa, true);
  const refused = await w.call(o2, 'GET', 'platform/tenants'); assert.equal(refused.status, 403); assert.match(refused.json.error, /two-factor/i);
  assert.equal((await w.call(o2, 'POST', 'platform/tenants', { tenant: 'acme', username: 'boss', password: PW, licence: { level: 'basic' } })).status, 403);
  await w.enrol(o2);
  assert.equal((await w.call(o2, 'GET', 'me')).json.must2fa, undefined); assert.equal((await w.call(o2, 'GET', 'platform/tenants')).status, 200);
  // a password alone no longer signs the first owner in
  assert.equal(await w.login('supplier', 'owner1'), undefined);
  // a lost phone: the other owner resets it, never one's own, and it is on the audit trail
  assert.equal((await w.call(o1, 'POST', 'admins/owner1/reset-2fa')).status, 400);
  assert.equal((await w.call(o2, 'POST', 'admins/owner1/reset-2fa')).status, 200);
  assert.ok(w.store.findAudit('supplier', { action: '2fa.reset' }).total === 1);
  const again = await w.login('supplier', 'owner1'); assert.ok(again); assert.equal((await w.call(again, 'GET', 'me')).json.must2fa, true);
  void secret;
});

test('the server setting makes it permanent, and only a platform owner changes it', async t => {
  const w = await world(t, true), o1 = await w.login('supplier', 'owner1');
  assert.equal((await w.call(o1, 'GET', 'platform/health')).status, 403);                                // held to enrolment from the first sign-in
  await w.enrol(o1);
  assert.equal((await w.call(o1, 'POST', 'platform/security', { require2fa: false })).status, 400);
  const h = (await w.call(o1, 'GET', 'platform/health')).json; assert.equal(h.security.forced, true); assert.equal(h.security.require2fa, true);
  await w.call(o1, 'POST', 'admins', { username: 'tech1', password: PW, role: 'platform-tech' });
  const tk = await w.login('supplier', 'tech1'); await w.enrol(tk);
  assert.equal((await w.call(tk, 'POST', 'platform/security', { require2fa: true })).status, 403);
});

test('health: the server, the staff and each client, with what needs a look; and one audit trail for the supplier', async t => {
  const w = await world(t), o1 = await w.login('supplier', 'owner1');
  assert.equal((await w.call(o1, 'POST', 'platform/tenants', { tenant: 'acme', username: 'boss', password: PW, licence: { level: 'enterprise', maxPeople: 1, maxDevices: 5, term: 'annual' } })).status, 201);
  w.svc.savePerson('acme', { firstName: 'A', lastName: 'One' }); w.svc.savePerson('acme', { firstName: 'B', lastName: 'Two' });
  await w.call(o1, 'POST', 'platform/tenants/acme/enter');
  const h = (await w.call(o1, 'GET', 'platform/health')).json;
  assert.equal(h.server.version, '9.9.9'); assert.equal(h.totals.clients, 1); assert.equal(h.clients[0].client, 'acme'); assert.equal(h.clients[0].people, 2);
  const whats = h.checks.map((c: any) => c.what).join(' | ');
  assert.match(whats, /Two-factor sign-in is not required/); assert.match(whats, /2 supplier accounts have no two-factor/); assert.match(whats, /More people than the licence allows/);
  assert.equal(h.overall, 'problem'); assert.equal(h.security.staff.length, 2); assert.ok(h.security.staff.find((s: any) => s.username === 'owner1').lastSignIn); assert.equal(h.security.looksIntoClients7d, 1);
  // the supplier's trail: its own actions and what it did inside the client, together
  const a = (await w.call(o1, 'GET', 'platform/audit')).json.rows as any[], acts = a.map(r => `${r.where}:${r.action}`);
  assert.ok(acts.includes('Supplier account:platform.client_created')); assert.ok(acts.includes('Supplier account:licence.set')); assert.ok(acts.includes('Supplier account:login.ok')); assert.ok(acts.includes('Client: acme:supplier.view'));
  assert.ok(!acts.some(x => x.startsWith('Client: acme:login')));                                        // the client's own activity is not the supplier's
  const csv = await w.call(o1, 'GET', 'platform/audit?format=csv'); assert.match(csv.text, /When \(UTC\),Where,Who,What,Detail/); assert.match(csv.text, /platform\.client_created/);
  // a client account cannot reach any of it
  const boss = await w.login('acme', 'boss'); for (const p of ['platform/health', 'platform/audit']) assert.equal((await w.call(boss, 'GET', p)).status, 403);
});
