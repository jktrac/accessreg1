import { randomBytes, createHash, scrypt, timingSafeEqual, createHmac } from 'node:crypto';
import { EMAIL } from './mail.ts';
import { promisify } from 'node:util';
import { Store } from './store.ts';
import { HttpError } from './service.ts';
import { listRoles, NO_ACCESS, type Access } from './roles.ts';
import type { RoleScope } from './scope.ts';
import { TENANT_TYPES, PLATFORM_TYPES, fixedType } from './usertypes.ts';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export type Role = 'viewer' | 'operator' | 'admin';
const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };
export const roleAtLeast = (have: Role, need: Role) => RANK[have] >= RANK[need];

/** How a supplier's look into a client's account is stored as a session: a name no user account can have. */
const SUPPLIER = '~supplier:', SUPPLIER_VIEW_MS = 30 * 60_000;
export interface AdminRecord {
  username: string; role: Role; /** A custom role narrowing `role` screen by screen. */ roleId?: string; hash: string; salt: string;
  /** A fixed user type that is more than a plain rank: owner, receptionist, support, host, or a platform type (usertypes.ts). */
  type?: string; /** A host account: the person on file it belongs to. */ personId?: string; /** Where automatic notices for this user are sent. */ email?: string; /** The person on file that this user is, so the system knows when someone is changing their own record. */ selfId?: string; /** The single sign-on identity this account is tied to, set at the first such sign-in. */ ssoSubject?: string; /** Regions (groups of departments and branches) this user is limited to. Empty: everyone. */ regionIds?: string[];
  failed: number; lockedUntil: number; totpSecret?: string; totpEnabled?: boolean; totpPending?: string; /** The 30-second step of the last code accepted, so a code cannot be used twice. */ totpLastStep?: number; createdAt: string;
}
export interface Principal { tenant: string; username: string; role: Role; /** Regions this user is limited to (org.ts). */ regionIds?: string[]; /** Set for a custom role: its name and what each screen allows. */ roleName?: string; access?: Access; /** Special rights ticked on a custom role (a full admin has them all). */ extras?: string[]; /** Sites and areas a custom role is limited to. */ scope?: RoleScope;
  /** The fixed user type, when the account has one beyond a plain rank. */ type?: string;
  /** The account owner of this tenant. */ owner?: boolean;
  /** May look at everything an admin can, and change nothing (platform technician). */ readOnly?: boolean;
  /** A supplier's platform user looking into a client's account: view only, for a short time, and written into the client's audit log. Holds that user's name. */ supplier?: string;
  /** Supplier-side standing, for accounts in the platform tenant. */ platform?: 'owner' | 'admin' | 'tech';
  /** A host account: the one person whose visitors it may see and book. */ hostPersonId?: string }

export interface AuthPolicy {
  minLength: number; maxFailures: number; lockoutMs: number; sessionMs: number; requireTotpForAdmins: boolean;
}
export const DEFAULT_POLICY: AuthPolicy = {
  minLength: 12, maxFailures: 5, lockoutMs: 15 * 60_000, sessionMs: 8 * 3_600_000, requireTotpForAdmins: false,
};

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function b32encode(buf: Buffer) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}
function b32decode(s: string) {
  let bits = '';
  for (const ch of s.replace(/=+$/, '')) bits += B32.indexOf(ch).toString(2).padStart(5, '0');
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s). Accepts the previous and next step for clock drift. */
export function totp(secretB32: string, atMs = Date.now()): string[] {
  const key = b32decode(secretB32);
  return [-1, 0, 1].map(d => {
    const counter = Math.floor(atMs / 30_000) + d;
    const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
    const h = createHmac('sha1', key).update(msg).digest();
    const o = h[h.length - 1] & 0xf;
    const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    return String(n % 1_000_000).padStart(6, '0');
  });
}

export function checkPasswordPolicy(pw: string, username: string, p: AuthPolicy) {
  if (pw.length < p.minLength) throw new HttpError(400, `password must be at least ${p.minLength} characters`);
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(r => r.test(pw)).length;
  if (classes < 3) throw new HttpError(400, 'password needs at least 3 of: lowercase, uppercase, digit, symbol');
  if (pw.toLowerCase().includes(username.toLowerCase())) throw new HttpError(400, 'password must not contain the username');
}

