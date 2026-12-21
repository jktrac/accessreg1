import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { LicenceService } from '../src/licence.ts';
import { SsoService } from '../src/sso.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';
import { FakeIdp } from './fake-idp.ts';

const T = 'acme', PW = 'Correct-Horse-Battery-9';
async function setup(t: any, o: { allowPrivate?: boolean; platform?: boolean } = {}) {
  const idp = new FakeIdp(); await idp.start(); t.after(() => idp.stop());
  const store = new Store(':memory:', 'secret-key-for-sso-tests'), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), sso = new SsoService(store, auth, { allowPrivate: o.allowPrivate ?? true });
  const lic = o.platform ? new LicenceService(store, 'supplier') : undefined; if (lic) sso.licensed = tn => lic.isPlatform(tn) || lic.has(tn, 'sso');
  await auth.createAdmin(T, 'boss', PW, 'admin', 'system', { owner: true, email: 'Boss@Acme.test' }); await auth.createAdmin(T, 'oper', PW, 'operator', 'system', { email: 'oper@acme.test' }); await auth.createAdmin(T, 'adm2', PW, 'admin');
  const server = createApi(svc, { auth, sso, licence: lic, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, url = base + '/api/';
  const login = async (u: string, tn = T) => { const r = await fetch(url + 'login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: tn, username: u, password: PW }) }); return { status: r.status, json: (await r.json()) as any }; };
  const call = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  /** Follow the browser's whole trip. Returns the fragment the page ends up with. */
  const trip = async (tn = T) => {
    const a = await fetch(`${base}/sso/start?tenant=${tn}`, { redirect: 'manual' }), to = a.headers.get('location')!; if (to.startsWith('/#')) return new URLSearchParams(to.slice(2));
    const b = await fetch(to, { redirect: 'manual' }), c = await fetch(b.headers.get('location')!, { redirect: 'manual' }); return new URLSearchParams(c.headers.get('location')!.slice(2));
  };
  const exchange = async (code: string | null) => { const r = await fetch(url + 'sso/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) }); return { status: r.status, json: (await r.json()) as any }; };
  const boss = (await login('boss')).json.token as string;
  const on = (extra: object = {}) => call(boss, 'PUT', 'settings/sso', { enabled: true, provider: 'other', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.secret, ...extra });
  return { idp, store, auth, sso, lic, base, login, call, trip, exchange, boss, on };
}

test('single sign-on: a user signs in through the organisation and lands in their own account, with their own rights', async t => {
  const { idp, store, base, login, call, trip, exchange, boss, on } = await setup(t);
  // before it is set up, the sign-in page is told so
  assert.match((await trip()).get('sso_error')!, /Single sign-on is not set up for this account\. Sign in with your username and password\./);
  // settings: the owner or a system admin only; the secret is never given back
  const oper = (await login('oper')).json.token; assert.equal((await call(oper, 'GET', 'settings/sso')).status, 403);
  const saved = await on(); assert.deepEqual([saved.status, saved.json.enabled, saved.json.hasSecret, saved.json.clientSecret, saved.json.redirectUri, saved.json.signInUrl], [200, true, true, undefined, base + '/sso/callback', base + '/sso/start?tenant=acme']);
  assert.ok(String(store.getSetting(T, 'sso.secret')).startsWith('enc:') || !String(store.getSetting(T, 'sso.secret')).includes(idp.secret), 'the client secret is stored encrypted');
  // the whole trip: to the provider, back with a code, the code swapped for a session
  const done = await trip(), got = await exchange(done.get('sso')); assert.deepEqual([got.status, got.json.tenant, got.json.username, got.json.role], [200, 'acme', 'boss', 'admin']);
  assert.equal((await call(got.json.token, 'GET', 'me')).json.role, 'admin'); assert.equal((await exchange(done.get('sso'))).status, 401, 'the one-time code works once');
  // an operator gets an operator's rights, however they signed in
  idp.user = { sub: 'u-2', email: 'OPER@acme.test', email_verified: true }; const o = await exchange((await trip()).get('sso')); assert.deepEqual([o.json.username, o.json.role], ['oper', 'operator']);
  assert.equal((await call(o.json.token, 'GET', 'settings/sso')).status, 403);
  // Microsoft often sends the address as preferred_username
  idp.user = { sub: 'u-2', preferred_username: 'oper@acme.test' }; assert.equal((await exchange((await trip()).get('sso'))).json.username, 'oper');
  // nobody gets an account by signing in
  idp.user = { sub: 'u-9', email: 'stranger@acme.test', email_verified: true }; assert.match((await trip()).get('sso_error')!, /There is no user here with the email address stranger@acme\.test\. Ask your administrator to add it to your user account\./);
  idp.user = { sub: 'u-8', email: 'oper@acme.test', email_verified: false }; assert.match((await trip()).get('sso_error')!, /has not confirmed your email address/);
  idp.user = { sub: 'u-7' }; assert.match((await trip()).get('sso_error')!, /gave no email address/);
  // the account is tied to the identity that first used it: a different identity with the same address is refused until an admin resets the link
  idp.user = { sub: 'u-impostor', email: 'oper@acme.test', email_verified: true }; assert.match((await trip()).get('sso_error')!, /tied to a different sign-in identity/);
  assert.equal(((await call(boss, 'GET', 'admins')).json as any[]).find(a => a.username === 'oper').sso, true);
  assert.equal((await call(boss, 'POST', 'admins/oper/sso-reset')).status, 200); assert.equal((await exchange((await trip()).get('sso'))).json.username, 'oper');
  // a changed email address also clears the tie
  await call(boss, 'POST', 'admins/oper/email', { email: 'new@acme.test' }); assert.equal(((await call(boss, 'GET', 'admins')).json as any[]).find(a => a.username === 'oper').sso, undefined);
  // two users with one address: not guessed
  await call(boss, 'POST', 'admins/adm2/email', { email: 'boss@acme.test' }); idp.user = { sub: 'u-1', email: 'boss@acme.test', email_verified: true }; assert.match((await trip()).get('sso_error')!, /More than one user has your email address/);
  await call(boss, 'POST', 'admins/adm2/email', { email: '' });
  // only some domains
  await on({ domains: 'acme.test, @other.test' }); assert.equal((await exchange((await trip()).get('sso'))).json.username, 'boss');
  await on({ domains: ['elsewhere.test'] }); assert.match((await trip()).get('sso_error')!, /not from a domain allowed/); assert.match((await on({ domains: 'not a domain' })).json.error, /is not an email domain/); await on({ domains: [] });
  // the person cancels at the provider
  idp.twist = { deny: true }; assert.match((await trip()).get('sso_error')!, /cancelled or refused/); idp.twist = {};
  const acts = (store.auditLog(T, 300) as any[]).map(a => a.action); for (const a of ['sso.settings', 'login.sso', 'login.sso_fail', 'sso.linked', 'sso.reset']) assert.ok(acts.includes(a), a);
});

test('single sign-on: a forged or misdirected answer from the provider is refused', async t => {
  const { idp, base, trip, exchange, on, store, sso } = await setup(t); await on(); const bad = /could not be trusted/;
  const why = () => JSON.parse((store.auditLog(T, 50) as any[]).find(a => a.action === 'login.sso_fail').detail).detail;
  for (const [twist, reason] of [[{ signWith: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }, /signature does not match/], [{ alg: 'none' }, /not accepted/], [{ alg: 'HS256' }, /not accepted/], [{ iss: 'https://evil.example' }, /issued by someone else/],
    [{ aud: 'another-app' }, /issued for another application/], [{ nonce: 'replayed' }, /answers a different sign-in/], [{ expired: true }, /expired/]] as const) {
    idp.twist = twist as any; assert.match((await trip()).get('sso_error')!, bad, JSON.stringify(Object.keys(twist))); assert.match(why(), reason);
  }
  idp.twist = {};
  // a made-up or reused state, and a wrong client secret
  const r = await fetch(`${base}/sso/callback?code=abc&state=made-up`, { redirect: 'manual' }); assert.match(decodeURIComponent(r.headers.get('location')!), /took too long or was already used/);
  await on({ clientSecret: 'wrong-secret' }); assert.match((await trip()).get('sso_error')!, /did not complete.*client secret may have expired/); await on({ clientSecret: idp.secret });
  assert.equal((await exchange('guess')).status, 401);
  // the provider changes its keys: the new ones are fetched (the cached answer is aged a little first, as look-ups are held to one a minute)
  assert.ok((await trip()).get('sso')); idp.rotate(); for (const v of (sso as any).keys.values()) v.exp -= 120_000; assert.ok((await trip()).get('sso'), 'signed with a new key');
  // settings that cannot work are refused when saved
  assert.match((await on({ issuer: 'https://login.microsoftonline.com/common/v2.0' })).json.error, /not "common" or "organizations"/);
  assert.match((await on({ issuer: idp.issuer + '/nothing-here' })).json.error, /did not answer as expected/);
  idp.twist = { saysIssuer: 'https://someone-else.example' }; assert.match((await on({ issuer: idp.issuer + '/' })).json.error, /provider says its issuer is "https:\/\/someone-else\.example"/); idp.twist = {};
  assert.match((await on({ clientId: '' })).json.error, /issuer address and the client ID are both needed/);
});

test('single sign-on only: passwords are refused for everyone but the owner, who can always get in', async t => {
  const { login, call, boss, on, trip, exchange, idp } = await setup(t);
  assert.match((await call(boss, 'PUT', 'settings/sso', { ssoOnly: true })).json.error, /must be switched on before passwords can be switched off/);
  assert.equal((await on({ ssoOnly: true })).status, 200);
  const o = await login('oper'); assert.deepEqual([o.status, /signs in through your organisation\. Use "Sign in with single sign-on"/.test(o.json.error)], [403, true]);
  assert.equal((await login('boss')).status, 200, 'the owner keeps a way in if the provider is down or the secret expires');
  idp.user = { sub: 'u-2', email: 'oper@acme.test', email_verified: true }; assert.equal((await exchange((await trip()).get('sso'))).json.username, 'oper');
  await on({ ssoOnly: false }); assert.equal((await login('oper')).status, 200);
  // switched off altogether: the sign-in page is told, and a trip already under way ends
  await call(boss, 'PUT', 'settings/sso', { enabled: false }); assert.match((await trip()).get('sso_error')!, /not set up/);
});

test('single sign-on where a supplier hosts many clients: a module of the access levels, and the provider may not be on the supplier\'s own network', async t => {
  const { lic, call, on, trip, auth, login, idp } = await setup(t, { allowPrivate: false, platform: true });
  await auth.createAdmin('supplier', 'root', PW, 'admin'); lic!.set(T, { level: 'tr_business' });
  assert.match((await on()).json.error, /Single sign-on for users.*is not part of your licence \(Time Register Business\)/);
  lic!.set(T, { level: 'enterprise' });
  assert.match((await on()).json.error, /address cannot be used: (the address must start with https|127\.0\.0\.1 is this server itself)/, 'a client cannot point the supplier\'s server at itself');
  assert.match((await on({ issuer: 'https://10.0.0.5' })).json.error, /10\.0\.0\.5 is a private network address/);
  assert.match((await trip()).get('sso_error')!, /not set up/); void login; void call; void idp;
});
