// Single sign-on for user accounts: staff sign in to Access Register with their organisation's own sign-in
// (Microsoft Entra ID, Google Workspace, Okta, Keycloak or any other OpenID Connect provider).
//
// The standard flow (authorization code with PKCE): the browser is sent to the provider, the person signs in there, the provider
// sends the browser back with a one-time code, and this server swaps that code for a signed statement of who signed in (the ID token).
// The signature is checked against the provider's published keys. The person is then matched to a user account by email address.
// Nobody gets an account by signing in: the account must already exist, with that email address on it.
import { createHash, createPublicKey, randomBytes, verify as verifySig, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import type { Store } from './store.ts';
import type { AuthService, AdminRecord, Role } from './auth.ts';
import { HttpError } from './service.ts';
import { addressProblem } from './oauth.ts';

export interface SsoSettings {
  enabled: boolean; /** Shown on the settings screen only. */ provider: 'microsoft' | 'google' | 'other';
  /** The provider's issuer address, e.g. https://login.microsoftonline.com/<directory id>/v2.0 or https://accounts.google.com */ issuer: string;
  clientId: string; /** Only these email domains may sign in. Empty: any address that matches an account. */ domains: string[];
  /** Passwords are refused for everyone but the account owner. */ ssoOnly: boolean;
}
export type SsoView = SsoSettings & { hasSecret: boolean; redirectUri: string; signInUrl: string };
interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; exp: number }
interface Flow { tenant: string; verifier: string; nonce: string; redirectUri: string; exp: number }
interface Ready { tenant: string; username: string; exp: number }
export type SsoFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json: any }>;
export interface SsoOptions { /** Let the provider be on a private network address (an on-premises Keycloak or AD FS). Off where a supplier hosts many clients. */ allowPrivate?: boolean; fetch?: SsoFetch }

const b64u = (b: Buffer) => b.toString('base64url'), FLOW_MS = 10 * 60_000, READY_MS = 60_000, SKEW = 120;
const MULTI = /login\.microsoftonline\.com\/(common|organizations|consumers)(\/|$)/i;
/** Something the person signing in can be told. */ export class SsoError extends Error {}

/** Why this server will not call an address, or undefined. */
export async function hostProblem(u: URL, allowPrivate: boolean): Promise<string | undefined> {
  const name = u.hostname.replace(/^\[|\]$/g, ''), found = isIP(name) ? [{ address: name }] : await lookup(name, { all: true }).catch(() => []);
  if (!found.length) return `the name ${name} could not be found`;
  const local = found.map(a => addressProblem(a.address)).find(Boolean);
  if (u.protocol !== 'https:' && !(allowPrivate && local)) return 'the address must start with https://';
  return local && !allowPrivate ? `${name} is ${local}` : undefined;
}
const defaultFetch: SsoFetch = async (url, init = {}) => {
  const r = await fetch(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body, redirect: 'error', signal: AbortSignal.timeout(8000) });
  const text = await r.text(); if (text.length > 400_000) throw new Error('the answer is too large');
  let json: any; try { json = JSON.parse(text); } catch { json = undefined; } return { status: r.status, json };
};

export class SsoService {
  private store: Store; private auth: AuthService; private opts: SsoOptions; private call: SsoFetch;
  private flows = new Map<string, Flow>(); private ready = new Map<string, Ready>(); private found = new Map<string, Discovery>(); private keys = new Map<string, { keys: any[]; exp: number }>();
  /** Whether a client's licence has single sign-on. Absent: always. */ licensed?: (tenant: string) => boolean;
  constructor(store: Store, auth: AuthService, opts: SsoOptions = {}) {
    this.store = store; this.auth = auth; this.opts = opts; this.call = opts.fetch ?? defaultFetch;
    auth.ssoOnly = tenant => { const s = this.settings(tenant); return s.enabled && s.ssoOnly && this.active(tenant); };
  }