export class AuthService {
  private store: Store;
  policy: AuthPolicy;
  constructor(store: Store, policy: Partial<AuthPolicy> = {}) { this.store = store; this.policy = { ...DEFAULT_POLICY, ...policy }; }

  private async hashPw(pw: string, salt: Buffer) { return (await scryptAsync(pw, salt, 64)).toString('hex'); }

  /** Set where licensing is on: which tenant is the supplier's own. Platform user types exist only there. */
  isPlatform: (tenant: string) => boolean = () => false;

  /** A user type given by name (a fixed type) or by the id of one the client made. */
  private resolveRole(tenant: string, role: string, personId?: unknown): { role: Role; roleId?: string; type?: string; personId?: string; label: string } {
    const fixed = fixedType(role);
    if (fixed) {
      if (role === 'owner') throw new HttpError(400, 'an account has one owner: use "Make account owner" to hand it to another system admin');
      if (fixed.platform && !this.isPlatform(tenant)) throw new HttpError(400, 'platform user types exist only on the supplier\'s own account');
      const plain = role === 'admin' || role === 'operator' || role === 'viewer';
      if (!fixed.host) return { role: fixed.rank, type: plain ? undefined : role, label: fixed.label };
      // a host account belongs to one person on file who has the right to host
      const p = typeof personId === 'string' && personId ? this.store.getPerson(tenant, personId) : undefined;
      if (!p) throw new HttpError(400, 'choose the person this host account belongs to');
      if (!p.canHost || p.kind === 'visitor') throw new HttpError(400, `${p.firstName} ${p.lastName} may not host visitors. Tick "May host visitors" on their record under People first.`);
      return { role: fixed.rank, type: role, personId: p.id, label: `${fixed.label} (${p.firstName} ${p.lastName})` };
    }
    const custom = listRoles(this.store, tenant).find(r => r.id === role);
    if (!custom) throw new HttpError(400, 'unknown user type');
    return { role: custom.base, roleId: custom.id, label: custom.name };
  }
  /** Who may hand out or take away a type. Platform types are the platform owner's alone. */
  private mayAssign(by: Principal | undefined, type: string | undefined) {
    if (by && PLATFORM_TYPES[type ?? ''] && by.platform !== 'owner') throw new HttpError(403, 'only a platform owner manages platform user accounts');
  }
  /** The account owner: the account marked so, or, where none is marked yet, the first system admin that was created. */
  ownerOf(tenant: string): string | undefined {
    if (this.isPlatform(tenant)) return undefined;                     // the supplier's account has platform owners instead
    const all = this.store.listAdmins(tenant) as AdminRecord[];
    return (all.find(a => a.type === 'owner') ?? all.filter(a => a.role === 'admin' && !a.roleId && !a.type).sort((a, b) => a.createdAt < b.createdAt ? -1 : 1)[0])?.username;
  }
  private platformOwners(tenant: string) { return (this.store.listAdmins(tenant) as AdminRecord[]).filter(a => a.role === 'admin' && !a.roleId && (!a.type || a.type === 'platform-owner')); }
  /** Refuse a change to an account that the person asking has no say over. */
  private guard(by: Principal, rec: AdminRecord, doing: string) {
    if (this.ownerOf(by.tenant) === rec.username) throw new HttpError(403, `${rec.username} is the account owner: nobody else can ${doing} that account`);
    this.mayAssign(by, rec.type);
    if (this.isPlatform(by.tenant) && by.platform !== 'owner' && rec.role === 'admin' && !rec.roleId && !rec.type) throw new HttpError(403, 'only a platform owner manages platform user accounts');
  }

  async createAdmin(tenant: string, username: string, password: string, roleInput: string, actor = 'system', opts: { by?: Principal; personId?: unknown; owner?: boolean; email?: unknown } = {}) {
    if (!/^[A-Za-z0-9._@-]{3,64}$/.test(username)) throw new HttpError(400, 'username must be 3-64 chars: letters, digits . _ @ -');
    const { role, roleId, type, personId, label } = opts.owner ? { role: 'admin' as Role, roleId: undefined, type: 'owner', personId: undefined, label: TENANT_TYPES.owner.label } : this.resolveRole(tenant, String(roleInput), opts.personId);
    this.mayAssign(opts.by, type);
    if (opts.by && this.isPlatform(tenant) && opts.by.platform !== 'owner' && role === 'admin' && !roleId) throw new HttpError(403, 'only a platform owner manages platform user accounts');
    if (personId && (this.store.listAdmins(tenant) as AdminRecord[]).some(a => a.personId === personId)) throw new HttpError(409, 'that person already has a host account');
    if (this.store.getAdmin(tenant, username)) throw new HttpError(409, 'username already exists');
    checkPasswordPolicy(password, username, this.policy);
    const salt = randomBytes(16);
    const email = this.emailOf(opts.email);
    const rec: AdminRecord = { username, role, roleId, type, personId, email, salt: salt.toString('hex'), hash: await this.hashPw(password, salt), failed: 0, lockedUntil: 0, createdAt: new Date().toISOString() };
    this.store.putAdmin(tenant, username, rec);
    this.store.audit(tenant, actor, 'admin.create', { username, role: label });
  }

