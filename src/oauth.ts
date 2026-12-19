// Signing an AI assistant in (OAuth 2.1), as the MCP authorization rules ask for it.
//
// A pasted key (ai.ts) works for assistants that let you set a header. Hosted assistants such as Claude instead send
// the person to a sign-in page: an administrator signs in here, sees who is asking and where the answer goes, picks the
// user type the assistant acts as, and allows it. The assistant then holds a short-lived token it renews by itself.
//
// TracRegisterOne is both sides here: the protected resource (/mcp) and the authorization server (/oauth/*).
//   discovery      /.well-known/oauth-protected-resource[/mcp]  (RFC 9728),  /.well-known/oauth-authorization-server  (RFC 8414)
//   who is asking  a Client ID Metadata Document (the client_id is an https address we fetch), or dynamic registration (RFC 7591)
//   the grant      authorization code with PKCE S256 only, public clients only, bound to this server's /mcp address (RFC 8707)
//   tokens         opaque, stored as hashes; access 1 hour; refresh 60 days, replaced at every use
// The double knock still rules: nothing here works for a client unless the supplier allows AI and the client switched it on.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';
import type { AiService } from './ai.ts';
import type { AuthService } from './auth.ts';
import { listRoles } from './roles.ts';

const ACCESS_MS = 3_600_000, REFRESH_MS = 60 * 86_400_000, CODE_MS = 5 * 60_000, TICKET_MS = 10 * 60_000, GRACE_MS = 60_000;
const MAX_CONNECTIONS = 20, MAX_CLIENTS = 2000, MAX_FORM = 20_000, DOC_BYTES = 64_000;
export const SCOPE = 'read';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const secret = (prefix: string) => prefix + randomBytes(32).toString('base64url');
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

export interface OAuthClient { id: string; name: string; redirectUris: string[]; /** How we know it: it registered itself here, or it publishes a document at the address that is its id. */ kind: 'registered' | 'document' }
export interface Grant { id: string; clientId: string; clientName: string; /** Where the answer went when it was allowed. */ returnsTo: string; role: string; resource: string; scope: string; createdAt: string; createdBy: string; accessExp: number; refreshExp: number; rotatedAt?: number; lastUsedAt?: string; calls: number }
/** An OAuth protocol error: sent as JSON from the token endpoint, or back to the assistant on the redirect. */
export class OAuthError extends Error { code: string; status: number; constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; } }
/** Something is wrong before we know the redirect address can be trusted: shown to the person, never sent anywhere. */
class PageError extends Error {}
class RedirectError extends Error { code: string; to: string; state?: string; constructor(code: string, message: string, to: string, state?: string) { super(message); this.code = code; this.to = to; this.state = state; } }

// ---- addresses
const header = (req: IncomingMessage, k: string) => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
/** The address people and assistants reach this server at. Set ACCESSCTL_PUBLIC_URL behind a proxy; otherwise it is read from the request. */
export function publicBase(req: IncomingMessage, configured?: string): string {
  if (configured) return configured;
  const host = header(req, 'host') ?? '', https = (header(req, 'x-forwarded-proto') ?? '').split(',')[0].trim().toLowerCase() === 'https' || !!(req.socket as any).encrypted;
  return `${https ? 'https' : 'http'}://${/^[A-Za-z0-9.\-:\[\]]{1,255}$/.test(host) ? host.toLowerCase() : 'localhost'}`;
}
export function checkPublicUrl(v: string | undefined): string | undefined {
  if (!v?.trim()) return undefined;
  let u: URL; try { u = new URL(v.trim()); } catch { throw new Error('ACCESSCTL_PUBLIC_URL must be a full address such as https://access.example.com'); }
  if (!['https:', 'http:'].includes(u.protocol) || u.pathname !== '/' || u.search || u.hash || u.username) throw new Error('ACCESSCTL_PUBLIC_URL must be only the scheme and host, such as https://access.example.com');
  return u.origin;
}
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const isLoopback = (u: URL) => u.protocol === 'http:' && LOOPBACK.includes(u.hostname);
const BAD_SCHEMES = ['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ws:', 'wss:', 'ftp:', 'mailto:', 'tel:', 'sms:', 'chrome:', 'view-source:', 'intent:'];
/** Why an address may not be used to send the assistant its answer, or undefined when it may. */
export function redirectProblem(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v || v.length > 2000 || /[\s\u0000-\u001f]/.test(v)) return 'not a valid address';
  let u: URL; try { u = new URL(v); } catch { return 'not a valid address'; }
  if (u.hash || v.includes('#')) return 'must not contain a fragment (#)';
  if (u.username || u.password) return 'must not contain a username or password';
  if (u.protocol === 'https:') return undefined;
  if (u.protocol === 'http:') return isLoopback(u) ? undefined : 'must use https, unless it is on the computer itself (localhost)';
  return BAD_SCHEMES.includes(u.protocol) || !/^[a-z][a-z0-9+.\-]{1,60}:$/.test(u.protocol) ? 'uses a scheme that is not allowed' : undefined; // an installed app's own scheme
}
/** Exact match, except that an app on the computer itself may listen on any port (RFC 8252). */
export function redirectMatches(registered: string[], presented: string): boolean {
  if (registered.includes(presented)) return true;
  let p: URL; try { p = new URL(presented); } catch { return false; }
  if (!isLoopback(p)) return false;
  return registered.some(r => { try { const u = new URL(r); return isLoopback(u) && u.hostname === p.hostname && u.pathname === p.pathname && u.search === p.search; } catch { return false; } });
}
/** What to show the person for "where the answer goes". */
const whereTo = (uri: string) => { const u = new URL(uri); return u.protocol === 'https:' || u.protocol === 'http:' ? u.host : `the app that opens ${u.protocol}// links`; };

