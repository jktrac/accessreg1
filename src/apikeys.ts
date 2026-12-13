// API keys: how another system (payroll, HR, a building system) calls the same API the screens use.
// A key belongs to one account, has a rank (read only, can make changes, or everything an admin can), may be limited
// to regions, may have an end date, and is kept only as a hash: it is shown once, when made.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';
import type { Principal } from './auth.ts';

export type KeyRank = 'viewer' | 'operator' | 'admin';
export const KEY_RANKS: Record<KeyRank, string> = { viewer: 'Read only', operator: 'Read, and change people, visits and credentials', admin: 'Everything an admin can do through the API' };
export interface ApiKey { id: string; name: string; rank: KeyRank; hash: string; hint: string; createdAt: string; createdBy: string; expiresAt?: string; regionIds?: string[]; lastUsedAt?: string; revokedAt?: string; revokedBy?: string }
export type ApiKeyView = Omit<ApiKey, 'hash'> & { state: 'active' | 'expired' | 'revoked' };
const PREFIX = 'ark_', MAX_KEYS = 20, PER_MINUTE = 600;

const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex');
const enc = (t: string) => Buffer.from(t, 'utf8').toString('base64url'), dec = (t: string) => Buffer.from(t, 'base64url').toString('utf8');

export class ApiKeyService {
  private store: Store; private used = new Map<string, number[]>(); private seen = new Map<string, number>();
  /** Whether a client's licence has the API. Absent: always. */ licensed?: (tenant: string) => boolean;
  constructor(store: Store) { this.store = store; }

  private all(tenant: string): ApiKey[] { try { return JSON.parse(this.store.getSetting(tenant, 'apikeys') ?? '[]'); } catch { return []; } }
  private put(tenant: string, keys: ApiKey[]) { this.store.setSetting(tenant, 'apikeys', JSON.stringify(keys)); }
  private state(k: ApiKey, now: number): ApiKeyView['state'] { return k.revokedAt ? 'revoked' : k.expiresAt && Date.parse(k.expiresAt) <= now ? 'expired' : 'active'; }
  list(tenant: string, now = Date.now()): ApiKeyView[] { return this.all(tenant).map(({ hash: _h, ...k }) => ({ ...k, state: this.state(k as ApiKey, now) })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }

  /** Make a key. The full key is in the answer, once; only its hash is kept. */
  create(tenant: string, input: any, actor: string, knownRegions: string[] = [], now = Date.now()): ApiKeyView & { key: string } {
    const all = this.all(tenant);
    if (all.filter(k => this.state(k, now) === 'active').length >= MAX_KEYS) throw new HttpError(400, `at most ${MAX_KEYS} keys in use at a time: revoke one first`);
    const name = String(input?.name ?? '').trim().slice(0, 60); if (name.length < 2) throw new HttpError(400, 'name the key after the system that will use it');
    if (all.some(k => !k.revokedAt && k.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'a key with that name already exists');
    const rank = input?.rank as KeyRank; if (!(rank in KEY_RANKS)) throw new HttpError(400, 'choose what the key may do');
    let expiresAt: string | undefined;
    if (input?.expiresAt) { const t = Date.parse(String(input.expiresAt)); if (!Number.isFinite(t) || t <= now) throw new HttpError(400, 'the end date must be in the future'); expiresAt = new Date(t).toISOString(); }
    const regionIds = Array.isArray(input?.regionIds) ? [...new Set(input.regionIds as unknown[])].filter((x): x is string => typeof x === 'string') : [];
    if (regionIds.some(r => !knownRegions.includes(r))) throw new HttpError(400, 'unknown region');
    if (regionIds.length && rank === 'admin') throw new HttpError(400, 'a key limited to regions cannot have the admin rank');
    const id = randomUUID().replace(/-/g, '').slice(0, 16), secret = randomBytes(30).toString('base64url'), key = `${PREFIX}${enc(tenant)}.${id}.${secret}`;
    const rec: ApiKey = { id, name, rank, hash: hashOf(secret), hint: secret.slice(-4), createdAt: new Date(now).toISOString(), createdBy: actor, expiresAt, regionIds: regionIds.length ? regionIds : undefined };
    this.put(tenant, [...all, rec]); this.store.audit(tenant, actor, 'apikey.create', { name, rank: KEY_RANKS[rank], expiresAt, regions: regionIds.length || undefined });
    const { hash: _h, ...view } = rec; return { ...view, state: 'active', key };
  }
  revoke(tenant: string, id: string, actor: string, now = Date.now()) {
    const all = this.all(tenant), k = all.find(x => x.id === id); if (!k) throw new HttpError(404, 'key not found');
    if (k.revokedAt) throw new HttpError(409, 'this key is already revoked');
    k.revokedAt = new Date(now).toISOString(); k.revokedBy = actor; this.put(tenant, all); this.store.audit(tenant, actor, 'apikey.revoke', { name: k.name });
  }

  /** Who a presented key is, or undefined when it is not one of ours, wrong, expired or revoked. Throws 429 past the rate limit. */
  authenticate(raw: string, now = Date.now()): Principal | undefined {
    if (!raw.startsWith(PREFIX)) return undefined;
    const parts = raw.slice(PREFIX.length).split('.'); if (parts.length !== 3) return undefined;
    let tenant: string; try { tenant = dec(parts[0]); } catch { return undefined; }
    if (!tenant || enc(tenant) !== parts[0]) return undefined;
    const all = this.all(tenant), k = all.find(x => x.id === parts[1]);
    const given = Buffer.from(hashOf(parts[2]), 'hex'), want = Buffer.from(k?.hash ?? '0'.repeat(64), 'hex');   // compare even when there is no such key, so timing says nothing
    if (!timingSafeEqual(given, want) || !k || this.state(k, now) !== 'active') return undefined;
    if (this.licensed && !this.licensed(tenant)) throw new HttpError(403, 'This account\'s licence does not include the API.');
    const tag = `${tenant}/${k.id}`, recent = (this.used.get(tag) ?? []).filter(t => now - t < 60_000);
    if (recent.length >= PER_MINUTE) throw new HttpError(429, `too many calls: this key may make ${PER_MINUTE} a minute`);
    recent.push(now); this.used.set(tag, recent);
    if (now - (this.seen.get(tag) ?? 0) > 60_000) { this.seen.set(tag, now); k.lastUsedAt = new Date(now).toISOString(); this.put(tenant, all); }   // "last used" is written at most once a minute
    return { tenant, username: `key:${k.name}`, role: k.rank, type: 'apikey', regionIds: k.regionIds };
  }
}