  private emailOf(v: unknown): string | undefined { if (v === undefined || v === null || v === '') return undefined; const s = String(v).trim(); if (!EMAIL.test(s) || s.length > 200) throw new HttpError(400, `"${s.slice(0, 60)}" is not an email address`); return s; }
  /** Which person on file this user is. `ref` is that person's employee number, user number or email address; empty takes the link away. */
  setSelf(p: Principal, username: string, ref: unknown) {
    const rec = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined; if (!rec) throw new HttpError(404, 'admin not found');
    if (username !== p.username) this.guard(p, rec, 'change');
    const r = typeof ref === 'string' ? ref.trim().toLowerCase() : '';
    if (!r) rec.selfId = undefined;
    else { const hits = this.store.listPeople(p.tenant).filter(x => x.kind !== 'visitor' && x.status !== 'deleted' && [x.employeeNo, x.userNo, x.email, x.id].some(v => v && v.toLowerCase() === r));
      if (!hits.length) throw new HttpError(404, 'nobody on file has that employee number, user number or email address'); if (hits.length > 1) throw new HttpError(409, 'more than one person matches: use the employee number');
      rec.selfId = hits[0].id; }
    this.store.putAdmin(p.tenant, username, rec); this.store.audit(p.tenant, p.username, 'admin.self', { username, personId: rec.selfId ?? null });
  }
  /** The person on file a user is: the one linked to the account, a host account's person, or the one person with the account's email address. */
  selfOf(tenant: string, username: string): string | undefined {
    const rec = this.store.getAdmin(tenant, username) as AdminRecord | undefined; if (!rec) return undefined;
    if (rec.selfId || rec.personId) return rec.selfId ?? rec.personId;
    if (!rec.email) return undefined; const e = rec.email.toLowerCase(), hits = this.store.listPeople(tenant).filter(x => x.email?.toLowerCase() === e && x.status !== 'deleted');
    return hits.length === 1 ? hits[0].id : undefined;
  }
  /** The address automatic notices for this user go to. Empty takes it away. */
  setEmail(p: Principal, username: string, email: unknown) {
    const rec = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined; if (!rec) throw new HttpError(404, 'admin not found');
    if (username !== p.username) this.guard(p, rec, 'change');
    const next = this.emailOf(email); if ((next ?? '').toLowerCase() !== (rec.email ?? '').toLowerCase()) rec.ssoSubject = undefined;   // a new address is a new identity
    rec.email = next; this.store.putAdmin(p.tenant, username, rec);
    this.store.audit(p.tenant, p.username, 'admin.email', { username, set: !!rec.email });
  }