// ---- fetching a client's document from the internet, without letting it point us at our own network
/** Why this server must not connect to an address on a stranger's say-so, or undefined for a public address. */
export function addressProblem(ip: string): string | undefined {
  const low = ip.toLowerCase(), v4 = low.startsWith('::ffff:') && isIP(low.slice(7)) === 4 ? low.slice(7) : low;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number);
    if (a === 127 || a === 0) return 'this server itself';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return 'a private network address';
    if (a === 169 && b === 254) return 'a link-local address';
    return a >= 224 ? 'not a public address' : undefined;
  }
  if (low === '::1' || low === '::') return 'this server itself';
  if (/^fe[89ab]/.test(low)) return 'a link-local address';
  if (/^f[cd]/.test(low)) return 'a private network address';
  return /^ff/.test(low) || low.startsWith('::ffff:') || low.startsWith('64:ff9b:') ? 'not a public address' : undefined;
}
export interface FetchedDoc { status: number; type: string; body: string; cacheControl?: string }
export type DocFetcher = (url: string) => Promise<FetchedDoc>;
/** GET one https document: public addresses only, the checked address is the one connected to, no redirects followed, small and quick. */
export function httpsDocFetcher(o: { allowLoopback?: boolean; ca?: string } = {}): DocFetcher {
  return async url => {
    const u = new URL(url), name = u.hostname.replace(/^\[|\]$/g, '');
    const found = isIP(name) ? [{ address: name }] : await lookup(name, { all: true }).catch(() => { throw new Error(`the name ${name} could not be found`); });
    if (!found.length) throw new Error(`the name ${name} could not be found`);
    for (const a of found) { const why = addressProblem(a.address); if (why && !(o.allowLoopback && why === 'this server itself')) throw new Error(`${name} is ${why}`); }
    return new Promise<FetchedDoc>((resolve, reject) => {
      const req = httpsRequest({ host: found[0].address, servername: isIP(name) ? undefined : name, port: u.port || 443, path: u.pathname + u.search, method: 'GET', ca: o.ca, timeout: 5000,
        headers: { host: u.host, accept: 'application/json', 'user-agent': 'TracRegisterOne (client metadata)' } }, res => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > DOC_BYTES) { req.destroy(new Error('the document is too large')); } else chunks.push(c); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8'), cacheControl: res.headers['cache-control'] }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('no answer in time'))); req.on('error', reject); req.end();
    });
  };
}

interface AuthRequest { client: OAuthClient; redirectUri: string; /** Whether the request named it (then the token request must name the same one). */ redirectGiven: boolean; state?: string; challenge: string; resource: string }
interface Ticket { tenant: string; username: string; q: AuthRequest; exp: number }
interface Code { tenant: string; username: string; role: string; q: AuthRequest; exp: number; grantId?: string }
export interface OAuthOptions { /** https://access.example.com: the address this server is reached at. */ publicUrl?: string; /** Accept clients that identify themselves by a document address. Default on. */ documents?: boolean; fetchDoc?: DocFetcher }

export class OAuthService {
  private store: Store; private ai: AiService; private auth: AuthService; private opts: OAuthOptions; private fetchDoc: DocFetcher;
  private tickets = new Map<string, Ticket>(); private codes = new Map<string, Code>();
  private docs = new Map<string, { client?: OAuthClient; error?: string; exp: number }>();
  constructor(store: Store, ai: AiService, auth: AuthService, opts: OAuthOptions = {}) { this.store = store; this.ai = ai; this.auth = auth; this.opts = opts; this.fetchDoc = opts.fetchDoc ?? httpsDocFetcher(); }
  get documents() { return this.opts.documents !== false; }
  base(req: IncomingMessage) { return publicBase(req, this.opts.publicUrl); }
  static resource(base: string) { return base + '/mcp'; }

