import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttps } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { AccessService } from '../src/service.ts';
import { AuthService } from '../src/auth.ts';
import { ReportService } from '../src/reports.ts';
import { AiService } from '../src/ai.ts';
import { RoleService, AREAS } from '../src/roles.ts';
import { OAuthService, OAuthError, redirectProblem, redirectMatches, addressProblem, checkPublicUrl, httpsDocFetcher, type FetchedDoc } from '../src/oauth.ts';
import { createApi } from '../src/api/server.ts';
import { SimulatorDriver } from '../src/drivers/simulator.ts';

const PW = 'Correct-Horse-Battery-9', T = 'acme', CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };

test('sign-in addresses: which return addresses are allowed, how they are matched, and which addresses this server will not fetch from', () => {
  for (const ok of [CLAUDE, 'https://claude.com/api/mcp/auth_callback', 'http://localhost/callback', 'http://127.0.0.1:3118/callback', 'http://[::1]:9/cb', 'cursor://anysphere.cursor-mcp/oauth/callback', 'com.example.app:/cb']) assert.equal(redirectProblem(ok), undefined, ok);
  for (const bad of ['http://example.com/cb', 'https://a.example/cb#frag', 'https://user:pw@a.example/cb', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'not a url', '', 'https://a.example/\ncb', 42, 'http://localhost.evil.example/cb']) assert.ok(redirectProblem(bad), String(bad));
  const code = ['http://localhost/callback', 'http://127.0.0.1/callback'];
  assert.ok(redirectMatches(code, 'http://localhost:3118/callback') && redirectMatches(code, 'http://127.0.0.1:51000/callback'), 'an app on the computer itself may use any port');
  assert.ok(!redirectMatches(code, 'http://localhost:3118/other') && !redirectMatches(code, 'http://localhost:3118/callback?x=1') && !redirectMatches(code, 'http://[::1]:3118/callback') && !redirectMatches(code, 'https://localhost/callback'));
  assert.ok(redirectMatches([CLAUDE], CLAUDE) && !redirectMatches([CLAUDE], CLAUDE + '/') && !redirectMatches([CLAUDE], 'https://claude.ai:444/api/mcp/auth_callback') && !redirectMatches([CLAUDE], 'https://claude.ai.evil.example/api/mcp/auth_callback'));
  for (const ip of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.65', '100.64.0.1', '169.254.169.254', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:192.168.0.65', 'ff02::1']) assert.ok(addressProblem(ip), ip);
  for (const ip of ['160.79.104.10', '8.8.8.8', '172.32.0.1', '172.15.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(addressProblem(ip), undefined, ip);
  assert.deepEqual([checkPublicUrl('https://access.example.com/'), checkPublicUrl(' https://Access.Example.com:8443 '), checkPublicUrl(''), checkPublicUrl(undefined)], ['https://access.example.com', 'https://access.example.com:8443', undefined, undefined]);
  for (const bad of ['access.example.com', 'https://access.example.com/app', 'ftp://x.example', 'https://a.example/?x=1']) assert.throws(() => checkPublicUrl(bad), /ACCESSCTL_PUBLIC_URL/);
});

async function setup(t: any, over: { documents?: boolean } = {}) {
  const store = new Store(), host = { async driverFor(d: any) { const s = new SimulatorDriver(); await s.connect(d); return s; } };
  const svc = new AccessService(store, host as any, [1]), auth = new AuthService(store), reports = new ReportService(store), ai = new AiService(store), roles = new RoleService(store);
  svc.addDevice(T, { id: 'cptIn', name: 'CPT In', vendor: 'simulator', host: 'h', areaId: 'cpt', direction: 'in' });
  svc.addDevice(T, { id: 'dbnIn', name: 'DBN In', vendor: 'simulator', host: 'h', areaId: 'dbn', direction: 'in' });
  await auth.createAdmin(T, 'boss', PW, 'admin'); await auth.createAdmin(T, 'oper', PW, 'operator'); await auth.createAdmin('other', 'boss', PW, 'admin');
  const docs: Record<string, FetchedDoc | Error> = {}; let fetched = 0;
  const oauth = new OAuthService(store, ai, auth, { documents: over.documents, fetchDoc: async url => { fetched++; const d = docs[url]; if (!d) return { status: 404, type: 'text/plain', body: 'no' }; if (d instanceof Error) throw d; return d; } });
  const server = createApi(svc, { auth, reports, ai, oauth, loginsPerMinute: 1000 }); await new Promise<void>(r => server.listen(0, r)); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = async (tenant: string, u: string) => ((await (await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant, username: u, password: PW }) })).json()) as any).token as string;
  const api = async (tok: string, m: string, p: string, body?: any) => { const r = await fetch(base + '/api/' + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const form = async (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) => { const r = await fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields) }); const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { /* a page */ } return { status: r.status, headers: r.headers, text, json }; };
  const register = async (body: any) => { const r = await fetch(base + '/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, json: (await r.json()) as any }; };
  const mcp = async (token: string | undefined, method: string, params: any = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method }; if (token) headers.authorization = 'Bearer ' + token; if (method === 'tools/call') headers['mcp-name'] = params.name;
    const r = await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }) });
    return { status: r.status, headers: r.headers, json: (await r.json().catch(() => undefined)) as any };
  };
  /** The whole browser part: open the page, sign in, allow. Gives the address the browser is sent to at the end. */
  const authorise = async (q: Record<string, string>, who = { tenant: T, username: 'boss', password: PW }, role = 'viewer', decision = 'allow') => {
    const signed = await form('/oauth/authorize', { step: 'signin', ...q, ...who });
    const ticket = /name="ticket" value="([^"]+)"/.exec(signed.text)?.[1];
    if (!ticket) return { signed, to: undefined as URL | undefined };
    const done = await form('/oauth/authorize', { step: 'decide', ticket, role, decision });
    return { signed, done, to: done.headers.get('location') ? new URL(done.headers.get('location')!) : undefined };
  };
  const exchange = (q: Record<string, string>, code: string, verifier: string, extra: Record<string, string> = {}) => form('/oauth/token', { grant_type: 'authorization_code', code, client_id: q.client_id, redirect_uri: q.redirect_uri, code_verifier: verifier, resource: base + '/mcp', ...extra });
  return { store, svc, auth, ai, roles, oauth, base, login, api, form, register, mcp, authorise, exchange, docs, fetches: () => fetched };
}

