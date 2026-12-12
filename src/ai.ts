// Connecting a client's own AI assistant, behind two switches ("double knock"):
//   1. the supplier allows it for that client (the licence), and
//   2. the client's own admin switches it on and creates a key.
// Either side can switch it off again at any time, and every key can be revoked on its own.
//
// A key is tied to a user type, so the assistant sees exactly what that type of user may view, within its sites and
// areas, and nothing else. This version is read-only: an assistant can look things up, not change them.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import { HttpError } from './service.ts';
import { listRoles, type Access } from './roles.ts';
import type { RoleScope } from './scope.ts';
import type { LicenceService } from './licence.ts';

/** Assistants a key can be made for. The connection itself is the open MCP standard, so adding a provider here is a label and setup notes, not new plumbing. */
export const PROVIDERS: Record<string, string> = { claude: 'Claude (Anthropic)', other: 'Another assistant that speaks MCP' };
export interface AiKey { id: string; name: string; provider: string; /** 'viewer', or the id of a user type. */ role: string; hint: string; createdAt: string; createdBy: string; lastUsedAt?: string; calls: number }
export interface AiPrincipal { tenant: string; key: AiKey; roleName: string; /** undefined: the built-in viewer, who may view every screen. */ access?: Access; scope?: RoleScope }

const hashOf = (key: string) => createHash('sha256').update(key).digest('hex');
const PER_MINUTE = 120, MAX_KEYS = 10;

export class AiService {
  private store: Store; private licence?: LicenceService; private recent = new Map<string, number[]>();
  constructor(store: Store, licence?: LicenceService) { this.store = store; this.licence = licence; }

  /** The supplier's switch. With licensing off (a single-company installation) there is no supplier, so it counts as on. */
  allowedBySupplier(tenant: string, now = Date.now()) { return this.licence?.enabled ? this.licence.state(tenant, now).ai : true; }
  enabledByClient(tenant: string) { return this.store.getSetting(tenant, 'ai.enabled') === '1'; }
  /** Both switches on. */
  live(tenant: string, now = Date.now()) { return this.allowedBySupplier(tenant, now) && this.enabledByClient(tenant); }

  setEnabled(tenant: string, on: boolean, actor = 'system') {
    if (on && !this.allowedBySupplier(tenant)) throw new HttpError(403, 'Your supplier has not enabled AI connections for this account. Ask them to switch it on first.');
    this.store.setSetting(tenant, 'ai.enabled', on ? '1' : '0');
    this.store.audit(tenant, actor, on ? 'ai.enable' : 'ai.disable', {});
  }
  keys(tenant: string): AiKey[] { return (this.store.listAiKeys(tenant) as AiKey[]).sort((a, b) => a.createdAt < b.createdAt ? -1 : 1); }
  private roleOf(tenant: string, role: string): { roleName: string; access?: Access; scope?: RoleScope } | undefined {
    if (role === 'viewer') return { roleName: 'Viewer' };
    const r = listRoles(this.store, tenant).find(x => x.id === role);
    return r && { roleName: r.name, access: r.access, scope: { sites: r.sites ?? [], areas: r.areas ?? [] } };
  }
  /** Make a key. The key itself is returned once, here, and never again: only its hash is stored. */
  createKey(tenant: string, input: any, actor = 'system'): { key: string; record: AiKey } {
    if (!this.live(tenant)) throw new HttpError(403, 'Switch the AI connection on before creating a key.');
    const name = String(input?.name ?? '').trim().slice(0, 60); if (name.length < 2) throw new HttpError(400, 'give the key a name, for example the assistant or the person using it');
    const provider = String(input?.provider ?? 'claude'); if (!(provider in PROVIDERS)) throw new HttpError(400, 'unknown assistant');
    const role = String(input?.role ?? ''); if (!this.roleOf(tenant, role)) throw new HttpError(400, 'choose the user type this key acts as: Viewer, or one of your own user types');
    if (this.keys(tenant).length >= MAX_KEYS) throw new HttpError(400, `at most ${MAX_KEYS} keys. Revoke one you no longer use.`);
    const key = 'ark_' + randomBytes(32).toString('base64url');
    const record: AiKey = { id: randomUUID(), name, provider, role, hint: key.slice(0, 8) + '…' + key.slice(-4), createdAt: new Date().toISOString(), createdBy: actor, calls: 0 };
    this.store.putAiKey(tenant, record.id, hashOf(key), record);
    this.store.audit(tenant, actor, 'ai.key.create', { name, provider: PROVIDERS[provider], role: this.roleOf(tenant, role)!.roleName });
    return { key, record };
  }
  revokeKey(tenant: string, id: string, actor = 'system') {
    const k = this.keys(tenant).find(x => x.id === id); if (!k || !this.store.deleteAiKey(tenant, id)) throw new HttpError(404, 'key not found');
    this.store.audit(tenant, actor, 'ai.key.revoke', { name: k.name });
  }