  resourceMetadata(base: string) { return { resource: OAuthService.resource(base), authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'TracRegisterOne' }; }
  serverMetadata(base: string) {
    return { issuer: base, authorization_endpoint: base + '/oauth/authorize', token_endpoint: base + '/oauth/token', registration_endpoint: base + '/oauth/register', revocation_endpoint: base + '/oauth/revoke',
      response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'], scopes_supported: [SCOPE, 'offline_access'],
      client_id_metadata_document_supported: this.documents, authorization_response_iss_parameter_supported: true };
  }

  // ---- who is asking
  /** Dynamic registration (RFC 7591). Anyone may register; a registration is only a name and the addresses an answer may go to. */
  register(body: any, now = Date.now()) {
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10) throw new OAuthError('invalid_redirect_uri', 'redirect_uris must list between 1 and 10 addresses');
    for (const u of uris) { const why = redirectProblem(u); if (why) throw new OAuthError('invalid_redirect_uri', `${clean(u, 200)}: ${why}`); }
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none') throw new OAuthError('invalid_client_metadata', 'only public clients are supported: token_endpoint_auth_method must be "none"');
    for (const g of Array.isArray(body.grant_types) ? body.grant_types : []) if (!['authorization_code', 'refresh_token'].includes(g)) throw new OAuthError('invalid_client_metadata', `grant type ${clean(g, 40)} is not supported`);
    this.store.pruneOauthClients(now - 90 * 86_400_000);
    if (this.store.countOauthClients() >= MAX_CLIENTS && (this.store.pruneOauthClients(now - 86_400_000), this.store.countOauthClients() >= MAX_CLIENTS)) throw new OAuthError('temporarily_unavailable', 'too many registrations, try again later', 429);
    const rec: OAuthClient = { id: 'arc_' + randomBytes(18).toString('base64url'), name: clean(body.client_name, 80) || 'An unnamed app', redirectUris: uris, kind: 'registered' };
    this.store.putOauthClient(rec.id, rec, now);
    return { client_id: rec.id, client_id_issued_at: Math.floor(now / 1000), client_name: rec.name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }
  /** A client that is known by the https address of a document it publishes about itself. */
  private async document(url: string, now: number): Promise<OAuthClient> {
    const hit = this.docs.get(url);
    if (hit && hit.exp > now) { if (hit.client) return hit.client; throw new PageError(hit.error); }
    const keep = (ms: number, client?: OAuthClient, error?: string) => { if (this.docs.size > 500) this.docs.clear(); this.docs.set(url, { client, error, exp: now + ms }); };
    try {
      const r = await this.fetchDoc(url);
      if (r.status !== 200) throw new Error(`it answered ${r.status}`);
      let d: any; try { d = JSON.parse(r.body); } catch { throw new Error('it is not JSON'); }
      if (!d || typeof d !== 'object' || d.client_id !== url) throw new Error('the client_id inside it is not its own address');
      if (!Array.isArray(d.redirect_uris) || !d.redirect_uris.length || d.redirect_uris.length > 20 || d.redirect_uris.some((x: unknown) => redirectProblem(x))) throw new Error('its redirect_uris are missing or not allowed');
      if (d.client_secret !== undefined || (d.token_endpoint_auth_method !== undefined && d.token_endpoint_auth_method !== 'none')) throw new Error('it asks for a kind of client sign-in that is not supported (only "none")');
      const client: OAuthClient = { id: url, name: clean(d.client_name, 80) || new URL(url).host, redirectUris: d.redirect_uris, kind: 'document' };
      const age = /(?:^|,)\s*max-age=(\d+)/i.exec(r.cacheControl ?? '');
      keep(Math.min(Math.max(age ? Number(age[1]) * 1000 : 300_000, 60_000), 86_400_000), client);
      return client;
    } catch (e: any) {
      const error = `The app's own description at ${new URL(url).host} could not be used: ${clean(e?.message, 200) || 'it could not be read'}.`;
      keep(60_000, undefined, error); throw new PageError(error);
    }
  }
  private async client(id: string, now: number): Promise<OAuthClient> {
    if (/^arc_[A-Za-z0-9_-]{10,}$/.test(id)) { const c = this.store.getOauthClient(id) as OAuthClient | undefined; if (c) return c; }
    else if (this.documents && id.length <= 500) {
      let u: URL | undefined; try { u = new URL(id); } catch { /* not an address */ }
      if (u && u.protocol === 'https:' && u.pathname !== '/' && !u.hash && !u.username && !u.password && u.href === id) return this.document(id, now);
    }
    throw new PageError('This app is not known here. Remove the connection in the assistant and add it again.');
  }