  settings(tenant: string): SsoSettings {
    const raw = this.store.getSetting(tenant, 'sso'); const s = raw ? JSON.parse(raw) : {};
    return { enabled: s.enabled === true, provider: ['microsoft', 'google'].includes(s.provider) ? s.provider : 'other', issuer: s.issuer ?? '', clientId: s.clientId ?? '', domains: Array.isArray(s.domains) ? s.domains : [], ssoOnly: s.ssoOnly === true };
  }
  /** Switched on, complete and licensed. */
  active(tenant: string): boolean { const s = this.settings(tenant); return s.enabled && !!s.issuer && !!s.clientId && !!this.store.getSecretSetting(tenant, 'sso.secret') && (this.licensed?.(tenant) ?? true); }
  view(tenant: string, base: string): SsoView { return { ...this.settings(tenant), hasSecret: !!this.store.getSecretSetting(tenant, 'sso.secret'), redirectUri: base + '/sso/callback', signInUrl: `${base}/sso/start?tenant=${encodeURIComponent(tenant)}` }; }

  /** Save the settings. The provider is asked for its details first, so a wrong address is caught here and not when somebody tries to sign in. */
  async save(tenant: string, input: any, actor = 'system'): Promise<void> {
    const cur = this.settings(tenant), issuer = String(input.issuer ?? cur.issuer).trim().replace(/\/+$/, ''), clientId = String(input.clientId ?? cur.clientId).trim();
    const secret = typeof input.clientSecret === 'string' && input.clientSecret ? input.clientSecret : undefined, enabled = input.enabled === undefined ? cur.enabled : input.enabled === true;
    const domains = input.domains === undefined ? cur.domains : (Array.isArray(input.domains) ? input.domains : String(input.domains).split(/[\s,;]+/)).map((d: unknown) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
    for (const d of domains) if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new HttpError(400, `"${d}" is not an email domain (example: trac-tech.co.za)`);
    const ssoOnly = input.ssoOnly === undefined ? cur.ssoOnly : input.ssoOnly === true;
    if (enabled) {
      if (!issuer || !clientId) throw new HttpError(400, 'the issuer address and the client ID are both needed');
      if (!secret && !this.store.getSecretSetting(tenant, 'sso.secret')) throw new HttpError(400, 'the client secret is needed');
      try { await this.discover(issuer, true); } catch (e: any) { throw new HttpError(400, e instanceof SsoError ? e.message : `The sign-in provider could not be reached: ${e.message}`); }
    } else if (issuer) this.checkIssuer(issuer);
    if (ssoOnly && !enabled) throw new HttpError(400, 'single sign-on must be switched on before passwords can be switched off');
    if (ssoOnly && !this.auth.ownerOf(tenant)) throw new HttpError(400, 'this account has no owner to fall back on, so passwords cannot be switched off');
    const provider = ['microsoft', 'google'].includes(input.provider) ? input.provider : input.provider === undefined ? cur.provider : 'other';
    this.store.setSetting(tenant, 'sso', JSON.stringify({ enabled, provider, issuer, clientId, domains, ssoOnly }));
    if (secret) this.store.setSecretSetting(tenant, 'sso.secret', secret);
    this.store.audit(tenant, actor, 'sso.settings', { enabled, provider, issuer, clientId, domains, ssoOnly, secretChanged: !!secret });
  }
  private checkIssuer(issuer: string): URL {
    let u: URL; try { u = new URL(issuer); } catch { throw new SsoError('The issuer must be a full address, such as https://accounts.google.com'); }
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.search || u.hash) throw new SsoError('The issuer must be a plain https address.');
    if (MULTI.test(issuer)) throw new SsoError('Use your own directory\'s issuer address, https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0, not "common" or "organizations": those accept sign-ins from any Microsoft customer.');
    return u;
  }
  private async get(url: string): Promise<any> {
    const u = new URL(url), why = await hostProblem(u, !!this.opts.allowPrivate); if (why) throw new SsoError(`The sign-in provider's address cannot be used: ${why}.`);
    const r = await this.call(url, { headers: { accept: 'application/json' } }); if (r.status !== 200 || !r.json) throw new SsoError(`The sign-in provider did not answer as expected (${u.host}, status ${r.status}).`); return r.json;
  }
  /** The provider's own description of itself. Kept for an hour. */
  private async discover(issuer: string, fresh = false, now = Date.now()): Promise<Discovery> {
    this.checkIssuer(issuer); const hit = this.found.get(issuer); if (hit && hit.exp > now && !fresh) return hit;
    const d = await this.get(issuer + '/.well-known/openid-configuration');
    if (d.issuer !== issuer) throw new SsoError(`The provider says its issuer is "${String(d.issuer).slice(0, 200)}", not "${issuer}". Enter it exactly as the provider gives it.`);
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) if (typeof d[k] !== 'string') throw new SsoError('The provider\'s details are incomplete.');
    const out = { issuer, authorization_endpoint: d.authorization_endpoint, token_endpoint: d.token_endpoint, jwks_uri: d.jwks_uri, exp: now + 3_600_000 }; this.found.set(issuer, out); return out;
  }
  private async jwks(d: Discovery, kid: string | undefined, now: number): Promise<any[]> {
    let hit = this.keys.get(d.jwks_uri);
    if (!hit || hit.exp < now || (kid && !hit.keys.some(k => k.kid === kid) && hit.exp - 3_600_000 + 60_000 < now)) {   // an unknown key: the provider may have changed keys, look again (at most once a minute)
      const j = await this.get(d.jwks_uri); hit = { keys: Array.isArray(j.keys) ? j.keys : [], exp: now + 3_600_000 }; this.keys.set(d.jwks_uri, hit);
    }
    return hit.keys;
  }
  private sweep(now: number) { for (const [k, v] of this.flows) if (v.exp < now) this.flows.delete(k); for (const [k, v] of this.ready) if (v.exp < now) this.ready.delete(k); }

  /** Step 1: where to send the browser. */
  async start(tenantInput: string, base: string, now = Date.now()): Promise<string> {
    const tenant = String(tenantInput ?? '').trim(); this.sweep(now);
    if (!tenant || !this.active(tenant)) throw new SsoError('Single sign-on is not set up for this account. Sign in with your username and password.');
    if (this.flows.size > 5000) throw new SsoError('Too many sign-ins are in progress. Try again in a minute.');
    const s = this.settings(tenant), d = await this.discover(s.issuer, false, now);
    const state = b64u(randomBytes(24)), verifier = b64u(randomBytes(32)), nonce = b64u(randomBytes(16)), redirectUri = base + '/sso/callback';
    this.flows.set(state, { tenant, verifier, nonce, redirectUri, exp: now + FLOW_MS });
    const u = new URL(d.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: s.clientId, redirect_uri: redirectUri, scope: 'openid email profile', state, nonce, code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' })) u.searchParams.set(k, v);
    return u.toString();
  }

  /** Step 2: the provider sent the browser back. Returns a one-time code the page swaps for a session. */
  async callback(q: URLSearchParams, now = Date.now()): Promise<string> {
    this.sweep(now); const state = q.get('state') ?? '', flow = this.flows.get(state); this.flows.delete(state);
    if (!flow) throw new SsoError('This sign-in took too long or was already used. Start again.');
    const fail = (why: string, detail: object = {}): never => { this.store.audit(flow.tenant, 'sso', 'login.sso_fail', { reason: why, ...detail }); throw new SsoError(why); };
    if (q.get('error')) fail(q.get('error') === 'access_denied' ? 'Sign-in was cancelled or refused by your organisation.' : 'Your organisation\'s sign-in reported a problem. Try again, or ask your administrator.', { error: String(q.get('error')).slice(0, 100) });
    const code = q.get('code'); if (!code) fail('The sign-in provider sent no code.');
    if (!this.active(flow.tenant)) fail('Single sign-on has been switched off for this account.');
    const s = this.settings(flow.tenant), d = await this.discover(s.issuer, false, now), why = await hostProblem(new URL(d.token_endpoint), !!this.opts.allowPrivate); if (why) fail('The sign-in provider\'s address cannot be used.');
    const r = await this.call(d.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: code!, redirect_uri: flow.redirectUri, client_id: s.clientId, client_secret: this.store.getSecretSetting(flow.tenant, 'sso.secret') ?? '', code_verifier: flow.verifier }).toString() }).catch(() => ({ status: 0, json: undefined }));
    if (r.status !== 200 || typeof r.json?.id_token !== 'string') fail('Your organisation\'s sign-in did not complete. If this keeps happening, the client secret may have expired: ask your administrator.', { status: r.status, error: String(r.json?.error ?? '').slice(0, 100) });
    let claims: any; try { claims = await this.verify(r.json.id_token, d, s.clientId, flow.nonce, now); } catch (e: any) { fail('The answer from your organisation\'s sign-in could not be trusted.', { detail: String(e.message).slice(0, 200) }); }
    if (claims.email_verified === false) fail('Your organisation has not confirmed your email address, so it cannot be used to sign in.');
    const email = [claims.email, claims.preferred_username, claims.upn].find(v => typeof v === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v))?.toLowerCase();
    if (!email) fail('Your organisation\'s sign-in gave no email address.');
    if (s.domains.length && !s.domains.includes(email!.split('@')[1])) fail('Your email address is not from a domain allowed to sign in here.', { email });
    const hits = (this.store.listAdmins(flow.tenant) as AdminRecord[]).filter(a => a.email?.toLowerCase() === email);
    if (!hits.length) fail(`There is no user here with the email address ${email}. Ask your administrator to add it to your user account.`, { email });
    if (hits.length > 1) fail('More than one user has your email address, so it is not clear which is you. Ask your administrator.', { email });
    const subject = `${d.issuer}|${claims.sub}`, rec = hits[0];
    if (rec.ssoSubject && rec.ssoSubject !== subject) fail('This user account is tied to a different sign-in identity with the same email address. Ask your administrator to reset the single sign-on link.', { email, username: rec.username });
    this.auth.ssoBind(flow.tenant, rec.username, subject);
    const out = b64u(randomBytes(32)); this.ready.set(createHash('sha256').update(out).digest('hex'), { tenant: flow.tenant, username: rec.username, exp: now + READY_MS }); return out;
  }

  /** Step 3: the page swaps the one-time code for a session. */
  exchange(code: unknown, now = Date.now()): { token: string; role: Role; expiresAt: number; tenant: string; username: string } {
    const k = createHash('sha256').update(String(code ?? '')).digest('hex'), r = this.ready.get(k); this.ready.delete(k);
    if (!r || r.exp < now) throw new HttpError(401, 'This sign-in took too long or was already used. Start again.');
    return { ...this.auth.ssoLogin(r.tenant, r.username, now), tenant: r.tenant, username: r.username };
  }

  /** Check an ID token: signed by the provider's key, for us, from the right issuer, still valid, and answering this very sign-in. */
  private async verify(jwt: string, d: Discovery, clientId: string, nonce: string, now: number): Promise<any> {
    const parts = jwt.split('.'); if (parts.length !== 3) throw new Error('not a signed token');
    const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString()), claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    const kinds: Record<string, string> = { RS256: 'RSA', ES256: 'EC' }; if (!kinds[head.alg]) throw new Error(`signature type ${String(head.alg).slice(0, 20)} is not accepted`);
    const cands = (await this.jwks(d, head.kid, now)).filter(k => k.kty === kinds[head.alg] && (!head.kid || k.kid === head.kid) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === head.alg));
    const data = Buffer.from(`${parts[0]}.${parts[1]}`), sig = Buffer.from(parts[2], 'base64url');
    const good = cands.some(k => { try { const key = createPublicKey({ key: k, format: 'jwk' }); return verifySig('sha256', data, head.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, sig); } catch { return false; } });
    if (!good) throw new Error('the signature does not match the provider\'s keys');
    const t = Math.floor(now / 1000), aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== d.issuer) throw new Error('issued by someone else');
    if (!aud.includes(clientId) || (aud.length > 1 && claims.azp !== clientId) || (claims.azp !== undefined && claims.azp !== clientId)) throw new Error('issued for another application');
    if (typeof claims.exp !== 'number' || claims.exp + SKEW < t) throw new Error('expired');
    if (typeof claims.iat === 'number' && claims.iat - SKEW > t) throw new Error('dated in the future'); if (typeof claims.nbf === 'number' && claims.nbf - SKEW > t) throw new Error('not valid yet');
    const a = Buffer.from(String(claims.nonce ?? '')), b = Buffer.from(nonce); if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('answers a different sign-in');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('names nobody');
    return claims;
  }
}