  /** Set by the single sign-on service: true where passwords are switched off for everyone but the owner. */ ssoOnly?: (tenant: string) => boolean;
  /** Tie an account to the identity that first signed in to it through single sign-on. */
  ssoBind(tenant: string, username: string, subject: string) { const rec = this.store.getAdmin(tenant, username) as AdminRecord | undefined; if (rec && !rec.ssoSubject) { rec.ssoSubject = subject; this.store.putAdmin(tenant, username, rec); this.store.audit(tenant, username, 'sso.linked', {}); } }
  /** Take that tie away, so the next single sign-on with the account's email address sets it again. */
  ssoReset(p: Principal, username: string) {
    const rec = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined; if (!rec) throw new HttpError(404, 'admin not found');
    if (username !== p.username) this.guard(p, rec, 'change'); rec.ssoSubject = undefined; this.store.putAdmin(p.tenant, username, rec); this.store.audit(p.tenant, p.username, 'sso.reset', { username });
  }
  /** A session for someone the organisation's own sign-in has vouched for. The caller has checked who it is. */
  ssoLogin(tenant: string, username: string, now = Date.now()): { token: string; role: Role; expiresAt: number } {
    const rec = this.store.getAdmin(tenant, username) as AdminRecord | undefined; if (!rec) throw new HttpError(401, 'invalid credentials');
    const token = randomBytes(32).toString('base64url'), expiresAt = now + this.policy.sessionMs;
    this.store.putSession(sha(token), tenant, username, expiresAt); this.store.audit(tenant, username, 'login.sso', {});
    return { token, role: rec.role, expiresAt };
  }
  async login(tenant: string, username: string, password: string, code?: string, now = Date.now()): Promise<{ token: string; role: Role; expiresAt: number }> {
    const generic = new HttpError(401, 'invalid credentials');
    const rec = this.store.getAdmin(tenant, username) as AdminRecord | undefined;
    // always do the hash work so timing does not reveal whether the user exists
    const salt = rec ? Buffer.from(rec.salt, 'hex') : Buffer.alloc(16);
    const got = Buffer.from(await this.hashPw(String(password ?? ''), salt), 'hex');
    if (!rec) throw generic;
    if (rec.lockedUntil > now) { this.store.audit(tenant, username, 'login.locked', {}); throw new HttpError(429, 'account temporarily locked'); }
    const ok = timingSafeEqual(got, Buffer.from(rec.hash, 'hex'));
    let totpOk = true;
    let step: number | undefined;
    if (ok && rec.totpEnabled) {
      const i = code ? totp(rec.totpSecret!, now).indexOf(String(code)) : -1;
      step = i < 0 ? undefined : Math.floor(now / 30_000) + i - 1;
      // a code that was already used (or an older one) is refused, so a code seen over someone's shoulder is worthless
      totpOk = step !== undefined && step > (rec.totpLastStep ?? 0);
    }
    if (!ok || !totpOk) {
      rec.failed += 1;
      if (rec.failed >= this.policy.maxFailures) { rec.lockedUntil = now + this.policy.lockoutMs; rec.failed = 0; this.store.audit(tenant, username, 'login.lockout', {}); }
      this.store.putAdmin(tenant, username, rec);
      this.store.audit(tenant, username, 'login.fail', { reason: ok ? 'bad code' : 'bad password' });
      throw generic;
    }
    if (this.ssoOnly?.(tenant) && this.ownerOf(tenant) !== username) {   // checked only after the password was right, so it tells a stranger nothing
      this.store.audit(tenant, username, 'login.password_refused', {}); throw new HttpError(403, 'This account signs in through your organisation. Use "Sign in with single sign-on".');
    }
    if (this.policy.requireTotpForAdmins && rec.role === 'admin' && !rec.totpEnabled) {
      // allowed to sign in so they can enrol, but flagged in the audit trail
      this.store.audit(tenant, username, 'login.2fa_not_enrolled', {});
    }
    rec.failed = 0; rec.lockedUntil = 0; if (step !== undefined) rec.totpLastStep = step; this.store.putAdmin(tenant, username, rec);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + this.policy.sessionMs;
    this.store.putSession(sha(token), tenant, username, expiresAt); // only the hash is stored
    this.store.audit(tenant, username, 'login.ok', {});
    return { token, role: rec.role, expiresAt };
  }

  /**
   * A platform user (owner, administrator or technician) opens a client's account to look, for support. View only, 30 minutes,
   * and recorded in the client's own audit log and the supplier's. The client can switch this off.
   */
  enterClient(p: Principal, client: string, now = Date.now()): { token: string; expiresAt: number; tenant: string } {
    if (!p.platform || !this.isPlatform(p.tenant)) throw new HttpError(403, 'only the supplier\'s platform users can do this');
    if (this.isPlatform(client) || !this.store.allTenants().includes(client)) throw new HttpError(404, 'client not found');
    if (this.store.getSetting(client, 'supplier.access') === 'off') throw new HttpError(403, 'This client has switched off supplier access to their account. Ask their account owner to switch it on under Users.');
    const token = randomBytes(32).toString('base64url'), expiresAt = now + SUPPLIER_VIEW_MS;
    this.store.putSession(sha(token), client, SUPPLIER + p.username, expiresAt);
    this.store.audit(client, 'supplier:' + p.username, 'supplier.view', { minutes: SUPPLIER_VIEW_MS / 60_000, as: p.platform });
    this.store.audit(p.tenant, p.username, 'platform.enter_client', { client });
    return { token, expiresAt, tenant: client };
  }