  // ---- the request to connect
  /** Check a request before anyone signs in. Throws a PageError until the return address is proven, and a RedirectError after. */
  async check(p: URLSearchParams, base: string, now = Date.now()): Promise<AuthRequest> {
    for (const k of new Set(p.keys())) if (p.getAll(k).length > 1) throw new PageError(`The request repeats "${clean(k, 40)}". Start again from the assistant.`);
    const client = await this.client(p.get('client_id') ?? '', now), given = p.get('redirect_uri');
    if (!given && client.redirectUris.length !== 1) throw new PageError('The request does not say where to return to. Start again from the assistant.');
    const redirectUri = given ?? client.redirectUris[0];
    if (redirectProblem(redirectUri) || !redirectMatches(client.redirectUris, redirectUri)) throw new PageError('The address this request wants to return to is not one the app registered. Nothing was sent. Start again from the assistant.');
    const state = p.get('state') ?? undefined, bad = (code: string, m: string) => new RedirectError(code, m, redirectUri, state);
    if (state && state.length > 2000) throw new PageError('The request is too long. Start again from the assistant.');
    if (p.get('response_type') !== 'code') throw bad('unsupported_response_type', 'only response_type=code is supported');
    const challenge = p.get('code_challenge') ?? '';
    if (!challenge) throw bad('invalid_request', 'code_challenge is required (PKCE)');
    if (p.get('code_challenge_method') !== 'S256') throw bad('invalid_request', 'code_challenge_method must be S256');
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw bad('invalid_request', 'code_challenge is not a S256 challenge');
    const resource = OAuthService.resource(base), asked = p.get('resource');
    if (asked && sameResource(asked, resource) === false) throw bad('invalid_target', `this server only issues tokens for ${resource}`);
    return { client, redirectUri, redirectGiven: !!given, state, challenge, resource };
  }
  /** Step 1: an administrator proves who they are. Gives a one-time ticket for the consent page. */
  async signIn(q: AuthRequest, tenant: string, username: string, password: string, code: string | undefined, now = Date.now()): Promise<{ ticket: string; tenant: string }> {
    const s = await this.auth.login(tenant, username, password, code || undefined, now);
    this.auth.logout(s.token);                                         // this page is not a session in the admin screens
    if (s.role !== 'admin') throw new HttpError(403, 'Only an administrator can connect an assistant. Ask an administrator of this account to do it.');
    if (!this.ai.allowedBySupplier(tenant, now)) throw new HttpError(403, 'Your supplier has not enabled AI connections for this account.');
    if (!this.ai.enabledByClient(tenant)) throw new HttpError(403, 'The AI connection is switched off for this account. Switch it on first: Settings, AI connection.');
    for (const [k, t] of this.tickets) if (t.exp < now) this.tickets.delete(k);
    if (this.tickets.size > 2000) this.tickets.clear();
    const ticket = secret('art_'); this.tickets.set(sha(ticket), { tenant, username, q, exp: now + TICKET_MS });
    return { ticket, tenant };
  }
  ticket(ticket: string, now = Date.now()): Ticket | undefined { const t = this.tickets.get(sha(ticket)); return t && t.exp > now ? t : undefined; }
  roles(tenant: string) { return [{ id: 'viewer', name: 'Viewer (sees every screen, ID numbers masked)' }, ...listRoles(this.store, tenant).map(r => ({ id: r.id, name: r.name }))]; }
  /** Step 2: allow or refuse. Returns the address to send the browser to. */
  decide(ticket: string, allow: boolean, role: string, base: string, now = Date.now()): string {
    const t = this.ticket(ticket, now); this.tickets.delete(sha(ticket));
    if (!t) throw new PageError('This page has expired. Start again from the assistant.');
    const to = new URL(t.q.redirectUri); to.searchParams.set('iss', base); if (t.q.state !== undefined) to.searchParams.set('state', t.q.state);
    if (!allow) { to.searchParams.set('error', 'access_denied'); to.searchParams.set('error_description', 'The administrator did not allow it.'); return to.href; }
    if (!this.roles(t.tenant).some(r => r.id === role)) throw new PageError('Choose the user type the assistant acts as, then allow again. Start again from the assistant.');
    if (!this.ai.live(t.tenant, now)) throw new PageError('The AI connection was switched off for this account in the meantime.');
    for (const [k, c] of this.codes) if (c.exp < now) this.codes.delete(k);
    const code = secret('arz_'); this.codes.set(sha(code), { tenant: t.tenant, username: t.username, role, q: t.q, exp: now + CODE_MS });
    to.searchParams.set('code', code); return to.href;
  }