  /**
   * Who is calling? Checks the key, both switches, the user type behind the key and the call rate.
   * The same answer is given for a missing key and a wrong one, so a caller learns nothing by guessing.
   */
  authenticate(presented: string | undefined, now = Date.now(), resource?: string): AiPrincipal {
    if (presented?.startsWith('aro_')) return this.signedIn(presented, now, resource);
    const hit = presented && /^ark_[A-Za-z0-9_-]{20,}$/.test(presented) ? this.store.aiKeyByHash(hashOf(presented)) : undefined;
    if (!hit) throw new HttpError(401, 'A valid key is required.');
    const { tenant, rec } = hit as { tenant: string; rec: AiKey };
    if (!this.live(tenant, now)) throw new HttpError(403, 'The AI connection is switched off for this account.');
    const role = this.roleOf(tenant, rec.role); if (!role) throw new HttpError(403, 'The user type behind this key no longer exists. Create a new key.');
    const calls = (this.recent.get(rec.id) ?? []).filter(t => now - t < 60_000);
    if (calls.length >= PER_MINUTE) throw new HttpError(429, 'Too many requests. Try again in a minute.');
    calls.push(now); this.recent.set(rec.id, calls);
    return { tenant, key: rec, ...role };
  }
  /**
   * An assistant that signed in (oauth.ts) instead of holding a key. Same switches, same user types, same rate.
   * The token must be unexpired, issued for this server's own address, and the administrator who allowed it must still be one.
   */
  private signedIn(token: string, now: number, resource?: string): AiPrincipal {
    const hit = /^aro_[A-Za-z0-9_-]{20,}$/.test(token) ? this.store.oauthGrantBy('access', hashOf(token)) : undefined, g = hit?.rec;
    if (!hit || g.accessExp < now || (resource !== undefined && g.resource !== resource) || this.store.getAdmin(hit.tenant, g.createdBy)?.role !== 'admin') throw new HttpError(401, 'The token is not valid or has expired.');
    if (!this.live(hit.tenant, now)) throw new HttpError(403, 'The AI connection is switched off for this account.');
    const role = this.roleOf(hit.tenant, g.role); if (!role) throw new HttpError(403, 'The user type this assistant was given no longer exists. Disconnect it and connect it again.');
    const calls = (this.recent.get(g.id) ?? []).filter(t => now - t < 60_000);
    if (calls.length >= PER_MINUTE) throw new HttpError(429, 'Too many requests. Try again in a minute.');
    calls.push(now); this.recent.set(g.id, calls);
    return { tenant: hit.tenant, key: { id: g.id, name: g.clientName, provider: 'signin', role: g.role, hint: '', createdAt: g.createdAt, createdBy: g.createdBy, lastUsedAt: g.lastUsedAt, calls: g.calls }, ...role };
  }
  /** Note that a key was used, and what for. */
  used(presented: string, p: AiPrincipal, tool: string, detail: Record<string, unknown>, now = Date.now()) {
    if (p.key.provider === 'signin') {
      const g = this.store.oauthGrantBy('id', p.key.id);                // read again: the tokens may have been renewed meanwhile
      if (g) this.store.updateOauthGrant(p.key.id, { ...g.rec, lastUsedAt: new Date(now).toISOString(), calls: (g.rec.calls ?? 0) + 1 });
      this.store.audit(p.tenant, `AI sign-in: ${p.key.name}`, 'ai.call', { tool, ...detail }); return;
    }
    const rec = { ...p.key, lastUsedAt: new Date(now).toISOString(), calls: p.key.calls + 1 };
    this.store.updateAiKey(hashOf(presented), rec);
    this.store.audit(p.tenant, `AI key: ${p.key.name}`, 'ai.call', { tool, ...detail });
  }
}
