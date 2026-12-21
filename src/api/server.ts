import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { personFields } from '../validate.ts';
import type { Visit } from '../visits.ts';
import { importPeople } from '../import.ts';
import { getPeopleSettings, setPeopleSettings, REQUIRABLE } from '../people-settings.ts';
import { TRIGGERS, type AlertService } from '../alerts.ts';
import { AccessService, HttpError, virdiOptions } from '../service.ts';
import { AuthService, roleAtLeast, type Principal, type Role } from '../auth.ts';
import type { AgentHub } from '../agent/hub.ts';
import type { VisitService } from '../visits.ts';
import { ReportService, REPORT_DEFS, runReport, reportPdf, reportXlsx, siteOffset, toCsv } from '../reports.ts';
import { PERIODS, WEEKDAYS, type ReportScheduler } from '../schedules.ts';
import { OPS, FNS } from '../reportwriter.ts';
import { LEVELS as ST_LEVELS, LEVEL_NAMES, LEVEL_SOURCE, structurable, withLevelColumns, type StructureService } from '../structure.ts';
import { reportColumns } from '../reports.ts';
import { AREAS, EXTRAS, RIGHTS_FOR, RIGHT_WORDS, RoleService, enforceAccess } from '../roles.ts';
import { Scope, isScoped } from '../scope.ts';
import type { AreaMonitor } from '../areas.ts';
import type { BackupJob } from '../backup.ts';
import { getBranding, setBranding } from '../branding.ts';
import { getNaming, setNaming, previewNaming, fileBase, disposition, NO_NAMING } from '../filenames.ts';
import { SsoError, type SsoService } from '../sso.ts';
import { publicBase } from '../oauth.ts';
import { CATEGORIES } from '../compliance.ts';
import { PRESETS } from '../holidays.ts';
import { PRODUCTS, FEATURES, LEVELS, type LicenceService } from '../licence.ts';
import { PROVIDERS, type AiService } from '../ai.ts';
import { handleMcp } from '../mcp.ts';
import { WA_TEMPLATES, type WhatsAppService } from '../whatsapp.ts';
import { EMAP_ICONS, type EmapService } from '../emap.ts';
import { ALARM_EVENTS, type AlarmService } from '../alarms.ts';
import type { ProfileService } from '../profiles.ts';
import type { TelegramService } from '../telegram.ts';
import { NOTICES, NOTICE_MODULE, METHODS, type LifecycleService } from '../lifecycle.ts';
import { TENANT_TYPES, PLATFORM_TYPES } from '../usertypes.ts';
import { handleOAuth, OAuthService } from '../oauth.ts';
import { listRoles } from '../roles.ts';
import type { TnaService } from '../tna.ts';
import type { PayPeriodService } from '../payperiods.ts';
import type { HourCategoryService } from '../hourcats.ts';
import type { NoteService } from '../notes.ts';
import type { RecognitionService } from '../recognise.ts';
import type { PayFormatService } from '../payformats.ts';
import type { JobCostService } from '../jobcost.ts';
import type { PersonRuleService } from '../personrules.ts';
import type { PayScriptService } from '../payscript.ts';
import type { AssistantService } from '../assistant.ts';
import type { MessageService } from '../messages.ts';
import type { ReportUseService } from '../reportuse.ts';
import { COST_COLUMNS } from '../jobcost.ts';
import { FORMATS, COLUMNS, COLUMN_NAMES } from '../payformats.ts';
import { showTimes, showTime, TIME_UNIT } from '../tna.ts';
import { summarise, ROLL_STATES, type RollCallService } from '../rollcall.ts';
import type { InOutService } from '../inout.ts';
import { INVITE_STATES, type StaffInviteService } from '../invites.ts';
import type { MeetingRoomService } from '../meetings.ts';
import type { PreRegService } from '../prereg.ts';
import type { WebhookService } from '../webhooks.ts';
import { KEY_RANKS, type ApiKeyService } from '../apikeys.ts';
import type { PrivacyService } from '../privacy.ts';
import type { SelfEnrolService } from '../selfenrol.ts';
import type { ShiftRegisterService } from '../shiftreg.ts';
import type { SelfService } from '../me.ts';
import { FIELDS as CARD_FIELDS, TEMPLATES as CARD_TEMPLATES, FONTS as CARD_FONTS, SIZES as CARD_SIZES, KINDS as CARD_KINDS, type IdCardService } from '../idcards.ts';
import { qrSvg } from '../qr.ts';

export interface ApiOptions {
  /** bearer token -> tenant id. Tokens are compared in constant time. */
  tokens?: Record<string, string>;
  /** Admin accounts with roles, lockout and optional 2FA. */
  auth?: AuthService;
  /** Optional hook that lets demo mode add extra routes (e.g. simulate a card swipe). */
  extra?: (req: IncomingMessage, url: URL, tenantId: string, body: any) => Promise<unknown | undefined>;
  uiPath?: string;
  /** Enables /agent/* endpoints and agent management for SaaS site agents. */
  hub?: AgentHub;
  /** Visitor and contractor module. */
  visits?: VisitService;
  reports?: ReportService;
  tna?: TnaService;
  /** Pay groups and pay periods (Time Register). */ pay?: PayPeriodService;
  /** The client's own hour categories, their allocation, and hours added by hand. */ hours?: HourCategoryService;
  /** Employee notes, note types and the rating. */ notes?: NoteService;
  /** Automatic shift recognition. */ recognise?: RecognitionService;
  /** The legacy payroll file formats. */ payformats?: PayFormatService;
  /** Job costing: activities, projects, and what each day's hours were for. */ jobcost?: JobCostService;
  /** Time rules for one person where they differ from everyone else's. */ personRules?: PersonRuleService;
  /** The client's own pay rate rules, written as formulas. */ payscripts?: PayScriptService;
  /** The help assistant inside the application. */ assistant?: AssistantService;
  /** Banner messages from the supplier and from a client's administrator to the users who sign in. */ messages?: MessageService;
  /** Which reports are used, for the Reports dashboard. */ reportUse?: ReportUseService;
  /** The customer's own reports. */ reportWriter?: import('../reportwriter.ts').ReportWriter;
  /** The reporting structure: the levels a report can be printed by. */ structure?: StructureService;
  /** The supplier's side: required two-factor, the supplier audit trail and the health of the environment. */ platformOps?: import('../platformops.ts').PlatformOps;
  /** A backup of each client on its own, encrypted with that client's key. */ clientBackups?: import('../tenantbackup.ts').TenantBackups;
  /** Stops this copy so that a fresh one starts (after a client is put back from a backup, since much is held in memory). */ restart?: () => void;
  shiftreg?: ShiftRegisterService;
  /** Employee self-service: sign-in by one-time code, own roster, requests. */ me?: SelfService;
  /** Email settings, alert rules and delivery. */
  alerts?: AlertService;
  schedules?: ReportScheduler;
  areas?: AreaMonitor;
  backup?: BackupJob;
  /** Levels, limits and expiry per client, and the super-admin screens. Absent or not enabled: everything is allowed. */
  licence?: LicenceService;
  /** The two-switch AI connection and its keys; with it, the /mcp endpoint. */
  ai?: AiService;
  /** Site maps with terminals on them, and the alarm panel. */
  emaps?: EmapService; alarms?: AlarmService; lifecycle?: LifecycleService; profiles?: ProfileService; telegram?: TelegramService;
  /** WhatsApp notices to hosts. */
  whatsapp?: WhatsAppService;
  /** Lets an assistant sign in (OAuth) instead of holding a key. Needs `auth` and `ai`. */
  oauth?: OAuthService;
  /** Users sign in with their organisation's own sign-in (OpenID Connect). Needs `auth`. */
  /** IN/OUT Board. */ inout?: InOutService;
  /** A host's invitations to employees and contractors. */ invites?: StaffInviteService;
  /** Meeting rooms from Microsoft 365. */ meetings?: MeetingRoomService;
  /** Visitor pre-registration. */ prereg?: PreRegService;
  /** Emergency roll call. */ rollcall?: RollCallService; webhooks?: WebhookService; apikeys?: ApiKeyService; privacy?: PrivacyService; /** Face enrolment from the person's own phone. */ selfenrol?: SelfEnrolService; /** ID card printing. */ idcards?: IdCardService;
  sso?: SsoService; /** The address this server is reached at, where it is fixed. */ publicUrl?: string;
  /** Browser origins allowed to call /mcp (rarely needed: assistants call server to server). */
  mcpOrigins?: string[];
  loginsPerMinute?: number;
}

/** The Time Register routes that belong to its Standard level. */
const TNA_PLUS = ['auth', 'hours', 'jobcost', 'notes', 'pay', 'payformats', 'payscripts', 'personrules', 'recognise', 'virtual', 'zones'];
const MAX_BODY = 1_000_000; // templates/photos are large-ish but never > 1 MB per request here

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new HttpError(413, 'body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

/**
 * A site- or area-limited role changing someone's access groups: it may add or take away only groups that lie wholly inside
 * its areas. Groups reaching outside stay exactly as they were.
 */
function scopedGroups(scope: Scope, before: string[], after: string[]) {
  const outside = (id: string) => { const g = scope.group(id); return !g || !scope.assignable(g); };
  const name = (id: string) => scope.group(id)?.name ?? 'that group';
  const added = after.find(id => !before.includes(id) && outside(id));
  if (added) throw new HttpError(403, `You cannot give the access group "${name(added)}": it covers areas outside your role.`);
  const removed = before.find(id => !after.includes(id) && outside(id));
  if (removed) throw new HttpError(403, `You cannot take away the access group "${name(removed)}": it covers areas outside your role.`);
}

function principalFor(req: IncomingMessage, opts: ApiOptions): Principal {
  const h = req.headers.authorization ?? '';
  const raw = h.startsWith('Bearer ') ? h.slice(7) : '';
  const given = Buffer.from(raw);
  // static service tokens (API keys for integrations) act as full admins of their tenant
  for (const [tok, tenant] of Object.entries(opts.tokens ?? {})) {
    const want = Buffer.from(tok);
    if (want.length === given.length && timingSafeEqual(want, given)) return { tenant, username: `token:${tenant}`, role: 'admin' };
  }
  const k = opts.apikeys?.authenticate(raw);
  if (k) return k;
  const p = opts.auth?.authenticate(raw);
  if (p) return p;
  throw new HttpError(401, 'unauthorised');
}

/** Very small in-memory limiter for the login endpoint (per client address). One per server instance. */
function makeLoginLimiter(maxPerMinute: number) {
  const attempts = new Map<string, number[]>();
  return (ip: string, now = Date.now()) => {
    const recent = (attempts.get(ip) ?? []).filter(t => now - t < 60_000);
    if (recent.length >= maxPerMinute) throw new HttpError(429, 'too many attempts, try again shortly');
    recent.push(now); attempts.set(ip, recent);
    if (attempts.size > 5000) for (const [k, v] of attempts) if (!v.some(t => now - t < 60_000)) attempts.delete(k); // do not grow without bound
  };
}

/** Sent with every response: no MIME sniffing, no framing by other sites, no referrer leakage. API responses allow nothing to load at all. */
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'cross-origin-resource-policy': 'same-origin',
};

/** The running version, from package.json. Shown in the header after sign-in (not before, so it is not advertised to strangers). */
const VERSION: string = (() => { try { return String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? ''); } catch { return ''; } })();

