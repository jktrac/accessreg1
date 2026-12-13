// A small OpenID Connect provider for tests: discovery, keys, a sign-in page that answers at once, and a token endpoint.
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync, createSign, createHash, randomBytes, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export interface FakeUser { sub: string; email?: string; preferred_username?: string; email_verified?: boolean }
export class FakeIdp {
  server!: Server; issuer = ''; clientId = 'client-123'; secret = 'shh-very-secret';
  private priv: KeyObject; private jwk: any; kid = 'k1';
  /** Who "signs in" at the next visit to the sign-in page. */ user: FakeUser = { sub: 'u-1', email: 'boss@acme.test', email_verified: true };
  /** Ways to misbehave, for the tests. */ twist: { iss?: string; aud?: string; alg?: string; nonce?: string; expired?: boolean; signWith?: KeyObject; deny?: boolean; saysIssuer?: string } = {};
  private codes = new Map<string, { user: FakeUser; nonce: string; challenge: string; redirect: string }>();
  tokenCalls = 0;
  constructor() { const k = generateKeyPairSync('rsa', { modulusLength: 2048 }); this.priv = k.privateKey; this.jwk = { ...k.publicKey.export({ format: 'jwk' }), kid: this.kid, use: 'sig', alg: 'RS256' }; }
  rotate() { const k = generateKeyPairSync('rsa', { modulusLength: 2048 }); this.priv = k.privateKey; this.kid = 'k' + randomBytes(3).toString('hex'); this.jwk = { ...k.publicKey.export({ format: 'jwk' }), kid: this.kid, use: 'sig', alg: 'RS256' }; }
  private jwt(claims: object) {
    const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url'), body = `${b({ alg: this.twist.alg ?? 'RS256', typ: 'JWT', kid: this.kid })}.${b(claims)}`;
    return `${body}.${this.twist.alg === 'none' ? '' : createSign('sha256').update(body).sign(this.twist.signWith ?? this.priv).toString('base64url')}`;
  }
  async start() {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', this.issuer), json = (code: number, o: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (url.pathname === '/.well-known/openid-configuration') return json(200, { issuer: this.twist.saysIssuer ?? this.issuer, authorization_endpoint: this.issuer + '/authorize', token_endpoint: this.issuer + '/token', jwks_uri: this.issuer + '/keys' });
      if (url.pathname === '/keys') return json(200, { keys: [this.jwk] });
      if (url.pathname === '/authorize') {
        const q = url.searchParams, back = new URL(q.get('redirect_uri')!); back.searchParams.set('state', q.get('state')!);
        if (q.get('client_id') !== this.clientId || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('scope')?.includes('openid')) return json(400, { error: 'bad request' });
        if (this.twist.deny) back.searchParams.set('error', 'access_denied');
        else { const code = randomBytes(12).toString('hex'); this.codes.set(code, { user: { ...this.user }, nonce: q.get('nonce')!, challenge: q.get('code_challenge')!, redirect: q.get('redirect_uri')! }); back.searchParams.set('code', code); }
        res.writeHead(302, { location: back.toString() }); return res.end();
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
          this.tokenCalls++; const q = new URLSearchParams(raw), c = this.codes.get(q.get('code') ?? ''); this.codes.delete(q.get('code') ?? '');
          if (!c || q.get('client_secret') !== this.secret || q.get('client_id') !== this.clientId || q.get('redirect_uri') !== c.redirect
            || createHash('sha256').update(q.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return json(400, { error: 'invalid_grant' });
          const t = Math.floor(Date.now() / 1000);
          json(200, { access_token: 'at', token_type: 'Bearer', id_token: this.jwt({ iss: this.twist.iss ?? this.issuer, aud: this.twist.aud ?? this.clientId, iat: t, exp: this.twist.expired ? t - 3600 : t + 300, nonce: this.twist.nonce ?? c.nonce, ...c.user }) });
        }); return;
      }
      json(404, { error: 'not found' });
    });
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r)); this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { this.server.close(); this.server.closeAllConnections(); }
}