  // ---- tokens
  private issue(g: Grant, tenant: string, prev: string | null, now: number) {
    const access = secret('aro_'), refresh = secret('arr_');
    g.accessExp = now + ACCESS_MS; g.refreshExp = now + REFRESH_MS;
    this.store.putOauthGrant(tenant, g.id, sha(access), sha(refresh), prev, g);
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: g.scope };
  }
  private adminStill(tenant: string, username: string) { return this.store.getAdmin(tenant, username)?.role === 'admin'; }
  token(p: URLSearchParams, base: string, now = Date.now()) {
    for (const k of new Set(p.keys())) if (p.getAll(k).length > 1) throw new OAuthError('invalid_request', `${clean(k, 40)} is given more than once`);
    const type = p.get('grant_type'), clientId = p.get('client_id') ?? '';
    if (type === 'authorization_code') {
      const key = sha(p.get('code') ?? ''), c = this.codes.get(key);
      if (!c) throw new OAuthError('invalid_grant', 'the code is not valid or was already used');
      if (c.grantId) { this.codes.delete(key); this.drop(c.grantId, c.tenant, 'system', 'its code was presented twice'); throw new OAuthError('invalid_grant', 'the code was already used'); }
      if (c.exp < now) { this.codes.delete(key); throw new OAuthError('invalid_grant', 'the code has expired'); }
      if (clientId !== c.q.client.id) throw new OAuthError('invalid_grant', 'the code was issued to another client');
      const uri = p.get('redirect_uri');
      if ((c.q.redirectGiven || uri !== null) && uri !== c.q.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri does not match the request');
      const verifier = p.get('code_verifier') ?? '';
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== c.q.challenge) throw new OAuthError('invalid_grant', 'code_verifier does not match the challenge');
      const asked = p.get('resource'); if (asked && sameResource(asked, c.q.resource) === false) throw new OAuthError('invalid_target', `the code is for ${c.q.resource}`);
      if (!this.ai.live(c.tenant, now) || !this.adminStill(c.tenant, c.username)) throw new OAuthError('invalid_grant', 'the AI connection is no longer allowed for this account');
      for (const g of this.store.listOauthGrants(c.tenant) as Grant[]) if (g.refreshExp < now) this.store.deleteOauthGrant(g.id);
      if (this.store.listOauthGrants(c.tenant).length >= MAX_CONNECTIONS) throw new OAuthError('invalid_grant', `this account already has ${MAX_CONNECTIONS} connected assistants: disconnect one under Settings, AI connection`);
      const g: Grant = { id: randomUUID(), clientId, clientName: c.q.client.name, returnsTo: whereTo(c.q.redirectUri), role: c.role, resource: c.q.resource, scope: SCOPE, createdAt: new Date(now).toISOString(), createdBy: c.username, accessExp: 0, refreshExp: 0, calls: 0 };
      c.grantId = g.id;                                                // kept until it expires, so a second use is noticed
      const out = this.issue(g, c.tenant, null, now);
      this.store.audit(c.tenant, c.username, 'ai.connect', { assistant: g.clientName, returnsTo: g.returnsTo, userType: this.roles(c.tenant).find(r => r.id === c.role)?.name ?? c.role });
      return out;
    }
    if (type === 'refresh_token') {
      const h = sha(p.get('refresh_token') ?? '');
      let hit = this.store.oauthGrantBy('refresh', h);
      if (!hit) {
        // The token before the current one. A moment after it was replaced this is a retry whose answer got lost; later it is a copy someone kept.
        const old = this.store.oauthGrantBy('prev_refresh', h);
        if (old && now - (old.rec.rotatedAt ?? 0) <= GRACE_MS) hit = old;
        else { if (old) this.drop(old.rec.id, old.tenant, 'system', 'a replaced refresh token was presented again'); throw new OAuthError('invalid_grant', 'the refresh token is not valid'); }
      }
      const g = hit.rec as Grant;
      if (clientId && clientId !== g.clientId) throw new OAuthError('invalid_grant', 'the refresh token was issued to another client');
      if (g.refreshExp < now) { this.store.deleteOauthGrant(g.id); throw new OAuthError('invalid_grant', 'the refresh token has expired'); }
      if (!this.adminStill(hit.tenant, g.createdBy)) { this.drop(g.id, hit.tenant, 'system', `${g.createdBy} is no longer an administrator`); throw new OAuthError('invalid_grant', 'the administrator who allowed this connection no longer can'); }
      g.rotatedAt = now; return this.issue(g, hit.tenant, h, now);
    }
    throw new OAuthError('unsupported_grant_type', 'use authorization_code or refresh_token');
  }
  /** RFC 7009: the assistant says it is done with a token. The whole connection goes; an unknown token is not an error. */
  revoke(p: URLSearchParams) {
    const h = sha(p.get('token') ?? ''), hit = this.store.oauthGrantBy('refresh', h) ?? this.store.oauthGrantBy('access', h);
    if (hit) this.drop(hit.rec.id, hit.tenant, `AI sign-in: ${hit.rec.clientName}`, 'the assistant disconnected');
  }
  private drop(id: string, tenant: string, actor: string, why: string) {
    const g = this.store.oauthGrantBy('id', id); if (!g || !this.store.deleteOauthGrant(id)) return false;
    this.store.audit(tenant, actor, 'ai.disconnect', { assistant: g.rec.clientName, why }); return true;
  }

  // ---- for the settings screen
  connections(tenant: string, now = Date.now()) {
    const names = new Map(this.roles(tenant).map(r => [r.id, r.name]));
    return (this.store.listOauthGrants(tenant) as Grant[]).filter(g => g.refreshExp > now).sort((a, b) => a.createdAt < b.createdAt ? -1 : 1)
      .map(g => ({ id: g.id, name: g.clientName, returnsTo: g.returnsTo, role: g.role, roleName: names.get(g.role) ?? '(user type deleted)', createdAt: g.createdAt, createdBy: g.createdBy, lastUsedAt: g.lastUsedAt, calls: g.calls }));
  }
  disconnect(tenant: string, id: string, actor: string) {
    const g = this.store.oauthGrantBy('id', id);
    if (!g || g.tenant !== tenant || !this.drop(id, tenant, actor, 'disconnected by an administrator')) throw new HttpError(404, 'connection not found');
  }
}