/** The product's own images, by the address they are served at. A fixed list: nothing else under ui/ can be fetched. */
const BRAND_FILES = new Map([['/brand/logo.png', '/brand/logo.png'], ['/brand/mark.png', '/brand/mark.png'], ['/favicon.png', '/brand/favicon.png'], ['/favicon.ico', '/brand/favicon.png']]);
export function createApi(svc: AccessService, opts: ApiOptions): Server {
  const limitLogin = makeLoginLimiter(opts.loginsPerMinute ?? 10), limitOpen = makeLoginLimiter(30);
  if (opts.auth && opts.licence?.enabled) { const l = opts.licence; opts.auth.isPlatform = t => l.isPlatform(t); }   // platform user types exist only on the supplier's own account
  const page = () => readFileSync(opts.uiPath ?? new URL('../../ui/index.html', import.meta.url), 'utf8');

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const send = (code: number, body: unknown, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...SECURITY_HEADERS });
      res.end(type === 'application/json' ? JSON.stringify(body) : String(body));
    };
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && url.pathname === '/') {
        // The page's one script runs only with this request's nonce, so injected markup can never execute script.
        // Styles keep 'unsafe-inline' because the page uses style attributes; no script, frame, form target or base URL from elsewhere is allowed.
        const nonce = randomBytes(16).toString('base64');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS,
          'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
          'permissions-policy': 'camera=(self), microphone=(), geolocation=()' });
        return res.end(page().replace(/<script>/g, `<script nonce="${nonce}">`));
      }
      if (req.method === 'GET' && url.pathname === '/me' && opts.me) {       // the employee's own page: roster and requests, after a one-time code
        const nonce = randomBytes(16).toString('base64');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS,
          'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
        return res.end(readFileSync(new URL('../../ui/me.html', import.meta.url), 'utf8').replace(/<script>/g, `<script nonce="${nonce}">`));
      }
      if (req.method === 'GET' && url.pathname === '/prereg' && opts.prereg) {   // the page a visitor opens from their pre-registration link
        const nonce = randomBytes(16).toString('base64');
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
          'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
        return res.end(readFileSync(new URL('../../ui/prereg.html', import.meta.url), 'utf8').replace(/<script>/g, `<script nonce="${nonce}">`));
      }
      if (req.method === 'GET' && url.pathname === '/enrol' && opts.selfenrol) {   // the page a phone opens from the QR code at reception: no sign-in, it works only with a current QR code and a person's own code
        const nonce = randomBytes(16).toString('base64');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS,
          'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'permissions-policy': 'camera=(self), microphone=(), geolocation=()' });
        return res.end(readFileSync(new URL('../../ui/enrol.html', import.meta.url), 'utf8').replace(/<script>/g, `<script nonce="${nonce}">`));
      }
      if (req.method === 'GET' && BRAND_FILES.has(url.pathname)) {       // the product's own logo: public, like the sign-in page it sits on
        const img = readFileSync(new URL('../../ui' + BRAND_FILES.get(url.pathname), import.meta.url));
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': img.length, 'cache-control': 'public, max-age=300', ...SECURITY_HEADERS });   // short: a new logo must not sit behind yesterday's copy in the browser
        return res.end(img);
      }
      if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/readyz')) return send(200, { ok: true, role: 'active' });   // a standby answers /readyz with 503 (ha.ts)
      if (opts.oauth && (url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/oauth-'))
        && await handleOAuth(req, res, url, { oauth: opts.oauth, limit: limitLogin, limitOpen })) return;
      if (opts.sso && req.method === 'GET' && (url.pathname === '/sso/start' || url.pathname === '/sso/callback')) {   // the browser's trips to the organisation's sign-in and back
        const back = (k: string, v: string) => { res.writeHead(302, { location: `/#${k}=${encodeURIComponent(v)}`, 'cache-control': 'no-store', ...SECURITY_HEADERS }); res.end(); };
        try {
          limitLogin(req.socket.remoteAddress ?? '?');
          if (url.pathname === '/sso/start') { const to = await opts.sso.start(url.searchParams.get('tenant') ?? '', publicBase(req, opts.publicUrl)); res.writeHead(302, { location: to, 'cache-control': 'no-store', ...SECURITY_HEADERS }); return res.end(); }
          return back('sso', await opts.sso.callback(url.searchParams));
        } catch (e: any) { return back('sso_error', e instanceof SsoError ? e.message : e instanceof HttpError && e.status === 429 ? 'Too many sign-in attempts. Wait a minute and try again.' : 'Single sign-on is not working at the moment. Sign in with your password, or try again later.'); }
      }
      if (url.pathname === '/mcp') {                                    // a client's AI assistant: its own keys and its own rules, see mcp.ts
        if (!opts.ai || !opts.reports) return send(404, { error: 'not found' });
        return await handleMcp(req, res, { svc, ai: opts.ai, reports: opts.reports, tna: opts.tna, areas: opts.areas, licence: opts.licence, version: VERSION, origins: opts.mcpOrigins,
          ...(opts.oauth ? { resource: OAuthService.resource(opts.oauth.base(req)), resourceMetadata: opts.oauth.base(req) + '/.well-known/oauth-protected-resource/mcp' } : {}) });
      }
      if (url.pathname.startsWith('/agent/') && opts.hub) {
        const hub = opts.hub;
        const key = (req.headers.authorization ?? '').startsWith('Bearer ') ? (req.headers.authorization as string).slice(7) : '';
        const agent = hub.authenticate(key);
        if (!agent) throw new HttpError(401, 'unauthorised');
        const body = req.method === 'POST' ? await readBody(req) : {};
        if (url.pathname === '/agent/hello' && req.method === 'POST') { hub.hello(agent, body); return send(200, { ok: true }); }
        if (url.pathname === '/agent/poll' && req.method === 'GET') return send(200, await hub.poll(agent));
        if (url.pathname === '/agent/result' && req.method === 'POST') { hub.result(agent, body); return send(200, { ok: true }); }
        if (url.pathname === '/agent/events' && req.method === 'POST') {
          const accepted = hub.acceptEvents(agent, Array.isArray(body.events) ? body.events : []);
          for (const e of accepted) svc.ingestEvent(agent.tenant, e);
          return send(200, { accepted: accepted.length });
        }
        return send(404, { error: 'not found' });
      }
      if (!url.pathname.startsWith('/api/')) return send(404, { error: 'not found' });

      const body = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '') ? await readBody(req) : {};
      // after "api". Each part is decoded, so a name with a space or an accent in the address (an area called "2nd floor") is the name on file
      const parts = url.pathname.split('/').filter(Boolean).slice(1).map(x => { try { return decodeURIComponent(x); } catch { return x; } });
      const [a, b, c, d, e] = parts;
      const m = req.method;

      if (a === 'enrol' && m === 'POST' && opts.selfenrol && (b === 'check' || b === 'photo')) {   // from the phone page: no sign-in, so every call is counted per address
        limitOpen(req.socket.remoteAddress ?? '?');
        return send(200, b === 'check' ? opts.selfenrol.check(body.token, body.code) : opts.selfenrol.enrol(body.token, body.code, body.photo));
      }
      if (a === 'prereg' && opts.prereg && b && !['settings', 'links'].includes(b)) {   // a visitor's own pre-registration, opened from their link: no sign-in, the signed link is the key
        if (m === 'GET') return send(200, opts.prereg.view(b));
        if (m === 'POST') return send(200, opts.prereg.submit(b, body));
      }
      if (a === 'me' && opts.me && ['start', 'verify', 'home', 'ack', 'ask', 'withdraw', 'signout'].includes(b ?? '')) {                                           // employee self-service: no user sign-in; a one-time code, then the employee's own session and nothing but their own record
        const meSvc = opts.me, ip = req.socket.remoteAddress ?? '?';
        if (b === 'start' && m === 'POST') { limitOpen(ip); return send(200, await meSvc.start(body.tenant, body.id)); }
        if (b === 'verify' && m === 'POST') { limitLogin(ip); return send(200, meSvc.verify(body.tenant, body.id, body.code)); }
        const tok = (req.headers.authorization ?? '').startsWith('Bearer ') ? (req.headers.authorization as string).slice(7) : '', who = meSvc.who(tok);
        if (opts.licence?.enabled && !opts.licence.isPlatform(who.tenant) && !opts.licence.has(who.tenant, 'shiftreg')) throw new HttpError(403, 'Self-service is not part of this licence.');
        if (b === 'home' && m === 'GET') return send(200, meSvc.home(who.tenant, who.person, url.searchParams.get('start') ?? undefined));
        if (b === 'ack' && m === 'POST') return send(200, meSvc.acknowledge(who.tenant, who.person, body.start));
        if (b === 'ask' && m === 'POST') return send(200, meSvc.ask(who.tenant, who.person, body));
        if (b === 'withdraw' && m === 'POST') return send(200, meSvc.withdraw(who.tenant, who.person, body.id));
        if (b === 'signout' && m === 'POST') return send(200, meSvc.signOut(tok));
        return send(404, { error: 'not found' });
      }
      if (a === 'login' && m === 'POST') {
        if (!opts.auth) throw new HttpError(404, 'not found');
        limitLogin(req.socket.remoteAddress ?? '?');
        const r = await opts.auth.login(String(body.tenant ?? ''), String(body.username ?? ''), String(body.password ?? ''), body.code);
        return send(200, r);
      }

      if (a === 'sso' && b === 'exchange' && m === 'POST' && opts.sso) { limitLogin(req.socket.remoteAddress ?? '?'); return send(200, opts.sso.exchange(body.code)); }

      const me = principalFor(req, opts);
      const tenant = me.tenant, actor = me.username;
      /** What a file produced now, by this person, is called (without its extension). */
      const named = (plain: string, label: string) => fileBase(getNaming(svc.store, tenant), { plain, label, by: actor, now: Date.now(), offset: siteOffset(svc.store, tenant) });
      const need = (role: Role) => { if (!roleAtLeast(me.role, role)) throw new HttpError(403, 'forbidden'); };
      need('viewer');
      if (a === 'prefs' && !b) {                                        // each user's own view of the screens: dashboard order, last filters. Anyone may keep theirs, whatever their rights.
        const key = 'prefs:' + actor, cur = (() => { try { return JSON.parse(svc.store.getSetting(tenant, key) ?? '{}'); } catch { return {}; } })();
        if (m === 'GET') return send(200, cur);
        if (m === 'PUT') {
          if (me.supplier) return send(200, cur);                       // a supplier looking in leaves nothing behind
          const next = { ...cur }; for (const k of ['dash', 'events', 'reports', 'people']) if (body[k] !== undefined) { if (body[k] === null) delete next[k]; else if (typeof body[k] === 'object') next[k] = body[k]; }
          const text = JSON.stringify(next); if (text.length > 20_000) throw new HttpError(413, 'too much to remember');
          svc.store.setSetting(tenant, key, text); return send(200, next);
        }
      }
      // A key for another system reaches the data, not the running of the account: users, keys, webhooks and the supplier's screens stay with people.
      if (me.type === 'apikey' && (['admins', 'apikeys', 'webhooks', 'platform', 'backup', 'prefs', 'roles', 'ai', 'assistant', 'messages'].includes(a ?? '') || (a === 'reports' && b === 'custom') || (a === 'me' && m !== 'GET') || (a === 'privacy' && c && d === 'erase') || (a === 'settings' && m !== 'GET'))) throw new HttpError(403, 'An API key cannot do this. Sign in as a person.');
      if (m !== 'GET' && !(a === 'logout' || a === 'me') && !(a === 'rollcall' && b === 'mark') && !(a === 'board' && b !== 'settings') && !(a === 'tna' && (b === 'auth' || b === 'overtime') && c !== 'settings') && !(a === 'assistant' && b === 'ask') && !(a === 'messages' && c === 'seen') && !(a === 'reports' && b === 'custom')) need('operator');   // in an emergency anyone who can sign in may tick people off
      // a platform technician looks at everything and changes nothing
      if (me.readOnly && m !== 'GET' && !(a === 'logout' || a === 'me') && !(a === 'assistant' && b === 'ask') && !(a === 'reports' && b === 'custom' && !me.supplier) && !(a === 'messages' && c === 'seen') && !(a === 'platform' && b === 'tenants' && d === 'enter')) throw new HttpError(403, `Your user type (${me.roleName ?? 'view only'}) can see everything but cannot change anything.`);
      // a host account: its own visitors and nothing else
      const hostOnly = me.hostPersonId;
      if (hostOnly) {
        const ok = a === 'me' || a === 'logout' || (a === 'branding' && m === 'GET') || (a === 'settings' && b === 'visitor-group' && m === 'GET')
          || (a === 'visits' && ((!b && (m === 'GET' || m === 'POST')) || (b === 'hosts' && m === 'GET') || (b && c === 'cancel' && m === 'POST')))
          || (a === 'meetings' && b === 'guests' && (m === 'GET' || m === 'POST'))
          || (a === 'messages' && ((m === 'GET' && (!b || b === 'inbox')) || (b && c === 'seen' && m === 'POST')))
          || (a === 'invites' && ((!b && (m === 'GET' || m === 'POST')) || (b === 'guests' && m === 'GET') || (b && c === 'cancel' && m === 'POST')));
        if (!ok) throw new HttpError(403, 'A host account can only see and book its own visitors.');
        if (a === 'visits' && b && b !== 'hosts' && (opts.visits?.list(tenant) as any[] | undefined)?.find(x => x.id === b)?.hostPersonId !== hostOnly) throw new HttpError(404, 'visit not found');
        if (a === 'visits' && !b && m === 'POST') { body.hostPersonId = hostOnly; delete body.hostPin; }   // always for themselves, whatever was sent
        if (a === 'invites' && !b && m === 'POST') body.hostPersonId = hostOnly;                              // a host invites to their own areas only
      }
      if (me.access) enforceAccess(me.access, me.roleName ?? 'custom', m ?? 'GET', a, b, c); // a custom role: its screens narrow what the base role allows
      // A role limited to some sites or areas: anything naming a terminal or person outside them is "not found", wherever the name appears.
      // A user may also be limited to regions: the people of some departments and branches, whatever terminals they use.
      const regionOn = !!me.regionIds?.length && (!opts.licence?.enabled || opts.licence.isPlatform(tenant) || opts.licence.has(tenant, 'regions'));
      const scope = isScoped(me.scope) || regionOn ? new Scope(svc.store, tenant, me.scope, regionOn ? svc.org.filterFor(tenant, me.regionIds!) : undefined) : undefined;
      if (scope) {
        const qp = (k: string) => url.searchParams.get(k) ?? undefined, str = (v: unknown) => typeof v === 'string' && v ? v : undefined;
        const devs = [a === 'devices' && b !== 'areas' || a === 'sim' ? b : undefined, qp('deviceId'), str(body.deviceId), str(body.fromSwipe?.deviceId)];
        const ppl = [a === 'people' && b !== 'import' && b !== 'dashboard' ? b : undefined, qp('personId'), qp('userId'), str(body.personId), str(body.hostPersonId)];
        if (devs.some(x => x && !scope.hasDevice(x))) throw new HttpError(404, 'device not found');
        if (ppl.some(x => x && !scope.hasPerson(x))) throw new HttpError(404, 'person not found');
        if (a === 'visits' && b && !['verify', 'purge', 'hosts', 'dashboard'].includes(b)) { const v = (opts.visits?.list(tenant) as any[] | undefined)?.find(x => x.id === b); if (!v || !scope.hasPerson(v.hostPersonId)) throw new HttpError(404, 'visit not found'); }
      }
      const limit = scope && { deviceIds: scope.deviceIds, personIds: scope.personIds };
      // The licence: an expired or suspended client can look but not change; a module outside its level is refused by name.
      const lic = opts.licence?.enabled ? opts.licence : undefined, superAdmin = !!lic && lic.isPlatform(tenant) && me.role === 'admin' && !me.access;
      // supplier-side standing: a static token for the platform tenant counts as an owner, as it always has
      const platform = superAdmin ? me.platform ?? 'owner' : undefined;
      // A supplier account that must set up two-factor sign-in may do that and nothing else. Static tokens are not accounts and are left alone.
      const must2fa = !!lic && lic.isPlatform(tenant) && me.type !== 'apikey' && !me.supplier && !!opts.auth && !!opts.platformOps?.mustEnrol(actor) && !!svc.store.getAdmin(tenant, actor);
      if (must2fa && !(a === 'me' || a === 'logout' || (a === 'branding' && m === 'GET') || (a === 'prefs' && m === 'GET') || (a === 'messages' && m === 'GET'))) throw new HttpError(403, 'Set up two-factor sign-in first: it is required for every supplier account. Open your name at the top right, then Account.');
      if (lic) {
        if (m !== 'GET' && !['logout', 'me', 'platform'].includes(a ?? '') && !(a === 'settings' && b === 'licence-key') && !(a === 'assistant' && b === 'ask') && !(a === 'messages' && c === 'seen')) lic.requireWritable(tenant);   // entering a key is how a lapsed installation is put right
        const q = url.searchParams, feature =
          ['visits', 'invites', 'blacklist', 'notifications', 'permits', 'prereg'].includes(a ?? '') ? 'visitors'
          : (['schedules', 'groups', 'profiles'].includes(a ?? '') || (a === 'shiftreg' && b === 'access')) && m !== 'GET' ? 'access'           // the lists stay readable: they are pick-lists on other screens, and empty on a level without access control
          : a === 'tna' && TNA_PLUS.includes(b ?? '') && (m !== 'GET' || c === 'payroll' || b === 'payformats') && lic.has(tenant, 'tna') ? 'tnaplus'   // Time Register Standard: its lists stay readable, so the Basic screens open; nothing in them can be made or exported
          : a === 'tna' && !(m === 'GET' && (b === 'shifts' || b === 'rules')) ? 'tna'                 // the shift list is also a pick-list on the person form
          : a === 'reports' && b?.startsWith('tna.') ? 'tna' : a === 'shiftreg' || (a === 'reports' && b?.startsWith('shift.')) ? 'shiftreg'
          : a === 'reports' && q.get('format') === 'pdf' ? 'pdf'
          : a === 'alerts' && b !== 'log' ? 'alerts' : a === 'report-schedules' ? 'schedules' : a === 'agents' ? 'agents'
          : a === 'emaps' || a === 'alarms' || (a === 'reports' && b === 'alarms') ? 'emap' : a === 'settings' && b === 'whatsapp' && m !== 'GET' ? 'whatsapp' : a === 'branding' && m !== 'GET' ? 'branding' : a === 'roles' && m !== 'GET' ? 'roles'
          : a === 'reports' && b?.startsWith('apb') ? 'apbreports'
          : a === 'people' && b === 'import' ? 'import' : a === 'devices' && c === 'open' ? 'dooropen'
          : a === 'people' && c === 'suspensions' ? 'leave' : a === 'lifecycle' && b === 'run' ? 'lifecycle'
          : a === 'audit' || (a === 'reports' && b === 'admin.audit') ? 'audit' : a === 'reports' && b === 'masterfile' ? 'masterfile' : a === 'reports' && b === 'custom' ? 'repwriter'
          : (a === 'events' && b === 'dashboard') ? 'eventsdash' : a === 'settings' && b === 'report-structure' && m !== 'GET' ? 'structure'
          : (a === 'places' && m !== 'GET') || (a === 'groups' && c === 'clone') || ((a === 'groups' || a === 'profiles') && b === 'chart') || (a === 'profiles' && m !== 'GET') || (a === 'people' && (c === 'profile' || c === 'roster') && m !== 'GET') || (a === 'areas' && b === 'dashboard') ? 'accessplus'
          : a === 'settings' && b === 'sso' && m !== 'GET' ? 'sso'
          : (a === 'settings' && b === 'telegram' && m !== 'GET') || (a === 'people' && c === 'telegram') ? 'telegram'
          : a === 'people' && (c === 'block' || c === 'unblock') ? 'blocklist' : a === 'settings' && b === 'deleted-people' && m !== 'GET' ? 'keeprecords' : a === 'people' && c === 'restore' ? 'keeprecords'
          : a === 'apb' || (a === 'people' && c === 'apb' && m !== 'GET') ? 'apb' : a === 'rollcall' ? 'rollcall' : a === 'board' ? 'board' : a === 'meetings' ? 'meetings' : a === 'webhooks' ? 'webhooks' : a === 'apikeys' ? 'api' : a === 'selfenrol' || (a === 'people' && c === 'enrol-code') ? 'selfenrol' : a === 'idcards' || (a === 'people' && c === 'card-photo') ? 'idcards' : undefined;
        if (feature) lic.require(tenant, feature);
        if (a === 'areas' && m !== 'GET') {                             // an area's two rules are two modules: each is needed only to switch its own rule on
          if (!lic.has(tenant, 'apb') && !lic.has(tenant, 'occupancy')) lic.require(tenant, 'apb');
          const cur = opts.areas?.rules(tenant)[b ?? ''], wantsMax = body.maxOccupancy !== undefined && body.maxOccupancy !== null && body.maxOccupancy !== '';
          if (!lic.has(tenant, 'apb')) { if (body.antiPassback === true && !cur?.antiPassback) lic.require(tenant, 'apb'); body.antiPassback = cur?.antiPassback === true; body.forgetHours = cur?.forgetHours; }       // the other module's rule stays as it is
          if (!lic.has(tenant, 'occupancy')) { if (wantsMax && Number(body.maxOccupancy) !== cur?.maxOccupancy) lic.require(tenant, 'occupancy'); body.maxOccupancy = cur?.maxOccupancy ?? ''; }
        }
        if (a === 'lifecycle' && b === 'settings' && !lic.has(tenant, 'lifecycle') && !lic.has(tenant, 'blocklist')) lic.require(tenant, 'lifecycle');
        if (a === 'people' && b && !c && m === 'PATCH' && body.status === 'blacklist' && svc.store.getPerson(tenant, b)?.status !== 'blacklist') lic.require(tenant, 'blocklist');
        if (a === 'people' && m !== 'GET' && 'messaging' in body && !lic.has(tenant, 'messaging')) delete body.messaging;   // not in this level: what is on file stays as it is
        if (a === 'people' && m !== 'GET' && 'extension' in body && !lic.has(tenant, 'extension')) delete body.extension;
        if ((a === 'profiles' && m !== 'GET') || (a === 'groups' && c === 'clone')) lic.require(tenant, 'accessplus');   // these need access control (checked above) and their own module
        if (a === 'reports' && b !== 'options' && q.get('structure')) lic.require(tenant, 'structure');
        if (a === 'tna' && b === 'rules' && m !== 'GET' && !lic.has(tenant, 'timeformat')) { delete body.timeFormat; delete body.payrollTimeFormat; }   // the time format stays as it is
        if (a === 'roles' && !b && m === 'POST' && ((body.sites ?? []).length || (body.areas ?? []).length)) lic.require(tenant, 'rolelimits');
        if (a === 'file-naming' && m === 'POST' && body.preview !== true) lic.require(tenant, 'filenames');
        if (a === 'settings' && b === 'self-access' && m === 'POST' && body.locked === true) lic.require(tenant, 'ownaccess');
      }

      // special rights: a full admin (or an API token) has them all, a custom role has those ticked for it, the built-in operator and viewer have none
      // who is in, late or not in yet today: the main dashboard and the WFM dashboard show the same figures
      const attendanceNow = (now: number) => {
        const off = siteOffset(svc.store, tenant), date = new Date(now + off * 60_000).toISOString().slice(0, 10), nowMin = Math.floor(((now + off * 60_000) % 86_400_000) / 60_000), mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
        const shifts = new Map(opts.tna!.shifts(tenant).map(s => [s.id, s])), people = new Map(svc.store.listPeople(tenant).map(x => [x.id, x]));
        const list = opts.tna!.timesheet(tenant, date, date, undefined, now).filter(r => !scope || scope.hasPerson(r.personId)).map(r => {
          const p = people.get(r.personId), sh = p?.shiftId ? shifts.get(p.shiftId) : undefined, due = !!sh && r.dayType === 'weekday', leave = (p?.suspensions ?? []).some(x => x.from <= date && date <= x.to);
          const inAt = r.firstIn ? Math.floor(((Date.parse(r.firstIn) + off * 60_000) % 86_400_000) / 60_000) : undefined, lateMin = sh && inAt !== undefined && due && inAt - mins(sh.start) > sh.graceLateMinutes ? inAt - mins(sh.start) : 0;
          const state = r.firstIn ? (lateMin ? 'late' : due ? 'ontime' : 'extra') : leave ? 'leave' : !due || p?.status !== 'active' ? 'off' : nowMin > mins(sh!.start) + sh!.graceLateMinutes ? 'notin' : 'later';
          return { name: r.name, employeeNo: r.employeeNo, department: p?.department ?? '', shift: r.shift, state, firstIn: r.firstIn ?? null, lateMin, out: !!r.lastOut };
        }).filter(x => x.state !== 'off');
        const n = (s: string) => list.filter(x => x.state === s).length;
        return { date, scheduled: n('ontime') + n('late') + n('notin') + n('later'), ontime: n('ontime'), late: n('late'), notin: n('notin'), later: n('later'), leave: n('leave'), extra: n('extra'), list: list.slice(0, 1500) };
      };
      const may = (right: string) => right === 'apbStatus' ? true : me.access ? !!me.extras?.includes(right) : me.role === 'admin';   // any user who can see a person may correct their anti-passback status
      // An option: nobody changes their own access rights, except a top admin (the account owner or a system admin).
      const topAdmin = me.role === 'admin' && !me.access;
      const notOwnAccess = (personId: string) => { if (topAdmin || svc.store.getSetting(tenant, 'access.selfLock') !== 'on' || !opts.auth) return; if (opts.auth.selfOf(tenant, actor) === personId) throw new HttpError(403, 'You cannot change your own access rights. Ask a system admin to do it.'); };
      if (a === 'settings' && b === 'self-access' && m === 'GET') return send(200, { locked: svc.store.getSetting(tenant, 'access.selfLock') === 'on' });
      if (a === 'settings' && b === 'self-access' && m === 'POST') { if (!topAdmin) throw new HttpError(403, 'only the account owner or a system admin can change this'); svc.store.setSetting(tenant, 'access.selfLock', body.locked === true ? 'on' : 'off'); svc.store.audit(tenant, actor, 'access.self_lock', { locked: body.locked === true }); return send(200, { locked: body.locked === true }); }
      const mustMay = (right: string) => { if (!may(right)) throw new HttpError(403, `Your role${me.roleName ? ` (${me.roleName})` : ''} may not do this: ${EXTRAS[right].toLowerCase()}. An admin can give a role that right under Users.`); };

      /** Changing a terminal's settings or clock: a full admin, or System support, whose job is the equipment. Removing a terminal stays with admins. */
      const equipment = () => { if (me.type !== 'support') need('admin'); };
      if (a === 'logout' && m === 'POST') { opts.auth?.logout((req.headers.authorization ?? '').slice(7)); return send(200, { ok: true }); }
      if (me.supplier) {                                               // a supplier looking in: nothing that would hand over data in bulk, or secrets
        if (a === 'backup' || a === 'ai' || a === 'mcp' || a === 'privacy' || a === 'apikeys' || a === 'webhooks' || (a === 'reports' && REPORT_DEFS[b ?? '']?.admin) || (a === 'reports' && url.searchParams.get('format'))) throw new HttpError(403, 'This is not available while looking into a client account as the supplier.');
      }
      if (a === 'settings' && b === 'sso' && opts.sso) {                 // single sign-on: the owner and system admins only, as it decides who can get in
        if (!(me.role === 'admin' && !me.access) || me.supplier) throw new HttpError(403, 'only the account owner or a system admin can see or change single sign-on');
        if (m === 'GET') return send(200, opts.sso.view(tenant, publicBase(req, opts.publicUrl)));
        if (m === 'PUT') { await opts.sso.save(tenant, body, actor); return send(200, opts.sso.view(tenant, publicBase(req, opts.publicUrl))); }
      }
      if (a === 'settings' && b === 'licence-key' && lic) {            // on-premises: the key from the supplier
        const view = () => { const k = lic.keyOf(tenant), s = lic.state(tenant); return { keyMode: lic.keyMode, installId: lic.keyMode ? lic.installId() : null, key: k.key ? { id: k.key.id, customer: k.key.customer, level: s.levelName, maxPeople: k.key.maxPeople, maxDevices: k.key.maxDevices, validTo: k.key.validTo ?? null, issuedAt: k.key.issuedAt, boundToInstall: !!k.key.installId } : null, problem: k.problem ?? null, status: s.status, message: s.message ?? null, daysLeft: s.daysLeft ?? null, people: s.people, devices: s.devices, modules: s.features.map(f => FEATURES[f]) }; };
        if (m === 'GET') return send(200, view());
        if (m === 'POST') { if (!(me.role === 'admin' && !me.access)) throw new HttpError(403, 'only the account owner or a system admin can enter a licence key'); const was = lic.timeOnly(tenant); lic.applyKey(tenant, body.key, actor); if (lic.timeOnly(tenant) !== was) svc.engine.configChanged(tenant); return send(200, view()); }
      }
      if (a === 'settings' && b === 'supplier-access' && m === 'GET') return send(200, { allowed: svc.store.getSetting(tenant, 'supplier.access') !== 'off' });
      if (a === 'settings' && b === 'supplier-access' && m === 'POST') { if (!(me.role === 'admin' && !me.access)) throw new HttpError(403, 'only the account owner or a system admin can change this'); svc.store.setSetting(tenant, 'supplier.access', body.allowed === false ? 'off' : 'on'); svc.store.audit(tenant, actor, 'supplier.access', { allowed: body.allowed !== false }); return send(200, { allowed: body.allowed !== false }); }
      if (a === 'me' && !b && m === 'GET') return send(200, { supplierView: me.supplier ? { client: tenant, by: me.supplier } : undefined, tenant, username: actor, role: me.role, roleName: me.roleName, access: me.access, scope: scope ? me.scope : undefined, can: Object.fromEntries(Object.keys(EXTRAS).map(k => [k, may(k)])), licence: lic ? lic.state(tenant) : undefined, superAdmin, platform, must2fa: must2fa || undefined, type: me.type, typeLabel: platform ? PLATFORM_TYPES['platform-' + platform].label : me.owner ? TENANT_TYPES.owner.label : me.roleName ?? TENANT_TYPES[me.role]?.label ?? me.role, owner: me.owner, readOnly: me.readOnly, host: hostOnly ? { personId: hostOnly } : undefined, version: VERSION });
      if (a === 'me' && b === 'password' && m === 'POST' && opts.auth) { await opts.auth.changePassword(me, String(body.oldPassword ?? ''), String(body.newPassword ?? '')); return send(200, { ok: true }); }
      if (a === 'me' && b === 'totp' && !c && m === 'POST' && opts.auth) return send(200, opts.auth.beginTotp(me, body.code === undefined ? undefined : String(body.code)));
      if (a === 'me' && b === 'totp' && c === 'confirm' && m === 'POST' && opts.auth) { opts.auth.confirmTotp(me, String(body.code ?? '')); return send(200, { ok: true }); }
      if (a === 'admins' && opts.auth) {
        need('admin');
        if (!b && m === 'GET') return send(200, opts.auth.listAdmins(tenant));
        if (b === 'types' && !c && m === 'GET') return send(200, { types: opts.auth.types(me, { hosts: !!opts.visits && (!lic || lic.has(tenant, 'visitors')) }), hosts: opts.visits?.hosts(tenant).map(x => ({ id: x.id, name: x.name, hostPin: x.hostPin })) ?? [], iAmOwner: !!me.owner });
        if (!b && m === 'POST') { await opts.auth.createAdmin(tenant, String(body.username ?? ''), String(body.password ?? ''), body.role, actor, { by: me, personId: body.personId, email: body.email }); return send(201, { ok: true }); }
        if (b && c === 'regions' && m === 'POST') { if (lic && (body.regionIds ?? []).length) lic.require(tenant, 'regions'); if (scope) throw new HttpError(403, 'a user limited to a region cannot change who sees what'); opts.auth.setRegions(me, b, body.regionIds ?? [], svc.org.get(tenant).regions.map(r => r.id)); return send(200, { ok: true }); }
        if (b && c === 'reset-2fa' && m === 'POST') { opts.auth.resetTotp(me, b); return send(200, { ok: true }); }
        if (b && c === 'sso-reset' && m === 'POST') { opts.auth.ssoReset(me, b); return send(200, { ok: true }); }
        if (b && c === 'email' && m === 'POST') { opts.auth.setEmail(me, b, body.email); return send(200, { ok: true }); }
        if (b && c === 'self' && m === 'POST') { opts.auth.setSelf(me, b, body.ref); return send(200, { ok: true }); }
        if (b && c === 'role' && m === 'POST') { opts.auth.setRole(me, b, body.role, body.personId); return send(200, { ok: true }); }
        if (b && c === 'owner' && m === 'POST') { opts.auth.transferOwner(me, b); return send(200, { ok: true }); }
        if (b && !c && m === 'DELETE') { opts.auth.removeAdmin(me, b); return send(200, { ok: true }); }
      }
      if (a === 'platform' && lic) {
        // The supplier's own screens: every client, what they have bought, and what each level contains.
        if (!platform) throw new HttpError(403, 'forbidden');
        // owner: everything. Administrator: clients and licences, not the level table. Technician: looks only (refused above for any change).
        if (m !== 'GET' && b === 'levels' && platform !== 'owner') throw new HttpError(403, 'only a platform owner changes what each level contains');
        if (b === 'tenants' && c && d === 'enter' && m === 'POST' && opts.auth) return send(200, opts.auth.enterClient(me, c));
        if (opts.platformOps) {                                              // the health of the environment, the staff's safety, and the supplier's own audit trail
          const ops = opts.platformOps;
          if (b === 'health' && !c && m === 'GET') return send(200, await ops.health());
          if (b === 'security' && !c && m === 'POST') { if (platform !== 'owner') throw new HttpError(403, 'only a platform owner changes the security of supplier accounts'); return send(200, ops.setSecurity(body ?? {}, actor)); }
          if (b === 'audit' && !c && m === 'GET') { const q = (k: string) => url.searchParams.get(k) ?? undefined, r = ops.audit({ from: q('from'), to: q('to'), text: q('text') }, 500);
            if (q('format') === 'csv') { svc.store.audit(tenant, actor, 'platform.audit_download', { rows: r.rows.length }); res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="supplier-audit.csv"' }); return res.end(toCsv(r.rows as any, [{ key: 'at', label: 'When (UTC)' }, { key: 'where', label: 'Where' }, { key: 'actor', label: 'Who' }, { key: 'action', label: 'What' }, { key: 'detail', label: 'Detail' }] as any)); }
            return send(200, r); }
        }
        if (b === 'backups' && opts.clientBackups) {                         // each client's own key and its own encrypted backups
          const cb = opts.clientBackups, known = (t: string) => { if (!lic.overview().some((x: any) => x.tenant === t)) throw new HttpError(404, 'client not found'); return t; };
          if (!c && m === 'GET') { const keys = svc.store.tenantKeyInfo();
            return send(200, { ready: cb.ready, kept: !!cb.dir, keep: cb.keep, canRestore: platform === 'owner' && !!opts.restart,
              clients: lic.overview().map((t: any) => { const list = cb.list(t.tenant); return { tenant: t.tenant, name: t.name ?? t.tenant, supplier: lic.isPlatform(t.tenant), keySince: keys[t.tenant] ?? null, backups: list.length, last: list[0] ?? null, files: list.slice(0, 30) }; }) }); }
          if (c && !d && m === 'POST') { const r = cb.exportNow(known(c), actor); svc.store.audit(tenant, actor, 'platform.client_backup', { client: c, file: r.file }); return send(200, { file: r.file, at: r.at, bytes: r.bytes, kept: !!cb.dir, data: cb.dir ? undefined : r.data.toString('base64') }); }
          if (c && d && !e && m === 'GET') { if (platform !== 'owner') throw new HttpError(403, 'only a platform owner downloads a client backup');
            const data = cb.read(known(c), d); svc.store.audit(tenant, actor, 'platform.client_backup_download', { client: c, file: d });
            res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${d}"`, 'content-length': data.length }); return res.end(data); }
          if (c && d && e === 'restore' && m === 'POST') {
            if (platform !== 'owner') throw new HttpError(403, 'only a platform owner puts a client back from a backup');
            if (!opts.restart) throw new HttpError(409, 'This server cannot restart by itself, so a client cannot be put back from here.');
            if (lic.isPlatform(known(c))) throw new HttpError(400, 'The supplier\'s own accounts are not put back from here: you would be replacing the account you are signed in with.');
            if (String(body?.confirm ?? '') !== c) throw new HttpError(400, `Type the client's name (${c}) to confirm. Everything this client holds now is replaced by the backup.`);
            const r = cb.restore(c, cb.read(c, d), actor); svc.store.audit(tenant, actor, 'platform.client_restored', { client: c, file: d, from: r.at, savedFirst: r.savedFirst });
            send(200, { ok: true, from: r.at, savedFirst: r.savedFirst, restarting: true }); opts.restart(); return; }
        }
        if (b === 'messages' && opts.messages) {                             // the supplier's messages: to every client, or to chosen clients, user types or users
          const ms = opts.messages;
          if (!c && m === 'GET') return send(200, { sent: ms.sent('supplier', tenant), kinds: ms.options(tenant).kinds, clients: lic.overview().map((t: any) => t.tenant), types: Object.entries(TENANT_TYPES).map(([id, t]) => ({ id, name: t.label })) });
          if (c === 'users' && m === 'GET') { const client = url.searchParams.get('client') ?? ''; if (!lic.overview().some((t: any) => t.tenant === client)) throw new HttpError(404, 'client not found'); return send(200, ms.options(client).users); }
          if (!c && m === 'POST') return send(201, ms.send('supplier', tenant, body ?? {}, actor));
          if (c && !d && m === 'POST') return send(200, ms.change('supplier', tenant, c, body ?? {}, actor));
          if (c && d === 'withdraw' && m === 'POST') return send(200, ms.withdraw('supplier', tenant, c, actor));
        }
        if (b === 'tenants' && !c && m === 'GET') return send(200, { levels: lic.levels(), levelNames: LEVELS, features: FEATURES, products: PRODUCTS, myPlatformType: platform,
          // with each client, what a technician needs to see to help: nothing personal
          tenants: lic.overview().map((t: any) => ({ ...t, tech: { accounts: svc.store.countAdmins(t.tenant), owner: opts.auth?.ownerOf(t.tenant), mailServer: !!svc.store.getSetting(t.tenant, 'email.settings'), aiSwitchedOn: svc.store.getSetting(t.tenant, 'ai.enabled') === '1', lastEventAt: svc.store.events(t.tenant, 1)[0]?.time, whatsappThisMonth: opts.whatsapp?.billedThisMonth(t.tenant) ?? 0 } })) });
        if (b === 'tenants' && !c && m === 'POST') {                  // a new client: its name, its first admin, its licence
          const name = String(body.tenant ?? '').trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(name)) throw new HttpError(400, 'the client name must be 2 to 31 characters: small letters, digits and hyphens');
          if (svc.store.allTenants().includes(name)) throw new HttpError(409, 'a client with that name already exists');
          if (!opts.auth) throw new HttpError(404, 'not found');
          const first = lic.set(name, body.licence ?? {}, actor);       // validate the licence before the account exists, so a refused licence leaves nothing behind
          try { await opts.auth.createAdmin(name, String(body.username ?? ''), String(body.password ?? ''), 'admin', `${actor} (supplier)`, { owner: true }); }   // the client's first account owns it
          catch (e) { svc.store.deleteSetting(name, 'licence'); throw e; }
          svc.store.audit(tenant, actor, 'platform.client_created', { client: name, firstUser: String(body.username ?? '') });
          return send(201, { tenant: name, licence: first });
        }
        if (b === 'tenants' && c && d === 'licence' && m === 'POST') { if (!svc.store.allTenants().includes(c)) throw new HttpError(404, 'client not found'); const was = lic.timeOnly(c), saved = lic.set(c, body, actor); if (lic.timeOnly(c) !== was) svc.engine.configChanged(c);   // to or from a level without access control: who belongs on each terminal changes
          return send(200, saved); }
        if (b === 'tenants' && c && d === 'renew' && m === 'POST') return send(200, lic.renew(c, actor));
        if (b === 'levels' && m === 'POST') return send(200, lic.setLevels(body, actor));
      }
      if (a === 'messages' && opts.messages) {                              // banner messages: what this user is shown, and for an administrator what was sent
        const ms = opts.messages, canSend = me.role === 'admin' && !me.readOnly && !me.supplier && !me.hostPersonId;
        const viewer = { tenant, username: actor, type: me.supplier ? undefined : opts.auth?.listAdmins(tenant).find(u => u.username === actor)?.type };
        if (!b && m === 'GET') return send(200, { current: me.supplier ? [] : ms.current(viewer), canSend });
        if (b === 'inbox' && m === 'GET') return send(200, me.supplier ? [] : ms.inbox(viewer));
        if (b && c === 'seen' && m === 'POST') { if (me.supplier) throw new HttpError(403, 'you are looking into a client: messages are for its own users'); return send(200, ms.markSeen(viewer, b)); }
        if (b === 'sent' && m === 'GET') { need('admin'); return send(200, { sent: ms.sent('client', tenant), options: ms.options(tenant) }); }
        if (!b && m === 'POST') { need('admin'); if (!canSend) throw new HttpError(403, 'only an administrator of this account sends messages'); return send(201, ms.send('client', tenant, body ?? {}, actor)); }
        if (b && !c && m === 'POST') { need('admin'); if (!canSend) throw new HttpError(403, 'only an administrator of this account sends messages'); return send(200, ms.change('client', tenant, b, body ?? {}, actor)); }
        if (b && c === 'withdraw' && m === 'POST') { need('admin'); if (!canSend) throw new HttpError(403, 'only an administrator of this account sends messages'); return send(200, ms.withdraw('client', tenant, b, actor)); }
      }
      if (a === 'assistant' && opts.assistant) {                            // the help assistant: how do I…?, and a draft of a pay rate rule from a description
        const as = opts.assistant;
        if (!b && m === 'GET') { const st = as.settings(tenant); return send(200, { enabled: st.enabled, ai: as.aiLive(tenant), topics: st.enabled ? as.topics(url.searchParams.get('tab') ?? undefined) : [] }); }
        if (b === 'ask' && m === 'POST') return send(200, await as.ask(tenant, body ?? {}, { actor, isAdmin: me.role === 'admin' && !me.readOnly }));
        if (b === 'settings') { need('admin'); if (m === 'GET') return send(200, { ...as.settings(tenant), allowedBySupplier: as.allowedBySupplier(tenant), live: as.aiLive(tenant) }); if (m === 'POST') { const st = await as.set(tenant, body ?? {}, actor); return send(200, { ...st, allowedBySupplier: as.allowedBySupplier(tenant), live: as.aiLive(tenant) }); } }
      }
      if (a === 'ai' && opts.ai) {
        // The client's half of the double knock: switch the AI connection on, and hand out keys. Admins only.
        need('admin'); const ai = opts.ai;
        if (!b && m === 'GET') return send(200, { allowedBySupplier: ai.allowedBySupplier(tenant), enabled: ai.enabledByClient(tenant), live: ai.live(tenant), keys: ai.keys(tenant), providers: PROVIDERS, signIn: !!opts.oauth, connections: opts.oauth?.connections(tenant) ?? [],
          roles: [{ id: 'viewer', name: 'Viewer (sees every screen, ID numbers masked)' }, ...listRoles(svc.store, tenant).map(r => ({ id: r.id, name: r.name }))], path: '/mcp' });
        if (!b && m === 'POST') { ai.setEnabled(tenant, body.enabled === true, actor); return send(200, { enabled: ai.enabledByClient(tenant), live: ai.live(tenant) }); }
        if (b === 'keys' && !c && m === 'POST') return send(201, ai.createKey(tenant, body, actor));
        if (b === 'keys' && c && m === 'DELETE') { ai.revokeKey(tenant, c, actor); return send(200, { ok: true }); }
        if (b === 'connections' && c && m === 'DELETE' && opts.oauth) { opts.oauth.disconnect(tenant, c, actor); return send(200, { ok: true }); }
      }
      if (a === 'settings' && b === 'whatsapp' && opts.whatsapp) {     // WhatsApp notices to hosts: the account's switch, and the sender they go out through
        need('admin'); const wa = opts.whatsapp;
        const view = () => ({ licensed: !lic || lic.has(tenant, 'whatsapp'), settings: wa.settings(tenant), sender: wa.shown(tenant) ?? null, via: wa.senderFor(tenant)?.via ?? null, isSupplier: !!lic?.isPlatform(tenant), notReady: wa.notReady(tenant) ?? null,
          templates: Object.fromEntries(Object.entries(WA_TEMPLATES).map(([k, t]) => [k, { name: t.name, text: t.text, parts: t.params }])), log: wa.log(tenant), billedThisMonth: wa.billedThisMonth(tenant) });
        if (!c && m === 'GET') return send(200, view());
        if (!c && m === 'POST') { wa.setSettings(tenant, body, actor); return send(200, view()); }
        if (c === 'sender' && m === 'POST') { wa.setSender(tenant, body, actor); return send(200, view()); }
        if (c === 'sender' && m === 'DELETE') { wa.removeSender(tenant, actor); if (!wa.senderFor(tenant) && wa.settings(tenant).enabled) wa.setSettings(tenant, { enabled: false, doors: wa.settings(tenant).doors }, actor); return send(200, view()); }
        if (c === 'test' && m === 'POST') return send(200, { result: wa.test(tenant, body.to, actor) });
      }
      if (a === 'alarms' && opts.alarms) {                              // the alarm panel: what needs a person to look, and what they recorded
        const al = opts.alarms, devs = scope?.deviceIds;
        if (b === 'settings' && !c && m === 'GET') return send(200, { ...al.settings(tenant), events: ALARM_EVENTS });
        if (b === 'settings' && !c && m === 'POST') { need('admin'); return send(200, { ...al.setSettings(tenant, body, actor), events: ALARM_EVENTS }); }
        if (b === 'count' && !c && m === 'GET') return send(200, al.counts(tenant, devs));
        if (!b && m === 'GET') { const q = (k: string) => url.searchParams.get(k) || undefined; return send(200, { alarms: al.list(tenant, { open: q('show') !== 'all', from: q('from'), to: q('to'), devices: devs }), counts: al.counts(tenant, devs), issues: al.settings(tenant).issues }); }
        if (b && c === 'acknowledge' && m === 'POST') return send(200, al.acknowledge(tenant, b, actor, devs));
        if (b && c === 'resolve' && m === 'POST') return send(200, al.resolve(tenant, b, body, actor, devs));
      }
      if (a === 'emaps' && opts.emaps) {                                // site, building and floor maps with terminals on them
        const em = opts.emaps, devs = scope?.deviceIds, shown = (x: ReturnType<EmapService['list']>[number]) => devs ? { ...x, items: x.items.filter(i => i.kind === 'map' || devs.has(i.ref)) } : x;
        if (!b && m === 'GET') return send(200, { maps: em.list(tenant).map(shown), icons: EMAP_ICONS, devices: svc.store.listDevices(tenant).filter(d => !devs || devs.has(d.id)).map(d => ({ id: d.id, name: d.name, areaId: d.areaId })), canEdit: me.role === 'admin' && !me.access && !me.readOnly });
        if (b === 'live' && !c && m === 'GET') return send(200, em.live(tenant, await svc.deviceStatuses(tenant), opts.alarms?.list(tenant, { open: true }, 5000) ?? [], devs));
        if (b && c === 'image' && m === 'GET') { const img = em.image(tenant, b); res.writeHead(200, { 'content-type': 'image/' + img.type, 'content-length': img.data.length, 'cache-control': 'private, max-age=60', ...SECURITY_HEADERS }); return res.end(img.data); }
        if (!b && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(201, em.save(tenant, { ...body, id: undefined }, actor)); }
        if (b && !c && m === 'PATCH') { need('admin'); return send(200, em.save(tenant, { ...body, id: b }, actor)); }
        if (b && !c && m === 'DELETE') { need('admin'); em.remove(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'file-naming' && !b) {                                 // how produced files are named: an admin sets it
        need('admin');
        const example = (n: ReturnType<typeof previewNaming>) => fileBase(n, { plain: 'transactions', label: REPORT_DEFS.transactions.label, by: actor, now: Date.now(), offset: siteOffset(svc.store, tenant) }) + '.pdf';
        if (m === 'GET') { const n = getNaming(svc.store, tenant) ?? NO_NAMING; return send(200, { naming: n, example: example(n) }); }
        if (m === 'POST') { const n = body.preview === true ? previewNaming(body) : setNaming(svc.store, tenant, body, actor); return send(200, { naming: n, example: example(n) }); }
      }
      if (a === 'branding' && !b) {                                    // the customer's name and logo: everyone signed in sees them, an admin sets them
        const out = (x: ReturnType<typeof getBranding>) => ({ name: x.name ?? '', logo: x.logo ? { width: x.logo.width, height: x.logo.height, dataUrl: `data:image/${x.logo.type};base64,${x.logo.base64}` } : null });
        if (m === 'GET') return send(200, out(getBranding(svc.store, tenant)));
        if (m === 'POST') { need('admin'); return send(200, out(setBranding(svc.store, tenant, { name: body.name, logo: body.logo }, actor))); }
      }
      if (a === 'backup' && !b && m === 'GET') { need('admin'); return send(200, { ...(opts.backup?.status() ?? { enabled: false }), postgres: !!svc.store.pg || undefined }); } // when the last backup was made; never where it is or what is in it
      if (a === 'roles') {
        need('admin'); const rs = new RoleService(svc.store);
        if (!b && m === 'GET') { const dv = svc.store.listDevices(tenant), uniq = (k: 'siteId' | 'areaId') => [...new Set(dv.map(x => x[k]).filter(Boolean))].sort(); return send(200, { roles: rs.list(tenant), areas: AREAS, rightsFor: RIGHTS_FOR, rightWords: RIGHT_WORDS, extras: EXTRAS, scopeSites: uniq('siteId'), scopeAreas: uniq('areaId') }); }
        if (!b && m === 'POST') return send(200, rs.save(tenant, body, actor));
        if (b && !c && m === 'DELETE') { rs.remove(tenant, b, actor); return send(200, { ok: true }); }
      }

      if (a === 'devices' && b === 'areas' && m === 'GET') return send(200, svc.store.listDevices(tenant).filter(d => !scope || scope.hasDevice(d.id)).map(d => ({ id: d.id, areaId: d.areaId })));
      if (a === 'devices' && !b && m === 'GET') return send(200, (await svc.deviceStatuses(tenant)).filter(d => !scope || scope.hasDevice(d.id)));
      if (a === 'devices' && !b && m === 'POST') {
        need('admin');
        for (const k of ['name', 'vendor', 'host']) if (typeof body[k] !== 'string' || !body[k]) throw new HttpError(400, `${k} required`);
        if (body.port !== undefined && !(Number.isInteger(body.port) && body.port > 0 && body.port < 65536)) throw new HttpError(400, 'port must be 1-65535');
        const known: any = {};                                         // only the fields a terminal has: anything else in the request is dropped, not stored
        for (const k of ['id', 'name', 'vendor', 'model', 'host', 'port', 'siteId', 'areaId', 'direction', 'timeZone', 'options', 'excludeFromTna', 'excludeFromApb']) if (body[k] !== undefined && body[k] !== '') known[k] = body[k];
        if (known.vendor === 'virdi') known.options = virdiOptions({ terminalId: body.terminalId ?? body.options?.terminalId, mac: body.mac ?? body.options?.mac });
        const { options: _o, ...dev } = svc.addDevice(tenant, known, actor); // options hold the terminal password: never sent back
        return send(201, dev);
      }
      if (a === 'devices' && b && c === 'clock' && m === 'POST') { equipment(); return send(200, await svc.setDeviceClock(tenant, b, body.timeZone, actor)); }
      if (a === 'devices' && b && c === 'scans' && m === 'GET') {
        need('operator');
        const after = url.searchParams.get('after');
        if (after === null) { svc.store.listDevices(tenant).some(x => x.id === b) || (() => { throw new HttpError(404, 'device not found'); })(); await svc.pollLogs(tenant, Date.now(), b); return send(200, { cursor: svc.store.eventCursor(tenant), scans: [] }); }
        if (!/^\d+$/.test(after)) throw new HttpError(400, 'after must be a number');
        return send(200, await svc.cardScans(tenant, b, Number(after)));
      }
      if (a === 'devices' && b && c === 'users' && m === 'GET') return send(200, await svc.checkDevice(tenant, b));
      if (a === 'devices' && b && c === 'users' && m === 'POST') {
        need('admin'); // removing or importing users on a terminal is an admin decision
        return send(200, body.action === 'resend' ? await svc.resendMissing(tenant, b, actor) : await svc.resolveUnknown(tenant, b, String(body.action ?? ''), body.userIds, actor));
      }
      if (a === 'devices' && b && c === 'open' && m === 'POST') { await svc.openDoor(tenant, b, actor); return send(200, { ok: true }); }

      if (a === 'people' && b === 'dashboard' && !c && m === 'GET') {    // the People dashboard: who is on file, how they identify, and which records need attention
        const now = Date.now(), off = siteOffset(svc.store, tenant), DAYMS = 86_400_000, dayOf = (iso: string) => new Date(Date.parse(iso) + off * 60_000).toISOString().slice(0, 10), today = dayOf(new Date(now).toISOString()), plus = (n: number) => new Date(Date.parse(today) + n * DAYMS).toISOString().slice(0, 10);
        const mine = svc.store.listPeople(tenant).filter(x => !scope || scope.hasPerson(x.id)), kept = mine.filter(x => x.status === 'deleted').length, all = mine.filter(x => x.status !== 'deleted'), staff = all.filter(x => x.kind !== 'visitor'), active = staff.filter(x => x.status === 'active');
        const has = (f: string) => !lic || lic.has(tenant, f), name = (x: { firstName: string; lastName: string }) => `${x.firstName} ${x.lastName}`.trim(), count = <T,>(list: T[], key: (x: T) => string | undefined) => { const mp = new Map<string, number>(); for (const x of list) { const k = (key(x) ?? '').trim(); if (k) mp.set(k, (mp.get(k) ?? 0) + 1); } return [...mp].map(([n, v]) => ({ name: n, n: v })).sort((x, y) => y.n - x.n || x.name.localeCompare(y.name)); };
        const kinds = svc.store.credentialKinds(tenant), of = (id: string) => kinds.get(id), bio = (id: string) => ['face', 'fingerprint', 'iris'].some(k => of(id)?.has(k));
        const noMethod = active.filter(x => !of(x.id)?.size), cat: Record<string, string> = { permanent: 'Permanent', permanent_pt: 'Permanent part time', part_time: 'Part time', casual: 'Casual', seasonal: 'Seasonal' };
        const items = has('compliance') ? staff.filter(x => x.permits?.length).map(x => ({ x, it: svc.compliance.of(tenant, x as any, now) })) : [];
        const ending = active.filter(x => x.expiresAt && Date.parse(x.expiresAt) > now && Date.parse(x.expiresAt) <= now + 30 * DAYMS).sort((x, y) => x.expiresAt! < y.expiresAt! ? -1 : 1), starting = staff.filter(x => x.activeFrom && Date.parse(x.activeFrom) > now).sort((x, y) => x.activeFrom! < y.activeFrom! ? -1 : 1);
        const away = staff.filter(x => (x.suspensions ?? []).some(sp => sp.from <= today && sp.to >= today)), awaySoon = staff.filter(x => (x.suspensions ?? []).some(sp => sp.from > today && sp.from <= plus(14)));
        const missing = (f: (x: typeof active[number]) => boolean) => active.filter(f).length;
        return send(200, { at: new Date(now).toISOString(), total: all.length, deletedKept: kept,
          kinds: { employee: all.filter(x => x.kind === 'employee').length, contractor: all.filter(x => x.kind === 'contractor').length, visitor: all.filter(x => x.kind === 'visitor').length },
          status: { active: staff.filter(x => x.status === 'active').length, suspended: staff.filter(x => x.status === 'suspended').length, inactive: staff.filter(x => x.status === 'inactive').length, blocked: all.filter(x => x.status === 'blacklist').length, auto: staff.filter(x => x.status === 'suspended' && x.autoSuspended?.kind === 'inactive').length },
          departments: count(active, x => x.department), branches: count(active, x => x.branch), companies: count(all.filter(x => x.kind === 'contractor' && x.status === 'active'), x => x.company).slice(0, 6), noDepartment: missing(x => !x.department?.trim()),
          methods: { people: active.length, face: active.filter(x => of(x.id)?.has('face')).length, fingerprint: active.filter(x => of(x.id)?.has('fingerprint')).length, card: active.filter(x => of(x.id)?.has('card')).length, pin: active.filter(x => of(x.id)?.has('pin')).length, cardOnly: active.filter(x => of(x.id)?.has('card') && !bio(x.id)).length, none: noMethod.length, noneNames: noMethod.slice(0, 4).map(name) },
          access: has('access') ? { withProfile: active.filter(x => x.profileId).length, groupsOnly: active.filter(x => !x.profileId && x.accessGroupIds?.length).length, none: active.filter(x => !x.profileId && !x.accessGroupIds?.length).length } : undefined,
          tna: opts.tna && has('tna') ? { on: active.filter(x => x.tna).length, off: active.filter(x => !x.tna).length, noShift: active.filter(x => x.tna && !x.shiftId).length, categories: count(active.filter(x => x.tna), x => cat[x.empCategory ?? ''] ?? (x.empCategory ? x.empCategory : undefined)) } : undefined,
          items: has('compliance') ? { people: items.length, expired: items.filter(i => i.it.some(z => z.status === 'expired')).length, due: items.filter(i => !i.it.some(z => z.status === 'expired') && i.it.some(z => z.status === 'due')).length, ok: items.filter(i => i.it.every(z => z.status !== 'expired' && z.status !== 'due')).length } : undefined,
          coming: { ending: ending.length, endingNext: ending.slice(0, 3).map(x => ({ name: name(x), date: dayOf(x.expiresAt!) })), starting: starting.length, startingNext: starting.slice(0, 3).map(x => ({ name: name(x), date: dayOf(x.activeFrom!) })), away: away.length, awaySoon: awaySoon.length },
          records: { people: active.length, noEmail: missing(x => !x.email?.trim()), noPhone: missing(x => !x.phone?.trim()), noEmployeeNo: missing(x => x.kind === 'employee' && !x.employeeNo?.trim()), noPhoto: missing(x => !x.photoAt), noDepartment: missing(x => !x.department?.trim()) },
          hosts: has('visitors') ? { hosts: active.filter(x => x.canHost).length, noEmail: active.filter(x => x.canHost && !x.email?.trim()).length } : undefined });
      }
      if (a === 'people' && !b && m === 'GET') { const now = Date.now(); return send(200, svc.listPeople(tenant, { maskSensitive: !!me.supplier || !roleAtLeast(me.role, 'operator') || (!!me.access && !me.access.people?.includes('v')) }).filter(p => !scope || scope.hasPerson(p.id))
        .map(p => { if (!p.permits?.length) return p; const it = svc.compliance.of(tenant, p as any, now); return { ...p, items: it.map(({ personId: _x, ...i }) => i), itemsDue: it.filter(i => i.status === 'due').length, itemsExpired: it.filter(i => i.status === 'expired').length, itemsRefuse: !!svc.compliance.blockedBy(tenant, p as any, now) }; })); }
      if (a === 'people' && !b && m === 'POST') {
        for (const k of ['firstName', 'lastName']) if (typeof body[k] !== 'string' || !body[k].trim()) throw new HttpError(400, `${k} required`);
        if (scope) {                                                   // a new person must land inside the role's areas, and nowhere else
          const ids: string[] = Array.isArray(body.accessGroupIds) ? body.accessGroupIds : [];
          if (!ids.length) throw new HttpError(400, 'Give the person at least one access group, so they belong to your areas.');
          scopedGroups(scope, [], ids);
        }
        if (body.apbExempt === true) mustMay('apbExempt');
        const { idHash: _h, ...made } = svc.savePerson(tenant, personFields(body) as any, actor, { enforceRequired: true });
        return send(201, made);
      }
      if (a === 'people' && b && !c && m === 'PATCH') {
        const cur = svc.store.getPerson(tenant, b);
        if (!cur) throw new HttpError(404, 'person not found');
        const fields = personFields(body);
        if (fields.accessGroupIds) { const now = new Set(cur.accessGroupIds), own = new Set(cur.ownGroupIds ?? cur.accessGroupIds), next = fields.accessGroupIds as string[], same = (s: Set<string>) => s.size === next.length && next.every(g => s.has(g)); if (!same(now) && !same(own)) notOwnAccess(b); }
        if (fields.expiresAt !== undefined && fields.expiresAt !== (cur.expiresAt ?? '') && fields.expiresAt !== cur.expiresAt) notOwnAccess(b);
        if (opts.lifecycle && fields.status === 'active' && cur.status !== 'active') { const on = opts.lifecycle.currentPeriod(tenant, cur); if (on) throw new HttpError(409, `${cur.firstName} ${cur.lastName} is on a planned suspension until ${on.to}. Remove that suspension to bring them back early.`); }
        if (fields.apbExempt !== undefined && !!fields.apbExempt !== !!cur.apbExempt) mustMay('apbExempt'); // only a change needs the right: saving the form as it was does not
        if (scope && fields.accessGroupIds) {
          // groups for other areas are not shown to this role, so the screen cannot send them back: keep them as they are
          const hidden = cur.accessGroupIds.filter(id => { const g = scope.group(id); return !g || !scope.touches(g); });
          fields.accessGroupIds = [...new Set([...(fields.accessGroupIds as string[]), ...hidden])];
          scopedGroups(scope, cur.accessGroupIds, fields.accessGroupIds as string[]);
        }
        // a quick change of status or T&A link must not be blocked because an old record lacks a newly compulsory field
        const detailEdit = Object.keys(fields).some(k => !['status', 'tna', 'shiftId', 'accessGroupIds'].includes(k));
        const { idHash: _h, ...saved } = svc.savePerson(tenant, { ...cur, ...fields }, actor, { enforceRequired: detailEdit });
        return send(200, saved);
      }
      if (a === 'settings' && b === 'deleted-people' && m === 'GET') return send(200, svc.deletedPolicy(tenant));
      if (a === 'settings' && b === 'deleted-people' && m === 'POST') { need('admin'); return send(200, svc.setDeletedPolicy(tenant, body, actor)); }
      if (a === 'people' && b && c === 'block' && m === 'POST') { const { idHash: _h, ...p } = svc.blockPerson(tenant, b, body.reason, actor); return send(200, p); }
      if (a === 'people' && b && c === 'unblock' && m === 'POST') { need('admin'); const { idHash: _h, ...p } = svc.unblockPerson(tenant, b, actor); return send(200, p); }
      if (a === 'people' && b && c === 'restore' && m === 'POST') { const { idHash: _h, ...p } = svc.restorePerson(tenant, b, actor); return send(200, p); }
      if (a === 'people' && b && !c && m === 'DELETE') {
        if (scope) { const cur = svc.store.getPerson(tenant, b); if (cur && !cur.accessGroupIds.every(id => { const g = scope.group(id); return !g || scope.assignable(g); })) throw new HttpError(403, 'This person also has access outside your areas. Take away their access groups for your areas instead, or ask an admin to delete them.'); }
        // kept on record where the client has chosen that and the licence includes it; a person who is already deleted, a visitor, or ?permanent=1 from an admin, goes for good
        const cur = svc.store.getPerson(tenant, b), policy = svc.deletedPolicy(tenant), keeps = policy.keepRecords && (!lic || lic.has(tenant, 'keeprecords'));
        if (cur && keeps && cur.status !== 'deleted' && cur.kind !== 'visitor' && url.searchParams.get('permanent') !== '1') { svc.archivePerson(tenant, b, policy.bioDays, actor); return send(200, { ok: true, kept: true }); }
        if (cur && keeps && cur.kind !== 'visitor') need('admin');     // removing a record for good, where records are kept, is for admins
        svc.deletePerson(tenant, b, actor); return send(200, { ok: true, kept: false });
      }
      if (opts.alerts && (a === 'alerts' || (a === 'settings' && b === 'email'))) {
        need('admin'); // mail settings and recipient lists are an admin matter, to read as well as to change
        const al = opts.alerts;
        if (a === 'settings' && !c && m === 'GET') return send(200, al.publicMailSettings(tenant));
        if (a === 'settings' && !c && m === 'POST') return send(200, al.setMailSettings(tenant, body, actor));
        if (a === 'settings' && c === 'test' && m === 'POST') return send(200, await al.testMail(tenant, body.to, actor));
        if (a === 'alerts' && !b && m === 'GET') return send(200, { rules: al.rules(tenant), triggers: Object.fromEntries(Object.entries(TRIGGERS).map(([k, v]) => [k, { label: v.label, subject: v.subject, body: v.body, filters: v.filters }])) });
        if (a === 'alerts' && !b && m === 'POST') return send(200, al.saveRule(tenant, body, actor));
        if (a === 'alerts' && b === 'log' && m === 'GET') return send(200, svc.store.emailLog(tenant));
        if (a === 'alerts' && b && !c && m === 'DELETE') { al.deleteRule(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'settings' && b === 'people' && m === 'GET') return send(200, { ...getPeopleSettings(svc.store, tenant), requirable: REQUIRABLE });
      if (a === 'settings' && b === 'people' && m === 'POST') { need('admin'); return send(200, { ...setPeopleSettings(svc.store, tenant, body, actor), requirable: REQUIRABLE }); }
      if (a === 'people' && b === 'import' && !c && m === 'POST') {
        need('admin');
        if (typeof body.csv !== 'string' || !body.csv.trim()) throw new HttpError(400, 'csv required');
        return send(200, importPeople(svc, tenant, body.csv, { dryRun: body.dryRun !== false, updateExisting: body.updateExisting === true, noMessaging: !!lic && !lic.has(tenant, 'messaging') }, actor));
      }
      if (a === 'people' && b && c === 'apb' && opts.areas) {
        if (!svc.store.getPerson(tenant, b)) throw new HttpError(404, 'person not found');
        const mine = (rows: { areaId: string }[]) => rows.filter(x => !scope || scope.areaIds.has(x.areaId));
        if (m === 'GET') return send(200, mine(opts.areas.statusOf(tenant, b)));
        if (m === 'POST') { mustMay('apbStatus'); if (scope && !scope.areaIds.has(String(body.areaId))) throw new HttpError(404, 'area not found'); return send(200, opts.areas.setStatus(tenant, b, String(body.areaId ?? ''), body.status, actor)); }
      }
      if (a === 'people' && b && c === 'pin' && m === 'POST') return send(201, svc.newPin(tenant, b, actor));
      if (a === 'people' && b && c === 'pin' && m === 'DELETE') return send(200, svc.removePin(tenant, b, actor));
      if (a === 'people' && b && c === 'face-capture' && m === 'POST') {
        if (typeof body.deviceId !== 'string' || !body.deviceId) throw new HttpError(400, 'deviceId required');
        return send(202, await svc.startFaceCapture(tenant, b, body.deviceId, actor));
      }
      if (a === 'people' && b && c === 'face-capture' && m === 'GET') { need('operator'); return send(200, await svc.faceCaptureStatus(tenant, b, url.searchParams.get('deviceId') ?? '', actor)); }
      if (a === 'people' && b && c === 'photo' && !d) {                // the photo on the person's record
        if (scope && !scope.hasPerson(b)) throw new HttpError(404, 'person not found');
        if (m === 'GET') { const ph = svc.getPhoto(tenant, b); return send(200, { photo: ph ?? null, photoAt: svc.store.getPerson(tenant, b)?.photoAt ?? null }); }
        if (m === 'POST') return send(200, svc.setPhoto(tenant, b, body.photo, actor));
        if (m === 'DELETE') { svc.removePhoto(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'people' && b && c === 'credentials' && !d && m === 'POST') {
        if (body.type === 'card' && body.fromSwipe) { // the card is taken from a recorded swipe, so its number is never typed or shown
          const f = body.fromSwipe;
          if (!f || typeof f.deviceId !== 'string' || typeof f.deviceEventId !== 'string') throw new HttpError(400, 'fromSwipe needs deviceId and deviceEventId');
          return send(201, svc.assignScannedCard(tenant, b, f.deviceId, f.deviceEventId, actor));
        }
        const types = ['card', 'pin', 'fingerprint', 'face', 'iris', 'mobile'];
        if (!types.includes(body.type) || typeof body.value !== 'string' || !body.value) throw new HttpError(400, 'type and value required');
        if (body.type === 'face') { // a face credential is a registration photo: base64 JPEG, small enough for a terminal
          const img = Buffer.from(body.value, 'base64');
          if (img.length < 1000 || img[0] !== 0xff || img[1] !== 0xd8 || img[2] !== 0xff) throw new HttpError(400, 'the photo must be a JPEG image');
          if (img.length > 700_000) throw new HttpError(413, 'the photo is too large (700 KB at most)');
          body.value = img.toString('base64'); body.format = 'jpeg';
        }
        const cred = svc.addCredential(tenant, b, { type: body.type, value: body.value, format: typeof body.format === 'string' ? body.format : undefined }, actor);
        return send(201, { id: cred.id, type: cred.type });
      }
      if (opts.lifecycle) {
        const life = opts.lifecycle;
        if (a === 'lifecycle') {
          need('admin');
          const mine = (k: string) => !lic || lic.has(tenant, NOTICE_MODULE[k]);
          const view = () => ({ settings: life.settings(tenant), notices: Object.fromEntries(Object.entries(NOTICES).filter(([k]) => mine(k))), rules: !lic || lic.has(tenant, 'lifecycle'), methods: METHODS, mailReady: life.mailReady?.(tenant) ?? false,
            users: (opts.auth?.listAdmins(tenant) ?? []).map(u => ({ username: u.username, typeLabel: u.typeLabel, email: life.users(tenant).find(x => x.username === u.username)?.email, own: !!u.email })) });
          if (b === 'settings' && m === 'GET') return send(200, view());
          if (b === 'settings' && m === 'POST') { life.setSettings(tenant, body, actor); return send(200, view()); }
          if (b === 'run' && m === 'POST') return send(200, life.sweep(Date.now(), { full: true, tenant }));
        }
        if (a === 'people' && b && c === 'suspensions' && !d && m === 'POST') { const { idHash: _h, ...p } = life.addPeriod(tenant, b, body, actor); return send(201, p); }
        if (a === 'people' && b && c === 'suspensions' && d && m === 'DELETE') { const { idHash: _h, ...p } = life.removePeriod(tenant, b, d, actor); return send(200, p); }
        if (a === 'people' && b && c === 'credentials' && d && e === 'reactivate' && m === 'POST') { life.reactivateCredential(tenant, b, d, actor); return send(200, { ok: true }); }
      }
      if (a === 'people' && b && c === 'credentials' && d && m === 'DELETE') { svc.revokeCredential(tenant, b, d, actor); return send(200, { ok: true }); }

      if (a === 'agents' && opts.hub) {
        need('admin');
        if (!b && m === 'GET') return send(200, svc.store.listAgents(tenant).map(x => ({ ...x, online: opts.hub!.isOnline(x.id) })));
        if (!b && m === 'POST') {
          if (typeof body.site !== 'string' || !body.site.trim()) throw new HttpError(400, 'site required');
          try { const r = opts.hub.createAgent(tenant, body.site.trim(), String(body.name ?? body.site)); svc.store.audit(tenant, actor, 'agent.create', { site: body.site }); return send(201, r); }
          catch (e: any) { throw e.status ? new HttpError(e.status, e.message) : e; }
        }
        if (b && m === 'DELETE') { if (!opts.hub.removeAgent(tenant, b)) throw new HttpError(404, 'agent not found'); svc.store.audit(tenant, actor, 'agent.delete', { id: b }); return send(200, { ok: true }); }
      }
      if (a === 'tna' && opts.tna) {
        const tna = opts.tna, q = (k: string) => url.searchParams.get(k) ?? undefined;
        const wrap = <T,>(f: () => T): T => { try { return f(); } catch (e: any) { throw e instanceof HttpError ? e : e?.status ? new HttpError(e.status, e.message) : e; } };
        const today = new Date(Date.now() + tna.rules(tenant).tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
        const from = q('from') ?? new Date(Date.parse(today) - 6 * 86_400_000).toISOString().slice(0, 10), to = q('to') ?? today;
        const mine = <T extends { personId: string }>(rows: T[]) => scope ? rows.filter(x => scope.hasPerson(x.personId)) : rows;
        const out = (rows: any[]) => {
          if (q('format') !== 'csv') return send(200, { rows });
          svc.store.audit(tenant, actor, 'tna.export', { report: b, from, to, rows: rows.length });
          res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': disposition(named(`tna-${b === 'pay' || b === 'hours' ? b + '-' + c : b === 'notes' ? (c === 'ratings' ? 'ratings' : 'notes') : b}`, REPORT_DEFS['tna.' + b]?.label ?? (b === 'pay' ? `Pay period ${c}` : b === 'hours' ? `Hours by category ${c}` : b === 'notes' ? (c === 'ratings' ? 'Employee rating' : 'Employee notes') : b === 'jobcost' ? 'Job costing' : `Time and attendance ${b}`)) + '.csv'), 'cache-control': 'no-store', ...SECURITY_HEADERS });
          const flat = rows.map(r => { const o: any = { ...r }; if (Array.isArray(o.signs)) o.signs = o.signs.map((x: any) => `${x.level}: ${x.by}`).join('; '); if (Array.isArray(o.notes)) o.notes = o.notes.map((x: any) => `${x.by}: ${x.text}`).join(' | '); return o; });
          const shown = b === 'payroll' || ((b === 'pay' || b === 'hours') && c === 'payroll') ? flat : showTimes(flat, tna.rules(tenant).timeFormat ?? 'minutes');   // a file shows time the way the client chose; the payroll file the way chosen for payroll
          const chosen = b === 'payroll' || ((b === 'pay' || b === 'hours') && c === 'payroll') ? tna.rules(tenant).payrollTimeFormat : tna.rules(tenant).timeFormat, unit = chosen ? TIME_UNIT[chosen] : '';
          return res.end(toCsv(shown, [...new Set(shown.flatMap(r => Object.keys(r)))].concat(shown.length ? [] : ['info']).map(k => ({ key: k, label: unit && /Min$/.test(k) ? `${k.slice(0, -3)} (${unit})` : unit && (b === 'payroll' || ((b === 'pay' || b === 'hours') && c === 'payroll')) && /Hours$/.test(k) ? `${k.slice(0, -5)} (${unit})` : k })) as any));
        };
        if (b === 'dashboard' && m === 'GET') {                             // the WFM dashboard: Time Register and Shift Register at a glance
          const now = Date.now(), DAYMS = 86_400_000, plus = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAYMS).toISOString().slice(0, 10), monday = plus(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7)), from7 = plus(today, -6), only = scope?.personIds;
          const rows = mine(tna.timesheet(tenant, plus(monday, -7) < from7 ? plus(monday, -7) : from7, today, undefined, now)), last7 = rows.filter(r => r.date >= from7), week = rows.filter(r => r.date >= monday), todayRows = rows.filter(r => r.date === today);
          const sum = (l: typeof rows, k: 'normalMin' | 'overtimeMin' | 'sundayMin' | 'holidayMin' | 'workedMin' | 'lateMin' | 'otPlannedMin' | 'otUnplannedMin' | 'otPendingMin') => l.reduce((t, r) => t + ((r as any)[k] ?? 0), 0);
          const days = Array.from({ length: 7 }, (_, i) => plus(from7, i)).map(d => { const l = last7.filter(r => r.date === d); return { date: d, normalMin: sum(l, 'normalMin'), overtimeMin: sum(l, 'overtimeMin'), otherMin: sum(l, 'sundayMin') + sum(l, 'holidayMin'), present: l.filter(r => r.firstIn).length, absent: l.filter(r => r.status === 'absent').length, late: l.filter(r => r.lateMin > 0).length, incomplete: l.filter(r => r.status === 'incomplete').length }; });
          const att = attendanceNow(now), attendance = { date: att.date, scheduled: att.scheduled, ontime: att.ontime, late: att.late, notin: att.notin, later: att.later, leave: att.leave, extra: att.extra, out: att.list.filter(x => x.out).length };
          const hot = wrap(() => tna.hotlist(tenant, from7, today, actor, { own: false }, now, only)), past = last7.filter(r => r.date < today || r.status !== 'future');
          const approve = { toApprove: past.filter(r => !r.approvedAt && r.status !== 'future' && r.status !== 'rest').length, approved: past.filter(r => r.approvedAt).length, sealed: past.filter(r => r.sealedAt).length, incomplete: past.filter(r => r.status === 'incomplete').length, levels: tna.authSettings(tenant).enabled };
          const appr = wrap(() => tna.otApproaching(tenant, today, actor, { own: false }, now, only));
          const overtime = { weekFrom: monday, plannedMin: sum(week, 'otPlannedMin'), unplannedMin: sum(week, 'otUnplannedMin'), pendingMin: sum(week, 'otPendingMin'), totalMin: sum(week, 'otPlannedMin') + sum(week, 'otUnplannedMin'), weeklyHours: appr.weeklyHours, approaching: appr.rows.slice(0, 8).map((x: any) => ({ name: x.name, paidMin: x.paidMin, toGoMin: x.toGoMin, status: x.status })), status: ['Over a limit', 'In overtime', 'Approaching'].map(k => ({ status: k, n: appr.rows.filter((x: any) => x.status === k).length })) };
          const ps = opts.pay?.settings(tenant), periods = ps ? ps.periods.filter(p => p.from <= today && p.to >= today).map(p => ({ name: p.name, group: ps.groups.find(g => g.id === p.groupId)?.name ?? '', from: p.from, to: p.to, daysLeft: Math.round((Date.parse(p.to) - Date.parse(today)) / DAYMS) })) : [];
          const noteRows = opts.notes ? wrap(() => opts.notes!.list(tenant, plus(today, -29), today, {}, only)) : [], ratings = opts.notes && opts.notes.types(tenant).length ? opts.notes.ratings(tenant, only).filter(r => r.rating !== 0) : [];
          const notes = opts.notes && opts.notes.types(tenant).length ? { last30: noteRows.length, documentsOutstanding: noteRows.filter(n => n.documentWanted && !n.documentReceived).length, byType: Object.entries(noteRows.reduce((m: Record<string, number>, n) => { m[n.code] = (m[n.code] ?? 0) + 1; return m; }, {})).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([code, n]) => ({ code, n })), lowest: ratings.slice(0, 5).map(r => ({ name: r.name, rating: r.rating })) } : null;
          const sr = opts.shiftreg, rosterOk = !!sr && (!lic || lic.has(tenant, 'shiftreg')) && !(me.access && 'shiftreg' in me.access && !(me.access as any).shiftreg), keep = scope ? (id: string) => scope.hasPerson(id) : undefined, boss = me.role === 'admin' && !scope && !me.access;
          const rosterOf = (start: string) => { const w: any = sr!.week(tenant, start, keep, boss), awayDays = Object.values(w.away as Record<string, Record<string, unknown>>).reduce((t, o) => t + Object.keys(o).length, 0);
            return { start: w.start, days: w.totals.map((t: any, i: number) => ({ date: t.date, people: t.people, hours: t.hours, open: t.open, short: w.short[i] ?? 0 })), people: w.acks.rostered, acknowledged: w.acks.acknowledged, drafts: w.pending, version: w.version, publishedAt: w.published?.at ?? null, blocks: w.issues.filter((i: any) => i.level === 'block').length, warnings: w.issues.filter((i: any) => i.level === 'warn').length, issues: w.issues.slice(0, 8).map((i: any) => ({ level: i.level, date: i.date, text: i.text })),
              awayDays, categories: w.categories.filter((c: any) => c.people).map((c: any) => ({ name: c.name, people: c.people, rosteredHours: c.rosteredHours, targetHours: c.targetHours, below: c.below })), ...(w.cost ? { cost: { currency: w.cost.currency, total: w.cost.total, budget: w.cost.budget, over: w.cost.over, unpriced: w.cost.unpriced } } : {}) }; };
          return send(200, { at: new Date(now).toISOString(), today, timeFormat: tna.rules(tenant).timeFormat ?? 'hm', people: new Set(last7.map(r => r.personId)).size, attendance, days, hotlist: { people: hot.people, peopleHot: hot.peopleHot, peopleClear: hot.peopleClear, counts: hot.counts, types: hot.types }, approve, overtime, periods, notes, roster: rosterOk ? { thisWeek: rosterOf(monday), nextWeek: rosterOf(plus(monday, 7)) } : null });
        }
        if (b === 'shifts' && !c && m === 'GET') return send(200, tna.shifts(tenant));
        if (b === 'shifts' && !c && m === 'POST') { need('admin'); const { tenantId: _t, ...safe } = body; return send(201, wrap(() => tna.saveShift(tenant, safe, actor))); }
        if (b === 'shifts' && c && m === 'DELETE') { need('admin'); wrap(() => tna.deleteShift(tenant, c, actor)); return send(200, { ok: true }); }
        if (b === 'rules' && m === 'GET') return send(200, tna.rules(tenant));
        if (b === 'rules' && m === 'POST') { need('admin'); return send(200, wrap(() => tna.setRules(tenant, body, actor))); }
        if (b === 'timesheet' && m === 'GET') { const rows = mine(wrap(() => tna.timesheet(tenant, from, to, q('personId'))));
          // the employee notes of each day (sick, AWOL and so on) are shown with it
          if (opts.notes && opts.notes.types(tenant).length) { const by = new Map<string, string[]>(); for (const n of wrap(() => opts.notes!.list(tenant, from, to, q('personId') ? { personId: q('personId')! } : {}, scope?.personIds))) { const k = n.personId + '|' + n.date; by.set(k, [...(by.get(k) ?? []), n.code + (n.text ? ': ' + n.text : '')]); }
            if (by.size) return out(rows.map(r => { const l = by.get(r.personId + '|' + r.date); return l ? { ...r, dayNotes: l.join('; ') } : r; })); }
          return out(rows); }
        if (b === 'zones' && m === 'GET') return send(200, tna.zones(tenant));
        if (b === 'zones' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, wrap(() => tna.setZones(tenant, body, actor))); }
        if (b === 'virtual') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); if (m === 'GET') return send(200, tna.virtualSettings(tenant)); if (m === 'POST') return send(200, wrap(() => tna.setVirtual(tenant, body, actor))); }
        if (b === 'summary' && m === 'GET') return out(mine(wrap(() => tna.summary(tenant, from, to, q('personId')))));
        if (b === 'report' && c && m === 'GET') return out(wrap(() => tna.report(tenant, c, from, to, Date.now(), { only: scope?.personIds })));
        if (b === 'payroll' && m === 'GET') { need('admin'); return out(wrap(() => tna.payroll(tenant, from, to))); }
        if ((b === 'approve' || b === 'unapprove') && m === 'POST') { need('admin'); const only = scope?.personIds; return send(200, wrap(() => b === 'approve' ? tna.approve(tenant, { from: String(body?.from ?? from), to: String(body?.to ?? to), personIds: body?.personIds }, actor, Date.now(), only) : tna.unapprove(tenant, { from: String(body?.from ?? from), to: String(body?.to ?? to), personIds: body?.personIds }, actor, only))); }
        if (b === 'hotlist' && m === 'GET') { const r = wrap(() => tna.hotlist(tenant, from, to, actor, { own: q('own') !== '0', type: q('type'), personId: q('personId') }, Date.now(), scope?.personIds));
          return q('format') === 'csv' ? out(r.rows.map((x: any) => ({ date: x.date, name: x.name, employeeNo: x.employeeNo, department: x.department, group: x.group, shift: x.shift, firstIn: x.firstIn ?? '', lastOut: x.lastOut ?? '', scheduledMin: x.scheduledMin, workedMin: x.workedMin, issues: x.issues.map((i: any) => i.label + (i.minutes ? ` (${showTime(i.minutes, tna.rules(tenant).timeFormat ?? 'minutes')}${tna.rules(tenant).timeFormat ? '' : ' min'})` : '')).join('; ') }))) : send(200, r); }
        if (b === 'overtime') {                                         // overtime: authorisation before or after the work, limits, and who is approaching them
          const full = me.role === 'admin' && !me.access, only = scope?.personIds, fmtT = tna.rules(tenant).timeFormat ?? 'hm', t = (n?: number) => n === undefined ? '' : showTime(n, fmtT), date = /^\d{4}-\d{2}-\d{2}$/.test(q('date') ?? '') ? q('date')! : to;
          if (c === 'settings' && m === 'GET') { need('admin'); return send(200, { ...tna.otSettings(tenant), groups: tna.authSettings(tenant).groups.map(g => ({ id: g.id, name: g.name })) }); }
          if (c === 'settings' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, wrap(() => tna.setOtSettings(tenant, body, actor))); }
          if (c === 'authorise' && m === 'POST') { if (me.supplier) throw new HttpError(403, 'not available while looking into a client account'); return send(200, wrap(() => tna.authoriseOvertime(tenant, body ?? {}, actor, full, Date.now(), only))); }
          if (c === 'limits' && m === 'GET') { const rows = wrap(() => tna.otLimitRows(tenant, date, Date.now(), only)).map(({ who, over, kindOver, id, ...r }) => r);
            return q('format') === 'csv' ? out(rows.map(r => ({ limit: r.limit, period: r.period, people: r.people, planned: t(r.plannedMin), plannedLimit: t(r.plannedLimitMin), unplanned: t(r.unplannedMin), unplannedLimit: t(r.unplannedLimitMin), notAuthorised: t(r.pendingMin), percent: r.percent, status: r.status }))) : send(200, { date, timeFormat: fmtT, rows }); }
          if (c === 'approaching' && m === 'GET') { const r = wrap(() => tna.otApproaching(tenant, date, actor, { own: q('own') !== '0', all: q('all') === '1' }, Date.now(), only));
            return q('format') === 'csv' ? out(r.rows.map((x: any) => ({ name: x.name, employeeNo: x.employeeNo, week: `${x.weekFrom} to ${x.weekTo}`, paid: t(x.paidMin), normalWeek: t(x.weeklyMin), toGoBeforeOvertime: t(x.toGoMin), plannedOvertime: t(x.plannedMin), unplannedOvertime: t(x.unplannedMin), notAuthorised: t(x.pendingMin), authorisedAhead: t(x.authorisedAheadMin), tightestLimit: x.tightestLimit, limitPercent: x.limitPercent, status: x.status }))) : send(200, { ...r, timeFormat: fmtT }); }
        }
        if (b === 'auth') {                                             // authorisation in levels: the users named for a level sign it, whatever their user type
          const full = me.role === 'admin' && !me.access, only = scope?.personIds, per = { from: String(body?.from ?? from), to: String(body?.to ?? to), personIds: body?.personIds };
          if (c === 'settings' && m === 'GET') { need('admin'); return send(200, tna.authSettings(tenant)); }
          if (c === 'settings' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, wrap(() => tna.setAuthSettings(tenant, body, actor))); }
          if (c === 'status' && m === 'GET') return send(200, wrap(() => tna.authStatus(tenant, from, to, actor, full, Date.now(), only)));
          if (m === 'POST' && me.supplier) throw new HttpError(403, 'not available while looking into a client account');
          if (c === 'sign' && m === 'POST') return send(200, wrap(() => tna.sign(tenant, { ...per, all: body?.all === true }, actor, full, Date.now(), only)));
          if (c === 'return' && m === 'POST') return send(200, wrap(() => tna.sendBack(tenant, { ...per, reason: body?.reason }, actor, full, only)));
          if (c === 'note' && m === 'POST') return send(200, wrap(() => tna.addNote(tenant, body ?? {}, actor, full, Date.now(), only)));
        }
        if (b === 'pay' && opts.pay) {                                      // pay groups, pay periods, and the period's summary and payroll file
          const pay = opts.pay, view = () => ({ ...pay.settings(tenant), membership: pay.membership(tenant) });
          if (!c && m === 'GET') return send(200, view());
          if (c === 'groups' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); wrap(() => pay.setGroups(tenant, body, actor)); return send(200, view()); }
          if (c === 'generate' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); wrap(() => pay.generate(tenant, body, actor)); return send(200, view()); }
          if (c === 'remove' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); wrap(() => pay.removePeriod(tenant, String(body?.id ?? ''), actor)); return send(200, view()); }
          if (c === 'summary' && m === 'GET') { const r = wrap(() => pay.summary(tenant, String(q('period') ?? ''), Date.now(), scope?.personIds)); return q('format') === 'csv' ? out(r.rows) : send(200, r); }
          if (c === 'payroll' && m === 'GET') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return out(wrap(() => pay.payroll(tenant, String(q('period') ?? '')))); }
        }
        if (b === 'hours' && opts.hours) {                                  // hour categories, what time goes to which, hours added by hand, and the totals
          const hrs = opts.hours, only = scope?.personIds, flatT = (rows: any[]) => rows.map(({ personId: _p, categoryId: _c, ...r }) => r);
          if (!c && m === 'GET') return send(200, hrs.settings(tenant));
          if (c === 'categories' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, wrap(() => hrs.setCategories(tenant, body, actor))); }
          if (c === 'allocation' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, wrap(() => hrs.setAllocation(tenant, body, actor))); }
          if (c === 'entries' && m === 'GET') return send(200, { rows: wrap(() => hrs.entries(tenant, from, to, q('personId'), only)) });
          if (c === 'entries' && m === 'POST') { need('admin'); return send(200, wrap(() => hrs.addEntries(tenant, body ?? {}, actor, Date.now(), only))); }
          if (c === 'remove' && m === 'POST') { need('admin'); return send(200, wrap(() => hrs.removeEntries(tenant, body ?? {}, actor, only))); }
          if (c === 'totals' && m === 'GET') { const per = q('period'); if (per) { const r = wrap(() => hrs.periodTotals(tenant, per, Date.now(), only)); return q('format') === 'csv' ? out(flatT(r.rows)) : send(200, r); } const rows = wrap(() => hrs.totals(tenant, from, to, { only })); return q('format') === 'csv' ? out(flatT(rows)) : send(200, { rows }); }
          if (c === 'payroll' && m === 'GET' && opts.pay) { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); const per = String(q('period') ?? ''); wrap(() => opts.pay!.payroll(tenant, per));   // refused on the same grounds as the period's payroll export
            const r = wrap(() => hrs.periodTotals(tenant, per)), pf = tna.rules(tenant).payrollTimeFormat ?? 'decimal';
            return out(r.rows.map(x => ({ payGroup: r.group.name, payPeriod: r.period.name, from: r.period.from, to: r.period.to, employeeNo: x.employeeNo, name: x.name, code: x.code, category: x.category, payrollCode: x.payrollCode, rate: x.rate, hours: showTime(x.totalMin, pf) }))); }
        }
        if (b === 'notes' && opts.notes) {                                  // employee notes, note types and the rating
          const nt = opts.notes, only = scope?.personIds, plain = (rows: any[]) => rows.map(({ id: _i, personId: _p, ...r }) => r);
          if (c === 'types' && m === 'GET') return send(200, { types: nt.types(tenant) });
          if (c === 'types' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, { types: wrap(() => nt.setTypes(tenant, body, actor)) }); }
          if (!c && m === 'GET') { const rows = wrap(() => nt.list(tenant, from, to, { personId: q('personId'), typeId: q('typeId') }, only)); return q('format') === 'csv' ? out(plain(rows)) : send(200, { rows }); }
          if (!c && m === 'POST') return send(200, wrap(() => nt.add(tenant, body ?? {}, actor, Date.now(), only)));
          if (c === 'document' && m === 'POST') return send(200, wrap(() => nt.setDocument(tenant, body ?? {}, actor, only)));
          if (c === 'remove' && m === 'POST') { need('admin'); return send(200, wrap(() => nt.remove(tenant, body ?? {}, actor, only))); }
          if (c === 'ratings' && m === 'GET') { const rows = wrap(() => nt.ratings(tenant, only)); return q('format') === 'csv' ? out(rows.map(({ personId: _p, ...r }) => r)) : send(200, { rows }); }
          if (c === 'reset' && m === 'POST') { need('admin'); return send(200, wrap(() => nt.reset(tenant, body ?? {}, actor, Date.now(), only))); }
        }
        if (b === 'recognise' && opts.recognise) {                          // automatic shift recognition: profiles and their rules
          if (m === 'GET') { need('admin'); return send(200, opts.recognise.settings(tenant)); }
          if (m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, wrap(() => opts.recognise!.set(tenant, body, actor))); }
        }
        if (b === 'payformats' && opts.payformats) {                        // the payroll file formats of the legacy Time Register
          need('admin'); if (scope) throw new HttpError(403, 'forbidden'); const pf = opts.payformats, view = () => ({ settings: pf.settings(tenant), formats: Object.entries(FORMATS).map(([id, f]) => ({ id, ...f })), columns: COLUMNS.map(c => ({ id: c, name: COLUMN_NAMES[c] })) });
          if (!c && m === 'GET') return send(200, view());
          if (!c && m === 'POST') { wrap(() => pf.set(tenant, body, actor)); return send(200, view()); }
          if (c === 'file' && m === 'GET') return send(200, wrap(() => pf.file(tenant, String(q('format') ?? ''), String(q('period') ?? ''), actor, Date.now(), { week: q('week') ?? undefined })));
        }
        if (b === 'payscripts' && opts.payscripts) {                         // the client's own pay rate rules: formulas that send a day's hours to a category
          const ps = opts.payscripts;
          if (!c && m === 'GET') return send(200, { ...ps.settings(tenant), reference: ps.reference(tenant), canEdit: me.role === 'admin' && !me.readOnly });
          if (!c && m === 'POST') { need('admin'); return send(200, wrap(() => ps.set(tenant, body ?? {}, actor))); }
          if (c === 'check' && m === 'POST') return send(200, ps.check(body ?? {}));
          if (c === 'try' && m === 'POST') { if (scope && !scope.hasPerson(String(body?.personId ?? ''))) throw new HttpError(404, 'no such person'); return send(200, wrap(() => ps.tryOut(tenant, body ?? {}))); }
        }
        if (b === 'personrules' && opts.personRules) {                       // time rules for one person where they differ from everyone else's
          const pr = opts.personRules;
          if (!c && m === 'GET') { const pid = q('personId'); if (pid) { if (scope && !scope.hasPerson(pid)) throw new HttpError(404, 'no such person'); return send(200, { rule: pr.of(tenant, pid) }); } return send(200, { rows: pr.list(tenant, scope?.personIds) }); }
          if (!c && m === 'POST') { need('admin'); const ids: string[] = Array.isArray(body?.personIds) ? body.personIds : [body?.personId]; if (scope && ids.some(id => !scope.hasPerson(String(id)))) throw new HttpError(404, 'no such person'); return send(200, wrap(() => pr.set(tenant, body ?? {}, actor))); }
        }
        if (b === 'jobcost' && opts.jobcost) {                               // job costing: activities, projects, and what each day's hours were for
          const jc = opts.jobcost, only = scope?.personIds;
          const view = () => { const s2 = jc.settings(tenant); return me.role === 'admin' && !scope ? { ...s2, devices: svc.store.listDevices(tenant).map(d => ({ id: d.id, name: d.name })).sort((x, y) => x.name.localeCompare(y.name)) } : { enabled: s2.enabled, activities: s2.activities }; };
          if (!c && m === 'GET') return send(200, view());
          if (!c && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); wrap(() => jc.set(tenant, body, actor)); return send(200, view()); }
          if (c === 'day') { const pid = String(q('personId') ?? body?.personId ?? ''); if (scope && !scope.hasPerson(pid)) throw new HttpError(404, 'no such person');
            if (m === 'GET') { const date = String(q('date') ?? today), d = wrap(() => jc.days(tenant, date, date, { only: new Set([pid]) }))[0] ?? null; return send(200, { date, usualActivityId: jc.usual(tenant)[pid] ?? '', day: d, byHand: jc.byHand(tenant, date, date, pid)[0] ?? null }); }
            if (m === 'POST') { need('admin'); return send(200, wrap(() => jc.setDays(tenant, body ?? {}, actor))); } }
          if (c === 'usual' && m === 'POST') { need('admin'); const pid = String(body?.personId ?? ''); if (scope && !scope.hasPerson(pid)) throw new HttpError(404, 'no such person'); wrap(() => jc.setUsual(tenant, pid, String(body?.activityId ?? ''), actor)); return send(200, { ok: true }); }
          if (c === 'report' && m === 'GET') {
            const period = q('period'), from = String(q('from') ?? today), to = String(q('to') ?? from), by = String(q('by') ?? 'person'), rows = wrap(() => period ? jc.periodCost(tenant, period, Date.now(), only).rows : jc.cost(tenant, from, to, { only }));
            const key = (r: typeof rows[number]) => by === 'activity' ? r.activityId : by === 'project' ? r.project : r.personId + '|' + r.activityId + '|' + r.project, grouped = new Map<string, any>();
            for (const r of rows) { let g = grouped.get(key(r)); if (!g) { g = { ...(by === 'person' ? { employeeNo: r.employeeNo, name: r.name } : {}), ...(by !== 'project' ? { activityCode: r.activityCode, activity: r.activity || '(no activity)', jobReference: r.jobReference } : {}), ...(by !== 'activity' ? { project: r.project || (by === 'project' ? '(no project)' : '') } : {}), people: new Set<string>(), days: 0, ...Object.fromEntries(COST_COLUMNS.map(k => [k + 'Min', 0])), notInAColumnMin: 0, totalMin: 0 }; grouped.set(key(r), g); }
              g.people.add(r.personId); g.days += r.days; for (const k of COST_COLUMNS) g[k + 'Min'] += r.col[k]; g.notInAColumnMin += r.leftMin; g.totalMin += r.totalMin; }
            const list = [...grouped.values()].map(g => { const { people, ...rest } = g; return by === 'person' ? rest : { ...rest, people: people.size }; });
            if (by !== 'person') list.sort((x, y) => y.totalMin - x.totalMin);
            return out(list);
          }
        }
        if (b === 'clockings') {                                             // the clockings of one person's day, and changing them by hand
          const pid = String(q('personId') ?? body?.personId ?? ''); if (scope && !scope.hasPerson(pid)) throw new HttpError(404, 'no such person');
          if (!c && m === 'GET') return send(200, wrap(() => tna.clockings(tenant, pid, String(q('date') ?? today))));
          if (!c && m === 'POST') { need('admin'); return send(200, wrap(() => tna.addClocking(tenant, body ?? {}, actor))); }
          if (c === 'set' && m === 'POST') { need('admin'); return send(200, wrap(() => tna.setClocking(tenant, body ?? {}, actor))); }
        }
        if (b === 'adjust' && m === 'POST') { need('admin'); return send(200, wrap(() => tna.adjust(tenant, body, actor))); }
        if (b === 'adjust' && m === 'DELETE') { need('admin'); wrap(() => tna.removeAdjustment(tenant, String(q('personId') ?? ''), String(q('date') ?? ''), actor)); return send(200, { ok: true }); }
      }
      if (a === 'shiftreg' && opts.shiftreg) {                           // the roster: drafted by an operator, published by an administrator
        const sr = opts.shiftreg, keep = scope ? (id: string) => scope.hasPerson(id) : undefined, wk = url.searchParams.get('start') ?? new Date(Date.now() + (opts.tna?.rules(tenant).tzOffsetMinutes ?? 120) * 60_000).toISOString().slice(0, 10);
        const boss = me.role === 'admin' && !scope && !me.access;   // pay rates and cost are for full administrators only
        if (b === 'week' && m === 'GET') return send(200, { ...sr.week(tenant, wk, keep, boss), canEdit: me.role !== 'viewer', canPublish: me.role === 'admin' && !scope, canPay: boss });
        if (b === 'pay' && m === 'GET') { if (!boss) throw new HttpError(403, 'forbidden'); return send(200, sr.pay(tenant)); }
        if (b === 'pay' && m === 'POST') { if (!boss) throw new HttpError(403, 'forbidden'); return send(200, sr.setPay(tenant, body, actor)); }
        if (b === 'demand' && !c && m === 'GET') return send(200, sr.demand(tenant));
        if (b === 'demand' && !c && m === 'POST') { need('admin'); return send(200, sr.setDemand(tenant, body, actor)); }
        if (b === 'demand' && c === 'open' && m === 'POST') { if (scope) throw new HttpError(403, 'adding open shifts is for a user who sees every person'); return send(200, sr.openFromDemand(tenant, body?.start, actor)); }
        if (b === 'fairness' && m === 'GET') return send(200, sr.fairness(tenant, wk, url.searchParams.get('weeks') ?? 4, keep));
        if (b === 'history' && m === 'GET') return send(200, sr.history(tenant, wk));
        if (b === 'assign' && m === 'POST') return send(200, sr.assign(tenant, body, actor, keep));
        if (b === 'remove' && m === 'POST') return send(200, sr.remove(tenant, body, actor, keep));
        if (b === 'copy' && m === 'POST') return send(200, sr.copy(tenant, body?.start, actor, keep));
        if (b === 'selfservice' && opts.me) { const ms = opts.me;
          if (!c && m === 'GET') return send(200, { ...ms.settings(tenant), tenant, requests: ms.requests(tenant, keep) });
          if (!c && m === 'POST') { need('admin'); return send(200, ms.setSettings(tenant, body, actor)); }
          if (c === 'decide' && m === 'POST') return send(200, await ms.decide(tenant, body, actor, keep)); }
        if (b === 'person' && c && m === 'GET') return send(200, sr.person(tenant, c, keep));
        if (b === 'availability' && m === 'POST') return send(200, sr.setAvailability(tenant, body, actor, keep));
        if (b === 'timeoff' && !c && m === 'POST') return send(200, sr.addTimeOff(tenant, body, actor, keep));
        if (b === 'timeoff' && c === 'remove' && m === 'POST') return send(200, sr.removeTimeOff(tenant, body?.id, actor, keep));
        if (b === 'access' && m === 'GET') return send(200, { ...sr.accessLink(tenant), profiles: svc.listProfiles(tenant).map(p => ({ id: p.id, name: p.name })), branches: [...new Set(svc.store.listPeople(tenant).filter(p => p.tna && p.status !== 'deleted' && p.branch).map(p => p.branch as string))].sort() });
        if (b === 'grants' && m === 'GET') return send(200, sr.grantList(tenant, wk, keep));
        if (b === 'extend' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'forbidden'); return send(200, sr.extend(tenant, body, actor)); }
        if (b === 'access' && m === 'POST') { need('admin'); return send(200, sr.setAccessLink(tenant, body, actor)); }
        if (b === 'patterns' && !c && m === 'GET') return send(200, sr.patterns(tenant));
        if (b === 'patterns' && !c && m === 'POST') { need('admin'); return send(200, sr.savePattern(tenant, body, actor)); }
        if (b === 'patterns' && c === 'remove' && m === 'POST') { need('admin'); return send(200, sr.removePattern(tenant, body?.id, actor)); }
        if (b === 'patterns' && c === 'apply' && m === 'POST') return send(200, sr.applyPattern(tenant, body, actor, keep));
        if (b === 'category' && m === 'POST') return send(200, sr.setCategory(tenant, body, actor, keep));
        if (b === 'fill' && m === 'POST') { if (scope) throw new HttpError(403, 'giving out open shifts is for a user who sees every person'); return send(200, sr.fill(tenant, body?.start, actor)); }
        if (b === 'publish' && m === 'POST') { need('admin'); if (scope) throw new HttpError(403, 'publishing a roster is for a user who sees every person'); return send(200, sr.publish(tenant, body?.start, actor)); }
        if (b === 'settings' && m === 'GET') return send(200, sr.settings(tenant));
        if (b === 'settings' && m === 'POST') { need('admin'); return send(200, sr.setSettings(tenant, body, actor)); }
      }
      if (a === 'dashboard' && !b && m === 'GET' && opts.reports) {
        // One call for the first screen: who is on site, where, recent movement, and whether the system is healthy.
        const now = Date.now(), rp = opts.reports, here = rp.onSite(tenant, now, 16, undefined, scope?.deviceIds).filter(x => !scope?.byPeople || scope.hasPerson(x.personId)), fresh = here.filter(x => !x.stale);
        const count = (k: string) => fresh.filter(x => x.kind === k).length;
        const devices = (await svc.deviceStatuses(tenant)).filter(d => !scope || scope.hasDevice(d.id)), dn = new Map(svc.store.listDevices(tenant).map(d => [d.id, d.name]));
        const pn = new Map(svc.store.listPeople(tenant).map(x => [x.id, `${x.firstName} ${x.lastName}`.trim()]));
        const dayStart = new Date(now - 86_400_000).toISOString(), last24 = svc.store.eventsBetween(tenant, dayStart, new Date(now + 60_000).toISOString()).filter(e => !scope || (scope.hasDevice(e.deviceId) && (!scope.byPeople || (!!e.userId && scope.hasPerson(e.userId)))));
        const show = (e: any) => ({ time: e.time, device: dn.get(e.deviceId) ?? e.deviceId, area: e.areaId ?? '', person: e.userId ? pn.get(e.userId) ?? '(removed person)' : '', direction: e.direction ?? '', type: e.type,
          reason: (e.reason ?? '') + (e.cardNumber ? ` (card ending ${e.cardNumber.slice(-4)})` : '') });
        const recent = last24.slice().sort((x, y) => x.time < y.time ? 1 : -1);
        const visits = (opts.visits ? (opts.visits.list(tenant) as any[]) : []).filter(v => !scope || scope.hasPerson(v.hostPersonId));
        const today = new Date(now).toISOString().slice(0, 10);
        return send(200, {
          at: new Date(now).toISOString(),
          onSite: { total: fresh.length, employee: count('employee'), contractor: count('contractor'), visitor: count('visitor'), stale: here.length - fresh.length },
          areas: (lim => rp.headcount(tenant, now, undefined, scope?.deviceIds).map(x => ({ ...x, limit: lim[x.area]?.maxOccupancy ?? null })))(opts.areas?.rules(tenant) ?? {}),
          people: here.slice(0, 1000).map(({ personId: _p, ...x }) => x),
          movements: recent.filter(e => e.type === 'access_granted' && e.userId && (e.direction === 'in' || e.direction === 'out')).slice(0, 40).map(show),
          refusals: recent.filter(e => e.type === 'access_denied').slice(0, 40).map(show),
          // the day in pictures: movement hour by hour (site time), why people were refused, and the alarms that are open
          hours: (() => { const off = siteOffset(svc.store, tenant), start = Math.floor((now - 23 * 3_600_000 + off * 60_000) / 3_600_000), out = Array.from({ length: 24 }, (_, i) => ({ hour: ((start + i) % 24 + 24) % 24, in: 0, out: 0, refused: 0 }));
            for (const e of last24) { const i = Math.floor((Date.parse(e.time) + off * 60_000) / 3_600_000) - start; if (i < 0 || i > 23) continue; if (e.type === 'access_denied') out[i].refused++; else if (e.type === 'access_granted' && e.direction === 'in') out[i].in++; else if (e.type === 'access_granted' && e.direction === 'out') out[i].out++; }
            return out; })(),
          reasons: (() => { const m2 = new Map<string, number>(); for (const e of last24) if (e.type === 'access_denied') { const r = e.reason || 'refused'; m2.set(r, (m2.get(r) ?? 0) + 1); } return [...m2.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([reason, n]) => ({ reason, n })); })(),
          alarms: opts.alarms && (!lic || lic.has(tenant, 'emap')) ? (() => { const open = opts.alarms!.list(tenant, { open: true, devices: scope?.deviceIds }, 2000), m2 = new Map<string, number>(); for (const x of open) m2.set(x.what, (m2.get(x.what) ?? 0) + 1);
            return { open: open.length, new: open.filter(x => x.status === 'new').length, byType: [...m2.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([what, n]) => ({ what, n })),
              latest: open.sort((x, y) => x.at < y.at ? 1 : -1).slice(0, 8).map(x => ({ at: x.at, what: x.what, device: x.deviceName, status: x.status })) }; })() : null,
          // attendance today: of the people due to work today, who is in, who came late, who has not come
          compliance: !lic || lic.has(tenant, 'compliance') ? (() => { const items = svc.compliance.list(tenant, now).filter(i => (!scope || scope.hasPerson(i.personId)) && i.status !== 'valid'); if (!svc.compliance.types(tenant).length && !items.length) return null;
            const m2 = new Map<string, { due: number; expired: number }>(); for (const i of items) { const x = m2.get(i.type) ?? { due: 0, expired: 0 }; x[i.status as 'due' | 'expired']++; m2.set(i.type, x); }
            return { due: items.filter(i => i.status === 'due').length, expired: items.filter(i => i.status === 'expired').length, refused: new Set(items.filter(i => i.status === 'expired' && i.refuses).map(i => i.personId)).size,
              byType: [...m2.entries()].map(([type, x]) => ({ type, ...x })).sort((x, y) => y.expired + y.due - x.expired - x.due).slice(0, 5),
              list: items.sort((x, y) => x.daysLeft - y.daysLeft).slice(0, 300).map(({ person: p, ...i }) => ({ name: `${p.firstName} ${p.lastName}`.trim(), department: p.department ?? '', type: i.type, expires: i.expires, daysLeft: i.daysLeft, status: i.status, refuses: i.refuses })) }; })() : null,
          attendance: opts.tna && (!lic || lic.has(tenant, 'tna')) ? attendanceNow(now) : null,
          last24: { granted: last24.filter(e => e.type === 'access_granted').length, denied: last24.filter(e => e.type === 'access_denied').length, passback: last24.filter(e => e.type === 'antipassback').length },
          devices: { total: devices.length, online: devices.filter(d => d.online && !(d.issues ?? []).length).length, attention: devices.filter(d => d.online && (d.issues ?? []).length).length, offline: devices.filter(d => !d.online && !d.checking).length, checking: devices.filter(d => d.checking).length,
            problems: devices.filter(d => !d.checking && (!d.online || (d.issues ?? []).length)).map(d => ({ name: d.name, online: d.online, issues: d.issues ?? [] })) },
          sync: { pending: scope ? 0 : svc.store.pending(tenant), notAccepted: svc.store.failing(tenant, 1000).filter(f => !scope || scope.hasDevice(f.deviceId)).length },
          visitors: { expectedToday: visits.filter(v => v.status === 'invited' && String(v.expectedFrom).slice(0, 10) <= today && String(v.expectedTo).slice(0, 10) >= today).length, checkedIn: visits.filter(v => v.status === 'checked_in').length, overstay: visits.filter(v => v.overstay && v.status === 'checked_in').length },
        });
      }
      if (a === 'settings' && b === 'report-structure' && opts.structure) {   // the levels reports are printed by, and the views made of them
        if (m === 'GET') return send(200, { ...opts.structure.get(tenant), all: ST_LEVELS.map(l => ({ key: l, name: LEVEL_NAMES[l], source: LEVEL_SOURCE[l] })), canEdit: me.role === 'admin' && !me.readOnly && !me.access });
        if (m === 'POST') { need('admin'); if (me.access) throw new HttpError(403, 'forbidden'); return send(200, opts.structure.set(tenant, body ?? {}, actor)); }
      }
      if (a === 'reports' && b && opts.reports && (m === 'GET' || b === 'custom')) {
        const q = (k: string) => url.searchParams.get(k) ?? undefined, ctx = { store: svc.store, reports: opts.reports, tna: opts.tna, areas: opts.areas, compliance: svc.compliance, shiftreg: opts.shiftreg };
        const mayRun = () => Object.fromEntries(Object.entries(REPORT_DEFS).filter(([, d]) => (!d.admin || roleAtLeast(me.role, 'admin')) && (d.group !== 'Time and Attendance Reports' || (opts.tna && (!lic || lic.has(tenant, 'tna'))))).filter(([k]) => !k.startsWith('shift.') || (!!opts.shiftreg && !!opts.tna && (!lic || lic.has(tenant, 'shiftreg')))).filter(([k]) => !k.startsWith('apb') || (opts.areas && (!lic || lic.has(tenant, 'apbreports')))).filter(([k]) => k !== 'alarms' || (opts.alarms && (!lic || lic.has(tenant, 'emap')))).filter(([k]) => !k.startsWith('compliance') || !lic || lic.has(tenant, 'compliance')).filter(([k]) => !lic || lic.isPlatform(tenant) || ((k !== 'masterfile' || lic.has(tenant, 'masterfile')) && (k !== 'admin.audit' || lic.has(tenant, 'audit')))));
        // printed by a reporting view: only for a report about people one row at a time
        const byView = (r: any, group: string) => { const v = q('structure'); if (!v || !opts.structure) return r; if (!structurable(group, r.columns)) throw new HttpError(400, 'This report is not about people one row at a time, so it cannot be printed by the reporting structure.'); return opts.structure.arrange(tenant, r, v); };
        if (b === 'options') {                                       // what the Reports screen needs to build its filters
          const structureOn = !lic || lic.isPlatform(tenant) || lic.has(tenant, 'structure');
          const ppl = svc.store.listPeople(tenant).filter(x => !scope || scope.hasPerson(x.id)), uniq = (k: 'department' | 'company' | 'branch') => [...new Map(ppl.map(x => (x[k] ?? '').trim()).filter(Boolean).map(v => [v.toLowerCase(), v] as const).reverse()).values()].sort((x, y) => x.localeCompare(y)); // one entry per name, whatever the capitals
          const reports: any = Object.fromEntries(Object.entries(mayRun()).map(([k, d]: [string, any]) => [k, { ...d, structure: !!opts.structure && structureOn && structurable(d.group, reportColumns(k)) }]));
          const st = structureOn ? opts.structure?.get(tenant) : undefined;
          return send(200, { reports, itemTypes: [...new Set([...svc.compliance.types(tenant).map(t => t.name), ...svc.store.listPeople(tenant).flatMap(p => (p.permits ?? []).map(i => i.type))])].sort(), departments: uniq('department'), companies: uniq('company'), branches: uniq('branch'), periods: PERIODS, weekdays: WEEKDAYS, zoneOffsetMinutes: siteOffset(svc.store, tenant), structure: st ? { views: st.views.map(v => ({ id: v.id, name: v.name, levels: v.levels.map(l => st.levels[l].label) })), defaultView: st.defaultView } : undefined });
        }
        if (b === 'dashboard') {                                     // the Reports dashboard: the most popular reports, how reports are used, and what is sent on a schedule
          if (!opts.reportUse) return send(404, { error: 'not available' });
          const defs = Object.fromEntries(Object.entries(mayRun()).map(([k, d]: [string, any]) => [k, { label: d.label, group: d.group }])), d = opts.reportUse.dashboard(tenant, actor, defs);
          const sched = opts.schedules && roleAtLeast(me.role, 'admin') ? opts.schedules.list(tenant) : undefined;
          return send(200, { ...d, schedules: sched ? { total: sched.length, on: sched.filter(x => x.enabled).length, failed: sched.filter(x => x.enabled && !!x.lastResult && /^(not sent|failed|error)/i.test(x.lastResult)).length,
            next: sched.filter(x => x.enabled && x.nextRunAt).sort((x, y) => x.nextRunAt! < y.nextRunAt! ? -1 : 1).slice(0, 4).map(x => ({ name: x.name, report: defs[x.report]?.label ?? x.report, at: x.nextRunAt, frequency: x.frequency, recipients: x.recipients.length + (x.users?.length ?? 0) })) } : undefined });
        }
        if (b === 'custom') {                                        // the report writer: a customer's own reports, each built on a standard one
          const rw = opts.reportWriter; if (!rw) return send(404, { error: 'not available' });
          if (me.hostPersonId) throw new HttpError(403, 'forbidden');
          const allowed = mayRun(), acct = opts.auth?.listAdmins(tenant).find(u => u.username === actor) as any;
          const viewer = { username: actor, types: [acct?.type ?? (acct?.roleId ? undefined : me.role), acct?.roleId].filter(Boolean) as string[], isAdmin: me.role === 'admin' && !me.readOnly && !me.supplier && !me.access };
          const wrapC = <T,>(f: () => T): T => { try { return f(); } catch (e: any) { throw e instanceof HttpError ? e : e?.status ? new HttpError(e.status, e.message) : e; } };
          const noSupplier = () => { if (me.supplier) throw new HttpError(403, 'This is not available while looking into a client account as the supplier.'); };
          if (!c && m === 'GET') {
            const types = [...Object.entries(TENANT_TYPES).filter(([k]) => k !== 'host').map(([id, t]) => ({ id, label: t.label })), ...listRoles(svc.store, tenant).map(r => ({ id: r.id, label: r.name }))];
            return send(200, { reports: rw.list(tenant, viewer, allowed), catalogue: rw.catalogue(allowed), ops: OPS, fns: FNS, periods: PERIODS, types, users: (opts.auth?.listAdmins(tenant) ?? []).filter((u: any) => !u.personId).map((u: any) => ({ username: u.username })), isAdmin: viewer.isAdmin, me: actor });
          }
          if (!c && m === 'POST') { noSupplier(); return send(200, rw.save(tenant, body ?? {}, viewer, allowed)); }
          if (c === 'draft' && m === 'POST') {
            noSupplier(); const ppl = svc.store.listPeople(tenant).filter(x => !scope || scope.hasPerson(x.id)), uniq = (k: 'department' | 'company' | 'branch') => [...new Set(ppl.map(x => (x[k] ?? '').trim()).filter(Boolean))];
            return send(200, await rw.draft(tenant, body ?? {}, allowed, { departments: uniq('department'), branches: uniq('branch'), companies: uniq('company'), types: Object.entries(TENANT_TYPES).map(([id, t]) => ({ id, label: t.label })) }, actor));
          }
          if (c === 'preview' && m === 'POST') {                     // try a definition before saving it: the first rows only
            const d = rw.check({ ...(body ?? {}), name: (body as any)?.name || 'Preview' }, allowed); if (REPORT_DEFS[d.base]?.admin) need('admin');
            const r = wrapC(() => rw.run(ctx, tenant, d, { from: (body as any)?.from, to: (body as any)?.to }, Date.now(), limit));
            return send(200, { rows: r.rows.slice(0, 50), total: r.rows.length, truncated: r.truncated, columns: r.columns, filters: r.filters });
          }
          if (c && !d && m === 'DELETE') { noSupplier(); return send(200, rw.remove(tenant, c, viewer)); }
          if (c && d === 'run' && m === 'GET') {
            const cr = rw.get(tenant, c, viewer, allowed); if (REPORT_DEFS[cr.base]?.admin) need('admin');
            const r1 = wrapC(() => rw.run(ctx, tenant, cr, { from: q('from'), to: q('to') }, Date.now(), limit)), r = cr.group ? r1 : byView(r1, REPORT_DEFS[cr.base].group), fmt = q('format'), file = named('report', cr.name);
            opts.reportUse?.note(tenant, actor, cr.base, fmt === 'csv' || fmt === 'pdf' || fmt === 'xlsx' ? fmt : 'run');
            if (fmt === 'csv' || fmt === 'pdf' || fmt === 'xlsx') {
              svc.store.audit(tenant, actor, 'report.export', { report: 'custom: ' + cr.name, format: fmt, rows: r.rows.length });
              const rc = withLevelColumns(r), out = fmt === 'xlsx' ? reportXlsx(svc.store, tenant, r) : fmt === 'pdf' ? reportPdf(svc.store, tenant, r) : Buffer.from(toCsv(rc.rows, rc.columns.map(([key, label]) => ({ key, label })) as any));
              res.writeHead(200, { 'content-type': fmt === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : fmt === 'pdf' ? 'application/pdf' : 'text/csv; charset=utf-8', 'content-length': out.length, 'content-disposition': disposition(`${file}.${fmt}`), 'cache-control': 'no-store', ...SECURITY_HEADERS });
              return res.end(out);
            }
            return send(200, { rows: r.rows, truncated: r.truncated, columns: r.columns, filters: r.filters, name: cr.name, structure: r.structure });
          }
          return send(404, { error: 'not found' });
        }
        if (m !== 'GET') return send(404, { error: 'not found' });
        const def = REPORT_DEFS[b]; if (!def) return send(404, { error: 'unknown report' });
        if (def.admin) need('admin');                                // full ID numbers: admins only
        const wrap = <T,>(f: () => T): T => { try { return f(); } catch (e: any) { throw e instanceof HttpError ? e : e?.status ? new HttpError(e.status, e.message) : e; } };
        const r0 = wrap(() => runReport(ctx, tenant, b, { from: q('from'), to: q('to'), days: q('days') === undefined ? undefined : Number(q('days')), userId: q('userId'), deviceId: q('deviceId'), areaId: q('areaId'), groupId: q('groupId'),
          type: q('type'), personKind: q('personKind'), department: q('department'), company: q('company'), branch: q('branch'), itemStatus: q('itemStatus'), itemType: q('itemType') }, Date.now(), limit));
        const r = byView(r0, def.group);
        const fmt = q('format'), file = named(b.replace('.', '-'), r.label);
        opts.reportUse?.note(tenant, actor, b, fmt === 'csv' || fmt === 'pdf' || fmt === 'xlsx' ? fmt : 'run');   // counted for the Reports dashboard: which report, never what was in it
        if (fmt === 'csv' || fmt === 'pdf' || fmt === 'xlsx') {
          svc.store.audit(tenant, actor, 'report.export', { report: b, format: fmt, rows: r.rows.length }); // exports contain personal data: keep a record
          if (fmt === 'xlsx') {
            const x = reportXlsx(svc.store, tenant, r);
            res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-length': x.length, 'content-disposition': disposition(file + '.xlsx'), 'cache-control': 'no-store', ...SECURITY_HEADERS });
            return res.end(x);
          }
          if (fmt === 'pdf') {
            const pdf = reportPdf(svc.store, tenant, r);
            res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdf.length, 'content-disposition': disposition(file + '.pdf'), 'cache-control': 'no-store', ...SECURITY_HEADERS });
            return res.end(pdf);
          }
          res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': disposition(file + '.csv'), 'cache-control': 'no-store', ...SECURITY_HEADERS });
          const rc = withLevelColumns(r); return res.end(toCsv(rc.rows, rc.columns.map(([key, label]) => ({ key, label })) as any));
        }
        return send(200, { rows: r.rows, truncated: r.truncated, columns: r.columns, filters: r.filters, structure: r.structure }); // columns: [key, heading] pairs, in display order
      }
      if (a === 'report-schedules' && opts.schedules) {
        need('admin'); const sc = opts.schedules;                    // recipient lists and what leaves by email: an admin matter
        if (!b && m === 'GET') return send(200, sc.list(tenant));
        if (!b && m === 'POST') return send(200, sc.save(tenant, body, actor));
        if (b && c === 'run' && m === 'POST') return send(200, sc.runNow(tenant, b, actor));
        if (b && !c && m === 'DELETE') { sc.remove(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (opts.visits) {
        const vs = opts.visits;
        const wrap = <T,>(f: () => T): T => { try { return f(); } catch (e: any) { throw e instanceof HttpError ? e : e?.status ? new HttpError(e.status, e.message) : e; } };
        if (a === 'visits' && !b && m === 'GET') return send(200, vs.list(tenant, url.searchParams.get('status') ?? undefined).filter(v => hostOnly ? v.hostPersonId === hostOnly : !scope || scope.hasPerson(v.hostPersonId)));
        if (a === 'visits' && b === 'dashboard' && !c && m === 'GET') {    // the Visitors dashboard: today at reception, the week either side, and the meeting rooms
          const now = Date.now(), off = siteOffset(svc.store, tenant), DAYMS = 86_400_000, dayOf = (iso?: string) => iso ? new Date(Date.parse(iso) + off * 60_000).toISOString().slice(0, 10) : '', today = dayOf(new Date(now).toISOString()), plus = (n: number) => new Date(Date.parse(today) + n * DAYMS).toISOString().slice(0, 10);
          const all = (vs.list(tenant) as Visit[]).filter(v => !scope || scope.hasPerson(v.hostPersonId)), live = all.filter(v => v.status !== 'cancelled'), covers = (v: Visit, d: string) => dayOf(v.expectedFrom) <= d && dayOf(v.expectedTo) >= d;
          const onSite = all.filter(v => v.status === 'checked_in'), dueToday = all.filter(v => v.status === 'invited' && covers(v, today)), late = dueToday.filter(v => Date.parse(v.expectedFrom) < now - 15 * 60_000);
          const days = Array.from({ length: 14 }, (_, i) => plus(i - 7)).map(d => ({ date: d, arrived: all.filter(v => dayOf(v.checkedInAt) === d).length, expected: d >= today ? all.filter(v => v.status === 'invited' && dayOf(v.expectedFrom) === d).length : 0,
            noShow: d < today ? all.filter(v => v.status === 'expired' && !v.checkedInAt && dayOf(v.expectedFrom) === d).length : 0, refused: all.filter(v => v.status === 'denied' && dayOf(v.expectedFrom) === d).length }));
          const top = (key: (v: Visit) => string, list: Visit[]) => { const m2 = new Map<string, number>(); for (const v of list) { const k = key(v); if (k) m2.set(k, (m2.get(k) ?? 0) + 1); } return [...m2.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 5).map(([name, n]) => ({ name, n })); };
          const week = live.filter(v => { const d = dayOf(v.checkedInAt) || dayOf(v.expectedFrom); return d >= plus(-6) && d <= today; }), toCome = all.filter(v => v.status === 'invited' && Date.parse(v.expectedTo) > now);
          const pre = opts.prereg?.settings(tenant).enabled ? { invited: toCome.length, done: toCome.filter(v => v.prereg?.at).length } : null;
          const mr = opts.meetings && (!lic || lic.has(tenant, 'meetings')) && (!lic || lic.has(tenant, 'access')) && !(me.access && 'access' in me.access && !(me.access as any).access) ? opts.meetings : undefined, sch = mr?.schedule(tenant, now);
          const meetings = sch ? (() => { const bookings = sch.rooms.flatMap(r => r.bookings.map(b => ({ ...b, room: r.name }))), todays = bookings.filter(b => dayOf(b.start) === today);
            return { enabled: sch.enabled, rooms: sch.rooms.length, inUse: sch.rooms.filter(r => r.state === 'reserved').length, today: todays.length, pending: todays.filter(b => b.pending).length, readOk: sch.status.ok !== false,
              list: sch.rooms.map(r => ({ name: r.name, state: r.state, until: r.until ?? null })).slice(0, 8), next: bookings.filter(b => !b.pending && Date.parse(b.start) > now).sort((x, y) => x.start.localeCompare(y.start)).slice(0, 4).map(b => ({ start: b.start, end: b.end, room: b.room, title: b.title })) }; })() : null;
          return send(200, { at: new Date(now).toISOString(), today, zoneOffsetMinutes: off,
            now: { expected: dueToday.length, late: late.length, onSite: onSite.length, overstay: onSite.filter(v => v.overstay).length, arrived: all.filter(v => dayOf(v.checkedInAt) === today).length, left: all.filter(v => dayOf(v.checkedOutAt) === today).length, refused: all.filter(v => v.status === 'denied' && dayOf(v.expectedFrom) === today).length,
              visitors: onSite.filter(v => v.kind === 'visitor').length, contractors: onSite.filter(v => v.kind === 'contractor').length },
            next: dueToday.sort((x, y) => x.expectedFrom.localeCompare(y.expectedFrom)).slice(0, 6).map(v => ({ name: v.visitorName, company: v.company ?? '', host: v.hostName, from: v.expectedFrom, late: Date.parse(v.expectedFrom) < now - 15 * 60_000, prereg: !!v.prereg?.at })),
            onSite: onSite.sort((x, y) => (x.checkedInAt ?? '').localeCompare(y.checkedInAt ?? '')).slice(0, 6).map(v => ({ name: v.visitorName, company: v.company ?? '', host: v.hostName, since: v.checkedInAt ?? null, until: v.expectedTo, overstay: !!v.overstay })),
            days, hosts: top(v => v.hostName, week), companies: top(v => (v.company ?? '').trim(), week), purposes: top(v => v.purpose.trim(), week), weekTotal: week.length, prereg: pre, meetings });
        }
        if (a === 'visits' && b === 'hosts' && !c && m === 'GET') return send(200, vs.hosts(tenant).filter(x => hostOnly ? x.id === hostOnly : !scope || scope.hasPerson(x.id)));   // who may be chosen as a host
        if (a === 'visits' && !b && m === 'POST') { const r = wrap(() => vs.invite(tenant, body, actor)); return send(201, r); }
        if (a === 'visits' && b === 'verify' && m === 'POST') {
          const r = vs.verifyPass(String(body.token ?? ''));
          if (r.valid && r.tenant !== tenant) return send(200, { valid: false, reason: 'unknown visit' }); // another tenant's pass
          return send(200, { valid: r.valid, reason: r.reason, status: r.visit?.status, visitorName: r.valid ? r.visit?.visitorName : undefined, hostName: r.valid ? r.visit?.hostName : undefined });
        }
        if (a === 'visits' && b && c === 'checkin' && m === 'POST') return send(200, wrap(() => vs.checkIn(tenant, b, { cardNumber: body.cardNumber }, actor)));
        if (a === 'visits' && b && c === 'checkout' && m === 'POST') return send(200, wrap(() => vs.checkOut(tenant, b, actor)));
        if (a === 'visits' && b && c === 'cancel' && m === 'POST') return send(200, wrap(() => vs.cancel(tenant, b, actor)));
        if (a === 'visits' && b === 'purge' && m === 'POST') { need('admin'); return send(200, { purged: wrap(() => vs.purge(tenant, Number(body.olderThanDays), actor)) }); }
        if (a === 'blacklist' && !b && m === 'GET') return send(200, svc.store.listBlacklist(tenant));
        if (a === 'blacklist' && !b && m === 'POST') { need('admin'); return send(201, wrap(() => vs.addBlacklist(tenant, String(body.idNumber ?? ''), String(body.reason ?? ''), actor))); }
        if (a === 'blacklist' && b && m === 'DELETE') { need('admin'); wrap(() => vs.removeBlacklist(tenant, b, actor)); return send(200, { ok: true }); }
        if (a === 'notifications' && m === 'GET') return send(200, svc.store.listNotifications(tenant).filter(n => !scope || (!!n.toPersonId && scope.hasPerson(n.toPersonId))));
        if (a === 'permits' && b === 'expiring' && m === 'GET') return send(200, vs.permitsExpiring(tenant, Math.min(Number(url.searchParams.get('days') ?? 30), 365)).filter(x => !scope || scope.hasPerson(x.personId)));
        if (a === 'settings' && b === 'host-notices' && m === 'GET') return send(200, vs.hostNotices(tenant));
        if (a === 'settings' && b === 'host-notices' && m === 'POST') { need('admin'); return send(200, wrap(() => vs.setHostNotices(tenant, body, actor))); }
        if (a === 'settings' && b === 'visitor-group' && m === 'GET') return send(200, { groupId: vs.getVisitorGroup(tenant) ?? null });
        if (a === 'settings' && b === 'visitor-group' && m === 'POST') { need('admin'); wrap(() => vs.setVisitorGroup(tenant, String(body.groupId ?? ''), actor)); return send(200, { ok: true }); }
      }
      if (a === 'apb' && b === 'areas' && m === 'GET' && opts.areas) return send(200, opts.areas.list(tenant).filter(x => x.antiPassback && (!scope || scope.areaIds.has(x.areaId))).map(x => ({ areaId: x.areaId, inside: x.inside }))); // the areas with the rule on, for the bulk form
      if (a === 'apb' && b === 'bulk' && m === 'POST' && opts.areas) {
        // Set the Anti-Passback Status of many people at once. dryRun: say how many it would be, and change nothing.
        mustMay('apbStatus');
        const areaId = String(body.areaId ?? ''); if (scope && !scope.areaIds.has(areaId)) throw new HttpError(404, 'area not found');
        const from = body.from ?? 'any'; if (!['any', 'inside', 'outside', 'unknown'].includes(from)) throw new HttpError(400, 'from must be any, inside, outside or unknown');
        const dep = typeof body.department === 'string' ? body.department.trim().toLowerCase() : '', kind = typeof body.personKind === 'string' ? body.personKind : '';
        const ids = svc.store.listPeople(tenant).filter(p => p.status === 'active' && (!scope || scope.hasPerson(p.id)) && (!dep || (p.department ?? '').trim().toLowerCase() === dep) && (!kind || p.kind === kind)).map(p => p.id);
        return send(200, opts.areas.setStatusBulk(tenant, areaId, body.status, ids, from, body.dryRun === true, actor));
      }
      if (a === 'areas' && b === 'dashboard' && !c && m === 'GET') {     // the Access dashboard: who has access, where people are, terminals, breaches of the area rules, and what is coming up
        if (lic && !lic.has(tenant, 'access')) throw new HttpError(403, 'access control is not part of this licence');
        const now = Date.now(), off = siteOffset(svc.store, tenant), DAYMS = 86_400_000, dayOf = (iso: string) => new Date(Date.parse(iso) + off * 60_000).toISOString().slice(0, 10), today = dayOf(new Date(now).toISOString()), plus = (n: number) => new Date(Date.parse(today) + n * DAYMS).toISOString().slice(0, 10);
        const people = svc.store.listPeople(tenant).filter(x => x.kind !== 'visitor' && x.status !== 'deleted' && (!scope || scope.hasPerson(x.id))), active = people.filter(x => x.status === 'active'), name = (x: { firstName: string; lastName: string }) => `${x.firstName} ${x.lastName}`.trim();
        const soon = active.filter(x => x.expiresAt && Date.parse(x.expiresAt) > now && Date.parse(x.expiresAt) <= now + 30 * DAYMS).sort((x, y) => x.expiresAt! < y.expiresAt! ? -1 : 1);
        const groups = svc.store.listGroups(tenant).filter(g => !scope || scope.touches(g)), profiles = svc.listProfiles(tenant), schedules = svc.store.listSchedules(tenant), inGroup = new Map<string, number>(), onProfile = new Map<string, number>();
        for (const x of active) { for (const g of x.accessGroupIds ?? []) inGroup.set(g, (inGroup.get(g) ?? 0) + 1); if (x.profileId) onProfile.set(x.profileId, (onProfile.get(x.profileId) ?? 0) + 1); }
        const top = <T extends { id: string; name: string }>(list: T[], n: Map<string, number>) => list.map(x => ({ name: x.name, n: n.get(x.id) ?? 0 })).sort((x, y) => y.n - x.n || x.name.localeCompare(y.name)).slice(0, 5);
        const areas = opts.areas ? opts.areas.list(tenant, now).filter(x => !scope || scope.areaIds.has(x.areaId)) : [];
        const st = (await svc.deviceStatuses(tenant)).filter(d => !scope || scope.hasDevice(d.id)), offline = st.filter(d => !d.online && !d.checking);
        const from7 = new Date(Date.parse(plus(-6)) - off * 60_000).toISOString(), ev = svc.store.eventsBetween(tenant, from7, new Date(now + 60_000).toISOString()).filter(e => (e.type === 'antipassback' || e.type === 'area_full') && (!scope || (scope.hasDevice(e.deviceId) && (!scope.byPeople || (!!e.userId && scope.hasPerson(e.userId))))));
        const days = Array.from({ length: 7 }, (_, i) => plus(i - 6)).map(d => ({ date: d, antipassback: 0, areaFull: 0 })), dayAt = new Map(days.map(d => [d.date, d])), who = new Map<string, number>(), pn = new Map(people.map(x => [x.id, name(x)]));
        for (const e of ev) { const d = dayAt.get(dayOf(e.time)); if (d) d[e.type === 'antipassback' ? 'antipassback' : 'areaFull']++; if (e.type === 'antipassback' && e.userId) who.set(e.userId, (who.get(e.userId) ?? 0) + 1); }
        const changes = (opts.profiles ? opts.profiles.roster(tenant, scope ? x => scope.hasPerson(x.id) : undefined) : []).flatMap(r => r.upcoming.filter(u => u.from >= today && u.from <= plus(7)).map(u => ({ from: u.from, name: r.name, profile: u.profile, was: r.profile || 'No profile' }))).sort((x, y) => x.from < y.from ? -1 : x.from > y.from ? 1 : x.name.localeCompare(y.name));
        const nextOn = (h: { date: string; yearly?: boolean }) => { if (!h.yearly) return h.date; const md = h.date.slice(4), y = Number(today.slice(0, 4)); return `${y}${md}` >= today ? `${y}${md}` : `${y + 1}${md}`; };
        const holidays = svc.holidays.list(tenant).filter(h => h.access).map(h => ({ date: nextOn(h), name: h.name })).filter(h => h.date >= today).sort((x, y) => x.date < y.date ? -1 : 1).slice(0, 4).map(h => ({ ...h, days: Math.round((Date.parse(h.date) - Date.parse(today)) / DAYMS) }));
        return send(200, { at: new Date(now).toISOString(), today,
          people: { total: people.length, active: active.length, withAccess: active.filter(x => (x.accessGroupIds ?? []).length).length, noAccess: active.filter(x => !(x.accessGroupIds ?? []).length).length, suspended: people.filter(x => x.status === 'suspended' || x.status === 'inactive').length, blocked: people.filter(x => x.status === 'blacklist').length,
            expiring: soon.length, expiringList: soon.slice(0, 4).map(x => ({ name: name(x), on: dayOf(x.expiresAt!), days: Math.ceil((Date.parse(x.expiresAt!) - now) / DAYMS) })) },
          areas: { total: areas.length, inside: areas.reduce((n, x) => n + x.inside, 0), antiPassback: areas.filter(x => x.antiPassback).length, limited: areas.filter(x => x.maxOccupancy).length, full: areas.filter(x => x.maxOccupancy && x.inside >= x.maxOccupancy).length, problems: areas.filter(x => x.problem).length,
            busiest: areas.filter(x => x.inside > 0).sort((x, y) => y.inside - x.inside).slice(0, 5).map(x => ({ name: x.areaId, inside: x.inside, max: x.maxOccupancy })), nearLimit: areas.filter(x => x.maxOccupancy).sort((x, y) => y.inside / y.maxOccupancy! - x.inside / x.maxOccupancy!).slice(0, 4).map(x => ({ name: x.areaId, inside: x.inside, max: x.maxOccupancy })) },
          groups: { total: groups.length, schedules: schedules.length, noPeople: groups.filter(g => !inGroup.get(g.id)).length, noAreas: groups.filter(g => !(g.areaIds ?? []).length).length, alwaysOpen: groups.filter(g => !g.scheduleId).length, top: top(groups, inGroup) },
          profiles: { total: profiles.length, people: active.filter(x => x.profileId).length, top: top(profiles, onProfile).filter(x => x.n > 0), changes: changes.length, next: changes.slice(0, 5) },
          terminals: { total: st.length, online: st.filter(d => d.online).length, offline: offline.length, checking: st.filter(d => d.checking).length, withIssues: st.filter(d => d.online && (d.issues ?? []).length).length, offlineList: offline.slice(0, 5).map(d => d.name), issueList: st.filter(d => d.online && (d.issues ?? []).length).slice(0, 3).map(d => ({ name: d.name, issue: d.issues![0] })) },
          breaches: { days, antipassback: ev.filter(e => e.type === 'antipassback').length, areaFull: ev.filter(e => e.type === 'area_full').length, people: [...who.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4).map(([id, n]) => ({ name: pn.get(id) ?? '(removed person)', n })) },
          holidays });
      }
      if (a === 'areas' && opts.areas) {
        if (!b && m === 'GET') return send(200, opts.areas.list(tenant).filter(x => !scope || scope.areaIds.has(x.areaId)));
        if (b && !c && m === 'POST') { need('admin'); return send(200, opts.areas.setRule(tenant, b, body, actor)); }
      }
      if (opts.idcards && a === 'idcards') {                             // ID cards: the design, and what goes on each card
        const ic = opts.idcards;
        if (!b && m === 'GET') return send(200, { settings: ic.settings(tenant), templates: CARD_TEMPLATES, fields: CARD_FIELDS, fonts: CARD_FONTS, sizes: CARD_SIZES, kinds: CARD_KINDS, canSet: me.role === 'admin' && !me.access });
        if (b === 'settings' && m === 'POST') { need('admin'); return send(200, ic.setSettings(tenant, body, actor)); }
        if (b === 'cards' && m === 'POST') return send(200, ic.cards(tenant, body.ids, scope ? id => scope.hasPerson(id) : undefined));
      }
      if (opts.idcards && a === 'people' && b && c === 'card-photo') {  // a retouched copy of the photo, for the card only
        if (scope && !scope.hasPerson(b)) throw new HttpError(404, 'person not found');
        if (!d && m === 'GET') return send(200, opts.idcards.state(tenant, b));
        if (d === 'retouch' && m === 'POST') return send(200, await opts.idcards.retouch(tenant, b, body, actor));
        if (d === 'decide' && m === 'POST') return send(200, opts.idcards.decide(tenant, b, body.use, actor));
        if (!d && m === 'DELETE') { opts.idcards.remove(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (opts.selfenrol && a === 'selfenrol') {                         // face enrolment from the person's own phone
        const se = opts.selfenrol;
        if (!b && m === 'GET') return send(200, { settings: se.settings(tenant), codes: se.list(tenant, scope ? id => scope.hasPerson(id) : undefined), canSet: me.role === 'admin' && !me.access });
        if (b === 'settings' && m === 'POST') { need('admin'); return send(200, se.setSettings(tenant, body, actor)); }
        if (b === 'qr' && m === 'GET') { const t = se.token(tenant), link = `${publicBase(req, opts.publicUrl)}/enrol#${t.token}`; return send(200, { ...t, link, svg: qrSvg(link) }); }
      }
      if (opts.selfenrol && a === 'people' && b && c === 'enrol-code') {
        if (scope && !scope.hasPerson(b)) throw new HttpError(404, 'person not found');
        if (m === 'POST') return send(201, opts.selfenrol.issue(tenant, b, actor));
        if (m === 'DELETE') { opts.selfenrol.withdraw(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'meetings' && opts.meetings) {                           // meeting rooms from Microsoft 365: a room, its terminals, and the access its bookings give
        const mr = opts.meetings;
        if (!b && m === 'GET') return send(200, { settings: mr.settings(tenant), status: mr.status(tenant), meetings: mr.overview(tenant), devices: svc.store.listDevices(tenant).map(d => ({ id: d.id, name: d.name, direction: d.direction, areaId: d.areaId })), canSetUp: me.role === 'admin' && !me.access });
        if (b === 'settings' && m === 'POST') { need('admin'); return send(200, mr.setSettings(tenant, body, actor)); }
        if (b === 'rooms' && !c && m === 'POST') { need('admin'); return send(200, mr.saveRoom(tenant, body, actor)); }
        if (b === 'rooms' && c && m === 'DELETE') { need('admin'); return send(200, mr.removeRoom(tenant, c, actor)); }
        if (b === 'test' && m === 'POST') { need('admin'); return send(200, await mr.test(tenant)); }
        if (b === 'discover' && m === 'GET') { need('admin'); return send(200, await mr.discover(tenant)); }
        if (b === 'schedule' && m === 'GET') return send(200, mr.schedule(tenant));
        if (b === 'guests' && m === 'GET') return send(200, { mode: mr.settings(tenant).guestMode, guests: mr.pendingGuests(tenant, hostOnly) });
        if (b === 'guests' && m === 'POST') return send(200, mr.decideGuest(tenant, String(body?.key ?? ''), body?.coming === true, actor, hostOnly));
        if (b === 'sync' && m === 'POST') return send(200, await mr.sync(tenant));
      }
      if (a === 'prereg' && opts.prereg) {                               // visitor pre-registration: the client's settings, and each visit's link for reception to pass on
        const pr = opts.prereg;
        if (b === 'settings' && m === 'GET') return send(200, pr.settings(tenant));
        if (b === 'settings' && m === 'POST') { need('admin'); return send(200, pr.setSettings(tenant, body, actor)); }
        if (b === 'links' && m === 'GET') return send(200, pr.settings(tenant).enabled ? Object.fromEntries((opts.visits?.list(tenant, 'invited') as any[] ?? []).filter(v => !scope || scope.hasPerson(v.hostPersonId)).map(v => [v.id, { path: pr.path(tenant, v.id), done: v.prereg?.at ?? null }])) : {});
      }
      if (a === 'invites' && opts.invites) {                             // a host invites an employee or contractor into the host's own visitor areas
        const iv = opts.invites, keep = scope ? (id: string) => scope.hasPerson(id) : undefined;
        if (!b && m === 'GET') return send(200, { states: INVITE_STATES, invites: iv.list(tenant, hostOnly, keep), hosts: hostOnly ? iv.hosts(tenant).filter(h => h.id === hostOnly) : iv.hosts(tenant, keep), asHost: hostOnly ?? null });
        if (b === 'guests' && m === 'GET') return send(200, iv.guests(tenant, url.searchParams.get('q') ?? '', hostOnly).filter(g => !keep || hostOnly || keep(g.id)));
        if (!b && m === 'POST') { if (keep && !hostOnly && !(keep(String(body?.hostPersonId)) && keep(String(body?.guestPersonId)))) throw new HttpError(404, 'person not found'); return send(201, iv.invite(tenant, body, actor)); }
        if (b && c === 'cancel' && m === 'POST') return send(200, iv.cancel(tenant, b, actor, hostOnly));
      }
      if (a === 'board' && opts.inout) {                                 // IN/OUT Board: each user's own views and alerts
        if (me.supplier && m !== 'GET') throw new HttpError(403, 'not available while looking into a client account');
        const io = opts.inout, mine = (id: string) => !scope || scope.hasPerson(id), q = (k: string) => url.searchParams.get(k) || undefined;
        if (!b && m === 'GET') return send(200, { ...io.board(tenant, actor, { viewId: q('view'), search: q('q'), department: q('department'), status: q('status') }, mine), canSetUp: me.role === 'admin' && !me.access });
        if (b === 'directory' && m === 'GET') return send(200, io.directory(tenant, q('q') ?? '', mine));
        if (b === 'activity' && m === 'GET') return send(200, io.activity(tenant, actor, q('view'), mine));
        if (b === 'options' && m === 'GET') return send(200, { departments: io.departments(tenant, mine), locations: io.locations(tenant), views: io.views(tenant, actor) });
        if (b === 'preview' && m === 'POST') return send(200, io.members(tenant, body ?? {}, mine).map(x => ({ id: x.person.id, name: `${x.person.firstName} ${x.person.lastName}`.trim(), department: x.person.department || 'Other', why: x.why })));
        if (b === 'views' && !c && m === 'POST') return send(200, io.saveView(tenant, actor, body));
        if (b === 'views' && c === 'default' && m === 'POST') return send(200, io.setDefault(tenant, actor, body?.id ?? null));
        if (b === 'views' && c === 'order' && m === 'POST') return send(200, io.orderViews(tenant, actor, body?.ids));
        if (b === 'views' && c && m === 'DELETE') return send(200, io.removeView(tenant, actor, c));
        if (b === 'person' && c && m === 'GET') return send(200, io.person(tenant, actor, me.role, c, mine));
        if (b === 'photo' && c && m === 'GET') return send(200, { photo: io.photo(tenant, c, mine) });
        if (b === 'alerts' && !c && m === 'GET') return send(200, io.myAlerts(tenant, actor, mine));
        if (b === 'alerts' && !c && m === 'POST') return send(201, io.addAlert(tenant, actor, me.role, body, mine));
        if (b === 'alerts' && c && m === 'POST') return send(200, io.changeAlert(tenant, actor, c, String(body?.action ?? '')));
        if (b === 'inbox' && c && m === 'POST') return send(200, io.readNotice(tenant, actor, c));
        if (b === 'settings' && m === 'GET') { need('admin'); return send(200, { settings: io.settings(tenant), devices: svc.store.listDevices(tenant).map(d => ({ id: d.id, name: d.name, direction: d.direction, areaId: d.areaId })) }); }
        if (b === 'settings' && m === 'POST') { need('admin'); return send(200, io.setSettings(tenant, body, actor)); }
      }
      if (a === 'rollcall' && opts.rollcall) {                           // emergency roll call, made for a phone
        const rc = opts.rollcall, mine = (id: string) => !scope || scope.hasPerson(id);
        const shape = (r: any) => r && { ...r, entries: r.entries.filter((x: any) => mine(x.personId)) };
        if (!b && m === 'GET') { const cur = shape(rc.current(tenant));
          return send(200, { states: ROLL_STATES, current: cur, summary: cur ? summarise(cur) : undefined, canStart: roleAtLeast(me.role, 'operator') && !me.readOnly && !me.supplier, canSetUp: me.role === 'admin' && !me.access,
            points: rc.points(tenant), history: rc.history(tenant).map(h => summarise(shape(h))), limited: !!scope?.byPeople }); }
        if (b === 'start' && m === 'POST') return send(201, shape(rc.start(tenant, body, actor)));
        if (b === 'mark' && c && m === 'POST') { if (me.supplier) throw new HttpError(403, 'not available while looking into a client account'); return send(200, rc.mark(tenant, c, body, actor, mine)); }
        if (b === 'close' && m === 'POST') return send(200, rc.close(tenant, body, actor));
        if (b === 'points' && m === 'POST') { need('admin'); return send(200, rc.setPoints(tenant, body.deviceIds, actor)); }
        if (b === 'history' && c && m === 'GET') { const h = rc.history(tenant).find(x => x.id === c); if (!h) throw new HttpError(404, 'roll call not found'); return send(200, shape(h)); }
      }
      if (a === 'webhooks' && opts.webhooks) {                           // telling other systems what happens, as it happens
        need('admin'); const wh = opts.webhooks;
        if (!b && m === 'GET') return send(200, wh.view(tenant));
        if (!b && m === 'POST') return send(body.id ? 200 : 201, await wh.save(tenant, body, actor));
        if (b && c === 'test' && m === 'POST') return send(200, await wh.test(tenant, b));
        if (b && c === 'secret' && m === 'POST') return send(200, { secret: wh.newSecret(tenant, b, actor) });
        if (b && !c && m === 'DELETE') { wh.remove(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'apikeys' && opts.apikeys) {                             // keys for other systems that call this API
        if (!(me.role === 'admin' && !me.access)) throw new HttpError(403, 'only the account owner or a system admin can manage API keys');
        const regions = svc.org.get(tenant).regions;
        if (!b && m === 'GET') return send(200, { ranks: KEY_RANKS, keys: opts.apikeys.list(tenant), regions: regions.map(r => ({ id: r.id, name: r.name })) });
        if (!b && m === 'POST') return send(201, opts.apikeys.create(tenant, body, actor, regions.map(r => r.id)));
        if (b && !c && m === 'DELETE') { opts.apikeys.revoke(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'reference' && !b && m === 'GET') {                      // the API reference, for whoever is writing the other side
        need('admin'); let text = ''; try { text = readFileSync(new URL('../../docs/API.md', import.meta.url), 'utf8'); } catch { throw new HttpError(404, 'the API reference is not installed'); }
        return send(200, { text, base: (opts.publicUrl ?? '') + '/api' });
      }
      if (a === 'privacy' && opts.privacy) {                             // requests by people about their own information, a copy of it, and erasure
        if (!(me.role === 'admin' && !me.access)) throw new HttpError(403, 'only the account owner or a system admin can handle privacy requests');
        const pv = opts.privacy, today = svc.compliance.today(tenant);
        if (!b && m === 'GET') return send(200, pv.view(tenant, today));
        if (b === 'settings' && m === 'POST') return send(200, pv.setSettings(tenant, body, actor));
        if (b === 'requests' && !c && m === 'POST') return send(201, pv.open(tenant, body, actor, today));
        if (b === 'requests' && c && m === 'PATCH') return send(200, pv.update(tenant, c, body, actor));
        if (b === 'people' && c && d === 'export' && m === 'GET') {
          const data = JSON.stringify(pv.bundle(tenant, c, actor, url.searchParams.get('requestId') || undefined), null, 2);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': disposition(named('personal-information', 'Personal information on file') + '.json'), 'cache-control': 'no-store', ...SECURITY_HEADERS });
          return res.end(data);
        }
        if (b === 'people' && c && d === 'erase' && m === 'GET') return send(200, pv.preview(tenant, c));
        if (b === 'people' && c && d === 'erase' && m === 'POST') return send(200, pv.erase(tenant, c, body, actor));
      }
      if (a === 'compliance') {                                         // the kinds of certificate, medical, induction and permit, and what is due or expired
        if (lic && m !== 'GET') lic.require(tenant, 'compliance');
        if (!b && m === 'GET') { const now = Date.now(), items = svc.compliance.list(tenant, now).filter(i => !scope || scope.hasPerson(i.personId));
          return send(200, { types: svc.compliance.types(tenant), categories: CATEGORIES, counts: { valid: items.filter(i => i.status === 'valid').length, due: items.filter(i => i.status === 'due').length, expired: items.filter(i => i.status === 'expired').length },
            attention: items.filter(i => i.status !== 'valid').sort((x, y) => x.daysLeft - y.daysLeft).slice(0, 2000).map(({ person: p, ...i }) => ({ ...i, name: `${p.firstName} ${p.lastName}`.trim(), employeeNo: p.employeeNo ?? '', department: p.department ?? '', branch: p.branch ?? '' })) }); }
        if (!(me.role === 'admin' && !me.access)) throw new HttpError(403, 'only an admin can change the kinds of certificate and permit');
        if (b === 'types' && !c && m === 'POST') return send(201, svc.compliance.saveType(tenant, body, actor));
        if (b === 'types' && c && m === 'DELETE') { svc.compliance.removeType(tenant, c, actor); return send(200, { ok: true }); }
      }
      if (a === 'org') {                                                // departments, branches, who leads them, and regions
        if (!b && m === 'GET') return send(200, svc.org.overview(tenant));
        if (!(me.role === 'admin' && !me.access) || scope) throw new HttpError(403, 'only an admin who is not limited to a region can change this');
        if (b === 'leads' && m === 'POST') return send(200, svc.org.setLeads(tenant, body.kind, body.name, body, actor));
        if (b === 'regions' && !c && m === 'POST') { if (lic) lic.require(tenant, 'regions'); return send(201, svc.org.saveRegion(tenant, body, actor)); }
        if (b === 'regions' && c && m === 'DELETE') { svc.org.removeRegion(tenant, c, actor); return send(200, { ok: true }); }
      }
      if (a === 'holidays') {                                           // the public holiday calendar: one list for access control and for time and attendance
        if (!b && m === 'GET') return send(200, { holidays: svc.holidays.list(tenant), presets: Object.entries(PRESETS).map(([id, p]) => ({ id, name: p.name, note: p.note })) });
        need('admin');
        if (!b && m === 'POST') return send(201, svc.holidays.save(tenant, body, actor));
        if (b === 'preset' && m === 'POST') return send(200, svc.holidays.loadPreset(tenant, body.country, body.year, actor));
        if (b && m === 'DELETE') { svc.holidays.remove(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'schedules' && !b && m === 'GET') return send(200, svc.store.listSchedules(tenant));
      if (a === 'schedules' && !b && m === 'POST') { need('admin'); return send(201, svc.saveSchedule(tenant, body, actor)); }
      if (a === 'schedules' && b && m === 'DELETE') { need('admin'); svc.deleteSchedule(tenant, b, actor); return send(200, { ok: true }); }
      if (a === 'groups' && !b && m === 'GET') return send(200, scope ? svc.store.listGroups(tenant).filter(g => scope.touches(g)).map(g => ({ ...g, assignable: scope.assignable(g) })) : svc.store.listGroups(tenant));
      if (a === 'groups' && !b && m === 'POST') { need('admin'); const { tenantId: _t, ...safe } = body; return send(201, svc.saveGroup(tenant, safe, actor)); }
      if (a === 'places') {
        // where things are: Corporate (the client) > campus > building > floor > area. Reading: anyone with the Access screen. Changing: admins.
        if (!b && m === 'GET') { const v = svc.places(tenant); return send(200, { nodes: v.nodes, areas: svc.areaNames(tenant).map(x => ({ areaId: x, parentId: v.areas[x] ?? null, terminals: svc.store.listDevices(tenant).filter(d => d.areaId === x).map(d => d.name) })), types: { campus: 'Campus', building: 'Building', floor: 'Floor' } }); }
        need('admin');
        if (!b && m === 'POST') return send(201, svc.savePlace(tenant, { name: body.name, type: body.type, parentId: body.parentId }, actor));
        if (b === 'area' && m === 'POST') { svc.placeArea(tenant, body.areaId, body.parentId, actor); return send(200, { ok: true }); }
        if (b && !c && m === 'POST') return send(200, svc.savePlace(tenant, { id: b, name: body.name, parentId: body.parentId }, actor));
        if (b && !c && m === 'DELETE') { svc.deletePlace(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (opts.telegram) {
        const tg = opts.telegram;
        if (a === 'settings' && b === 'telegram') {
          need('admin');
          const view = () => { const via = tg.botFor(tenant); return { own: tg.shown(tenant), bot: via ? { username: via.username, via: via.via } : null, settings: tg.settings(tenant), notReady: tg.notReady(tenant) ?? null, log: tg.log(tenant), linked: svc.store.listPeople(tenant).filter(p => p.telegramChatId).length }; };
          if (!c && m === 'GET') return send(200, view());
          if (!c && m === 'POST') { tg.setSettings(tenant, body, actor); return send(200, view()); }
          if (c === 'bot' && m === 'POST') { await tg.setBot(tenant, body.token, actor); return send(200, view()); }
          if (c === 'bot' && m === 'DELETE') { tg.removeBot(tenant, actor); return send(200, view()); }
        }
        if (a === 'people' && b && c === 'telegram' && !d && m === 'POST') {       // a personal link; with email:true it is also sent to the person
          const link = tg.linkFor(tenant, b, actor), p = svc.store.getPerson(tenant, b)!; let emailed = false;
          if (body.email === true && p.email && (!opts.alerts || opts.alerts.mailSettings(tenant))) { svc.store.queueEmail(tenant, { to: [p.email], subject: 'Get your visitor notices on Telegram', text: `Hello ${p.firstName},\n\nTo receive notices about your visitors on Telegram, open this link on the phone or computer where you use Telegram, and press Start:\n\n${link.url}\n\nThe link is for you alone and works for ${link.validDays} days. You can stop the notices at any time by sending /stop in that chat.\n\n--\nSent by TracRegisterOne.`, rule: 'Telegram link', at: new Date().toISOString() }); emailed = true; }
          return send(200, { ...link, emailed });
        }
        if (a === 'people' && b && c === 'telegram' && d === 'test' && m === 'POST') { tg.test(tenant, b); return send(200, { ok: true }); }
        if (a === 'people' && b && c === 'telegram' && !d && m === 'DELETE') { tg.unlink(tenant, b, actor); return send(200, { ok: true }); }
      }
      if (a === 'groups' && b && c === 'clone' && m === 'POST') { need('admin'); return send(201, svc.cloneGroup(tenant, b, body.name, actor)); }
      if (a === 'groups' && b && !c && m === 'POST') { need('admin'); if (!svc.store.listGroups(tenant).some(g => g.id === b)) throw new HttpError(404, 'access group not found'); const { tenantId: _t, ...safe } = body; return send(200, svc.saveGroup(tenant, { ...safe, id: b }, actor)); }
      if (a === 'profiles') {
        // access profiles: named sets of access groups. Everyone who sees the Access screen may read them; changing them is for admins.
        if (!b && m === 'GET') return send(200, svc.listProfiles(tenant).map(x => ({ ...x, people: svc.store.listPeople(tenant).filter(p => p.profileId === x.id && p.status !== 'deleted').length })));
        if (b === 'chart' && m === 'GET' && opts.profiles) return send(200, opts.profiles.chart(tenant, url.searchParams.get('kind') ?? 'group', url.searchParams.get('id') ?? ''));
        if (b === 'roster' && m === 'GET' && opts.profiles) return send(200, opts.profiles.roster(tenant, scope ? p => scope.hasPerson(p.id) : undefined));
        need('admin');
        if (b === 'roster' && m === 'POST' && opts.profiles) { if (Array.isArray(body.personIds)) for (const id of body.personIds) notOwnAccess(String(id)); return send(200, opts.profiles.addRosterMany(tenant, body.personIds, body, actor)); }
        if (!b && m === 'POST') return send(201, svc.saveProfile(tenant, { name: body.name, groupIds: body.groupIds }, actor));
        if (b && c === 'clone' && m === 'POST') return send(201, svc.cloneProfile(tenant, b, body.name, actor));
        if (b && !c && m === 'POST') return send(200, svc.saveProfile(tenant, { id: b, name: body.name, groupIds: body.groupIds }, actor));
        if (b && !c && m === 'DELETE') return send(200, { ok: true, ...svc.deleteProfile(tenant, b, actor) });
      }
      if (a === 'people' && b && (c === 'profile' || c === 'roster') && m !== 'GET') notOwnAccess(b);
      if (a === 'people' && b && c === 'profile' && m === 'POST') { const { idHash: _h, ...p } = svc.setPersonProfile(tenant, b, body.profileId ? String(body.profileId) : null, actor); return send(200, p); }
      if (a === 'people' && b && c === 'roster' && !d && m === 'POST' && opts.profiles) { const { idHash: _h, ...p } = opts.profiles.addRoster(tenant, b, body, actor); return send(201, p); }
      if (a === 'people' && b && c === 'roster' && d && m === 'DELETE' && opts.profiles) { const { idHash: _h, ...p } = opts.profiles.removeRoster(tenant, b, d, actor); return send(200, p); }
      if (a === 'groups' && b && m === 'DELETE') { need('admin'); svc.deleteGroup(tenant, b, actor); return send(200, { ok: true }); }
      if (a === 'devices' && b && !c && m === 'PATCH') { equipment(); const { options: _o, ...dev } = svc.updateDevice(tenant, b, body, actor); return send(200, dev); }
      if (a === 'devices' && b && !c && m === 'DELETE') { need('admin'); return send(200, await svc.deleteDevice(tenant, b, { removePeople: url.searchParams.get('removePeople') === '1' }, actor)); }
      if (a === 'sync' && b === 'run' && m === 'POST') return send(200, { ...(await svc.engine.runOnce(Date.now(), tenant)), pending: svc.store.pending(tenant) });
      if (a === 'sync' && b === 'status' && m === 'GET') return send(200, (() => {
        const dn = new Map(svc.store.listDevices(tenant).map(x => [x.id, x.name])), pn = new Map(svc.store.listPeople(tenant).map(x => [x.id, `${x.firstName} ${x.lastName}`.trim()]));
        const label = <T extends { deviceId: string; personId: string }>(x: T) => ({ ...x, deviceId: dn.get(x.deviceId) ?? x.deviceId, personId: x.personId === '*config' ? '(settings)' : pn.get(x.personId) ?? x.personId });
        const ok = (id: string) => !scope || scope.hasDevice(id);
        return { pending: scope ? 0 : svc.store.pending(tenant), warnings: svc.engine.warnings.filter(w => dn.has(w.deviceId) && ok(w.deviceId)).slice(-50).map(label), failures: svc.store.failing(tenant).filter(f => ok(f.deviceId)).map(label),
          logErrors: [...svc.logErrors].filter(([k]) => k.startsWith(tenant + '/') && ok(k.slice(tenant.length + 1))).map(([k, message]) => ({ device: dn.get(k.slice(tenant.length + 1)) ?? k.slice(tenant.length + 1), message })) };
      })());
      if (a === 'events' && b === 'dashboard' && !c && m === 'GET') {    // the Events dashboard: transactions, refusals, alarms and (for administrators) the audit trail
        const now = Date.now(), off = siteOffset(svc.store, tenant), HOURMS = 3_600_000, DAYMS = 86_400_000, dayOf = (iso: string) => new Date(Date.parse(iso) + off * 60_000).toISOString().slice(0, 10), today = dayOf(new Date(now).toISOString());
        const firstDay = new Date(Date.parse(today) - 6 * DAYMS).toISOString().slice(0, 10), from = new Date(Math.min(Date.parse(firstDay) - off * 60_000, now - DAYMS)).toISOString();
        const seen = svc.store.eventsBetween(tenant, from, new Date(now + 60_000).toISOString()).filter(e => !scope || (scope.hasDevice(e.deviceId) && (!scope.byPeople || (!!e.userId && scope.hasPerson(e.userId)))));
        const last24 = seen.filter(e => Date.parse(e.time) > now - DAYMS), dn = new Map(svc.store.listDevices(tenant).map(d => [d.id, d.name])), pn = new Map(svc.store.listPeople(tenant).map(x => [x.id, `${x.firstName} ${x.lastName}`.trim()]));
        const start = Math.floor((now - 23 * HOURMS + off * 60_000) / HOURMS), hours = Array.from({ length: 24 }, (_, i) => ({ hour: ((start + i) % 24 + 24) % 24, in: 0, out: 0, refused: 0 }));
        for (const e of last24) { const i = Math.floor((Date.parse(e.time) + off * 60_000) / HOURMS) - start; if (i < 0 || i > 23) continue; if (e.type === 'access_denied') hours[i].refused++; else if (e.type === 'access_granted' && e.direction === 'out') hours[i].out++; else if (e.type === 'access_granted' && e.direction === 'in') hours[i].in++; }
        const days = Array.from({ length: 7 }, (_, i) => new Date(Date.parse(firstDay) + i * DAYMS).toISOString().slice(0, 10)).map(d => ({ date: d, granted: 0, refused: 0, other: 0 })), dayAt = new Map(days.map(d => [d.date, d]));
        for (const e of seen) { const d = dayAt.get(dayOf(e.time)); if (d) d[e.type === 'access_granted' ? 'granted' : e.type === 'access_denied' ? 'refused' : 'other']++; }
        const tally = <T,>(list: T[], key: (x: T) => string | undefined, n = 5) => { const m2 = new Map<string, number>(); for (const x of list) { const k = key(x); if (k) m2.set(k, (m2.get(k) ?? 0) + 1); } return [...m2.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, n).map(([name, n2]) => ({ name, n: n2 })); };
        const denied = last24.filter(e => e.type === 'access_denied'), granted = last24.filter(e => e.type === 'access_granted');
        const alarmsOn = opts.alarms && (!lic || lic.has(tenant, 'emap')), open = alarmsOn ? opts.alarms!.list(tenant, { open: true, devices: scope?.deviceIds }, 2000) : [];
        const auditOn = me.role === 'admin', trail = auditOn ? (svc.store.findAudit(tenant, { from: new Date(now - DAYMS).toISOString() } as any, 5000, 0).rows as any[]).map(x => ({ actor: String(x.actor ?? ''), action: String(x.action ?? '') })) : [];
        return send(200, { at: new Date(now).toISOString(), today,
          last24: { total: last24.length, granted: granted.length, refused: denied.length, in: granted.filter(e => e.direction === 'in').length, out: granted.filter(e => e.direction === 'out').length, passback: last24.filter(e => e.type === 'antipassback').length, unknown: denied.filter(e => !e.userId).length, people: new Set(granted.map(e => e.userId).filter(Boolean)).size },
          hours, days, reasons: tally(denied, e => e.reason || 'refused', 6), doors: tally(last24, e => dn.get(e.deviceId) ?? e.deviceId), refusedDoors: tally(denied, e => dn.get(e.deviceId) ?? e.deviceId), refusedPeople: tally(denied.filter(e => e.userId), e => pn.get(e.userId!) ?? '(removed person)'),
          methods: tally(granted, e => (e as any).method),
          alarms: alarmsOn ? { open: open.length, new: open.filter(x => x.status === 'new').length, byType: tally(open, x => x.what), latest: open.slice().sort((x, y) => x.at < y.at ? 1 : -1).slice(0, 4).map(x => ({ at: x.at, what: x.what, device: x.deviceName, status: x.status })) } : null,
          audit: auditOn ? { last24: trail.length, users: new Set(trail.map(x => x.actor)).size, byAction: tally(trail, x => x.action), byUser: tally(trail, x => x.actor, 4) } : null });
      }
      if (a === 'events' && m === 'GET') {
        const q = (k: string) => url.searchParams.get(k) || undefined, num = (k: string, d: number, max: number) => { const n = Number(q(k) ?? d); return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : d; };
        const when = (k: string) => { const v = q(k); if (v === undefined) return undefined; const t = Date.parse(v); if (Number.isNaN(t)) throw new HttpError(400, `"${k}" is not a date and time`); return new Date(t).toISOString(); };
        // a person is searched by name or number here, so the screen never has to hold everybody to filter
        const who = q('person')?.trim().toLowerCase(), kind = q('kind'), dep = q('department'), comp = q('company'), byPerson = who !== undefined || !!kind || !!dep || !!comp || !!scope?.byPeople;   // a user limited to a region sees the transactions of their own people only
        const userIds = !byPerson ? undefined : svc.store.listPeople(tenant).filter(p => (!scope || scope.hasPerson(p.id)) && (!kind || p.kind === kind) && (!dep || p.department === dep) && (!comp || p.company === comp)
          && (who === undefined || [`${p.firstName} ${p.lastName}`, p.employeeNo, p.userNo, p.id].some(x => x !== undefined && String(x).toLowerCase().includes(who)))).slice(0, who === undefined ? 5000 : 500).map(p => p.id);
        const dir = q('direction'), found = svc.store.findEvents(tenant, { from: when('from'), to: when('to'), deviceId: q('deviceId'), type: q('type'), userIds, devices: scope ? scope.deviceIds : undefined,
          areaId: q('areaId'), direction: dir === 'in' || dir === 'out' ? dir : undefined, method: q('method'), reason: q('reason')?.trim().slice(0, 80) || undefined, receivedFrom: when('receivedFrom'), receivedTo: when('receivedTo') }, num('limit', 100, 500), num('offset', 0, 10_000_000));
        const rows = found.rows.map(({ cardNumber, ...e }) => {
          // the number of an unknown card stays on the server; the screen gets its last four digits and whether it can still be assigned
          if (!cardNumber) return e;
          const holder = svc.cardHolder(tenant, cardNumber);
          return { ...e, cardEnding: cardNumber.slice(-4), assignable: !holder, cardHolder: !holder ? undefined : scope && !scope.hasPerson(holder.id) ? 'someone outside your areas' : `${holder.firstName} ${holder.lastName}`.trim() };
        });
        return send(200, q('paged') ? { rows, total: found.total } : rows);
      }
      if (a === 'audit' && m === 'GET') {
        need('admin');
        const q = (k: string) => url.searchParams.get(k) || undefined;
        if (!q('paged') && !q('format')) return send(200, svc.store.auditLog(tenant));
        const when = (k: string) => { const v = q(k); if (v === undefined) return undefined; const t = Date.parse(v); if (Number.isNaN(t)) throw new HttpError(400, `"${k}" is not a date and time`); return new Date(t).toISOString(); };
        const f = { from: when('from'), to: when('to'), actor: q('actor'), action: q('action'), text: q('q') };
        if (q('format') === 'csv') {
          const all = svc.store.findAudit(tenant, f, 50_000, 0);
          svc.store.audit(tenant, actor, 'audit.export', { rows: all.rows.length, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) });
          res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': disposition(named('audit-trail', 'Audit trail') + '.csv'), 'cache-control': 'no-store', ...SECURITY_HEADERS });
          return res.end(toCsv(all.rows as any[], [{ key: 'at', label: 'When (UTC)' }, { key: 'actor', label: 'Who' }, { key: 'action', label: 'What' }, { key: 'detail', label: 'Details' }] as any));
        }
        const lim = Math.min(Math.max(Math.floor(Number(q('limit') ?? 100)) || 100, 1), 500), off = Math.max(Math.floor(Number(q('offset') ?? 0)) || 0, 0);
        return send(200, { ...svc.store.findAudit(tenant, f, lim, off), actions: svc.store.auditActions(tenant) });
      }

      if (opts.extra) { const r = await opts.extra(req, url, tenant, body); if (r !== undefined) return send(200, r); }
      return send(404, { error: 'not found' });
    } catch (e: any) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      if (e?.code === 'ERR_SQLITE_ERROR' && /readonly|disk I\/O|unable to open/i.test(String(e?.errstr ?? e?.message)))
        { console.error(e); return send(503, { error: 'The database file was moved, deleted or locked while the app was running. Stop the app and start it again.' }); }
      console.error(e); // details stay in the server log, not the response
      return send(500, { error: 'internal error' });
    }
  });
}
