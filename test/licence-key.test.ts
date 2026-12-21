import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { LicenceService, FEATURES } from '../src/licence.ts';
import { newKeyPair, signLicence, verifyLicence, readPublicKey } from '../src/licence-key.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9', DAY = 86_400_000;
const pair = newKeyPair(), other = newKeyPair();
const base = { customer: 'Acme Mining', level: 'standard' as const, maxPeople: 2, maxDevices: 1 };

test('Basic is a hosted level: no licence key is made for it', () => {
  const { privateKey } = generateKeyPairSync('ed25519'); assert.throws(() => signLicence({ ...base, level: 'basic' }, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string), /Basic is a hosted level/);
});

test('a signed licence key: only the supplier can make one, and any change to it is noticed', () => {
  const key = signLicence({ ...base, validTo: '2027-12-31' }, pair.privatePem), pub = [readPublicKey(pair.publicPem)];
  const got = verifyLicence(key, pub); assert.deepEqual([got.customer, got.level, got.maxPeople, got.maxDevices, got.validTo, got.v, typeof got.id], ['Acme Mining', 'standard', 2, 1, '2027-12-31', 1, 'string']);
  assert.match(key, /^ARL1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/); assert.equal(verifyLicence(key.slice(0, 40) + '\n  ' + key.slice(40), pub).customer, 'Acme Mining', 'line breaks from an email do not matter');
  // the customer edits the licence inside the key: more people, a later date
  const [p, body, sig] = key.split('.'), forged = `${p}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), maxPeople: 9999, level: 'enterprise' })).toString('base64url')}.${sig}`;
  assert.throws(() => verifyLicence(forged, pub), /not valid: it was changed, cut short, or was not issued by your supplier/);
  assert.throws(() => verifyLicence(signLicence(base, other.privatePem), pub), /not issued by your supplier/, 'signed with someone else\'s key');
  assert.throws(() => verifyLicence(key.slice(0, -6), pub), /not valid/); assert.throws(() => verifyLicence('hello', pub), /starts with "ARL1\."/);
  assert.throws(() => signLicence({ ...base, level: 'platinum' as never }, pair.privatePem), /no valid level/); assert.throws(() => signLicence({ ...base, validTo: 'next year' }, pair.privatePem), /end date/);
  assert.equal(readPublicKey(pair.publicPem.split('\n').filter(l => !l.includes('-----')).join('')).asymmetricKeyType, 'ed25519', 'the bare base64, as it would sit in an environment variable');
});