/** Do two resource addresses name the same server? Scheme and host compare without case; a trailing slash does not count. */
function sameResource(a: string, b: string): boolean {
  try { const x = new URL(a), y = new URL(b), path = (u: URL) => u.pathname.replace(/\/+$/, ''); return !x.hash && x.origin === y.origin && path(x) === path(y) && x.search === y.search; } catch { return false; }
}

// ---- over HTTP
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization, mcp-protocol-version', 'access-control-max-age': '600' };
const PLAIN = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
const STYLE = `:root{--bg:#f3f6fb;--card:#fff;--ink:#0c1a30;--mute:#5b6b82;--line:#dce3ee;--accent:#0a66f0;--bad:#c62828}
@media (prefers-color-scheme:dark){:root{--bg:#0a1322;--card:#111e33;--ink:#e6edf7;--mute:#93a4bd;--line:#22344f;--accent:#2f8bff;--bad:#ff7b72}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink)}
main{max-width:440px;margin:7vh auto;padding:22px;background:var(--card);border:1px solid var(--line);border-top:4px solid var(--accent);border-radius:10px}
img{display:block;width:100%;max-width:280px;height:auto;margin:0 auto 16px;background:#fff;border-radius:8px;padding:6px 8px}
h1{font-size:19px;margin:0 0 6px}p{margin:8px 0}.mute{color:var(--mute);font-size:13.5px}.bad{color:var(--bad);font-weight:600}
label{display:block;margin:12px 0 4px;font-size:13px;font-weight:600}input,select{width:100%;padding:9px 10px;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:7px}
dl{margin:14px 0;padding:12px;background:var(--bg);border-radius:8px}dt{font-size:12px;color:var(--mute);text-transform:uppercase;letter-spacing:.04em}dd{margin:0 0 10px;font-weight:600;word-break:break-word}dd:last-child{margin-bottom:0}dd small{display:block;font-weight:400;color:var(--mute)}
.row{display:flex;gap:10px;margin-top:18px}button{flex:1;padding:10px;font:inherit;font-weight:600;border-radius:7px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}button.go{background:var(--accent);border-color:var(--accent);color:#fff}
ul{margin:6px 0 0;padding-left:20px}`;
function html(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><link rel="icon" type="image/png" href="/favicon.png?v=tr1"><style>${STYLE}</style></head><body><main><img src="/brand/logo.png?v=tr1" alt="TracRegisterOne" width="840" height="229" style="background:#fff;border-radius:10px;padding:10px 12px;box-sizing:border-box">${body}</main></body></html>`;
}
const KEEP = ['client_id', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope'];
const hidden = (p: URLSearchParams) => KEEP.filter(k => p.get(k) !== null).map(k => `<input type="hidden" name="${k}" value="${esc(p.get(k))}">`).join('');
function signInPage(q: AuthRequest, p: URLSearchParams, error?: string, tenant = '', username = '') {
  return html('Connect an assistant', `<h1>Connect ${esc(q.client.name)} to TracRegisterOne</h1><p class="mute">Sign in as an administrator of your account. You then choose what the assistant may see.</p>${error ? `<p class="bad" id="err">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/authorize" autocomplete="on"><input type="hidden" name="step" value="signin">${hidden(p)}
<label for="tenant">Account (tenant)</label><input id="tenant" name="tenant" required autocapitalize="none" spellcheck="false" value="${esc(tenant)}">
<label for="username">Username</label><input id="username" name="username" required autocapitalize="none" spellcheck="false" autocomplete="username" value="${esc(username)}">
<label for="password">Password</label><input id="password" name="password" type="password" required autocomplete="current-password">
<label for="code">2FA code (if you use one)</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8">
<div class="row"><button class="go" id="go" type="submit">Sign in</button></div></form>`);
}
function consentPage(t: Ticket, ticket: string, roles: { id: string; name: string }[]) {
  const to = new URL(t.q.redirectUri), local = isLoopback(to), q = t.q;
  return html('Allow this assistant?', `<h1>Allow ${esc(q.client.name)} to read from TracRegisterOne?</h1><p class="mute">You are signed in as ${esc(t.username)} for the account ${esc(t.tenant)}.</p>
<dl><dt>The app calls itself</dt><dd id="who">${esc(q.client.name)}<small>${q.client.kind === 'document' ? `It identifies itself at ${esc(new URL(q.client.id).host)}.` : 'This name comes from the app itself and is not checked. Go by the address below.'}</small></dd>
<dt>After you allow, you are sent to</dt><dd id="where">${esc(whereTo(q.redirectUri))}<small>${local ? 'This is a program on the computer you are using. Continue only if you started this from an app on this computer just now.' : 'Continue only if this is the assistant you started from.'}</small></dd>
<dt>What it gets</dt><dd>Read only<small>It can look up who is on site, names, terminals, events and reports, as the user type you pick below. It cannot change anything. What it reads goes to that assistant's provider.</small></dd></dl>
<form method="post" action="/oauth/authorize"><input type="hidden" name="step" value="decide"><input type="hidden" name="ticket" value="${esc(ticket)}">
<label for="role">The assistant acts as this user type</label><select id="role" name="role">${roles.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}</select>
<p class="mute">You can disconnect it at any time under Settings, AI connection.</p>
<div class="row"><button id="deny" type="submit" name="decision" value="deny">Cancel</button><button class="go" id="allow" type="submit" name="decision" value="allow">Allow</button></div></form>`);
}
const errorPage = (message: string) => html('Cannot connect', `<h1>This assistant cannot be connected</h1><p id="err">${esc(message)}</p><p class="mute">Nothing was shared. You can close this page.</p>`);