  authenticate(token: string, now = Date.now()): Principal | undefined {
    if (!token) return undefined;
    const s = this.store.getSession(sha(token));
    if (!s) return undefined;
    if (s.expires < now) { this.store.dropSession(sha(token)); return undefined; }
    if (s.username.startsWith(SUPPLIER)) { const who = s.username.slice(SUPPLIER.length); return { tenant: s.tenant, username: 'supplier:' + who, role: 'admin', roleName: 'Supplier support (view only)', readOnly: true, supplier: who }; }
    const rec = this.store.getAdmin(s.tenant, s.username) as AdminRecord | undefined;
    if (!rec) return undefined;
    const p = this.principal(s.tenant, rec); if (rec.regionIds?.length && !p.platform && !p.hostPersonId) p.regionIds = rec.regionIds; return p;
  }
  /** For a lost or replaced phone: an administrator takes two-factor off another user's account, so that they can set it up again. Never one's own, and always recorded. */
  resetTotp(p: Principal, username: string) {
    if (p.role !== 'admin' || p.readOnly) throw new HttpError(403, 'forbidden');
    if (username === p.username) throw new HttpError(400, 'You cannot reset your own two-factor sign-in. Ask another administrator, or change it under Account with a current code.');
    const rec = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined; if (!rec) throw new HttpError(404, 'admin not found');
    if (this.isPlatform(p.tenant) && p.platform && p.platform !== 'owner') throw new HttpError(403, 'only a platform owner resets two-factor sign-in for supplier accounts');
    delete rec.totpSecret; delete rec.totpPending; delete rec.totpLastStep; rec.totpEnabled = false; this.store.putAdmin(p.tenant, username, rec);
    this.store.audit(p.tenant, p.username, '2fa.reset', { user: username });
  }
  /** Limit a user to regions, or lift the limit with an empty list. The account owner is never limited. */
  setRegions(p: Principal, username: string, ids: unknown, known: string[]) {
    const rec = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined; if (!rec) throw new HttpError(404, 'admin not found');
    if (Array.isArray(ids) && ids.length && this.ownerOf(p.tenant) === username) throw new HttpError(400, 'the account owner sees everyone and cannot be limited to regions');
    if (username !== p.username) this.guard(p, rec, 'change');
    if (!Array.isArray(ids) || !ids.every(x => typeof x === 'string' && known.includes(x))) throw new HttpError(400, 'choose the regions from the list');
    if (ids.length && this.ownerOf(p.tenant) === username) throw new HttpError(400, 'the account owner sees everyone and cannot be limited to regions');
    rec.regionIds = ids.length ? [...new Set(ids as string[])] : undefined; this.store.putAdmin(p.tenant, username, rec); this.store.dropSessionsOf(p.tenant, username); this.store.audit(p.tenant, p.username, 'admin.regions', { username, regions: ids.length });
  }
  private principal(tenant: string, rec: AdminRecord): Principal {
    const me = { tenant, username: rec.username }, fixed = rec.type ? fixedType(rec.type) : undefined;
    if (fixed?.platform) {
      // away from the supplier's own account a platform type means nothing more than its stored rank
      if (!this.isPlatform(tenant)) return { ...me, role: rec.role, type: rec.type };
      return fixed.platform === 'tech' ? { ...me, role: 'admin', type: rec.type, roleName: fixed.label, readOnly: true, platform: 'tech' } : { ...me, role: 'admin', type: rec.type, platform: fixed.platform };
    }
    if (fixed?.host) {
      const p = rec.personId ? this.store.getPerson(tenant, rec.personId) : undefined, ok = !!p && !!p.canHost && p.status === 'active' && p.kind !== 'visitor';
      // the person left, or lost the right to host: the account opens nothing
      return { ...me, role: ok ? fixed.rank : 'viewer', type: rec.type, roleName: fixed.label, access: ok ? fixed.access : NO_ACCESS, extras: [], hostPersonId: ok ? p!.id : '-' };
    }
    if (fixed?.access) return { ...me, role: fixed.rank, type: rec.type, roleName: fixed.label, access: fixed.access, extras: [] };
    if (!rec.roleId) {
      if (rec.role === 'admin' && this.isPlatform(tenant)) return { ...me, role: 'admin', platform: 'owner' };   // the supplier's admins from before platform types existed
      return { ...me, role: rec.role, type: rec.type, owner: rec.role === 'admin' && this.ownerOf(tenant) === rec.username ? true : undefined };
    }
    const custom = listRoles(this.store, tenant).find(r => r.id === rec.roleId);
    // a role that has gone missing gives no screens at all, never more than was intended
    return custom ? { tenant, username: rec.username, role: custom.base, roleName: custom.name, access: custom.access, extras: custom.extras ?? [], scope: { sites: custom.sites ?? [], areas: custom.areas ?? [] } } : { tenant, username: rec.username, role: 'viewer', roleName: 'removed role', access: NO_ACCESS };
  }

