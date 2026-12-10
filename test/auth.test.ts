import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService, totp } from '../src/auth.ts';
import { createApi } from '../src/api/server.ts';
import { DriverRegistry } from '../src/drivers/driver.ts';
import { LocalDriverHost } from '../src/drivers/host.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const PW = 'Correct-Horse-42';
async function boot() {
  const store = new Store();
  const reg = new DriverRegistry(); reg.register('simulator', () => new SimulatorDriver());
  const svc = new AccessService(store, new LocalDriverHost(reg), [10]);
  const auth = new AuthService(store, { lockoutMs: 60_000, maxFailures: 3 });
  await auth.createAdmin('A', 'boss', PW, 'admin');
  await auth.createAdmin('A', 'op1', PW + 'x', 'operator');
  await auth.createAdmin('A', 'view1', PW + 'y', 'viewer');
  await auth.createAdmin('B', 'boss', PW, 'admin');
  const server = createApi(svc, { auth });
  await new Promise<void>(r => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (tok: string | null, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const login = async (tenant: string, username: string, password: string, code?: string) => call(null, 'POST', '/api/login', { tenant, username, password, code });
  return { store, auth, call, login, close: () => server.close() };
}

test('password policy rejects weak passwords', async () => {
  const { auth, close } = await boot();
  await assert.rejects(auth.createAdmin('A', 'weak1', 'short1A!', 'viewer'), /at least 12/);
  await assert.rejects(auth.createAdmin('A', 'weak2', 'alllowercaseletters', 'viewer'), /at least 3 of/);
  await assert.rejects(auth.createAdmin('A', 'weak3', 'weak3-Password-1', 'viewer'), /username/);
  close();
});

test('login works, wrong password and unknown user look identical', async () => {
  const { login, close } = await boot();
  assert.equal((await login('A', 'boss', PW)).status, 200);
  const bad = await login('A', 'boss', 'wrong'); const ghost = await login('A', 'nobody', 'wrong');
  assert.equal(bad.status, 401); assert.equal(ghost.status, 401);
  assert.deepEqual(bad.body, ghost.body);
  close();
});

test('account locks after repeated failures, even for the right password', async () => {
  const { login, close } = await boot();
  for (let i = 0; i < 3; i++) await login('A', 'boss', 'wrong');
  assert.equal((await login('A', 'boss', PW)).status, 429);
  close();
});

test('roles: viewer reads only, operator edits people but not devices/admins/audit, admin does all', async () => {
  const { login, call, close } = await boot();
  const v = (await login('A', 'view1', PW + 'y')).body.token, o = (await login('A', 'op1', PW + 'x')).body.token, a = (await login('A', 'boss', PW)).body.token;
  assert.equal((await call(v, 'GET', '/api/people')).status, 200);
  assert.equal((await call(v, 'POST', '/api/people', { firstName: 'x', lastName: 'y' })).status, 403);
  assert.equal((await call(o, 'POST', '/api/people', { firstName: 'x', lastName: 'y' })).status, 201);
  assert.equal((await call(o, 'POST', '/api/devices', { name: 'd', vendor: 'simulator', host: 'h' })).status, 403);
  assert.equal((await call(o, 'GET', '/api/audit')).status, 403);
  assert.equal((await call(o, 'GET', '/api/admins')).status, 403);
  assert.equal((await call(a, 'POST', '/api/devices', { name: 'd', vendor: 'simulator', host: 'h' })).status, 201);
  assert.equal((await call(a, 'GET', '/api/audit')).status, 200);
  close();
});

test('tenant isolation holds for sessions; logout and password change revoke sessions', async () => {
  const { login, call, close } = await boot();
  const a = (await login('A', 'boss', PW)).body.token, b = (await login('B', 'boss', PW)).body.token;
  await call(a, 'POST', '/api/people', { firstName: 'x', lastName: 'y' });
  assert.equal((await call(b, 'GET', '/api/people')).body.length, 0);
  assert.equal((await call(a, 'POST', '/api/logout')).status, 200);
  assert.equal((await call(a, 'GET', '/api/people')).status, 401);
  const a2 = (await login('A', 'boss', PW)).body.token;
  assert.equal((await call(a2, 'POST', '/api/me/password', { oldPassword: PW, newPassword: 'Another-Strong-77' })).status, 200);
  assert.equal((await call(a2, 'GET', '/api/people')).status, 401);
  assert.equal((await login('A', 'boss', 'Another-Strong-77')).status, 200);
  close();
});

test('two-factor: login needs a valid code once enabled', async () => {
  const { login, call, close } = await boot();
  const t = (await login('A', 'boss', PW)).body.token;
  const { secret } = (await call(t, 'POST', '/api/me/totp')).body;
  assert.equal((await call(t, 'POST', '/api/me/totp/confirm', { code: '000000' })).status, 400);
  assert.equal((await call(t, 'POST', '/api/me/totp/confirm', { code: totp(secret)[1] })).status, 200);
  assert.equal((await login('A', 'boss', PW)).status, 401);            // no code
  assert.equal((await login('A', 'boss', PW, '123456')).status, 401);  // wrong code
  assert.equal((await login('A', 'boss', PW, totp(secret)[1])).status, 200);
  close();
});

test('sessions are stored hashed, passwords are never stored in clear', async () => {
  const { store, login, close } = await boot();
  const tok = (await login('A', 'boss', PW)).body.token as string;
  const dump = JSON.stringify(store.db.prepare('select * from session').all()) + JSON.stringify(store.listAdmins('A'));
  assert.ok(!dump.includes(tok)); assert.ok(!dump.includes(PW));
  close();
});

test('admin cannot delete themselves; admin management is audited', async () => {
  const { login, call, close } = await boot();
  const a = (await login('A', 'boss', PW)).body.token;
  assert.equal((await call(a, 'DELETE', '/api/admins/boss')).status, 409);
  assert.equal((await call(a, 'POST', '/api/admins', { username: 'newop', password: 'Brand-New-Pass-9', role: 'operator' })).status, 201);
  assert.ok(JSON.stringify((await call(a, 'GET', '/api/audit')).body).includes('admin.create'));
  close();
});