test('sign-in for assistants: discovery, registration, the sign-in and consent pages, tokens, and the double knock', async t => {
  const s = await setup(t), { base } = s, boss = await s.login(T, 'boss');
  // 1. an assistant with no token is told where to learn how to sign in
  const first = await s.mcp(undefined, 'tools/list');
  assert.equal(first.status, 401); assert.equal(first.headers.get('www-authenticate'), `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read"`);
  for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const r = await fetch(base + p); assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await r.json(), { resource: base + '/mcp', authorization_servers: [base], scopes_supported: ['read'], bearer_methods_supported: ['header'], resource_name: 'Access Register' });
  }
  const meta = (await (await fetch(base + '/.well-known/oauth-authorization-server')).json()) as any;
  assert.deepEqual([meta.issuer, meta.authorization_endpoint, meta.token_endpoint, meta.registration_endpoint, meta.code_challenge_methods_supported, meta.token_endpoint_auth_methods_supported, meta.client_id_metadata_document_supported, meta.authorization_response_iss_parameter_supported, meta.grant_types_supported],
    [base, base + '/oauth/authorize', base + '/oauth/token', base + '/oauth/register', ['S256'], ['none'], true, true, ['authorization_code', 'refresh_token']]);
  assert.ok(meta.scopes_supported.includes('offline_access'));
  const pre = await fetch(base + '/oauth/token', { method: 'OPTIONS', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST' } }); assert.deepEqual([pre.status, pre.headers.get('access-control-allow-origin')], [204, '*']);
  assert.equal((await fetch(base + '/.well-known/oauth-something-else')).status, 404);

  // 2. the assistant registers itself
  const reg = await s.register({ client_name: 'Claude', redirect_uris: [CLAUDE, 'https://claude.com/api/mcp/auth_callback'], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none', application_type: 'web' });
  assert.equal(reg.status, 201); assert.match(reg.json.client_id, /^arc_/); assert.deepEqual([reg.json.token_endpoint_auth_method, reg.json.client_name, reg.json.client_secret], ['none', 'Claude', undefined]);
  for (const [body, err] of [[{ redirect_uris: ['http://evil.example/cb'] }, 'invalid_redirect_uri'], [{ redirect_uris: [] }, 'invalid_redirect_uri'], [{}, 'invalid_redirect_uri'], [{ redirect_uris: [CLAUDE], token_endpoint_auth_method: 'client_secret_post' }, 'invalid_client_metadata'], [{ redirect_uris: [CLAUDE], grant_types: ['client_credentials'] }, 'invalid_client_metadata']] as const)
    assert.equal((await s.register(body)).json.error, err);
  assert.equal((await fetch(base + '/oauth/register', { method: 'POST', body: 'not json' })).status, 400);

  // 3. the request to connect: refused on a page until the return address is proven, sent back to the assistant after
  const { verifier, challenge } = pkce();
  const q = { client_id: reg.json.client_id, redirect_uri: CLAUDE, response_type: 'code', state: 'st-1 &=?', code_challenge: challenge, code_challenge_method: 'S256', resource: base + '/mcp', scope: 'read offline_access' };
  const open = async (over: Record<string, string | undefined>) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries({ ...q, ...over })) if (v !== undefined) p.set(k, v); const r = await fetch(base + '/oauth/authorize?' + p, { redirect: 'manual' }); return { status: r.status, text: await r.text(), to: r.headers.get('location') ? new URL(r.headers.get('location')!) : undefined, csp: r.headers.get('content-security-policy') ?? '', frame: r.headers.get('x-frame-options') }; };
  const page = await open({});
  assert.equal(page.status, 200); assert.ok(page.text.includes('Connect Claude to Access Register') && page.text.includes('name="state" value="st-1 &amp;=?"') && page.text.includes('/brand/logo.png'));
  assert.ok(page.csp.includes("default-src 'none'") && page.csp.includes("frame-ancestors 'none'") && page.frame === 'DENY' && !page.text.includes('<script'));
  for (const over of [{ client_id: 'arc_doesnotexist00' }, { client_id: undefined }, { redirect_uri: 'https://evil.example/cb' }, { redirect_uri: CLAUDE + '?x=1' }, { redirect_uri: undefined }, { client_id: 'https://unknown.example/client.json' }]) {
    const r = await open(over); assert.deepEqual([r.status, r.to], [400, undefined], JSON.stringify(over)); assert.ok(r.text.includes('Nothing was shared'));
  }
  for (const [over, err] of [[{ response_type: 'token' }, 'unsupported_response_type'], [{ code_challenge: undefined }, 'invalid_request'], [{ code_challenge_method: 'plain' }, 'invalid_request'], [{ code_challenge_method: undefined }, 'invalid_request'], [{ code_challenge: 'short' }, 'invalid_request'], [{ resource: 'https://other.example/mcp' }, 'invalid_target'], [{ resource: base }, 'invalid_target']] as const) {
    const r = await open(over); assert.equal(r.status, 303, JSON.stringify(over)); assert.deepEqual([r.to!.origin + r.to!.pathname, r.to!.searchParams.get('error'), r.to!.searchParams.get('state'), r.to!.searchParams.get('iss')], [CLAUDE, err, 'st-1 &=?', base]);
  }
  assert.equal((await open({ resource: base.replace('http://', 'HTTP://') + '/mcp/' })).status, 200, 'the same address, written differently');
  assert.equal((await fetch(base + `/oauth/authorize?client_id=${q.client_id}&client_id=${q.client_id}`)).status, 400, 'a repeated field');

  // 4. signing in: the double knock, administrators only, nothing given away on a wrong password
  const off = await s.authorise(q); assert.ok(!off.to && off.signed.text.includes('The AI connection is switched off for this account'), 'the client has not switched it on');
  await s.api(boss, 'POST', 'ai', { enabled: true });
  (s.ai as any).allowedBySupplier = () => false;
  assert.ok((await s.authorise(q)).signed.text.includes('Your supplier has not enabled AI connections'), 'the supplier has not allowed it'); delete (s.ai as any).allowedBySupplier;
  for (const who of [{ tenant: T, username: 'boss', password: 'wrong-password-123' }, { tenant: T, username: 'nobody', password: PW }, { tenant: 'nowhere', username: 'boss', password: PW }]) {
    const r = await s.authorise(q, who); assert.ok(!r.to && r.signed.status === 200 && r.signed.text.includes('The account, username, password or 2FA code is not right.') && !r.signed.text.includes(who.password)); assert.ok(r.signed.text.includes(`value="${who.username}"`), 'what was typed is kept, except the password');
  }
  assert.ok((await s.authorise(q, { tenant: T, username: 'oper', password: PW })).signed.text.includes('Only an administrator can connect an assistant'));
  assert.equal((await s.form('/oauth/authorize', { step: 'signin', ...q, tenant: T, username: 'boss', password: PW }, { origin: 'https://evil.example' })).status, 403, 'a form posted from another site');
  assert.ok((await s.form('/oauth/authorize', { step: 'signin', ...q, tenant: T, username: 'boss', password: PW }, { origin: 'null' })).text.includes('name="ticket"'), 'what a browser really sends from this page: the page asks it not to say where requests come from');
  assert.ok((await s.form('/oauth/authorize', { step: 'signin', ...q, tenant: T, username: 'boss', password: PW }, { origin: base })).text.includes('name="ticket"'));
  assert.equal(s.store.listOauthGrants(T).length, 0);

  // 5. the consent page says who and where; cancel tells the assistant no
  const role = s.roles.save(T, { name: 'Cape Town desk', base: 'viewer', access: Object.fromEntries(Object.keys(AREAS).map(k => [k, 'view'])), areas: ['cpt'] }, 'boss');
  const seen = await s.authorise(q, undefined, 'viewer', 'deny'), consent = seen.signed.text;
  assert.ok(consent.includes('Allow Claude to read from Access Register?') && consent.includes('<dd id="where">claude.ai<') && consent.includes('not checked') && consent.includes('Cape Town desk') && consent.includes('signed in as boss for the account acme'));
  assert.ok((seen.signed.headers.get('content-security-policy') ?? '').includes("form-action 'self' https://claude.ai;"), 'the form may be sent on to the checked address only');
  assert.deepEqual([seen.done!.status, seen.to!.searchParams.get('error'), seen.to!.searchParams.get('code'), seen.to!.searchParams.get('state')], [303, 'access_denied', null, 'st-1 &=?']);
  const stale = await s.form('/oauth/authorize', { step: 'decide', ticket: /name="ticket" value="([^"]+)"/.exec(consent)![1], role: 'viewer', decision: 'allow' });
  assert.ok(stale.status === 400 && stale.text.includes('expired'), 'a consent page works once');
  assert.equal((await s.form('/oauth/authorize', { step: 'decide', ticket: 'art_made-up', role: 'viewer', decision: 'allow' })).status, 400);

  // 6. allow: a code comes back, and only the right verifier turns it into tokens
  const ok = await s.authorise(q, undefined, role.id);
  assert.deepEqual([ok.done!.status, ok.to!.origin + ok.to!.pathname, ok.to!.searchParams.get('state'), ok.to!.searchParams.get('iss'), ok.to!.searchParams.get('error')], [303, CLAUDE, 'st-1 &=?', base, null]);
  const code = ok.to!.searchParams.get('code')!; assert.match(code, /^arz_/);
  for (const [extra, v, why] of [[{}, pkce().verifier, 'another verifier'], [{ client_id: 'arc_someoneelse000' }, verifier, 'another client'], [{ redirect_uri: 'https://claude.com/api/mcp/auth_callback' }, verifier, 'another return address'], [{ code: 'arz_guess' }, verifier, 'a guessed code']] as const) {
    const r = await s.exchange(q, code, v, extra); assert.deepEqual([r.status, r.json.error], [400, 'invalid_grant'], why);
  }
  assert.equal((await s.exchange(q, code, verifier, { resource: 'https://other.example/mcp' })).json.error, 'invalid_target');
  assert.equal((await fetch(base + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400, 'the token address takes a form, not JSON');
  assert.equal((await s.form('/oauth/token', { grant_type: 'password', username: 'boss', password: PW })).json.error, 'unsupported_grant_type');
  const tok = await s.exchange(q, code, verifier);
  assert.equal(tok.status, 200); assert.deepEqual([tok.json.token_type, tok.json.expires_in, tok.json.scope, tok.headers.get('cache-control')], ['Bearer', 3600, 'read', 'no-store']);
  assert.match(tok.json.access_token, /^aro_/); assert.match(tok.json.refresh_token, /^arr_/);
  assert.ok(!JSON.stringify(s.store.listOauthGrants(T)).includes(tok.json.access_token.slice(8, 30)), 'only hashes are stored');

  // 7. the token works on /mcp as the chosen user type, and every question is on the audit trail
  const list = await s.mcp(tok.json.access_token, 'tools/list'); assert.equal(list.status, 200); assert.ok(list.json.result.tools.some((x: any) => x.name === 'list_terminals'));
  const terms = await s.mcp(tok.json.access_token, 'tools/call', { name: 'list_terminals', arguments: {} });
  assert.ok(JSON.stringify(terms.json).includes('CPT In') && !JSON.stringify(terms.json).includes('DBN In'), 'limited to the user type\'s area');
  const conns = (await s.api(boss, 'GET', 'ai')).json;
  assert.deepEqual([conns.signIn, conns.connections.length, conns.connections[0].name, conns.connections[0].returnsTo, conns.connections[0].roleName, conns.connections[0].createdBy, conns.connections[0].calls], [true, 1, 'Claude', 'claude.ai', 'Cape Town desk', 'boss', 1]);
  const trail = s.store.auditLog(T) as any[];
  assert.ok(trail.some(a => a.action === 'ai.connect' && a.actor === 'boss' && a.detail.includes('"returnsTo":"claude.ai"') && a.detail.includes('Cape Town desk')) && trail.some(a => a.action === 'ai.call' && a.actor === 'AI sign-in: Claude'));
  const wrong = await s.mcp('aro_' + 'x'.repeat(43), 'tools/list'); assert.equal(wrong.status, 401); assert.ok(wrong.headers.get('www-authenticate')!.endsWith('error="invalid_token"'));
  assert.equal((await s.mcp(tok.json.refresh_token, 'tools/list')).status, 401, 'a refresh token is not a pass');
  assert.throws(() => s.ai.authenticate(tok.json.access_token, Date.now(), 'https://other.example/mcp'), /not valid/, 'a token is only good for the address it was issued for');
  assert.throws(() => s.ai.authenticate(tok.json.access_token, Date.now() + 3_600_001, base + '/mcp'), /not valid/, 'after an hour');
  assert.equal(s.ai.authenticate(tok.json.access_token, Date.now() + 3_500_000, base + '/mcp').tenant, T);
  assert.equal((await s.api(await s.login('other', 'boss'), 'GET', 'ai')).json.connections.length, 0, 'another account does not see it');

  // 8. the same code a second time: refused, and the connection it made is closed
  assert.equal((await s.exchange(q, code, verifier)).json.error, 'invalid_grant');
  assert.equal((await s.mcp(tok.json.access_token, 'tools/list')).status, 401); assert.equal(s.store.listOauthGrants(T).length, 0);
  assert.ok((s.store.auditLog(T) as any[]).some(a => a.action === 'ai.disconnect' && a.detail.includes('presented twice')));
});

test('sign-in for assistants: renewing, switching off, disconnecting, and what ends a connection', async t => {
  const s = await setup(t), { base } = s, boss = await s.login(T, 'boss'); await s.api(boss, 'POST', 'ai', { enabled: true });
  const reg = await s.register({ client_name: 'Claude', redirect_uris: [CLAUDE] });
  const connect = async () => { const { verifier, challenge } = pkce(), q = { client_id: reg.json.client_id, redirect_uri: CLAUDE, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' }; const a = await s.authorise(q); return (await s.exchange(q, a.to!.searchParams.get('code')!, verifier)).json; };
  const refresh = (token: string, extra: Record<string, string> = {}) => s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: token, client_id: reg.json.client_id, ...extra });
  const fresh = (token: string, now: number) => { try { return s.oauth.token(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: reg.json.client_id }), base, now); } catch (e) { return e as OAuthError; } };

  // renewing replaces both tokens; the old access token stops, the connection stays one connection
  const a = await connect(), b = (await refresh(a.refresh_token)).json;
  assert.ok(b.access_token && b.access_token !== a.access_token && b.refresh_token !== a.refresh_token);
  assert.deepEqual([(await s.mcp(a.access_token, 'tools/list')).status, (await s.mcp(b.access_token, 'tools/list')).status, s.store.listOauthGrants(T).length], [401, 200, 1]);
  assert.equal((await refresh(b.refresh_token, { client_id: 'arc_someoneelse000' })).json.error, 'invalid_grant');
  assert.equal((await refresh('arr_made-up')).json.error, 'invalid_grant');
  // the token just replaced, presented again at once: an answer that got lost. Presented later: a copy someone kept, so the connection is closed.
  const c = (await refresh(a.refresh_token)).json; assert.ok(c.access_token, 'a retry within a minute is honoured');
  const now = Date.now(), d = fresh(c.refresh_token, now + 10 * 60_000) as any; assert.ok(d.access_token);
  const late = fresh(c.refresh_token, now + 12 * 60_000) as OAuthError; assert.equal(late.code, 'invalid_grant');
  assert.equal(s.store.listOauthGrants(T).length, 0); assert.equal((fresh(d.refresh_token, now + 13 * 60_000) as OAuthError).code, 'invalid_grant');
  assert.ok((s.store.auditLog(T) as any[]).some(x => x.action === 'ai.disconnect' && x.detail.includes('presented again')));
  // unused for 60 days: gone
  const e = await connect(); assert.equal((fresh(e.refresh_token, Date.now() + 61 * 86_400_000) as OAuthError).code, 'invalid_grant'); assert.equal(s.store.listOauthGrants(T).length, 0);

  // either switch closes the door at once and opens it again; the connection is kept
  const f = await connect();
  await s.api(boss, 'POST', 'ai', { enabled: false });
  const closed = await s.mcp(f.access_token, 'tools/list'); assert.deepEqual([closed.status, closed.headers.get('www-authenticate')], [403, null]);
  assert.ok((await refresh(f.refresh_token)).json.access_token, 'renewing still works, so it resumes without a new sign-in');
  await s.api(boss, 'POST', 'ai', { enabled: true });
  const g = (await refresh(f.refresh_token)).json; assert.ok(g.access_token, 'within the retry minute');
  assert.equal((await s.mcp(g.access_token, 'tools/list')).status, 200);
  // the user type it was given is deleted: refused, with a reason
  const role = s.roles.save(T, { name: 'Temp', base: 'viewer', access: { dashboard: 'view', devices: 'view' } }, 'boss'), q2 = pkce(), qq = { client_id: reg.json.client_id, redirect_uri: CLAUDE, response_type: 'code', code_challenge: q2.challenge, code_challenge_method: 'S256' };
  const h = (await s.exchange(qq, (await s.authorise(qq, undefined, role.id)).to!.searchParams.get('code')!, q2.verifier)).json;
  s.roles.remove(T, role.id, 'boss'); assert.equal((await s.mcp(h.access_token, 'tools/list')).status, 403);
  assert.equal((await s.api(boss, 'GET', 'ai')).json.connections.find((x: any) => x.role === role.id).roleName, '(user type deleted)');
  assert.ok((await s.authorise(qq, undefined, role.id)).done!.text.includes('Choose the user type'), 'a user type that does not exist cannot be picked');

  // an administrator disconnects one; the assistant can also say it is done
  const list = (await s.api(boss, 'GET', 'ai')).json.connections; assert.equal(list.length, 2);
  assert.equal((await s.api(await s.login('other', 'boss'), 'DELETE', 'ai/connections/' + list[0].id)).status, 404, 'not from another account');
  assert.equal((await s.api(await s.login(T, 'oper'), 'DELETE', 'ai/connections/' + list[0].id)).status, 403);
  assert.equal((await s.api(boss, 'DELETE', 'ai/connections/' + list[0].id)).status, 200); assert.equal((await s.mcp(g.access_token, 'tools/list')).status, 401);
  assert.equal((await s.form('/oauth/revoke', { token: h.refresh_token })).status, 200); assert.equal((await s.form('/oauth/revoke', { token: 'unknown' })).status, 200);
  assert.equal(s.store.listOauthGrants(T).length, 0);
  // the administrator who allowed it is no longer one: the connection ends
  await s.auth.createAdmin(T, 'second', PW, 'admin');
  const p3 = pkce(), q3 = { ...qq, code_challenge: p3.challenge }, i = (await s.exchange(q3, (await s.authorise(q3, { tenant: T, username: 'second', password: PW })).to!.searchParams.get('code')!, p3.verifier)).json;
  assert.equal((await s.mcp(i.access_token, 'tools/list')).status, 200);
  const rec = s.store.getAdmin(T, 'second'); s.store.putAdmin(T, 'second', { ...rec, role: 'operator' });
  assert.equal((await s.mcp(i.access_token, 'tools/list')).status, 401); assert.equal((await refresh(i.refresh_token)).json.error, 'invalid_grant'); assert.equal(s.store.listOauthGrants(T).length, 0);
  // at most 20 connected assistants
  for (let n = 0; n < 20; n++) assert.ok((await connect()).access_token, 'connection ' + n);
  const p4 = pkce(), q4 = { ...qq, code_challenge: p4.challenge }, over = await s.exchange(q4, (await s.authorise(q4)).to!.searchParams.get('code')!, p4.verifier);
  assert.deepEqual([over.json.error, /already has 20 connected assistants/.test(over.json.error_description)], ['invalid_grant', true]);
});