test('an installation licensed by key: a trial, then view only; a key sets the level, limits and end date, and cannot be moved to another installation', async t => {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), lic = new LicenceService(store, undefined, { publicKeys: [pair.publicPem] });
  svc.limits = { person: tn => lic.checkAdd(tn, 'person'), device: tn => lic.checkAdd(tn, 'device') };
  assert.deepEqual([lic.keyMode, lic.enabled, new LicenceService(store).enabled, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(lic.installId()), lic.installId() === lic.installId()], [true, true, false, true, true]);
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator');
  const server = createApi(svc, { auth, licence: lic, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const login = async (u: string) => ((await (await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: T, username: u, password: PW }) })).json()) as any).token as string;
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const boss = await login('boss'), oper = await login('oper'), now = Date.now();
  // no key yet: a 14-day trial with every module
  const s0 = lic.state(T, now); assert.deepEqual([s0.status, s0.daysLeft, s0.features.length, s0.readOnly], ['trial', 14, Object.keys(FEATURES).length, false]); assert.match(s0.message!, /Trial: 14 day\(s\) left\. Enter the licence key from your supplier under Settings > Licence key\./);
  assert.equal((await call(boss, 'POST', 'people', { firstName: 'Ann', lastName: 'Able' })).status, 201);
  assert.deepEqual([lic.state(T, now + 13 * DAY).status, lic.state(T, now + 13 * DAY).daysLeft], ['trial', 1]);
  // after the trial: everything can be seen, nothing changed, until a key is entered
  const s1 = lic.state(T, now + 15 * DAY); assert.deepEqual([s1.status, s1.readOnly, s1.features], ['nokey', true, []]); assert.match(s1.message!, /The trial has ended\. Everything can be viewed, nothing can be changed\. Doors and terminals keep working\./);
  assert.throws(() => lic.requireWritable(T, now + 15 * DAY), /trial has ended/); assert.throws(() => lic.set(T, { level: 'enterprise' }), /licensed by a key from the supplier/);
  // the licence screen shows the installation ID to give the supplier
  const v0 = (await call(boss, 'GET', 'settings/licence-key')).json; assert.deepEqual([v0.keyMode, v0.installId, v0.key, v0.status], [true, lic.installId(), null, 'trial']);
  // keys that are not good change nothing, and say why
  const k = (over: object = {}) => signLicence({ ...base, validTo: new Date(now + 300 * DAY).toISOString().slice(0, 10), ...over }, pair.privatePem);
  for (const [key, why] of [[signLicence(base, other.privatePem), /not issued by your supplier/], [k({ installId: 'AAAA-BBBB-CCCC' }), /issued for another installation \(AAAA-BBBB-CCCC\)\. This one is /], [k({ tenant: 'beta' }), /issued for the account "beta", not "acme"/], [k({ level: 'flexible', features: ['teleportation'] }), /names a module this version does not have/], ['', /not a TracRegisterOne licence key/]] as const)
    assert.match((await call(boss, 'POST', 'settings/licence-key', { key })).json.error, why);
  assert.equal((await call(oper, 'POST', 'settings/licence-key', { key: k() })).status, 403); assert.equal(lic.state(T, now).status, 'trial');
  // a good key, made for this installation
  const good = await call(boss, 'POST', 'settings/licence-key', { key: k({ installId: lic.installId().toLowerCase() }) });
  assert.deepEqual([good.status, good.json.key.customer, good.json.key.level, good.json.key.maxPeople, good.json.key.maxDevices, good.json.key.boundToInstall, good.json.status, good.json.problem], [200, 'Acme Mining', 'Standard', 2, 1, true, 'active', null]);
  const s2 = lic.state(T, now); assert.deepEqual([s2.level, s2.features.includes('tna'), s2.features.includes('visitors'), s2.maxPeople, s2.ai], ['standard', true, false, 2, false]);
  // the level and the limits hold
  assert.match((await call(boss, 'GET', 'visits')).json.error, /Visitors and contractors is not part of your licence \(Standard\)/);
  assert.equal((await call(boss, 'POST', 'people', { firstName: 'Bob', lastName: 'Baker' })).status, 201); assert.match((await call(boss, 'POST', 'people', { firstName: 'Cat', lastName: 'Cole' })).json.error, /Your licence allows 2 active people/);
  // the level table cannot be widened on the installation
  store.setSetting('*platform', 'levels', JSON.stringify({ basic: Object.keys(FEATURES), standard: Object.keys(FEATURES), enterprise: Object.keys(FEATURES) })); assert.equal(lic.has(T, 'visitors', now), false);
  // it runs out like any licence: a warning, a week of grace, then view only; a new key puts it right even then
  assert.deepEqual([lic.state(T, now + 295 * DAY).status, lic.state(T, now + 303 * DAY).status, lic.state(T, now + 310 * DAY).status, lic.state(T, now + 310 * DAY).readOnly], ['expiring', 'grace', 'expired', true]);
  store.setSetting(T, 'licence.key', k({ validTo: new Date(now - 30 * DAY).toISOString().slice(0, 10) })); assert.equal((await call(boss, 'POST', 'people', { firstName: 'Dan', lastName: 'Drew' })).status, 403);
  const renewed = await call(boss, 'POST', 'settings/licence-key', { key: k({ level: 'enterprise', maxPeople: null, maxDevices: null, ai: true }) }); assert.deepEqual([renewed.status, renewed.json.key.level, renewed.json.status], [200, 'Enterprise', 'active']);
  assert.deepEqual([lic.has(T, 'visitors', now), (await call(boss, 'POST', 'people', { firstName: 'Dan', lastName: 'Drew' })).status, lic.state(T, now).ai], [true, 201, true]);
  // someone swaps the stored key for a doctored one: it is treated as no key, with the reason
  store.setSetting(T, 'licence.key', k().slice(0, -8) + 'AAAAAAAA'); const bad = (await call(boss, 'GET', 'settings/licence-key')).json; assert.deepEqual([bad.key, /not valid/.test(bad.problem)], [null, true]);
  assert.ok((store.auditLog(T, 100) as any[]).some(a => a.action === 'licence.key' && a.detail.includes('Acme Mining')));
});

test('the supplier\'s tool: makes the key pair once, signs a key, and shows what is in one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arl-')), run = (...a: string[]) => execFileSync(process.execPath, ['--no-warnings', 'scripts/licence-key.ts', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(run('keygen', '--out', dir), /keep this secret/); assert.equal(statSync(join(dir, 'licence-private.pem')).mode & 0o077, 0, 'the private key is readable by its owner only');
  assert.throws(() => run('keygen', '--out', dir), /already exists/);
  const key = run('sign', '--private', join(dir, 'licence-private.pem'), '--customer', 'Acme Mining', '--level', 'enterprise', '--people', '500', '--terminals', '20', '--until', '2027-12-31', '--ai', '--install', 'A1B2-C3D4-E5F6').trim();
  const shown = JSON.parse(run('show', '--public', join(dir, 'licence-public.pem'), '--key', key)); assert.deepEqual([shown.customer, shown.level, shown.maxPeople, shown.maxDevices, shown.validTo, shown.ai, shown.installId], ['Acme Mining', 'enterprise', 500, 20, '2027-12-31', true, 'A1B2-C3D4-E5F6']);
  assert.equal(verifyLicence(key, [readPublicKey(readFileSync(join(dir, 'licence-public.pem'), 'utf8'))]).customer, 'Acme Mining');
  assert.throws(() => run('sign', '--private', join(dir, 'licence-private.pem'), '--customer', 'X', '--level', 'gold'), /no valid level/);
});