function readForm(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => { const chunks: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_FORM) { reject(new OAuthError('invalid_request', 'request too large', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject); });
}
const isForm = (req: IncomingMessage) => (header(req, 'content-type') ?? '').toLowerCase().split(';')[0].trim() === 'application/x-www-form-urlencoded';

export interface OAuthHttp { oauth: OAuthService; /** Throws when one address tries to sign in too often. */ limit: (ip: string) => void; /** The same for registrations, which need no password and so get their own, looser count. */ limitOpen: (ip: string) => void }
/** Answers the sign-in addresses. Returns false when the request is for something else. */
export async function handleOAuth(req: IncomingMessage, res: ServerResponse, url: URL, d: OAuthHttp): Promise<boolean> {
  const path = url.pathname, m = req.method ?? 'GET', o = d.oauth, base = o.base(req), ip = req.socket.remoteAddress ?? '?';
  const open = path.startsWith('/.well-known/oauth-') || ['/oauth/register', '/oauth/token', '/oauth/revoke'].includes(path);
  if (!open && path !== '/oauth/authorize') return false;
  const json = (status: number, body: unknown, extra: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...PLAIN, ...CORS, ...extra }); res.end(JSON.stringify(body)); };
  // The page a person sees. Its forms may post to this server and, once allowed, be sent on to the one address that was checked.
  const page = (status: number, body: string, formTo?: string) => {
    let extra = ''; if (formTo) { const u = new URL(formTo); extra = u.protocol === 'https:' ? ' ' + u.origin : u.protocol === 'http:' ? ` http://${u.hostname}:*` : ' ' + u.protocol; }
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...PLAIN, 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'${extra}; frame-ancestors 'none'; base-uri 'none'` });
    res.end(body);
  };
  try {
    if (open && m === 'OPTIONS') { res.writeHead(204, { ...PLAIN, ...CORS }); res.end(); return true; }
    if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') { if (m !== 'GET') return json(405, { error: 'Use GET.' }), true; json(200, o.resourceMetadata(base), { 'cache-control': 'public, max-age=300' }); return true; }
    if (path === '/.well-known/oauth-authorization-server') { if (m !== 'GET') return json(405, { error: 'Use GET.' }), true; json(200, o.serverMetadata(base), { 'cache-control': 'public, max-age=300' }); return true; }
    if (path.startsWith('/.well-known/')) return false;

    if (path === '/oauth/register') {
      if (m !== 'POST') return json(405, { error: 'invalid_request', error_description: 'Use POST.' }), true;
      d.limitOpen(ip);
      let body: any; try { body = JSON.parse(await readForm(req)); } catch (e) { if (e instanceof OAuthError) throw e; throw new OAuthError('invalid_client_metadata', 'the body must be JSON'); }
      json(201, o.register(body)); return true;
    }
    if (path === '/oauth/token' || path === '/oauth/revoke') {
      if (m !== 'POST') return json(405, { error: 'invalid_request', error_description: 'Use POST.' }), true;
      if (!isForm(req)) throw new OAuthError('invalid_request', 'send application/x-www-form-urlencoded');
      const p = new URLSearchParams(await readForm(req));
      if (path === '/oauth/revoke') { o.revoke(p); json(200, {}); return true; }
      json(200, o.token(p, base), { pragma: 'no-cache' }); return true;
    }

    // ---- /oauth/authorize: what a person sees
    if (m === 'GET') { const q = await o.check(url.searchParams, base); page(200, signInPage(q, url.searchParams)); return true; }
    if (m !== 'POST') { page(405, errorPage('This address is opened by the assistant, not directly.')); return true; }
    if (!isForm(req)) { page(400, errorPage('The form was not sent as expected. Start again from the assistant.')); return true; }
    // A form posted here by another website carries that site as its origin. Our own pages send "null", because they ask the
    // browser to say nothing about where a request comes from (referrer-policy: no-referrer), or our own host.
    const origin = header(req, 'origin'); if (origin && origin !== 'null' && (() => { try { return new URL(origin).host !== header(req, 'host'); } catch { return true; } })()) { page(403, errorPage('This form was not sent from this page. Start again from the assistant.')); return true; }
    const f = new URLSearchParams(await readForm(req));
    if (f.get('step') === 'decide') {
      const ticket = f.get('ticket') ?? '';
      const to = o.decide(ticket, f.get('decision') === 'allow', f.get('role') ?? '', base);
      res.writeHead(303, { location: to, ...PLAIN }); res.end(); return true;
    }
    const q = await o.check(f, base), tenant = clean(f.get('tenant'), 80), username = clean(f.get('username'), 80);
    try {
      d.limit(ip);
      const s = await o.signIn(q, tenant, username, f.get('password') ?? '', clean(f.get('code'), 12) || undefined);
      page(200, consentPage(o.ticket(s.ticket)!, s.ticket, o.roles(tenant)), q.redirectUri);
    } catch (e: any) {
      if (!(e instanceof HttpError)) throw e;
      const said = e.status === 401 ? 'The account, username, password or 2FA code is not right.' : e.status === 429 ? 'Too many attempts. Wait a few minutes and try again.' : e.message;
      page(e.status === 429 ? 429 : 200, signInPage(q, f, said, tenant, username));
    }
    return true;
  } catch (e: any) {
    if (e instanceof RedirectError) {                                   // the return address is proven: tell the assistant, as the rules require
      const to = new URL(e.to); to.searchParams.set('error', e.code); to.searchParams.set('error_description', e.message); to.searchParams.set('iss', base); if (e.state !== undefined) to.searchParams.set('state', e.state);
      res.writeHead(303, { location: to.href, ...PLAIN }); res.end(); return true;
    }
    if (e instanceof PageError) { page(400, errorPage(e.message)); return true; }
    if (e instanceof OAuthError) { json(e.status, { error: e.code, error_description: e.message }); return true; }
    if (e instanceof HttpError) { if (open) json(e.status, { error: e.status === 429 ? 'slow_down' : 'invalid_request', error_description: e.message }); else page(e.status, errorPage(e.message)); return true; }
    console.error('oauth error', e);
    if (open) json(500, { error: 'server_error' }); else page(500, errorPage('Something went wrong on this server. Try again.'));
    return true;
  }
}