test('sign-in for assistants: an app known by the address of its own description (Client ID Metadata Document)', async t => {
  const s = await setup(t), { base } = s, boss = await s.login(T, 'boss'); await s.api(boss, 'POST', 'ai', { enabled: true });
  const id = 'https://claude.ai/oauth/claude-code-client-metadata', doc = (d: any, cacheControl?: string): FetchedDoc => ({ status: 200, type: 'application/json', body: JSON.stringify(d), cacheControl });
  s.docs[id] = doc({ client_id: id, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' }, 'public, max-age=3600');
  const p = pkce(), q = { client_id: id, redirect_uri: 'http://localhost:3118/callback', response_type: 'code', state: 'x', code_challenge: p.challenge, code_challenge_method: 'S256', resource: base + '/mcp' };
  const a = await s.authorise(q), consent = a.signed.text;
  assert.ok(consent.includes('It identifies itself at claude.ai.') && consent.includes('<dd id="where">localhost:3118<') && consent.includes('a program on the computer you are using'));
  assert.ok((a.signed.headers.get('content-security-policy') ?? '').includes("form-action 'self' http://localhost:*;"));
  assert.equal(a.to!.origin + a.to!.pathname, 'http://localhost:3118/callback');
  const tok = (await s.exchange(q, a.to!.searchParams.get('code')!, p.verifier)).json; assert.equal((await s.mcp(tok.access_token, 'tools/list')).status, 200);
  assert.deepEqual([(await s.api(boss, 'GET', 'ai')).json.connections[0].name, (await s.api(boss, 'GET', 'ai')).json.connections[0].returnsTo], ['Claude Code', 'localhost:3118']);
  assert.equal(s.fetches(), 1, 'the description is fetched once and remembered');
  const openStatus = async (client_id: string, redirect_uri = 'http://localhost:1/callback') => { const r = await fetch(base + '/oauth/authorize?' + new URLSearchParams({ ...q, client_id, redirect_uri }), { redirect: 'manual' }); return { status: r.status, text: await r.text() }; };
  assert.equal((await openStatus(id, 'https://evil.example/callback')).status, 400, 'an address the description does not list');
  // descriptions that must not be trusted
  const bad: Record<string, FetchedDoc | Error> = {
    'https://a.example/wrong-id.json': doc({ client_id: 'https://claude.ai/oauth/claude-code-client-metadata', client_name: 'Claude Code', redirect_uris: ['http://localhost/callback'] }),
    'https://a.example/secret.json': doc({ client_id: 'https://a.example/secret.json', redirect_uris: ['http://localhost/callback'], token_endpoint_auth_method: 'client_secret_basic' }),
    'https://a.example/no-uris.json': doc({ client_id: 'https://a.example/no-uris.json', client_name: 'X' }),
    'https://a.example/bad-uri.json': doc({ client_id: 'https://a.example/bad-uri.json', redirect_uris: ['http://evil.example/cb'] }),
    'https://a.example/not-json': { status: 200, type: 'text/html', body: '<html>' },
    'https://a.example/moved.json': { status: 302, type: '', body: '' },
    'https://a.example/down.json': new Error('no answer in time'),
  };
  Object.assign(s.docs, bad);
  for (const u of Object.keys(bad)) { const r = await openStatus(u); assert.equal(r.status, 400, u); assert.ok(r.text.includes('could not be used') && r.text.includes('a.example'), u); }
  const before = s.fetches(); await openStatus('https://a.example/down.json'); assert.equal(s.fetches(), before, 'a failure is remembered for a minute, so a stranger cannot make this server fetch in a loop');
  for (const u of ['http://a.example/client.json', 'https://a.example', 'https://a.example/', 'https://user@a.example/c.json', 'https://a.example/c.json#x', 'https://a.example/x/../c.json', 'ftp://a.example/c.json']) { const n = s.fetches(), r = await openStatus(u); assert.deepEqual([r.status, s.fetches()], [400, n], u + ' is never fetched'); }
  // switched off: only registered apps, and the discovery document says so
  const off = await setup(t, { documents: false }); off.docs[id] = s.docs[id];
  assert.equal(((await (await fetch(off.base + '/.well-known/oauth-authorization-server')).json()) as any).client_id_metadata_document_supported, false);
  assert.equal((await fetch(off.base + '/oauth/authorize?' + new URLSearchParams({ ...q, resource: off.base + '/mcp' }), { redirect: 'manual' })).status, 400); assert.equal(off.fetches(), 0);
});

test('sign-in for assistants: fetching an app\'s description over https refuses private addresses, follows no redirects and reads little', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ar-cert-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  try { execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' }); }
  catch { return t.skip('openssl is not installed here'); }
  const cert = readFileSync(join(dir, 'c.pem'), 'utf8'); let hits = 0;
  const srv = createHttps({ key: readFileSync(join(dir, 'k.pem')), cert }, (req, res) => {
    hits++;
    if (req.url === '/client.json') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=120' }); return res.end(JSON.stringify({ client_id: 'x', host: req.headers.host })); }
    if (req.url === '/moved') { res.writeHead(302, { location: '/client.json' }); return res.end(); }
    if (req.url === '/huge') { res.writeHead(200); return res.end('x'.repeat(200_000)); }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(r => srv.listen(0, r)); t.after(() => { srv.close(); srv.closeAllConnections(); });
  const at = `https://localhost:${(srv.address() as AddressInfo).port}`, get = httpsDocFetcher({ allowLoopback: true, ca: cert });
  const ok = await get(at + '/client.json'); assert.deepEqual([ok.status, ok.cacheControl, JSON.parse(ok.body).host], [200, 'max-age=120', new URL(at).host]);
  assert.equal((await get(at + '/moved')).status, 302, 'a redirect is reported, not followed');
  await assert.rejects(get(at + '/huge'), /too large/);
  await assert.rejects(httpsDocFetcher({ allowLoopback: true })(at + '/client.json'), /self.signed|certificate/i, 'the certificate is checked');
  const n = hits;
  await assert.rejects(httpsDocFetcher({ ca: cert })(at + '/client.json'), /localhost is this server itself/);
  for (const u of ['https://127.0.0.1:1/c.json', 'https://192.168.0.65/c.json', 'https://10.0.0.1/c.json', 'https://169.254.169.254/latest/meta-data', 'https://[::1]:1/c.json', 'https://[fd00::1]/c.json']) await assert.rejects(httpsDocFetcher()(u), /this server itself|private network|link-local/, u);
  assert.equal(hits, n, 'nothing was connected to');
});