  logout(token: string) { this.store.dropSession(sha(token)); }

  listAdmins(tenant: string) {
    const names = new Map(listRoles(this.store, tenant).map(r => [r.id, r.name]));
    const owner = this.ownerOf(tenant), person = (id?: string) => { const p = id ? this.store.getPerson(tenant, id) : undefined; return p ? `${p.firstName} ${p.lastName}`.trim() : id ? 'person removed' : undefined; };
    return (this.store.listAdmins(tenant) as AdminRecord[]).map(a => {
      const isOwner = a.username === owner, plat = this.isPlatform(tenant) && a.role === 'admin' && !a.roleId && !a.type;
      // `type` is what to select for this account in a list of user types; `typeLabel` is what to call it
      const type = a.roleId ?? (isOwner ? 'owner' : plat ? 'platform-owner' : a.type ?? a.role);
      return { username: a.username, role: a.role, roleId: a.roleId, roleName: a.roleId ? names.get(a.roleId) ?? 'removed role' : undefined, type, typeLabel: a.roleId ? names.get(a.roleId) ?? 'removed user type' : fixedType(type)?.label ?? type,
        owner: isOwner || undefined, personId: a.personId, personName: person(a.personId), email: a.email, regionIds: a.regionIds, sso: !!a.ssoSubject || undefined, selfId: a.selfId, selfName: person(a.selfId), totpEnabled: !!a.totpEnabled, createdAt: a.createdAt };
    });
  }
  /** The user types an account here can be given, for the person asking. */
  types(p: Principal, opts: { hosts?: boolean } = {}) {
    const fixed = Object.entries(TENANT_TYPES).filter(([id, t]) => id !== 'owner' && (!t.host || opts.hosts !== false)).map(([id, t]) => ({ id, name: t.label, about: t.about, kind: 'fixed', needsPerson: !!t.host }));
    const plat = this.isPlatform(p.tenant) && p.platform === 'owner' ? Object.entries(PLATFORM_TYPES).map(([id, t]) => ({ id, name: t.label, about: t.about, kind: 'platform', needsPerson: false })) : [];
    return [...plat, ...fixed, ...listRoles(this.store, p.tenant).map(r => ({ id: r.id, name: r.name, about: 'A user type made in this account.', kind: 'custom', needsPerson: false }))];
  }
  /** Hand the account to another system admin. Only the owner can, and they stay on as a system admin. */
  transferOwner(p: Principal, username: string) {
    if (!p.owner) throw new HttpError(403, 'only the account owner can hand the account to someone else');
    const to = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined, from = this.store.getAdmin(p.tenant, p.username) as AdminRecord;
    if (!to) throw new HttpError(404, 'account not found');
    if (to.username === p.username) throw new HttpError(409, 'you are already the account owner');
    if (to.role !== 'admin' || to.roleId || to.type) throw new HttpError(400, 'the new owner must be a system admin first');
    to.type = 'owner'; delete from.type;                               // the mark decides from now on, not who was created first
    this.store.putAdmin(p.tenant, to.username, to); this.store.putAdmin(p.tenant, from.username, from);
    this.store.audit(p.tenant, p.username, 'admin.owner', { from: p.username, to: username });
  }

  async changePassword(p: Principal, oldPw: string, newPw: string) {
    const rec = this.store.getAdmin(p.tenant, p.username) as AdminRecord;
    const got = Buffer.from(await this.hashPw(oldPw, Buffer.from(rec.salt, 'hex')), 'hex');
    if (!timingSafeEqual(got, Buffer.from(rec.hash, 'hex'))) throw new HttpError(403, 'current password is wrong');
    checkPasswordPolicy(newPw, p.username, this.policy);
    const salt = randomBytes(16);
    rec.salt = salt.toString('hex'); rec.hash = await this.hashPw(newPw, salt);
    this.store.putAdmin(p.tenant, p.username, rec);
    this.store.dropSessionsOf(p.tenant, p.username); // force re-login everywhere
    this.store.audit(p.tenant, p.username, 'password.change', {});
  }

  /** Give an existing account another role. Takes effect on its next request; nobody can change their own role or remove the last full admin. */
  setRole(p: Principal, username: string, roleInput: string, personIdInput?: unknown) {
    if (username === p.username) throw new HttpError(409, 'you cannot change your own role');
    const rec = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined;
    if (!rec) throw new HttpError(404, 'admin not found');
    this.guard(p, rec, 'change');
    const { role, roleId, type, personId, label } = this.resolveRole(p.tenant, String(roleInput), personIdInput);
    this.mayAssign(p, type);
    if (this.isPlatform(p.tenant) && p.platform !== 'owner' && role === 'admin' && !roleId) throw new HttpError(403, 'only a platform owner manages platform user accounts');
    if (personId && (this.store.listAdmins(p.tenant) as AdminRecord[]).some(a => a.personId === personId && a.username !== username)) throw new HttpError(409, 'that person already has a host account');
    if (rec.role === 'admin' && role !== 'admin' && !(this.store.listAdmins(p.tenant) as AdminRecord[]).some(a => a.role === 'admin' && a.username !== username)) throw new HttpError(409, 'this is the last full admin');
    if (this.isPlatform(p.tenant) && (type !== 'platform-owner' && !(role === 'admin' && !roleId && !type)) && !this.platformOwners(p.tenant).some(a => a.username !== username)) throw new HttpError(409, 'this is the last platform owner');
    rec.role = role; rec.roleId = roleId; rec.type = type; rec.personId = personId;
    this.store.putAdmin(p.tenant, username, rec);
    this.store.audit(p.tenant, p.username, 'admin.role', { username, role: label });
  }

  removeAdmin(p: Principal, username: string) {
    if (username === p.username) throw new HttpError(409, 'you cannot delete your own account');
    const rec = this.store.getAdmin(p.tenant, username) as AdminRecord | undefined;
    if (!rec) throw new HttpError(404, 'admin not found');
    this.guard(p, rec, 'delete');
    if (this.isPlatform(p.tenant) && this.platformOwners(p.tenant).every(a => a.username === username)) throw new HttpError(409, 'this is the last platform owner');
    this.store.db.prepare('delete from admin where tenant=? and username=?').run(p.tenant, username);
    this.store.dropSessionsOf(p.tenant, username);
    this.store.audit(p.tenant, p.username, 'admin.delete', { username });
  }

  /**
   * Step 1 of 2FA: returns a secret to add to an authenticator app. Not active until confirmed.
   * If 2FA is already on, a current code is required, and the existing secret keeps protecting the account until the new one is confirmed.
   */
  beginTotp(p: Principal, currentCode?: string) {
    const rec = this.store.getAdmin(p.tenant, p.username) as AdminRecord;
    if (rec.totpEnabled && !(currentCode && totp(rec.totpSecret!).includes(String(currentCode)))) {
      this.store.audit(p.tenant, p.username, '2fa.change_refused', {});
      throw new HttpError(403, 'two-factor is already on: enter a current code from your authenticator app to replace it');
    }
    const secret = b32encode(randomBytes(20));
    if (rec.totpEnabled) rec.totpPending = secret; else { rec.totpSecret = secret; delete rec.totpPending; }
    this.store.putAdmin(p.tenant, p.username, rec);
    return { secret, otpauth: `otpauth://totp/AccessControl:${encodeURIComponent(p.username)}?secret=${secret}&issuer=AccessControl` };
  }
  confirmTotp(p: Principal, code: string) {
    const rec = this.store.getAdmin(p.tenant, p.username) as AdminRecord;
    const candidate = rec.totpEnabled ? rec.totpPending : rec.totpSecret;
    if (!candidate || !totp(candidate).includes(String(code))) throw new HttpError(400, 'code did not match');
    rec.totpSecret = candidate; delete rec.totpPending; delete rec.totpLastStep; rec.totpEnabled = true; // a new secret starts a new sequence of codes
    this.store.putAdmin(p.tenant, p.username, rec);
    this.store.audit(p.tenant, p.username, '2fa.enabled', {});
  }
}
